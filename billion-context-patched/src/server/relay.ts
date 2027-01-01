import fs from "node:fs";
import path from "node:path";
import { createHandoffReply } from "./handoff-response.js";
import { rollbackBatchPruneForPrepared, settleBatchPruneForPrepared } from "../batch-prune-policy.js";
import { noteClientAbort, restoreOutboundContextEstimatesOnAbort, withCacheCapture } from "../cache-ledger.js";
import { log as loggerLog } from "../logger.js";
import { gcDumpDirIfConfigured } from "../state-gc.js";
import { maskHeaderForLog, maskHeadersForLog } from "../log-mask.js";
import { discardUnconfirmedV1Replay, markDirty, nextSendSeq } from "../session.js";
import { confirmIngress, confirmReturns } from "../context-feedback.js";
import { commitRetrievalsWithRollback, dropRetrievals, rollbackCommittedRetrievals, rollbackRangeFeedback, type CommittedRetrievalRollback } from "../ccr-store.js";
import { v1UnwrapStream } from "../v1internal.js";
import { connectionNamedHeaders, RESPONSE_ONLY_STRIP_HEADERS, safeSessionId, UPSTREAM_HOP_HEADERS } from "./headers.js";
import { logDumpFailure } from "./observability.js";
import { dumpStreamToFile, pipeThrough } from "./stream-io.js";
import { buildForwardTarget, googlePathKind } from "./routing.js";
import { beginStreamKeepalive, registerRequestAbort } from "./request-liveness.js";
import { createNudgeBookingTracker, createV1EgressHelpers, prepareOutboundEgress, recordMainSendForensics, type ForwardRequest, type RelayState } from "./relay-egress.js";
import { installV1ResponseFramer, pipeGoogleWithTagStrip, settleGoogleTurn } from "./relay-google-wire.js";
import { handleNonOkUpstreamResponse } from "./relay-failure.js";
import { dispatchUpstreamRequest, retryOnContextOverflow } from "./relay-dispatch.js";
import { handleNonStreamingRewrite, runStreamingCompressLoop } from "./relay-response.js";

export type { ForwardRequest };
export { extractVisibleStreamTextForEchoCheck, installV1ResponseFramer } from "./relay-google-wire.js";
export { isNonOverflowTransient5xx, isPrePayloadNetworkFailure, shouldArmFailureShrink } from "./relay-failure.js";
export { _setFirstByteWarnMsForTest, _resetFirstByteWarnedOriginsForTest, armFirstByteWatchdog } from "./relay-dispatch.js";

export function forward(ctx: ForwardRequest): Promise<void> {
    const session = ctx.prepared?.session;
    const replay = ctx.v1Meta && session ? { session, sendSeq: 0 } : undefined;
    const result = withCacheCapture(session, () => forwardCaptured(ctx, replay), ctx.prepared?.billing);
    // Cover every exit, including transport failures before response handling
    // and rejected refolds that restored this send's original snapshot.
    return replay ? result.finally(() => discardUnconfirmedV1Replay(replay.session, replay.sendSeq)) : result;
}

async function forwardCaptured({
    req,
    res,
    opts,
    body,
    prepared,
    core,
    config,
    log,
    route,
    instanceId,
    affinity,
    overflowRefold,
    v1Meta,
    throttleModelHint,
    onWireBody,
    releaseRequestInput,
    onUpstreamStatus,
}: ForwardRequest, replay?: { sendSeq: number }): Promise<void> {
    const forwardStartedAt = Date.now();
    const reply = prepared && !prepared.sidePassthrough ? createHandoffReply(prepared.session, () => true, prepared.protocol) : undefined;
    const { upstreamUrl, headers, proxyUrl, skippedProxy } = buildForwardTarget(req, opts, route, affinity, prepared !== null ? instanceId : undefined);
    // #3129: v1internal egress re-wrap — every outbound model body (initial send,
    // role-ladder retry, overflow refold, compress-loop round 2+) must go back to
    // Antigravity inside the CloudCode envelope it arrived in. String-level for
    // the direct fetch sites; object-level via wireTransform below for loop re-sends.
    const v1Active = v1Meta !== undefined && prepared !== null;
    // #6963: a continuationToken is bound to the EXACT inner bytes upstream
    // last saw, so each v1 egress tracks its own inner in memory for a
    // matching continuation leg to replay. countTokens
    // egress never mints continuation tokens and must not clobber the cache.
    const v1CountTokensEgress = typeof req.url === "string" && req.url.split("?")[0]?.endsWith("/v1internal:countTokens");
    const isCountTokensReq =
        prepared?.countTokensProbe === true ||
        v1CountTokensEgress ||
        (typeof req.url === "string" && googlePathKind(req.url.split("?", 2)[0] ?? "") === "count-tokens");
    const isMainTrackSend =
        prepared !== null &&
        prepared.session !== undefined &&
        !prepared.sidePassthrough &&
        !isCountTokensReq &&
        req.method !== "GET" &&
        req.method !== "HEAD";
    const mySendSeq = isMainTrackSend ? nextSendSeq(prepared!.session) : 0;
    if (replay) replay.sendSeq = mySendSeq;
    const foldEpochAtStart = isMainTrackSend ? (prepared!.session.transient?.foldEpoch ?? 0) : 0;
    const relayState: RelayState = {
        prepared,
        wireBody: body,
        foldEpochAtStart,
        clientDisconnected: false,
        preSendEstimateSnapshot: undefined,
        overflowArmed: false,
    };
    prepared = null;
    body = "";
    const v1Helpers = createV1EgressHelpers({
        v1Active,
        v1Meta,
        v1CountTokensEgress,
        isCountTokensReq,
        mySendSeq,
        getPrepared: () => relayState.prepared,
    });
    const nudgeTracker = createNudgeBookingTracker();
    if (res.destroyed || res.writableEnded) {
        nudgeTracker.rollback(relayState.prepared);
        if (relayState.prepared?.session && rollbackBatchPruneForPrepared(relayState.prepared)) markDirty(relayState.prepared.session);
        return;
    }
    let outbound: ReturnType<typeof prepareOutboundEgress>;
    try {
        outbound = prepareOutboundEgress({
            req,
            res,
            opts,
            state: relayState,
            upstreamUrl,
            headers,
            proxyUrl,
            route,
            onWireBody,
            v1Helpers,
            nudgeTracker,
            log,
        });
    } catch (err) {
        if (relayState.prepared?.session && rollbackBatchPruneForPrepared(relayState.prepared)) markDirty(relayState.prepared.session);
        throw err;
    }
    if (!outbound) {
        if (relayState.prepared?.session && rollbackBatchPruneForPrepared(relayState.prepared)) markDirty(relayState.prepared.session);
        return;
    }
    const { init, rawBase } = outbound;
    // Must be created before fetchWithTimeout: the signal aborts the upstream
    // request when the client disconnects (IDE cancel), otherwise the proxy
    // keeps reading upstream and holds the per-session lock. Also passed to
    // the rewriter loop below so fetch and loop stop together.
    const clientAbort = new AbortController();
    registerRequestAbort(res, clientAbort);
    if (clientAbort.signal.aborted) {
        nudgeTracker.rollback(relayState.prepared);
        if (relayState.prepared?.session && rollbackBatchPruneForPrepared(relayState.prepared)) markDirty(relayState.prepared.session);
        return;
    }
    res.on("close", () => {
        relayState.cancelPrefetch?.();
        if (!res.writableEnded) {
            // #1647: without this, a client killed by its own undici bodyTimeout
            // (starved by upstream-caused silence) is indistinguishable in the log
            // from a user cancel. Elapsed + bytes-to-client separates the two.
            const ageMs = Date.now() - forwardStartedAt;
            const clientBytes = res.socket?.bytesWritten ?? 0;
            log("info", `[${relayState.prepared?.session.id ?? "passthrough"}] client disconnected mid-stream after ${ageMs}ms (${clientBytes} bytes written to client)`);
            relayState.clientDisconnected = true;
            clientAbort.abort();
            if (relayState.prepared?.session && !isCountTokensReq) {
                noteClientAbort(relayState.prepared.session);
                nudgeTracker.rollback(relayState.prepared);
                if (rollbackBatchPruneForPrepared(relayState.prepared)) {
                    markDirty(relayState.prepared.session);
                }
                if (restoreOutboundContextEstimatesOnAbort(relayState.prepared.session, relayState.preSendEstimateSnapshot)) {
                    markDirty(relayState.prepared.session);
                }
            }
        }
    });
    // #1891: seam forensics for the MAIN send path — every lane (streaming,
    // plugin pipe, non-streaming) funnels through this one chokepoint, so the
    // next settleUsageReport pairs this exact outbound byte string with the
    // previous request's body. Loop re-fetches re-note their own rebuilt bodies
    // (loop/core.ts fetchUpstream); side requests never settle usage and must
    // not clobber the slot.
    if (isMainTrackSend && relayState.prepared?.session) {
        relayState.preSendEstimateSnapshot = recordMainSendForensics({
            prepared: relayState.prepared,
            wireBody: relayState.wireBody,
            sentParsed: outbound.sentParsed,
            opts,
            upstreamUrl,
            headers,
            mySendSeq,
        });
    }
    const dispatched = await dispatchUpstreamRequest({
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
        state: relayState,
        nudgeTracker,
        log,
    });
    if (!dispatched) return;
    const { throttleModel } = dispatched;
    if (
        overflowRefold &&
        relayState.prepared?.session &&
        (relayState.upstreamResult!.response.status === 400 || relayState.upstreamResult!.response.status === 413) &&
        relayState.upstreamResult!.response.body &&
        res.writable &&
        !res.writableEnded &&
        !res.destroyed
    ) {
        await retryOnContextOverflow(
            {
                upstreamUrl,
                init,
                clientAbort,
                mySendSeq,
                state: relayState,
                v1Helpers,
                nudgeTracker,
                log,
            },
            overflowRefold,
        );
    }
    // No further overflow refold can run. Release its inbound-only state before
    // consuming a potentially long response; wireBody still owns retry/echo data.
    releaseRequestInput?.();
    releaseRequestInput = undefined;
    overflowRefold = undefined;
    const { response: upstream, clearTimer: clearUpstreamTimer } = relayState.upstreamResult!;
    const activePrepared = relayState.prepared;
    try { onUpstreamStatus?.(upstream.status); } catch { /* observational */ }
    // [#1343] / [#1457] On HTTP 2xx, snapshot-commit attached retrievals and
    // corrective notes so an in-turn Round 2 never re-drains them, while
    // retaining a rollback snapshot in case the 2xx body/SSE stream truncates,
    // aborts, or carries an error payload before confirmed completion.
    let pendingRetrievalRollback: CommittedRetrievalRollback | undefined;
    const finalizeAttachedRetrievals = (accepted = true): void => {
        if (activePrepared && pendingRetrievalRollback) {
            const session = activePrepared.session;
            const changed = accepted
                ? confirmReturns(session.metadata, pendingRetrievalRollback.deferredItems.flatMap(p => p.returnFeedback ?? []))
                : rollbackRangeFeedback(session, pendingRetrievalRollback);
            if (changed) markDirty(session);
        }
        pendingRetrievalRollback = undefined;
    };
    const rollbackAttachedRetrievals = (reason: string): void => {
        if (!activePrepared || pendingRetrievalRollback === undefined) return;
        const rb = pendingRetrievalRollback;
        pendingRetrievalRollback = undefined;
        if (rollbackCommittedRetrievals(activePrepared.session, rb, reason)) {
            markDirty(activePrepared.session);
        }
    };
    if (activePrepared && upstream.ok) {
        const aRefs = activePrepared.attachedRetrievals && activePrepared.attachedRetrievals.length > 0
            ? activePrepared.attachedRetrievals.map((i) => i.ref)
            : undefined;
        const noteIds = activePrepared.attachedRetrievalNoteIds && activePrepared.attachedRetrievalNoteIds.length > 0
            ? activePrepared.attachedRetrievalNoteIds
            : undefined;
        if (aRefs || noteIds) {
            pendingRetrievalRollback = commitRetrievalsWithRollback(activePrepared.session, aRefs, noteIds);
        }
    } else if (activePrepared && activePrepared.attachedRetrievals && activePrepared.attachedRetrievals.length > 0) {
        dropRetrievals(activePrepared.session, activePrepared.attachedRetrievals.map((i) => i.ref), `upstream HTTP ${upstream.status}`);
    }
    const respHeaders: Record<string, string> = {};
    const respConnNamed = connectionNamedHeaders(upstream.headers.get("connection") ?? undefined);
    upstream.headers.forEach((v, k) => {
        const lower = k.toLowerCase();
        if (UPSTREAM_HOP_HEADERS.has(lower) || RESPONSE_ONLY_STRIP_HEADERS.has(lower) || respConnNamed.has(lower)) return;
        respHeaders[k] = v;
    });
    if (opts.debug) {
        const respLog: Record<string, string> = {};
        for (const [k, v] of Object.entries(respHeaders)) {
            const masked = maskHeaderForLog(k, v);
            respLog[k] = masked.length > 300 ? masked.slice(0, 300) + "..." : masked;
        }
        log("info", `[${activePrepared?.session.id ?? "unknown"}] ← upstream response headers: ${JSON.stringify(respLog)}`);
    }
    if (rawBase) {
        try {
            const hdrText = Object.entries(maskHeadersForLog(respHeaders))
                .map(([k, v]) => `${k}: ${v}`)
                .join("\n");
            const resPath = `${rawBase}-RES.txt`;
            fs.writeFileSync(resPath, `${upstream.status}\n${hdrText}\n`);
            log("info", `[debug] RAW response dump: ${resPath}`);
            gcDumpDirIfConfigured(path.dirname(rawBase));
        } catch (err) { logDumpFailure("RES dump", err); }
    }
    // P1.2: if the upstream returned a non-2xx (auth, rate-limit, context too
    // long, ...), do NOT route the error body through the SSE rewriter — it has
    // no SSE events and would be silently swallowed, leaving the client with
    // an empty stream and no idea why. Pass status + body through verbatim.
    // (writeHead is done HERE, only in the error branch, so we never double-
    // write headers when a later branch would also call writeHead.)
    if (!upstream.ok) {
        await handleNonOkUpstreamResponse({
            req,
            res,
            opts,
            route,
            upstream,
            upstreamUrl,
            respHeaders,
            prepared: activePrepared,
            wireBody: relayState.wireBody,
            isCountTokensReq,
            preSendEstimateSnapshot: relayState.preSendEstimateSnapshot,
            overflowState: relayState,
            nudgeTracker,
            clearUpstreamTimer,
            log,
        });
        return;
    }
    // 2xx path: now safe to commit the status + headers, then stream the body.
    // When the #568 hold already committed an early 200, the upstream's own
    // headers (x-request-id etc.) are dropped — informational only.
    if (!res.headersSent) {
        // #4082 negotiated-session protocol: surface the server's own session
        // id so a cooperating client can carry stable identity on retries and
        // model switches (fetch → response carries the id → later fetches send
        // it back). The dsh recall bridge does not need it (it learns at
        // beforeSend), but any client may adopt the header directly.
        if (activePrepared !== null) respHeaders["x-bili-session"] = activePrepared.session.id;
        // #5418: the prepare lane's own success-response headers (watermark seq stamp).
        if (activePrepared !== null && activePrepared.responseExtraHeaders !== undefined) Object.assign(respHeaders, activePrepared.responseExtraHeaders);
        res.writeHead(upstream.status, respHeaders);
    }
    if (!upstream.body) {
        nudgeTracker.rollback(activePrepared);
        if (activePrepared?.session && rollbackBatchPruneForPrepared(activePrepared)) markDirty(activePrepared.session);
        rollbackAttachedRetrievals("upstream empty body");
        res.end();
        clearUpstreamTimer();
        if (activePrepared?.resetAfterSuccess) {
            log("warn", `[${activePrepared.session.id}] native compact response had no body; rebase NOT scheduled`);
        } else if (req.method !== "HEAD") {
            // #821: a 2xx with a null body (e.g. upstream answered 204/304) is a
            // SILENT empty response — the client receives zero SSE chunks and
            // reports an "empty stream" with no trace in the log. Name it.
            // HEAD is excluded: a HEAD response carries no body by definition
            // (RFC 9110 §9.3.2), so a 200 HEAD with a null body is normal, not
            // the #821 anomaly — health probes (e.g. HEAD /api/hello) would
            // otherwise log a warn on every request (#7072).
            loggerLog("warn", `[${activePrepared?.session.id ?? "unknown"}] ← upstream ${upstream.status} returned a null body; responding empty to client`);
        }
        return;
    }
    settleBatchPruneForPrepared(activePrepared);
    const useRewriter =
        activePrepared !== null &&
        activePrepared.compressInjected &&
        activePrepared.processedMessages.length > 0;
    // #1647: hold the client across streaming-phase silence — upstream pings
    // swallowed by the rewrite/strip pipes, buffered rounds (see
    // beginStreamKeepalive). SSE only: comment injection is framing-safe only
    // where the body is an event stream. Self-clears on res close.
    if (
        activePrepared?.stream === true &&
        (upstream.headers.get("content-type") ?? "").includes("text/event-stream")
    ) {
        beginStreamKeepalive(
            res,
            activePrepared.session.id,
            log,
            activePrepared.protocol,
            activePrepared.sideV1Wrapped || (v1Active && !useRewriter),
        );
    }
    // #1536: origin of the URL fetched for THIS request — cache-invalidation
    // attribution identity shared by the plugin pipes below and the compress
    // loop further down (proxyUrl is the routing CONNECT-proxy, not the
    // endpoint; the outer upstreamOrigin is the configured route target).
    let targetOrigin: string | undefined;
    try { targetOrigin = new URL(upstreamUrl).origin; } catch { targetOrigin = undefined; }
    let dumpRaw: Promise<void> | undefined;
    let responseBody: ReadableStream<Uint8Array> = upstream.body;
    try {
        // #2347: dump the FINAL upstream body for every prepared streaming turn,
        // regardless of rewriter branch — the previous tee sat INSIDE the useRewriter
        // branch, so non-injected turns never dumped (the plugin lane above has its
        // own twin tee before its early return). Must stay AFTER resolveFakeCompletion
        // (it replaces responseBody wholesale; teeing earlier dumps the discarded
        // stream) and BEFORE the branch split.
        if (opts.dumpSse && activePrepared !== null && activePrepared.stream && responseBody) {
            const [a, b] = responseBody.tee();
            responseBody = a;
            dumpRaw = dumpStreamToFile(b, opts.dumpSse, `${Date.now()}-${safeSessionId(activePrepared.session.id)}-raw.sse`);
        }
        // #3129: v1internal response envelope — unwrap upstream frames and wrap
        // outbound frames only for rewriter lanes (compress loop / non-streaming
        // JSON rewriter). When v1Active && !useRewriter, feed the raw enveloped
        // upstream stream directly to pipeGoogleWithTagStrip (zero unwrap/rewrap
        // round-trip; preserves upstream traceId/metadata verbatim).
        if (v1Active && activePrepared !== null && useRewriter) {
            installV1ResponseFramer(res);
            if (responseBody) responseBody = v1UnwrapStream(responseBody, v1Helpers.observeResponse);
        }
        // We only rewrite when THIS request actually had the compress tool
        // injected (per-request). Non-injected requests (OpenAI title-gen
        // exclusion, ACP_NO_INJECT_TOOL, auto-mode classifier bypass) must NOT
        // enter the compress loop — but their chat SSE still gets render-tag
        // echo stripping (#460) below, so history-borne tags echoed in model
        // prose cannot leak to the client and amplify via its replay.
        if (!useRewriter || activePrepared === null) {
            if (activePrepared !== null && !activePrepared.sidePassthrough && !isCountTokensReq) {
                if ((activePrepared.session.transient?.foldEpoch ?? 0) === relayState.foldEpochAtStart) {
                    if (activePrepared.session.stats.pendingFoldUsage === true) {
                        activePrepared.session.stats.pendingFoldUsage = false;
                    }
                    if (activePrepared.session.stats.pendingFoldPrune === true) {
                        activePrepared.session.stats.pendingFoldPrune = false;
                        activePrepared.session.stats.pendingFoldBlockIds = undefined;
                    }
                }
            }
            if (activePrepared !== null && responseBody) {
                // A clean transport (including a lone [DONE]) can still lack
                // a model acknowledgement. Keep the existing latch behavior.
                let acceptedInput = false;
                const completion = await pipeGoogleWithTagStrip(
                    responseBody,
                    res,
                    activePrepared.stream,
                    (msg) => log("info", `[${activePrepared.session.id}] ${msg}`),
                    { clientAborted: () => clientAbort.signal.aborted, streamErrorShape: opts.streamErrorShape, v1Wrapped: v1Active,
                        observeResponse: (frame, accepted) => {
                            acceptedInput ||= accepted;
                            v1Helpers.observeResponse?.(frame);
                        } },
                );
                if (completion !== "failed" && !activePrepared.sidePassthrough && !isCountTokensReq && !clientAbort.signal.aborted && !res.destroyed) {
                    if (acceptedInput && confirmIngress(activePrepared.session.metadata, activePrepared.ingressReceipt)) markDirty(activePrepared.session);
                    if (completion === "clean") nudgeTracker.settle(activePrepared);
                    finalizeAttachedRetrievals(acceptedInput);
                    const outcome = completion === "clean" ? "clean" : "truncated";
                    if (settleGoogleTurn(activePrepared, { sendSeq: mySendSeq, foldHappened: false, outcome })) {
                        markDirty(activePrepared.session);
                    }
                }
            } else {
                await pipeThrough(responseBody, res);
            }
            return;
        }
        if (activePrepared.stream) {
            await runStreamingCompressLoop({
                req,
                res,
                opts,
                core,
                config,
                log,
                route,
                prepared: activePrepared,
                wireBody: relayState.wireBody,
                headers,
                upstreamUrl,
                proxyUrl,
                skippedProxy,
                targetOrigin,
                throttleModel,
                v1Active,
                v1Helpers,
                mySendSeq,
                reply,
                responseBody,
                clientAbort,
                nudgeTracker,
                finalizeAttachedRetrievals,
                rollbackAttachedRetrievals,
                clearUpstreamTimer,
                dumpRaw,
            });
        } else {
            await handleNonStreamingRewrite({
                res,
                opts,
                core,
                config,
                log,
                prepared: activePrepared,
                wireBody: relayState.wireBody,
                foldEpochAtStart: relayState.foldEpochAtStart,
                mySendSeq,
                targetOrigin,
                reply,
                responseBody,
                clientAbort,
                nudgeTracker,
                finalizeAttachedRetrievals,
                rollbackAttachedRetrievals,
                clearUpstreamTimer,
            });
        }
    } finally {
        relayState.cancelPrefetch?.();
        // #411 safety net: clears on every exit — the early returns above, the
        // rewriter throws, and the fall-through completion. The rewriter paths
        // clear earlier in their own finallys (double-clear is idempotent);
        // this one must sit at the very end so clearing never happens while a
        // live stream still needs the external-abort listener.
        clearUpstreamTimer();
        // #2347: finish the raw-SSE dump before the turn closes — its value is
        // the full upstream tail, which the client may have stopped reading
        // early. Idempotent where the rewriter lane already awaited it in its
        // own finally; this covers the non-rewriter branch's throw paths too.
        if (activePrepared && !nudgeTracker.isSettled(activePrepared)) {
            nudgeTracker.rollback(activePrepared);
        }
        rollbackAttachedRetrievals(clientAbort.signal.aborted ? "client aborted response" : "upstream incomplete response");
        if (dumpRaw) await dumpRaw;
    }
}
