// Inbound request parsing, tunnel/body admission, bypass, and v1internal background handling (split from src/server/handle.ts).

import http from "node:http";
import { performance } from "node:perf_hooks";
import type { CompressionCore, Config } from "acp-kernel";
import type { GoogleContent } from "acp-kernel/wire";
import { redactGoogleContents } from "./google-ingress.js";
import { resolveCompress, resolveContextLimitValue, type ResolvedKernelConfig } from "../compress-settings.js";
import { resolveContextLimit, resolveDeclaredProtocol, type ProxyOptions } from "../config.js";
import { resolveProxyDecision } from "../upstream-proxy.js";
import { peekRegistryContext } from "../registry.js";
import { DecodedRequestAdmission, DecodedRequestBusyError } from "../request-body-budget.js";
import { maskUrlForLog, maskUrlsInText } from "../log-mask.js";
import { bodyMightCarryImages } from "../image-restore.js";
import { recordV1CheckpointWitness } from "../session.js";
import { estimateRawBodyTokens } from "../preflight.js";
import { countImagesInRawBody } from "../image-tokens.js";
import { BILI_PASSTHROUGH_HEADER, BILI_PLUGIN_BYPASS_HEADER, isLoopbackAddress, type WireProtocol } from "../util.js";
import { checkTunnelDestination, tunnelAllowlistFromEnv } from "../tunnel-guard.js";
import { DecompressedTooLargeError, decodeRequestBody, IngestBodyTooLargeError } from "../content-encoding.js";
import { limitsDecodedBytes as knobLimitsDecodedBytes, limitsIngestBytes as knobLimitsIngestBytes, pluginBypassOverride } from "../knobs.js";
import { extractConversationId, extractV1CheckpointConvId, isV1BackgroundSideRequest, isV1InternalRequest, truncateV1ContentsForBudget, unwrapV1Internal, wrapV1Internal } from "../v1internal.js";
import { recordSafetyMonitorCall, recordSafetyMonitorStatus } from "../safety-monitor.js";
import { BILI_HOP_HEADER, capRegistryWindowByStandard, expandedContextSuffixWindow } from "./context-window.js";
import { sideRequestGuard } from "./side-request.js";
import type { handleAdminRoute } from "./admin.js";
import { forward } from "./relay.js";
import { BodyTooLargeError, headerValue, readBody } from "./request-io.js";
import { googleModelFromPath, googlePathKind, isCountTokensRequest, resolveUpstream } from "./routing.js";
import { imageBillingFor, imageTokenCapFor } from "./image-budget.js";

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

// #6220: BILI_PLUGIN_BYPASS forces the bypass decision for EVERY request, and
// both forced states carry an approved risk that must not be silent (decision
// thread #6220): force-on with the in-process compressor absent sends all
// traffic out uncompressed; force-off sends legacy in-process sessions through
// the full bili pipeline, and their acp-store history degrades to a read-only
// archive. Warn once per process per state — a line per request would be noise
// on a stream that re-sends the same posture every turn.
let bypassOverrideOnWarned = false;
let bypassOverrideOffWarned = false;

export interface RequestEnv {
    opts: ProxyOptions;
    core: CompressionCore;
    config: Config;
    log: (level: string, msg: string) => void;
    instanceId: string;
    adminCtx: Parameters<typeof handleAdminRoute>[2];
}

// #3386: staged heap probes over the local processing window. One oversized
// request can abort the whole process mid-turn (#3386: 25 MiB / 1372 msgs →
// 4 GB heap), and attributing WHICH stage materialized it (raw buffer vs
// toString+JSON.parse graph vs kernel/processTurn rebuild) needs a heap
// sample at each boundary. Gated on the existing --debug flag: zero new
// config surface, zero behavior change when off.
export function memProbe(debug: boolean, log: (level: string, msg: string) => void, sessionId: string, stage: string, payloadBytes?: number): void {
    if (!debug) return;
    const mu = process.memoryUsage();
    const mi = (n: number): string => `${Math.round(n / 1048576)}MiB`;
    log("debug", `[${sessionId}] mem-probe ${stage}: heap=${mi(mu.heapUsed)} external=${mi(mu.external)} rss=${mi(mu.rss)}${payloadBytes !== undefined ? ` payload=${payloadBytes}B` : ""}`);
}

export interface InboundRequest {
    bodyBuffer: Buffer;
    parsed: unknown;
    urlPath: string;
    responsesCompact: boolean;
    route: ReturnType<typeof resolveUpstream>;
    upstreamOrigin: string;
    providerDestUrl: string;
    protocol: WireProtocol | null;
    googleModel: string | undefined;
    vertexModel: string | undefined;
    reqT0: number;
    bodyDoneT0: number | undefined;
    tunnelDnsMs: number;
    inboundBytes: number;
    hopMarker: string | undefined;
    countTokens: boolean;
    v1Meta: Record<string, unknown> | undefined;
    v1Model: string | undefined;
    v1ConvId: string | undefined;
    bodyMayCarryImages: boolean;
    inboundMsgs: number | null;
    requestModel: string | undefined;
    throttleModel: string | undefined;
}

export async function parseAndAdmitInbound(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    env: RequestEnv,
    admission: DecodedRequestAdmission,
    decodingSignal: AbortSignal,
): Promise<InboundRequest | null> {
    const { opts, core, config, log, instanceId } = env;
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
    let bodyDoneT0: number | undefined;
    let tunnelDnsMs = 0;
    let inboundBytes = 0;
    // #1117: read before the body decode below — a passthrough-marked request
    // must relay its ORIGINAL bytes (content-encoding included) untouched.
    const passthroughMark = headerValue(req, BILI_PASSTHROUGH_HEADER) === "1";
    try {
        bodyBuffer = await readBody(req);
        bodyDoneT0 = performance.now();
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
            const tunnelT0 = performance.now();
            const verdict = await checkTunnelDestination(route.upstream, {
                selfPort: req.socket.localPort ?? undefined,
                clientLoopback: isLoopbackAddress(req.socket.remoteAddress),
                allowlist: tunnelAllowlistFromEnv(),
                // #2124: delegate hostname classification when egress leaves via an upstream proxy (same per-destination decision buildForwardTarget uses below).
                egressProxied: resolveProxyDecision(opts.routes, opts.proxy, route.rewrittenUrl ?? route.upstream, opts.proxyFallback).proxy !== undefined,
            });
            tunnelDnsMs = Math.max(0, Math.round(performance.now() - tunnelT0));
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
                return null;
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
        if (req.method !== "POST" || bodyBuffer.length === 0) {
            protocol = null;
        } else if (route?.explicitProtocol !== undefined) {
            protocol = route.explicitProtocol === "google" ? "google" : null;
        } else if (declaredProtocol !== undefined) {
            protocol = declaredProtocol === "google" ? "google" : null;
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
        if (decodingSignal.aborted || res.destroyed) return null;
        if (err instanceof DecodedRequestBusyError) {
            log("warn", "503: large decoded request budget is busy");
            res.writeHead(503, { "content-type": "application/json", "retry-after": "1" });
            res.end(JSON.stringify({ error: { type: "request_body_busy", stage: "decode", message: err.message } }));
            return null;
        }
        if (err instanceof BodyTooLargeError || err instanceof DecompressedTooLargeError || err instanceof IngestBodyTooLargeError) {
            log("warn", `413: request body exceeds ${err.limit} bytes`);
            res.writeHead(413, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { type: "request_too_large", stage: err instanceof IngestBodyTooLargeError ? "ingest" : err instanceof BodyTooLargeError ? "receive" : "decode", message: err.message } }));
            return null;
        }
        log("warn", `failed to prepare inbound request (${String(err)}) - 400`);
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "invalid_request", message: String(err) } }));
        return null;
    }
    if (passthroughMark) {
        log("debug", `passthrough: ${req.method ?? "?"} ${maskUrlForLog(req.url ?? "")} — unattributed in-process caller (#1117), relaying verbatim`);
        await forward({ req, res, opts, body: bodyBuffer, prepared: null, core, config, log, route, instanceId, throttleModelHint: googleModel });
        return null;
    }
    const hopMarker = headerValue(req, BILI_HOP_HEADER);
    if (hopMarker !== undefined) {
        const selfLoop = hopMarker === instanceId;
        log("warn", selfLoop
            ? `[chain] inbound request carries THIS instance's ${BILI_HOP_HEADER} marker (${hopMarker}) — self-loop detected. Passing through without processing; check your upstream config (it may point back to this instance).`
            : `[chain] inbound request carries ${BILI_HOP_HEADER} from another bili instance (${hopMarker}) — bili→bili chain detected. Passing through without processing to avoid double compression; keep only one bili instance in the chain.`);
    }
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
        await forward({ req, res, opts, body: bodyBuffer, prepared: null, core, config, log, route, instanceId, throttleModelHint: googleModel ?? vertexModel });
        return null;
    }
    const countTokens = isCountTokensRequest(req.method ?? "GET", urlPath, bodyBuffer.length > 0);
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
    parsed = withoutDshClientExtensions(parsed);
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
            const baseWindow =
                resolveContextLimit(opts.routes, upstreamOrigin, v1Model)
                ?? (v1Model ? capRegistryWindowByStandard(v1Model, peekRegistryContext(v1Model, v1Host), hasV1TierEvidence) : undefined)
                ?? config.modelContextLimit;
            const sideConfig = resolveCompress(opts.routes, upstreamOrigin, v1Model, opts.compress);
            const compressLimitRaw = sideConfig.modelContextLimit;
            const window =
                compressLimitRaw !== undefined
                    ? Math.min(baseWindow, resolveContextLimitValue(compressLimitRaw, baseWindow))
                    : baseWindow;
            const v1ImageTarget = route?.rewrittenUrl ?? upstreamOrigin;
            const v1ImageBilling = imageBillingFor(opts, v1ImageTarget);
            const v1ImageCap = imageTokenCapFor(opts, v1ImageTarget);
            const requestTypeLabel = typeof unwrapped.meta.requestType === "string" ? unwrapped.meta.requestType : "micro";
            // Utility requests can carry tool history without a bound session.
            // Keep the monitoring payload and all non-tool fields untouched.
            let redacted = false;
            if (requestTypeLabel !== "agent_monitoring" && Array.isArray(unwrapped.inner.contents)) {
                const ingest = sideConfig.ingestClean ?? (config as ResolvedKernelConfig).ingestClean;
                const contents = redactGoogleContents(unwrapped.inner.contents as GoogleContent[], ingest);
                if (contents !== unwrapped.inner.contents) {
                    unwrapped.inner = { ...unwrapped.inner, contents };
                    redacted = true;
                }
            }
            const guard = sideRequestGuard(unwrapped.inner, "google", window, v1ImageBilling, v1ImageCap);
            const safetyEvt = requestTypeLabel === "agent_monitoring"
                ? recordSafetyMonitorCall({ model: v1Model ?? "unknown", bytes: bodyBuffer.byteLength, estTokens: guard.estimate })
                : undefined;
            const safetyStatusCb = safetyEvt
                ? (status: number): void => recordSafetyMonitorStatus(safetyEvt, status)
                : undefined;
            const checkpointConvId = requestTypeLabel === "checkpoint"
                ? extractV1CheckpointConvId(unwrapped.meta, unwrapped.inner)
                : undefined;
            const checkpointStatusCb = checkpointConvId
                ? (status: number): void => {
                    if (
                        status >= 200 &&
                        status < 300 &&
                        recordV1CheckpointWitness(checkpointConvId, {
                            model: v1Model,
                            meta: { protocol: "google", upstreamOrigin },
                        })
                    ) {
                        log("info", `[${checkpointConvId}] recorded Antigravity v1internal checkpoint witness (HTTP ${status}, model=${v1Model ?? "unknown"})`);
                    }
                }
                : undefined;
            const sideStatusCb = safetyStatusCb ?? checkpointStatusCb;
            if (!guard.blocked) {
                const sideBody = redacted
                    ? Buffer.from(JSON.stringify(wrapV1Internal(unwrapped.inner, unwrapped.meta)), "utf8")
                    : bodyBuffer;
                log("info", `v1internal background utility call (requestType=${requestTypeLabel}${requestTypeLabel === "agent_monitoring" ? ` model=${v1Model ?? "unknown"} bytes=${bodyBuffer.byteLength} ~${guard.estimate}tok` : ""}) — ${sideBody === bodyBuffer ? "verbatim passthrough" : "tool output redacted"}, ACP state machine bypassed (#3129)`);
                await forward({ req, res, opts, body: sideBody, prepared: null, core, config, log, route, instanceId, throttleModelHint: v1Model ?? googleModel ?? vertexModel, onUpstreamStatus: sideStatusCb });
                return null;
            }
            // Over window: shrink inner.contents to fit (first user instruction
            // anchor + most recent contiguous tail), re-wrap the envelope, and
            // re-guard the truncated body before forwarding.
            const overhead = estimateRawBodyTokens({ ...unwrapped.inner, contents: [] });
            const budget = guard.limit - overhead;
            const truncated = truncateV1ContentsForBudget(unwrapped.inner.contents, budget, {
                model: v1Model,
                imageBilling: v1ImageBilling,
                imageTokenCap: v1ImageCap,
            });
            const truncatedInner = { ...unwrapped.inner, contents: truncated.contents };
            const reGuard = sideRequestGuard(truncatedInner, "google", window, v1ImageBilling, v1ImageCap);
            if (truncated.fits && truncated.contents.length > 0 && !reGuard.blocked) {
                const rewrapped = wrapV1Internal(truncatedInner, unwrapped.meta);
                const newBuffer = Buffer.from(JSON.stringify(rewrapped), "utf8");
                log("warn", `v1internal background utility call (requestType=${requestTypeLabel}) ~${guard.estimate} tokens over window ${guard.limit} — truncated to ${truncated.contents.length} contents to fit (#6457)`);
                await forward({ req, res, opts, body: newBuffer, prepared: null, core, config, log, route, instanceId, throttleModelHint: v1Model ?? googleModel ?? vertexModel, onUpstreamStatus: sideStatusCb });
                return null;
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
            return null;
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
        if (protocol === "google") {
            const contentsLen = Array.isArray(p.contents) ? p.contents.length : 0;
            const reqType = typeof v1Meta?.requestType === "string" ? v1Meta.requestType : "none";
            log("info", `[debug] INCOMING protocol=google${v1Meta ? "(v1internal)" : ""} model=${requestModel ?? "?"} contents=${contentsLen} systemInstruction=${p.systemInstruction !== undefined ? "present" : "absent"} requestType=${reqType}`);
        } else {
            const hasPrev = p.previous_response_id !== undefined;
            const inLen = Array.isArray(p.input) ? p.input.length : 0;
            log("info", `[debug] INCOMING previous_response_id=${hasPrev ? String(p.previous_response_id).slice(0, 16) : "absent"} input_items=${inLen} instructions=${p.instructions !== undefined ? "present" : "absent"}`);
        }
    }

    return {
        bodyBuffer,
        parsed,
        urlPath,
        responsesCompact,
        route,
        upstreamOrigin,
        providerDestUrl,
        protocol,
        googleModel,
        vertexModel,
        reqT0,
        bodyDoneT0,
        tunnelDnsMs,
        inboundBytes,
        hopMarker,
        countTokens,
        v1Meta,
        v1Model,
        v1ConvId,
        bodyMayCarryImages,
        inboundMsgs,
        requestModel,
        throttleModel,
    };
}
