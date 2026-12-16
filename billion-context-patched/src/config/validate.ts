import { readFileSync } from "node:fs";
import { parseBillingSettings } from "../billing.js";
import {
    collectInertAntigravityConfigKeys,
    collectUnknownTopLevelKeys,
    COMPRESS_SETTING_FIELDS,
    parseBiliConfig,
} from "./file.js";
import { parseCompressSettings } from "./parse-compress.js";
import {
    parseCacheKeepaliveSettings,
    parseRouteEntry,
    rejectLegacyRoute,
} from "./parse-route.js";

type ConfigValidationResult = {
    ok: boolean;
    errors: string[];
    warnings: string[];
};

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const OBJECT_BLOCKS = ["sessions", "storage", "guardrails", "network", "persist", "diagnostics"] as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}

function describeCompressFailure(raw: unknown, label: string): string {
    if (!isPlainObject(raw)) return `${label} must be a JSON object`;
    const unknownKeys = Object.keys(raw).filter(
        (key) => raw[key] !== undefined && !COMPRESS_SETTING_FIELDS.has(key),
    );
    if (unknownKeys.length > 0) {
        return `${label} has unknown key(s): ${unknownKeys.join(", ")}`;
    }
    return `${label} failed runtime validation (check field types and numeric/percent ranges)`;
}

/** Strictly read-only config validator shared by `bili validate-config` and
 *  Windows `-Diagnose`. Never writes files, opens SQLite, or leaks local paths. */
export function validateConfigObject(parsed: unknown): ConfigValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!isPlainObject(parsed)) {
        return { ok: false, errors: ["root config value must be a JSON object"], warnings };
    }

    if (parsed.host !== undefined && parsed.host !== null) {
        if (typeof parsed.host !== "string" || parsed.host.trim().length === 0) {
            errors.push("host must be a non-empty loopback address");
        } else {
            const h = parsed.host.trim().toLowerCase();
            if (!LOOPBACK_HOSTS.has(h)) {
                errors.push("non-loopback bind host violates loopback-only rule (must be 127.0.0.1, localhost, or ::1)");
            }
        }
    }

    if (parsed.port !== undefined && parsed.port !== null) {
        if (
            typeof parsed.port !== "number" ||
            !Number.isInteger(parsed.port) ||
            parsed.port < 1 ||
            parsed.port > 65535
        ) {
            errors.push("port must be an integer between 1 and 65535");
        }
    }

    if (parsed.compress !== undefined && parsed.compress !== null) {
        if (parseCompressSettings(parsed.compress) === undefined) {
            errors.push(describeCompressFailure(parsed.compress, "compress"));
        }
    }

    if (parsed.billing !== undefined && parsed.billing !== null) {
        if (parseBillingSettings(parsed.billing) === undefined) {
            errors.push('invalid billing block (expected { prices: { "<model>": { input, output?, cacheRead?, cacheWrite? } } })');
        }
    }

    if (parsed.cacheKeepalive !== undefined && parsed.cacheKeepalive !== null) {
        if (!isPlainObject(parsed.cacheKeepalive)) {
            errors.push("cacheKeepalive must be a JSON object");
        } else if (Object.keys(parsed.cacheKeepalive).length > 0) {
            try {
                if (parseCacheKeepaliveSettings(parsed.cacheKeepalive) === undefined) {
                    errors.push("invalid cacheKeepalive block");
                }
            } catch (err) {
                errors.push(`invalid cacheKeepalive block: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
    }

    for (const block of OBJECT_BLOCKS) {
        const val = parsed[block];
        if (val !== undefined && val !== null && !isPlainObject(val)) {
            errors.push(`${block} must be a JSON object`);
        }
    }

    if (parsed.providers !== undefined && parsed.providers !== null) {
        if (!isPlainObject(parsed.providers)) {
            errors.push("providers must be a JSON object");
        } else {
            for (const [key, entry] of Object.entries(parsed.providers)) {
                const safeKey = key.startsWith("http://") || key.startsWith("https://") ? key : `provider "${key || "(empty)"}"`;
                try {
                    rejectLegacyRoute(key, entry);
                } catch (err) {
                    errors.push(err instanceof Error ? err.message : String(err));
                    continue;
                }
                if (!isPlainObject(entry)) {
                    errors.push(`invalid provider entry for ${safeKey}: expected JSON object`);
                    continue;
                }
                if (entry.compress !== undefined && entry.compress !== null && parseCompressSettings(entry.compress) === undefined) {
                    errors.push(describeCompressFailure(entry.compress, `providers[${safeKey}].compress`));
                }
                if (entry.models !== undefined && entry.models !== null) {
                    if (!isPlainObject(entry.models)) {
                        errors.push(`providers[${safeKey}].models must be a JSON object`);
                    } else {
                        for (const [modelName, modelVal] of Object.entries(entry.models)) {
                            if (isPlainObject(modelVal) && modelVal.compress !== undefined && modelVal.compress !== null) {
                                if (parseCompressSettings(modelVal.compress) === undefined) {
                                    errors.push(describeCompressFailure(modelVal.compress, `providers[${safeKey}].models["${modelName}"].compress`));
                                }
                            }
                        }
                    }
                }
                try {
                    const route = parseRouteEntry(entry);
                    if (!key || !route) {
                        errors.push(`invalid provider entry for ${safeKey}`);
                    }
                } catch (err) {
                    errors.push(`invalid provider entry for ${safeKey}: ${err instanceof Error ? err.message : String(err)}`);
                }
            }
        }
    }

    const unknownKeys = collectUnknownTopLevelKeys(parsed);
    if (unknownKeys.length > 0) {
        const misplaced = unknownKeys.filter((k) => COMPRESS_SETTING_FIELDS.has(k));
        const hint = misplaced.length > 0
            ? ` (${misplaced.map((k) => `"${k}" belongs under "compress"`).join("; ")})`
            : "";
        warnings.push(`unknown top-level key(s): ${unknownKeys.join(", ")}${hint}`);
    }

    const inertKeys = collectInertAntigravityConfigKeys(parsed);
    if (inertKeys.length > 0) {
        warnings.push(`inert upstream-only key(s) in Antigravity mode: ${inertKeys.join(", ")}`);
    }

    return { ok: errors.length === 0, errors, warnings };
}

export function validateConfigFile(filePath: string): ConfigValidationResult {
    let raw: string;
    try {
        raw = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        return {
            ok: false,
            errors: [code === "ENOENT" ? "config file not found" : `failed to read config file (${code ?? "IO_ERROR"})`],
            warnings: [],
        };
    }
    let parsed: unknown;
    try {
        parsed = parseBiliConfig(raw);
    } catch (err) {
        return {
            ok: false,
            errors: [`JSONC parse error: ${err instanceof Error ? err.message : String(err)}`],
            warnings: [],
        };
    }
    return validateConfigObject(parsed);
}
