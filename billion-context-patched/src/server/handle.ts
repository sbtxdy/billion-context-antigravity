// #1440 P2 cut 3: proxy request pipeline (handle) extracted verbatim from src/server.ts — pure move, zero behavior change.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { defaultPrompts, type CompressionCore, type Config, type PackSurface, type Prompts } from "acp-kernel";
import { conversationSignalGoogle, type GoogleRequestBody } from "acp-kernel/wire";
import { resolveCompress, resolveCompressPrompts, resolveCompressSurfaceDetailed, resolveRequestConfig, type CompressSettings } from "../compress-settings.js";
import { storeUnpromptedGate } from "../unprompted-gate.js";
import { FALLBACK_EFFECTIVE_WINDOW_FLOOR, findRoute, findRouteKey, lookupContextLimit, resolveConfiguredOutputLimit, resolveContextLimit, resolveDeclaredProtocol, resolveModelEntry, type ProxyOptions } from "../config.js";
import { resolveProxyDecision } from "../upstream-proxy.js";
import { contextFromRegistry, peekRegistryContext, peekRegistryOutputLimit, peekRegistryPriceProfile } from "../registry.js";
import { stampBillingPrice } from "../billing.js";
import { clientFamilyOf, recordClientUa } from "../client-ua-registry.js";
import { DecodedRequestAdmission, DecodedRequestBusyError } from "../request-body-budget.js";
import { hostIdForLog, maskHeadersForLog, maskUrlForLog, maskUrlsInText } from "../log-mask.js";
import { bodyMightCarryImages, buildIncomingImageIndex, pruneRetrieveImgExports, refreshIncomingImageIndex, type IndexedImage } from "../image-restore.js";
import { biliToolsDeclaredOnWire, countBiliToolUses, evaluateSelfHealRound } from "../session-self-heal.js";
import { acquireInFlight, getSessionAsync, hasProcessedState, markDirty, peekSession, releaseInFlight, storeEffectiveConfig, tickPostRebuildAnchor, withSessionLock, type Session } from "../session.js";
import { storeEffectiveSearchPlanAware } from "../decompress-shared.js";
import { estimateRawBodyTokens } from "../preflight.js";
import { gcDumpDirIfConfigured } from "../state-gc.js";
import { countImagesInRawBody, imageTokensInParsedBody } from "../image-tokens.js";
import { recordConflict } from "../conflict-watch.js";
import { getStore } from "../persist.js";
import { enterSessionContext, log as loggerLog } from "../logger.js";
import { emitPreflightError } from "../stream-error.js";
import { affinityToken, clientConversationHeader } from "../session-id.js";
import { prefixAffinity, describeResumeMiss, type AnonymousAffinity } from "../prefix-affinity.js";
import { buildAnonymousProvenance, type AnonymousProvenance } from "../anon-provenance.js";
import { maybeAdoptForkBlocks, maybeAdoptResume } from "../fork-adoption.js";
import { scheduleAffinityPersist } from "../affinity-persist.js";
import { evaluateChain, extractChainCarriers } from "../chain-checkpoint.js";
import { BILI_PASSTHROUGH_HEADER, BILI_PLUGIN_BYPASS_HEADER, isLoopbackAddress, normalizeUpstreamOrigin, provenCompletionReserve, reserveOutputHeadroom, resolveOutputHeadroomCap, shouldReserveOutputHeadroom, type WireProtocol } from "../util.js";
import { checkTunnelDestination, tunnelAllowlistFromEnv } from "../tunnel-guard.js";
import { resolveCompatDropFields } from "../compat-drop.js";
import { DecompressedTooLargeError, decodeRequestBody, IngestBodyTooLargeError } from "../content-encoding.js";
import { matchModelEndpoint } from "../model-endpoints.js";
import { imageRescaleEnabled, limitsDecodedBytes as knobLimitsDecodedBytes, limitsIngestBytes as knobLimitsIngestBytes, noInjectTool as knobNoInjectTool, pluginBypassOverride, rawDumpDir as knobRawDumpDir } from "../knobs.js";
import { extractConversationId, findV1Continuation, isV1BackgroundSideRequest, isV1InternalRequest, spliceV1ContinuationInner, truncateV1ContentsForBudget, unwrapV1Internal, wrapV1Internal } from "../v1internal.js";
import { BILI_HOP_HEADER, capRegistryWindowByStandard, expandedContextSuffixWindow, launcherContextWindow, launcherMaxOutput, noteUnresolvedModelSession, noteWindowSource, UNRESOLVED_MODEL_SESSION_THRESHOLD } from "./context-window.js";
import { NO_IDENTITY_MESSAGE, safeSessionId } from "./headers.js";
import { isAudioOutputCall, isServerToolUtilityCall, isSideRequest, isStructuredOutputCall, resolveSideLane, restoreOutputBudget, sideRequestGuard } from "./side-request.js";
import { artifactSeedHit, detectAcpArtifacts } from "./chain-artifacts.js";
import { MSG_IDS_BODY_FIELD, incomingMsgIdsHeader, incomingMsgIdsOf } from "../msgid-pin.js";
import { prepareGoogle, prepareGoogleCountTokens } from "./prepare-google.js";
import { noteSessionLaneSwitch } from "./session-lane.js";
import { DUMP_PLAINTEXT_BANNER } from "../dump-banner.js";
import { bodyDumpEnabled, isModelDiscoveryPath, isV1InternalControlPlanePath, logDumpFailure, logUnrecognizedPath } from "./observability.js";
import { yieldToEventLoop } from "../yield-loop.js";
import { handleAdminRoute } from "./admin.js";
import { storeEffectiveCcr, storeEffectiveImageRescale, type CcrSettings } from "../store.js";
import { DEFAULT_DECIDE_MAX_TOKENS } from "../nudge-decide.js";
import { featureEnabled } from "../rollout.js";
import { BodyTooLargeError, declPinConflictWarned, forward, forwardUpstreamUrl, googleModelFromPath, googlePathKind, headroomEffectiveLogged, headroomFallbackLogged, headerValue, imageBillingFor, imageReserveFor, imageTokenCapFor, isCountTokensRequest, isPreflightFailFast, NON_CONVERSATION_RELAY_WARN_CAP, preflightCompressIfNeeded, readBody, resolveKnownOutputCeiling, resolveUpstream, selfAddressedLocalPath, scrubCompatDrop, scrubMsgIdFields, warnModelNameMissIfNew, warnRouteMissIfNew, type Prepared } from "../server.js";
import { logRequestCost } from "./request-cost.js";

// #7168/#7439: DSH rides top-level `dsh_*` client extensions on every request —
// `dsh_session_log` (the 8 MiB lossless session-log upload for the official
// DeepSeek API; the model never reads it) plus the sibling `dsh_plugin_packages`.
// During the transition bili INTERCEPTS them: this drops every TOP-LEVEL `dsh_*`
// key so the 8 MiB is never forwarded upstream (no bandwidth waste, no unknown-
// field risk on a non-DeepSeek upstream). Nested `dsh_*` (inside messages, etc.)
// is untouched — only top-level keys go. Returns the same reference when there is
// nothing to drop (fast path). Gated by the `passDshExtensions` rollout flag
// (default OFF = strip). RELEASE the intercept by flipping the flag to 100% once
// the client-extension sideband ships (#6785 / discussion #7439). Exported for tests.
function withoutDshClientExtensions(parsed: unknown): unknown {
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return parsed;
    const rec = parsed as Record<string, unknown>;
    if (!Object.keys(rec).some((k) => k.startsWith("dsh_"))) return parsed;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) if (!k.startsWith("dsh_")) out[k] = v;
    return out;
}

// #5243: warn-once per model when the live codex model table is unavailable and
// window sizing falls back to config.toml model_context_window.
const codexConfigWindowWarned = new Set<string>();

// #6220: BILI_PLUGIN_BYPASS forces the bypass decision for EVERY request, and
// both forced states carry an approved risk that must not be silent (decision
// thread #6220): force-on with the in-process compressor absent sends all
// traffic out uncompressed; force-off sends legacy in-process sessions through
// the full bili pipeline, and their acp-store history degrades to a read-only
// archive. Warn once per process per state — a line per request would be noise
// on a stream that re-sends the same posture every turn.
let bypassOverrideOnWarned = false;
let bypassOverrideOffWarned = false;

// #5608 v3: weakest VERIFIED common-prefix ratio (verifiedPrefix / chainDepth)
// at which a byte-exact MISS may still weakly adopt the closest tracked chain.
// Floor set just below the lowest production telemetry reading in #5608's
// maintainer comments (dsh desktop restart LCP 632/760 ≈ 0.83; others 827/955
// ≈ 0.87, 1395/1523 ≈ 0.92) and far above every measured CI misfire shape
// (head breaks at cell 0–8 of short chains: 0.0–0.67). Only the strictly-
// deeper prefix-break kind is eligible; equal-depth replays (#1486) and
// truncated subviews never adopt weakly regardless of ratio.
const WEAK_ADOPT_MIN_PREFIX_RATIO = 0.8;

// #6088: warn-once per (pre-fork) session when a request negotiates Anthropic
// message threads — every turn then carries only the newest message(s), so the
// session silently never compresses. Keyed by the base id so `|sub:` forks of
// the same conversation do not repeat the line.
const messageThreadsWarned = new Set<string>();

// #2986: the derivedFromSessionId link is what keeps a kind child session
// reachable along its parent chain after a restart — without it the shared
// prefix is re-sent whole and over-window requests 503 (the #2985 failure). It
// is established ONCE per child (low write frequency) but markDirty alone only
// persists it on the debounced cadence: a non-graceful exit inside that window
// drops the link and the child is permanently orphaned. Force an immediate
// durable write so the link lands on disk within a tick instead of the debounce
// window. Fire-and-forget on purpose: this runs on the model-request hot path,
// so we must not stall this response or freeze the event loop (unlike
// flushSync's Atomics.wait retry); a failed write logs here and the debounced
// save retries on the next mutation.
function persistLineageLinkNow(session: Session): void {
    void getStore().writeNow(session).catch((err) => {
        loggerLog("warn", `[${session.id}] [lineage] immediate lineage persist failed (${String(err)}); the debounced save will retry (#2986)`);
    });
}

/** Vertex model ids are mixed-convention — `claude-haiku-5-5` is bare while
 *  others carry an `@YYYYMMDD` tag — so the path-derived id is normalised before
 *  any model-keyed lookup. Logged once per raw id: a silent rewrite would make a
 *  lookup miss read as "compression chose not to", and a line per request would
 *  be noise on a stream that re-sends the same id every turn. */
const vertexModelNormalised = new Set<string>();
const VERTEX_MODEL_LOG_CAP = 64;

export async function handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    opts: ProxyOptions,
    core: CompressionCore,
    config: Config,
    log: (level: string, msg: string) => void,
    instanceId: string,
    instanceStartedAt: number,
    proxyWatchers: Set<number>,
    initialWatcherPid: number | null,
    adminCtx: Parameters<typeof handleAdminRoute>[2],
): Promise<void> {
    const admission = new DecodedRequestAdmission();
    const decodingAbort = new AbortController();
    const close = () => { if (!res.writableEnded) decodingAbort.abort(); };
    res.on("close", close);
    try {
        await handleRequest(req, res, opts, core, config, log, instanceId, instanceStartedAt, proxyWatchers, initialWatcherPid, adminCtx, admission, decodingAbort.signal);
    } finally {
        res.removeListener("close", close);
        admission.release();
    }
}

// #3386: staged heap probes over the local processing window. One oversized
// request can abort the whole process mid-turn (#3386: 25 MiB / 1372 msgs →
// 4 GB heap), and attributing WHICH stage materialized it (raw buffer vs
// toString+JSON.parse graph vs kernel/processTurn rebuild) needs a heap
// sample at each boundary. Gated on the existing --debug flag: zero new
// config surface, zero behavior change when off.
function memProbe(debug: boolean, log: (level: string, msg: string) => void, sessionId: string, stage: string, payloadBytes?: number): void {
    if (!debug) return;
    const mu = process.memoryUsage();
    const mi = (n: number): string => `${Math.round(n / 1048576)}MiB`;
    log("debug", `[${sessionId}] mem-probe ${stage}: heap=${mi(mu.heapUsed)} external=${mi(mu.external)} rss=${mi(mu.rss)}${payloadBytes !== undefined ? ` payload=${payloadBytes}B` : ""}`);
}

// #6884: non-empty header presence, proto-agnostically over Node's header map
// (string values, string[] tolerated for folded multi-values; anything else
// counts as absent). Lane evidence for the wire-client sidecar clauses in
// handleRequest — same trust tier as the verbatim session-id roster
// (src/session-id.ts): the header is client-stamped, not bili-derived.
function hasNonEmptyHeader(h: Record<string, unknown>, name: string): boolean {
    const v = h[name];
    if (typeof v === "string") return v.length > 0;
    if (Array.isArray(v)) return v.some((x) => typeof x === "string" && x.length > 0);
    return false;
}
async function handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    opts: ProxyOptions,
    core: CompressionCore,
    config: Config,
    log: (level: string, msg: string) => void,
    instanceId: string,
    instanceStartedAt: number,
    proxyWatchers: Set<number>,
    initialWatcherPid: number | null,
    adminCtx: Parameters<typeof handleAdminRoute>[2],
    admission: DecodedRequestAdmission,
    decodingSignal: AbortSignal,
): Promise<void> {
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

    // NOTE: WebSocket upgrades are answered by the dedicated 'upgrade' listener
    // in startServer() (above), which is the only reliable path — Node routes
    // upgrade requests there and never to this request handler.
    let bodyBuffer: Buffer;
    let urlPath: string;
    let responsesCompact: boolean;
    let route: ReturnType<typeof resolveUpstream>;
    let upstreamOrigin: string;
    /** #4501: full destination URL this request forwards to — the single basis for
     *  matching providers.* config keys. Path-style requests (no /bili/ tunnel, no
     *  absolute form, non-MITM) leave resolveUpstream undefined so route?.rewrittenUrl
     *  alone misses every per-provider declaration; reconstruct opts.upstream + path
     *  there so config resolves identically across all request forms. */
    let providerDestUrl: string;
    let protocol: WireProtocol | null;
    /** #1295: wire family of a declared custom endpoint (currently only
     *  "commandcode"); plus the zed cloud envelope wire (POST /completions,
     *  body-classified). Undefined for built-in families; drives the envelope
     *  unwrap/rewrap + JSONL codec selection further down the pipeline. */
    let wireFamily: "commandcode" | "zed" | null = null;
    /** Gemini's model, resolved from the request path (its body never carries
     *  one). Undefined for every other protocol. */
    let googleModel: string | undefined;
    /** Anthropic-on-Vertex's model, resolved from the request path for the same
     *  reason: that wire's body carries `anthropic_version` and never `model`.
     *  Undefined for every other protocol. */
    let vertexModel: string | undefined;
    // #903: cost clock starts BEFORE the body read — local= covers body
    // reception + parse + processTurn + rebuild/serialize, i.e. everything bili
    // does before handing off. inboundBytes stays the raw wire size (pre-decode).
    const reqT0 = performance.now();
    let inboundBytes = 0;
    // #1117: read before the body decode below — a passthrough-marked request
    // must relay its ORIGINAL bytes (content-encoding included) untouched.
    const passthroughMark = headerValue(req, BILI_PASSTHROUGH_HEADER) === "1";
    try {
        bodyBuffer = await readBody(req);
        inboundBytes = bodyBuffer.length;
        const url = req.url ?? "";
        urlPath = url.split("?", 2)[0];
        responsesCompact = urlPath.endsWith("/responses/compact");
        route = resolveUpstream(opts, req.url ?? "", req);
        // #409: destination admission for the zero-config /bili/ absolute-URL
        // tunnel. CONNECT has its own gates (mitm.ts); this is the /bili/
        // counterpart — self-proxy, link-local/metadata always denied;
        // loopback/private denied for remote clients unless allowlisted.
        if (route?.tunnel) {
            const verdict = await checkTunnelDestination(route.upstream, {
                selfPort: req.socket.localPort ?? undefined,
                clientLoopback: isLoopbackAddress(req.socket.remoteAddress),
                allowlist: tunnelAllowlistFromEnv(),
                // #2124: delegate hostname classification when egress leaves via an upstream proxy (same per-destination decision buildForwardTarget uses below).
                egressProxied: resolveProxyDecision(opts.routes, opts.proxy, route.rewrittenUrl ?? route.upstream, opts.proxyFallback).proxy !== undefined,
            });
            if (!verdict.ok) {
                log("warn", `[tunnel] denied ${maskUrlsInText(route.upstream)}: ${verdict.message}`);
                // #1686: a resolution failure is transport-class (the resolver was
                // momentarily unreachable; the name itself may be perfectly valid),
                // not a permission decision — 403 tells clients "never will succeed"
                // and kills their retry logic mid-outage. Policy denials stay 403;
                // a malformed embedded URL is a client error (400).
                const status = verdict.code === "unresolvable" ? 502 : verdict.code === "invalid" ? 400 : 403;
                res.writeHead(status, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: verdict.message, code: "tunnel_destination_denied", detail: verdict.code }));
                return;
            }
        }
        upstreamOrigin = route ? route.upstream : /^https?:\/\//i.test(url) ? new URL(url).origin : opts.upstream;
        providerDestUrl = route ? route.rewrittenUrl : /^https?:\/\//i.test(urlPath) ? urlPath : `${opts.upstream}${urlPath}`;
        // #1909: user-declared wire protocol (providers[<url-prefix>].protocol)
        // outranks the built-in suffix heuristics — explicit intent beats
        // inference. Looked up by the FULL destination URL (route.rewrittenUrl
        // keeps the mitm:// scheme for MITM lanes, so mitm:// keys work here
        // like every other provider field); the /bili/<protocol>/ explicit
        // marker still outranks the declaration. POST-with-body only, same
        // gate as the built-in table. Resolved through the prefix hierarchy
        // (deepest EXPLICIT declarer wins); the other fields keep findRoute's
        // single-entry longest-key semantics.
        const declaredProtocol = req.method === "POST" && bodyBuffer.length > 0
            ? resolveDeclaredProtocol(
                opts.routes,
                route ? route.rewrittenUrl : /^https?:\/\//i.test(url) ? url : `${opts.upstream}${url}`,
            )
            : undefined;
        // #1295: declared endpoints are checked BEFORE the built-in path tables —
        // one config source (src/model-endpoints.ts) feeds both this classifier
        // and the client-side fetch claim, so the two gates can no longer drift.
        // The target URL mirrors buildForwardTarget's derivation exactly.
        const declaredTarget = (route ? route.rewrittenUrl : /^https?:\/\//i.test(url) ? url : `${opts.upstream}${urlPath}`)
            .replace(/^mitm:\/\//, "https://");
        const declared = matchModelEndpoint(opts.modelEndpoints, declaredTarget);
        if (req.method !== "POST" || bodyBuffer.length === 0) {
            protocol = null;
        } else if (route?.explicitProtocol !== undefined) {
            if (declared !== undefined && route.explicitProtocol !== declared.wire) {
                const key = `${declared.match}|${route.explicitProtocol}`;
                if (!declPinConflictWarned.has(key)) {
                    declPinConflictWarned.add(key);
                    if (declPinConflictWarned.size > NON_CONVERSATION_RELAY_WARN_CAP) {
                        declPinConflictWarned.delete(declPinConflictWarned.values().next().value as string);
                    }
                    loggerLog("warn", `modelEndpointPatterns declares ${declared.match} as ${declared.wire} but the request URL pins explicit protocol ${route.explicitProtocol}; the URL pin wins — check for a stale declaration or a client baseUrl that pins the other family`);
                }
            }
            protocol = route.explicitProtocol === "google" ? "google" : null;
        } else if (declaredProtocol !== undefined) {
            protocol = declaredProtocol === "google" ? "google" : null;
        } else if (declared !== undefined) {
            protocol = declared.wire === "google" ? "google" : null;
        } else {
            let destPath = urlPath;
            if (route?.rewrittenUrl !== undefined) {
                try {
                    destPath = new URL(route.rewrittenUrl).pathname;
                } catch {
                    destPath = "";
                }
            }
            protocol = googlePathKind(destPath) !== null ? "google" : null;
        }
        // Gemini carries the model in the PATH, not the body — resolve it here so
        // the window/config block below and every later model-keyed decision see
        // it on a request whose body has no `model` field (#google).
        googleModel = protocol === "google" ? googleModelFromPath(urlPath) : undefined;
        vertexModel = undefined;
        // Issue #99: decode body only for known protocols — passthrough requests
        // (e.g. GET /models) must forward raw bytes without content-encoding decode.
        if (!passthroughMark && protocol !== null && bodyBuffer.length > 0) {
            try {
                const decoded = await decodeRequestBody(headerValue(req, "content-encoding"), bodyBuffer, knobLimitsDecodedBytes(), { signal: decodingSignal, onBytes: (bytes) => admission.observe(bytes) });
                // #5794: identity (uncompressed) bodies never fire the onBytes
                // hook above — it only runs inside the decompression path — so
                // they were invisible to the large-body slot budget (a 51.2 MiB
                // plain-JSON body consumed no slot at all). Observe the decoded
                // size here; idempotent — a compressed body already observed
                // via onBytes is admitted and this no-ops.
                admission.observe(decoded.body.byteLength);
                // #5794 item 2: the slot budget above caps CONCURRENCY of large
                // decodes; a SINGLE oversized body still burns the event loop
                // for seconds in the JSON.parse + normalization sweep (the
                // 51.2 MiB / 29,619-message incident: 5.5–7.2 s per round,
                // 54.6% of local CPU, 747 s FATAL → cold caches for every
                // session). Any TEXT-dominated parseable body above the ingest
                // cost band is already ≥ ~8M tokens — beyond every real model
                // window — so refuse it HERE, after decode (which can balloon
                // 10:1) but before the sweep that costs the seconds. DISABLED
                // by default for all lanes (#7426: on the re-send lanes the raw
                // inbound byte count is not a valid "beyond model window"
                // proxy); set a byte value to re-enable.
                //
                // Image-bearing bodies are exempt on EVERY lane: base64 pixels
                // are excluded from the token meter by design ("images billed
                // separately, never doom on raw bytes" — #496/#1800/#857), so
                // "over-band = over-window" does not hold for them. #3909's
                // ~48 MiB image-dense chat requests and #3701's ~38.5 MiB
                // WS-screenshot bodies are supported workloads governed by the
                // slot budget, the receive cap and the per-request byte caps. The
                // probe is a cheap substring gate,
                // so the text-dump rejection (#5794's shape) stays parse-free.
                const ingestCap = knobLimitsIngestBytes();
                if (ingestCap > 0 && decoded.body.byteLength > ingestCap
                    && countImagesInRawBody(protocol, decoded.body) === 0) {
                    throw new IngestBodyTooLargeError(ingestCap, decoded.body.byteLength);
                }
                bodyBuffer = decoded.body;
                if (decoded.decoded) delete req.headers["content-encoding"];
            } catch (decErr) {
                if (decErr instanceof DecompressedTooLargeError || decErr instanceof IngestBodyTooLargeError || decErr instanceof DecodedRequestBusyError || decodingSignal.aborted) throw decErr;
                // #619: bili can't decode this content-encoding -> don't 400. Drop
                // protocol so the request falls to the verbatim passthrough below,
                // relaying the ORIGINAL still-encoded bytes (the reassignment never
                // ran and the content-encoding header stays intact) so the upstream
                // applies its own decode - mirroring the JSON.parse path.
                protocol = null;
                log("warn", `decode body failed (${String(decErr)}) - forwarding raw body verbatim to ${maskUrlsInText(upstreamOrigin)}`);
            }
        }
    } catch (err) {
        if (decodingSignal.aborted || res.destroyed) return;
        if (err instanceof DecodedRequestBusyError) {
            log("warn", "503: large decoded request budget is busy");
            res.writeHead(503, { "content-type": "application/json", "retry-after": "1" });
            res.end(JSON.stringify({ error: { type: "request_body_busy", stage: "decode", message: err.message } }));
            return;
        }
        if (err instanceof BodyTooLargeError || err instanceof DecompressedTooLargeError || err instanceof IngestBodyTooLargeError) {
            log("warn", `413: request body exceeds ${err.limit} bytes`);
            res.writeHead(413, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { type: "request_too_large", stage: err instanceof IngestBodyTooLargeError ? "ingest" : err instanceof BodyTooLargeError ? "receive" : "decode", message: err.message } }));
            return;
        }
        log("warn", `failed to prepare inbound request (${String(err)}) - 400`);
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "invalid_request", message: String(err) } }));
        return;
    }
    // #1757: resolve compat.dropFields once, ahead of the verbatim branches
    // that forward before reaching the final boundary (they can't use
    // forward()'s own resolution). Same destination derivation as
    // buildForwardTarget, so the list matches what the processed path applies.
    const compatDropPaths = resolveCompatDropFields(opts.routes, forwardUpstreamUrl(req, opts, route), opts.compat?.dropFields);
    // #1117: an unattributed in-process caller (native patch marked it — its
    // URL was already /bili/-routed by the settings overlay, so refusal was
    // impossible client-side) relays byte-untouched, mirroring a direct send
    // without the overlay: no session, no injection, no guard. Same raw
    // forward as the #920 bypass.
    if (passthroughMark) {
        log("debug", `passthrough: ${req.method ?? "?"} ${maskUrlForLog(req.url ?? "")} — unattributed in-process caller (#1117), relaying verbatim`);
        await forward(req, res, opts, scrubMsgIdFields(scrubCompatDrop(bodyBuffer, compatDropPaths, log), log), null, core, config, log, route, instanceId, undefined, undefined, undefined, googleModel);
        return;
    }
    // #300: bili→bili chain detection. If the inbound request already carries
    // the x-bili-hop marker, an upstream bili instance already ran the
    // compression pipeline on it. Processing it again would double-compress
    // and corrupt session state (#292). Skip ALL processing (no tool/tag
    // injection, no acp-loop, no session state) and pass the request through
    // verbatim. Clients never send this header, so its presence on an inbound
    // request always means "came from a bili instance".
    const hopMarker = headerValue(req, BILI_HOP_HEADER);
    if (hopMarker !== undefined) {
        const selfLoop = hopMarker === instanceId;
        log("warn", selfLoop
            ? `[chain] inbound request carries THIS instance's ${BILI_HOP_HEADER} marker (${hopMarker}) — self-loop detected. Passing through without processing; check your upstream config (it may point back to this instance).`
            : `[chain] inbound request carries ${BILI_HOP_HEADER} from another bili instance (${hopMarker}) — bili→bili chain detected. Passing through without processing to avoid double compression; keep only one bili instance in the chain.`);
    }
    // #1086: byte pre-filter for the ACP-artifact content fallback — the only
    // remaining signal when a middlebox strips x-bili-hop. The DECISION is
    // deferred until session identity is resolved below: artifacts in a
    // session THIS instance processed are self-produced and must run through
    // the kernel (v0.1.133 judged them chains before binding, which stopped
    // compression permanently on single-instance setups).
    // #1100: "no local state ⇒ foreign" is only sound when persistence proves
    // ownership across a restart. With BILI_PERSIST=0 an instance can't recover
    // ownership, so "no state" is ambiguous with our own replayed session — a
    // decisive passthrough would re-brick compression (#1086). Skip the fallback
    // entirely when the store is disabled; the hop marker above still catches chains.
    const artifactSeed = hopMarker === undefined && bodyBuffer.length > 0
        && opts.chainContentDetection !== false && getStore().enabled && artifactSeedHit(bodyBuffer);
    // #920: legacy opencode-acp sessions bypass the whole pipeline. The thin
    // plugin stamps this header per request for sessions with acp state on
    // disk; acp owns their context in-process, so binding/injecting/compressing
    // here would double-manage it. Raw forward, zero state touched.
    // #6220: BILI_PLUGIN_BYPASS overrides this decision per request —
    //   "on"  → force bypass (every request forwarded verbatim)
    //   "off" → never bypass (ignore the header)
    //   unset → current behavior (the header decides)
    const bypassOverride = pluginBypassOverride();
    const headerBypass = headerValue(req, BILI_PLUGIN_BYPASS_HEADER) === "1";
    if (bypassOverride === "on" && !bypassOverrideOnWarned) {
        bypassOverrideOnWarned = true;
        log("warn", "BILI_PLUGIN_BYPASS=on — every inbound request is forwarded verbatim (no tool injection, no nudge, no session binding); if the in-process compressor is not loaded, traffic goes out with NO compression (#6220)");
    }
    if (bypassOverride === "off" && headerBypass && !bypassOverrideOffWarned) {
        bypassOverrideOffWarned = true;
        log("warn", "BILI_PLUGIN_BYPASS=off — inbound x-bili-plugin-bypass header ignored; legacy in-process compression sessions now run the full bili pipeline (their acp-store history degrades to a read-only archive) (#6220)");
    }
    const bypass = bypassOverride === "on" || (bypassOverride === "auto" && headerBypass);
    if (bypass) {
        const reason = bypassOverride === "on" ? "forced by BILI_PLUGIN_BYPASS=on" : "legacy in-process compression";
        log("debug", `bypass: ${req.method ?? "?"} ${maskUrlForLog(req.url ?? "")} — raw passthrough (${reason})`);
        await forward(req, res, opts, scrubMsgIdFields(scrubCompatDrop(bodyBuffer, compatDropPaths, log), log), null, core, config, log, route, instanceId, undefined, undefined, undefined, googleModel ?? vertexModel);
        return;
    }
    const countTokens = isCountTokensRequest(req.method ?? "GET", urlPath, bodyBuffer.length > 0);
    // Per-request context limit: look up body.model against the per-route model
    // declaration in providers.json first (same model can have different
    // windows behind different relays), then the built-in table. Falls back to
    // the global env default if neither matches.
    // Parse body once and reuse everywhere (fixes duplicate JSON.parse).
    let parsed: unknown = null;
    let bodyText: string | undefined;
    let bodyParseDeferred = false;
    let deferredMsgCount = 0;
    if (protocol && bodyBuffer.length > 0) {
        bodyText = bodyBuffer.toString("utf8");
        try {
            parsed = JSON.parse(bodyText);
        } catch {
            parsed = null;
        }
    }
    if (!featureEnabled("passDshExtensions")) parsed = withoutDshClientExtensions(parsed);
    // #3129: CloudCode/Antigravity v1internal dialect — unwrap the outer envelope
    // so the pipeline sees a standard GoogleRequest, and decide identity. The
    // inner request.sessionId is a constant FNV-1a hash, so identity comes from
    // the stable Conversation ID in the system instruction instead. Background
    // utility calls bypass the ACP state machine entirely (verbatim passthrough).
    let v1Meta: Record<string, unknown> | undefined;
    let v1Model: string | undefined;
    let v1ConvId: string | undefined;
    if (protocol === "google" && parsed !== null && isV1InternalRequest(urlPath, parsed)) {
        const unwrapped = unwrapV1Internal(parsed as Record<string, unknown>);
        parsed = unwrapped.inner;
        v1Meta = unwrapped.meta;
        v1Model = unwrapped.model ?? undefined;
        v1ConvId = extractConversationId(unwrapped.inner) ?? undefined;
        if (isV1BackgroundSideRequest(unwrapped.meta, unwrapped.inner)) {
            // #6457: size-gate the verbatim passthrough. A requestType=checkpoint
            // packs the FULL uncompressed local history into inner.contents; once
            // that exceeds the upstream window the forward is a guaranteed 400
            // ("input token count exceeds the maximum number of tokens") that
            // Antigravity treats as fatal — it terminates the whole agent loop.
            // No session is bound at this point, so resolve a lightweight window
            // (providers table → built-in table → global modelContextLimit) and
            // guard it with the #554 sideRequestGuard.
            const v1Host = (() => {
                try { return upstreamOrigin ? new URL(upstreamOrigin).host : undefined; } catch { return undefined; }
            })();
            const hasV1TierEvidence = v1Model ? expandedContextSuffixWindow(v1Model) !== undefined : false;
            const window =
                resolveContextLimit(opts.routes, upstreamOrigin, v1Model)
                ?? (v1Model ? capRegistryWindowByStandard(v1Model, peekRegistryContext(v1Model, v1Host), hasV1TierEvidence) : undefined)
                ?? config.modelContextLimit;
            const guard = sideRequestGuard(unwrapped.inner, "google", window);
            const requestTypeLabel = typeof unwrapped.meta.requestType === "string" ? unwrapped.meta.requestType : "micro";
            if (!guard.blocked) {
                log("info", `v1internal background utility call (requestType=${requestTypeLabel}) — verbatim passthrough, ACP state machine bypassed (#3129)`);
                await forward(req, res, opts, scrubMsgIdFields(scrubCompatDrop(bodyBuffer, compatDropPaths, log), log), null, core, config, log, route, instanceId, undefined, undefined, undefined, v1Model ?? googleModel ?? vertexModel);
                return;
            }
            // Over window: shrink inner.contents to fit (first user instruction
            // anchor + most recent contiguous tail), re-wrap the envelope, and
            // re-guard the truncated body before forwarding.
            const overhead = estimateRawBodyTokens({ ...unwrapped.inner, contents: [] });
            const budget = guard.limit - overhead;
            const truncated = truncateV1ContentsForBudget(unwrapped.inner.contents, budget, { model: v1Model });
            const truncatedInner = { ...unwrapped.inner, contents: truncated.contents };
            const reGuard = sideRequestGuard(truncatedInner, "google", window);
            if (truncated.contents.length > 0 && !reGuard.blocked) {
                const rewrapped = wrapV1Internal(truncatedInner, unwrapped.meta);
                const newBuffer = Buffer.from(JSON.stringify(rewrapped), "utf8");
                log("warn", `v1internal background utility call (requestType=${requestTypeLabel}) ~${guard.estimate} tokens over window ${guard.limit} — truncated to ${truncated.contents.length} contents to fit (#6457)`);
                await forward(req, res, opts, scrubMsgIdFields(scrubCompatDrop(newBuffer, compatDropPaths, log), log), null, core, config, log, route, instanceId, undefined, undefined, undefined, v1Model ?? googleModel ?? vertexModel);
                return;
            }
            // Still over after shrinking (pathological single giant message):
            // block locally instead of forwarding a guaranteed 400 (#554 pattern).
            log("warn", `v1internal background utility call (requestType=${requestTypeLabel}) ~${guard.estimate} tokens cannot be shrunk under window ${guard.limit} (model=${v1Model ?? "unknown"}) — NOT forwarded: guaranteed upstream 400 (#6457)`);
            if (!res.headersSent && !res.writableEnded && !res.destroyed) {
                res.writeHead(413, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    error: {
                        type: "server_error",
                        code: "v1internal_side_request_payload_too_large",
                        message: `v1internal side-request payload (~${guard.estimate} tokens) reaches the effective context window ${guard.limit} (model=${v1Model ?? "unknown"}) and cannot be shrunk; NOT forwarded — the payload is too large (#6457). Shrink the conversation or raise the model's context window.`,
                        retryable: false,
                    },
                }));
            }
            return;
        }
        log("debug", `v1internal envelope unwrapped (model=${v1Model ?? "?"} convId=${v1ConvId ?? "none"})`);
    }
    // #2824: one cheap raw-text pass decides whether the incoming-image index
    //  (#1995/#2607) can find anything — a provably image-free body skips BOTH
    //  index builds (each one re-converts the full history wire→core). The
    //  predicate over-approximates by design; see bodyMightCarryImages.
    const bodyMayCarryImages = protocol !== null && bodyText !== undefined ? bodyMightCarryImages(bodyText, protocol) : false;
    bodyText = undefined;
    // #903: inbound message count for the per-request cost line — messages
    // (anthropic/openai), input (responses), or contents (google/v1internal);
    // null when the body has none. A deferred body carries the count the span
    // scan measured.
    const inboundMsgs: number | null = (() => {
        if (bodyParseDeferred) return deferredMsgCount;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
        const p = parsed as Record<string, unknown>;
        if (Array.isArray(p.messages)) return p.messages.length;
        if (Array.isArray(p.input)) return p.input.length;
        if (Array.isArray(p.contents)) return p.contents.length;
        return null;
    })();
    // #1395 step 3 (#1421): chain-checkpoint ENFORCEMENT — first-processor-
    // wins. A verifiable checkpoint means an upstream bili already ran the
    // pipeline on this exact body: forward it verbatim (pipeline skipped)
    // instead of re-running kernel/injection. Only trusted verdicts skip;
    // stale-unmatched carriers are stripped and processed normally (this
    // instance becomes the processor and re-stamps on egress in forward()).
    // Gated like the legacy artifact fallback (chainContentDetection) and
    // skipped when x-bili-hop is present (that path already decides).
    let chainSkip = false;
    if (protocol && hopMarker === undefined && opts.chainContentDetection !== false && parsed !== null && typeof parsed === "object") {
        try {
            const chainCtx = evaluateChain(parsed, protocol);
            if (chainCtx.verdict !== "none") {
                const sel = chainCtx.selected;
                const selTxt = sel ? ` (v=${sel.v} processor=${sel.processor} issued-at=${sel.issuedAt} request-id=${sel.requestId})` : "";
                const malTxt = chainCtx.malformed > 0 ? ` malformed=${chainCtx.malformed}` : "";
                const head = `[chain] inbound ${protocol} request carries ${chainCtx.candidates.length} chain checkpoint(s) — verdict=${chainCtx.verdict}${selTxt}${malTxt}`;
                switch (chainCtx.verdict) {
                    case "valid":
                        chainSkip = true;
                        log("info", `${head}; first-processor-wins: forwarding verbatim, pipeline skipped (#1421)`);
                        break;
                    case "recent-mismatch":
                        chainSkip = true;
                        log("warn", `${head}; interop: forwarding verbatim + warn (well-formed fresh checkpoint, no digest match — body may have drifted since stamp) (#1421)`);
                        break;
                    case "stale":
                        if (chainCtx.selectedMatched) {
                            chainSkip = true;
                            log("warn", `${head}; digest match but out-of-window/future timestamp — forwarding verbatim + warn (replay or clock skew) (#1421)`);
                        } else {
                            parsed = extractChainCarriers(parsed, protocol).stripped;
                            log("info", `${head}; no digest match — stripping stale checkpoint(s), processing normally (#1421)`);
                        }
                        break;
                    case "invalid":
                        log("warn", `${head}; never trusted — processing normally (#1421)`);
                        break;
                }
            }
        } catch (err) {
            log("debug", `[chain] evaluation failed (${String(err)}); ignoring`);
        }
    }
    // #806: a parseable body missing the conversation field used to crash the
    // kernel's conversation-signal fingerprint (body.messages.find on undefined —
    // top-level arrays included) and surface as an opaque 502; #806 answered that
    // with a 400. #1284 showed the 400 is the wrong verdict for the common case:
    // the native fetch patch claims by URL SHAPE alone (isModelApiUrl), which
    // cannot tell a model endpoint from any other API ending in /messages or
    // /chat/completions — a dsh plugin writing single-message records to
    // .../sessions/<id>/messages died with an unretryable 400 before ever
    // reaching its own upstream. The proxy is the only layer that sees both URL
    // and body, so the body is the deciding signal: not a model conversation ⇒
    // relay verbatim, exactly like the unparseable-body path — the upstream
    // rejects its own API contract. (#806's crash cannot recur: a verbatim
    // forward never enters the kernel.)
    // Resolve both the context model and exact wire model before any verbatim
    // path can forward without a Prepared request.
    const bodyModel = parsed && typeof parsed === "object" && "model" in parsed && typeof parsed.model === "string" ? parsed.model : undefined;
    const requestModel = bodyModel ?? googleModel ?? v1Model;
    const throttleModel = v1Model ?? googleModel ?? bodyModel;

    // Capture the CLIENT's raw incoming request (before bili rebuilds) to
    // resolve whether codex sends previous_response_id + full input vs delta.
    if (opts.debug && parsed && typeof parsed === "object") {
        const p = parsed as Record<string, unknown>;
        const hasPrev = p.previous_response_id !== undefined;
        const inLen = Array.isArray(p.input) ? p.input.length : 0;
        log("info", `[debug] INCOMING previous_response_id=${hasPrev ? String(p.previous_response_id).slice(0, 16) : "absent"} input_items=${inLen} instructions=${p.instructions !== undefined ? "present" : "absent"}`);
    }
    // Per-request context limit + compression tuning: look up body.model against
    // the per-route model declaration first, then the built-in table / registry.
    // Compress settings (global → provider → model) merge deepest-field-wins and
    // are applied on top of the resolved limit. `compress.contextLimit` (an
    // absolute number, a "70%" string of the native window, or unset → native)
    // overrides the table.
    let reqConfig = config;
    // #736: the resolved NATIVE window (before the compress.modelContextLimit
    // override and the codex align) plus what shrank the effective window below
    // it — threaded into preflightCompressIfNeeded so a fail-fast can tell the
    // operator that their own setting, not the upstream, is the wall they hit.
    let resolvedNativeWindow: number | undefined;
    let windowShrinkReason: "operator" | "codex" | undefined;
    // The window was clamped to a codex live-table value that already reserves
    // codex's own output headroom (effective_context_window_percent) — see
    // codexWindowNetsOutputHeadroom. Gates the default output reservation below.
    let codexWindowNetsOutput = false;
    // True when the resolved native window came from a low-confidence fallback
    // (built-in table / env default) instead of an authoritative source — such
    // windows get an effective-floor after output-headroom reservation (see
    // FALLBACK_EFFECTIVE_WINDOW_FLOOR). Cleared when an async registry hit
    // replaces the value.
    let nativeFromFallback = false;
    // C4 (PR #7684): model judged on the anonymous default window THIS request
    // (set inside the window block; read again where the session is bound, to
    // apply / record the session-local ratchet).
    let ratchetableWindowModel: string | undefined;
    // Effective compression prompts for this request: resolved from the same
    // three-level cascade (global → provider → model) as the limit above, then
    // threaded into every prepare* path so the system prompt, the nudge text,
    // and the compress-loop system prompt all use one consistent Prompts set
    // (kernel contract: renderNudgeText and the adapter prompt must match).
    let reqPrompts: Prompts = defaultPrompts;
    let reqSurface: PackSurface = {};
    let reqSurfacePack = "default";
    let wsSourceForLog: string | undefined;
    // [#1097] host-only CCR policy for this request scope (three-level
    // merge); resolved before the session is bound, then stamped onto it below so
    // every view / injection / execution site reads one value.
    let resolvedCcrCfg: CcrSettings | undefined;
    // [#1336] host-only plan-aware search flag for this request scope (three-
    // level merge); stamped onto the session below like the other per-request
    // policies. Off unless compress.search.planAware=true at some level.
    let resolvedSearchPlanAware = false;
    let reqModelId: string | undefined;
    if (parsed && typeof parsed === "object") {
        // Gemini's model lives in the request path, every other wire carries it
        // in the body — either way the window/config block below needs one.
        const model = requestModel;
        reqModelId = typeof model === "string" ? model : undefined;
        if (model) {
            const embeddedUrl = providerDestUrl;
            // Native-window resolution order: (0) per-request TIER EVIDENCE
            // that this request runs on an expanded tier — (a) the client's
            // `anthropic-beta` larger-context negotiation (context-1m-… →
            // 1,000,000) or (b) an [Nm]-suffixed model name (claude-opus-5-5[1m]
            // → 1M) — the most direct evidence of the window the upstream will
            // serve, so it outranks every static source (the model table /
            // registry list the STANDARD window, e.g. 200K for claude); (1) a cooperative
            // plugin's report (the agent's own config — most authoritative, gated
            // on the x-bili-plugin marker so a plain client cannot rewrite the
            // nudge denominator by name); (1b) the launcher's per-model
            // windows (BILI_LAUNCHER_MODEL_WINDOWS — the client's own
            // models.json/models.yml contextWindow, authoritative for this
            // deployment, no header trust needed since only the launcher
            // sets the env); (2) the user's per-route per-model declaration —
            // operator-controlled and deployment-specific: the same model name
            // can have different windows behind different relays (a private
            // relay may serve gpt-5.6-sol at 272K while models.dev lists the
            // official 1M), so an explicit declaration always outranks the
            // auto-fetched registry (#344); (3) a WARM models.dev registry
            // cache (daily refresh — outranks the static table whenever
            // already resident; peek never fetches, cold start skips to (4)
            // without blocking) — for TIER-GATED families (claude-) a registry
            // value above the built-in standard window is capped back to the
            // standard when rank 0 saw no tier evidence (#1321: models.dev
            // advertises the max tier, plain plans serve the standard one);
            // (4) the built-in CONTEXT_LIMIT_TABLE
            // fallback. Operator tuning via compress.modelContextLimit still
            // outranks everything inside resolveRequestConfig.
            const host = (() => { try { return embeddedUrl ? new URL(embeddedUrl).host : undefined; } catch { return undefined; } })();
            const suffixWindow = expandedContextSuffixWindow(model);
            const hasTierEvidence = suffixWindow !== undefined;
            const launcherWindow = launcherContextWindow(model);
            const configuredModelEntry = resolveModelEntry(opts.routes, embeddedUrl, model);
            const configuredWindow = configuredModelEntry.entry?.context && configuredModelEntry.entry.context > 0 ? configuredModelEntry.entry.context : undefined;
            const operatorWindowTuned = resolveCompress(opts.routes, embeddedUrl, model, opts.compress).modelContextLimit !== undefined;
            const routeKey = findRouteKey(opts.routes, embeddedUrl);
            const providerKeys = Object.keys(opts.routes);
            const routeLabel = routeKey !== undefined
                ? hostIdForLog(routeKey)
                : (providerKeys.length > 0 ? "miss" : "none");
            let diagOrigin: string | undefined;
            if (embeddedUrl) {
                try {
                    const u = new URL(embeddedUrl);
                    if (u.host) diagOrigin = `${u.protocol}//${u.host}`;
                } catch {}
            }
            const peekWindow = capRegistryWindowByStandard(model, peekRegistryContext(model, host), hasTierEvidence);
            let native = suffixWindow
                ?? launcherWindow
                ?? configuredWindow
                ?? peekWindow
                ?? lookupContextLimit(model);
            nativeFromFallback = !suffixWindow && !launcherWindow && !peekWindow && !configuredWindow && !operatorWindowTuned;
            if (!native) {
                native = capRegistryWindowByStandard(model, await contextFromRegistry(model, host), hasTierEvidence);
                if (native) nativeFromFallback = false;
            }
            reqConfig = resolveRequestConfig(config, opts.routes, embeddedUrl, model, native, opts.compress, { ...opts.namedProviders ?? {} });
            if (native === undefined && !operatorWindowTuned) ratchetableWindowModel = model;
            {
                const wsSource = suffixWindow ? "model-suffix" : launcherWindow ? "launcher" : configuredWindow ? "configured" : peekWindow ? "registry-peek" : native ? "table-or-registry" : "default";
                wsSourceForLog = wsSource;
                if (noteWindowSource(model)) {
                    log("info", `[window] model=${model} source=${wsSource} native=${native ?? "none"} base=${reqConfig.modelContextLimit} launcher=${launcherWindow ?? "none"} configured=${configuredWindow ?? "none"} peek=${peekWindow ?? "none"} fallback=${nativeFromFallback} upstream=${embeddedUrl ? hostIdForLog(embeddedUrl) : "none"} route=${routeLabel}`);
                    if (configuredModelEntry.viaNormalization && configuredWindow !== undefined)
                        log("info", `[window] model=${model} matched providers entry "${configuredModelEntry.declaredName}" via separator/case normalization (client renamed the model id) — configured=${configuredWindow}`);
                    if (nativeFromFallback && native === undefined) {
                        log("warn", `[window] model=${model} resolved to NOTHING (no tier evidence, launcher report, configured declaration, registry entry, or built-in table match) — sizing against the anonymous default ${reqConfig.modelContextLimit}; declare providers.<upstream>.models.${model}.context (and .output) for this deployment to size it properly (#5490)`);
                    }
                }
            }
            const declaredNames = routeKey !== undefined ? Object.keys(opts.routes[routeKey]?.models ?? {}) : [];
            if (routeKey === undefined && providerKeys.length > 0) warnRouteMissIfNew(diagOrigin, model, providerKeys, log);
            else if (routeKey !== undefined && declaredNames.length > 0 && configuredModelEntry.entry === undefined) warnModelNameMissIfNew(diagOrigin, model, declaredNames, log);
            resolvedNativeWindow = native;
            if (operatorWindowTuned && native !== undefined && reqConfig.modelContextLimit < native) {
                windowShrinkReason = "operator";
            }
            const compressCfg = resolveCompress(opts.routes, embeddedUrl, model, opts.compress);
            // [#1207 owner decision] CCR is opt-in on every lane: the raw
            // three-level merge IS the arming decision — no `ccr` key at any
            // level leaves resolvedCcrCfg undefined and the session never
            // arms. Turn it on only by setting compress.ccr.enabled=true at
            // some config level, after local verification.
            resolvedCcrCfg = compressCfg.ccr;
            resolvedSearchPlanAware = compressCfg.search?.planAware === true;
            reqPrompts = resolveCompressPrompts(compressCfg);
            const surfaceRes = resolveCompressSurfaceDetailed(compressCfg);
            reqSurface = surfaceRes.surface;
            reqSurfacePack = surfaceRes.packName;
        }
    }
    let prepared: Prepared | null = null;
    // Whether this request has already been handed to forward(). `prepared`
    // cannot answer that: the codex compaction_trigger path deliberately skips
    // the kernel and forwards its own normalized body with `prepared === null`,
    // so the passthrough tail below would forward the raw body a second time.
    let forwarded = false;
    // #661: route-scoped passthrough — the global flag's semantics, limited to
    // requests whose upstream URL matches a provider route with
    // `passthrough: true` (upstreams that fingerprint the request body).
    const routePassthrough = !opts.passthrough && findRoute(opts.routes, providerDestUrl)?.passthrough === true;
    if (routePassthrough && hopMarker === undefined && protocol && parsed) {
        log("info", `[route-passthrough] ${maskUrlsInText(providerDestUrl)} matches a passthrough route — forwarding verbatim, kernel bypassed`);
    }
    // #300: `hopMarker !== undefined` means an upstream bili already processed
    // this request — skip the whole pipeline (prepared stays null) so the
    // passthrough path below forwards it verbatim. #1421: `chainSkip` is the
    // content-level twin of the same decision (verifiable checkpoint present).
    if (!opts.passthrough && !routePassthrough && !chainSkip && hopMarker === undefined && protocol && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const sessionHeader = headerValue(req, opts.sessionHeader);
        const clientConv = clientConversationHeader(req.headers);
        const convHeader = clientConv ?? sessionHeader;
        const googleSignal = conversationSignalGoogle(parsed as GoogleRequestBody, convHeader);
        const googleIdentity = {
            value: v1ConvId ?? googleSignal,
            source: v1ConvId || convHeader ? ("header" as const) : ("content-fingerprint" as const),
            clientProvided: !!v1ConvId || !!convHeader,
        };
        const stampedInboundMsgIds = incomingMsgIdsOf(parsed);
        const headerStampedMsgIds = stampedInboundMsgIds === undefined
            ? incomingMsgIdsHeader(req.headers["x-bili-msg-ids"])
            : undefined;
        const inboundMsgIds = stampedInboundMsgIds ?? headerStampedMsgIds;
        if (stampedInboundMsgIds === undefined && inboundMsgIds !== undefined) {
            (parsed as Record<string, unknown>)[MSG_IDS_BODY_FIELD] = [...inboundMsgIds];
        }
        const conversation = googleIdentity.value;
        const clientProvided = googleIdentity.clientProvided;
        let affinityMessagesCache: unknown[] | null = null;
        const affinityMessageList = (): unknown[] => {
            if (affinityMessagesCache !== null) return affinityMessagesCache;
            const raw = (parsed as GoogleRequestBody).contents ?? [];
            affinityMessagesCache = Array.isArray(raw) ? raw : [];
            return affinityMessagesCache;
        };
        let anonAffinity: AnonymousAffinity | null = null;
        let anonProvenance: AnonymousProvenance | undefined;
        if (!clientProvided) {
            anonAffinity = prefixAffinity.resolve(affinityMessageList());
            if (!anonAffinity) {
                log("warn", `400: no stable conversation identity on ${protocol} request → ${maskUrlsInText(upstreamOrigin)}; refusing to create a content-fingerprint session (#286)`);
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: { type: "invalid_request_error", message: NO_IDENTITY_MESSAGE } }));
                return;
            }
            if (anonAffinity.via === "simhash" && anonAffinity.adoption) {
                // #2265: the exact chain broke (client-side decorative rewrite,
                //  e.g. Trae re-stamping model tags) but chain-level similarity
                //  re-attached the EXISTING session — fold state survives.
                log("info", `[prefix-affinity] simhash adoption: anonymous ${protocol} request → session ${anonAffinity.sessionId} (chain rewritten client-side; ${Math.round(anonAffinity.adoption.coverage * 100)}% of ${anonAffinity.matchedDepth} positions similar, mean Hamming ${anonAffinity.adoption.meanHamming.toFixed(1)} — re-attaching, compression state preserved #2265)`);
                loggerLog("info", `[prefix-affinity] session ${anonAffinity.sessionId} re-attached via simhash alignment (coverage ${Math.round(anonAffinity.adoption.coverage * 100)}%, depth ${anonAffinity.matchedDepth}/${anonAffinity.incomingDepth})`);
            } else if (anonAffinity.matchedDepth > 0) {
                log("info", `[prefix-affinity] anonymous ${protocol} request → session ${anonAffinity.sessionId} (prefix match depth=${anonAffinity.matchedDepth}/${anonAffinity.incomingDepth}, tail=${anonAffinity.tailHash.slice(0, 8)}; fork semantics: diverged histories split on their next request)`);
                loggerLog("info", `[prefix-affinity] session ${anonAffinity.sessionId} matched at depth ${anonAffinity.matchedDepth}/${anonAffinity.incomingDepth} (tail=${anonAffinity.tailHash.slice(0, 8)})`);
            } else {
                // #2879: this fresh mint is the ONE observable moment the
                // producer exists — capture its fingerprint here or the pfa-*
                // ledger is forever unattributable (H1/H2 could not be told
                // apart from #2847's files). First-writer-wins downstream.
                anonProvenance = buildAnonymousProvenance(req.headers, affinityMessageList(), req.socket?.remoteAddress);
                const provSuffix = `; ua=${JSON.stringify(anonProvenance.ua ?? "-")} plugin=${anonProvenance.pluginAgent ?? "-"} first=${JSON.stringify(anonProvenance.firstMsg ?? "-")}`;
                const lineage = anonAffinity.lineage ? `; lineage=${anonAffinity.lineage.reason} of ${anonAffinity.lineage.parents.join(",")}` : "";
                log("info", `[prefix-affinity] new anonymous session ${anonAffinity.sessionId} (depth=${anonAffinity.incomingDepth}, tail=${anonAffinity.tailHash.slice(0, 8)}${lineage}${provSuffix})`);
                loggerLog("info", `[prefix-affinity] new session ${anonAffinity.sessionId} at depth ${anonAffinity.incomingDepth} (tail=${anonAffinity.tailHash.slice(0, 8)}${lineage}${provSuffix})`);
                // A verified anonymous history replay is evidence of possible
                // identity loss, not proof that the identified client moved.
                if (anonAffinity.orphanSuspect !== undefined && anonAffinity.orphanSuspect.length > 0) {
                    const suspects = anonAffinity.orphanSuspect.join(", ");
                    log("warn", `[prefix-affinity] anonymous ${protocol} replay matches a full history prefix of identified session(s) ${suspects} — possible identity loss; original session state retained (#2791 family)`);
                    for (const sid of anonAffinity.orphanSuspect) {
                        const suspect = peekSession(sid);
                        if (!suspect) continue;
                        recordConflict(suspect, "identity-orphan", `anonymous ${protocol} request replayed a verified full history prefix without client identity (incoming depth ${anonAffinity.incomingDepth}); served as ${anonAffinity.sessionId} — possible identity loss, original session state retained (#2791 family)`);
                    }
                }
            }
        }
        const sessionId = anonAffinity ? anonAffinity.sessionId : conversation;
        // Tag every downstream log line of THIS request with the session id
        // ([sess=<id>] via AsyncLocalStorage — zero call-site changes across the
        // codebase): the web log view and plain grep can now pull process-level
        // context around a session instead of only the few call sites that
        // embed the id manually. One statement, runs in this request's own
        // async context, so concurrent requests never cross-contaminate.
        enterSessionContext(sessionId);
        if (artifactSeed) {
            const artifactKind = detectAcpArtifacts(bodyBuffer, parsed);
            if (artifactKind !== null && !hasProcessedState(sessionId, { protocol })) {
                log("warn", `[chain] inbound ${protocol} request carries ACP compression artifacts (${artifactKind}) but neither ${BILI_HOP_HEADER} nor local compression state for session ${sessionId}. Historical ACP content is advisory-only — continuing to processTurn so this session establishes ownership (#1357).`);
            } else if (artifactKind !== null) {
                log("debug", `[chain] ACP artifacts (${artifactKind}) belong to this instance's own session ${sessionId} — self-produced, processing normally (#1086)`);
            }
        }
        // Two separate uses of the conversation signal:
        //  - `affinity`: a client-supplied identity value forwarded upstream
        //    as x-session-id for sticky-routing / cache pools. Proxy-generated
        //    identities (content fingerprints, pfa-* prefix-affinity ids) stay
        //    internal: affinityToken() returns undefined for them, so a
        //    header-less client (pi) adds no upstream identity (#286).
        //  - `label`: human-readable display in the web UI / stats. We store
        //    ONLY the client's own value (opencode x-session-affinity, codex
        //    body.session_id), so a user can tell at a glance which client
        //    owns a session. Pi sends nothing: prefix-affinity-resolved
        //    sessions get the "prefix-affinity <tail8>" label — suffixed with
        //    the MINT request's tail fragment (#2879) so N parallel anonymous
        //    ledgers stop sharing one identical label, the shape #2847
        //    misread as twin files of a single session. First-write-wins keeps
        //    it stable for the session's life; pre-#2879 sessions keep the
        //    bare label (no migration). Others stay empty ("—" in the UI).
        const bodyIdentity = googleIdentity;
        const affinity = affinityToken(bodyIdentity);
        const clientLabel = bodyIdentity.clientProvided
            ? bodyIdentity.value
            : clientConversationHeader(req.headers);
        const session = await getSessionAsync(sessionId, { protocol, upstreamOrigin, label: clientLabel ?? (anonAffinity ? `prefix-affinity ${anonAffinity.tailHash.slice(0, 8)}` : undefined) });
        memProbe(opts.debug, log, sessionId, "inbound-parsed", bodyBuffer.length);
        if (reqModelId !== undefined && wsSourceForLog === "default" && nativeFromFallback
            && noteUnresolvedModelSession(reqModelId, session.id)) {
            log("warn", `[window] model=${reqModelId} still unresolved after ${UNRESOLVED_MODEL_SESSION_THRESHOLD}+ sessions (no table/registry/configured evidence; anonymous default ${reqConfig.modelContextLimit} in force) — declare providers.<upstream>.models.${reqModelId}.context (and .output) to stop sizing against the guess (#5490)`);
        }
        session.meta.activePack = reqSurfacePack;
        delete session.meta.summaryInstructions;
        // #1082: rebuild-cost signal for the session-file GC — token estimate
        // of the RAW wire payload (full history as received, pre-fold/injection).
        // Text + images: image bytes are skipped by estimateRawBodyTokens but
        // they DO ride every re-send, so an image-heavy idle session must not
        // look cheap to the sweep (review: 400K image + 50K text was recorded
        // as 50K). Latest wins: history grows monotonically within a session
        // and shrinks after native compaction boundaries, which is when the
        // re-send really gets cheaper.
        if (parsed !== null && typeof parsed === "object") {
            session.metadata.rawInputTokens = estimateRawBodyTokens(parsed) + imageTokensInParsedBody(protocol, parsed, imageBillingFor(opts, upstreamOrigin), imageTokenCapFor(opts, upstreamOrigin));
        }
        if (anonAffinity) {
            prefixAffinity.note(sessionId, anonAffinity.incomingDepth, anonAffinity.tailHash, anonAffinity.itemHashes, false, anonAffinity.sketches, anonAffinity.userFlags, undefined, anonAffinity.tailFragments);
            scheduleAffinityPersist();
            // The rest of this stamp is latest-wins; `producer` is NOT — the
            // mint request's fingerprint must survive every later turn (#2879).
            const existingProducer = (session.metadata.anonymousPrefixAffinity as { producer?: AnonymousProvenance } | undefined)?.producer;
            session.metadata.anonymousPrefixAffinity = {
                depth: anonAffinity.incomingDepth,
                tailHash: anonAffinity.tailHash,
                via: anonAffinity.via,
                ...(anonAffinity.lineage ? { lineage: anonAffinity.lineage } : {}),
                ...(existingProducer ? { producer: existingProducer } : anonProvenance ? { producer: anonProvenance } : {}),
            };
        } else if (clientProvided) {
            // #1486: track identified clients' chains too, so a resume that
            // forks a NEW client id (cc --resume) can be matched back to its
            // parent across requests and proxy restarts (the #499 snapshot
            // carries these entries verbatim). Append-only discipline (#1075):
            // side requests reuse the session id with FEWER messages — never
            // shrink the tracked chain; a longer-or-equal payload extends or
            // rewrites it (both are newer truth). A shrunken rewrite (native
            // /compact echo) intentionally does NOT update the chain: that
            // resume degrades to today's fresh-start behavior rather than
            // risking a side-request clobber.
            const fp = prefixAffinity.chainFingerprint(affinityMessageList());
            if (fp) {
                const tracked = prefixAffinity.peekChain(sessionId);
                // #2791: a pre-upgrade (raw-hash) entry is always
                //  re-anchored — its depth counts raw wire messages, not
                //  neutral turns, so the append-only comparison would
                //  misjudge a version migration as a shrink.
                if (!tracked || tracked.hv !== 2 || fp.depth >= tracked.depth) {
                    prefixAffinity.note(sessionId, fp.depth, fp.tailHash, fp.itemHashes, true, undefined, undefined, fp.normTailHash, fp.tailFrags);
                    scheduleAffinityPersist();
                }
            }
        }
        // Fork block-adoption (#629): a fresh anonymous session born from a
        // mid-history fork inherits the parent's fully-present compression
        // blocks (copy-on-fork) instead of restarting with zero state. Runs
        // BEFORE the prepare*/processTurn below so the seeded refs are there
        // for reconciliation; only on the session's first request so a replay
        // can never re-adopt. Always safe to call — it logs the adoptable
        // inventory even when adoption is disabled (the #629 measurement).
        if (anonAffinity?.via === "new" && anonAffinity.lineage?.reason === "forked" && session.stats.requests === 0) {
            try {
                await maybeAdoptForkBlocks({
                    session,
                    parentId: anonAffinity.lineage.parents[0]!,
                    protocol,
                    parsed,
                    upstreamOrigin,
                    enabled: opts.forkAdoption === true,
                    log,
                });
            } catch (err) {
                log("warn", `[fork-adoption] failed (${String(err)}); continuing with fresh state (#629)`);
            }
        }
        // Launcher-mode binding (#162): prefer identity — claude code sends
        // x-claude-code-session-id on every request, equal to the
        // CLAUDE_CODE_SESSION_ID the MCP shell registered, so binding is
        // race-free. Fall back to the headless pending queue (codex spawn)
        // for the first request that creates a new session.
        recordClientUa(req.headers);
        if (!session.metadata.clientHint) {
            const fam = clientFamilyOf(req.headers);
            if (fam === "antigravity") {
                session.metadata.clientHint = "antigravity";
            } else {
                const uaRaw = req.headers["user-agent"];
                const ua = typeof uaRaw === "string" ? uaRaw : Array.isArray(uaRaw) ? String(uaRaw[0] ?? "") : "";
                if (ua) session.metadata.clientHint = ua.slice(0, 120);
            }
        }
        if (session.metadata.engineLane === undefined) {
            session.metadata.engineLane = "server";
        }
        if (clientProvided && !anonAffinity && session.stats.requests === 0 && session.metadata.derivedFromSessionId === undefined && opts.resumeInheritance !== false) {
            const loadParent = (id: string): Session | undefined => peekSession(id) ?? getStore().loadSync(id, { protocol, upstreamOrigin }) ?? undefined;
            let resume: { sessionId: string; sharedDepth: number; via: string } | null = null;
            const derivedParent: string | undefined = undefined;
            if (!resume) {
                const affinityList = affinityMessageList();
                const matched = derivedParent !== undefined
                    ? prefixAffinity.findResumeParentWithin(derivedParent, affinityList, sessionId)
                    : prefixAffinity.findResumeParent(affinityList, sessionId);
                if (matched) {
                    resume = { sessionId: matched.sessionId, sharedDepth: matched.sharedDepth, via: `${matched.sharedDepth} msg(s) byte-exact prefix` };
                } else {
                    // #4264: a miss must not be silent — equal-depth replay,
                    // parent-chain absence and head break need completely
                    // different fixes, so name the closest near-miss.
                    // Diagnostics only: matching above is untouched.
                    const miss = derivedParent !== undefined
                        ? prefixAffinity.diagnoseResumeMiss(affinityList, sessionId, derivedParent)
                        : prefixAffinity.diagnoseResumeMiss(affinityList, sessionId);
                    log(miss.best !== undefined ? "info" : "debug", `[${sessionId}] [resume-inheritance] miss: ${describeResumeMiss(miss)} (#4264)`);
                    // #5608: a miss starts FRESH state, so the first replay renders
                    // tags with new ref numbers, minted "now" times (or no times),
                    // and RAW ranges where the old process sent FOLDED carriers —
                    // every tagged byte flips vs the provider-cached prefix and
                    // the whole history re-bills for one generation (the 1–12%
                    // hit events). Adopt from the CLOSEST tracked chain instead of
                    // starting bare: refs/blocks/latches/timestamps are all raw-id
                    // (content-hash) keyed, so every carried value denotes the
                    // exact bytes the model saw, and set-semantics adoption
                    // self-defends against the deep divergence that broke the
                    // byte-exact gate — a block whose sources were mutated is
                    // simply straddled and left out. Honest ceiling: the true
                    // common prefix; 100% needs a byte-faithful reload.
                    // #5608 v3: content similarity alone cannot PROVE same-conversation
                    // identity, so a miss must not adopt the closest chain unconditionally.
                    // The v2 unconditional adoption shipped and immediately misfired on
                    // three measured shapes (local CI reproduction, all cross-session
                    // false positives inside one proxy process):
                    //   equal-depth   two unrelated sessions resending the SAME
                    //                 conversation bytes under new ids (#3686: a pi
                    //                 subtest replayed the codex control's 15K-token
                    //                 fixture verbatim — the foreign lane's fold block
                    //                 landed on the declared-pi session)
                    //   truncated     one session resending a SHORTER subview of another
                    //                 session's live chain
                    //   head break    near-duplicate boilerplate conversations that
                    //                 already diverge at cell 0/8 of the window
                    // Adopting in those cases smuggles foreign blocks/latches across
                    // lanes: host-policy pins broke (#3686 "no fold may land"), fail-
                    // fast paths started seeing inherited token budgets (#3450/#3645),
                    // ref numbering shifted (fix-1001). Equal-depth replays were also
                    // ruled out by design since #1486 ("duplicate conversation or
                    // tail-branch replay… linking would adopt foreign blocks") — v2
                    // overrode that stance without proof; v3 restores it for the weak
                    // path. The legitimate production shape (#5608 telemetry, maintainer
                    // comments: dsh desktop restarts with a NEW id resending full
                    // history) is CONTINUATION-shaped: strictly deeper than the tracked
                    // chain, divergence only in the recent tail (observed LCP floor
                    // ≈ 632/760 = 0.83; other readings 827/955 ≈ 0.87, 1395/1523 ≈ 0.92).
                    const b = miss.best;
                    if (b && b.kind === "prefix-break") {
                        // Conservative verified common-prefix: per-item hashes cover the
                        // stored trailing window, so firstDivergence (absolute index of
                        // the first disagreeing cell) lower-bounds the true LCP, and a
                        // null means every VERIFIED cell of the parent agrees — treat
                        // that as the whole stored chain sharing.
                        const verifiedPrefix = b.firstDivergence === null ? b.chainDepth : b.firstDivergence;
                        const ratio = verifiedPrefix / Math.max(b.chainDepth, 1);
                        if (ratio < WEAK_ADOPT_MIN_PREFIX_RATIO) {
                                // #5608-B: no honest-NULL arm on this fallback (see the
                            // decision note at armHonestNull removal above) — strangers
                            // and boilerplate-only overlap start brand-new: their ids
                            // mint normally.
                            log("info", `[${sessionId}] [resume-inheritance] miss: starting fresh — closest chain ${b.sessionId} breaks at cell ${b.firstDivergence}/${b.chainDepth} (verified prefix ${(ratio * 100).toFixed(0)}% < ${(WEAK_ADOPT_MIN_PREFIX_RATIO * 100).toFixed(0)}%); not a verified continuation (#5608)`);
                        } else {
                            const best = b.sessionId;
                            try {
                                const bestParent = loadParent(best);
                                if (bestParent && bestParent !== session) {
                                    maybeAdoptResume({
                                        session,
                                        parent: bestParent,
                                        sharedDepth: 0,
                                        protocol,
                                        parsed,
                                        upstreamOrigin,
                                        blocksEnabled: true,
                                        via: "weakly resumed closest chain after byte-exact miss (#5608)",
                                        // #5608-B: the miss path is exactly the
                                        // re-rendered-drift shape — uncovered ids
                                        // may be OLD content, so the boundary
                                        // batch yields honest NULL.
                                        armBoundaryNull: true,
                                        log,
                                    });
                                } else {
                                    log("info", `[${sessionId}] [resume-inheritance] miss: closest chain ${best} is not loadable — starting fresh (#5608)`);
                                }
                            } catch (err) {
                                log("warn", `[${sessionId}] [resume-inheritance] miss: weak adoption from closest chain ${best} failed (${String(err)}); continuing fresh (#5608)`);
                            }
                        }
                    } else if (b) {
                        // truncated / equal-depth shapes: classification proves
                        // overlap, but again no honest-NULL arm here — see the
                        // decision note above (unproven identity = brand-new mint;
                        // lanes without a kernel pass can never clear the flag).
                        log("info", `[${sessionId}] [resume-inheritance] miss: starting fresh — closest chain ${b.sessionId} is a ${b.kind} shape (incoming ${b.incomingDepth} vs chain ${b.chainDepth}); only strictly-deeper verified continuations may be adopted weakly (#5608/#1486)`);
                    }
                }
            }
            if (resume) {
                const resumeParent = loadParent(resume.sessionId);
                if (resumeParent && resumeParent !== session) {
                    session.metadata.derivedFrom = resumeParent.id;
                    session.metadata.derivedFromSessionId = resumeParent.id;
                    markDirty(session);
                    persistLineageLinkNow(session);
                    log("info", `[${sessionId}] [resume-inheritance] ${resume.via} of ${resumeParent.id} — inheriting refs/blocks/lineage (#1486)`);
                    try {
                        maybeAdoptResume({
                            session,
                            parent: resumeParent,
                            sharedDepth: resume.sharedDepth,
                            protocol,
                            parsed,
                            upstreamOrigin,
                            blocksEnabled: true, // #1834: this branch is already gated on resumeInheritance — identified resume-forks adopt blocks by default; forkAdoption only gates anonymous forks (#629)
                            log,
                        });
                    } catch (err) {
                        log("warn", `[resume-inheritance] failed (${String(err)}); continuing with fresh state (#1486)`);
                    }
                } else {
                    log("info", `[${sessionId}] [resume-inheritance] matched tracked chain ${resume.sessionId} but the parent session is not loadable — starting fresh (#1486)`);
                }
            }
        } else if (clientProvided && session.stats.requests === 0) {
            // #4264: a SKIPPED gate must not be silent either — without this
            // line, zero [resume-inheritance] output stays ambiguous between
            // "gate skipped" and "pre-#4265 build / silent miss". First
            // request only: stats.requests increments later in the prepare
            // lanes, so this fires at most once per session. anonAffinity is
            // structurally null here (only the anonymous lane sets it),
            // leaving exactly three skip reasons.
            const skipReason = session.metadata.derivedFromSessionId !== undefined ? "derivedFromSessionId"
                : session.metadata.publicForkReceipt !== undefined ? "publicForkReceipt"
                : "resumeInheritance=false";
            log("debug", `[${sessionId}] [resume-inheritance] skipped: ${skipReason} (#4264)`);
        }
        // [#1333] explicitly derived conversations (pi RLM child, omp fork,
        // opencode subagent: the plugin reported its parent at register)
        // record the parent link once — normally on the child's first request,
        // but the register POST can land AFTER it (the extension flips
        // tools-ready before the register completes), so late requests of the
        // same session may record it (#1362). No state is copied — acp-kernel's
        // syncBlocks deactivates blocks whose source messages are absent from
        // the child's wire, so seeding blocks into an empty-history child never
        // sticks. Instead decompress/search_context fall back to the linked
        // parent chain at read time (src/decompress-shared.ts, depth cap 8).
        // Late binding is harmless (the link copies nothing at link time), so
        // the gate is idempotence, not first-request. Runs AFTER the #1486
        // resume match above: a replay-fork child that already inherited has
        // derivedFromSessionId set and skips this link.
        const pluginMode = false;
        storeEffectiveCcr(session, opts.compress.injectTool && resolvedCcrCfg?.enabled === true ? resolvedCcrCfg : undefined);
        const imageRescaleArmed = imageRescaleEnabled() && opts.compress.injectTool;
        storeEffectiveImageRescale(session, imageRescaleArmed || undefined);
        storeEffectiveSearchPlanAware(session, resolvedSearchPlanAware);
        const demotedSide = false;
        // #2500: Claude Code's WebSearch sub-request is a host-internal utility
        // call under the MAIN session id (single message, every tool a
        // server-executed web_search_/web_fetch_ version). It rides the #388
        // side passthrough below via isSideRequest, and must ALSO skip
        // restoreOutputBudget here — its max_tokens sizes the search response,
        // not a main turn, and seeding outputBudgetHighWater from it would
        // poison the first starved restore (same class as the #1897 skip).
        const serverToolUtility = isServerToolUtilityCall(parsed);
        // #5073: a toolless structured-output request (Hindsight fact extraction)
        // is the same category — a host-internal utility call under the main
        // session id. It rides the #388 side passthrough via isSideRequest, and
        // must ALSO skip restoreOutputBudget here: its max_tokens (64000) sizes
        // the extraction response, not a main turn, and seeding
        // outputBudgetHighWater from it would poison the first starved restore
        // (same class as the #1897/#2500 skip).
        const structuredOutputUtility = isStructuredOutputCall(parsed);
        // #6636: a tool-less audio-output request (TTS on the chat wire) is
        // the same category — a one-shot utility call under the main session
        // id. It rides the #388 side passthrough via isSideRequest, and must
        // ALSO skip restoreOutputBudget here: its max_tokens sizes the
        // spoken reply, not a main turn, and seeding
        // outputBudgetHighWater from it would poison the first starved
        // restore (same class as the #1897/#2500/#5073 skip).
        const audioOutputUtility = isAudioOutputCall(parsed);
        // #546: restore a client-shrunk output budget BEFORE the side gate so a
        // tool-carrying main request re-enters the pipeline at full budget (see
        // restoreOutputBudget for the starvation mechanism). #1665/#1840: the
        // best-known model output ceiling (runtime-info > launcher > declared >
        // registry — resolveKnownOutputCeiling) floors the restore target; a
        // warn fires when no source knows one at all.
        // #1897: demoted side requests are skipped entirely — their budget sizes a
        // utility call (omp titles at a fixed 1024), not a main turn, and seeding
        // outputBudgetHighWater from it would poison the first starved restore
        // (title requests arrive FIRST, at session start). Starved all-bili requests
        // never reach here demoted: stripLeakedBiliTools vetoes them per #546.
        if (!demotedSide && !serverToolUtility && !structuredOutputUtility && !audioOutputUtility) {
            restoreOutputBudget(parsed, session, log, resolveKnownOutputCeiling(req.headers, parsed as Record<string, unknown>, opts.routes, providerDestUrl, opts.sessionHeader, requestModel), false);
        }
        // #896: the per-scope output-headroom cap (compress.outputHeadroomMaxPct,
        // three-level merge; default 0.25, aligned with billion-context-pi).
        // Resolved once here so the side-request guard below AND the main-path
        // reservation measure against the SAME capped window.
        const resolvedHeadroomCompress = resolveCompress(opts.routes, providerDestUrl, (parsed as { model?: string }).model, opts.compress);
        const headroomCap = resolveOutputHeadroomCap(resolvedHeadroomCompress.outputHeadroomMaxPct);
        // #1729: dsh native compaction guard — a compaction summarize call
        // (replayed prefix + COMPACTION_INSTRUCTION as the final user message)
        // is refused BEFORE any pipeline work: not forwarded, kernel state
        // untouched. MARKER-DECISIVE since #2193: message count no longer gates
        // — rc.2 replays the full shadowed region (~1100+ msgs) and the old ≤4
        // bar made the guard silently pass through, letting a checkpoint land
        // and destroy the compression substrate. Protocol coverage (#2360):
        // openai + anthropic + responses lanes are all marker-decisive — the
        // pre-#2360 whitelist short-circuited responses (dsh desktop's actual
        // wire) before the marker was ever examined. Unconditional (#3651
        // removed the #2028 opt-out) — auto pressure, overflow recovery, and
        // manual /compact share one envelope, and a landed checkpoint durably
        // shadows the raw history (irreversible), while every cost of refusing
        // is dsh-side, caught, and recoverable. Runs before the #388
        // side-request lane: the compaction call is a full-budget request, so
        // only this guard can catch it.
        // #6880: declaration-first compaction recognition. The post-#6880 dsh
        // plugin stamps x-bili-plugin-purpose: compaction from the dispatch
        // options itself, so the guard no longer depends on the INSTRUCTION
        // text still matching the tracked template (the #2193 lesson — a
        // stale shape goes silent and permanently loses the substrate). The
        // marker-DECISIVE text check remains as the fallback for pre-#6880
        // installs; dsh-only, like the text path's trust domain.
        const sideIntent = isSideRequest(parsed, undefined, undefined);
        const sideLane = resolveSideLane({ countTokens, responsesCompact, protocol, stripApplied: false, sideIntent, requestAgent: undefined, sideLabel: serverToolUtility ? "server-tool utility call (#2500)" : structuredOutputUtility ? "structured-output utility call (#5073)" : audioOutputUtility ? "audio-output utility call (#6636)" : undefined });
        if (sideLane.lane === "side") {
            // #554: the passthrough below skips EVERY input-side guard by design
            // (#388) — a full-history side request over the window is a
            // guaranteed upstream 400 (and title-gen/probe clients re-issue it,
            // hammering the upstream). Gate on the raw body estimate and fail
            // fast locally instead of forwarding (#301 precedent).
            const reqModel = requestModel;
            // #1110: only a genuine overflow arm bounds the guard — never the
            // nudge baseline (lastInputTokens). A healthy compressed host turn
            // keeps that baseline low, which permanently 413'd an unrelated
            // in-process caller's fixed-size request even though it fit the
            // model's real window. overflowArmTokens is set ONLY by an upstream
            // context-overflow 400 and cleared by the next real usage report.
            const armedForGuard = typeof session.stats.overflowArmTokens === "number" && session.stats.overflowArmTokens > 0 ? session.stats.overflowArmTokens : 0;
            const guard = sideRequestGuard(parsed, protocol, reqConfig.modelContextLimit, imageBillingFor(opts, route?.rewrittenUrl ?? upstreamOrigin), imageTokenCapFor(opts, route?.rewrittenUrl ?? upstreamOrigin), headroomCap, armedForGuard, imageReserveFor(session, protocol, parsed, opts, route?.rewrittenUrl ?? upstreamOrigin), shouldReserveOutputHeadroom(protocol, normalizeUpstreamOrigin(route?.rewrittenUrl ?? upstreamOrigin), requestModel));
            if (guard.blocked) {
                log("warn", `[${session.id}] side request (~${guard.estimate} tokens) ≥ effective window ${guard.limit} (model=${reqModel ?? "?"}) — NOT forwarded: guaranteed upstream 400 (side requests bypass preflight by design, #388)`);
                if (!res.headersSent && !res.writableEnded && !res.destroyed) {
                    res.writeHead(413, { "content-type": "application/json" });
                    res.end(JSON.stringify({
                        error: {
                            type: "server_error",
                            code: "side_request_payload_too_large",
                            message: `side request payload ~${guard.estimate} tokens reaches the effective context window ${guard.limit} (model=${reqModel ?? "unknown"}); NOT forwarded — side requests bypass compression by design (#388). Shrink the conversation or raise the model's context window.`,
                            retryable: false,
                        },
                    }));
                }
                logRequestCost(log, session.id, inboundMsgs, inboundBytes, reqT0);
                return;
            }
            const sideReason = sideLane.reason;
            log("info", `[${session.id}] side request (${sideReason}) → passthrough + tag strip only, kernel state untouched`);
            let sideBody = scrubCompatDrop(bodyBuffer, compatDropPaths, log);
            sideBody = scrubMsgIdFields(sideBody, log);
            const sidePrepared: Prepared = {
                body: sideBody,
                session,
                processedMessages: [],
                originalMessages: [],
                protocol,
                model: throttleModel,
                stream: googlePathKind(urlPath) === "stream-generate",
                compressInjected: false,
                sidePassthrough: true,
            };
            logRequestCost(log, session.id, inboundMsgs, inboundBytes, reqT0, bodyBuffer);
            await forward(req, res, opts, sideBody, sidePrepared, core, reqConfig, log, route, instanceId, affinity);
            return;
        }
        // #2170 measure 4 (runtime canary): every legitimately side-shaped
        // LANE-ELIGIBLE request returned inside the lane above. count_tokens,
        // /responses/compact and session-less (protocol-less) requests are
        // deliberately NOT lane-eligible — they route to their own handling
        // below, so they are excluded here (ework review finding B). If a
        // lane-eligible side-intent or demoted request reaches the full
        // pipeline anyway, the lane contract is broken (the #2157/#2164
        // regression class: side traffic touching kernel state). Count it on
        // the session and say it loudly — with the pure resolveSideLane()
        // this is unreachable by construction; any future drift trips it.
        if (!countTokens && !responsesCompact && protocol !== null && (sideIntent || demotedSide)) {
            session.metadata.sideEffectLeaks = (typeof session.metadata.sideEffectLeaks === "number" ? session.metadata.sideEffectLeaks : 0) + 1;
            log("warn", `[${session.id}] SIDE-EFFECT LEAK (#2170 canary): ${sideLane.reason} request entered the full pipeline — expected the #388 side passthrough; kernel state pollution likely (cf. #2156/#2164)`);
        }
        // #987: the window is NEVER learned from traffic — no self-heal read
        // here. Only the one-shot emergency shrink (armed on the overflow
        // itself) reacts to a wrong declared window.
        // Reserve the model's OUTPUT budget for this turn from the window so the
        // kernel's nudge/truncate bands sit below (window - reserved) and a
        // context+output overflow can't happen on a small window (e.g. 100k with a
        // large max_tokens — the most common "context blew up" cause; none of the
        // three layers reserved room for the output before this). #4205: EVERY
        // wire reserves unless the route carries positive evidence of a separate
        // output budget (real-Claude routing — api.anthropic.com or a claude-*
        // model id; see shouldReserveOutputHeadroom / hasSeparateOutputBudgetEvidence).
        // The old blanket anthropic exemption is what let wrapper providers on
        // that wire (DeepSeek /anthropic bills completion against the same
        // window) 400 at the wall (#3900); proven-share learning (#3973) composes
        // here later. The request's own budget field is the exact
        // output budget requested for THIS turn, so it is precise and per-request;
        // when the harness omits every budget field (#924 fallback below) the
        // model's declared max output stands in for it.
        // #896: headroomCap (compress.outputHeadroomMaxPct, default 0.25, aligned
        // with billion-context-pi #207) caps the reservation at headroomCap × window
        // — reserved = min(maxOutput, headroomCap × window). Replies longer than the
        // reservation overflow once; the self-heal above recovers it next turn.
        // Only reserve when it leaves a usable window (maxOutput < window);
        // otherwise the request is degenerate (output >= whole window) and the
        // self-heal above handles the resulting overflow. Feeds reqConfig (→
        // processTurn `config`), so diagNudge shows the reserved window (no extra log).
        let nativeWindow = reqConfig.modelContextLimit;
        // C4 (PR #7684): window ratchet — a model with no declared window rides
        // the anonymous default until this session's own billing proves the
        // upstream window bigger: settleUsageReport raises
        // session.metadata.windowRatchet[model] to 2× the observation
        // (monotonic) when a turn BILLS beyond the window the request was
        // judged on. Re-resolve the request config with the raised number so
        // preflight/nudge judge against it (declared windows are never in the
        // ratchet map; an operator-tuned window outranks it by construction).
        if (ratchetableWindowModel !== undefined) {
            const ratchetedRaw = ((session.metadata.windowRatchet ?? {}) as Record<string, unknown>)[ratchetableWindowModel];
            if (typeof ratchetedRaw === "number" && Number.isFinite(ratchetedRaw) && ratchetedRaw > nativeWindow) {
                reqConfig = resolveRequestConfig(config, opts.routes, providerDestUrl, ratchetableWindowModel, ratchetedRaw, opts.compress, { ...opts.namedProviders ?? {} });
                nativeWindow = reqConfig.modelContextLimit;
                wsSourceForLog = "ratchet";
                // Session-scoped key: noteWindowSource's set is process-global, so
                // without the session id the "applied" line would fire once for
                // the first session and stay silent for every other session
                // with the same model@window pair.
                const ratchetLogKey = `${sessionId}@${ratchetableWindowModel}@${ratchetedRaw}`;
                if (noteWindowSource(ratchetLogKey)) {
                    log("info", `[window-ratchet-applied] model=${ratchetableWindowModel} session=${sessionId}: billing proved the anonymous default small — judging this request against the session-raised window ${nativeWindow} (source=ratchet; monotonic, session-local)`);
                }
            }
            // Record what window THIS request judged the model on: the billing
            // funnel compares the next successful report against this number.
            session.metadata.windowFallbackModels = { ...((session.metadata.windowFallbackModels ?? {}) as Record<string, number>), [ratchetableWindowModel]: nativeWindow };
        }
        const headroomOrigin = normalizeUpstreamOrigin(route?.rewrittenUrl ?? upstreamOrigin);
        // #3450 follow-up (#3973): a 400 that stated a completion share disproves
        // any separate-wall evidence for this origin+model — judging input against
        // the full window would re-earn the same 400 every turn (#3738: nudge and
        // preflight must judge on a number the upstream will accept). #4205 made
        // the reservation the default for every wire without separate-budget
        // evidence, so the proven share now forces the reservation where that
        // evidence exists and clamps the resulting window below (see provenWindow).
        const provenReserve = provenCompletionReserve(
            session.stats,
            headroomOrigin,
            requestModel ?? (parsed as { model?: string }).model,
        );
        // A codex live-table window already nets out codex's own output
        // headroom; reserving bili's default share on top double-counts it and
        // walls the session below codex's own auto-compact point. An explicit
        // operator outputHeadroomMaxPct and a proven completion share still apply.
        const operatorHeadroomCap = resolvedHeadroomCompress.outputHeadroomMaxPct !== undefined;
        const skipForCodexWindow = codexWindowNetsOutput && !operatorHeadroomCap;
        const reserveByProtocol = shouldReserveOutputHeadroom(protocol, headroomOrigin, requestModel) && !skipForCodexWindow;
        if (skipForCodexWindow && provenReserve === 0) {
            const skipModel = String(requestModel ?? "?");
            if (!headroomFallbackLogged.has(`${skipModel}|codex-netted`)) {
                headroomFallbackLogged.add(`${skipModel}|codex-netted`);
                log("info", `[headroom] model=${skipModel}: no output reservation — the codex-aligned window ${reqConfig.modelContextLimit} already nets out codex's own output headroom (effective_context_window_percent); set compress.outputHeadroomMaxPct to reserve anyway`);
            }
        }
        if (reserveByProtocol || provenReserve > 0) {
            const p = parsed as Record<string, unknown>;
            const rawMax = p.max_tokens ?? p.max_completion_tokens ?? p.max_output_tokens;
            let maxOutput = typeof rawMax === "number" ? rawMax : 0;
            // #924: harnesses that omit every output-budget field (Codex native
            // Responses sends no max_output_tokens — openai/codex#36180) still get
            // the upstream's own default output cap applied, so reserving nothing
            // leaves the nudge/truncate bands able to overflow with one long
            // reply. Fall back to the model's declared max output — per-route
            // config first (operator-declared, outranks auto-fetched data, same
            // order as the window resolution #344), then the models.dev registry
            // ceiling (cache-only + bundled-snapshot floor, never fetches — the
            // source preflight's summary cap uses, #853) — through the SAME capped
            // reservation below. Unknown model → 0 → today's behavior.
            // Output headroom fallback: launcher > configured > registry
            if (!(maxOutput > 0)) {
                // Launcher env channel (#971): the client's OWN config declares
                // this model's output ceiling (codex model_max_output_tokens,
                // pi/omp maxTokens, opencode limit.output, codebuddy
                // maxOutputTokens) — handed over at launch time. Below
                // runtime-info (per-request plugin truth) but above the
                // generic configured/registry sources, same rank order as the
                // window chain's launcher tier (1b).
                const fbLauncher = (parsed as { model?: string }).model;
                const launcherMax = fbLauncher !== undefined ? launcherMaxOutput(fbLauncher) : undefined;
                if (typeof launcherMax === "number" && launcherMax > 0) {
                    maxOutput = launcherMax;
                    if (!headroomFallbackLogged.has(`${fbLauncher}|launcher`)) {
                        headroomFallbackLogged.add(`${fbLauncher}|launcher`);
                        log("info", `[headroom] model=${fbLauncher}: request carries no output budget; reserving against launcher max output ${launcherMax} (#971)`);
                    }
                }
            }
            if (!(maxOutput > 0)) {
                const fbModel = (parsed as { model?: string }).model;
                if (fbModel) {
                    let host: string | undefined;
                    try { host = providerDestUrl ? new URL(providerDestUrl).host : undefined; } catch { host = undefined; }
                    const cfgOut = resolveConfiguredOutputLimit(opts.routes, providerDestUrl, fbModel);
                    const regOut = peekRegistryOutputLimit(fbModel, host);
                    const budget = cfgOut !== undefined ? cfgOut : regOut;
                    if (typeof budget === "number" && budget > 0) {
                        maxOutput = budget;
                        const source = cfgOut !== undefined ? "configured" : "registry";
                        if (!headroomFallbackLogged.has(`${fbModel}|${source}`)) {
                            headroomFallbackLogged.add(`${fbModel}|${source}`);
                            log("info", `[headroom] model=${fbModel}: request carries no output budget; reserving against ${source} max output ${budget} (#924)`);
                        }
                    }
                }
            }
            if (provenReserve > 0 && !reserveByProtocol) {
                // Proven share outranks the client-side fallbacks: it is what
                // the upstream already counted into a rejection on this exact
                // origin+model, so window − proven share is the input it accepts.
                if (provenReserve > maxOutput) maxOutput = provenReserve;
                const proofModel = requestModel ?? (parsed as { model?: string }).model ?? "?";
                if (!headroomFallbackLogged.has(`${proofModel}|proven-completion`)) {
                    headroomFallbackLogged.add(`${proofModel}|proven-completion`);
                    log("info", `[headroom] model=${proofModel}: reserving the PROVEN completion share ${provenReserve} although ${skipForCodexWindow ? "the codex-aligned window already nets out codex's own output headroom" : `protocol ${protocol ?? "unknown"} is exempt`} (#3450) — this origin+model billed completion inside the wall in an earlier rejection; judging input against ${nativeWindow} - ${provenReserve}`);
                }
            }
            // #2283 sub-defect 1: emit [window-change] when the per-session resolution
            // triple (model/source/base) moves mid-session. Placed pre output-headroom so
            // #2096's per-request max_tokens reservation can't read as a base change.
            {
                const curRes = { m: reqModelId ?? "?", s: wsSourceForLog ?? "?", b: reqConfig.modelContextLimit };
                const prevRes = session.metadata?.lastWindowResolution as { m: string; s: string; b: number } | undefined;
                if (prevRes !== undefined && (prevRes.m !== curRes.m || prevRes.s !== curRes.s || prevRes.b !== curRes.b)) {
                    // #5490: landing mid-session on the ANONYMOUS DEFAULT (the new
                    // model resolved to nothing) is the dangerous shape — a long
                    // conversation suddenly judged against a guessed base, which
                    // is how a 1M-resident session reads 1567% and EMERGENCY-folds
                    // on one picker click. Operator-tuned "default" keeps info:
                    // that value is owned by the operator, not a guess.
                    const landsOnAnonymousDefault = curRes.s === "default" && nativeFromFallback;
                    log(landsOnAnonymousDefault ? "warn" : "info", `[${session.id}] [window-change] ${prevRes.m}/${prevRes.s}/${prevRes.b} -> ${curRes.m}/${curRes.s}/${curRes.b} (mid-session window resolution changed; nudge/preflight now judge against base ${curRes.b} pre-output-headroom, source=${curRes.s})${landsOnAnonymousDefault ? ` LANDING ON THE ANONYMOUS DEFAULT: model=${curRes.m} has no window evidence — the session now judges against the guessed base until it is declared (providers.<upstream>.models.${curRes.m}.context) (#5490)` : ""} (#2283)`);
                }
                if (session.metadata) session.metadata.lastWindowResolution = curRes;
            }
            let reserved = reserveOutputHeadroom(reqConfig.modelContextLimit, maxOutput, headroomCap);
            // Fallback-derived windows are optimistic guesses: never let the
            // output-headroom reservation push the effective window below the
            // floor (issue #282: 128k table − 64k max_tokens → 64k effective
            // for a 1M-window model). If the real window is smaller, the first
            // upstream overflow self-heals it.
            if (nativeFromFallback && reserved < FALLBACK_EFFECTIVE_WINDOW_FLOOR) {
                log("info", `[${session.id}] fallback context window floored: ${reserved} → ${FALLBACK_EFFECTIVE_WINDOW_FLOOR} (model=${String(requestModel ?? "?")} not authoritatively identified; self-heal corrects it if the real window is smaller)`);
                reserved = FALLBACK_EFFECTIVE_WINDOW_FLOOR;
            }
            // The #896 cap bounds GUESSED budgets; a proven share is measured —
            // the upstream already counted it in a rejection on this origin+model —
            // so the window may never stay above (declared window − proven share).
            if (provenReserve > 0 && nativeWindow > provenReserve) {
                const provenWindow = nativeWindow - provenReserve;
                if (provenWindow < reserved) reserved = provenWindow;
            }
            if (reserved !== reqConfig.modelContextLimit) {
                reqConfig = { ...reqConfig, modelContextLimit: reserved };
                // #2096: the [window] line above already went out with the
                // pre-reservation base — surface the value nudge/preflight
                // actually judge against, once per model|value. The clamp's
                // native-window guarantee is stated here so the two windows
                // can't be read as one in an incident log.
                const headroomModel = String(requestModel ?? "?");
                if (!headroomEffectiveLogged.has(`${headroomModel}|${reserved}`)) {
                    headroomEffectiveLogged.add(`${headroomModel}|${reserved}`);
                    log("info", `[headroom] model=${headroomModel}: effective window ${nativeWindow} -> ${reserved} (reserved ${nativeWindow - reserved} for max output ${maxOutput}, cap ${headroomCap} via compress.outputHeadroomMaxPct) — nudge/preflight judge input against ${reserved}; the outgoing max_tokens clamp still guards the full ${nativeWindow}; a session overflow arm can judge even lower ([arm-judge]) (#2096, #3837, #5191)`);
                }
            }
        }
        // #4205 caliber: status surfaces record the UNRESERVED window (post
        // self-heal, pre output-headroom) — the wall the client/upstream
        // declares, stable across turns regardless of per-request max_tokens.
        // The reserved judging window (what nudge/truncate/preflight actually
        // judge against) rides reqConfig into the kernel AND the per-request
        // twin below: request-scoped consumers read the twin instead (#3738's
        // arm clamp must clamp to the limit the kernel judges, not display N).
        // #393: both were previously one value set post-self-heal only for
        // plugin sessions, so wire-mode panels fell back to a hardcoded 200K.
        session.metadata.effectiveContextLimit = nativeWindow;
        session.metadata.reservedContextLimit = reqConfig.modelContextLimit;
        // #955 runtime-info: record the model id + window source for this
        // session so /__bili/plugin/status can show them pre-first-request and
        // post-hoc forensics can tell which source sized the window.
        if (reqModelId !== undefined) session.metadata.lastModel = reqModelId;
        session.metadata.lastWindowSource = wsSourceForLog ?? null;
        // #833: remember the FINAL resolved Config (post self-heal + headroom,
        // same instant as effectiveContextLimit above) so request-context-free
        // display paths (/__bili/plugin/status Nudge line, plugin tool API)
        // render from the values the kernel actually used this turn.
        // #2446/#2419/#2447/#2481: per-lane durable-state carriers, projected
        // to `durable/<name>` virtual tool paths (KDD#9 evidence-permitlist).
        // Stamp the CLONE-SAFE config first — a function inside
        // session.metadata.effectiveConfig would break fork-adoption structuredClone
        // and disk persistence — then attach the classifier+default policy to this
        // turn's reqConfig so processTurn protects the carriers now.
        // effectiveConfig() re-resolves both from the lane id at read time, so
        // /__bili/plugin/tool sees them too.
        storeEffectiveConfig(session, reqConfig);
        // acquireInFlight must precede the lock so evictOldest() cannot flush
        // this session between getSession and lock acquisition (inFlight===0
        // window). Released in the outer finally after forward completes.
        acquireInFlight(session);
        try {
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
            // #2155: self-heal evaluates once per HTTP request — the refold
            // re-runs prepare below but must not double-count a round.
            let selfHealRoundDone = false;
            // #5683: this round's merged three-level compress settings, captured
            // so the post-prepare gate stamp below can read the policy knobs.
            let preparedCs: CompressSettings | undefined;
            // #4753: `let` + `| undefined` so releaseRequestInput below can drop
            // the closure (and with it its captured input-only state) once the
            // upstream response boundary is reached.
            let runPreparedPipeline: ((
                respondFailFast: boolean,
                overflowWindow?: number,
            ) => Promise<{ body: string | Buffer; prepared: Prepared | null } | null>) | undefined = async (respondFailFast, overflowWindow) => {
                // #6963: a v1internal continuation leg (continuationToken present)
                // must reach upstream BYTE-IDENTICAL to the input the token was
                // minted for — bili's own leg-1 egress. Re-running the stateful
                // pipeline (nudge / status line / ACP tag re-render / output
                // clamp) mutates the body and upstream 400s the leg ("does not
                // match the continuation token"). Replay the cached egress inner,
                // splicing back only the client's fresh maxOutputTokens and the
                // token itself. Cache miss (restart / first leg) falls through to
                // the full pipeline — pre-fix behavior.
                const v1ParsedInner = (typeof parsed === "object" && parsed !== null ? parsed : null) as Record<string, unknown> | null;
                const v1Cont = v1Meta !== undefined && protocol === "google" && !countTokens && v1ParsedInner !== null
                    ? findV1Continuation(v1Meta, v1ParsedInner)
                    : undefined;
                if (v1Cont !== undefined) {
                    const v1Replay = session.transient?.v1ContinuationReplay;
                    let replayInner: Record<string, unknown> | undefined;
                    if (v1Replay !== undefined && v1ParsedInner !== null) {
                        try {
                            replayInner = spliceV1ContinuationInner(JSON.parse(v1Replay.body) as Record<string, unknown>, v1ParsedInner, v1Cont);
                        } catch {
                            log("warn", `[${session.id}] v1internal continuation replay: cached egress inner is not valid JSON — running full pipeline`);
                        }
                    }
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
                            model: v1Model ?? googleModel,
                            ...(v1Replay.google ? { google: v1Replay.google } : {}),
                            ...(v1Replay.prompts !== undefined ? { prompts: v1Replay.prompts as Prepared["prompts"] } : {}),
                            ...(v1Replay.surface !== undefined ? { surface: v1Replay.surface as Prepared["surface"] } : {}),
                            ...(v1Replay.mcpDialectNote !== undefined ? { mcpDialectNote: v1Replay.mcpDialectNote } : {}),
                            ...(v1Replay.renderTags !== undefined ? { renderTags: v1Replay.renderTags } : {}),
                            ...(v1Replay.systemNotes ? { systemNotes: v1Replay.systemNotes } : {}),
                            ...(v1Replay.dropReasoning ? { dropReasoning: v1Replay.dropReasoning } : {}),
                            ...(v1Replay.attachedTailMessages ? { attachedTailMessages: v1Replay.attachedTailMessages as Prepared["attachedTailMessages"] } : {}),
                            ...(v1Replay.sanctionedLatchedTexts && v1Replay.sanctionedLatchedTexts.length > 0 ? { sanctionedLatchedTexts: v1Replay.sanctionedLatchedTexts } : {}),
                            ...(v1Replay.pendingNudgeLatch ? { pendingNudgeLatch: v1Replay.pendingNudgeLatch } : {}),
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
                    // #2228: model-decided nudge timing — resolved through the standard
                    // three-level compress cascade; presence of the object enables the
                    // side-call decision path at tier-1 arms (off unless explicitly set).
                    const decide = cs.nudgeModelDecided === true
                        ? { maxTokens: typeof cs.nudgeDecisionMaxTokens === "number" && cs.nudgeDecisionMaxTokens > 0 ? Math.floor(cs.nudgeDecisionMaxTokens) : DEFAULT_DECIDE_MAX_TOKENS }
                        : undefined;
                    // #1279: stamp this request's effective cache-economics price
                    // profile on the session so request-context-free report faces
                    // (acp_cache / /acp-cache / __bili/cache-report) price folds
                    // with the profile that governed this turn; unset clears it
                    // (latest-wins, like activePack). User config at any level wins
                    // wholesale; when no level configures one, fall back to the
                    // model's models.dev price (absolute $/Mtok) so out-of-box
                    // reports read in real money instead of Anthropic-ratio
                    // guesses. Report-only — no trigger impact.
                    // #4899 follow-up: the two sources carry DIFFERENT UNIT
                    // SYSTEMS in one field — user-configured values are
                    // dimensionless RATIOS (input ≡ 1), registry fallbacks are
                    // absolute $/Mtok. The companion flag records which, so the
                    // panel's dollar views can anchor ratios against the
                    // session's stamped billing price (or stay tokens-only)
                    // while every existing consumer keeps reading the profile
                    // verbatim. The flag clears with the profile.
                    const priceHost = (() => { try { return new URL(route?.rewrittenUrl ?? upstreamOrigin).host; } catch { return undefined; } })();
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
                    // #4899: stamp the billing price for this request's model
                    // (config `billing.prices` > models.dev) so the usage-report
                    // settle path bills USD without re-resolving. Model-less
                    // requests keep the previous stamp; a model with NO resolvable
                    // price clears it (tokens-only display, never fake dollars).
                    stampBillingPrice(session, requestModel, priceHost);
                    const visibilityMarkers = cs.visibilityMarkers ?? true;
                    const reasoningCfg = cs.reasoning;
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
                        session.incomingImageIndex = bodyMayCarryImages
                            ? buildIncomingImageIndex(parsed, protocol, session.state, session.id)
                            : new Map<string, IndexedImage[]>();
                        if (session.lastImgPrune === undefined || Date.now() - session.lastImgPrune > 60_000) {
                            session.lastImgPrune = Date.now();
                            pruneRetrieveImgExports(session.id);
                        }
                    } else if (session.incomingImageIndex) {
                        session.incomingImageIndex = undefined;
                    }
                    const work = parsed;
                    // #3211: pair this request's per-route k̂ calibration policy
                    // (providers[<key>].calibration) onto the session so the NEXT
                    // usage settle applies it at k̂ publication time — same
                    // latest-wins, origin-gated pairing discipline as
                    // lastLocalTextEstimate(+Origin). Resolved by the FULL
                    // destination URL (mitm:// keys included, like every other
                    // provider field); an absent policy stores undefined and
                    // clears any stale slot from a previous route.
                    {
                        const destUrl = providerDestUrl;
                        const calibPolicy = findRoute(opts.routes, destUrl)?.calibration;
                        session.stats.lastCalibrationPolicy = calibPolicy;
                        session.stats.lastCalibrationPolicyOrigin = calibPolicy ? destUrl : undefined;
                    }
                    if (countTokens) {
                        return prepareGoogleCountTokens(work as GoogleRequestBody, core, reqConfig, log, session, googleModel ?? v1Model);
                    }
                    const preparedOut = await prepareGoogle(work as GoogleRequestBody, opts, core, reqConfig, reqPrompts, reqSurface, log, session, pluginMode, nativeWindow, googleModel ?? v1Model, googlePathKind(urlPath) === "stream-generate", visibilityMarkers, upstreamOrigin, req, decide, internalRebuild);
                    preparedOut.model = requestModel;
                    return preparedOut;
                };
                const runPrepare = async (internalRebuild?: boolean): Promise<Prepared> => {
                    const p = await runPrepareInner(internalRebuild);
                    noteSessionLaneSwitch(session, p.protocol, p.originalMessages ?? p.processedMessages, log);
                    return p;
                };
                // #3450: ONE wall per request — on the refold path the
                // prepare/nudge stage must judge against the same window the
                // preflight stage folds on. min(declared, stated): the
                // operator/host declaration and the upstream's own proof bound
                // each other; neither may outrank the other within one
                // request (the two-walls split let "usage=105%" and
                // "target 1048576" coexist in the same second). Downward only
                // — a stated ceiling above the declaration never loosens it.
                if (overflowWindow !== undefined && typeof reqConfig.modelContextLimit === "number" && reqConfig.modelContextLimit > 0 && overflowWindow < reqConfig.modelContextLimit) {
                    reqConfig = { ...reqConfig, modelContextLimit: overflowWindow };
                }
                const initialAttempt = respondFailFast;
                prepared = await runPrepare(!initialAttempt);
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
                    session.incomingImageIndex = refreshIncomingImageIndex(parsed, protocol, session.state, session.id, session.incomingImageIndex);
                }
                // #2155 self-heal round: one evaluation per request, on the
                // nudge-carrying prepared result (bypass lanes have nudge
                // undefined and the hook no-ops inside). Side requests
                // (title-gen etc.) never carry a nudge, so they cannot burn
                // zombie credit either. #3004: nudgeActive is the POST-GATE
                // delivery fact (prepared.nudgeOutcome === "injected") — the
                // pre-gate expression credited rounds whose nudge the decide
                // gate later vetoed, arming suppress-nudge on a channel the
                // model never received. Actual injection subsumes every factor
                // the old expression listed: gated-off rounds (suppression /
                // breaker / gate off / no arm) leave it undefined or yield
                // "vetoed"/"skipped" — never "injected". #3461: "gated" joins
                // "injected" as active — a pressure round held only by the
                // emergency backoff still counts, otherwise the rate limit
                // starves the streaks (#2155 zombie degrade, D1 suppression)
                // that exist precisely for sessions pinned under continuous
                // pressure.
                if (!selfHealRoundDone && prepared.nudge !== undefined) {
                    selfHealRoundDone = true;
                    evaluateSelfHealRound(session, {
                        pluginHeaderPresent: false,
                        biliToolsDeclared: biliToolsDeclaredOnWire(parsed, protocol),
                        nudgeActive: prepared.nudgeOutcome === "injected" || prepared.nudgeOutcome === "gated",
                        biliToolUses: countBiliToolUses(prepared.processedMessages),
                        degradeAvailable: opts.compress.injectTool && !knobNoInjectTool(),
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
                if (!countTokens && !responsesCompact) {
                    const outcome = await preflightCompressIfNeeded(
                        prepared,
                        runPrepare,
                        req,
                        bodyBuffer,
                        res,
                        opts,
                        core,
                        // #3450: no per-stage override anymore — the wall was
                        // unified above (min of declared and upstream-stated),
                        // so prepare/nudge and preflight judge on one number.
                        reqConfig,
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
                    );
                    if (isPreflightFailFast(outcome)) {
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
                                if (prepared!.stream) {
                                    emitPreflightError(res, prepared!.protocol, { message: outcome.message, retryable: outcome.retryable }, (m) => log("warn", m));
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
                        logRequestCost(log, session.id, inboundMsgs, inboundBytes, reqT0);
                        return null;
                    }
                    prepared = outcome;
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
                if (bodyDumpEnabled() && parsed && typeof parsed === "object") {
                    try {
                        const rawDir = knobRawDumpDir();
                        try { fs.mkdirSync(rawDir, { recursive: true }); } catch { /* best-effort */ }
                        const hdrs = maskHeadersForLog(
                            Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(",") : String(v)])),
                        );
                        const hdrText = Object.entries(hdrs).map(([k, v]) => `${k}: ${v}`).join("\n");
                        fs.writeFileSync(path.join(rawDir, `${Date.now()}-${safeSessionId(session.id)}-INCOMING.txt`), `${DUMP_PLAINTEXT_BANNER}\n${req.method} ${maskUrlsInText(req.url ?? "")}\n${hdrText}\n\n${bodyBuffer.toString("utf8")}`);
                        gcDumpDirIfConfigured(rawDir);
                    } catch (err) { logDumpFailure("INCOMING dump", err); }
                }
                // #4528: last local-processing yield before the upstream
                // forward — anything that queued during the turn is served
                // here rather than behind the response stream setup.
                await yieldToEventLoop();
                return { body: prepared!.body, prepared: prepared! };
            };
            // #1884/#2090 (un-armed signed traffic): a request that already
            // carries a body-covering signature (SDK-HMAC-SHA256 family —
            // CodeArts APIG, or any gateway-invented scheme the shape-based
            // detector catches, e.g. x-ofm-signature) and arrives WITHOUT a
            // working re-sign arm cannot survive any body rewrite: prepare*
            // injects the compress tool + system notes, and the compress loop
            // re-sends rebuilt rounds, so the upstream rejects every mutated
            // request with 401 (APIG.0301 body-hash mismatch /
            // SignatureDoesNotMatch). Without a working re-sign arm the
            // request is REFUSED locally for EVERY scheme (403, actionable
            // message naming the exact opt-in) — #2090 owner ruling: bili's
            // contract is "installed = compressed, or the user explicitly
            // knows a link runs uncompressed"; the explicit passthrough
            // opt-in IS that acknowledgment (byte-untouched, no compression).
            // Refusals are remembered (recordSignedRefusal) so bili startups
            // keep listing unresolved schemes until configured away.
            // BILI_RESIGN=0 / resign["<scheme>"].enabled=false un-deploy the
            // guard (pre-#1884 handling: the request rides the normal
            // rewrite path — and clears the scheme's refusal memory).
            const pendingForward = await withSessionLock(session, () => runPreparedPipeline!(true));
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
                    ? async (realWindow: number | undefined): Promise<{ body: string | Buffer; prepared: Prepared | null } | null> => {
                          const next = await withSessionLock(session, () => runPreparedPipeline!(false, realWindow));
                          if (!next || String(next.body) === String(pendingForward.body)) return null;
                          pendingForward.body = next.body;
                          pendingForward.prepared = next.prepared;
                          return next;
                      }
                    : undefined;
                const releaseRequestInput = () => {
                    // #4753: refolding is finished before streaming starts. Drop
                    // the input-only bindings even if forward's wrapper retains
                    // the callback; accepted outbound bodies still support
                    // retries.
                    bodyBuffer = Buffer.alloc(0);
                    parsed = null;
                    affinityMessagesCache = null;
                    runPreparedPipeline = undefined;
                };
                try {
                    await forward(req, res, opts, pendingForward.body, pendingForward.prepared, core, reqConfig, log, route, instanceId, affinity, overflowRefold, v1Meta, throttleModel, (outbound) => {
                        logRequestCost(log, session.id, inboundMsgs, inboundBytes, reqT0, outbound);
                    }, releaseRequestInput);
                } finally {
                    releaseRequestInput();
                }
            }
        } finally {
            releaseInFlight(session);
            // #4788 D2: request-end boundary — nothing in this process holds
            // session state anymore, so run the durable-revision-gated idle
            // spill here (it self-verifies every invariant and skips silently
            // when unsafe). Fire-and-forget on purpose: idle upkeep must never
            // delay or perturb the response path.
            void getStore().spillBetweenTurns(session).catch(() => { /* idle upkeep */ });
        }
    }
    if (!prepared && !forwarded) {
        if (protocol === null && !opts.passthrough && !routePassthrough && !isModelDiscoveryPath(urlPath) && !isV1InternalControlPlanePath(urlPath)) {
            // A declared model endpoint (src/model-endpoints.ts) is by definition
            // a recognized URL — GET/HEAD probes or empty-body POSTs against it
            // are health checks, not misrouted model traffic; "unrecognized
            // path" warnings here would be pure noise (#1295 review F6). This
            // mirrors buildForwardTarget's URL derivation exactly.
            const rawUrl = req.url ?? "";
            const probeTarget = (route ? route.rewrittenUrl : /^https?:\/\//i.test(rawUrl) ? rawUrl : `${opts.upstream}${urlPath}`)
                .replace(/^mitm:\/\//, "https://");
            if (!matchModelEndpoint(opts.modelEndpoints, probeTarget)) {
                logUnrecognizedPath(log, req.url ?? "");
            }
        }
        await forward(req, res, opts, scrubMsgIdFields(scrubCompatDrop(bodyBuffer, compatDropPaths, log), log), null, core, reqConfig, log, route, instanceId, undefined, undefined, undefined, throttleModel);
    }
}
