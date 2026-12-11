import http from "node:http";
import type { ProxyOptions } from "../config.js";
import { countTokensPassthrough as knobCountTokensPassthrough } from "../knobs.js";
import { hostIdForLog, maskHostPortForLog, maskUrlForDiagnostics } from "../log-mask.js";
import { log as loggerLog } from "../logger.js";
import { configFile } from "../paths.js";
import { conversationHeaderSource } from "../session-id.js";
import { BILI_TUNNEL_HEADER, classifyIp, localMachineIps, normalizeIpLiteral, parseIpLiteral } from "../tunnel-guard.js";
import type { SkippedProxyInfo } from "../upstream-fail.js";
import { resolveProxyDecision, type UpstreamProxyDecision } from "../upstream-proxy.js";
import { isLoopbackAddress, type WireProtocol } from "../util.js";
import { BILI_HOP_HEADER } from "./context-window.js";
import { connectionNamedHeaders, stripRemoteCompactionBetaFeature, UPSTREAM_HOP_HEADERS } from "./headers.js";

// #1073/#3245: a forward-proxy-style (absolute-form) request whose authority IS
// this instance's own listening endpoint is a fetch of us, not a tunnel — e.g.
// a health prober configured with our port as its http_proxy asking for
// http://127.0.0.1:<self-port>/__bili/health, or an app-level proxy (ZCode's GUI
// Network setting) routing its traffic back at
// http://127.0.0.1:<self-port>/bili/https://… . Fetching that URL means serving
// it locally from our own surface exactly as a direct origin-form request would
// be (admin endpoints, the /bili/ zero-config entry, model paths, or the
// unrecognized-path relay); tunnel classification would only 403 it via the
// self-layer (#562). Returns the stripped origin-form path when the request
// qualifies, else undefined. Genuinely explicit /bili/ wrappers that name us as
// the destination still hit the self-layer. Hostname destinations other than
// the literal loopback names stay conservative (tunnel classification decides).
export function selfAddressedLocalPath(reqUrl: string, localPort: number | undefined): string | undefined {
    if (!reqUrl.startsWith("http://") && !reqUrl.startsWith("https://")) return undefined;
    if (localPort === undefined) return undefined;
    try {
        const u = new URL(reqUrl);
        const port = u.port !== "" ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
        if (port !== localPort) return undefined;
        const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
        // #7022 review: classifyIp covers the whole loopback range, not just
        // configured interfaces — the tunnel-side fix stopped enumerating
        // 127.0.0.x in localMachineIps(), so an unconfigured alias like
        // 127.0.0.5:selfport must still be recognized as self here (else it
        // would fall through to tunnel classification and 403, #562 self-layer).
        const mine = host === "0.0.0.0" || host === "::" || host === "localhost" || classifyIp(host) === "loopback" || localMachineIps().has(normalizeIpLiteral(host));
        if (!mine) return undefined;
        return u.pathname + u.search;
    } catch {
        // malformed absolute URL — not a self fetch
    }
    return undefined;
}

export function resolveUpstream(_opts: ProxyOptions, reqUrl: string, _req?: http.IncomingMessage): { upstream: string; rewrittenUrl: string; explicitProtocol?: WireProtocol; tunnel?: boolean } | undefined {
    // Zero-config mode: a request like `/bili/https://open.bigmodel.cn/api/anthropic`
    // embeds the full upstream URL after the `/bili/` prefix. Strip the prefix,
    // take the rest verbatim as the upstream. This is the ONLY routing mode —
    // there are no named providers. The `/bili/` prefix doubles as a signal:
    // client-side billion-context extensions (billion-context-pi / opencode-acp)
    // can detect it in their own baseUrl and self-disable, avoiding double
    // compression.
    const KNOWN_PROTOCOLS = ["responses", "anthropic", "openai", "google"] as const;
    if (reqUrl.startsWith("/bili/")) {
        let rest = reqUrl.slice(6);
        let explicitProtocol: WireProtocol | undefined;
        for (const p of KNOWN_PROTOCOLS) {
            const prefix = `${p}/`;
            if (rest.startsWith(prefix + "http://") || rest.startsWith(prefix + "https://")) {
                explicitProtocol = p;
                rest = rest.slice(prefix.length);
                break;
            }
        }
        if (rest.startsWith("http://") || rest.startsWith("https://")) {
            try {
                const u = new URL(rest);
                return { upstream: `${u.protocol}//${u.host}`, rewrittenUrl: rest, explicitProtocol, tunnel: true };
            } catch {
                // malformed embedded URL
            }
        }
    }
    // Forward-proxy mode (#535 phase 2): a client honoring an http_proxy env
    // sent this request in absolute form (`GET http://host/path HTTP/1.1`) —
    // exactly what httpx emits for plain-http base URLs through a proxy. Route
    // it like the /bili/ embedded form: the absolute URL IS the upstream, same
    // tunnel semantics.
    //
    // #562: do NOT decide "is this the proxy itself?" from the client-provided
    // Host header. In a real forward proxy the client sets Host to the UPSTREAM
    // (== the URL authority), so comparing u.host against req.headers.host
    // misclassified every legitimate forward-proxy request as a self-request
    // and dropped it to `undefined` — losing the per-upstream context-window
    // config (route?.rewrittenUrl undefined) while the fallback forward still
    // reached the upstream (chat kept working, the window silently didn't).
    // Self-targeting is decided by the ACTUAL listening endpoint instead: an
    // absolute-form request addressed to our own listener is rewritten to origin
    // form BEFORE this resolves (selfAddressedLocalPath in handleRequest,
    // #1073/#3245) and served locally like a direct connection; the tunnel
    // marking here keeps any self destination that DOES reach admission (e.g.
    // explicit /bili/ wrappers naming us) 403'd by checkTunnelDestination's
    // self-layer before any forwarding — no silent fall-through to the fallback
    // path.
    if (reqUrl.startsWith("http://") || reqUrl.startsWith("https://")) {
        try {
            const u = new URL(reqUrl);
            return { upstream: `${u.protocol}//${u.host}`, rewrittenUrl: reqUrl, tunnel: true };
        } catch {
            // malformed absolute URL
        }
    }
    return undefined;
}

/** Classify a Gemini native request path. The model and the method both live
 *  in the path, never in the body: `/v1beta/models/<model>:streamGenerateContent`
 *  (streaming, usually with `alt=sse`), `:generateContent` (single shot) and
 *  `:countTokens`. Returns null for every other path (model listing, files,
 *  cachedContents, the OpenAI-compatible `/v1beta/openai/...` mirror). */
type GooglePathKind = "stream-generate" | "generate" | "count-tokens";

export function googlePathKind(urlPath: string): GooglePathKind | null {
    if (urlPath.includes(":streamGenerateContent")) return "stream-generate";
    if (urlPath.includes(":generateContent")) return "generate";
    if (urlPath.includes(":countTokens")) return "count-tokens";
    return null;
}

/** The Gemini request carries the model in the URL path, never in the body
 *  (`POST /v1beta/models/gemini-3.8-flash:streamGenerateContent`). Every
 *  model-keyed decision (window resolution, thresholds, the summarization
 *  adapter, degenerate-turn analysis) reads it from here instead of
 *  `parsed.model`. Returns undefined when the path carries no model or an
 *  undecodable one. */
export function googleModelFromPath(urlPath: string): string | undefined {
    const m = /\/models\/([^:?]+):(?:streamGenerateContent|generateContent|countTokens)\b/.exec(urlPath);
    if (!m || !m[1]) return undefined;
    try {
        return decodeURIComponent(m[1]);
    } catch {
        return m[1];
    }
}

export function isCountTokensRequest(method: string, urlPath: string, hasBody: boolean): boolean {
    return (
        method === "POST" &&
        hasBody &&
        !knobCountTokensPassthrough() &&
        googlePathKind(urlPath) === "count-tokens"
    );
}

type ForwardTarget = {
    upstreamUrl: string;
    headers: Record<string, string>;
    proxyUrl: string | undefined;
    /** #2809: diagnostic-only — the proxy the auto chain would have picked
     *  while default-direct mode ran this request directly. Rendered into
     *  failure surfaces (log/502/alert/loop re-request), never used for egress. */
    skippedProxy?: SkippedProxyInfo;
};

// Log each unique (host, proxy, source) upstream-proxy decision once so the
// proxy choice is visible without per-request spam. Catches the "silent proxy"
// case where an env/system proxy is picked up unexpectedly.
const loggedUpstreamProxyDecisions = new Set<string>();
function logUpstreamProxyDecision(opts: ProxyOptions, upstreamUrl: string | undefined, decision: UpstreamProxyDecision): void {
    if (!upstreamUrl) return;
    let host = upstreamUrl;
    try {
        host = new URL(upstreamUrl).host;
    } catch {
        /* keep the raw url as the key */
    }
    // Dedup key uses the real host (internal, never logged); the log line masks
    // non-public hosts (#255) so a private upstream/proxy address never leaks.
    const key = `${host}|${decision.proxy ?? ""}|${decision.source}`;
    if (loggedUpstreamProxyDecisions.has(key)) return;
    loggedUpstreamProxyDecisions.add(key);
    // #8173: the PROXY half of this line uses the diagnostics masker, which
    // keeps loopback addresses verbatim — the skipped-proxy hint (#2809) names
    // the same loopback proxy, and the operator must be able to match the two
    // lines to see "auto-detected 127.0.0.1:7897 but direct was chosen".
    // Non-loopback proxies stay masked exactly as before.
    const via = decision.proxy ? `via ${maskUrlForDiagnostics(decision.proxy)}` : "direct";
    if (opts.log) loggerLog("info", `[upstream-proxy] ${maskHostPortForLog(host)} ${via} (source=${decision.source})`);
}

// #1757: the destination URL exactly as buildForwardTarget will fetch it.
// Shared by the early verbatim branches, which resolve compat.dropFields
// before reaching forward()'s final-boundary resolution — both sides must
// derive the same URL or per-provider drops would mismatch.
export function forwardUpstreamUrl(req: http.IncomingMessage, opts: ProxyOptions, route: ReturnType<typeof resolveUpstream>): string {
    // route.rewrittenUrl may use a `mitm://` scheme (for config-lookup
    // distinction — see resolveUpstream). fetch needs the real https://
    // scheme, so strip mitm:// back to https:// for the actual upstream request.
    const reqUrl = req.url ?? "";
    const isAbsoluteUrl = /^https?:\/\//i.test(reqUrl);
    const rewritten = route ? route.rewrittenUrl : isAbsoluteUrl ? reqUrl : opts.upstream + reqUrl;
    return rewritten.replace(/^mitm:\/\//, "https://");
}

export function buildForwardTarget(
    req: http.IncomingMessage,
    opts: ProxyOptions,
    route: ReturnType<typeof resolveUpstream>,
    affinity?: string,
    hopMarker?: string,
): ForwardTarget {
    const upstreamUrl = forwardUpstreamUrl(req, opts, route);
    const headers: Record<string, string> = {};
    const reqConnNamed = connectionNamedHeaders(req.headers["connection"]);
    for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase();
        if (UPSTREAM_HOP_HEADERS.has(lower) || reqConnNamed.has(lower) || v === undefined) continue;
        headers[k] = Array.isArray(v) ? v.join(", ") : v;
    }
    // #300: stamp the chain marker AFTER copying inbound headers so it wins
    // over any inbound value (only set when this instance processed the
    // request; a passthrough leaves the inbound marker — if any — intact so it
    // keeps propagating down the chain).
    if (hopMarker !== undefined) headers[BILI_HOP_HEADER] = hopMarker;
    // #409: mark every /bili/ absolute-URL forward so a management plane
    // reached through this tunnel (self, NAT hairpin, chained bili) can
    // recognize and reject it — see the admin gate in handle().
    // #1073: exception — loopback peer → loopback IP-literal destination on a
    // management path: any same-machine process can already connect straight
    // to that destination's port, so the marker adds no protection there while
    // it 403s legitimate inter-instance probes (health checks between sibling
    // instances). Remote peers and non-literal hostnames keep the marker
    // unconditionally (NAT-hairpin / DNS-rebinding protection intact).
    if (route?.tunnel) {
        let destLoopback = false;
        let destAdminPath = false;
        try {
            const du = new URL(upstreamUrl);
            const lit = parseIpLiteral(du.hostname.replace(/^\[|\]$/g, ""));
            destLoopback = lit !== null && classifyIp(lit) === "loopback";
            const dp = du.pathname;
            destAdminPath = dp === "/__bili/" || dp.startsWith("/__bili/") || dp === "/__acp/" || dp.startsWith("/__acp/");
        } catch {
            // unparseable upstream URL — stamp defensively
        }
        if (!(isLoopbackAddress(req.socket.remoteAddress) && destLoopback && destAdminPath)) headers[BILI_TUNNEL_HEADER] = "1";
    }
    headers["host"] = new URL(upstreamUrl).host;
    // #3073: shared with the WS lane's final egress so probe and turn carry
    // the same beta surface (see stripRemoteCompactionBetaFeature).
    stripRemoteCompactionBetaFeature(headers);
    // Forward a client-provided Responses session identity only when it was
    // carried in the body rather than an existing request header.
    // #2218/#1931: the plugin-protocol header x-bili-plugin-conversation is
    // bili-internal — no third-party upstream can read it — so a plugin host
    // (dsh desktop) whose ONLY identity signal it is would otherwise arrive
    // at a relay with zero usable session signal and lose sticky routing /
    // cache pools (workbuddy hub and sub2api both key off x-session-id).
    // Treat it like "no header": forward the affinity as x-session-id.
    const convSource = conversationHeaderSource(req.headers);
    if (affinity && (!convSource || convSource.name === "x-bili-plugin-conversation")) {
        headers["x-session-id"] = affinity;
    }
    const decision = resolveProxyDecision(opts.routes, opts.proxy, route?.rewrittenUrl ?? upstreamUrl, opts.proxyFallback);
    logUpstreamProxyDecision(opts, upstreamUrl, decision);
    return { upstreamUrl, headers, proxyUrl: decision.proxy, skippedProxy: decision.skippedProxy };
}

// #2317 — route-miss diagnostics. A providers table that exists but matches NONE
// of a request's upstream silently drops every per-provider override (context,
// compress.*, …) for that request while the registry value looks plausible, and
// the preflight 502 then points at the one knob the operator already set under a
// DIFFERENT key. Make the miss loud (once per upstream+model) and make the 502
// advice name the real cause instead of the misleading "set modelContextLimit".
const routeMissWarned = new Set<string>();

/** #2317: warn at most once per (upstream-origin, model). Origin (scheme+host+port)
 *  keys the dedupe so two relays on one host with different ports each warn — a
 *  hostname-only key would collide across them. */
export function warnRouteMissIfNew(
    origin: string | undefined,
    model: string | undefined,
    knownKeys: string[],
    log: (level: string, msg: string) => void,
): boolean {
    if (!origin || !model || knownKeys.length === 0) return false;
    const key = `${origin}\u0000${model}`;
    if (routeMissWarned.has(key)) return false;
    routeMissWarned.add(key);
    const hosts = knownKeys.map((k) => hostIdForLog(k));
    let msg = `[route] no provider route matched ${hostIdForLog(origin)} (model=${model}) — its per-provider settings (context/compress/…) are IGNORED; known providers keys: ${hosts.join(", ")}. Add a matching key to the providers block in ${configFile()}.`;
    // #3632: the #1 silent-miss shape on the MITM lane is a settings entry
    // under the WRONG SCHEME for the same host (https:// where the lane
    // looks up mitm://). Name it instead of leaving "add a matching key"
    // to guesswork.
    if (origin.startsWith("mitm://")) {
        const host = origin.slice("mitm://".length);
        const siblings: string[] = [];
        let hasMitmTwin = false;
        for (const k of knownKeys) {
            let u: URL;
            try {
                u = new URL(k);
            } catch {
                continue;
            }
            if (u.protocol === "https:" && u.host === host) siblings.push(k);
            else if (u.protocol === "mitm:" && u.host === host) hasMitmTwin = true;
        }
        if (siblings.length > 0 && !hasMitmTwin) {
            // hostIdForLog yields the (possibly masked) HOST only — re-prefix
            // the scheme, which is the whole point of the hint.
            const twin = `mitm://${hostIdForLog(`https://${host}`)}`;
            msg += ` Scheme mismatch: your settings sit under ${siblings.map((s) => hostIdForLog(s)).join(", ")} but MITM-lane lookups use "${twin}" — add that key (the https:// entries keep serving /bili/-embedded requests).`;
        }
    }
    log("warn", msg);
    return true;
}

// #5612: complement to warnRouteMissIfNew — a providers key DID match but the
// model id is absent from that route's per-model table (e.g. client renamed ids
// /,.→-), so overrides silently drop. Once per upstream+model, hints the rename.
const modelNameMissWarned = new Set<string>();

export function _resetModelNameMissWarnedForTest(): void {
    modelNameMissWarned.clear();
}

export function resetRoutingDiagCaches(): void {
    loggedUpstreamProxyDecisions.clear();
    routeMissWarned.clear();
    modelNameMissWarned.clear();
}

export function warnModelNameMissIfNew(
    origin: string | undefined,
    model: string | undefined,
    declaredNames: string[],
    log: (level: string, msg: string) => void,
): boolean {
    if (!origin || !model || declaredNames.length === 0) return false;
    const key = `${origin}\u0000${model}`;
    if (modelNameMissWarned.has(key)) return false;
    modelNameMissWarned.add(key);
    const shown = declaredNames.slice(0, 8).join(", ");
    const more = declaredNames.length > 8 ? `, … (+${declaredNames.length - 8})` : "";
    log("warn", `[route] providers key ${hostIdForLog(origin)} matched but model=${model} is not among its declared per-model entries [${shown}${more}] — its context/output/compress overrides are IGNORED. If the client renames model ids (/ . → -), declare that spelling too; otherwise add "${model}" under the providers key.`);
    return true;
}
