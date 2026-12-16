import type http from "node:http";
import { findRouteKey, type ProxyOptions } from "../config.js";
import { resolveImageBilling } from "../image-tokens.js";
import { hostIdForLog } from "../log-mask.js";
import {
    describeCoreTextDuplication,
    estimateCoreMessages,
    estimateCoreMessagesUpperBytes,
    estimateRawBodyBreakdown,
    type PreflightResult,
    type RawBodyBreakdown,
} from "../preflight.js";
import { rollbackBatchPruneForPrepared } from "../batch-prune-policy.js";
import { markDirty, restoreNudgeStamps, type Session } from "../session.js";
import { rollbackBreakerRescued } from "../stream.js";
import { readOutputBudget, restorePressureNudgeGate } from "./budget.js";
import { imageReserveFor } from "./image-budget.js";
import type { Prepared } from "./prepared.js";
import type { resolveUpstream } from "./routing.js";
import { outputBudgetField } from "./side-request.js";
import {
    DOOMED_PROBE_ABSOLUTE_BYTES,
    DOOMED_PROBE_BYTES_PER_TOKEN,
    measuredBreakdownClause,
} from "./token-estimate.js";

/** Fail-fast outcome (#301): the payload still overflows the window and
 *  preflight could not fix it, so the proxy answers with a structured error
 *  instead of forwarding a guaranteed-400 payload (wasted quota + retry
 *  storms). */
export interface PreflightFailFast {
    failFast: true;
    status: number;
    message: string;
    retryable: boolean;
    /** False when the client already disconnected — there is nothing to write. */
    respond: boolean;
}

export function isPreflightFailFast(outcome: Prepared | PreflightFailFast): outcome is PreflightFailFast {
    return "failFast" in outcome;
}

// #3846: a local 413 ("can never fit, NOT forwarded") is independent evidence
// that this origin/model/window cannot accept the payload — persisted as its
// own metadata channel (NEVER as usage) scoped to (origin, model, window).
interface LocalRefusalRecord {
    origin: string;
    model: string;
    window: number;
    at: number;
}

const LOCAL_REFUSAL_MAX_RECORDS = 16;

/** (#3974/#4079) a local refusal is route-scoped CIRCUMSTANTIAL evidence, not
 *  a permanent property of the model: 10 min covers aggressive host retries
 *  while guaranteeing the lock self-heals without user action. */
const LOCAL_REFUSAL_TTL_MS = 10 * 60_000;

function readLocalRefusals(metadata: Record<string, unknown>): LocalRefusalRecord[] {
    const raw = metadata.localRefusals;
    if (!Array.isArray(raw)) return [];
    const now = Date.now();
    return raw.filter((r): r is LocalRefusalRecord =>
        !!r && typeof r === "object"
        && typeof (r as LocalRefusalRecord).origin === "string"
        && typeof (r as LocalRefusalRecord).model === "string"
        && typeof (r as LocalRefusalRecord).window === "number"
        // (#4079/#3974) a record without a readable timestamp is treated as
        // expired too — sessions persisted before the TTL carried no `at`.
        && typeof (r as LocalRefusalRecord).at === "number"
        && (r as LocalRefusalRecord).at > now - LOCAL_REFUSAL_TTL_MS,
    );
}

/** Record a local 413 refusal for (origin, model, window). A wider refusal in
 *  the same scope already dominates (it covers every tighter window); a
 *  narrower one replaces it so the record tracks the widest verdict seen. */
export function noteLocalRefusal(session: Session, origin: string | undefined, model: string | undefined, window: number): void {
    if (!origin || !model || !Number.isFinite(window) || window <= 0) return;
    const records = readLocalRefusals(session.metadata);
    const existing = records.find((r) => r.origin === origin && r.model === model);
    if (existing !== undefined && existing.window >= window) return;
    session.metadata.localRefusals = [
        ...records.filter((r) => !(r.origin === origin && r.model === model)),
        { origin, model, window: Math.floor(window), at: Date.now() },
    ].slice(-LOCAL_REFUSAL_MAX_RECORDS);
    markDirty(session);
}

/** True when this session was locally refused (413) by the SAME origin+model
 *  at an equal or WIDER window — the current request may then not reopen any
 *  forward-once escape hatch (#3846). Both sides must be known. */
export function localRefusalCovers(metadata: Record<string, unknown>, origin: string | undefined, model: string | undefined, window: number): boolean {
    if (!origin || !model) return false;
    return readLocalRefusals(metadata).some((r) => r.origin === origin && r.model === model && r.window >= window);
}

/** #736 / #2317: the preflight fail-fast "effective window below native" note. The
 *  operator and codex-route-hit texts are preserved byte-for-byte; the new
 *  codex-route-miss branch fires when the shrink is codex-driven AND the request's
 *  upstream matched NO configured providers key. */
export function buildWindowShrinkNote(args: {
    reason: "operator" | "codex" | undefined;
    limit: number;
    nativeWindow?: number;
    routeMissedConfigured?: boolean;
    upstreamEndpoint?: string;
    knownKeys?: string[];
}): string {
    if (args.reason === undefined || args.nativeWindow === undefined || args.limit >= args.nativeWindow) return "";
    const head = ` Note: bili's effective window ${args.limit} is below the model's full window ${args.nativeWindow} — `;
    if (args.reason === "operator") {
        return head + `your compress.modelContextLimit setting overrides it; if the upstream actually serves the larger window, raise or remove that setting (hot-reloaded, no session restart needed).`;
    }
    if (args.routeMissedConfigured) {
        const up = args.upstreamEndpoint ? hostIdForLog(args.upstreamEndpoint) : "this upstream";
        const keys = (args.knownKeys ?? []).map((k) => hostIdForLog(k)).join(", ");
        return head + `it was aligned down to codex's own window perception, and your upstream (${up}) matched NO configured providers key${keys ? ` — your pinned context/modelContextLimit sit under: ${keys}` : ""}. Add a providers entry for this upstream so the pinned window applies here.`;
    }
    return head + `it was aligned down to codex's own window perception; set compress.modelContextLimit explicitly if your upstream serves the larger window.`;
}

interface PostFoldOutcomeArgs {
    prepared: Prepared;
    outbound: Prepared;
    result: PreflightResult;
    res: http.ServerResponse;
    opts: ProxyOptions;
    session: Session;
    model: string;
    limit: number;
    statedWall: number;
    resolvedNativeWindow: number | undefined;
    windowShrinkReason: "operator" | "codex" | undefined;
    route: ReturnType<typeof resolveUpstream>;
    upstreamUrl: string;
    currentOrigin: string | undefined;
    anonymous: boolean;
    tokenCount: number;
    overheadEstimate: number;
    remainingImageTokens: number;
    calibratedPayload: number;
    foldedCalibratedSize: number | undefined;
    baselineFloor: number;
    kFactor: number | undefined;
    evidenceSource: Session["stats"]["lastInputTokensSource"];
    trustedForward: boolean;
    unknownBaseline: boolean;
    payloadFitsWindow: boolean;
    localRefusalHere: boolean;
    imageArbitration: boolean;
    reducedImageWire: boolean;
    growthArmed: boolean;
    shrinkNote: string;
    fits: boolean;
    clientAborted: boolean;
    log: (level: string, msg: string) => void;
}

/** Decide forward vs fail-fast after `preflightCompress` (and any rebuild) finishes. */
export function evaluatePostFoldOutcome(args: PostFoldOutcomeArgs): Prepared | PreflightFailFast {
    const {
        prepared,
        outbound,
        result,
        res,
        opts,
        session,
        model,
        limit,
        statedWall,
        resolvedNativeWindow,
        windowShrinkReason,
        route,
        upstreamUrl,
        currentOrigin,
        anonymous,
        tokenCount,
        overheadEstimate,
        remainingImageTokens,
        calibratedPayload,
        foldedCalibratedSize,
        baselineFloor,
        kFactor,
        evidenceSource,
        trustedForward,
        unknownBaseline,
        payloadFitsWindow,
        localRefusalHere,
        imageArbitration,
        reducedImageWire,
        growthArmed,
        shrinkNote,
        fits,
        clientAborted,
        log,
    } = args;

    const failFast = (status: number, detail: string, retryable: boolean, foldedTokens?: number, rangesLeft?: number): PreflightFailFast => {
        const imageNote = remainingImageTokens >= limit
            ? ` Images alone account for ~${remainingImageTokens} estimated tokens (≥ window ${limit}); reduce the remaining image payload or raise the window.`
            : "";
        const sizeClause = foldedTokens !== undefined && foldedTokens < tokenCount
            ? `context ~${foldedTokens} tokens (down from ~${tokenCount} before preflight) exceeds the model window ${limit}`
            : `context ~${tokenCount} tokens exceeds the model window ${limit}`;
        const rangesClause = rangesLeft !== undefined ? `, with ${rangesLeft} compressible range(s) still visible` : "";
        const ffEmbeddedUrl = route?.rewrittenUrl;
        const ffProviderKeys = Object.keys(opts.routes);
        const ffShrinkNote = buildWindowShrinkNote({
            reason: windowShrinkReason,
            limit,
            nativeWindow: resolvedNativeWindow,
            routeMissedConfigured: ffProviderKeys.length > 0 && findRouteKey(opts.routes, ffEmbeddedUrl) === undefined,
            upstreamEndpoint: ffEmbeddedUrl,
            knownKeys: ffProviderKeys,
        });
        const estimateOnly = baselineFloor === 0 && kFactor === undefined
            && session.stats.lastInputTokensSource !== "usage" && session.stats.lastInputTokensSource !== "overflow-arm";
        const estimateNote = estimateOnly ? " (size judged by bili's local estimate, which can diverge from what the upstream actually bills)" : "";
        const message =
            `${sizeClause} (model=${model})${rangesClause}${estimateNote} ` +
            `and preflight compression could not bring it under: ${detail.replace(/\.\s*$/, "")}.` +
            imageNote +
            ffShrinkNote +
            ` This request's over-window payload was NOT forwarded to the upstream.`;
        log("error", `[${session.id}] preflight fail-fast ${status} (retryable=${retryable}): ${message}`);
        return { failFast: true, status, message, retryable, respond: !res.writableEnded };
    };

    const restoreRebuiltNudgeOnFailFast = (): void => {
        if (outbound !== prepared) {
            if (outbound.nudgeStampsBefore) restoreNudgeStamps(session, outbound.nudgeStampsBefore);
            if (restorePressureNudgeGate(session, outbound.pressureNudgeGateRollback)) markDirty(session);
            if (outbound.breakerRescueRollback && rollbackBreakerRescued(session)) {
                outbound.breakerRescueRollback = false;
                markDirty(session);
            }
            if (rollbackBatchPruneForPrepared(outbound)) markDirty(session);
        }
    };

    const f = result.failure;
    // 重建过程也会让出执行权；所有转发许可都必须在此重新检查取消。
    if (clientAborted || f?.kind === "aborted") {
        restoreRebuiltNudgeOnFailFast();
        session.stats.preflightRuns = (session.stats.preflightRuns ?? 0) + 1;
        markDirty(session);
        const detail = f?.kind === "aborted" ? f.detail : "the client disconnected during preflight compression";
        log("warn", `[${session.id}] preflight aborted (${detail}); not forwarding`);
        return { failFast: true, status: 0, message: detail, retryable: false, respond: false };
    }
    if (fits) {
        if (result.compressedRanges === 0) {
            log("warn", `[${session.id}] preflight made no progress but the payload fits; forwarding as-is${anonymous ? " — unattributed chain (no conversation identity in this request's headers): the effective window came from bili's static ladder, not a host report, and may be mis-sized for the model actually served; if this turn 400s or stalls upstream, make the sending path carry the identity headers so the turn attaches to the real session (#5907)" : ""}`);
        }
        return outbound;
    }

    // #5000/#4543/#5885: parse the rebuilt outbound ONCE, up front, for the
    // measured-body doom tiers below AND for the output-budget read nativeFitAfterClamp needs.
    let outboundBudgetTokens: number | undefined;
    let outboundRawTokens: number | undefined;
    let outboundBreakdown: RawBodyBreakdown | undefined;
    try {
        const outBody: unknown = JSON.parse(typeof outbound.body === "string" ? outbound.body : outbound.body.toString("utf8"));
        outboundBreakdown = estimateRawBodyBreakdown(outBody);
        outboundRawTokens = outboundBreakdown.total;
        const outField = outputBudgetField(outBody);
        const rawBudget = outField !== null ? readOutputBudget(outBody as Record<string, unknown>, outField) : undefined;
        if (typeof rawBudget === "number" && rawBudget > 0) outboundBudgetTokens = rawBudget;
    } catch {
        outboundBudgetTokens = undefined;
    }

    // #1839: preflight's own final view fits, but the normal-config rebuild measures over.
    if (result.compressedRanges > 0 && !unknownBaseline && result.payloadEstimate < limit && !localRefusalHere) {
        const armMeasuredBar = typeof resolvedNativeWindow === "number" && resolvedNativeWindow > 0 ? resolvedNativeWindow : limit;
        if (outboundRawTokens !== undefined && outboundRawTokens > armMeasuredBar) {
            log("warn", `[${session.id}] rebuilt outbound measures ~${outboundRawTokens.toLocaleString("en-US")} TEXT tokens (${outboundBreakdown ? measuredBreakdownClause(outboundBreakdown) : "by field: n/a"}; the #554 meter) over window ${armMeasuredBar.toLocaleString("en-US")} (model=${model}) — forwarding per #7537 (no local estimate-refusal); the upstream's own size verdict is authoritative${shrinkNote}`);
            return outbound;
        }
        log("warn", `[${session.id}] preflight view fits (~${result.payloadEstimate}/${limit}) but the rebuilt payload measures over — forwarding once for upstream arbitration (#1839)`);
        return outbound;
    }

    // #1800: residual excess carried entirely by image estimate with no upstream overflow evidence.
    const imageArbitrationAfterFold = reducedImageWire && resolveImageBilling(opts.imageBilling, upstreamUrl) === "pixels"
        && session.stats.lastInputTokensSource !== "overflow-arm";
    if ((imageArbitration || imageArbitrationAfterFold) && !localRefusalHere) {
        const outMsgs = outbound.processedMessages.length > 0 ? outbound.processedMessages : outbound.originalMessages;
        const outText = estimateCoreMessages(outMsgs);
        const remainingImages = imageReserveFor(session, outbound.protocol, outbound.body, opts, upstreamUrl);
        if (outText + overheadEstimate < limit && outText + overheadEstimate + remainingImages >= limit) {
            log("info", `[${session.id}] preflight folded ${result.compressedRanges} range(s); remaining images (~${remainingImages} estimated tokens) still exceed window ${limit}; forwarding the reduced wire for upstream billing arbitration (#496/#1800)`);
            return outbound;
        }
    }

    // #3146 / #4185: unknown-baseline, zero-evidence deterministic exhaustion,
    // native-window fit after output clamp, or trusted same-origin+model forward.
    const deterministicExhaustion = f?.kind === "exhausted" && f.deterministic;
    const noUpstreamEvidence = session.stats.lastInputTokens <= 0 && statedWall <= 0 && deterministicExhaustion;
    const outboundCalibrated = foldedCalibratedSize ?? calibratedPayload;
    const nativeFitAfterClamp = statedWall <= 0 && outboundBudgetTokens !== undefined && typeof resolvedNativeWindow === "number" && resolvedNativeWindow > 0
        && outboundCalibrated + outboundBudgetTokens <= resolvedNativeWindow;
    if ((unknownBaseline || noUpstreamEvidence || nativeFitAfterClamp || trustedForward) && !growthArmed) {
        const outMsgs = outbound.processedMessages.length > 0 ? outbound.processedMessages : outbound.originalMessages;
        const gateMeasuredBar = typeof resolvedNativeWindow === "number" && resolvedNativeWindow > 0 ? resolvedNativeWindow : limit;
        if (outboundRawTokens !== undefined && outboundRawTokens > gateMeasuredBar) {
            log("warn", `[${session.id}] outbound measures ~${outboundRawTokens.toLocaleString("en-US")} TEXT tokens (${outboundBreakdown ? measuredBreakdownClause(outboundBreakdown) : "by field: n/a"}) over window ${gateMeasuredBar.toLocaleString("en-US")} after ${result.compressedRanges} fold(s) (model=${model}) — forwarding per #7537 (no local estimate-refusal); the upstream's own size verdict is authoritative${shrinkNote}`);
            log("info", `[${session.id}] preflight forward core-text profile: ${describeCoreTextDuplication(outMsgs)}`);
            return outbound;
        }
        const doomBytes = estimateCoreMessagesUpperBytes(outMsgs);
        if (doomBytes > Math.max(DOOMED_PROBE_ABSOLUTE_BYTES, limit * DOOMED_PROBE_BYTES_PER_TOKEN)) {
            log("warn", `[${session.id}] core text alone is ~${doomBytes} bytes even after ${result.compressedRanges} fold(s) (≥ ~${Math.ceil(doomBytes / DOOMED_PROBE_BYTES_PER_TOKEN)} tok at the densest observed density vs window ${limit}, model=${model}) — forwarding per #7537 (no local estimate-refusal); the upstream's own size verdict is authoritative${shrinkNote}`);
            log("info", `[${session.id}] preflight forward core-text profile: ${describeCoreTextDuplication(outMsgs)}`);
            return outbound;
        }
        if (localRefusalHere && !trustedForward) {
            log("warn", `[${session.id}] payload still over window ${limit} by local estimate (~${Math.round(result.payloadEstimate)} tok, ${result.compressedRanges} range(s) folded) but this origin/model was locally refused (413) at an equal or wider window — NOT re-forwarding for size arbitration (#3846/#4185)`);
        } else if (trustedForward) {
            log("warn", `[${session.id}] identity fast path: local verdict says over-window (~${Math.round(result.payloadEstimate)} tok est after ${result.compressedRanges} fold(s), window ${limit}) — upstream reality (~${session.stats.lastInputTokens} tok, ${evidenceSource} on this origin+model) outranks the local estimate; forwarding the outbound as configured`);
            return outbound;
        } else {
            const viaNativeFit = nativeFitAfterClamp && !noUpstreamEvidence && !unknownBaseline;
            log("info", `[${session.id}] payload still over window ${limit} by local estimate (~${Math.round(result.payloadEstimate)} tok, ${result.compressedRanges} range(s) folded) ${viaNativeFit ? `but the outbound view (~${Math.round(outboundCalibrated)} tok) + clamped output budget ${outboundBudgetTokens ?? 0} fits the native window ${resolvedNativeWindow}` : "with no upstream evidence"} — forwarding once for the upstream to arbitrate size before failing fast (#3146/#4185)`);
            return outbound;
        }
    }

    if (trustedForward && f?.kind === "exhausted" && f.deterministic) {
        log("warn", `[${session.id}] identity fast path: fold walk exhausted deterministically — upstream reality (~${session.stats.lastInputTokens} tok, ${evidenceSource} on this origin+model) outranks the local doom-math; forwarding the outbound as configured (a genuine 400 arms the overflow recovery)`);
        return outbound;
    }

    // #7537: deterministic size exhaustion refuses locally ONLY against a proven upstream wall.
    if (f?.kind === "exhausted" && f.deterministic && !payloadFitsWindow) {
        if (statedWall > 0) {
            noteLocalRefusal(session, currentOrigin, model, limit);
            log("warn", `[${session.id}] preflight fail-fast 413 (retryable=false): deterministic size exhaustion against a PROVEN window (~${statedWall.toLocaleString("en-US")} tok upstream evidence; local estimate ~${Math.round(result.payloadEstimate)} tok after ${result.compressedRanges} fold(s), window ${limit}) — refusing locally; estimate-based refusals are gone (#7537) but this one is upstream evidence (#3461/#496)`);
            restoreRebuiltNudgeOnFailFast();
            return failFast(413, f?.detail ?? "the payload still exceeds the window after preflight compression — the upstream has already proved this wall and nothing more can fold", false, result.compressedRanges > 0 ? foldedCalibratedSize : undefined, result.rangesRemaining);
        }
        const fwdMsgs = outbound.processedMessages.length > 0 ? outbound.processedMessages : outbound.originalMessages;
        log("warn", `[${session.id}] fold walk exhausted deterministically (nothing more can fold and the payload is still over window ${limit} by local estimate (~${Math.round(result.payloadEstimate)} tok, ${result.compressedRanges} range(s) folded) — no proven upstream wall on record — forwarding per #7537 (no local estimate-refusal); the upstream's own size verdict is authoritative${shrinkNote}`);
        log("info", `[${session.id}] preflight forward core-text profile: ${describeCoreTextDuplication(fwdMsgs)}`);
        return outbound;
    }

    const status = f?.kind === "upstream" && f.status === 429 ? 503 : 502;
    const progressContinues = f?.kind === "exhausted" && !f.deterministic && result.compressedRanges > 0;
    const retryable = progressContinues ? true : f?.retryable === false ? false : f?.retryable === true || (f?.kind === "upstream" && f.status !== undefined && (f.status === 429 || f.status >= 500));
    let ffDetail = f?.detail ?? "the payload still exceeds the window after preflight compression";
    if (progressContinues) {
        const shortfall = foldedCalibratedSize !== undefined ? Math.max(0, limit - foldedCalibratedSize) : undefined;
        ffDetail += ` ${result.compressedRanges} range(s) folded this turn persist in the session — the next attempt starts from a smaller baseline and continues the fold${shortfall !== undefined ? ` (~${shortfall.toLocaleString("en-US")} tokens short of the target)` : ""}.`;
    }
    restoreRebuiltNudgeOnFailFast();
    return failFast(status, ffDetail, retryable, result.compressedRanges > 0 ? foldedCalibratedSize : undefined, result.rangesRemaining);
}
