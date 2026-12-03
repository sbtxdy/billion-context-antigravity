import { createHash } from "node:crypto";

const DIGEST_SKIPPED_KEYS: Readonly<Record<string, true>> = { storageMode: true, tailGaps: true };

export function canonicalize(value: unknown): unknown {
    return canonicalizeWithContext(value, undefined);
}

function canonicalizeWithContext(value: unknown, key: string | undefined): unknown {
    if (Array.isArray(value)) return value.map((v) => canonicalizeWithContext(v, undefined));
    if (value instanceof Map) return { __map__: [...value.entries()].map(([k, v]) => [k, canonicalizeWithContext(v, undefined)]) };
    if (value instanceof Set) return { __set__: [...value.values()].map((v) => canonicalizeWithContext(v, undefined)) };
    if (value && typeof value === "object") {
        const out: Record<string, unknown> = {};
        const record = value as Record<string, unknown>;
        for (const k of Object.keys(record).sort()) {
            const v = record[k];
            if (Object.hasOwn(DIGEST_SKIPPED_KEYS, k)) continue;
            const normalized = canonicalizeWithContext(v, k);
            if (k === "__proto__") {
                Object.defineProperty(out, k, { value: normalized, enumerable: true, writable: true, configurable: true });
            } else {
                out[k] = normalized;
            }
        }
        return out;
    }
    return canonicalScalar(value, key);
}

function canonicalScalar(value: unknown, key: string | undefined): unknown {
    if (key === "biliVersion" && typeof value === "string") return "__VER__";
    if (typeof value === "number" && Number.isFinite(value) && value > 1_600_000_000_000) return "__TS__";
    if (typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return "__UUID__";
    return value;
}

export function sha256(s: string): string {
    return createHash("sha256").update(s, "utf8").digest("hex");
}

export function sortObjectKeys(v: unknown): unknown {
    if (Array.isArray(v)) return v.map(sortObjectKeys);
    if (v && typeof v === "object" && !(v instanceof Map) && !(v instanceof Set)) {
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(v as Record<string, unknown>).sort()) out[k] = sortObjectKeys((v as Record<string, unknown>)[k]);
        return out;
    }
    return v;
}
