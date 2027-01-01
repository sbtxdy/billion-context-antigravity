import type http from "node:http";
import { rollbackBatchPruneForPrepared } from "../batch-prune-policy.js";
import { noteUpstreamErrorForTtl, restoreOutboundContextEstimatesOnAbort, rollbackNudgeInject } from "../cache-ledger.js";
import { type ProxyOptions } from "../config.js";
import { fetchWithTimeout, fetchWithTransportRetry } from "../fetch-util.js";
import { maskHostPortForDisplay, maskUrlForLog } from "../log-mask.js";
import { markDirty, ownedV1ContinuationReplay, storeV1ContinuationReplay } from "../session.js";
import { dropRetrievals } from "../ccr-store.js";
import { rollbackBreakerRescued } from "../stream.js";
import { scrubLoneSurrogatesOnWire } from "../text-safe.js";
import { acquireUpstreamCircuitPermit, clearUpstreamAlertsForHost, noteCircuitFailFastLog, recordUpstreamAlert, recordUpstreamCircuitFailure, recordUpstreamCircuitSuccess, releaseUpstreamCircuitProbe, upstreamCircuitLastFailureKind, upstreamCircuitRetryAfterSeconds, upstreamCircuitSkippedProxy } from "../upstream-alerts.js";
import { describeUpstreamFailure, recordUpstreamConnection } from "../upstream-proxy.js";
import { markExpectedFailFast, skippedProxySuffix, withUpstreamFailure, type SkippedProxyInfo, type UpstreamFailureKind } from "../upstream-fail.js";
import { inspectContextOverflow, type ContextOverflowInfo } from "../util.js";
import { restorePressureNudgeGate } from "./budget.js";
import { scheduleContextPrefetch } from "./context-prefetch.js";
import { readStreamToBuffer } from "./stream-io.js";
import type { resolveUpstream } from "./routing.js";
import { outboundPayloadBreakdown } from "./token-estimate.js";
import { type Prepared } from "./prepared.js";
import type { NudgeBookingTracker, RelayFetchInit, RelayState, V1EgressHelpers } from "./relay-egress.js";
import { armFailureShrink, armOverflowShrink, capOverflowOutput, extractModelFromBody, throwOrDeliverPostHoldFailure } from "./relay-failure.js";

// #3434: upstream accepted the request then sent no bytes — the log shows
// nothing between `forward …` and the outcome (client disconnect / idle-watchdog
// abort), so an upstream stall reads as proxy-side. Arm a one-shot first-byte
// watchdog around the initial fetch: headers not arrived by the threshold → ONE
// warn naming target+method+lane. Additive logging only — deliberately NO
// fast-fail (would truncate long prefills, cf. #1706/#1714) and NO new config
// surface (code constant + test seam).
const UPSTREAM_FIRST_BYTE_WARN_MS = 30_000;
let firstByteWarnMs = UPSTREAM_FIRST_BYTE_WARN_MS;
export function _setFirstByteWarnMsForTest(ms?: number): void {
    firstByteWarnMs = ms ?? UPSTREAM_FIRST_BYTE_WARN_MS;
}
// Dedupe once per origin per process (windowSourceLogged pattern) so a
// long-prefill local model logs at most one line, not one per slow request.
// Claimed at FIRE time (not arm time) so a fast request never suppresses a
// later genuine stall on the same origin.
const firstByteWarnedOrigins = new Set<string>();
export function _resetFirstByteWarnedOriginsForTest(): void {
    firstByteWarnedOrigins.clear();
}
/**
 * #3434: arm a one-shot watchdog logging ONE warn if the fetch behind `signal`
 * is still pending after `firstByteWarnMs`. Returns the timer handle (the caller
 * clears it when the fetch settles) or undefined when disarmed (threshold
 * disabled, origin already warned, or signal already aborted).
 */
export function armFirstByteWatchdog(o: {
    url: string;
    method: string;
    lane: string;
    sessionId: string;
    log: (level: string, msg: string) => void;
    signal: AbortSignal;
}): ReturnType<typeof setTimeout> | undefined {
    const threshold = firstByteWarnMs;
    if (!Number.isFinite(threshold) || threshold <= 0) return undefined;
    let origin: string;
    try {
        origin = new URL(o.url).origin;
    } catch {
        origin = o.url;
    }
    if (firstByteWarnedOrigins.has(origin)) return undefined;
    if (o.signal.aborted) return undefined;
    const seconds = Math.round(threshold / 1000);
    const fire = (): void => {
        // First-to-fire claims the origin; concurrent same-origin timers stay silent.
        if (firstByteWarnedOrigins.has(origin)) return;
        firstByteWarnedOrigins.add(origin);
        o.log("warn", `[${o.sessionId}] upstream awaiting first byte ≥${seconds}s: ${o.method} ${maskUrlForLog(o.url)} (lane=${o.lane})`);
    };
    const timer = setTimeout(fire, threshold);
    timer.unref();
    o.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    return timer;
}

interface DispatchUpstreamRequestInput {
    req: http.IncomingMessage;
    res: http.ServerResponse;
    opts: ProxyOptions;
    route?: ReturnType<typeof resolveUpstream>;
    upstreamUrl: string;
    proxyUrl?: string;
    skippedProxy?: SkippedProxyInfo;
    init: RelayFetchInit;
    isCountTokensReq: boolean;
    throttleModelHint?: string;
    clientAbort: AbortController;
    state: RelayState;
    nudgeTracker: NudgeBookingTracker;
    log: (level: string, msg: string) => void;
}

export async function dispatchUpstreamRequest(
    input: DispatchUpstreamRequestInput,
): Promise<{ throttleModel: string | undefined } | null> {
    const {
        req,
        res,
        opts,
        route,
        upstreamUrl,
        proxyUrl,
        skippedProxy,
        init,
        isCountTokensReq,
        throttleModelHint,
        clientAbort,
        state,
        nudgeTracker,
        log,
    } = input;
    const prepared = state.prepared;
    // #3148: round-level breaker — while the endpoint is provably dead, fail
    // fast WITHOUT contacting it instead of burning another full cold send +
    // the whole in-request retry ladder per host-driven retry round. The
    // thrown detail carries the actionable state (last failure + next probe)
    // that the dispatch catch renders into the 502 body.
    const circuitPermit = acquireUpstreamCircuitPermit(upstreamUrl);
    if (circuitPermit.blocked) {
        const circuitBlock = circuitPermit.reason;
        // #4254: throttle the per-request warn to one line/window/host while the
        // circuit stays OPEN (the OPEN/CLOSED/probe state flips log at their own
        // sites) so a single dead upstream stops re-amplifying every blocked round.
        if (noteCircuitFailFastLog(upstreamUrl)) {
            log("warn", `[${prepared?.session.id ?? "passthrough"}] [acp-proxy] upstream circuit open — failing fast without contacting ${maskUrlForLog(upstreamUrl)}: ${circuitBlock}`);
        }
        // Fail-fast sends zero bytes to the upstream, so it can never be a
        // context-overflow rejection; do not arm emergency shrink.
        if (prepared?.session && !isCountTokensReq) noteUpstreamErrorForTtl(prepared.session);
        nudgeTracker.rollback(prepared);
        if (prepared?.session && rollbackBatchPruneForPrepared(prepared)) markDirty(prepared.session);
        if (prepared?.session && restoreOutboundContextEstimatesOnAbort(prepared.session, state.preSendEstimateSnapshot)) {
            markDirty(prepared.session);
        }
        if (prepared && prepared.attachedRetrievals && prepared.attachedRetrievals.length > 0) dropRetrievals(prepared.session, prepared.attachedRetrievals.map((i) => i.ref), "upstream circuit open");
        const lastKind = upstreamCircuitLastFailureKind(upstreamUrl);
        const retryAfter = upstreamCircuitRetryAfterSeconds(upstreamUrl);
        let displayHost: string | undefined;
        try { displayHost = maskHostPortForDisplay(new URL(upstreamUrl).host); } catch { /* not a URL */ }
        // #4254: carry host/circuitOpen/retryAfterSeconds so the egress can name the
        // dead endpoint in the client-facing `error`, answer 503 + Retry-After, and
        // skip its per-request [error] (markExpectedFailFast) since the throttled
        // warn above is the canonical record.
        throwOrDeliverPostHoldFailure(
            res,
            prepared,
            opts.streamErrorShape,
            markExpectedFailFast(withUpstreamFailure(new Error(`upstream circuit open: ${circuitBlock}`), {
                ...(lastKind !== undefined ? { kind: lastKind as UpstreamFailureKind } : {}),
                ...(displayHost !== undefined ? { host: displayHost } : {}),
                circuitOpen: true,
                ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}),
                // #8173: the fail-fast hint is the ONLY client-facing text while the
                // circuit is open — carry the skipped-proxy suffix when the circuit
                // recorded one, so the actionable "which proxy was skipped" survives.
                hint: `upstream circuit open — the endpoint is unreachable and bili is failing fast instead of resending full context until a probe succeeds${skippedProxySuffix(upstreamCircuitSkippedProxy(upstreamUrl))}`,
            })),
        );
        return null;
    }
    const throttleModel = throttleModelHint ?? (typeof prepared?.model === "string" ? prepared.model : extractModelFromBody(state.wireBody));
    let upstreamResult: Awaited<ReturnType<typeof fetchWithTimeout>>;
    nudgeTracker.book(prepared);
    try {
        const lane = prepared?.sidePassthrough ? "side" : prepared ? "main" : "passthrough";
        const fetchPromise = fetchWithTransportRetry(upstreamUrl, init, undefined, clientAbort.signal, (info) => {
            if (prepared?.session && !isCountTokensReq) noteUpstreamErrorForTtl(prepared.session);
            log("warn", `[${prepared?.session.id ?? "unknown"}] [acp-proxy] upstream ${info.detail}; retrying in ${info.delayMs}ms (attempt ${info.attempt}/${info.maxAttempts})`);
        });
        if (prepared?.prefetchContext && !isCountTokensReq && !state.cancelPrefetch) {
            state.cancelPrefetch = scheduleContextPrefetch(prepared, clientAbort.signal, state.foldEpochAtStart);
        }
        const firstByteTimer = armFirstByteWatchdog({ url: upstreamUrl, method: req.method ?? "UNKNOWN", lane, sessionId: prepared?.session.id ?? "passthrough", log, signal: clientAbort.signal });
        try {
            upstreamResult = await fetchPromise;
            // Error recovery (including overflow refold) and body-less
            // responses can exit before the streaming relay's finally.
            if (!upstreamResult.response.ok || !upstreamResult.response.body) state.cancelPrefetch?.();
        } finally {
            clearTimeout(firstByteTimer);
        }
        recordUpstreamConnection(upstreamUrl, proxyUrl);
        clearUpstreamAlertsForHost(upstreamUrl);
        recordUpstreamCircuitSuccess(upstreamUrl);
    } catch (error) {
        state.cancelPrefetch?.();
        if (state.clientDisconnected) {
            if (circuitPermit.isProbe) releaseUpstreamCircuitProbe(upstreamUrl);
            nudgeTracker.rollback(prepared);
            if (prepared?.session && rollbackBatchPruneForPrepared(prepared)) markDirty(prepared.session);
            log("info", `[${prepared?.session.id ?? "passthrough"}] upstream request aborted by client disconnect — skipping failure shrink, circuit penalty, and retrieval drop`);
            return null;
        }
        if (clientAbort.signal.aborted) {
            // Server-side idle watchdog already answered 504 and aborted fetch;
            // record circuit failure and roll back pre-send estimate without
            // double-writing or mislabeling as user cancel.
            const failure = describeUpstreamFailure(error, upstreamUrl, proxyUrl, skippedProxy);
            recordUpstreamCircuitFailure(upstreamUrl, error, proxyUrl !== undefined, failure.message, { isProbe: circuitPermit.isProbe, skipped: skippedProxy });
            if (prepared?.session && !isCountTokensReq) noteUpstreamErrorForTtl(prepared.session);
            nudgeTracker.rollback(prepared);
            if (prepared?.session && rollbackBatchPruneForPrepared(prepared)) markDirty(prepared.session);
            if (prepared?.session && restoreOutboundContextEstimatesOnAbort(prepared.session, state.preSendEstimateSnapshot)) {
                markDirty(prepared.session);
            }
            return null;
        }
        recordUpstreamConnection(upstreamUrl, proxyUrl, error, skippedProxy);
        recordUpstreamAlert(upstreamUrl, error, proxyUrl !== undefined, skippedProxy);
        const failure = describeUpstreamFailure(error, upstreamUrl, proxyUrl, skippedProxy);
        recordUpstreamCircuitFailure(upstreamUrl, error, proxyUrl !== undefined, failure.message, { isProbe: circuitPermit.isProbe, skipped: skippedProxy });
        if (prepared?.session && !isCountTokensReq) noteUpstreamErrorForTtl(prepared.session);
        const netBreakdown =
            prepared && !isCountTokensReq && req.method !== "GET" && req.method !== "HEAD"
                ? outboundPayloadBreakdown(prepared, opts, route, req.url ?? "")
                : undefined;
        const netShrinkArmed = netBreakdown && prepared
            ? armFailureShrink(prepared, log, "network failure", netBreakdown.armEstimate, {
                payloadEst: netBreakdown.payloadEstimate,
                failureKind: failure.detail.kind,
                error,
            })
            : false;
        nudgeTracker.rollback(prepared);
        if (prepared?.session && rollbackBatchPruneForPrepared(prepared)) markDirty(prepared.session);
        if (prepared?.session && !netShrinkArmed && restoreOutboundContextEstimatesOnAbort(prepared.session, state.preSendEstimateSnapshot)) {
            markDirty(prepared.session);
        }
        if (prepared && prepared.attachedRetrievals && prepared.attachedRetrievals.length > 0) dropRetrievals(prepared.session, prepared.attachedRetrievals.map((i) => i.ref), "upstream network failure");
        throwOrDeliverPostHoldFailure(
            res,
            prepared,
            opts.streamErrorShape,
            withUpstreamFailure(Object.assign(new Error(`upstream request failed: ${failure.message}`, { cause: error }), { biliTransportFailure: true }), failure.detail),
        );
        return null;
    }
    state.upstreamResult = upstreamResult;
    return { throttleModel };
}

interface RetryOnContextOverflowInput {
    upstreamUrl: string;
    init: RelayFetchInit;
    clientAbort: AbortController;
    mySendSeq: number;
    state: RelayState;
    v1Helpers: V1EgressHelpers;
    nudgeTracker: NudgeBookingTracker;
    log: (level: string, msg: string) => void;
}

export async function retryOnContextOverflow(
    input: RetryOnContextOverflowInput,
    overflowRefold: (realWindow: number | undefined) => Promise<{ body: string | Buffer; prepared: Prepared | null } | null>,
): Promise<void> {
    const { upstreamUrl, init, clientAbort, mySendSeq, state, v1Helpers, nudgeTracker, log } = input;
    if (!state.prepared?.session || !state.upstreamResult?.response.body) return;
    // #1195: a context overflow used to arm the shrink and pass the 400 through
    // verbatim, expecting the NEXT turn to fold — but wire clients treat the
    // error as fatal and end the session. Try a budget-only retry when the
    // provider proves the current input fits. Otherwise refold within this
    // request, with the same budget-only option on the newly measured body.
    let overflowText: string | null = null;
    try {
        overflowText = (await readStreamToBuffer(state.upstreamResult.response.body)).toString("utf8");
    } catch {
        overflowText = null;
    }
    if (overflowText === null) return;
    // Rebuild the consumed body (same shape as the role ladder above)
    // so the error path below reads the same bytes verbatim.
    state.upstreamResult = {
        response: new Response(overflowText, {
            status: state.upstreamResult.response.status,
            statusText: state.upstreamResult.response.statusText,
            headers: new Headers(state.upstreamResult.response.headers),
        }),
        clearTimer: state.upstreamResult.clearTimer,
        stopIdleTimer: state.upstreamResult.stopIdleTimer,
    };
    const overflowInfo = inspectContextOverflow(state.upstreamResult.response.status, overflowText);
    if (!overflowInfo.isOverflow) return;
    armOverflowShrink(state.prepared, upstreamUrl, log, overflowInfo, state);
    // #3787 follow-up: a NUMBERLESS overflow states no window; the
    // armed baseline (min of declared and the rejected payload's
    // own estimate) is the only ceiling evidence there is. Judging
    // the refold against the DECLARED window made preflight see
    // "already fits" and return an unchanged body — the rescue
    // then only worked when re-render churn happened to change
    // bytes, which byte-stable rebuilds (#3939 ③) eliminate.
    // The arm is BY CONSTRUCTION the rejected payload's own size,
    // so a refold targeting the arm itself leaves nothing to fold
    // (payload == ceiling on every estimate): fold with a 10%
    // margin under it, the same headroom discipline as the arm's
    // own min(declared, est) clamp — the rejection proved the
    // ceiling is below the payload, give the fold real room.
    const s = state.prepared.session;
    const armedWindow = overflowInfo.window ?? (s.stats.lastInputTokensSource === "overflow-arm" ? Math.floor(s.stats.lastInputTokens * 0.9) : undefined);
    // Keep the latest complete upstream verdict if recovery cannot continue.
    const resendOverflow = async (retryBody: string | Buffer): Promise<ContextOverflowInfo | null> => {
        const retried = await fetchWithTimeout(upstreamUrl, { ...init, body: v1Helpers.finalizeEgress(retryBody) }, undefined, clientAbort.signal);
        state.upstreamResult!.clearTimer();
        if (retried.response.ok) {
            state.wireBody = retryBody; // #1900: the accepted body is the next wire base
            state.upstreamResult = retried;
            return null;
        }
        const retryText = retried.response.body
            ? await readStreamToBuffer(retried.response.body).then(body => body.toString("utf8"), () => "")
            : "";
        state.upstreamResult = {
            ...retried,
            response: new Response(retryText, {
                status: retried.response.status,
                statusText: retried.response.statusText,
                headers: new Headers(retried.response.headers),
            }),
        };
        if (retried.response.status !== 400 && retried.response.status !== 413) {
            return { isOverflow: false, message: "" };
        }
        return inspectContextOverflow(retried.response.status, retryText);
    };
    const mayRetryWithCap = true;
    const resendWithCap = async (recovery: { body: string; cap: number }): Promise<ContextOverflowInfo | null> => {
        log("info", `[${s.id}] context overflow — retrying with output capped at ${recovery.cap} using upstream's measured input (#1195)`);
        return resendOverflow(recovery.body);
    };
    try {
        let rejection: ContextOverflowInfo | null = overflowInfo;
        const cap = mayRetryWithCap ? capOverflowOutput(state.wireBody, overflowInfo) : null;
        if (cap !== null && !clientAbort.signal.aborted) {
            rejection = await resendWithCap(cap);
            if (rejection === null) log("info", `[${s.id}] context overflow — budget-only retry accepted (#1195)`);
        }
        if (rejection?.isOverflow && !clientAbort.signal.aborted) {
            // The initial outbound attempt was already rejected with 400
            // overflow, so strip its un-delivered recovery handle BEFORE
            // overflowRefold runs preflight folds (preventing preflight
            // folds from being misattributed to the rejected nudge).
            if (state.prepared?.nudgeRecoveryHandle) {
                rollbackNudgeInject(state.prepared.session, state.prepared.nudgeRecoveryHandle);
                state.prepared.nudgeRecoveryHandle = undefined;
            }
            if (state.prepared?.session && restorePressureNudgeGate(state.prepared.session, state.prepared.pressureNudgeGateRollback)) {
                state.prepared.pressureNudgeGateRollback = undefined;
                markDirty(state.prepared.session);
            }
            if (state.prepared?.breakerRescueRollback && state.prepared.session && rollbackBreakerRescued(state.prepared.session)) {
                state.prepared.breakerRescueRollback = false;
                markDirty(state.prepared.session);
            }
            const epochBeforeRefold = state.prepared?.session.transient?.foldEpoch ?? 0;
            const refolded = await overflowRefold(rejection.window ?? armedWindow).catch(() => null);
            if (state.prepared && (s.transient?.foldEpoch ?? 0) !== epochBeforeRefold) {
                // Even a failed refold can have committed a block before failing.
                state.prepared.nudgeStampsBefore = undefined;
            }
            if (refolded) {
                const retryBody = typeof refolded.body === "string" ? scrubLoneSurrogatesOnWire(refolded.body) : refolded.body;
                const prevPrepared = state.prepared;
                const prevReplay = ownedV1ContinuationReplay(s, mySendSeq);
                state.prepared = refolded.prepared;
                nudgeTracker.book(state.prepared);
                try {
                    rejection = await resendOverflow(retryBody);
                    if (mayRetryWithCap && rejection?.isOverflow && !clientAbort.signal.aborted) {
                        const foldedCap = capOverflowOutput(retryBody, rejection);
                        if (foldedCap !== null) rejection = await resendWithCap(foldedCap);
                    }
                } finally {
                    if (rejection !== null) {
                        nudgeTracker.rollback(refolded.prepared, {
                            restoreStamps: prevPrepared?.nudgeStampsBefore === undefined,
                            rollbackSysPrompt: false,
                        });
                        state.prepared = prevPrepared;
                        // A newer send may have moved this round into history
                        // while its retry was in flight. Never revive an evicted slot.
                        if (prevReplay && ownedV1ContinuationReplay(s, mySendSeq)) {
                            storeV1ContinuationReplay(s, prevReplay);
                        }
                    } else {
                        nudgeTracker.rollback(prevPrepared, { restoreStamps: false, rollbackSysPrompt: false, rollbackPressureGate: false });
                    }
                }
                if (rejection === null) {
                    if (epochBeforeRefold === state.foldEpochAtStart) {
                        state.foldEpochAtStart = state.prepared?.session.transient?.foldEpoch ?? state.foldEpochAtStart;
                    }
                    log("info", `[${s.id}] context overflow — refolded and re-sent within the same request, upstream accepted (#1195)`);
                }
            }
        }
    } catch {
        // The most recent buffered rejection answers below.
    }
}
