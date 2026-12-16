import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import type { CompressionCore, Config } from "acp-kernel";
import { handleAcpCache, readKeySwitchStats, readModelSwitchStats, readProjSwitchStats, readPromptSwitchStats } from "../cache-ledger.js";
import { captureRestartConfigValues, configFileEpoch, loadConfigFile, loadOptions, parseCompressSettings, type ProxyOptions } from "../config.js";
import { resetRoutingDiagCaches } from "./routing.js";
import { resolveBillingPrice } from "../billing.js";
import { enterStorageMaintenanceLock, gcConfigFromEnv, gcSessionFiles, isSessionGcInProgress, registerGcMutationListener } from "../session-gc.js";
import { clearConflictEvents, conflictEventsOf, summarizeConflicts } from "../conflict-watch.js";
import { getResolverWedgeState } from "../resolver-wedge.js";
import { fetchWithTimeout } from "../fetch-util.js";
import { log as loggerLog, getLogPath, logLevelStats, logRetentionStatus } from "../logger.js";
import { logGenerations } from "../log-retention.js";
import { configFile, defaultLogFile } from "../paths.js";
import { getUnrecognizedPathStats } from "./observability.js";
import { getStore } from "../persist.js";
import { BodyTooLargeError, headerValue, readBody } from "./request-io.js";
import { dropSessionForGc, listSessions, memoryReport, peekSession, splitSessionWarnings, totalInFlight } from "../session.js";
import { BILI_TUNNEL_HEADER } from "../tunnel-guard.js";
import { isLoopbackAddress, normalizeUpstreamOrigin } from "../util.js";
import { clearUpstreamAlertsForHost, getUpstreamAlerts, getUpstreamHealthReport } from "../upstream-alerts.js";
import { formatUpstreamError, getUpstreamConnectionStatus, proxyDispatcher, recordUpstreamConnection, resetProxyCache, resolveProxyDecision } from "../upstream-proxy.js";
import { VERSION, getBuildCommit } from "../version.js";
import { maskPathsForPublish, setMaskHostsEnabled } from "../log-mask.js";
import { setSimhashAdoptionEnabled } from "../prefix-affinity.js";
import { buildBlockContent, buildMessageContent, buildOverview, buildSessionDetail, buildSessionList, buildSessionPage, buildSessionTree, handleConfigGet, handleConfigPut, handlePricingGet, hiddenEmptyCount, renderUI, type BlockContentView } from "../web/index.js";
import { invalidateSessionWebCache, listObservedSessionModels, loadSessionById } from "../web/sessions-data.js";
import { buildSessionReportMd, buildSessionReportSvg } from "../web/report.js";
import { queryLogFiles } from "../web/logs-query.js";
import { buildDiagnostics } from "../web/diagnostics.js";
import { FAVICON_ICO_BASE64 } from "../web/favicon.js";
import { ackSplitBrainContest, storageStatusWire } from "../storage/runtime-status.js";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { readLogFileLines, readLogLines } from "../log-file-lines.js";
import { getSafetyMonitorSummary } from "../safety-monitor.js";

let storageMaintInProgress = false;
const FULL_VACUUM_IN_FLIGHT_ERROR = "full VACUUM holds an exclusive SQLite write lock and cannot run while requests are in flight — wait for active requests to finish or run stop-bili-proxy.ps1 -CompactDb offline";
const STORAGE_MAINT_BUSY_ERROR = "storage maintenance is already in progress — please wait for the active run to finish";

function writeAdminJson(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
}

function rejectFullVacuumIfInFlight(res: http.ServerResponse): boolean {
    const activeInFlight = totalInFlight();
    if (activeInFlight <= 0) return false;
    writeAdminJson(res, 409, { ok: false, error: FULL_VACUUM_IN_FLIGHT_ERROR, inFlight: activeInFlight });
    return true;
}

async function runWithStorageMaintLock(res: http.ServerResponse, fn: () => Promise<void> | void): Promise<void> {
    if (storageMaintInProgress || isSessionGcInProgress() || getStore().isStorageMaintenanceInProgress?.()) {
        writeAdminJson(res, 409, { ok: false, inProgress: true, error: STORAGE_MAINT_BUSY_ERROR });
        return;
    }
    storageMaintInProgress = true;
    const releaseMaintLock = enterStorageMaintenanceLock();
    try { await fn(); } finally { releaseMaintLock(); storageMaintInProgress = false; }
}
registerGcMutationListener(() => {
    invalidateSessionWebCache();
    invalidateStorageDiskSummaryCache();
});

interface AdminCtx {
    opts: ProxyOptions;
    core: CompressionCore;
    config: Config;
    log: (level: string, msg: string) => void;
    instanceId: string;
    instanceStartedAt: number;
    proxyWatchers: Set<number>;
    initialWatcherPid: number | null;
    /** #3544: last-heartbeat timestamps for hb-opted watchers (optional —
     *  absent on contexts built before #3544). */
    watcherLastSeen?: Map<number, number>;
    /** #3544: triggers the server's graceful shutdown (stale-proxy rotation);
     *  optional — absent on contexts built before #3544. */
    requestShutdown?: (reason: string) => void;
    /** #2941: false until startup registration (pointer + registry entry) has
     *  completed — the bind precedes it, so health must not claim readiness
     *  before discovery can find this instance. */
    bootReady: () => boolean;
    /** Startup snapshot of restart-required config keys (host/port/upstream/...)
     *  so hot-reload endpoints can detect whether a restart is genuinely needed. */
    bootConfigSnapshot?: Record<string, string>;
}

// #1537: reduce a Host-header value or a URL hostname to its bare lowercase
// name — strip a trailing :port and the [..] brackets around an IPv6 literal.
// Returns undefined for empty/unparseable input. The admin-origin gate uses it
// to match on the hostname alone (see isTrustedAdminOrigin).
function normalizeAdminHostname(value: string | undefined): string | undefined {
    if (!value) return undefined;
    const v = value.trim().toLowerCase();
    if (!v) return undefined;
    if (v.startsWith("[")) {
        const end = v.indexOf("]");
        if (end === -1) return undefined;
        return v.slice(1, end);
    }
    // Bare IPv6 literal (no brackets): more than one colon means there is no
    // host:port split to perform — return it untouched.
    if ((v.match(/:/g) ?? []).length > 1) return v;
    const idx = v.lastIndexOf(":");
    if (idx !== -1) return v.slice(0, idx);
    return v;
}

const MUTATING_ADMIN_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function parseHostPort(hostHeader: string | undefined, defaultPort: number): { host: string; port: number } | undefined {
    if (!hostHeader) return undefined;
    const raw = hostHeader.trim().toLowerCase();
    if (!raw) return undefined;
    if (raw.startsWith("[")) {
        const end = raw.indexOf("]");
        if (end === -1) return undefined;
        const host = raw.slice(1, end);
        const rest = raw.slice(end + 1);
        if (!rest) return { host, port: defaultPort };
        if (!rest.startsWith(":")) return undefined;
        const portStr = rest.slice(1);
        if (!/^\d+$/.test(portStr)) return undefined;
        const port = Number(portStr);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
        return { host, port };
    }
    const colons = (raw.match(/:/g) ?? []).length;
    if (colons > 1) return { host: raw, port: defaultPort };
    if (colons === 1) {
        const idx = raw.lastIndexOf(":");
        const host = raw.slice(0, idx);
        const portStr = raw.slice(idx + 1);
        if (!host || !/^\d+$/.test(portStr)) return undefined;
        const port = Number(portStr);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
        return { host, port };
    }
    return { host: raw, port: defaultPort };
}

function isSameOriginHostPort(origin: string, hostHeader: string | undefined): boolean {
    try {
        const parsed = new URL(origin);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
        const defaultPort = parsed.protocol === "https:" ? 443 : 80;
        const originPort = parsed.port ? Number(parsed.port) : defaultPort;
        if (!Number.isInteger(originPort) || originPort < 1 || originPort > 65535) return false;
        const originHost = normalizeAdminHostname(parsed.hostname);
        const host = parseHostPort(hostHeader, defaultPort);
        return Boolean(originHost && host && host.host === originHost && host.port === originPort);
    } catch {
        return false;
    }
}

function isTrustedAdminOrigin(origin: string | undefined, host: string | undefined, trustedHostnames: Set<string>): boolean {
    // Host must name one of OUR loopback identities regardless of whether an
    // Origin header is present. A same-origin browser GET/fetch (the DNS
    // rebinding read path: evil.com → 127.0.0.1) often carries NO Origin
    // header, so gating on Origin alone would leave config reads exposed.
    // #1537: match on the bare hostname and IGNORE the port — an SSH forward
    // (ssh -L 18787:127.0.0.1:8787) legitimately presents a different local
    // port while still arriving from loopback. The anti-rebinding property is
    // preserved because an attacker's rebound domain (evil.com) can never equal
    // a loopback NAME; only the port is relaxed.
    const hn = normalizeAdminHostname(host);
    if (!hn || !trustedHostnames.has(hn)) return false;
    if (!origin) return true; // non-browser client (curl, CLI UI) on a trusted Host
    try {
        const parsed = new URL(origin);
        // #3513 (desktop variant): the dsh desktop Electron app renders its
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
        const ohn = normalizeAdminHostname(parsed.hostname);
        return ohn !== undefined && trustedHostnames.has(ohn);
    } catch {
        return false;
    }
}

/** The set of hostnames we accept on management endpoints. DNS rebinding
 *  (attacker resolves evil.com → 127.0.0.1) can make a browser request carry
 *  Origin == Host == evil.com:port and still reach loopback; only pinning the
 *  Host to a loopback NAME defeats it. #1537: the port is deliberately NOT part
 *  of the identity — SSH port-forwarding (ssh -L <local>:127.0.0.1:<remote>)
 *  changes the local port while the connection still arrives from loopback, so
 *  matching the port would reject every forwarded session. Every previously
 *  accepted Host carried a loopback hostname, so dropping the port admits no
 *  non-loopback identity. */
function adminTrustedHostnames(bindHost: string): Set<string> {
    const names = ["localhost", "127.0.0.1", "::1"];
    const bound = normalizeAdminHostname(bindHost);
    if (bound && bound !== "0.0.0.0" && bound !== "::" && !names.includes(bound)) {
        names.push(bound);
    }
    return new Set(names);
}

/** #3343: the management-plane prefix test — the two internal prefixes the
 *  loopback + trusted-origin + anti-tunnel gate protects (handleAdminRoute).
 *  Shared with the incremental-lane marker divert in handle.ts, which must
 *  never accept these paths: a diverted turn re-enters the pipeline carrying
 *  the ORIGINAL request URL, so an unfiltered divert hands a non-loopback
 *  caller a request onto the management prefixes. */
function isManagementPath(url: string | undefined): boolean {
    return url !== undefined && (url === "/__bili/" || url.startsWith("/__bili/") || url === "/__acp/" || url.startsWith("/__acp/"));
}

// #2170 split-session canary: one log line per conversation base per process.
const splitWarnedBases = new Set<string>();

/** The proxy an AUX (blind-tunnel) request would take (#1012's inherited tier
 *  included), reported on health so the launcher can hand a child process the
 *  egress the user gives every other shell command. Deliberately not the
 *  model-path decision: /__bili/upstream answers for opts.upstream, where the
 *  provider route and model fallback tiers outrank the env tier and
 *  `explicitDirect` can short-circuit — a different proxy for the same
 *  instance. No target: this answers "what would ANY host resolve to".
 *  Errors resolve to null rather than failing health, which every attacher and
 *  spawn-wait keys on. */
function auxProxyShot(opts: ProxyOptions): { proxy: string | null; source: string | null } {
    try {
        const decision = resolveProxyDecision(opts.routes, opts.proxy, undefined, opts.auxProxyFallback ?? opts.proxyFallback);
        return { proxy: decision.proxy ?? null, source: decision.source };
    } catch {
        return { proxy: null, source: null };
    }
}

let diskSummaryCache: { store: unknown; at: number; value: ReturnType<ReturnType<typeof getStore>["unifiedStorageDiskSummary"]> } | null = null;
const DISK_SUMMARY_CACHE_MS = 15_000;

function invalidateStorageDiskSummaryCache(): void {
    diskSummaryCache = null;
}

function cachedStorageDiskSummary(store: ReturnType<typeof getStore>, forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && diskSummaryCache && diskSummaryCache.store === store && now - diskSummaryCache.at < DISK_SUMMARY_CACHE_MS) {
        return diskSummaryCache.value;
    }
    const value = store.unifiedStorageDiskSummary();
    diskSummaryCache = { store, at: now, value };
    return value;
}

interface ConfigReloadState {
    lastConfigReloadedAt: number | null;
    configRestartRequired: boolean;
    bootRestartSnapshot: Record<string, string>;
    loadedConfigEpoch: string | null;
}

const configReloadStateByOpts = new WeakMap<ProxyOptions, ConfigReloadState>();

export function captureRestartConfigSnapshot(): Record<string, string> {
    return captureRestartConfigValues(loadConfigFile() as Record<string, unknown>);
}

function restartSnapshotsDiffer(a: Record<string, string>, b: Record<string, string>): boolean {
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].some(key => a[key] !== b[key]);
}

function getConfigReloadState(opts: ProxyOptions, bootSnapshot?: Record<string, string>): ConfigReloadState {
    let state = configReloadStateByOpts.get(opts);
    if (!state) {
        state = {
            lastConfigReloadedAt: null,
            configRestartRequired: false,
            bootRestartSnapshot: bootSnapshot ?? captureRestartConfigSnapshot(),
            loadedConfigEpoch: configFileEpoch(),
        };
        configReloadStateByOpts.set(opts, state);
    }
    return state;
}

/** Both config endpoints validate one snapshot before updating live options. */
function applyHotReloadedOptions(
    opts: ProxyOptions,
    log: (level: string, msg: string) => void,
    state: ConfigReloadState,
    source: "web config" | "config reload",
): { routeNames: string[] } {
    const fileConfig = loadConfigFile(true);
    if (fileConfig.compress != null && parseCompressSettings(fileConfig.compress) === undefined) {
        throw new Error("invalid compress settings");
    }
    const restartSnapshot = captureRestartConfigValues(fileConfig as Record<string, unknown>);
    const fresh = loadOptions(process.env, fileConfig);
    if (fresh.passthrough !== opts.passthrough) {
        log(
            fresh.passthrough ? "warn" : "info",
            `[passthrough] ${fresh.passthrough ? `compression turned OFF via ${source} — forwarding verbatim` : `compression re-enabled via ${source}`}`,
        );
    }
    opts.debug = fresh.debug; opts.log = fresh.log;
    opts.maskHosts = fresh.maskHosts; setMaskHostsEnabled(fresh.maskHosts ?? true);
    opts.modelContextLimit = fresh.modelContextLimit;
    Object.assign(opts.kernelConfig, fresh.kernelConfig);
    opts.subagentSplit = fresh.subagentSplit; opts.personaSplit = fresh.personaSplit;
    opts.forkAdoption = fresh.forkAdoption; opts.resumeInheritance = fresh.resumeInheritance;
    opts.affinitySimhash = fresh.affinitySimhash; setSimhashAdoptionEnabled(fresh.affinitySimhash ?? true);
    opts.passthrough = fresh.passthrough; opts.passthroughSource = fresh.passthroughSource;
    opts.proxy = fresh.proxy; opts.proxyMode = fresh.proxyMode; opts.proxySource = fresh.proxySource;
    opts.proxyFallback = fresh.proxyFallback; opts.auxProxyFallback = fresh.auxProxyFallback;
    opts.compress = fresh.compress; opts.compat = fresh.compat;
    opts.streamErrorShape = fresh.streamErrorShape; opts.degenerateTurn = fresh.degenerateTurn;
    opts.dumpSse = fresh.dumpSse; opts.promptCache = fresh.promptCache;
    opts.imageBilling = fresh.imageBilling; opts.imageTokenCap = fresh.imageTokenCap;
    resetProxyCache(); resetRoutingDiagCaches();
    for (const k of Object.keys(opts.routes)) delete opts.routes[k];
    Object.assign(opts.routes, fresh.routes);
    opts.namedProviders ??= {};
    for (const k of Object.keys(opts.namedProviders)) delete opts.namedProviders[k];
    Object.assign(opts.namedProviders, fresh.namedProviders ?? {});
    state.lastConfigReloadedAt = Date.now();
    state.loadedConfigEpoch = configFileEpoch();
    state.configRestartRequired = restartSnapshotsDiffer(state.bootRestartSnapshot, restartSnapshot);
    return { routeNames: Object.keys(opts.routes) };
}

/** Parse an optional positive safe integer from query string (preferred when
 *  non-empty after trim) or JSON body (number or non-empty digit string only;
 *  rejects booleans/arrays/floats/zero/negative). */
function parseOptionalPositiveInt(
    queryVal: string | null | undefined,
    bodyVal: unknown,
): { ok: true; value?: number } | { ok: false; raw: unknown } {
    const trimmedQuery = typeof queryVal === "string" ? queryVal.trim() : "";
    const raw: unknown = trimmedQuery.length > 0 ? trimmedQuery : bodyVal;
    if (raw === undefined || raw === null) return { ok: true, value: undefined };
    if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (trimmed.length === 0) return { ok: true, value: undefined };
        if (!/^\d+$/.test(trimmed)) return { ok: false, raw };
        const n = Number(trimmed);
        return Number.isSafeInteger(n) && n >= 1 ? { ok: true, value: n } : { ok: false, raw };
    }
    if (typeof raw === "number") {
        return Number.isSafeInteger(raw) && raw >= 1 ? { ok: true, value: raw } : { ok: false, raw };
    }
    return { ok: false, raw };
}

export async function handleAdminRoute(req: http.IncomingMessage, res: http.ServerResponse, ctx: AdminCtx): Promise<void> {
    const { opts, log, instanceId, instanceStartedAt, proxyWatchers, initialWatcherPid, watcherLastSeen } = ctx;
    // SECURITY: the /__bili/ management endpoints (config read/write, reload,
    // session stats) are privileged — a remote caller who can reach them can
    // rewrite upstream routing to exfiltrate API keys (MITM). Restrict them
    // to loopback connections. The proxy default host is 127.0.0.1 (loopback
    // only), but a user can set --host 0.0.0.0 to share the proxy on a LAN —
    // in that case we still must NOT expose management to the LAN. Only the
    // proxy /bili/ and CONNECT (model traffic) endpoints remain open to all.
    // #1073/#3245: self-addressed absolute-form requests arrive already
    // rewritten to origin form by handle() (selfAddressedLocalPath), so the
    // gates below always judge a path, never a full URL.
    const isAdminPath = isManagementPath(req.url);
    // #409: management must never be reachable THROUGH the bili tunnel, not
    // even from a loopback client: the tunnel's inner connection originates
    // from the proxy itself, so the remoteAddress gate alone is satisfied and
    // a `--host 0.0.0.0` peer could otherwise PUT /__bili/config over the
    // tunnel. forward() stamps this marker on every /bili/ absolute-URL
    // forward; clients have no legitimate reason to send it, and a spoofed
    // value only locks the spoofer out of admin paths.
    if (isAdminPath && headerValue(req, BILI_TUNNEL_HEADER) !== undefined) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "management endpoints are not reachable through the bili tunnel" }));
        return;
    }
    if (isAdminPath && !isLoopbackAddress(req.socket.remoteAddress)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "management endpoints are loopback-only; access denied for " + (req.socket.remoteAddress ?? "unknown") }));
        return;
    }
    // localPort, not opts.port: when listening on port 0 (dynamic assignment,
    // programmatic embedding, tests) the real port differs from opts.port and
    // pinning to the configured value would 403 every admin request.
    if (isAdminPath && !isTrustedAdminOrigin(req.headers.origin, req.headers.host, adminTrustedHostnames(opts.host))) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "management request origin does not match the local bili UI" }));
        return;
    }
    // Depth-in-defense CSRF protection for mutating management routes: block
    // cross-port loopback origins, cross-site/same-site browser Fetch metadata,
    // and non-JSON simple form requests while leaving Origin-less CLI/PS1 tools
    // and same-port SSH-forwarded browser sessions (#1537) unaffected.
    const rawMethod = (req.method ?? "").toUpperCase();
    if (isAdminPath && MUTATING_ADMIN_METHODS.has(rawMethod)) {
        const secFetchSite = headerValue(req, "sec-fetch-site")?.trim().toLowerCase();
        if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
            res.writeHead(403, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "cross-site management mutation rejected" }));
            return;
        }
        const reqOrigin = headerValue(req, "origin");
        if (reqOrigin && !isSameOriginHostPort(reqOrigin, headerValue(req, "host"))) {
            res.writeHead(403, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "management mutation origin port/host mismatch" }));
            return;
        }
        if (reqOrigin || secFetchSite) {
            const ct = (headerValue(req, "content-type") ?? "").trim().toLowerCase();
            const mediaType = ct.split(";", 1)[0]?.trim() ?? "";
            if (mediaType !== "application/json") {
                res.writeHead(415, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: "browser management mutations require content-type: application/json" }));
                return;
            }
        }
    }
    if (req.method === "GET" && req.url === "/__bili/stats") return sendStats(res);
    if (req.method === "GET" && req.url?.startsWith("/__bili/cache-report")) return sendCacheReport(res, req.url);
    if (req.method === "GET" && req.url?.startsWith("/__bili/session-report")) return sendSessionReport(res, req.url);
    if (req.method === "GET" && req.url === "/__bili/status") return sendStatus(res, opts, typeof req.headers.host === "string" ? req.headers.host : undefined, ctx.bootConfigSnapshot);
    if (req.method === "GET" && req.url === "/__bili/overview") return sendOverview(res, opts, typeof req.headers.host === "string" ? req.headers.host : undefined, ctx.bootConfigSnapshot);
    // #5146: per-host upstream health (alerts + open circuits) for DSH's frame-level
    // banner — loopback-gated like every other /__bili/* route above. The DSH
    // renderer polls this CROSS-ORIGIN from its own web port, so echo the
    // requesting origin as ACAO exactly like the /__bili/ shell and
    // /__bili/plugin/status do: only origins the trusted-origin gate admitted
    // reach this line, and the payload is a bounded in-memory snapshot.
    if (req.method === "GET" && req.url === "/__bili/upstreams") {
        const reqOrigin = req.headers.origin;
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (typeof reqOrigin === "string" && reqOrigin.length > 0) headers["access-control-allow-origin"] = reqOrigin;
        res.writeHead(200, headers);
        res.end(JSON.stringify(getUpstreamHealthReport()));
        return;
    }
    if (req.method === "GET" && (req.url === "/__bili/sessions" || req.url?.startsWith("/__bili/sessions?"))) return sendWebSessions(res, req);
    if (req.method === "GET" && req.url?.startsWith("/__bili/logs")) return sendWebLogs(res, req);
    if (req.method === "GET" && req.url?.startsWith("/__bili/diagnostics")) return await sendDiagnostics(res, req.url);
    const detailPathname = req.url ? req.url.split("?", 1)[0] : "";
    if (req.method === "GET" && detailPathname.startsWith("/__bili/sessions/") && detailPathname.endsWith("/detail")) return sendWebSessionDetail(res, req.url!);
    // #4173: compact fold-edge feed for the live tree thumbnail (5s client poll).
    if (req.method === "GET" && req.url?.startsWith("/__bili/sessions/") && req.url.endsWith("/tree")) return sendWebSessionTree(res, req.url);
    // #3917: one block's original text for the 压缩结构 tree — lazy per click, so
    // the detail payload never carries whole originals.
    if (req.method === "GET" && req.url !== undefined && isBlockContentPath(req.url)) return sendWebBlockContent(res, req.url);
    // #3917: one folded message's text, addressed by its mNNNNN ref — the leaf
    // rows of the tier tree fetch their bytes one click at a time.
    if (req.method === "GET" && req.url !== undefined && isSessionMessagePath(req.url)) return sendWebSessionMessage(res, req.url);
    if (req.method === "GET" && req.url === "/") {
        // Browser visits root → redirect to the web UI. curl / health probes
        // (Accept: */* or no Accept) still get the JSON health check so
        // existing scripts and Docker-style health probes keep working.
        const accept = req.headers.accept ?? "";
        if (accept.includes("text/html")) {
            res.writeHead(302, { location: "/__bili/" });
            res.end();
            return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, upstream: opts.upstream }));
        return;
    }
    // #3536/#4830: browsers probing the proxy origin for a favicon (the dsh
    // desktop settings panel frames /__bili/ and the frame fires GET
    // /favicon.ico at the ORIGIN ROOT) must be answered locally — falling
    // through to the relay rewrites the host onto the configured upstream,
    // burning a request there and logging timeouts for a static asset no model
    // client ever asks for. The panel page declares the bundled icon (page.ts)
    // so well-behaved browsers fetch it once and cache it; this route is what
    // serves those bytes (plus the backstop for probes that skip the page).
    if (req.method === "GET" && req.url?.split("?", 2)[0] === "/favicon.ico") {
        res.writeHead(200, { "content-type": "image/x-icon", "cache-control": "no-cache" });
        res.end(Buffer.from(FAVICON_ICO_BASE64, "base64"));
        return;
    }
    if (req.method === "GET" && req.url === "/__bili/health") {
        // #2941: 503 while registration is still pending — every consumer
        // (launcher spawn-wait, attach discovery, host-native respawn) keys on
        // HTTP ok, so one gate covers all of them; pre-boot the instance is
        // bound but not yet findable by name.
        if (!ctx.bootReady()) {
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, reason: "starting" }));
            return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        // #1322: watchdog state is part of the health contract — attachers and
        // operators can see whether this proxy dies with its sessions (armed)
        // or outlives them all (daemon squatting a stable port).
        const aux = auxProxyShot(opts);
        const reloadState = getConfigReloadState(opts, ctx.bootConfigSnapshot);
        res.end(JSON.stringify({ ok: true, upstream: opts.upstream, version: VERSION, commit: getBuildCommit(), instanceId, pid: process.pid, startedAt: instanceStartedAt, lastConfigReloadedAt: reloadState.lastConfigReloadedAt, configRestartRequired: reloadState.configRestartRequired, configEpoch: reloadState.loadedConfigEpoch, auxProxy: aux.proxy, auxProxySource: aux.source, watchdog: { armed: initialWatcherPid !== null, parentPid: initialWatcherPid ?? undefined, watchers: [...proxyWatchers] } }));
        return;
    }
    if (req.method === "GET" && req.url === "/__bili/dashboard-health") {
        const store = getStore();
        const storageDisk = cachedStorageDiskSummary(store);
        const storageWire = storageStatusWire();
        const reloadState = getConfigReloadState(opts, ctx.bootConfigSnapshot);
        const fileCfg = loadConfigFile();
        const agOrigin = normalizeUpstreamOrigin(opts.upstream) ?? "https://daily-cloudcode-pa.googleapis.com";
        const agProvEntry = fileCfg.providers?.[agOrigin] as { compress?: typeof fileCfg.compress } | undefined;
        const agProvCompress = agProvEntry?.compress;
        const topCompress = fileCfg.compress;
        const effSnip = agProvCompress?.batchPrune?.snipEnabled ?? topCompress?.batchPrune?.snipEnabled ?? false;
        const effRedact = agProvCompress?.ingestClean?.redactSecrets ?? topCompress?.ingestClean?.redactSecrets ?? false;
        const effAudit = agProvCompress?.compressAudit?.enabled ?? topCompress?.compressAudit?.enabled ?? false;
        const effCcrExemptErrors = agProvCompress?.ccr?.exemptErrors ?? topCompress?.ccr?.exemptErrors ?? false;
        const effMaxContext = agProvCompress?.maxContextLimit ?? topCompress?.maxContextLimit ?? "75%";
        const effNudgeGrowth = agProvCompress?.nudgeGrowthTokens ?? topCompress?.nudgeGrowthTokens ?? null;
        const gcCfg = gcConfigFromEnv();
        const observedModels = await listObservedSessionModels();
        const seenModels = new Map<string, string | undefined>();
        for (const s of observedModels) {
            if (!s.model || seenModels.has(s.model)) continue;
            let host: string | undefined;
            if (s.upstreamOrigin) {
                try { host = new URL(s.upstreamOrigin).host; } catch { host = undefined; }
            }
            seenModels.set(s.model, host);
        }
        const unpricedModels: string[] = [];
        for (const [m, h] of seenModels) {
            if (!resolveBillingPrice(m, h)) unpricedModels.push(m);
        }
        const conflicts = summarizeConflicts(listSessions());
        const logStats = logLevelStats();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
            ok: true,
            version: VERSION,
            commit: getBuildCommit(),
            pid: process.pid,
            startedAt: instanceStartedAt,
            lastConfigReloadedAt: reloadState.lastConfigReloadedAt,
            configRestartRequired: reloadState.configRestartRequired,
            uptimeSec: Math.max(0, Math.floor((Date.now() - instanceStartedAt) / 1000)),
            upstream: opts.upstream,
            configPath: maskPathsForPublish(path.normalize(configFile())),
            storage: storageDisk ? { ...storageDisk, dbPath: maskPathsForPublish(path.normalize(storageDisk.dbPath)) } : null,
            pricing: {
                totalModels: seenModels.size,
                unpricedCount: unpricedModels.length,
                unpricedModels,
            },
            antigravity: {
                providerOrigin: agOrigin,
                snipEnabled: effSnip,
                redactSecrets: effRedact,
                compressAuditEnabled: effAudit,
                ccrExemptErrors: effCcrExemptErrors,
                maxContextLimit: effMaxContext,
                nudgeGrowthTokens: effNudgeGrowth,
                sessionGcEnabled: gcCfg.enabled,
                sessionGcMaxAgeDays: Math.round(gcCfg.maxAgeMs / 86_400_000),
            },
            diagnostics: {
                warnCount: logStats.warnCount,
                errorCount: logStats.errorCount,
                lastErrorAt: logStats.lastErrorAt,
                activeConflicts: conflicts.active,
                splitBrainCount: storageWire.splitBrain !== null ? 1 : 0,
                lastBackupPath: storageWire.backup?.lastPath ? maskPathsForPublish(path.normalize(storageWire.backup.lastPath)) : null,
                lastBackupBytes: storageWire.backup?.lastBytes ?? null,
            },
            safetyMonitor: getSafetyMonitorSummary(),
        }));
        return;
    }
    // Web config UI (served as HTML, separate from the JSON health check above).
    // #2321: the bare path also tolerates a query (?embed=1&lang=…) — the dsh
    // settings panel frames exactly this route. Every /__bili/ URL already
    // passed the loopback/trusted-origin/tunnel gates above, so nothing opens.
    if (req.method === "GET" && req.url !== undefined && (req.url === "/__bili/" || req.url.startsWith("/__bili/?"))) {
        const u = new URL(req.url, "http://localhost");
        const origin = `http://${opts.host === "0.0.0.0" ? "localhost" : opts.host}:${opts.port}`;
        // #2559: embedding hosts pin the face's palette explicitly (?theme=
        // light|dark) because app-level host themes are invisible to the
        // framed document's prefers-color-scheme.
        const rawTheme = u.searchParams.get("theme");
        const theme = rawTheme === "light" || rawTheme === "dark" ? rawTheme : undefined;
        const headers: Record<string, string> = {
            "content-type": "text/html; charset=utf-8",
            // The entire client bundle ships INLINE in this one document, so
            // without a cache directive the browser's HEURISTIC caching can pin
            // a stale build across a proxy upgrade — the user keeps loading the
            // old UI long after the server moved on (seen live: a fresh deploy
            // of new web features stayed invisible until a hard refresh).
            // Revalidating every load is fine: the shell is stateless HTML.
            "cache-control": "no-cache",
        };
        // #3xxx: the dsh settings pane's #3100 pre-flight fetches this route
        // CROSS-ORIGIN (dsh web serves the page on its own port, the proxy on
        // another — both loopback names, so isTrustedAdminOrigin above accepts
        // the request; the dsh DESKTOP app renders the pane from the custom
        // scheme origin dsh-app://app, which the gate also accepts), but a cors-mode fetch is only readable when the
        // response carries access-control-allow-origin. Without it the probe
        // rejects in the browser, the verdict never lands, and the pane stays
        // on "connecting to the bili proxy…" forever (model proxying and the
        // iframe itself keep working — only the probe is blocked). Echo the
        // requesting origin: this route serves a static HTML shell, no state,
        // and only origins the trusted-origin gate already admitted reach it.
        const reqOrigin = req.headers.origin;
        if (typeof reqOrigin === "string" && reqOrigin.length > 0) headers["access-control-allow-origin"] = reqOrigin;
        res.writeHead(200, headers);
        res.end(renderUI(origin, { embed: u.searchParams.get("embed") === "1", theme }));
        return;
    }
    if (req.method === "GET" && req.url === "/__bili/config") return handleConfigGet(res);
    // #4899: pricing editor data — resolved per-model prices (user overrides >
    // models.dev snapshot) for the panel's billing settings card. Read-only.
    if (req.method === "GET" && req.url === "/__bili/pricing") return handlePricingGet(res);
    if (req.method === "PUT" && req.url === "/__bili/config") {
        // Ensure boot baseline is captured before handleConfigPut writes the file.
        const reloadState = getConfigReloadState(opts, ctx.bootConfigSnapshot);
        return handleConfigPut(req, res, () => {
            applyHotReloadedOptions(opts, log, reloadState, "web config");
        }, opts.port);
    }
    if (req.method === "POST" && req.url === "/__bili/config/reload") {
        return handleConfigReload(opts, res, log, getConfigReloadState(opts, ctx.bootConfigSnapshot));
    }
    // #2102: wipe the diagnostic conflict ledgers (global, or one session via
    // ?session=<id>). Loopback + trusted-origin gated like every /__bili/ path.
    if (req.method === "POST" && req.url?.startsWith("/__bili/conflicts/clear")) return handleConflictsClear(req.url, res, log);
    // #3923/#3959: dismiss the surfaced split-brain notice (body {"sessionId": string}).
    if (req.method === "POST" && req.url === "/__bili/storage/split-brain/ack") return handleSplitBrainAck(req, res, log);
    if (req.method === "GET" && req.url === "/__bili/upstream") {
        const target = opts.upstream;
        const decision = resolveProxyDecision(opts.routes, opts.proxy, target, opts.proxyFallback);
        const connection = getUpstreamConnectionStatus();
        const connectionMatchesTarget = (() => {
            if (!connection.url) return false;
            try { return new URL(connection.url).origin === new URL(target).origin; } catch { return false; }
        })();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
            target,
            proxy: decision.proxy ?? null,
            source: decision.source,
            mode: opts.proxyMode ?? "auto",
            autoConfigUrl: decision.autoConfigUrl ?? null,
            connected: connectionMatchesTarget ? connection.connected : undefined,
            error: connectionMatchesTarget ? connection.error : undefined,
            checkedAt: connectionMatchesTarget ? connection.checkedAt : undefined,
            connectionUrl: connection.url,
            connectionProxy: connection.proxy,
        }));
        return;
    }
    if (req.method === "POST" && req.url === "/__bili/upstream/test") {
        const target = opts.upstream;
        const targetUrl = new URL(target).origin;
        // Keep the whole decision: #2809's skippedProxy diagnostic rides on it.
        const decision = resolveProxyDecision(opts.routes, opts.proxy, target, opts.proxyFallback);
        const proxyUrl = decision.proxy;
        try {
            const result = await fetchWithTimeout(targetUrl, {
                method: "HEAD",
                redirect: "follow",
                ...(proxyUrl ? { dispatcher: proxyDispatcher(proxyUrl, 15_000) } : {}),
            }, 15_000);
            result.clearTimer();
            recordUpstreamConnection(targetUrl, proxyUrl);
            // #1682: a successful probe clears active alerts for this host so
            // the banner reflects the fix immediately, without waiting for traffic.
            clearUpstreamAlertsForHost(targetUrl);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, status: result.response.status, target: targetUrl, proxy: proxyUrl ?? null }));
        } catch (error) {
            // #1682: probe failures deliberately do NOT feed the alert table —
            // they are user-initiated diagnostics, not live-traffic evidence.
            recordUpstreamConnection(targetUrl, proxyUrl, error, decision.skippedProxy);
            res.writeHead(502, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: formatUpstreamError(error, targetUrl, proxyUrl, decision.skippedProxy) }));
        }
        return;
    }

    if (req.method === "POST" && req.url === "/__bili/watcher") {
        // #7: an ATTACHING claude session registers its host pid so the shared
        // proxy outlives the first spawner's exit. Only proxies started in
        // parent-watch mode (BILI_PARENT_PID) take watchers — daemons stay
        // daemons, and a rejected registration leaves behavior unchanged.
        try {
            const body = await readBody(req);
            // #3544: hb:true opts the registration into heartbeat liveness —
            // the watchdog may then age the pid out on SILENCE even while its
            // number still exists (recycled). Absent/false keeps legacy
            // kill-0-only semantics for old hosts.
            const parsed = JSON.parse(body.toString("utf8")) as { pid?: unknown; hb?: unknown };
            const pid = parsed.pid;
            if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "expected { pid: <integer>, hb?: true }" }));
            } else if (initialWatcherPid === null) {
                res.writeHead(409, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "watchdog not armed (no parent pid) — this proxy does not take watchers" }));
            } else {
                proxyWatchers.add(pid);
                if (parsed.hb === true) watcherLastSeen?.set(pid, Date.now());
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: true, watchers: proxyWatchers.size }));
            }
            return;
        } catch (err) {
            res.writeHead(err instanceof BodyTooLargeError ? 413 : 400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: String(err) }));
            return;
        }
    }
    // #3544: supervised drain+exit for stale-proxy rotation. A NEWER generation
    // of the same lane asks a strictly-older resident to run its graceful
    // shutdown path (session flush + registry cleanup + port release), then
    // binds the freed port itself. Loopback-gated like every /__bili/ route;
    // the response is immediate — exit completes asynchronously (≤10s backstop).
    if (req.method === "POST" && req.url === "/__bili/shutdown") {
        ctx.requestShutdown?.("rotation-requested (#3544)");
        log("info", `[admin] POST /__bili/shutdown — graceful shutdown requested`);
        res.writeHead(202, { "content-type": "application/json", "connection": "close" });
        res.end(JSON.stringify({ ok: true }));
        return;
    }
    // #3901/#3463: unified-storage GC — age-sweep archive + zero-ref
    // collection + optional vacuum. Loopback-gated like every /__bili/
    // route; 501 in legacy mode (same discipline as /__bili/replicas).
    // #3901 review: the documented form is `?vacuum=full` (upstream docs/configuration.md /
    // issue spec), but exact-match routing dropped any query string — accept
    // both, query wins over body.
    if (req.method === "POST" && (req.url === "/__bili/storage/gc" || req.url?.startsWith("/__bili/storage/gc?"))) {
        try {
            const rawBody = (await readBody(req)).toString("utf8").trim();
            const parsed = (rawBody === "" ? {} : JSON.parse(rawBody)) as { archiveAfterDays?: unknown; maxAgeDaysWithBlocks?: unknown; vacuum?: unknown; mode?: unknown };
            const store = getStore();
            if (!store.replicasAvailable()) {
                writeAdminJson(res, 501, { ok: false, error: "storage gc requires the unified store — start this instance with BILI_STORAGE_UNIFIED=shadow|full (or storage.unified in the config file)" });
                return;
            }
            if (parsed.mode === "safe") {
                await runWithStorageMaintLock(res, async () => {
                    const before = cachedStorageDiskSummary(store, true);
                    const maxAgeDays = typeof parsed.archiveAfterDays === "number" && Number.isFinite(parsed.archiveAfterDays) && parsed.archiveAfterDays > 0 ? parsed.archiveAfterDays : undefined;
                    const maxAgeDaysWithBlocks = parsed.maxAgeDaysWithBlocks === null || parsed.maxAgeDaysWithBlocks === 0
                        ? null
                        : typeof parsed.maxAgeDaysWithBlocks === "number" && Number.isFinite(parsed.maxAgeDaysWithBlocks) && Math.floor(parsed.maxAgeDaysWithBlocks) >= 1
                            ? Math.floor(parsed.maxAgeDaysWithBlocks)
                            : null;
                    const gcRes = await gcSessionFiles({ forceEnabled: true, allowDuringStorageMaint: true, maxAgeDays, maxAgeDaysWithBlocks });
                    invalidateSessionWebCache();
                    const after = cachedStorageDiskSummary(store, true);
                    invalidateStorageDiskSummaryCache();
                    log("info", `[admin] POST /__bili/storage/gc (mode=safe) — removed=${gcRes.removed} unified=${gcRes.unifiedRemoved} zeroRef=${gcRes.zeroRefDeleted}`);
                    writeAdminJson(res, 200, { ok: true, mode: "safe", removedSessions: gcRes.removed, unifiedRemoved: gcRes.unifiedRemoved, zeroRefDeleted: gcRes.zeroRefDeleted, bytesBefore: before?.totalBytes ?? null, bytesAfter: after?.totalBytes ?? null });
                });
                return;
            }
            const qVacuum = (() => { try { return new URL(req.url!, "http://localhost").searchParams.get("vacuum"); } catch { return null; } })();
            const vacuum = qVacuum === "full" || qVacuum === "incremental" ? qVacuum : parsed.vacuum === "full" ? "full" : parsed.vacuum === "incremental" ? "incremental" : undefined;
            if (vacuum === "full") {
                if (rejectFullVacuumIfInFlight(res)) return;
                const writer = store.unifiedActiveWriter();
                if (writer !== null) {
                    writeAdminJson(res, 409, { ok: false, error: `another process (pid ${writer}) is actively writing index.db — full VACUUM holds the exclusive write lock across the whole rewrite; stop the other process first or use ?vacuum=incremental`, writerPid: writer });
                    return;
                }
            }
            await runWithStorageMaintLock(res, () => {
                const archivedIds: string[] = [];
                const excludeSessionIds = new Set(listSessions().filter((s) => s.inFlight > 0 || store.hasPending(s.id)).map((s) => s.id));
                const result = store.unifiedGc({
                    archiveAfterDays: typeof parsed.archiveAfterDays === "number" && Number.isFinite(parsed.archiveAfterDays) && parsed.archiveAfterDays >= 0 ? parsed.archiveAfterDays : undefined,
                    vacuum,
                    excludeSessionIds,
                    onArchived: (id) => archivedIds.push(id),
                });
                if (!result) {
                    writeAdminJson(res, 503, { ok: false, error: "unified store unavailable mid-call" });
                    return;
                }
                for (const id of archivedIds) {
                    store.cancelPendingSave(id);
                    dropSessionForGc(id);
                    invalidateSessionWebCache(id);
                }
                if (archivedIds.length > 0) invalidateSessionWebCache();
                invalidateStorageDiskSummaryCache();
                log("info", `[admin] POST /__bili/storage/gc — archived=${result.archived} contentRowsDeleted=${result.contentRowsDeleted} vacuum=${vacuum ?? "none"}`);
                writeAdminJson(res, 200, { ok: true, ...result });
            });
            return;
        } catch (err) {
            writeAdminJson(res, err instanceof BodyTooLargeError ? 413 : 400, { ok: false, error: String(err) });
            return;
        }
    }
    if (req.method === "POST" && (req.url === "/__bili/storage/backup" || req.url?.startsWith("/__bili/storage/backup?"))) {
        // #4175: online consistent snapshot of the unified store (VACUUM
        // INTO — sqlite only, never blocks WAL writers).
        try {
            const rawBody = (await readBody(req)).toString("utf8").trim();
            const parsed = (rawBody === "" ? {} : JSON.parse(rawBody)) as { dst?: unknown; keep?: unknown };
            const store = getStore();
            if (!store.replicasAvailable()) {
                writeAdminJson(res, 501, { ok: false, error: "storage backup requires the unified store — start this instance with BILI_STORAGE_UNIFIED=shadow|full (or storage.unified in the config file)" });
                return;
            }
            const qKeep = (() => { try { return new URL(req.url!, "http://localhost").searchParams.get("keep"); } catch { return null; } })();
            const keepParsed = parseOptionalPositiveInt(qKeep, parsed.keep);
            if (!keepParsed.ok) {
                writeAdminJson(res, 400, { ok: false, error: `invalid keep "${String(keepParsed.raw)}" (expected integer >= 1)` });
                return;
            }
            const keep = keepParsed.value;
            const dst = typeof parsed.dst === "string" && parsed.dst.length > 0 ? parsed.dst : undefined;
            await runWithStorageMaintLock(res, async () => {
                const result = await store.unifiedBackupAsync(dst, keep !== undefined ? { keep } : undefined);
                if (result.ok) invalidateStorageDiskSummaryCache();
                log("info", `[admin] POST /__bili/storage/backup — ok=${result.ok} path=${result.path ?? "-"} bytes=${result.bytes ?? 0}${keep !== undefined ? ` keep=${keep}` : ""}`);
                writeAdminJson(res, result.ok ? 200 : 409, result);
            });
            return;
        } catch (err) {
            writeAdminJson(res, err instanceof BodyTooLargeError ? 413 : 400, { ok: false, error: String(err) });
            return;
        }
    }
    if (req.method === "POST" && (req.url === "/__bili/storage/compact" || req.url?.startsWith("/__bili/storage/compact?"))) {
        try {
            const rawBody = (await readBody(req)).toString("utf8").trim();
            const parsed = (rawBody === "" ? {} : JSON.parse(rawBody)) as { vacuum?: unknown; batchSize?: unknown; keepBackups?: unknown; keep?: unknown };
            const store = getStore();
            if (!store.replicasAvailable()) {
                writeAdminJson(res, 501, { ok: false, error: "storage compact requires the unified store" });
                return;
            }
            const sp = (() => { try { return new URL(req.url!, "http://localhost").searchParams; } catch { return null; } })();
            const qVacuum = sp?.get("vacuum") ?? null;
            const vRaw = qVacuum ?? parsed.vacuum;
            let vacuum: "full" | "incremental" | "none" = "none";
            if (vRaw !== undefined && vRaw !== null && vRaw !== "") {
                if (vRaw !== "full" && vRaw !== "incremental" && vRaw !== "none") {
                    writeAdminJson(res, 400, { ok: false, error: `invalid vacuum mode "${String(vRaw)}" (expected full|incremental|none)` });
                    return;
                }
                vacuum = vRaw;
            }
            const qKeepBackups = (sp?.get("keepBackups")?.trim() || "") || (sp?.get("keep")?.trim() || "");
            const keepParsed = parseOptionalPositiveInt(qKeepBackups || null, parsed.keepBackups ?? parsed.keep);
            if (!keepParsed.ok) {
                writeAdminJson(res, 400, { ok: false, error: `invalid keepBackups "${String(keepParsed.raw)}" (expected integer >= 1)` });
                return;
            }
            const keepBackups = keepParsed.value;
            const batchSize = typeof parsed.batchSize === "number" && Number.isFinite(parsed.batchSize) ? parsed.batchSize : undefined;
            if (vacuum === "full" && rejectFullVacuumIfInFlight(res)) return;
            await runWithStorageMaintLock(res, async () => {
                const out = await store.unifiedCompactAsync({ vacuum, batchSize, keepBackups, canFullVacuum: () => totalInFlight() === 0 });
                invalidateStorageDiskSummaryCache();
                if (!out.ok) {
                    const status = out.conflictPid !== undefined || out.inProgress === true ? 409 : 500;
                    writeAdminJson(res, status, { ok: false, error: out.error ?? "compact failed", writerPid: out.conflictPid, inProgress: out.inProgress === true ? true : undefined, backupPath: out.backupPath });
                    return;
                }
                const r = out.result!;
                log("info", `[admin] POST /__bili/storage/compact — content=${r.contentCompressed} blocks=${r.blocksCompressed} zeroRef=${r.zeroRefDeleted}${r.egDebugDeleted ? ` egDebug=${r.egDebugDeleted}` : ""}${r.egressUsageDeleted ? ` egressUsage=${r.egressUsageDeleted}` : ""} vacuum=${r.vacuumed} (${r.bytesBefore} -> ${r.bytesAfter})`);
                writeAdminJson(res, 200, { ok: true, backupPath: out.backupPath ?? null, backupBytes: out.backupBytes ?? null, ...r });
            });
            return;
        } catch (err) {
            writeAdminJson(res, err instanceof BodyTooLargeError ? 413 : 400, { ok: false, error: String(err) });
            return;
        }
    }
    if (req.method === "POST" && req.url === "/__bili/storage/restore") {
        try {
            const parsed = JSON.parse((await readBody(req)).toString("utf8")) as { sessionId?: unknown; archiveDir?: unknown };
            if (typeof parsed.sessionId !== "string" || !parsed.sessionId) {
                writeAdminJson(res, 400, { ok: false, error: "expected { sessionId: string, archiveDir?: string }" });
                return;
            }
            const sessionId = parsed.sessionId;
            const store = getStore();
            if (!store.replicasAvailable()) {
                writeAdminJson(res, 501, { ok: false, error: "restore requires the unified store" });
                return;
            }
            const live = peekSession(sessionId);
            if ((live && live.inFlight > 0) || store.hasPending(sessionId)) {
                writeAdminJson(res, 409, { ok: false, error: `session ${sessionId} has an active request or pending disk flush; retry once idle` });
                return;
            }
            await runWithStorageMaintLock(res, () => {
                const result = store.unifiedRestoreArchived(sessionId, typeof parsed.archiveDir === "string" && parsed.archiveDir ? parsed.archiveDir : undefined);
                if (result?.ok) {
                    store.cancelPendingSave(sessionId);
                    dropSessionForGc(sessionId);
                    invalidateSessionWebCache(sessionId);
                    invalidateStorageDiskSummaryCache();
                }
                log("info", `[admin] POST /__bili/storage/restore ${sessionId} → ${JSON.stringify(result)}`);
                writeAdminJson(res, result?.ok ? 200 : result?.reason?.includes("in progress") ? 409 : 404, { ok: result?.ok === true, error: result?.reason ?? (result ? undefined : "unified store unavailable") });
            });
            return;
        } catch (err) {
            res.writeHead(err instanceof BodyTooLargeError ? 413 : 400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: String(err) }));
            return;
        }
    }
    if (req.method === "GET" && req.url === "/__bili/memory") return await sendMemoryReport(res);
    if (isAdminPath) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "not_found", message: "no such management endpoint", version: VERSION, commit: getBuildCommit() } }));
        return;
    }
}

function handleConfigReload(opts: ProxyOptions, res: http.ServerResponse, log: (level: string, msg: string) => void, reloadState: ConfigReloadState): void {
    // Hot-reload config from disk into the running process via the single
    // shared applyHotReloadedOptions sink (identical field set to PUT /__bili/config).
    let routeNames: string[];
    try {
        ({ routeNames } = applyHotReloadedOptions(opts, log, reloadState, "config reload"));
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log("warn", `[acp-web] config reload rejected: ${message}`);
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: message }));
        return;
    }
    log("info", `[acp-web] routes hot-reloaded (${routeNames.length} providers): ${routeNames.join(", ") || "(none)"}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
        ok: true,
        count: routeNames.length,
        routes: routeNames,
        lastConfigReloadedAt: reloadState.lastConfigReloadedAt,
        configRestartRequired: reloadState.configRestartRequired,
        configEpoch: reloadState.loadedConfigEpoch,
    }));
}

async function sendCacheReport(res: http.ServerResponse, url: string): Promise<void> {
    const sessionParam = new URL(url, "http://localhost").searchParams.get("session");
    let sessions = listSessions();
    if (sessionParam !== null) {
        const liveHit = sessions.find((s) => s.id === sessionParam);
        if (liveHit) {
            sessions = [liveHit];
        } else {
            const cold = await loadSessionById(sessionParam);
            if (!cold) {
                res.writeHead(404, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: `unknown session: ${sessionParam}` }));
                return;
            }
            sessions = [cold.session];
        }
    } else {
        sessions = sessions.slice().sort((a, b) => b.lastSeen - a.lastSeen);
    }
    res.writeHead(200, { "content-type": "application/json" });
    // Same markdown the acp_cache MCP tool emits (handleAcpCache = formatCacheReport),
    // so web copy/download matches /acp-cache output exactly.
    res.end(JSON.stringify({ reports: sessions.map((s) => ({ id: s.id, report: handleAcpCache(s, { detail: "full" }).text })) }, null, 2));
}

// #2102: wipe diagnostic conflict ledgers — global, or one session via ?session=<id>.
// Gated by the /__bili/* admin gate above (loopback + trusted origin only);
// wiping loses no conversation data, only the evidence notes (#1206 design).
function handleConflictsClear(url: string, res: http.ServerResponse, log: (level: string, msg: string) => void): void {
    const rawSessionId = new URL(url, "http://localhost").searchParams.get("session");
    const targetId = rawSessionId || undefined;
    const sessions = listSessions();
    const inMemory = targetId !== undefined && sessions.some((s) => s.id === targetId);
    const liveClearedIds = new Set<string>(
        sessions
            .filter((s) => (targetId === undefined || s.id === targetId) && conflictEventsOf(s).length > 0)
            .map((s) => s.id),
    );
    const liveCleared = clearConflictEvents(sessions, targetId);
    const persistedCleared = getStore().clearPersistedConflictEvents(targetId);
    if (targetId !== undefined && !inMemory && !persistedCleared.found) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `unknown session: ${targetId}` }, null, 2));
        return;
    }
    let totalEvents = liveCleared.events;
    let totalSessions = liveCleared.sessions;
    for (const [sid, count] of Object.entries(persistedCleared.clearedById)) {
        if (liveClearedIds.has(sid)) continue;
        totalEvents += count;
        totalSessions += 1;
    }
    const cleared = { events: totalEvents, sessions: totalSessions };
    log("info", `[conflict] ledger cleared via web UI: ${cleared.events} event(s) across ${cleared.sessions} session(s)${targetId ? ` (session ${targetId})` : ""}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, cleared }, null, 2));
}

// #3923/#3959: dismiss the surfaced split-brain notice (body {"sessionId": string}).
async function handleSplitBrainAck(req: http.IncomingMessage, res: http.ServerResponse, log: (level: string, msg: string) => void): Promise<void> {
    let sessionId = "";
    try {
        const doc: unknown = JSON.parse((await readBody(req)).toString("utf8"));
        if (doc && typeof doc === "object" && typeof (doc as { sessionId?: unknown })["sessionId"] === "string") sessionId = (doc as { sessionId: string })["sessionId"];
    } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: 'expected JSON body {"sessionId": "<session id>"}' }, null, 2));
        return;
    }
    if (!ackSplitBrainContest(sessionId)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `no surfaced split-brain entry for session: ${sessionId}` }, null, 2));
        return;
    }
    // #4626: full id — .slice(0, 8) of "session-…" renders literally "session-"
    log("info", `[storage] split-brain notice for session ${sessionId} acknowledged via web UI`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }, null, 2));
}


/** GET /__bili/memory — resident-pool diagnostics (#R3): process numbers plus
 * the per-session resident breakdown (lastMessages / pluginSnapshot /
 * blockContents / contentStore / state / other). Read-only, loopback-gated
 * with the rest of /__bili. Top 25 sessions by bytes. */
async function sendMemoryReport(res: http.ServerResponse): Promise<void> {
    let peakRssBytes: number | null = null;
    try {
        const m = fs.readFileSync("/proc/self/status", "utf8").match(/VmHWM:\s+(\d+) kB/);
        if (m) peakRssBytes = Number(m[1]) * 1024;
    } catch {
        try {
            const maxRss = process.resourceUsage().maxRSS;
            if (typeof maxRss === "number" && Number.isFinite(maxRss) && maxRss > 0) peakRssBytes = maxRss * 1024;
        } catch { /* unavailable */ }
    }
    const mu = process.memoryUsage();
    const report = memoryReport();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
        ok: true,
        process: { rssBytes: mu.rss, heapUsedBytes: mu.heapUsed, heapTotalBytes: mu.heapTotal, externalBytes: mu.external, peakRssBytes },
        pool: report.pool,
        replay: report.replay,
        breakdown: report.breakdown,
        sessions: report.sessions.slice(0, 25),
    }, null, 2));
}


function sendStats(res: http.ServerResponse): void {
    const all = listSessions();
    const sessions = all.map((s) => {
        const sw = readModelSwitchStats(s);
        const ks = readKeySwitchStats(s);
        const ps = readPromptSwitchStats(s);
        const js = readProjSwitchStats(s);
        return {
            id: s.id,
            protocol: s.meta.protocol,
            upstream: s.meta.upstreamOrigin,
            label: s.meta.label,
            title: s.meta.hostTitle ?? s.meta.title,
            requests: s.stats.requests,
            contextTokens: s.stats.contextTokens,
            contextTokensSource: s.stats.contextTokensSource,
            inputTokens: s.stats.inputTokens,
            cachedTokens: s.stats.cachedTokens,
            outputTokens: s.stats.outputTokens,
            cacheSamples: s.stats.cacheSamples,
            cacheHitPct: s.stats.cacheSamples > 0 && s.stats.inputTokens > 0 ? Math.round(s.stats.cachedTokens / s.stats.inputTokens * 100) : null,
            lastModel: typeof s.metadata.lastModel === "string" ? s.metadata.lastModel : undefined,
            modelSwitches: sw?.count ?? 0,
            switchMissedTokens: sw?.missedTokens ?? 0,
            keySwitches: ks?.count ?? 0,
            keySwitchMissedTokens: ks?.missedTokens ?? 0,
            promptSwitches: ps?.count ?? 0,
            promptSwitchMissedTokens: ps?.missedTokens ?? 0,
            projSwitches: js?.count ?? 0,
            projSwitchMissedTokens: js?.missedTokens ?? 0,
            // #3671 direction 4: decompress usage — the model side already sees
            // this via acp_status RETRIEVAL QUALITY (#1336); humans never did.
            // `blocks` (same definition as the web list) is the fold-count
            // denominator so the restore:fold ratio is computable from one endpoint.
            wholeBlockRestores: s.stats.wholeBlockRestores ?? 0,
            wholeBlockRestoresPreciseAvailable: s.stats.wholeBlockRestoresPreciseAvailable ?? 0,
            rangeRestores: s.stats.rangeRestores,
            blocks: s.state.blocks.length,
            // #901: window credibility — trusted (configured/registry) window vs the
            // largest input recent successful turns actually got through. A wide gap
            // means the provider overstates its window.
            contextWindow: typeof s.metadata.effectiveContextLimit === "number" ? s.metadata.effectiveContextLimit : undefined,
            lastSeen: new Date(s.lastSeen).toISOString(),
            restored: s.restored === true,
        };
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ sessions, unrecognizedPaths: getUnrecognizedPathStats(), conflicts: summarizeConflicts(all) }, null, 2));
}

async function sendStatus(res: http.ServerResponse, opts: ProxyOptions, laneHost?: string, bootSnapshot?: Record<string, string>): Promise<void> {
    res.writeHead(200, { "content-type": "application/json" });
    const splitWarnings = splitSessionWarnings(listSessions());
    for (const w of splitWarnings) {
        if (!splitWarnedBases.has(w.base)) {
            splitWarnedBases.add(w.base);
            loggerLog("warn", `split-session canary (#2170): conversation ${w.base} has live traffic under multiple session keys (design persona forks are excluded): ${w.sessions.map((s) => `${s.id} (requests=${s.requests})`).join("; ")}. For a non-persona host this is the #2165 failure shape (stolen anchor / never-compressing split) — investigate if unexpected.`);
        }
    }
    res.end(JSON.stringify({ version: VERSION, commit: getBuildCommit(), origin: laneHost ?? null, resolverWedge: getResolverWedgeState(), inFlight: totalInFlight(), splitSessions: splitWarnings, conflicts: summarizeConflicts(listSessions()), passthrough: { enabled: !!opts.passthrough, source: opts.passthroughSource }, alerts: getUpstreamAlerts(), storage: storageStatusWire(), configRestartRequired: getConfigReloadState(opts, bootSnapshot).configRestartRequired }, null, 2));
}

async function sendOverview(res: http.ServerResponse, opts: ProxyOptions, laneHost?: string, bootSnapshot?: Record<string, string>): Promise<void> {
    let overview;
    try {
        overview = await buildOverview();
    } catch (error) {
        loggerLog("error", `[acp-web] overview failed: ${String(error)}`);
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "failed to load session data" }));
        return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
        overview,
        version: VERSION,
        origin: laneHost ?? null,
        commit: getBuildCommit(),
        resolverWedge: getResolverWedgeState(),
        inFlight: totalInFlight(),
        conflicts: summarizeConflicts(listSessions()),
        passthrough: { enabled: !!opts.passthrough, source: opts.passthroughSource },
        alerts: getUpstreamAlerts(),
        storage: storageStatusWire(),
        configRestartRequired: getConfigReloadState(opts, bootSnapshot).configRestartRequired,
    }, null, 2));
}

/** #3040: generic diagnostics report — copyable blob + prefilled GitHub issue
 *  link. Loopback-gated like every other /__bili/* route; never throws. */
async function sendDiagnostics(res: http.ServerResponse, url: string | null): Promise<void> {
    let topic: string | undefined;
    try {
        topic = new URL(url ?? "/__bili/diagnostics", "http://localhost").searchParams.get("topic") ?? undefined;
    } catch {
        topic = undefined;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(await buildDiagnostics(topic), null, 2));
}

/** #1937：携带搜索、协议、客户端、状态或分页参数时，启用服务端筛选分页。
 *  无参数时保留原响应结构，兼容旧界面；每页最多返回 200 条。 */
async function sendWebSessions(res: http.ServerResponse, req: http.IncomingMessage): Promise<void> {
    const u = new URL(req.url ?? "/__bili/sessions", "http://localhost");
    let body: Record<string, unknown>;
    try {
        const paged =
            u.searchParams.has("page") ||
            u.searchParams.has("pageSize") ||
            u.searchParams.has("q") ||
            u.searchParams.has("protocol") ||
            u.searchParams.has("client") ||
            u.searchParams.has("state") ||
            u.searchParams.has("kind");
        if (paged) {
            const rawSize = Number(u.searchParams.get("pageSize"));
            const pageSize = Number.isFinite(rawSize) && rawSize > 0 ? Math.min(Math.floor(rawSize), 200) : 50;
            const rawPage = Number(u.searchParams.get("page"));
            const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
            const rawState = u.searchParams.get("state");
            const state = rawState === "live" || rawState === "history" ? rawState : undefined;
            const rawKind = u.searchParams.get("kind");
            const kind = rawKind === "top" || rawKind === "child" ? rawKind : undefined;
            body = {
                ...(await buildSessionPage({
                    q: u.searchParams.get("q") ?? undefined,
                    protocol: u.searchParams.get("protocol") ?? undefined,
                    client: u.searchParams.get("client") ?? undefined,
                    state,
                    kind,
                    page,
                    pageSize,
                })),
                hiddenEmpty: hiddenEmptyCount(),
            };
        } else {
            const sessions = await buildSessionList();
            body = { sessions, hiddenEmpty: hiddenEmptyCount(), total: sessions.length };
        }
    } catch (error) {
        loggerLog("error", `[acp-web] sessions list failed: ${String(error)}`);
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "failed to load session data" }));
        return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body, null, 2));
}

/** #1426 web UI run-log viewer: tail of the retained logger generations (sealed
 *  history oldest-first, then bili.log), optionally filtered by a
 *  case-insensitive substring (?q=). ?lines= caps the tail at 2000; ?raw=1
 *  streams the same tail as a .txt download. */
async function sendWebLogs(res: http.ServerResponse, req: http.IncomingMessage): Promise<void> {
    const u = new URL(req.url ?? "/__bili/logs", "http://localhost");
    const q = (u.searchParams.get("q") ?? "").trim();
    const rawLevel = (u.searchParams.get("level") ?? "").trim().toLowerCase();
    const level: "warn" | "error" | undefined = rawLevel === "warn" || rawLevel === "error" ? rawLevel : undefined;
    const fullDownload = u.searchParams.get("raw") === "1" && u.searchParams.get("all") === "1";
    let n = Number(u.searchParams.get("lines") ?? "500");
    if (!Number.isFinite(n) || n <= 0) n = 500;
    // The viewer and filtered download are bounded tails. Full exports stream
    // every readable retained row below instead of silently applying a tail cap.
    n = Math.min(Math.floor(n), 2000);
    // Context expansion (ctx=N rows around each hit) and time window (win=Ss
    // around [firstHit, lastHit]) — selection logic lives in web/logs-query.ts
    // (unit-tested streaming selector); win wins over ctx when both are given.
    let ctx = Number(u.searchParams.get("ctx") ?? "0");
    if (!Number.isFinite(ctx) || ctx < 0) ctx = 0;
    ctx = Math.min(Math.floor(ctx), 50);
    let win = Number(u.searchParams.get("win") ?? "0");
    if (!Number.isFinite(win) || win < 0) win = 0;
    win = Math.min(Math.floor(win), 3600);
    const logFile = getLogPath() ?? defaultLogFile();
    // ONE enumeration shared with every other default reader: the active file
    // plus every immutable sealed generation, oldest first.
    const existing = logGenerations(logFile).map((g) => g.path);
    const unreadable: string[] = [];
    const onReadError = (file: string, error: NodeJS.ErrnoException): void => {
        unreadable.push(file);
        process.stderr.write(`[logs] cannot read ${file}: ${error.code ?? error.message}\n`);
    };
    if (fullDownload) {
        // Probe the first complete line before sending headers, using the same
        // reader and cleanup path. Later rotation/read failures abort the body;
        // this is a best-effort traversal, never a stable snapshot.
        const readable: string[] = [];
        for (const file of existing) {
            let opened = true;
            for await (const _line of readLogFileLines(file, {
                onError: (failed, error) => { opened = false; onReadError(failed, error); },
            })) break;
            if (opened) readable.push(file);
        }
        res.writeHead(200, {
            "content-type": "text/plain; charset=utf-8",
            "content-disposition": "attachment; filename=\"billion-context-full-log.txt\"",
            ...(unreadable.length > 0 ? { "x-bili-log-incomplete": String(unreadable.length) } : {}),
        });
        async function* exportedLines(): AsyncGenerator<string> {
            let first = true;
            for await (const line of readLogLines(readable)) {
                yield first ? line : "\n" + line;
                first = false;
            }
        }
        try {
            await pipeline(Readable.from(exportedLines(), { objectMode: false }), res);
        } catch (error) {
            // pipeline closes the response and source iterator. A failed body
            // must reject the download, not masquerade as a complete export.
            process.stderr.write(`[logs] full download interrupted: ${String(error)}\n`);
            res.destroy();
        }
        return;
    }
    const r = await queryLogFiles(existing, q, { ctx, winSec: win, n, level }, { onError: onReadError });
    if (u.searchParams.get("raw") === "1") {
        res.writeHead(200, {
            "content-type": "text/plain; charset=utf-8",
            "content-disposition": "attachment; filename=\"billion-context-log.txt\"",
            // A download cannot carry an inline caveat without corrupting the
            // data, so an incomplete answer is flagged in the headers instead.
            ...(unreadable.length > 0 ? { "x-bili-log-incomplete": String(unreadable.length) } : {}),
        });
        res.end(r.lines.join("\n"));
        return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
        path: logFile,
        // Honest retention answer: which generations exist, how much history
        // they really span, and why it is short when it is. Never claims a
        // 48h window the budget did not keep.
        retention: logRetentionStatus() ?? null,
        total: r.total,
        shown: r.shown,
        omitted: r.omitted,
        lines: r.lines,
        ...(r.isMatch ? { isMatch: r.isMatch } : {}),
        // Non-empty means the answer covers only the readable generations; the
        // client must not present it as the whole retained history.
        ...(unreadable.length > 0 ? { unreadable } : {}),
    }, null, 2));
}

async function sendWebSessionDetail(res: http.ServerResponse, url: string): Promise<void> {
    const u = new URL(url, "http://localhost");
    const pathname = u.pathname;
    const prefix = "/__bili/sessions/";
    const suffix = "/detail";
    let id = "";
    try {
        id = decodeURIComponent(pathname.slice(prefix.length, -suffix.length));
    } catch {
        // malformed percent-encoding → treat as unknown session (404 below)
    }
    const includeHandoffHtml = u.searchParams.get("includeHandoff") === "1";
    const detail = await buildSessionDetail(id, { includeHandoffHtml });
    if (!detail) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `unknown session: ${id}` }));
        return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(detail, null, 2));
}

// #4173: minimal edge set for the tree thumbnail — see buildSessionTree.
async function sendWebSessionTree(res: http.ServerResponse, url: string): Promise<void> {
    const prefix = "/__bili/sessions/";
    const suffix = "/tree";
    let id = "";
    try {
        id = decodeURIComponent(url.slice(prefix.length, -suffix.length));
    } catch {
        // malformed percent-encoding → unknown session (404 below)
    }
    const tree = await buildSessionTree(id);
    if (!tree) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `unknown session: ${id}` }));
        return;
    }
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(tree));
}

// #3917: `/__bili/sessions/<id>/block-content?blockId=bN&view=one|full`.
const BLOCK_CONTENT_PATH = "/block-content";

function isBlockContentPath(url: string): boolean {
    const q = url.indexOf("?");
    const path = q === -1 ? url : url.slice(0, q);
    return path.startsWith("/__bili/sessions/") && path.endsWith(BLOCK_CONTENT_PATH);
}

async function sendWebBlockContent(res: http.ServerResponse, url: string): Promise<void> {
    const u = new URL(url, "http://localhost");
    const pathname = u.pathname;
    const prefix = "/__bili/sessions/";
    let id = "";
    try {
        id = decodeURIComponent(pathname.slice(prefix.length, -BLOCK_CONTENT_PATH.length));
    } catch {
        // malformed percent-encoding → unknown session below
    }
    const blockId = u.searchParams.get("blockId") ?? "";
    const view: BlockContentView = u.searchParams.get("view") === "full" ? "full" : "one";
    if (!id || !blockId) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "missing session id or blockId" }));
        return;
    }
    const result = await buildBlockContent(id, blockId, view);
    if (!result.ok) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: result.reason, reason: result.reason, session: id, blockId }));
        return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(result));
}

// #3917: `/__bili/sessions/<id>/message?ref=mNNNNN` — one folded message's text.
const SESSION_MESSAGE_PATH = "/message";

function isSessionMessagePath(url: string): boolean {
    const q = url.indexOf("?");
    const path = q === -1 ? url : url.slice(0, q);
    return path.startsWith("/__bili/sessions/") && path.endsWith(SESSION_MESSAGE_PATH);
}

async function sendWebSessionMessage(res: http.ServerResponse, url: string): Promise<void> {
    const u = new URL(url, "http://localhost");
    const prefix = "/__bili/sessions/";
    let id = "";
    try {
        id = decodeURIComponent(u.pathname.slice(prefix.length, -SESSION_MESSAGE_PATH.length));
    } catch {
        // malformed percent-encoding → unknown session below
    }
    const ref = u.searchParams.get("ref") ?? "";
    if (!id || !ref) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "missing session id or ref" }));
        return;
    }
    const result = await buildMessageContent(id, ref);
    if (!result.ok) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: result.reason, reason: result.reason, session: id, ref }));
        return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(result));
}

async function sendSessionReport(res: http.ServerResponse, url: string): Promise<void> {
    const q = new URL(url, "http://localhost").searchParams;
    const id = q.get("session");
    if (!id) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "missing session" }));
        return;
    }
    const detail = await buildSessionDetail(id);
    if (!detail) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `unknown session: ${id}` }));
        return;
    }
    const opts = { mask: q.get("mask") !== "off", lang: q.get("lang") === "en" || q.get("lang") === "ko" ? String(q.get("lang")) : "zh-CN" };
    if (q.get("format") === "svg") {
        const r = buildSessionReportSvg(detail, opts);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ svg: r.svg, w: r.w, h: r.h }));
        return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ md: buildSessionReportMd(detail, opts) }));
}
