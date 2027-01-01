// Session-locked prepare + preflight pipeline closure and overflow refold reconciliation (split from src/server/handle.ts).

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import type { BiliMessage, GoogleRequestBody } from "acp-kernel/wire";
import { stabilizeGoogleMessageIds } from "./google-media-stabilize.js";
import { resolveCompress, type CompressSettings } from "../compress-settings.js";
import { storeUnpromptedGate } from "../unprompted-gate.js";
import { findRoute } from "../config.js";
import { peekRegistryPriceProfile } from "../registry.js";
import { stampBillingPrice } from "../billing.js";
import { maskHeadersForLog, maskUrlsInText } from "../log-mask.js";
import { buildIncomingImageIndex, pruneRetrieveImgExports, refreshIncomingImageIndex, type IndexedImage } from "../image-restore.js";
import { biliToolsDeclaredOnWire, countBiliToolUses, evaluateSelfHealRound } from "../session-self-heal.js";
import { markDirty, noteV1ContinuationReplayLookup, readLiveV1ContinuationReplay, restoreNudgeStamps, storeEffectiveConfig, tickPostRebuildAnchor, type Session } from "../session.js";
import { rollbackBreakerRescued } from "../stream.js";
import { rollbackBatchPruneForPrepared } from "../batch-prune-policy.js";
import { rollbackSystemPromptFingerprint } from "../fold-reconcile.js";
import { restorePressureNudgeGate } from "./budget.js";
import { compressFoldSignature } from "../nudge-latch.js";
import { storeEffectiveSearchPlanAware } from "../decompress-shared.js";
import { gcDumpDirIfConfigured } from "../state-gc.js";
import { emitPreflightError } from "../stream-error.js";
import { provenCompletionReserve, type WireProtocol } from "../util.js";
import { noInjectTool as knobNoInjectTool, rawDumpDir as knobRawDumpDir } from "../knobs.js";
import { findV1Continuation, spliceV1ContinuationInner, v1ReplayDigest, v1ReplayIdentity } from "../v1internal.js";
import { safeSessionId } from "./headers.js";
import { measureGoogleRebuild } from "./token-estimate.js";
import { prepareGoogle, prepareGoogleCountTokens } from "./prepare-google.js";
import { DUMP_PLAINTEXT_BANNER } from "../dump-banner.js";
import { bodyDumpEnabled, logDumpFailure } from "./observability.js";
import { yieldToEventLoop } from "../yield-loop.js";
import { storeEffectiveCcr, storeEffectiveImageRescale } from "../ccr-store.js";
import { googlePathKind } from "./routing.js";
import { isPreflightFailFast, preflightCompressIfNeeded } from "./preflight-gate.js";
import type { Prepared } from "./prepared.js";
import { logRequestCost } from "./request-cost.js";
import { memProbe, type InboundRequest, type RequestEnv } from "./handle-inbound.js";
import type { InitialWindowConfig, SessionHeadroomResult } from "./handle-window.js";
import type { BoundSession } from "./handle-session.js";

interface PreparedPipelineResult {
    body: string | Buffer;
    prepared: Prepared | null;
}

interface PreparedPipelineInput {
    req: http.IncomingMessage;
    res: http.ServerResponse;
    env: RequestEnv;
    inbound: InboundRequest;
    protocol: WireProtocol;
    initial: InitialWindowConfig;
    bound: BoundSession;
    headroom: SessionHeadroomResult;
    decodingSignal: AbortSignal;
    onPrepared: (prepared: Prepared) => void;
}

export type PreparedPipelineRunner = (
    respondFailFast: boolean,
    overflowWindow?: number,
) => Promise<PreparedPipelineResult | null>;

export function createPreparedPipeline(input: PreparedPipelineInput): PreparedPipelineRunner {
    // #4753: NEVER destructure or cache inbound.bodyBuffer or inbound.parsed in
    // this outer closure scope — read them dynamically inside the returned
    // runner so releaseRequestInput() mutating inbound.bodyBuffer / inbound.parsed
    // drops all input references once streaming starts.
    const { req, res, env, inbound, protocol, initial, bound, headroom, decodingSignal, onPrepared } = input;
    const { opts, core, log, instanceId } = env;
    const {
        urlPath,
        responsesCompact,
        route,
        upstreamOrigin,
        providerDestUrl,
        googleModel,
        reqT0,
        bodyDoneT0,
        tunnelDnsMs,
        inboundBytes,
        countTokens,
        v1Meta,
        v1Model,
        bodyMayCarryImages,
        inboundMsgs,
        requestModel,
    } = inbound;
    const {
        resolvedNativeWindow,
        windowShrinkReason,
        reqPrompts,
        reqSurface,
        reqSurfacePack,
        resolvedSearchPlanAware,
        reqModelId,
    } = initial;
    const {
        session,
        anonAffinity,
        affinity,
        pendingRawInputTokens,
        pendingCcrCfg,
        pendingImageRescale,
        headroomCap,
    } = bound;
    const {
        requestEffectiveConfig,
        nativeWindow,
        wsSourceForLog,
        pendingWindowFallback,
        pendingWindowResolution,
        headroomOrigin,
        skipForV1Internal,
    } = headroom;
    const imageIds = (msgs: BiliMessage[]) => stabilizeGoogleMessageIds(session, msgs, { readonly: true }).messages;
    let activeReqConfig = headroom.reqConfig;
    // #2155: self-heal evaluates once per HTTP request — the refold
    // re-runs prepare below but must not double-count a round.
    let selfHealRoundDone = false;
    // #5683: this round's merged three-level compress settings, captured
    // so the post-prepare gate stamp below can read the policy knobs.
    let preparedCs: CompressSettings | undefined;
    let replayIdentity: Prepared["v1ReplayIdentity"];
    let billing: Prepared["billing"];
    const priceHost = (() => { try { return new URL(route?.rewrittenUrl ?? upstreamOrigin).host; } catch { return undefined; } })();

    return async (respondFailFast, overflowWindow): Promise<PreparedPipelineResult | null> => {
        if (decodingSignal.aborted || res.destroyed || res.writableEnded) {
            return null;
        }
        if (overflowWindow === undefined) {
            session.meta.activePack = reqSurfacePack;
            delete session.meta.summaryInstructions;
            if (pendingRawInputTokens !== undefined) {
                session.metadata.rawInputTokens = pendingRawInputTokens;
            }
            storeEffectiveCcr(session, pendingCcrCfg);
            storeEffectiveImageRescale(session, pendingImageRescale);
            storeEffectiveSearchPlanAware(session, resolvedSearchPlanAware);
            if (pendingWindowFallback !== undefined) {
                session.metadata.windowFallbackModels = {
                    ...((session.metadata.windowFallbackModels ?? {}) as Record<string, number>),
                    [pendingWindowFallback.model]: pendingWindowFallback.window,
                };
            }
            if (pendingWindowResolution !== undefined && session.metadata) {
                session.metadata.lastWindowResolution = pendingWindowResolution;
            }
            session.metadata.effectiveContextLimit = nativeWindow;
            session.metadata.reservedContextLimit = requestEffectiveConfig.modelContextLimit;
            if (reqModelId !== undefined) session.metadata.lastModel = reqModelId;
            session.metadata.lastWindowSource = wsSourceForLog ?? null;
            storeEffectiveConfig(session, requestEffectiveConfig);
        }
        // Resolve once per client request, including continuation fast paths.
        // A late overflow refold must not reprice a send or another request.
        billing ??= stampBillingPrice(session, requestModel, priceHost);
        // #6963: a v1internal continuation leg (continuationToken present)
        // must reach upstream BYTE-IDENTICAL to the input the token was
        // minted for — bili's own leg-1 egress. Re-running the stateful
        // pipeline (nudge / status line / ACP tag re-render / output
        // clamp) mutates the body and upstream 400s the leg ("does not
        // match the continuation token"). Replay the cached egress inner,
        // splicing back only the client's fresh maxOutputTokens and the
        // token itself. Cache miss (restart / first leg) falls through to
        // the full pipeline — pre-fix behavior.
        const v1ParsedInner = (typeof inbound.parsed === "object" && inbound.parsed !== null ? inbound.parsed : null) as Record<string, unknown> | null;
        const v1Cont = v1Meta !== undefined && protocol === "google" && !countTokens && v1ParsedInner !== null
            ? findV1Continuation(v1Meta, v1ParsedInner)
            : undefined;
        if (v1Meta && protocol === "google" && !countTokens && v1ParsedInner) {
            replayIdentity ??= v1ReplayIdentity(upstreamOrigin, v1Meta, v1ParsedInner);
        }
        if (v1Cont !== undefined && replayIdentity) {
            const { replay: v1Replay, expiredAgeMs } = readLiveV1ContinuationReplay(session, Date.now(), {
                ...replayIdentity, token: v1ReplayDigest(v1Cont.value),
            });
            if (expiredAgeMs !== undefined) {
                log("info", `[${session.id}] v1internal continuation replay: cached egress inner expired (age ${expiredAgeMs}ms) — running full pipeline`);
            }
            let replayInner: Record<string, unknown> | undefined;
            if (v1Replay !== undefined && v1ParsedInner !== null) {
                try {
                    replayInner = spliceV1ContinuationInner(JSON.parse(v1Replay.body) as Record<string, unknown>, v1ParsedInner, v1Cont);
                } catch {
                    log("warn", `[${session.id}] v1internal continuation replay: cached egress inner is not valid JSON — running full pipeline`);
                }
            }
            if (respondFailFast) noteV1ContinuationReplayLookup(replayInner !== undefined);
            if (replayInner !== undefined && v1Replay !== undefined) {
                const outbound = JSON.stringify(replayInner);
                log("info", `[${session.id}] v1internal continuation leg: replaying cached egress inner (${v1Replay.body.length} bytes, age ${Date.now() - v1Replay.at}ms), pipeline skipped`);
                const replayPrepared: Prepared = {
                    body: outbound,
                    parsedBody: replayInner,
                    session,
                    processedMessages: v1Replay.processedMessages ?? [],
                    originalMessages: v1Replay.originalMessages ?? [],
                    ...(v1Replay.judgeBaseline ? { judgeBaseline: v1Replay.judgeBaseline } : {}),
                    protocol: "google",
                    stream: googlePathKind(urlPath) === "stream-generate",
                    compressInjected: v1Replay.compressInjected ?? false,
                    continuationReplay: true,
                    v1ReplayIdentity: v1Replay.identity,
                    v1ReplaySourceSeq: v1Replay.sendSeq,
                    model: v1Model ?? googleModel,
                    billing,
                    ...(v1Replay.google ? { google: v1Replay.google } : {}),
                    ...(v1Replay.prompts !== undefined ? { prompts: v1Replay.prompts as Prepared["prompts"] } : {}),
                    ...(v1Replay.surface !== undefined ? { surface: v1Replay.surface as Prepared["surface"] } : {}),
                    ...(v1Replay.mcpDialectNote !== undefined ? { mcpDialectNote: v1Replay.mcpDialectNote } : {}),
                    ...(v1Replay.renderTags !== undefined ? { renderTags: v1Replay.renderTags } : {}),
                    ...(v1Replay.systemNotes ? { systemNotes: v1Replay.systemNotes } : {}),
                    ...(v1Replay.dropReasoning ? { dropReasoning: v1Replay.dropReasoning } : {}),
                    ...(v1Replay.attachedTailMessages ? { attachedTailMessages: v1Replay.attachedTailMessages as Prepared["attachedTailMessages"] } : {}),
                    ...(v1Replay.sanctionedLatchedTexts && v1Replay.sanctionedLatchedTexts.length > 0 ? { sanctionedLatchedTexts: v1Replay.sanctionedLatchedTexts } : {}),
                    ...(v1Replay.sanctionedLatchedMediaFingerprints && v1Replay.sanctionedLatchedMediaFingerprints.length > 0 ? { sanctionedLatchedMediaFingerprints: v1Replay.sanctionedLatchedMediaFingerprints } : {}),
                    ...(v1Replay.pendingNudgeLatch ? { pendingNudgeLatch: v1Replay.pendingNudgeLatch } : {}),
                    ...(v1Replay.pendingTailLatches && v1Replay.pendingTailLatches.length > 0 ? { pendingTailLatches: v1Replay.pendingTailLatches } : {}),
                    ...(v1Replay.pendingMediaTailLatches && v1Replay.pendingMediaTailLatches.length > 0 ? { pendingMediaTailLatches: v1Replay.pendingMediaTailLatches } : {}),
                };
                return { body: outbound, prepared: replayPrepared };
            }
            log("warn", `[${session.id}] v1internal continuation leg without usable cached egress inner (restart?) — running full pipeline; upstream may reject the leg`);
        }
        const runPrepareInner = async (internalRebuild?: boolean): Promise<Prepared> => {
            // #1820: this prepare consumes one unit of post-rebuild anchor
            // validity (the last one deletes it — see session.ts).
            tickPostRebuildAnchor(session);
            const cs = resolveCompress(opts.routes, providerDestUrl, requestModel, opts.compress);
            preparedCs = cs;
            // #1279: cache reports and Batch Prune share the latest session
            // profile. The commit gate compares expected cache-read savings
            // with prefix rewrite cost using r and w. Prefer the merged user
            // profile, then registry prices. Clear a stale profile if neither
            // is available so consumers can apply their own defaults.
            // #4899 follow-up: the two sources carry DIFFERENT UNIT
            // SYSTEMS in one field — user-configured values are
            // dimensionless RATIOS (input ≡ 1), registry fallbacks are
            // absolute $/Mtok. The companion flag records which, so the
            // panel's dollar views can anchor ratios against the
            // session's stamped billing price (or stay tokens-only)
            // while every existing consumer keeps reading the profile
            // verbatim. The flag clears with the profile.
            if (cs.priceProfile !== undefined && Object.keys(cs.priceProfile).length > 0) {
                session.metadata.cachePriceProfile = cs.priceProfile;
                session.metadata.cachePriceProfileAbs = false;
            } else {
                const registryProfile = peekRegistryPriceProfile(requestModel, priceHost);
                if (registryProfile !== undefined) {
                    session.metadata.cachePriceProfile = registryProfile;
                    session.metadata.cachePriceProfileAbs = true;
                } else {
                    delete session.metadata.cachePriceProfile;
                    delete session.metadata.cachePriceProfileAbs;
                }
            }
            const visibilityMarkers = cs.visibilityMarkers ?? true;
            // #1995/#2607: index recoverable historical images by ref from the RAW
            // inbound body on every request — archivable media folds by default
            // and decompress({ imageRef }) must reach those pixels after they
            // leave the wire; latest-wins per request. The post-prepare refresh
            // below merges in refs assigned during this turn's prepare.
            // (The former `stripImages` wire-side removal is gone — default
            // folding is the only path that drops media now. count_tokens
            // requests skip the (pure bookkeeping) index rebuild.)
            // #2824: a provably image-free body yields an empty index
            // without the full-history conversion (today's no-image
            // result, minus the wasted wire→core pass).
            // Eviction rides along (best-effort, throttled to once a minute).
            if (protocol && !countTokens) {
                // Expire first so an old but freshly verified path remains valid through this request.
                if (session.lastImgPrune === undefined || Date.now() - session.lastImgPrune > 60_000) {
                    session.lastImgPrune = Date.now();
                    pruneRetrieveImgExports(session.id);
                }
                session.incomingImageIndex = bodyMayCarryImages
                    ? buildIncomingImageIndex(inbound.parsed, protocol, session.state, session.id, imageIds)
                    : new Map<string, IndexedImage[]>();
            } else if (!countTokens && session.incomingImageIndex) {
                session.incomingImageIndex = undefined;
            }
            const work = inbound.parsed;
            if (!countTokens) {
                const destUrl = providerDestUrl;
                const calibPolicy = findRoute(opts.routes, destUrl)?.calibration;
                session.stats.lastCalibrationPolicy = calibPolicy;
                session.stats.lastCalibrationPolicyOrigin = calibPolicy ? destUrl : undefined;
            }
            const mainAgent = v1Meta?.requestType === "agent" && v1Cont === undefined;
            if (countTokens) {
                return prepareGoogleCountTokens(work as GoogleRequestBody, core, activeReqConfig, log, session, googleModel ?? v1Model,
                    mainAgent && !internalRebuild && req.headers["x-bili-zed-lane"] === undefined, opts.compress.reconcile, upstreamOrigin, opts);
            }
            const liveProvenReserve = provenCompletionReserve(session.stats, headroomOrigin, requestModel ?? (inbound.parsed as { model?: string }).model);
            const googleSeparateOutputBudget = liveProvenReserve === 0 && (headroomCap === 0 || skipForV1Internal);
            // pluginMode = false: Antigravity server-side proxy lane.
            const preparedOut = await prepareGoogle(work as GoogleRequestBody, opts, core, activeReqConfig, reqPrompts, reqSurface, log, session, false, nativeWindow, googleModel ?? v1Model, googlePathKind(urlPath) === "stream-generate", visibilityMarkers, upstreamOrigin, req, internalRebuild, googleSeparateOutputBudget, mainAgent, cs.search);
            preparedOut.model = requestModel;
            if (cs.search?.prefetch === true && mainAgent && !internalRebuild && preparedOut.compressInjected &&
                session.meta.upstreamOrigin === upstreamOrigin) preparedOut.prefetchContext = true;
            return preparedOut;
        };
        const runPrepare = runPrepareInner;
        // #3450: ONE wall per request — on the refold path the
        // prepare/nudge stage must judge against the same window the
        // preflight stage folds on. min(declared, stated): the
        // operator/host declaration and the upstream's own proof bound
        // each other; neither may outrank the other within one
        // request (the two-walls split let "usage=105%" and
        // "target 1048576" coexist in the same second). Downward only
        // — a stated ceiling above the declaration never loosens it.
        if (overflowWindow !== undefined && typeof activeReqConfig.modelContextLimit === "number" && activeReqConfig.modelContextLimit > 0 && overflowWindow < activeReqConfig.modelContextLimit) {
            // #8153: the band base moves with the wall — the %-bands
            // (nudge, host ESC, PRESSURE NOTE) must judge the same
            // one-wall-per-request window the preflight folds on.
            activeReqConfig = { ...activeReqConfig, modelContextLimit: overflowWindow, bandBaseLimit: Math.min(activeReqConfig.bandBaseLimit ?? Number.MAX_SAFE_INTEGER, overflowWindow) };
        }
        const initialAttempt = respondFailFast;
        let prepared = await runPrepare(!initialAttempt);
        onPrepared(prepared);
        if (!initialAttempt && !countTokens) {
            session.stats.requests = Math.max(0, session.stats.requests - 1);
        }
        memProbe(opts.debug, log, session.id, "prepared", typeof prepared.body === "string" ? Buffer.byteLength(prepared.body) : prepared.body.byteLength);
        // #4528: prepare ran the per-turn O(messages) scan passes over
        // the resent history; yield so UI/API requests queue-drained
        // during it are served before the (possibly multi-round)
        // compression pass starts.
        await yieldToEventLoop();
        // #2607: prepare just assigned numeric refs to this turn's new
        // messages (archivable media folds by default) — archive their
        // pixels before preflight or the model can fold them away.
        // #2824: skipped for provably image-free bodies — the rebuild
        // would find nothing regardless of which refs prepare just
        // assigned (refs gate indexing; they cannot create images).
        if (!countTokens && !responsesCompact && protocol && prepared && bodyMayCarryImages) {
            session.incomingImageIndex = refreshIncomingImageIndex(inbound.parsed, protocol, session.state, session.id, session.incomingImageIndex, imageIds);
        }
        // #2155/#3004 self-heal round: one evaluation per request, on
        // the nudge-carrying prepared result (bypass lanes have nudge
        // undefined and the hook no-ops inside). nudgeActive tracks
        // actual delivery ("injected") only — rounds withheld by
        // proxy-side cooldown/latch gates ("gated", e.g.
        // pressure-nudge-gate or nudge-latch-cap) never reached the
        // model and must not prematurely trip the 5-round nudge-idle
        // suppressor while the proxy is intentionally preserving prefix
        // cache.
        if (!selfHealRoundDone && prepared.nudge !== undefined) {
            selfHealRoundDone = true;
            evaluateSelfHealRound(session, {
                pluginHeaderPresent: false,
                biliToolsDeclared: biliToolsDeclaredOnWire(inbound.parsed, protocol),
                nudgeActive: prepared.nudgeOutcome === "injected",
                biliToolUses: countBiliToolUses(prepared.processedMessages),
                degradeAvailable: opts.compress.injectTool && !knobNoInjectTool(),
                deferIdleSuppress: prepared.snipYieldGranted === true,
            }, log);
        }
        // #5683/#5943: stamp this round's compression-prompt facts for
        // the unprompted/out-of-bounds gates (applyRanges). nudgeInjected
        // tracks the SAME post-gate delivery fact as the self-heal credit
        // above — only an actually delivered nudge ("injected") mints;
        // "gated" rounds held by the emergency backoff never did reach
        // the model. #5943: the gate consumes a CREDIT, not this-round
        // arm — an injected round re-mints NUDGE_CREDIT_ROUNDS model
        // rounds of eligibility and every un-nudged model round decays
        // one, so a model that comes back one or several rounds later to
        // finish a nudge's recommended cleanup is still inside its window
        // instead of refused (the single-round arm refused all of them).
        // Stamped on EVERY round (not just nudge-carrying ones) so
        // un-nudged rounds keep decaying; loop re-requests within the
        // same turn do not re-run prepare, so the window persists across
        // them. Non-model shapes pass modelRound:false — they hold the
        // window open without refreshing it, mirroring the preflight
        // exclusion predicate below.
        storeUnpromptedGate(session, {
            nudgeInjected: prepared.nudgeOutcome === "injected",
            requireNudge: preparedCs?.requireNudge === true,
            requireRecommendation: preparedCs?.requireRecommendation === true,
            postComPressTail: preparedCs?.postComPressTail === true,
            modelRound: !countTokens && !responsesCompact,
        });
        // #6522: an ACTUAL injection re-opens the uncovered-history note
        // latch (postCompressTail, src/stream.ts). A fresh nudge is a new
        // "context is big enough — compress while you are at it" moment,
        // so the receipt may note the uncovered runs once more in this
        // cycle; folds without a new injection stay silent (anti-nag,
        // #6522 loop). Only the post-gate delivery fact "injected"
        // resets — the same fact that mints the nudge credit above;
        // "gated"/"vetoed"/"skipped" never reached the model and never
        // re-open the note. The note itself only exists while
        // compress.postComPressTail is on (#7318) — with it off this
        // latch is inert.
        if (prepared.nudgeOutcome === "injected") {
            session.uncoveredReceiptNoted = false;
        }
        // A locally-served codex compaction forge never reaches an
        // upstream: preflight would burn summarization rounds for a
        // reply that is already forged (#3008 prompt form).
        const rollbackPreparedOnAbort = (target: Prepared, foldSig: string): void => {
            let dirtyAfterAbort = false;
            if (target.nudgeStampsBefore && compressFoldSignature(session.state) === foldSig) {
                restoreNudgeStamps(session, target.nudgeStampsBefore);
                dirtyAfterAbort = true;
            }
            if (rollbackSystemPromptFingerprint(session, target.sysPromptRollback)) {
                dirtyAfterAbort = true;
            }
            if (restorePressureNudgeGate(session, target.pressureNudgeGateRollback)) {
                dirtyAfterAbort = true;
            }
            if (target.breakerRescueRollback && rollbackBreakerRescued(session)) {
                target.breakerRescueRollback = false;
                dirtyAfterAbort = true;
            }
            if (rollbackBatchPruneForPrepared(target)) {
                dirtyAfterAbort = true;
            }
            if (dirtyAfterAbort) markDirty(session);
        };
        if (!countTokens && !responsesCompact) {
            const initialPrepared = prepared;
            const foldSigBeforePreflight = compressFoldSignature(session.state);
            if (decodingSignal.aborted || res.destroyed || res.writableEnded) {
                rollbackPreparedOnAbort(initialPrepared, foldSigBeforePreflight);
                return null;
            }
            const outcome = await preflightCompressIfNeeded(
                prepared,
                runPrepare,
                req,
                inbound.bodyBuffer,
                res,
                opts,
                core,
                // #3450: no per-stage override anymore — the wall was
                // unified above (min of declared and upstream-stated),
                // so prepare/nudge and preflight judge on one number.
                activeReqConfig,
                nativeWindow,
                requestModel,
                resolvedNativeWindow,
                windowShrinkReason,
                route,
                affinity,
                anonAffinity !== null,
                log,
                instanceId,
                v1Meta,
                !respondFailFast,
                () => measureGoogleRebuild(inbound.parsed as GoogleRequestBody, core, activeReqConfig, session),
            );
            if (isPreflightFailFast(outcome)) {
                rollbackPreparedOnAbort(initialPrepared, foldSigBeforePreflight);
                // #301: the payload still overflows the window and
                // preflight could not fix it — answer with a
                // structured error instead of forwarding.
                // #7376: this is the only egress decision point for the
                // main payload. preflightCompressIfNeeded (above) runs
                // to completion BEFORE forward() is ever reached (below,
                // only when this branch is NOT taken) — it is a local
                // token-estimate + fold computation with no upstream I/O
                // for the MAIN body, so a fail-fast verdict means the
                // main payload was never sent upstream. The only egress
                // during preflight is the separate, smaller
                // summarization call (external summary chain) — a
                // different request, not the fail-fasted payload. The
                // "NOT forwarded" wording is therefore always true.
                if (respondFailFast && outcome.respond && !res.destroyed) {
                    if (res.headersSent) {
                        // #568: the hold already committed 200 early — the status
                        // can no longer change, so deliver the same error in-band
                        // (protocol error event for SSE, identical JSON body for
                        // non-stream) instead of a status code we lost.
                        if (prepared.stream) {
                            emitPreflightError(res, prepared.protocol, { message: outcome.message, retryable: outcome.retryable }, (m) => log("warn", m));
                        } else {
                            try {
                                res.end(JSON.stringify({
                                    error: {
                                        type: "server_error",
                                        code: "preflight_compress_failed",
                                        message: outcome.message,
                                        retryable: outcome.retryable,
                                    },
                                }));
                            } catch { /* client gone */ }
                        }
                    } else {
                        // Retry-After on the 503 (rate-limited) path: gives
                        // well-behaved clients a backoff signal instead of
                        // hammering the rate-limited upstream (#301).
                        res.writeHead(outcome.status, {
                            "content-type": "application/json",
                            ...(outcome.status === 503 ? { "retry-after": "30" } : {}),
                        });
                        res.end(JSON.stringify({
                            error: {
                                type: "server_error",
                                code: "preflight_compress_failed",
                                message: outcome.message,
                                retryable: outcome.retryable,
                            },
                        }));
                    }
                }
                logRequestCost(log, session.id, inboundMsgs, inboundBytes, reqT0, undefined, bodyDoneT0, {
                    dnsMs: tunnelDnsMs,
                    ...(initialPrepared.imageRescaleMs !== undefined ? { imgRescaleMs: initialPrepared.imageRescaleMs } : {}),
                });
                return null;
            }
            if (outcome !== initialPrepared && initialPrepared.sysPromptRollback && !outcome.sysPromptRollback) {
                outcome.sysPromptRollback = initialPrepared.sysPromptRollback;
            }
            if (outcome !== initialPrepared && initialPrepared.pressureNudgeGateRollback) {
                if (outcome.pressureNudgeGateRollback) {
                    outcome.pressureNudgeGateRollback = initialPrepared.pressureNudgeGateRollback;
                } else if (restorePressureNudgeGate(session, initialPrepared.pressureNudgeGateRollback)) {
                    markDirty(session);
                }
            }
            prepared = outcome;
            onPrepared(prepared);
        }
        // #1266: capture the CLIENT's raw incoming wire AFTER session
        // binding so the filename carries the session id — INCOMING↔REQ
        // dumps pair by id for `bili acp-cache diff`. Moved from the
        // pre-prepare site where no session was bound yet. Requests
        // rejected before prepare lose their INCOMING dump — fine, they
        // never reach upstream and produce no REQ dump either.
        // Bypass/passthrough requests DO reach upstream (their REQ dump
        // lands under sid "unknown") but no longer get an INCOMING dump;
        // acceptable because in those modes the proxy rewrites nothing,
        // so the incoming side adds no attribution signal.
        if (bodyDumpEnabled() && inbound.parsed && typeof inbound.parsed === "object") {
            try {
                const rawDir = knobRawDumpDir();
                try { fs.mkdirSync(rawDir, { recursive: true }); } catch { /* best-effort */ }
                const hdrs = maskHeadersForLog(
                    Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(",") : String(v)])),
                );
                const hdrText = Object.entries(hdrs).map(([k, v]) => `${k}: ${v}`).join("\n");
                fs.writeFileSync(path.join(rawDir, `${Date.now()}-${safeSessionId(session.id)}-INCOMING.txt`), `${DUMP_PLAINTEXT_BANNER}\n${req.method} ${maskUrlsInText(req.url ?? "")}\n${hdrText}\n\n${inbound.bodyBuffer.toString("utf8")}`);
                gcDumpDirIfConfigured(rawDir);
            } catch (err) { logDumpFailure("INCOMING dump", err); }
        }
        // #4528: last local-processing yield before the upstream
        // forward — anything that queued during the turn is served
        // here rather than behind the response stream setup.
        await yieldToEventLoop();
        if (replayIdentity) prepared.v1ReplayIdentity = replayIdentity;
        prepared.billing = billing;
        return { body: prepared.body, prepared };
    };
}

export function reconcileOverflowRefold(
    session: Session,
    pendingForward: PreparedPipelineResult,
    next: PreparedPipelineResult | null,
    foldSigBeforeRefold: string,
): PreparedPipelineResult | null {
    const nextBytes = next ? (typeof next.body === "string" ? Buffer.byteLength(next.body) : next.body.byteLength) : 0;
    const prevBytes = typeof pendingForward.body === "string" ? Buffer.byteLength(pendingForward.body) : pendingForward.body.byteLength;
    const noShrink = next !== null && compressFoldSignature(session.state) === foldSigBeforeRefold && nextBytes >= prevBytes;
    if (!next || String(next.body) === String(pendingForward.body) || noShrink) {
        if (next?.prepared?.nudgeStampsBefore && compressFoldSignature(session.state) === foldSigBeforeRefold) {
            restoreNudgeStamps(session, next.prepared.nudgeStampsBefore);
        }
        if (next?.prepared?.pressureNudgeGateRollback && restorePressureNudgeGate(session, next.prepared.pressureNudgeGateRollback)) {
            markDirty(session);
        }
        if (next?.prepared?.breakerRescueRollback && rollbackBreakerRescued(session)) {
            next.prepared.breakerRescueRollback = false;
            markDirty(session);
        }
        return null;
    }
    if (pendingForward.prepared?.breakerRescueRollback && pendingForward.prepared !== next.prepared && rollbackBreakerRescued(session)) {
        pendingForward.prepared.breakerRescueRollback = false;
        markDirty(session);
    }
    if (pendingForward.prepared?.sysPromptRollback && next.prepared && !next.prepared.sysPromptRollback) {
        next.prepared.sysPromptRollback = pendingForward.prepared.sysPromptRollback;
    }
    if (pendingForward.prepared?.pressureNudgeGateRollback && next.prepared) {
        if (next.prepared.pressureNudgeGateRollback) {
            next.prepared.pressureNudgeGateRollback = pendingForward.prepared.pressureNudgeGateRollback;
        } else if (restorePressureNudgeGate(session, pendingForward.prepared.pressureNudgeGateRollback)) {
            markDirty(session);
        }
    }
    pendingForward.body = next.body;
    pendingForward.prepared = next.prepared;
    return next;
}
