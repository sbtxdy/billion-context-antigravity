import type http from "node:http";
import { defaultCountTokens } from "acp-kernel";
import { rollbackBatchPruneForPrepared } from "../batch-prune-policy.js";
import { noteUpstreamErrorForTtl, restoreOutboundContextEstimatesOnAbort, settleOverflowCalibration, type OutboundEstimateSnapshot } from "../cache-ledger.js";
import { type ProxyOptions } from "../config.js";
import { dumpRejectedBody } from "../error-dump.js";
import { log as loggerLog } from "../logger.js";
import { markDirty, rejectNudge } from "../session.js";
import { emitStreamError } from "../stream-error.js";
import { buildProxyFailureResponse, type UpstreamFailureKind } from "../upstream-fail.js";
import { inspectContextOverflow, isMarkerlessOverflowReject, normalizeUpstreamOrigin, type ContextOverflowInfo } from "../util.js";
import { outputBudgetField, readOutputBudget, writeOutputBudget } from "./budget.js";
import { rejectionDiagnosticSuffix } from "./rejection-diagnostics.js";
import { readStreamToBuffer } from "./stream-io.js";
import type { resolveUpstream } from "./routing.js";
import { measuredBreakdownClause, measuredOutbound, outboundPayloadBreakdown } from "./token-estimate.js";
import { type Prepared } from "./prepared.js";
import type { NudgeBookingTracker } from "./relay-egress.js";

export function throwOrDeliverPostHoldFailure(
    res: http.ServerResponse,
    prepared: Prepared | null,
    streamErrorShape: ProxyOptions["streamErrorShape"],
    err: unknown,
): void {
    if (!res.headersSent) throw err;
    if (res.writableEnded || res.destroyed) return;
    const msg = err instanceof Error ? err.message : String(err);
    if (prepared?.stream) {
        emitStreamError(res, prepared.protocol, msg, (m) => loggerLog("warn", m), streamErrorShape);
        return;
    }
    if (prepared && !prepared.stream) {
        const { body } = buildProxyFailureResponse(msg, err);
        try {
            res.end(body);
        } catch { /* client gone */ }
        return;
    }
    if (typeof res.destroy === "function") {
        res.destroy(err instanceof Error ? err : new Error(msg));
    } else {
        res.end();
    }
}

export function extractModelFromBody(body: string | Buffer): string | undefined {
    try {
        const parsed = JSON.parse(typeof body === "string" ? body : body.toString("utf8")) as Record<string, unknown>;
        return typeof parsed.model === "string" && parsed.model !== "" ? parsed.model : undefined;
    } catch {
        return undefined;
    }
}

/** Retry the same input when the provider proved only its output reservation overflows. */
export function capOverflowOutput(body: string | Buffer, info: ContextOverflowInfo): { body: string; cap: number } | null {
    const { window, requestedTotal: total, requestedMessages: input, requestedCompletion: output } = info;
    if (!info.isOverflow || typeof body !== "string" || window === undefined || input === undefined || output === undefined) return null;
    const cap = window - input;
    if (!Number.isSafeInteger(window) || !Number.isSafeInteger(input) || input <= 0 || cap <= 0 || cap >= output) return null;
    if (total !== input + output) return null;

    let parsed: Record<string, unknown>;
    try {
        parsed = JSON.parse(body) as Record<string, unknown>;
    } catch {
        return null;
    }
    const field = outputBudgetField(parsed);
    if (field === null || readOutputBudget(parsed, field) !== output) return null;
    const thinking = parsed.thinking as { budget_tokens?: unknown } | undefined;
    if (typeof thinking?.budget_tokens === "number" && cap <= thinking.budget_tokens) return null;
    writeOutputBudget(parsed, field, cap);
    return { body: JSON.stringify(parsed), cap };
}

/** #604/#1839: record an upstream failure that will never report usage
 *  (relay/gateway 5xx, network-level failure). #604 raises
 *  session.stats.lastInputTokens to a local estimate of the wire body so the
 *  next prepare() lands in the kernel's emergency band (truncate.threshold =
 *  0.95) and truncates large tool results server-side — the rescue that breaks
 *  the relay-5xx deadlock (#1493 refines the arm to the OUTBOUND payload size
 *  so fitting payloads don't over-trigger). The arm STAYS load-bearing:
 *  removing it re-deadlocks exactly those sessions.
 *  #1839: the arm stays ESTIMATE-grade and the ghost it once caused is killed
 *  at the reader, not by deleting the arm — while any usage-grade anchor
 *  exists, effectiveTokenCount's anchor branch prefers lastUsageGradeTokens
 *  over every estimate-grade value, so the arm can no longer reach the nudge
 *  denominator, the display or the preflight floors (pre-fix, one aborted turn
 *  armed 719521 against a real input of 143419 and the inflated denominator
 *  persisted ~23 min). Anchor-less sessions (fresh / silent backends) size on
 *  the per-turn min(localInputEstimate, raw) views, where the arm guarantees a
 *  near-window payload still crosses the emergency band on retry. The next
 *  real usage report overwrites it. */
const TRANSIENT_CAPACITY_5XX_RE =
    /\b(?:no\s+capacity\s+available|model_capacity_exhausted|overloaded(?:_error)?|service\s+(?:is\s+)?(?:currently\s+)?unavailable|temporarily\s+unavailable)\b|"status"\s*:\s*"UNAVAILABLE"|服务暂时不可用|容量不足|算力不足/i;

/** Detect 503/529 upstream capacity/availability errors that are explicitly NOT
 *  context-overflow rejections so they never falsely arm emergency shrink. */
export function isNonOverflowTransient5xx(status: number, bodyText: string): boolean {
    if (status !== 503 && status !== 529) return false;
    if (!bodyText || inspectContextOverflow(status, bodyText).isOverflow) return false;
    return TRANSIENT_CAPACITY_5XX_RE.test(bodyText);
}

const PRE_PAYLOAD_NETWORK_FAILURE_KINDS: ReadonlySet<UpstreamFailureKind> = new Set([
    "dns",
    "connect-refused",
    "connect-timeout",
    "upstream-unreachable",
    "tls",
]);
const PRE_TLS_RESET_RE = /before secure tls connection was established/i;

/** Detect transport failures that failed before the HTTP request payload could
 *  reach the upstream (DNS, TCP connect, TLS handshake, pre-TLS socket reset),
 *  so local outage/network drops never falsely arm emergency shrink. */
export function isPrePayloadNetworkFailure(failureKind?: UpstreamFailureKind, error?: unknown): boolean {
    if (failureKind !== undefined && PRE_PAYLOAD_NETWORK_FAILURE_KINDS.has(failureKind)) {
        return true;
    }
    if (
        failureKind === undefined ||
        failureKind === "upstream-reset" ||
        failureKind === "proxy-reset" ||
        failureKind === "unknown"
    ) {
        const seen = new Set<unknown>();
        const stack: Array<{ err: unknown; depth: number }> = [{ err: error, depth: 0 }];
        while (stack.length > 0) {
            const { err, depth } = stack.pop()!;
            if (!(err instanceof Error) || depth >= 8 || seen.has(err)) continue;
            seen.add(err);
            if (PRE_TLS_RESET_RE.test(err.message)) return true;
            const next = err as Error & { cause?: unknown; errors?: unknown };
            if (next.cause !== undefined) stack.push({ err: next.cause, depth: depth + 1 });
            if (Array.isArray(next.errors)) {
                for (const sub of next.errors) stack.push({ err: sub, depth: depth + 1 });
            }
        }
    }
    return false;
}

/** Decide whether a usage-less transport/5xx failure should arm emergency shrink.
 *  Skips explicit transient capacity 503/529 errors, pre-payload connect/TLS
 *  network failures, and low-water payloads (<50% of the declared context window),
 *  while preserving #604 self-heal for high-water generic 5xx/post-connect
 *  network failures and all overflow-marked 5xx bodies. */
export function shouldArmFailureShrink(opts: {
    est: number;
    payloadEst?: number;
    window?: number;
    status?: number;
    bodyText?: string;
    failureKind?: UpstreamFailureKind;
    error?: unknown;
}): { arm: boolean; skipReason?: string } {
    if (!Number.isFinite(opts.est) || opts.est <= 0) {
        return { arm: false, skipReason: "invalid-estimate" };
    }
    if (opts.status !== undefined && opts.bodyText !== undefined) {
        if (inspectContextOverflow(opts.status, opts.bodyText).isOverflow) {
            return { arm: true };
        }
        if (isNonOverflowTransient5xx(opts.status, opts.bodyText)) {
            return { arm: false, skipReason: "transient-capacity-5xx" };
        }
    }
    if (isPrePayloadNetworkFailure(opts.failureKind, opts.error)) {
        return { arm: false, skipReason: "pre-payload-network-failure" };
    }
    const gateEst =
        typeof opts.payloadEst === "number" && Number.isFinite(opts.payloadEst) && opts.payloadEst > 0
            ? opts.payloadEst
            : opts.est;
    if (
        typeof opts.window === "number" &&
        Number.isFinite(opts.window) &&
        opts.window > 0 &&
        gateEst < Math.floor(opts.window * 0.5)
    ) {
        return { arm: false, skipReason: "below-half-window" };
    }
    return { arm: true };
}

export function armFailureShrink(
    prepared: Prepared,
    log: (level: string, msg: string) => void,
    reason: string,
    est: number,
    detail?: { status?: number; bodyText?: string; payloadEst?: number; failureKind?: UpstreamFailureKind; error?: unknown },
): boolean {
    const s = prepared.session;
    const windowLimit =
        typeof s.metadata.effectiveContextLimit === "number" && s.metadata.effectiveContextLimit > 0
            ? s.metadata.effectiveContextLimit
            : undefined;
    const decision = shouldArmFailureShrink({
        est,
        payloadEst: detail?.payloadEst,
        window: windowLimit,
        status: detail?.status,
        bodyText: detail?.bodyText,
        failureKind: detail?.failureKind,
        error: detail?.error,
    });
    if (!decision.arm) {
        if (decision.skipReason !== "invalid-estimate") {
            const payloadNote = detail?.payloadEst !== undefined ? `, payloadEst=${detail.payloadEst}` : "";
            log("debug", `[${s.id}] ${reason} with no usage report — skipped emergency shrink arm (${decision.skipReason}, est=${est}${payloadNote}${windowLimit ? `, window=${windowLimit}` : ""})`);
        }
        return false;
    }
    // An upstream-proven ceiling (overflow-arm) plus its route-origin evidence
    // must never be demoted by a local payload estimate: demoting it back to
    // "estimate" drops baselineFloorRaw below the probe threshold and re-fires
    // the forward-probe loop every turn (#2484). usage→estimate overwrite stays
    // the intended #604 behavior for generic failures with no overflow marker.
    if (s.stats.lastInputTokensSource === "overflow-arm") return false;
    if (est > s.stats.lastInputTokens) {
        s.stats.lastInputTokens = est;
        s.stats.lastInputTokensSource = "estimate";
        // #3148: the armed state used to be visible only in this warn line —
        // record it on the session so acp_status can show it to the host/model.
        // Cleared by the next real usage report (settleUsageReport).
        s.stats.emergencyShrinkAt = Date.now();
        s.stats.emergencyShrinkEstimate = est;
        // The error path returns before forward()'s trailing markDirty — the
        // arm must schedule its OWN save or it is lost on restart.
        markDirty(s);
        log("warn", `[${s.id}] ${reason} with no usage report — armed emergency shrink with local estimate ${est} tokens`);
        return true;
    }
    return false;
}

// #987/#1195: arm the one-shot emergency shrink (declared window unchanged,
// nothing persisted/learned) — shared by the same-request overflow retry
// and the !ok passthrough exactly once per request.
export function armOverflowShrink(
    prepared: Prepared,
    upstreamUrl: string,
    log: (level: string, msg: string) => void,
    info: ContextOverflowInfo,
    overflowState: { overflowArmed: boolean },
): void {
    if (overflowState.overflowArmed || !info.isOverflow) return;
    overflowState.overflowArmed = true;
    const s = prepared.session;
    let reqModel: string | undefined;
    let rawBody: string | undefined;
    try {
        rawBody = typeof prepared.body === "string" ? prepared.body : prepared.body.toString("utf8");
        const parsedBody = JSON.parse(rawBody) as Record<string, unknown>;
        reqModel = typeof parsedBody.model === "string" && parsedBody.model !== "" ? parsedBody.model : undefined;
    } catch {
        reqModel = undefined;
    }
    if (!reqModel) {
        reqModel =
            typeof prepared.model === "string" && prepared.model !== ""
                ? prepared.model
                : typeof prepared.google?.model === "string" && prepared.google.model !== ""
                  ? prepared.google.model
                  : undefined;
    }
    if (info.window) {
        // Arm the emergency shrink at EXACTLY the stated window: the
        // upstream just proved a turn cannot succeed above it, so the
        // next turn's kernel emergency nudge + tool-result truncate
        // must fire. #857: a number the upstream itself stated bounds
        // the payload (never a content estimate). #1839: it is still an
        // ARM, not a billing report — tag it "overflow-arm", never
        // "usage" (the only tier trusted unconditionally);
        // effectiveTokenCount's fast path and the #496 forward-once gate
        // accept it as rescue-grade, everything else usage-gated keeps
        // excluding it. A real usage report on the next successful turn
        // overwrites it.
        //
        // #3738: the armed value must be ≤ the limit the kernel actually
        // JUDGES against, or the arm can never trigger the fold it
        // exists to cause. The kernel judges against reqConfig's
        // output-headroom-RESERVED window, recorded per-request as
        // `session.metadata.reservedContextLimit` (#4205 split the display
        // off into the unreserved `effectiveContextLimit`), e.g. 1,048,576
        // - 256,000 = 792,576 — while `info.window` is the RAW stated
        // window (1,048,576). A
        // live limb hit exactly this: upstream 400 "maximum context
        // length is 1048576 ... you requested 1097304 (841304 in the
        // messages, 256000 in the completion)", the arm sat at 1,048,576
        // which is ABOVE the 792,576 judging limit, so the emergency /
        // over-limit bands read the arm as "still fits" and the client
        // re-sent the same oversized history every turn — 400 forever.
        // Clamping to min(stated, reserved) keeps the arm upstream-truth
        // when the two agree, and only bites when a reservation exists.
        //
        // #3450: when the body states the REJECTED PAYLOAD'S OWN size
        // ("N in the messages"), book THAT as the armed baseline — the
        // window is a ceiling, not a measurement; arming at the ceiling
        // made preflight see "payload ~window, deficit 0" while the real
        // payload sat above its local estimate and the re-forward died.
        // The #3738 clamp then caps that measurement at the judging limit
        // (a stated count exceeds the reserved limit exactly when the
        // completion share pushed the total over the window).
        const measured = typeof info.requestedMessages === "number" && info.requestedMessages > 0 ? info.requestedMessages : undefined;
        const judgingLimit = typeof s.metadata.reservedContextLimit === "number" && s.metadata.reservedContextLimit > 0
            ? s.metadata.reservedContextLimit
            : typeof s.metadata.effectiveContextLimit === "number" && s.metadata.effectiveContextLimit > 0 ? s.metadata.effectiveContextLimit : 0;
        const unclampedBaseline = measured ?? info.window;
        const armedBaseline = judgingLimit > 0 && judgingLimit < unclampedBaseline ? judgingLimit : unclampedBaseline;
        s.stats.lastInputTokens = armedBaseline;
        s.stats.lastInputTokensSource = "overflow-arm";
        // #2313: the rejection came from THIS upstream — stamp the
        // evidence origin so the #1933 F2 route gate (and the #2313
        // probe-forward gate) treat the arm as current-route evidence
        // instead of demoting it against a stale settle origin.
        s.stats.lastInputTokensOrigin = normalizeUpstreamOrigin(upstreamUrl);
        if (typeof reqModel === "string" && reqModel !== "") s.stats.lastInputTokensModel = reqModel;
        // #1110: record the arm SEPARATELY so the side-request guard
        // can read it without ever touching the nudge baseline. The guard
        // keeps the CEILING even when the baseline books a measured or
        // clamped value (#3450) — it must never clamp below what the
        // upstream proved, and it reserves each side request's own output
        // from this value itself, so feeding it a pre-reserved number
        // would double-subtract the headroom.
        s.stats.overflowArmTokens = info.window;
        // #3450: the completion share proves this provider bills OUTPUT
        // against the same wall — remember it so preflight folds against
        // window − completion (the foldable quantity is MESSAGES).
        const reserve = typeof info.requestedCompletion === "number" && info.requestedCompletion > 0 ? info.requestedCompletion : undefined;
        if (reserve !== undefined) {
            s.stats.overflowArmCompletionReserve = reserve;
            // #3450 follow-up: same evidence on the provider's lifetime —
            // the arm retires on the next usage report (#1110), this must
            // not (see provenCompletionReserve). Scoped to the origin+model.
            const provenOrigin = normalizeUpstreamOrigin(upstreamUrl);
            if (provenOrigin !== undefined && reqModel !== undefined) {
                s.stats.provenCompletionWall = reserve;
                s.stats.provenCompletionWallOrigin = provenOrigin;
                s.stats.provenCompletionWallModel = reqModel;
            }
        }
        // #3450: one-time mismatch warning — the upstream-stated window
        // differs from the window bili actually judges on. #4205: compare
        // against the UNRESERVED declaration, so routes that reserve output
        // headroom no longer warn on every arm just because R < N.
        const declaredWindow = typeof s.metadata.effectiveContextLimit === "number" ? s.metadata.effectiveContextLimit : 0;
        if (declaredWindow > 0 && declaredWindow !== info.window && !s.stats.overflowArmMismatchWarned) {
            s.stats.overflowArmMismatchWarned = true;
            log("warn", `[${s.id}] upstream-stated window ${info.window} differs from the declared window in use (${declaredWindow}, model=${reqModel ?? "unknown"}) — folding targets the smallest of the stated window, the declared window and the per-route output reservation; set compress.modelContextLimit if the declaration is wrong (#3450)`);
        }
        log("warn", `[${s.id}] upstream context overflow (model=${reqModel ?? "unknown"}) — window ${info.window} stated upstream${measured !== undefined ? `, rejected payload ~${measured} tokens stated` : ""}${reserve !== undefined ? `, completion reservation ${reserve} tokens` : ""}; armed emergency shrink at ${armedBaseline}${armedBaseline < unclampedBaseline ? ` (clamped to the judging limit ${judgingLimit}, #3738)` : ""}, declared window unchanged (#987)`);
        // #3900/#4079: the stated count is a usage-grade measurement of
        // the exact rejected body (#3450) whose local estimate prepare
        // recorded as the pending k̂ pair — feed it into the SAME ring a
        // usage settle uses, so the estimator learns even on a route that
        // only ever overflows and the next preflight judges "doesn't fit"
        // on the corrected calibre instead of re-forwarding the same body
        // forever. The refold below re-runs prepare and re-notes a fresh
        // pair for the folded body (#1195), so retiring the consumed pair
        // here cannot mispair a later report.
        if (measured !== undefined) settleOverflowCalibration(s, measured, upstreamUrl);
    } else {
        // No window number stated — nothing to learn (and #987
        // removed the learner anyway), but the rejection itself is
        // evidence at the size actually sent: arm at
        // min(declared, payload estimate). A payload BELOW the
        // declared window being rejected means the declaration is
        // wrong (or the upstream is flaky) — arming at the payload's
        // own size never over-triggers, while a payload OVER the
        // declared window arms at the declaration — which is what
        // the #496 image-relay forward-once gate needs to break the
        // #488 400 loop after exactly one rejected forward.
        // #4205: arm against the JUDGING (reserved) window so the #3738
        // invariant holds here too; pre-#4205 persisted sessions carry that
        // value in effectiveContextLimit (the field then held R), hence the
        // fallback.
        const judging = typeof s.metadata.reservedContextLimit === "number" && s.metadata.reservedContextLimit > 0
            ? s.metadata.reservedContextLimit
            : typeof s.metadata.effectiveContextLimit === "number" ? s.metadata.effectiveContextLimit : 0;
        let est = 0;
        try {
            // #1492: same CJK-aware lower bound as armFailureShrink.
            est = defaultCountTokens(rawBody ?? "");
        } catch { est = 0; }
        const arm = Math.max(0, Math.min(judging, Number.isFinite(est) ? est : judging));
        if (arm > 0) {
            s.stats.lastInputTokens = arm;
            // #1839: an estimate promoted to "usage" would enter the nudge
            // denominator unconditionally — tag it "overflow-arm" instead
            // (still accepted by effectiveTokenCount + the #496 gate).
            s.stats.lastInputTokensSource = "overflow-arm";
            s.stats.overflowArmTokens = arm; // #1110: guard reads this, not the baseline
            s.stats.lastInputTokensOrigin = normalizeUpstreamOrigin(upstreamUrl); // #2313: same-route evidence, see the window branch above
            if (typeof reqModel === "string" && reqModel !== "") s.stats.lastInputTokensModel = reqModel;
        }
        log("warn", `[${s.id}] upstream context overflow (window not parseable, model=${reqModel ?? "unknown"}) — armed emergency shrink at ~${arm} tokens (min of judging window ${judging} and payload estimate), nothing learned (#987): ${info.message}`);
    }
    // The armed emergency (lastInputTokens) lives in memory only
    // until scheduled — the error path returns before forward()'s
    // trailing markDirty, so schedule the save HERE or the arm is
    // lost on restart.
    markDirty(s);
}

interface HandleNonOkUpstreamResponseInput {
    req: http.IncomingMessage;
    res: http.ServerResponse;
    opts: ProxyOptions;
    route?: ReturnType<typeof resolveUpstream>;
    upstream: Response;
    upstreamUrl: string;
    respHeaders: Record<string, string>;
    prepared: Prepared | null;
    wireBody: Buffer | string;
    isCountTokensReq: boolean;
    preSendEstimateSnapshot: OutboundEstimateSnapshot | undefined;
    overflowState: { overflowArmed: boolean };
    nudgeTracker: NudgeBookingTracker;
    clearUpstreamTimer: () => void;
    log: (level: string, msg: string) => void;
}

export async function handleNonOkUpstreamResponse(input: HandleNonOkUpstreamResponseInput): Promise<void> {
    const {
        req,
        res,
        opts,
        route,
        upstream,
        upstreamUrl,
        respHeaders,
        prepared,
        wireBody,
        isCountTokensReq,
        preSendEstimateSnapshot,
        overflowState,
        nudgeTracker,
        clearUpstreamTimer,
        log,
    } = input;
    // Buffer the (small) error body so a context overflow can be detected:
    // when the configured window is wrong (e.g. the 200k fallback for an
    // unknown model on a relay) an upstream 400 is the only reliable signal
    // that the real window is smaller. Learn the window, arm an emergency
    // shrink for the next turn, then pass the error through verbatim. When
    // the #1195 same-request refold above already ran, this is the
    // passthrough of last resort (retry rejected / nothing foldable).
    let errBody: Buffer | null = null;
    if (upstream.body) {
        try {
            errBody = await readStreamToBuffer(upstream.body);
        } catch {
            errBody = null; // body consumed/broken — respond with status only
        }
    }
    const bodyText = errBody ? errBody.toString("utf8") : "";
    let markerlessOverflow = false;
    if (prepared?.session && errBody && !isCountTokensReq) {
        const s = prepared.session;
        const errText = bodyText;
        const info = inspectContextOverflow(upstream.status, errText);
        if (info.isOverflow) {
            armOverflowShrink(prepared, upstreamUrl, log, info, overflowState);
        } else if (isMarkerlessOverflowReject(upstream.status, errText)) {
            markerlessOverflow = true;
            // #4452: a 413 IS the payload-size verdict, yet this body carries no
            // parseable marker, so bili's self-heal cannot engage from it — name that
            // here (+ the last meter reading) so a body-rewriting gateway's silent
            // starvation is diagnosable from the log rather than the opaque line
            // further down. Only 413 reaches this branch: an unmarked 400 is the
            // generic malformed/schema-rejected bucket across relays and says nothing
            // about size, so it is never diagnosed as overflow here (see
            // isMarkerlessOverflowReject).
            const est = s.stats.lastInputTokens > 0 ? s.stats.lastInputTokens : 0;
            const win = typeof s.metadata.effectiveContextLimit === "number" && s.metadata.effectiveContextLimit > 0 ? s.metadata.effectiveContextLimit : 0;
            const meterNote = est > 0 && win > 0 ? `; last settled input ~${Math.round(est)} vs effective window ${win}` : "";
            log("warn", `[${s.id}] ← upstream ${upstream.status} carries no parseable overflow marker (an intermediate gateway rewrote the payload-size rejection body?) — bili's overflow self-heal (refold / emergency-shrink / window-learn) CANNOT engage from this rejection${meterNote}; repeated at similar size = calibration-starved route (#4452)`);
        }
    }
    // #604: relay/gateway 5xx — no usage report will arrive, so arm the
    // emergency shrink with a local estimate of the wire body we just sent
    // (see armFailureShrink for the deadlock this breaks). A generic relay
    // error carries no overflow marker or window number, so this is its only
    // self-heal path; a 5xx whose body DOES match an overflow marker was
    // already armed by the overflow path above, and armFailureShrink's
    // overflow-arm guard keeps this estimate from demoting that ceiling (#2484).
    let failureShrinkArmed = false;
    if (prepared?.session && upstream.status >= 500 && !isCountTokensReq) {
        const errBreakdown = outboundPayloadBreakdown(prepared, opts, route, req.url ?? "");
        failureShrinkArmed = armFailureShrink(
            prepared,
            log,
            `upstream ${upstream.status}`,
            errBreakdown.armEstimate,
            { status: upstream.status, bodyText, payloadEst: errBreakdown.payloadEstimate },
        );
    }
    // Non-overflow / transient upstream errors (429, capacity 503/529, low-water
    // 5xx, ordinary non-overflow 4xx) produce no usage report: restore the prior
    // usage-grade anchor so the immediate retry does not trip usageAnchorCycleStale
    // and misjudge the session against an uncalibrated ~3x char upper bound.
    if (
        prepared?.session &&
        !isCountTokensReq &&
        !overflowState.overflowArmed &&
        !markerlessOverflow &&
        !failureShrinkArmed &&
        restoreOutboundContextEstimatesOnAbort(prepared.session, preSendEstimateSnapshot)
    ) {
        markDirty(prepared.session);
    }
    // #174: always log a non-2xx upstream response (status + request-id +
    // body snippet) — a 4xx/5xx with zero log trace is a diagnostic
    // black hole (issue #2).
    const errSid = prepared?.session.id ?? "unknown";
    const reqId = upstream.headers.get("x-request-id") ?? upstream.headers.get("request-id");
    const reqIdText = reqId ? ` request-id=${reqId}` : "";
    let snippet = bodyText.slice(0, 600).replace(/\s+/g, " ").trim();
    if (bodyText.length > 600) snippet += " …";
    if (!snippet) snippet = "(no body)";
    // #4452: a relay that fans out to several targets answers a total failure
    // with ONE aggregate body whose real cause sits in the LAST attempt's
    // `details.error.message` — past the 600-byte snippet above, so the log
    // showed only "all targets failed". Append that single terminal cause
    // (bounded + credential-scrubbed by the helper; empty when absent, leaving
    // this line byte-identical to before). Read-only: no recovery decision
    // here depends on it.
    const terminalCause = rejectionDiagnosticSuffix(bodyText);
    loggerLog("warn", `[${errSid}] ← upstream ${upstream.status}${reqIdText}: ${snippet}${terminalCause}`);
    if (prepared?.session && !isCountTokensReq && (upstream.status >= 500 || upstream.status === 429)) {
        noteUpstreamErrorForTtl(prepared.session);
    }
    // #7537 (owner ruling 2026-11-22): local estimate-refusals are gone —
    // when the UPSTREAM itself rejects the body as too large, its verdict
    // is authoritative. bili logs its own measurement as evidence and marks
    // the response non-retryable via HEADERS so status-code-driven hosts
    // don't retry-loop an unchanged body the upstream already rejected
    // (burning rate limits). Log always; headers only for non-stream, not-
    // yet-sent responses. The upstream BODY passes through byte-identical:
    // verbatim pass-through is a pinned contract (#1195 B,
    // request-input-lifetime), so no body merge. The anti-loop protection
    // for the truly-doomed payload lives in preflight's evidence branch
    // (deterministic exhaustion against a proven wall → local 413 after
    // the arm stamps, #496/#767/#857).
    const SIZE_ERROR_RE = /request entity too large|payload.*too (large|big)|body too (large|big)|too many (tokens|messages|bytes)|exceeds? (the |a |your )?(maximum|limit|allowed|context)|context (length|window|size)|input is too long|maximum context length|token (limit|count|budget)|content is too long|message\[?s?\]?.*(too long|exceed)/i;
    const upstreamSizeVerdict = upstream.status === 413 || (upstream.status === 400 && SIZE_ERROR_RE.test(bodyText));
    if (prepared && upstreamSizeVerdict) {
        const sizeMeasured = measuredOutbound(prepared);
        const declaredWindow = typeof prepared.session.metadata.effectiveContextLimit === "number" && prepared.session.metadata.effectiveContextLimit > 0
            ? prepared.session.metadata.effectiveContextLimit
            : 0;
        const inboundBytes = typeof wireBody === "string" ? wireBody.length : wireBody ? wireBody.length : 0;
        log("warn", `[${errSid}] upstream size verdict ${upstream.status} (authoritative per #7537): bili measured outbound ~${sizeMeasured?.tokens?.toLocaleString("en-US") ?? "n/a"} TEXT tokens${sizeMeasured?.breakdown ? ` (${measuredBreakdownClause(sizeMeasured.breakdown)})` : ""}, inbound ${inboundBytes.toLocaleString("en-US")} bytes, effective window ${declaredWindow.toLocaleString("en-US")} (model=${prepared.model ?? "unknown"}); marking non-retryable via headers to stop host retry loops — the upstream body passes through verbatim`);
        if (!res.headersSent && req.method !== "GET" && req.method !== "HEAD") {
            respHeaders["x-bili-cause"] = "upstream-size";
            respHeaders["x-bili-retryable"] = "false";
        }
    }
    if (prepared?.session && upstream.status >= 400 && upstream.status < 500) {
        if (prepared.nudgeStampsBefore) rejectNudge(prepared.session, prepared.nudgeStampsBefore, upstream.status);
        nudgeTracker.rollback(prepared, { restoreStamps: false });
    } else {
        nudgeTracker.rollback(prepared);
    }
    if (prepared?.session && rollbackBatchPruneForPrepared(prepared)) {
        markDirty(prepared.session);
    }
    // #762: persist the exact forwarded body on 4xx (env-gated: BILI_DUMP_4XX=1).
    if (upstream.status >= 400 && upstream.status < 500) {
        dumpRejectedBody(upstream.status, errSid, wireBody);
    }
    if (res.headersSent) {
        // #568: the preflight hold already committed 200 early — the status can no
        // longer change, so deliver the upstream failure in-band (protocol error
        // event for streams; verbatim error body under 200 otherwise).
        if (prepared?.stream) {
            emitStreamError(res, prepared.protocol, `upstream HTTP ${upstream.status}: ${snippet}`, (m) => loggerLog("info", m), opts.streamErrorShape);
        } else {
            try { res.end(errBody ?? undefined); } catch { /* client gone */ }
        }
        clearUpstreamTimer();
        return;
    }
    const errHeaders: Record<string, string> = { ...respHeaders };
    // Drop the upstream framing headers unconditionally: when errBody is
    // present a fixed-length write replaces them, and when errBody is
    // null (broken body stream) the response ends with no body — a
    // content-length/transfer-encoding claiming bytes that never arrive
    // would leave the client on a broken response.
    delete errHeaders["content-length"];
    delete errHeaders["transfer-encoding"];
    res.writeHead(upstream.status, errHeaders);
    res.end(errBody ?? undefined);
    clearUpstreamTimer();
}
