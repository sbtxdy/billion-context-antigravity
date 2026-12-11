import { parseCompressSettings } from "./parse-compress.js";
import { maskUrlForLog } from "../log-mask.js";
import type { WireProtocol } from "../util.js";
import type { ImageBillingMode } from "../image-tokens.js";
import type { CompressSettings } from "./compress-types.js";
import type {
    CacheKeepaliveSettings,
    ModelEntry,
    PromptCacheRouting,
    ProviderRoute,
    UpstreamProxyMode,
} from "./route-types.js";

const VALID_CREDENTIAL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export function validSummaryCredentialName(name: string): boolean {
    return VALID_CREDENTIAL_NAME_RE.test(name);
}

export function normalizeUrlKey(key: string): string {
    // Keys are upstream URLs matched by longest-prefix against the request's
    // embedded URL. A trailing slash breaks that match (the embedded URL never
    // has one), so strip trailing slashes. Manual edits and web-UI saves both
    // flow through here so the behavior is consistent.
    return key.replace(/\/+$/, "");
}

export function parseRouteEntry(v: unknown): ProviderRoute | undefined {
    // The value describes per-model context overrides. The upstream URL itself
    // is the KEY in the providers map (identical to the /bili/<url> string),
    // so it is NOT repeated inside the value.
    if (v && typeof v === "object" && !Array.isArray(v)) {
        const obj = v as { models?: Record<string, ModelEntry>; proxy?: string; compressProtocol?: string; protocol?: unknown; compress?: CompressSettings; cacheKeepalive?: unknown; compat?: { roles?: unknown }; passthrough?: boolean; direct?: boolean; imageBilling?: unknown; imageTokenCap?: unknown; calibration?: unknown; baseUrl?: unknown; api?: unknown; apiKeyEnv?: unknown; credentialRef?: unknown };
        const route: ProviderRoute = { models: obj.models };
        if (typeof obj.proxy === "string") route.proxy = obj.proxy;
        if (obj.compressProtocol === "marker" || obj.compressProtocol === "tools") route.compressProtocol = obj.compressProtocol;
        const declaredProtocol = parseDeclaredWireProtocol(obj.protocol);
        if (declaredProtocol !== undefined) route.protocol = declaredProtocol;
        if (obj.compress !== undefined) {
            const parsedCompress = parseCompressSettings(obj.compress);
            if (!parsedCompress) throw new Error("invalid compress settings");
            route.compress = parsedCompress;
        }
        const cacheKeepalive = parseCacheKeepaliveSettings(obj.cacheKeepalive);
        if (cacheKeepalive) route.cacheKeepalive = cacheKeepalive;
        // Per-model keepalive and compress blocks share the same strict parser
        // (#1909 stance) — validate every entry loudly so invalid overrides on
        // provider/model lanes cannot silently erase outer valid guards.
        if (obj.models && typeof obj.models === "object" && !Array.isArray(obj.models)) {
            let clonedModels: Record<string, ModelEntry> | undefined;
            for (const [modelName, raw] of Object.entries(obj.models)) {
                if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
                if (Object.prototype.hasOwnProperty.call(raw, "cacheKeepalive")) {
                    parseCacheKeepaliveSettings((raw as { cacheKeepalive?: unknown }).cacheKeepalive);
                }
                if (Object.prototype.hasOwnProperty.call(raw, "compress") && raw.compress !== undefined) {
                    const parsedModelCompress = parseCompressSettings(raw.compress);
                    if (!parsedModelCompress) throw new Error(`invalid compress settings on model "${modelName}"`);
                    if (!clonedModels) clonedModels = { ...obj.models };
                    clonedModels[modelName] = { ...raw, compress: parsedModelCompress };
                }
            }
            if (clonedModels) route.models = clonedModels;
        }
        if (typeof obj.passthrough === "boolean") route.passthrough = obj.passthrough;
        if (typeof obj.direct === "boolean") route.direct = obj.direct;
        const imageBilling = parseImageBilling(obj.imageBilling);
        if (imageBilling) route.imageBilling = imageBilling;
        const imageTokenCap = parseImageTokenCap(obj.imageTokenCap);
        if (imageTokenCap !== undefined) route.imageTokenCap = imageTokenCap;
        const calibration = parseCalibrationPolicy(obj.calibration);
        if (calibration) route.calibration = calibration;
        // #2336 lane credential override. Only parsed for NON-recipe-shaped
        // entries: a dialing recipe (baseUrl/api present) validates its own
        // credential fields in parseNamedProviderRecipe, and letting this
        // parser run first would surface recipe errors with route-flavored
        // wording. A named non-recipe entry carrying `bind` folds these onto
        // the bound lane via fillRouteGaps (generic field copy) — free.
        if (obj.baseUrl === undefined && obj.api === undefined) {
            if (obj.apiKeyEnv !== undefined || obj.credentialRef !== undefined) {
                if (obj.apiKeyEnv !== undefined && obj.credentialRef !== undefined)
                    throw new Error("[acp-config] providers entry carries both apiKeyEnv and credentialRef — exactly one lane credential is allowed");
                if (obj.apiKeyEnv !== undefined) {
                    if (typeof obj.apiKeyEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(obj.apiKeyEnv))
                        throw new Error(`[acp-config] providers entry apiKeyEnv must be an environment variable name (got ${JSON.stringify(obj.apiKeyEnv)})`);
                    route.apiKeyEnv = obj.apiKeyEnv;
                } else {
                    if (typeof obj.credentialRef !== "string" || !validSummaryCredentialName(obj.credentialRef))
                        throw new Error(`[acp-config] providers entry credentialRef must be a name in the summary-credential store (got ${JSON.stringify(obj.credentialRef)})`);
                    route.credentialRef = obj.credentialRef;
                }
            }
        }
        return route;
    }
    // A bare value (e.g. null) means "this upstream exists, no overrides".
    if (v === null) return {};
    return undefined;
}

export function parseImageBilling(value: unknown): ImageBillingMode | undefined {
    return value === "auto" || value === "pixels" || value === "bytes" ? value : undefined;
}

/** Strict #1909 validation: an invalid providers.protocol value THROWS
 *  (config-load failure / web 400) instead of being silently dropped — a
 *  dropped declaration would leave the user staring at "unrecognized path"
 *  passthrough logs with no signal about why their config had no effect. */
function parseDeclaredWireProtocol(v: unknown): WireProtocol | undefined {
    if (v === undefined) return undefined;
    if (v === "anthropic" || v === "openai" || v === "responses" || v === "google") return v;
    throw new Error(`[acp-config] providers.protocol must be one of: anthropic, openai, responses, google (got ${JSON.stringify(v)})`);
}

/** #1843 L3: per-image token ceiling — positive integer only (lenient like
 *  parseImageBilling: anything else is dropped, never a throw). */
export function parseImageTokenCap(value: unknown): number | undefined {
    return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

// #3211: same strict-#1909 stance as parseDeclaredWireProtocol — an invalid
// calibration policy THROWS instead of being silently dropped, because a
// dropped escape hatch leaves the user staring at pressure-band churn with no
// signal that their config had no effect. `max` above the publication clamp
// (4) is rejected as provably inert rather than accepted dead weight.
export function parseCalibrationPolicy(value: unknown): { disabled?: boolean; max?: number } | undefined {
    if (value === undefined) return undefined;
    if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error(`[acp-config] providers entry calibration must be an object with "disabled" and/or "max" (got ${JSON.stringify(value)})`);
    const vo = value as Record<string, unknown>;
    for (const key of Object.keys(vo)) {
        if (key !== "disabled" && key !== "max")
            throw new Error(`[acp-config] providers entry calibration has unknown key "${key}" (allowed: disabled, max)`);
    }
    const out: { disabled?: boolean; max?: number } = {};
    if ("disabled" in vo) {
        if (typeof vo.disabled !== "boolean")
            throw new Error(`[acp-config] providers entry calibration.disabled must be a boolean (got ${JSON.stringify(vo.disabled)})`);
        out.disabled = vo.disabled;
    }
    if ("max" in vo) {
        const m = vo.max;
        if (typeof m !== "number" || !Number.isFinite(m) || m <= 0 || m > 4)
            throw new Error(`[acp-config] providers entry calibration.max must be a number > 0 and <= 4 (got ${JSON.stringify(m)})`);
        out.max = m;
    }
    if (out.disabled === undefined && out.max === undefined)
        throw new Error('[acp-config] providers entry calibration requires at least one of "disabled" or "max"');
    return out;
}

// #3376: strict #1909-stance validation — an invalid cacheKeepalive value
// THROWS (config-load failure) instead of being silently dropped, so a
// typo'd keepalive config can't leave the user wondering why idle sessions
// cold-rebuild every time.
const CACHE_KEEPALIVE_FIELDS = ["enabled", "ttlFactor", "maxDurationMs", "maxConcurrentPings", "assumeTtl", "armWithoutBreakpoints", "intervalMs"] as const;

export function parseCacheKeepaliveSettings(v: unknown): CacheKeepaliveSettings | undefined {
    if (v === undefined) return undefined;
    if (!v || typeof v !== "object" || Array.isArray(v))
        throw new Error(`[acp-config] cacheKeepalive must be an object of optional fields (got ${JSON.stringify(v)})`);
    const obj = v as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
        if (!(CACHE_KEEPALIVE_FIELDS as readonly string[]).includes(key))
            throw new Error(`[acp-config] cacheKeepalive has unknown key "${key}" (allowed: ${CACHE_KEEPALIVE_FIELDS.join(", ")})`);
    }
    const out: CacheKeepaliveSettings = {};
    if ("enabled" in obj) {
        if (typeof obj.enabled !== "boolean")
            throw new Error(`[acp-config] cacheKeepalive.enabled must be a boolean (got ${JSON.stringify(obj.enabled)})`);
        out.enabled = obj.enabled;
    }
    if ("ttlFactor" in obj) {
        const n = obj.ttlFactor;
        if (typeof n !== "number" || !Number.isFinite(n) || !(n > 0 && n <= 1))
            throw new Error(`[acp-config] cacheKeepalive.ttlFactor must be a number in (0, 1] (got ${JSON.stringify(n)})`);
        out.ttlFactor = n;
    }
    for (const key of ["maxDurationMs", "maxConcurrentPings", "intervalMs"] as const) {
        if (key in obj) {
            const n = obj[key];
            if (typeof n !== "number" || !Number.isInteger(n) || n <= 0)
                throw new Error(`[acp-config] cacheKeepalive.${key} must be a positive integer ms/count (got ${JSON.stringify(n)})`);
            out[key] = n;
        }
    }
    if ("assumeTtl" in obj) {
        if (obj.assumeTtl !== "5m" && obj.assumeTtl !== "1h")
            throw new Error(`[acp-config] cacheKeepalive.assumeTtl must be "5m" or "1h" (got ${JSON.stringify(obj.assumeTtl)})`);
        out.assumeTtl = obj.assumeTtl;
    }
    if ("armWithoutBreakpoints" in obj) {
        if (typeof obj.armWithoutBreakpoints !== "boolean")
            throw new Error(`[acp-config] cacheKeepalive.armWithoutBreakpoints must be a boolean (got ${JSON.stringify(obj.armWithoutBreakpoints)})`);
        out.armWithoutBreakpoints = obj.armWithoutBreakpoints;
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

export function parseStreamErrorShape(value: unknown): "protocol" | "completion" {
    return value === "completion" ? "completion" : "protocol";
}

export function parseDegenerateTurn(value: unknown): "error" | "passthrough" {
    return value === "passthrough" ? "passthrough" : "error";
}

export function parsePromptCacheRouting(value: string | undefined): PromptCacheRouting {
    // #5079: absent/unknown falls back to "disabled" (was "auto") — self-stamping is opt-in now;
    // explicit "auto" keeps its pre-#5079 meaning so existing configs migrate unchanged.
    return value === "auto" || value === "enabled" || value === "disabled" ? value : "disabled";
}


export function parseUpstreamProxyMode(value: string | undefined): UpstreamProxyMode {
    return value === "manual" || value === "auto" ? value : "direct";
}

export function rejectLegacyRoute(key: string, value: unknown): void {
    if (typeof value !== "string") return;
    const masked = maskUrlForLog(value);
    throw new Error(
        `[acp-config] legacy provider route \"${key}\": \"${masked}\" is no longer valid; ` +
        `use the upstream URL as the key, for example { \"${masked.replace(/\/+$/, "")}\": {} }`,
    );
}
