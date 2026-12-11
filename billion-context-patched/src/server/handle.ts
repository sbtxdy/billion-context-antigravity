// #1440 P2 cut 3: proxy request pipeline (handle) orchestrated across staged modules.

import http from "node:http";
import { findRoute } from "../config.js";
import { DecodedRequestAdmission } from "../request-body-budget.js";
import { maskUrlsInText } from "../log-mask.js";
import { acquireInFlight, releaseInFlight, withSessionLock } from "../session.js";
import { compressFoldSignature } from "../nudge-latch.js";
import { getStore } from "../persist.js";
import { isModelDiscoveryPath, isV1InternalControlPlanePath, logUnrecognizedPath } from "./observability.js";
import { handleAdminRoute } from "./admin.js";
import { forward } from "./relay.js";
import { selfAddressedLocalPath } from "./routing.js";
import type { Prepared } from "./prepared.js";
import { logRequestCost } from "./request-cost.js";
import { parseAndAdmitInbound, type RequestEnv } from "./handle-inbound.js";
import { resolveInitialWindowConfig, resolveSessionHeadroom } from "./handle-window.js";
import { bindRequestSession, prepareSessionAndHandleSideLane } from "./handle-session.js";
import { createPreparedPipeline, reconcileOverflowRefold, type PreparedPipelineRunner } from "./handle-pipeline.js";

export type { RequestEnv } from "./handle-inbound.js";

export async function handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    env: RequestEnv,
): Promise<void> {
    const admission = new DecodedRequestAdmission();
    const decodingAbort = new AbortController();
    const close = () => { if (!res.writableEnded) decodingAbort.abort(); };
    res.on("close", close);
    try {
        await handleRequest(req, res, env, admission, decodingAbort.signal);
    } finally {
        res.removeListener("close", close);
        admission.release();
    }
}

async function handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    env: RequestEnv,
    admission: DecodedRequestAdmission,
    decodingSignal: AbortSignal,
): Promise<void> {
    const { opts, core, log, instanceId, adminCtx } = env;
    // #1073/#3245: an absolute-form request addressed to THIS instance's own
    // endpoint is a fetch of us, not a tunnel — strip the authority so every
    // downstream stage (admin gate, /bili/ tunnel admission, protocol detection)
    // sees the same origin-form request a direct connection would send. Must run
    // before handleAdminRoute so the admin gate judges the stripped path.
    const selfLocalPath = selfAddressedLocalPath(req.url ?? "", req.socket.localPort);
    if (selfLocalPath !== undefined) req.url = selfLocalPath;

    // #1440 P2 cut 1: the /__bili/* + /__acp/* management surface (security gates +
    // endpoint dispatch) moved to src/server/admin.ts behind the loopback +
    // trusted-origin gate; it answers admin requests itself, and non-admin
    // traffic falls through to the proxy pipeline below.
    await handleAdminRoute(req, res, adminCtx);
    if (res.writableEnded) return;

    const inbound = await parseAndAdmitInbound(req, res, env, admission, decodingSignal);
    if (!inbound) return;

    const initial = await resolveInitialWindowConfig(inbound, env);
    let reqConfig = initial.reqConfig;
    let prepared: Prepared | null = null;
    // Whether this request has already been handed to forward(). `prepared`
    // cannot answer that: the codex compaction_trigger path deliberately skips
    // the kernel and forwards its own normalized body with `prepared === null`,
    // so the passthrough tail below would forward the raw body a second time.
    let forwarded = false;
    // #661: route-scoped passthrough — the global flag's semantics, limited to
    // requests whose upstream URL matches a provider route with
    // `passthrough: true` (upstreams that fingerprint the request body).
    const routePassthrough = !opts.passthrough && findRoute(opts.routes, inbound.providerDestUrl)?.passthrough === true;
    if (routePassthrough && inbound.hopMarker === undefined && inbound.protocol && inbound.parsed) {
        log("info", `[route-passthrough] ${maskUrlsInText(inbound.providerDestUrl)} matches a passthrough route — forwarding verbatim, kernel bypassed`);
    }
    // #300: `hopMarker !== undefined` means an upstream bili already processed
    // this request — skip the whole pipeline (prepared stays null) so the
    // passthrough path below forwards it verbatim. #1421: `chainSkip` is the
    // content-level twin of the same decision (verifiable checkpoint present).
    if (!opts.passthrough && !routePassthrough && inbound.hopMarker === undefined && inbound.protocol && inbound.parsed && typeof inbound.parsed === "object" && !Array.isArray(inbound.parsed)) {
        const protocol = inbound.protocol;
        const binding = bindRequestSession(req, res, inbound, protocol, env);
        if (!binding) return;
        // Pin synchronously with lookup, before lineage adoption can wait on a lock.
        acquireInFlight(binding.session);
        let spillAfterRelease = false;
        try {
            const bound = await prepareSessionAndHandleSideLane(req, res, inbound, protocol, initial, env, binding);
            if (!bound) return;
            spillAfterRelease = true;
            const headroom = resolveSessionHeadroom(
                inbound,
                protocol,
                initial,
                bound.session,
                bound.sessionId,
                bound.headroomCap,
                bound.resolvedHeadroomCompress,
                env,
            );
            reqConfig = headroom.reqConfig;
            // #970: lock covers ONLY the fast state-mutating prep (prepare +
            // preflight). forward() runs UNLOCKED below on purpose — holding it
            // here would head-of-line-block every concurrent request sharing this
            // session id (Claude Code subagents) behind one slow upstream stream.
            // forward() re-acquires the lock around its own discrete mutation
            // sections; do not re-wrap the whole forward in this lock.
            // #1195: prepare + preflight run as a REUSABLE closure so an upstream
            // overflow can re-run the stage mid-request (see the overflowRefold
            // wiring below): the caller re-enters it under the session lock with
            // the window the upstream STATED, forcing the fold the declared
            // window could never trigger. respondFailFast=false (the overflow
            // retry path) suppresses the fail-fast response — forward() answers
            // with the original upstream 400 instead, preserving today's
            // client-visible contract when the payload cannot be rescued.
            // #4753: `let` + `| undefined` so releaseRequestInput below can drop
            // the closure (and with it its captured input-only state) once the
            // upstream response boundary is reached.
            let runPreparedPipeline: PreparedPipelineRunner | undefined = createPreparedPipeline({
                req,
                res,
                env,
                inbound,
                protocol,
                initial,
                bound,
                headroom,
                decodingSignal,
                onPrepared: (p) => { prepared = p; },
            });
            const pendingForward = await withSessionLock(bound.session, () => runPreparedPipeline!(true));
            if (pendingForward) {
                forwarded = true;
                // #1195: wire clients (omp/pi on the plain proxy path) treat an
                // upstream overflow 400 as fatal and end the session — the armed
                // emergency shrink then never gets its "next turn". When forward()
                // sees a context overflow it calls this hook: re-run prepare+
                // preflight under the lock with the window the upstream STATED
                // (per-call limit override — nothing is learned, #987 keeps
                // governing), folding the payload below the REAL window and
                // re-sending it within this same request. An unchanged body
                // (nothing foldable) returns null and forward() passes the
                // original 400 through verbatim.
                const overflowRefold = pendingForward.prepared
                    ? async (realWindow: number | undefined) => {
                          const foldSigBeforeRefold = compressFoldSignature(bound.session.state);
                          const next = await withSessionLock(bound.session, () => runPreparedPipeline!(false, realWindow));
                          return reconcileOverflowRefold(bound.session, pendingForward, next, foldSigBeforeRefold);
                      }
                    : undefined;
                const releaseRequestInput = () => {
                    // #4753: refolding is finished before streaming starts. Drop
                    // the input-only bindings even if forward's wrapper retains
                    // the callback; accepted outbound bodies still support
                    // retries.
                    inbound.bodyBuffer = Buffer.alloc(0);
                    inbound.parsed = null;
                    runPreparedPipeline = undefined;
                };
                try {
                    await forward({
                        req,
                        res,
                        opts,
                        body: pendingForward.body,
                        prepared: pendingForward.prepared,
                        core,
                        config: reqConfig,
                        log,
                        route: inbound.route,
                        instanceId,
                        affinity: bound.affinity,
                        overflowRefold,
                        v1Meta: inbound.v1Meta,
                        throttleModelHint: inbound.throttleModel,
                        onWireBody: (outbound) => {
                            logRequestCost(log, bound.session.id, inbound.inboundMsgs, inbound.inboundBytes, inbound.reqT0, outbound, inbound.bodyDoneT0, {
                                dnsMs: inbound.tunnelDnsMs,
                                ...(pendingForward.prepared?.imageRescaleMs !== undefined ? { imgRescaleMs: pendingForward.prepared.imageRescaleMs } : {}),
                            });
                        },
                        releaseRequestInput,
                    });
                } finally {
                    releaseRequestInput();
                }
            }
        } finally {
            releaseInFlight(binding.session);
            // #4788 D2: request-end boundary — nothing in this process holds
            // session state anymore, so run the durable-revision-gated idle
            // spill here (it self-verifies every invariant and skips silently
            // when unsafe). Fire-and-forget on purpose: idle upkeep must never
            // delay or perturb the response path.
            if (spillAfterRelease) {
                void getStore().spillBetweenTurns(binding.session).catch(() => { /* idle upkeep */ });
            }
        }
    }
    if (!prepared && !forwarded) {
        if (inbound.protocol === null && !opts.passthrough && !routePassthrough && !isModelDiscoveryPath(inbound.urlPath) && !isV1InternalControlPlanePath(inbound.urlPath)) {
            logUnrecognizedPath(log, req.url ?? "");
        }
        await forward({ req, res, opts, body: inbound.bodyBuffer, prepared: null, core, config: reqConfig, log, route: inbound.route, instanceId, throttleModelHint: inbound.throttleModel });
    }
}
