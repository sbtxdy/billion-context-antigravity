import path from "node:path";
import { defaultConfig } from "acp-kernel";
import { configFile } from "./paths.js";
import { log as loggerLog } from "./logger.js";
import { validateHttpProxy, type ProxyFallbackOptions } from "./upstream-proxy.js";
import { parseBillingSettings, setBillingOverrides } from "./billing.js";
import { loadConfigFile } from "./config/file.js";
import {
    parseDegenerateTurn,
    parseImageBilling,
    parseImageTokenCap,
    parsePromptCacheRouting,
    parseStreamErrorShape,
    parseUpstreamProxyMode,
} from "./config/parse-route.js";
import { loadNamedProviders, loadRoutes } from "./config/routes.js";
import type { ProxyOptions } from "./config/file-types.js";

export type { CompressSettings } from "./config/compress-types.js";
export type {
    ModelEntry,
    NamedProviderRecipe,
    ProviderRoutes,
    ResolvedModelEntry,
    UpstreamProxyMode,
} from "./config/route-types.js";
export type { ProxyOptions } from "./config/file-types.js";
export {
    RESTART_REQUIRED_CONFIG_KEYS,
    captureRestartConfigValues,
    configFileEpoch,
    diffRestartRequiredKeys,
    ensureConfigTemplate,
    loadConfigFile,
    parseBiliConfig,
    resolveMessageTimestamps,
    resolveZonePortBase,
    safeReadJson,
    warnUnknownTopLevelKeys,
} from "./config/file.js";
export { parseCompressSettings } from "./config/parse-compress.js";
export {
    normalizeUrlKey,
    parseCacheKeepaliveSettings,
    parseCalibrationPolicy,
    parsePromptCacheRouting,
    parseRouteEntry,
    parseUpstreamProxyMode,
    rejectLegacyRoute,
} from "./config/parse-route.js";
export {
    FALLBACK_EFFECTIVE_WINDOW_FLOOR,
    canonicalModelKey,
    findRoute,
    findRouteKey,
    isNamedProviderRecipeShape,
    isUrlLikeKey,
    loadNamedProviders,
    loadRoutes,
    lookupContextLimit,
    parseNamedProviderRecipe,
    resolveCompressProtocol,
    resolveConfiguredContextLimit,
    resolveConfiguredOutputLimit,
    resolveContextLimit,
    resolveDeclaredProtocol,
    resolveModelEntry,
    resolveModelEntryOnRoute,
    tierGatedStandardWindow,
} from "./config/routes.js";

// #3651: the allowDshCompaction escape hatch (#2028) is GONE — dsh native
// compaction is refused unconditionally on every lane by the #1729 wire guard.
// Old values may still sit in config files (top-level legacy position or
// dsh.*); they are IGNORED — never relocated or rewritten (§7.3) — and named
// once per distinct shape so the user knows why they do nothing. Deduped per
// key set like warnUnknownTopLevelKeys: loadConfigFile() runs on every read.
let removedDshEnvWarned = false;

/** Resolved passthrough state shared by loadOptions and the web config API
 *  (single source of truth — the GET handler must not re-derive it). */
export function passthroughState(env: NodeJS.ProcessEnv, fileConfig = loadConfigFile()): { enabled: boolean; source: "env" | "file" | null } {
    const filePassthrough = fileConfig.passthrough === true;
    if (env.ACP_PASSTHROUGH !== undefined) return { enabled: env.ACP_PASSTHROUGH === "1", source: "env" };
    return { enabled: filePassthrough, source: filePassthrough ? "file" : null };
}


// #2578: MCP-lane hosts (Kimi Code, Claude Code, zcode) expose bili tools
// under mcp__bili__<name> — "bili" is the fixed shim server name (mcp.ts).
// The kernel's hard protection matches bare names only (ALWAYS_PROTECTED_TOOLS
// in kernel/src/protected.ts), so MCP-prefixed compress/acp_rule calls were
// foldable by T1/T2/T3 compression while their bare-name twins were not.
// Route the MCP forms through the kernel's host-side isToolProtected hook;
// identity is the strict mcp__bili__ prefix (same convention as
// session-self-heal's isBiliToolName), never a suffix match on arbitrary
// server names.
const MCP_BILI_TOOL_PREFIX = "mcp__bili__";
// Mirrors the kernel's ALWAYS_PROTECTED_TOOLS (compress, acp_rule) — the
// constant is not part of the kernel public API. Keep in lockstep with
// kernel/src/protected.ts.
const MCP_HARD_PROTECTED_BARE_NAMES = ["compress", "acp_rule"];

export function isMcpBiliHardProtected(toolName: string): boolean {
    return toolName.startsWith(MCP_BILI_TOOL_PREFIX) &&
        MCP_HARD_PROTECTED_BARE_NAMES.includes(toolName.slice(MCP_BILI_TOOL_PREFIX.length));
}

// Consumed-call lifecycle recognition for the kernel's hideConsumedCompressCalls
// (#2970): the canonical bare form plus the MCP dialect form only. Unlike
// isMcpBiliHardProtected this must NOT match acp_rule — it decides which tool
// calls count as `compress` for inactive cleanup + live-range arg reduction.
export function isMcpBiliCompress(toolName: string): boolean {
    return toolName === "compress" ||
        (toolName.startsWith(MCP_BILI_TOOL_PREFIX) &&
            toolName.slice(MCP_BILI_TOOL_PREFIX.length) === "compress");
}

export function loadOptions(env: NodeJS.ProcessEnv = process.env, fileConfig = loadConfigFile()): ProxyOptions {
    // --- Source 1: JSON/JSONC config file ---
    // Resolved via BILI_CONFIG_FILE (Antigravity launchers pass `--config`
    // pointing at the repo-root `bili-antigravity.json`) or the XDG default
    // (`~/.config/billion-context/billion-context.json`). Loaded first so env
    // vars below can override it (env wins for environment-specific overrides).

    // #4899: parse billing settings here, but defer publishing via
    // setBillingOverrides until ALL loadOptions validations succeed (#P0-4b),
    // so a rejected config hot-reload cannot leave dirty pricing in memory.
    const billingSettings = parseBillingSettings(fileConfig.billing);
    if (fileConfig.billing !== undefined && billingSettings === undefined) {
        loggerLog("warn", '[acp-config] ignoring invalid "billing" block (expected { prices: { "<model>": { input, output?, cacheRead?, cacheWrite? } } } with $/Mtok numbers)');
    }

    // #3651: BILI_ALLOW_DSH_COMPACTION no longer exists — surface a stale value
    // once instead of silently ignoring it (§7.3 honest output).
    if (env.BILI_ALLOW_DSH_COMPACTION !== undefined && !removedDshEnvWarned) {
        removedDshEnvWarned = true;
        loggerLog("warn", "[acp-config] env BILI_ALLOW_DSH_COMPACTION was removed (#3651, superseding #2028) — ignored; dsh native compaction is now refused unconditionally by the wire guard");
    }

    // --- Source 2: env vars (highest priority) ---
    const port = parseInt(env.ACP_PORT ?? env.PORT ?? `${fileConfig.port ?? 8787}`, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid port ${Number.isNaN(port) ? "(not a number)" : port}; must be 1-65535`);
    }
    const rawHost = env.ACP_HOST ?? fileConfig.host ?? "127.0.0.1";
    const host = rawHost === "localhost" ? "127.0.0.1" : rawHost;
    const upstream = (env.ACP_UPSTREAM ?? fileConfig.upstream ?? "https://daily-cloudcode-pa.googleapis.com").replace(/\/$/, "");
    const routes = loadRoutes(env, fileConfig);
    const namedProviders = loadNamedProviders(env, fileConfig);
    const passthrough = passthroughState(env, fileConfig);
    const modelContextLimit = parseInt(env.ACP_MODEL_CONTEXT_LIMIT ?? `${fileConfig.modelContextLimit ?? 200000}`, 10);
    const biliProxy = nonEmpty(env.BILI_UPSTREAM_PROXY);
    const webProxy = nonEmpty(fileConfig.upstreamProxy);
    const configProxy = nonEmpty(fileConfig.proxy);
    const rawProxyMode = env.BILI_UPSTREAM_PROXY_MODE ?? fileConfig.upstreamProxyMode ?? (webProxy ? "manual" : undefined);
    // Unset mode means "direct" (matches the web UI's 直连（默认） and ZCode's
    // default), NOT auto-detect. To follow the system/env proxy, set mode "auto".
    const effectiveMode = rawProxyMode ?? "direct";
    const proxyMode = parseUpstreamProxyMode(effectiveMode);
    // explicitDirect short-circuits an EMPTY global proxy to "direct" (instead of
    // env/system auto-detect). It is true for the unset-defaults-to-direct case and
    // explicit "direct" mode, but false when an explicit proxy (BILI_UPSTREAM_PROXY)
    // is set so that proxy still wins (globalProxy is non-empty, so the short-circuit
    // is skipped regardless).
    const explicitDirect = proxyMode === "direct" && !biliProxy;
    // #2809: unset mode resolves to direct too, but means "no preference" —
    // this flag (unlike explicitDirect) never gates egress; it only lets
    // failure diagnostics name the proxy the auto chain would have picked.
    const defaultDirect = rawProxyMode === undefined && !biliProxy;
    const proxy = biliProxy ?? (proxyMode === "direct" ? "" : proxyMode === "manual" ? webProxy ?? configProxy : configProxy);
    const proxySource: ProxyOptions["proxySource"] = biliProxy
        ? "bili-env"
        : proxyMode === "direct"
          ? "direct"
          : proxyMode === "manual" && webProxy
            ? "web-manual"
            : configProxy
              ? "config"
              : "auto";
    const httpProxy = nonEmpty(env.HTTP_PROXY ?? env.http_proxy);
    const httpsProxy = nonEmpty(env.HTTPS_PROXY ?? env.https_proxy);
    const allProxy = nonEmpty(env.ALL_PROXY ?? env.all_proxy);
    const noProxy = nonEmpty(env.NO_PROXY ?? env.no_proxy);
    const proxyFallback: ProxyFallbackOptions = {
        ...(httpProxy ? { httpProxy } : {}),
        ...(httpsProxy ? { httpsProxy } : {}),
        ...(allProxy ? { allProxy } : {}),
        ...(noProxy ? { noProxy } : {}),
        biliPort: port,
        globalSource: proxySource,
        explicitDirect,
        defaultDirect,
    };
    // #1012: the launcher forwards the user's pre-strip proxy vars under
    // BILI_INHERITED_* (the child's own env tier is intentionally empty —
    // e1c6c92). They feed ONLY the aux (blind-tunnel) fallback; explicit
    // routes / global config / explicitDirect keep outranking them, and the
    // biliPort loop guard inside parseFallbackProxy still drops self-loops.
    const inheritedHttpProxy = nonEmpty(env.BILI_INHERITED_HTTP_PROXY);
    const inheritedHttpsProxy = nonEmpty(env.BILI_INHERITED_HTTPS_PROXY);
    const inheritedAllProxy = nonEmpty(env.BILI_INHERITED_ALL_PROXY);
    const inheritedNoProxy = nonEmpty(env.BILI_INHERITED_NO_PROXY);
    const auxProxyFallback: ProxyFallbackOptions = {
        ...proxyFallback,
        // #1012 review catch: the DEFAULT (unset) mode resolves to "direct"
        // too (explicitDirect=true + empty global) which short-circuits
        // resolveProxyDecision BEFORE the env tier — killing the inherited
        // aux tier for every default-config user. Only an EXPLICIT "direct"
        // mode (upstreamProxyMode / BILI_UPSTREAM_PROXY_MODE) opts aux egress
        // out of the inherited tier; unset means "no preference".
        // defaultDirect inherits via the spread above: whenever it is true,
        // this explicitDirect is false, so the model-path short-circuit (and
        // the #2809 diagnostic peek inside it) can never fire for aux.
        explicitDirect: rawProxyMode === "direct" && !biliProxy,
        ...(httpProxy ? {} : inheritedHttpProxy ? { httpProxy: inheritedHttpProxy } : {}),
        ...(httpsProxy ? {} : inheritedHttpsProxy ? { httpsProxy: inheritedHttpsProxy } : {}),
        ...(allProxy ? {} : inheritedAllProxy ? { allProxy: inheritedAllProxy } : {}),
        ...(noProxy ? {} : inheritedNoProxy ? { noProxy: inheritedNoProxy } : {}),
    };
    validateHttpProxy(proxy, proxyFallback.biliPort);
    for (const [url, route] of Object.entries(routes)) {
        try {
            validateHttpProxy(route.proxy, proxyFallback.biliPort);
        } catch (error) {
            throw new Error(`[acp-config] invalid upstream proxy for ${url}: ${String(error)}`);
        }
    }
    setBillingOverrides(billingSettings?.prices);
    return {
        port,
        host,
        upstream,
        auxProxyFallback,
        routes,
        namedProviders,
        proxy,
        proxyMode,
        proxySource,
        proxyFallback,
        modelContextLimit,
        // #2578: host-side extension of the kernel's bare-name hard protection
        // to the MCP-prefixed forms of bili's own tools.
        kernelConfig: { ...defaultConfig(modelContextLimit), isToolProtected: isMcpBiliHardProtected, isCompressTool: isMcpBiliCompress },
        compress: {
            ...(fileConfig.compress ?? {}),
            injectTool: (env.ACP_COMPRESS_TOOL ?? (fileConfig.compress?.injectTool === false ? "0" : "1")) !== "0",
            injectNudge: (env.ACP_COMPRESS_NUDGE ?? (fileConfig.compress?.injectNudge === false ? "0" : "1")) !== "0",
        },
        promptCache: {
            routing: parsePromptCacheRouting(env.ACP_PROMPT_CACHE_ROUTING ?? fileConfig.promptCache?.routing),
        },
        compat: { roles: {} },
        streamErrorShape: parseStreamErrorShape(env.BILI_STREAM_ERROR_SHAPE ?? fileConfig.compat?.streamErrorShape),
        degenerateTurn: parseDegenerateTurn(env.BILI_DEGENERATE_TURN ?? fileConfig.compat?.degenerateTurn),
        imageBilling: parseImageBilling(fileConfig.imageBilling),
        imageTokenCap: parseImageTokenCap(fileConfig.imageTokenCap),
        sessionHeader: env.ACP_SESSION_HEADER ?? fileConfig.sessionHeader ?? "x-acp-session",
        log: env.ACP_LOG !== "0" && fileConfig.log !== false,
        debug: (env.ACP_DEBUG ?? (fileConfig.debug ? "1" : "0")) === "1",
        dumpSse: env.ACP_DUMP_SSE || fileConfig.dumpSse || undefined,
        passthrough: passthrough.enabled,
        passthroughSource: passthrough.source,
        // Legacy compatibility fields only (updater/advisory/announcements subsystems removed).
        autoUpdate: (env.ACP_AUTO_UPDATE ?? (fileConfig.autoUpdate === false ? "0" : "1")) !== "0",
        autoRestartOnUpdate: (env.ACP_AUTO_RESTART_ON_UPDATE ?? (fileConfig.autoRestartOnUpdate === true ? "1" : "0")) !== "0",
        updateTag: (env.ACP_UPDATE_TAG ?? fileConfig.updateTag ?? "latest").trim() || "latest",
        advisoryCheck: (env.BILI_ADVISORY_CHECK ?? (fileConfig.advisoryCheck === false ? "0" : "1")) !== "0",
        releaseNotesCheck: (env.BILI_RELEASE_NOTES_CHECK ?? (fileConfig.releaseNotesCheck === false ? "0" : "1")) !== "0",
        advisoryUrl: env.BILI_ADVISORY_URL || fileConfig.advisoryUrl || undefined,
        releaseNotesUrl: env.BILI_RELEASE_NOTES_URL || fileConfig.releaseNotesUrl || undefined,
        remoteAnnouncementsUrl: env.BILI_ANNOUNCEMENTS_URL || fileConfig.remoteAnnouncementsUrl || undefined,
        logFile: env.ACP_LOG_FILE !== undefined
            ? (env.ACP_LOG_FILE || undefined)
            : (typeof fileConfig.logFile === "string" && fileConfig.logFile.trim()
                ? path.resolve(path.dirname(configFile()), fileConfig.logFile.trim())
                : undefined),
        mitm: {
            enabled: (env.BILI_MITM ?? (fileConfig.mitm?.enabled === false ? "0" : "1")) !== "0",
            domains: dedupeDomains([
                ...(fileConfig.mitm?.domains ?? []),
                ...splitCsv(env.BILI_MITM_DOMAINS),
            ]),
        },
        maskHosts: (env.BILI_LOG_MASK_HOSTS ?? (fileConfig.maskHosts === false ? "0" : "1")) !== "0",
        subagentSplit: (env.BILI_SUBAGENT_SPLIT ?? (fileConfig.subagentSplit === false ? "0" : "1")) !== "0",
        personaSplit: (env.BILI_PERSONA_SPLIT ?? (fileConfig.personaSplit === false ? "0" : "1")) !== "0",
        forkAdoption: (env.BILI_FORK_ADOPTION ?? (fileConfig.forkAdoption === true ? "1" : "0")) !== "0",
        affinitySimhash: (env.BILI_AFFINITY_SIMHASH ?? (fileConfig.affinitySimhash === false ? "0" : "1")) !== "0",
        resumeInheritance: (env.BILI_RESUME_INHERITANCE ?? (fileConfig.resumeInheritance === false ? "0" : "1")) !== "0",
    };
}

function nonEmpty(value: string | undefined): string | undefined {
    const trimmed = value?.trim();
    return trimmed ? trimmed : undefined;
}

function splitCsv(value: string | undefined): string[] {
    if (!value) return [];
    return value
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
}

function dedupeDomains(list: string[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const d of list) {
        if (!seen.has(d)) {
            seen.add(d);
            out.push(d);
        }
    }
    return out;
}
