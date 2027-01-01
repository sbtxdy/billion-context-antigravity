import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { IncomingMessage, ServerResponse } from "node:http";
import { applyEdits as applyJsoncEdits, modify as modifyJsonc } from "jsonc-parser";
import { renameWithRetrySync, unlinkWithRetrySync } from "../fs-retry.js";
import { configFile } from "../paths.js";
import {
    diffRestartRequiredKeys,
    isNamedProviderRecipeShape,
    isUrlLikeKey,
    parseBiliConfig,
    parseCacheKeepaliveSettings,
    parseCompressSettings,
    parseNamedProviderRecipe,
    parseRouteEntry,
    parseUpstreamProxyMode,
    passthroughState,
    rejectLegacyRoute,
    type UpstreamProxyMode,
} from "../config.js";
import { log } from "../logger.js";
import { validateHttpProxy } from "../upstream-proxy.js";
import { billingOverrides, parseBillingSettings, resolveBillingPrice, type BillingPrice } from "../billing.js";
import { listObservedSessionModels } from "./sessions-data.js";

type ConfigShape = Record<string, unknown> & {
    providers?: Record<string, unknown>;
    upstreamProxy?: string;
    upstreamProxyMode?: string;
};

// #3572: parse bili's own config file through the SAME tolerant parser the runtime
// loader uses (loadConfigFile → parseBiliConfig), else a JSONC config that works at
// runtime would show "not valid JSON" here and block every PUT. A genuinely malformed
// file still throws — that is what keeps the PUT-block guard in configParseError honest.
function readConfigRaw(): { value: unknown; error: string | null } {
    if (!existsSync(configFile())) return { value: undefined, error: null };
    let raw: string;
    try { raw = readFileSync(configFile(), "utf8").replace(/^\uFEFF/, ""); }
    catch { return { value: undefined, error: null }; }
    try { return { value: parseBiliConfig(raw), error: null }; }
    catch (e) { return { value: undefined, error: String(e) }; }
}

function readConfig(): ConfigShape {
    const { value } = readConfigRaw();
    return value && typeof value === "object" && !Array.isArray(value) ? value as ConfigShape : {};
}

/** The config file exists on disk but does not parse as JSON/JSONC (genuinely broken
 *  syntax, not just comments/trailing commas which are valid JSONC per #3572). Distinct
 *  from "missing": a broken file must never be silently rebuilt from {} by a PUT — that
 *  would wipe every field the loader could not read. Only real syntax errors block it. */
function configParseError(): string | null {
    if (!existsSync(configFile())) return null;
    const { value, error } = readConfigRaw();
    if (value && typeof value === "object" && !Array.isArray(value)) return null;
    return `config file is not valid JSON: ${configFile()}${error ? ` (${error})` : ""}`;
}

/** Raw inline `providers` block exactly as written in the config file. The
 *  Web UI edits it verbatim (JSON textarea round-trip), so this must NOT be
 *  the parsed/merged route table: parsing would drop named-entry identity
 *  fields (`bind`, `compactionOptIn`) and merging would leak external
 *  ACP_PROVIDERS entries that a save cannot persist (#1469). */
export function readProviders(): Record<string, unknown> {
    const providers = readConfig().providers;
    return providers && typeof providers === "object" && !Array.isArray(providers) ? providers : {};
}

export function readUpstreamSettings(): { mode: UpstreamProxyMode; proxy?: string } {
    const config = readConfig();
    const proxy = typeof config.upstreamProxy === "string" && config.upstreamProxy.trim()
        ? config.upstreamProxy.trim()
        : undefined;
    return {
        mode: parseUpstreamProxyMode(config.upstreamProxyMode ?? (proxy ? "manual" : undefined)),
        ...(proxy ? { proxy } : {}),
    };
}

function atomicWriteRawConfig(rawText: string): void {
    const filePath = configFile();
    mkdirSync(dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    const normalized = rawText.endsWith("\n") ? rawText : rawText + "\n";
    let descriptor: number | undefined;
    try {
        descriptor = openSync(tempPath, "wx", 0o600);
        writeFileSync(descriptor, normalized, "utf8");
        fsyncSync(descriptor);
        closeSync(descriptor);
        descriptor = undefined;
        renameWithRetrySync(tempPath, filePath);
    } catch (error) {
        if (descriptor !== undefined) closeSync(descriptor);
        try { unlinkWithRetrySync(tempPath); } catch { }
        throw error;
    }
}

function patchJsoncText(
    rawText: string,
    ops: ReadonlyArray<{ path: (string | number)[]; value: unknown }>,
): string {
    let text = rawText.trim().length > 0 ? rawText : "{}\n";
    const formattingOptions = { tabSize: 2, insertSpaces: true, eol: "\n" };
    for (const op of ops) {
        const edits = modifyJsonc(text, op.path, op.value, { formattingOptions });
        text = applyJsoncEdits(text, edits);
    }
    return text;
}

// Optional precondition for dashboard updates. Older clients may still PUT without it.
function configRevision(raw?: string): string {
    return raw === undefined ? "absent" : createHash("sha256").update(raw.replace(/^\uFEFF/, "")).digest("hex");
}

// Quick controls produce a full JSON document. Apply only their changed fields to
// the existing JSONC text and require the validated target to survive verbatim in value.
function patchQuickConfig(raw: string, prev: ConfigShape, next: ConfigShape): string {
    const edits: Array<{ path: string[]; value: unknown }> = [];
    const record = (x: unknown): x is Record<string, unknown> =>
        !!x && typeof x === "object" && !Array.isArray(x);
    function collect(before: Record<string, unknown>, after: Record<string, unknown>, parent: string[]) {
        for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
            const a = Object.hasOwn(before, key) ? before[key] : undefined;
            const b = Object.hasOwn(after, key) ? after[key] : undefined;
            if (isDeepStrictEqual(a, b)) continue;
            const path = [...parent, key];
            if (record(a) && record(b)) collect(a, b, path);
            else edits.push({ path, value: b });
        }
    }
    collect(prev, next, []);
    const text = patchJsoncText(raw, edits);
    if (!isDeepStrictEqual(parseBiliConfig(text), next)) throw new Error("config merge mismatch");
    return text;
}

export async function handleConfigGet(res: ServerResponse): Promise<void> {
    const raw = existsSync(configFile()) ? readFileSync(configFile(), "utf8") : undefined;
    const upstream = readUpstreamSettings();
    const config = readConfig();
    const parseError = configParseError();
    if (parseError) log("warn", `[acp-web] ${parseError} — showing empty view; PUT is blocked until fixed`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
        path: configFile(),
        providers: readProviders(),
        upstreamProxy: upstream.proxy ?? null,
        upstreamProxyMode: upstream.mode,
        compress: config.compress ?? null,
        passthrough: passthroughState(process.env),
        raw,
        revision: configRevision(raw),
        ...(parseError ? { parseError } : {}),
    }, null, 2));
}

export async function handleConfigPut(
    req: IncomingMessage,
    res: ServerResponse,
    onChanged?: (meta?: { restartRequired?: boolean }) => void,
    biliPort: number = 8787,
): Promise<void> {
    const raw = await readJsonBody(req);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return sendError(res, 400, "expected JSON object");
    // Guard the unreadable-config footgun: if the on-disk file exists but
    // does not parse, merging into an empty {} and saving would silently
    // drop every field the JSON loader could not read. Refuse instead —
    // the user fixes the syntax error by hand (the GET view surfaces
    // parseError with the path) and PUT works again.
    const parseError = configParseError();
    if (parseError) return sendError(res, 409, `${parseError} — fix the syntax error by hand, then retry; refusing to overwrite`);
    const body = raw as Record<string, unknown>;
    const hasProviders = Object.prototype.hasOwnProperty.call(body, "providers");
    const hasProxy = Object.prototype.hasOwnProperty.call(body, "upstreamProxy");
    const hasMode = Object.prototype.hasOwnProperty.call(body, "upstreamProxyMode");
    const hasCompress = Object.prototype.hasOwnProperty.call(body, "compress");
    const hasPassthrough = Object.prototype.hasOwnProperty.call(body, "passthrough");
    const hasDsh = Object.prototype.hasOwnProperty.call(body, "dsh");
    const hasBilling = Object.prototype.hasOwnProperty.call(body, "billing");
    const hasFile = Object.prototype.hasOwnProperty.call(body, "file");
    if (!hasProviders && !hasProxy && !hasMode && !hasCompress && !hasPassthrough && !hasDsh && !hasBilling && !hasFile) return sendError(res, 400, "expected providers, upstream proxy, compress, billing, passthrough, or the full config file");
    const commitConfigWithRollback = (
        nextRaw: string,
        prevRaw: string | undefined,
        hadConfigFile: boolean,
        restartRequired: boolean,
    ): boolean => {
        try {
            if (body.revision !== undefined) {
                const current = existsSync(configFile()) ? readFileSync(configFile(), "utf8") : undefined;
                if (body.revision !== configRevision(prevRaw) || body.revision !== configRevision(current)) {
                    sendError(res, 409, "config changed on disk");
                    return false;
                }
            }
            atomicWriteRawConfig(nextRaw);
        } catch (error) {
            sendError(res, 500, `failed to write config: ${String(error)}`);
            return false;
        }
        try {
            onChanged?.({ restartRequired });
            return true;
        } catch (error) {
            try {
                if (hadConfigFile && prevRaw !== undefined) atomicWriteRawConfig(prevRaw);
                else unlinkWithRetrySync(configFile());
            } catch { /* best-effort rollback */ }
            const msg = error instanceof Error ? error.message : String(error);
            sendError(res, 400, `invalid config: ${msg}`);
            return false;
        }
    };
    // Raw whole-file save (web config card): validate the known fields exactly like the
    // structured payload, then replace the ENTIRE config — preserving unknown keys such
    // as promptPack/ccr that per-field PUTs cannot touch.
    if (hasFile) {
        if (typeof body.file !== "string") return sendError(res, 400, "file must be a string (raw config JSON text)");
        let next: ConfigShape;
        try {
            const p = parseBiliConfig(body.file);
            if (!p || typeof p !== "object" || Array.isArray(p)) throw new Error("top level must be a JSON object");
            // #3666: legacy dsh.* / top-level allowDshCompaction keys are no
            // longer relocated — whole-file saves preserve them verbatim (the
            // load path warns once that they are ignored).
            next = p as ConfigShape;
        } catch (error) {
            return sendError(res, 400, `file is not valid JSON: ${String(error)}`);
        }
        if (next.providers !== undefined) {
            if (next.providers === null || typeof next.providers !== "object" || Array.isArray(next.providers)) return sendError(res, 400, "providers must be an object");
            for (const [url, value] of Object.entries(next.providers as Record<string, unknown>)) {
                try { rejectLegacyRoute(url, value); } catch (error) {
                    return sendError(res, 400, String(error));
                }
                let route: ReturnType<typeof parseRouteEntry>;
                try { route = parseRouteEntry(value); } catch (error) {
                    return sendError(res, 400, `invalid provider entry for ${url || "(empty)"}: ${String(error)}`);
                }
                if (!url || !route) return sendError(res, 400, `invalid provider entry: ${url || "(empty)"}`);
                // Named entries may carry a dialing recipe (baseUrl/api/...) —
                // validate its shape at save time too, so the chain
                // references below can only fail on dangling names. Classify
                // URL lanes via the runtime's isUrlLikeKey (incl. mitm://), not
                // an https-only regex, or documented lanes mis-fail (#5620).
                if (!isUrlLikeKey(url) && isNamedProviderRecipeShape(value)) {
                    try { parseNamedProviderRecipe(value); } catch (error) {
                        return sendError(res, 400, `invalid recipe on named provider "${url}": ${String(error)}`);
                    }
                }
                try { validateHttpProxy(route.proxy, biliPort); } catch (error) { return sendError(res, 400, `invalid provider proxy for ${url}: ${String(error)}`); }
            }
        }
        if (next.upstreamProxy !== undefined) {
            if (next.upstreamProxy !== null && typeof next.upstreamProxy !== "string") return sendError(res, 400, "upstreamProxy must be a string or null");
            try { validateHttpProxy(typeof next.upstreamProxy === "string" ? next.upstreamProxy.trim() || undefined : undefined, biliPort); } catch (error) { return sendError(res, 400, String(error)); }
        }
        if (next.upstreamProxyMode !== undefined && (typeof next.upstreamProxyMode !== "string" || !["auto", "manual", "direct"].includes(next.upstreamProxyMode))) return sendError(res, 400, "upstreamProxyMode must be auto, manual, or direct");
        if (next.compress !== undefined && next.compress !== null && parseCompressSettings(next.compress) === undefined) return sendError(res, 400, "invalid compress settings");
        // #4899: same loud validation for the billing block in whole-file saves.
        if (next.billing !== undefined && next.billing !== null && parseBillingSettings(next.billing) === undefined) return sendError(res, 400, 'invalid billing settings (expected { prices: { "<model>": { input, output?, cacheRead?, cacheWrite? } } }, prices in $/Mtok)');
        if (next.cacheKeepalive !== undefined && next.cacheKeepalive !== null) {
            if (typeof next.cacheKeepalive !== "object" || Array.isArray(next.cacheKeepalive)) {
                return sendError(res, 400, "invalid cacheKeepalive settings");
            }
            try {
                if (
                    parseCacheKeepaliveSettings(next.cacheKeepalive) === undefined &&
                    Object.keys(next.cacheKeepalive as Record<string, unknown>).length > 0
                ) {
                    return sendError(res, 400, "invalid cacheKeepalive settings");
                }
            } catch (error) {
                return sendError(res, 400, `invalid cacheKeepalive settings: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        if (next.passthrough !== undefined && next.passthrough !== null && typeof next.passthrough !== "boolean") return sendError(res, 400, "passthrough must be a boolean or null");
        if (next.passthrough === true && passthroughState(process.env).source === "env") return sendError(res, 409, "passthrough is forced by the ACP_PASSTHROUGH environment variable (or --passthrough flag); unset it and restart to change here");
        if (next.port !== undefined && next.port !== null && (typeof next.port !== "number" || !Number.isSafeInteger(next.port) || next.port < 1 || next.port > 65535)) {
            return sendError(res, 400, "port must be an integer between 1 and 65535");
        }
        if (next.host !== undefined && next.host !== null && (typeof next.host !== "string" || next.host.trim().length === 0)) {
            return sendError(res, 400, "host must be a non-empty string");
        }
        // #3666: dsh.* settings were removed — whole-file saves preserve any
        // leftover dsh keys verbatim (the load path warns once that they are
        // ignored), so there is nothing to validate or reconcile here.
        const hadConfigFile = existsSync(configFile());
        const prevRaw = hadConfigFile ? readFileSync(configFile(), "utf8").replace(/^\uFEFF/, "") : undefined;
        const prev = readConfig();
        const restartKeys = diffRestartRequiredKeys(prev, next);
        const restartRequired = restartKeys.length > 0;
        let nextRaw = body.file.replace(/^\uFEFF/, "");
        if (body.preserveComments === true && typeof body.revision === "string" && prevRaw !== undefined) {
            try { nextRaw = patchQuickConfig(prevRaw, prev, next); }
            catch { return sendError(res, 409, "cannot preserve config comments; review the config file"); }
        }
        if (!commitConfigWithRollback(nextRaw, prevRaw, hadConfigFile, restartRequired)) return;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, applied: ["config file"], ...(restartRequired ? { restartRequired: true, restartKeys } : {}) }, null, 2));
        return;
    }

    let rawProviders: Record<string, unknown> | undefined;
    if (hasProviders) {
        if (!body.providers || typeof body.providers !== "object" || Array.isArray(body.providers)) {
            return sendError(res, 400, "providers must be an object");
        }
        // Validate-only: the RAW entry is what gets written back, so identity
        // fields outside the routing schema (`bind`, `compactionOptIn`) survive
        // the save round-trip (#1469). The runtime table is rebuilt from these
        // values by loadRoutes at startup / hot-reload.
        rawProviders = {};
        for (const [url, value] of Object.entries(body.providers as Record<string, unknown>)) {
            try { rejectLegacyRoute(url, value); } catch (error) {
                return sendError(res, 400, String(error));
            }
            let route: ReturnType<typeof parseRouteEntry>;
            try { route = parseRouteEntry(value); } catch (error) {
                return sendError(res, 400, `invalid provider entry for ${url || "(empty)"}: ${String(error)}`);
            }
            if (!url || !route) return sendError(res, 400, `invalid provider entry: ${url || "(empty)"}`);
            if (!isUrlLikeKey(url) && isNamedProviderRecipeShape(value)) {
                try { parseNamedProviderRecipe(value); } catch (error) {
                    return sendError(res, 400, `invalid recipe on named provider "${url}": ${String(error)}`);
                }
            }
            try { validateHttpProxy(route.proxy, biliPort); } catch (error) {
                return sendError(res, 400, `invalid provider proxy for ${url}: ${String(error)}`);
            }
            rawProviders[url] = value;
        }
    }

    let proxy: string | undefined;
    if (hasProxy) {
        if (body.upstreamProxy !== null && typeof body.upstreamProxy !== "string") {
            return sendError(res, 400, "upstreamProxy must be a string or null");
        }
        proxy = typeof body.upstreamProxy === "string" ? body.upstreamProxy.trim() || undefined : undefined;
        try { validateHttpProxy(proxy, biliPort); } catch (error) {
            return sendError(res, 400, String(error));
        }
    }
    let mode: UpstreamProxyMode | undefined;
    if (hasMode) {
        if (typeof body.upstreamProxyMode !== "string" || !["auto", "manual", "direct"].includes(body.upstreamProxyMode)) {
            return sendError(res, 400, "upstreamProxyMode must be auto, manual, or direct");
        }
        mode = parseUpstreamProxyMode(body.upstreamProxyMode);
    }
    const existingUpstream = readUpstreamSettings();
    const effectiveMode = hasMode ? mode : existingUpstream.mode;
    const effectiveProxy = hasProxy ? proxy : existingUpstream.proxy;
    if (effectiveMode === "manual" && !effectiveProxy) {
        return sendError(res, 400, "manual mode requires an upstream proxy URL");
    }

    let compress: ReturnType<typeof parseCompressSettings>;
    if (hasCompress) {
        compress = body.compress === null ? {} : parseCompressSettings(body.compress);
        if (compress === undefined) return sendError(res, 400, "invalid compress settings");
    }

    // #4899: billing prices — the pricing editor's structured save. An empty
    // prices map deletes the block (registry defaults take over again).
    let billing: ReturnType<typeof parseBillingSettings>;
    if (hasBilling) {
        billing = body.billing === null ? undefined : parseBillingSettings(body.billing);
        if (billing === undefined && body.billing !== null) return sendError(res, 400, 'invalid billing settings (expected { prices: { "<model>": { input, output?, cacheRead?, cacheWrite? } } }, prices in $/Mtok)');
    }

    // #405: the panel must be able to READ and CLEAR passthrough. An env
    // ACP_PASSTHROUGH (or --passthrough flag, which lands in env) outranks
    // the file on every reload — a file write would be a silent no-op, so
    // refuse with the exact way out instead.
    if (hasPassthrough) {
        if (body.passthrough !== null && typeof body.passthrough !== "boolean") {
            return sendError(res, 400, "passthrough must be a boolean or null");
        }
        if (passthroughState(process.env).source === "env") {
            return sendError(res, 409, "passthrough is forced by the ACP_PASSTHROUGH environment variable (or --passthrough flag); unset it and restart to change here");
        }
    }

    // #3666: dsh.* settings were removed — the wire guard now refuses dsh
    // native compaction unconditionally, so any dsh write is rejected loudly
    // instead of silently ignored (loud-reject rule for user config).
    if (hasDsh) {
        return sendError(res, 400, "dsh.* settings were removed (#3651): dsh native compaction is refused unconditionally — delete the key(s) from your config");
    }

    const hadConfigFile = existsSync(configFile());
    const prevRaw = hadConfigFile ? readFileSync(configFile(), "utf8").replace(/^\uFEFF/, "") : undefined;
    const prev = readConfig();
    const config = structuredClone(prev);
    const patchOps: Array<{ path: (string | number)[]; value: unknown }> = [];
    if (hasProviders) {
        config.providers = rawProviders;
        patchOps.push({ path: ["providers"], value: rawProviders });
    }
    if (hasProxy) {
        if (proxy) { config.upstreamProxy = proxy; patchOps.push({ path: ["upstreamProxy"], value: proxy }); }
        else { delete config.upstreamProxy; patchOps.push({ path: ["upstreamProxy"], value: undefined }); }
    }
    if (hasMode && mode) {
        config.upstreamProxyMode = mode;
        patchOps.push({ path: ["upstreamProxyMode"], value: mode });
    }
    if (hasCompress) {
        if (compress && Object.keys(compress).length > 0) { config.compress = compress; patchOps.push({ path: ["compress"], value: compress }); }
        else { delete config.compress; patchOps.push({ path: ["compress"], value: undefined }); }
    }
    if (hasPassthrough) {
        if (body.passthrough === true) { config.passthrough = true; patchOps.push({ path: ["passthrough"], value: true }); }
        else { delete config.passthrough; patchOps.push({ path: ["passthrough"], value: undefined }); }
    }
    if (hasBilling) {
        if (billing && Object.keys(billing.prices).length > 0) { config.billing = billing; patchOps.push({ path: ["billing"], value: billing }); }
        else { delete config.billing; patchOps.push({ path: ["billing"], value: undefined }); }
    }
    const restartKeys = diffRestartRequiredKeys(prev, config);
    const restartRequired = restartKeys.length > 0;
    const nextRaw = prevRaw !== undefined ? patchJsoncText(prevRaw, patchOps) : JSON.stringify(config, null, 2) + "\n";
    if (!commitConfigWithRollback(nextRaw, prevRaw, hadConfigFile, restartRequired)) return;
    const changed: string[] = [];
    if (hasProviders) changed.push(`${Object.keys(rawProviders ?? {}).length} routes`);
    if (hasProxy || hasMode) changed.push("network");
    if (hasCompress) changed.push("compress");
    if (hasBilling) changed.push("billing");
    if (hasPassthrough) changed.push("passthrough");
    log("info", `[acp-web] configuration updated (${changed.join(", ") || "none"})`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
        ok: true,
        providers: hasProviders && rawProviders ? Object.keys(rawProviders).length : undefined,
        ...(restartRequired ? { restartRequired: true, restartKeys } : {}),
    }));
}

function sendError(res: ServerResponse, status: number, message: string): void {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: message }));
}

/** #4899: the pricing editor's data source — every model the panel has seen
 *  (recent sessions), each resolved against user overrides first, then the
 *  models.dev registry snapshot. `price: null` means unpriced: the UI shows
 *  tokens only and offers manual entry, never fabricated dollars. */
export async function handlePricingGet(res: ServerResponse): Promise<void> {
    const observed = await listObservedSessionModels();
    const seen = new Map<string, string | undefined>();
    for (const s of observed) {
        let host: string | undefined;
        if (s.upstreamOrigin) {
            try { host = new URL(s.upstreamOrigin).host; } catch { host = undefined; }
        }
        if (!seen.has(s.model)) seen.set(s.model, host);
    }
    // Override keys that no recent session uses stay editable/listed so a
    // user can inspect and remove them without running the model first.
    const overrides = billingOverrides();
    for (const key of Object.keys(overrides)) if (!seen.has(key)) seen.set(key, undefined);
    const models = [...seen.entries()].map(([model, host]) => {
        const price = resolveBillingPrice(model, host);
        return {
            model,
            ...(host ? { host } : {}),
            ...(price ? { price } : { price: null }),
            ...(overrides[model] ? { override: overrides[model] as BillingPrice } : {}),
        };
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ path: configFile(), overrides, models }, null, 2));
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
    return new Promise((resolve) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > 256 * 1024) {
                req.destroy();
                resolve(undefined);
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => {
            try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { resolve(undefined); }
        });
        req.on("error", () => resolve(undefined));
    });
}
