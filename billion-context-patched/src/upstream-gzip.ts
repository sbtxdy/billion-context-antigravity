import {
    upstreamGzipMinBytes,
    upstreamGzipMode,
    upstreamGzipNegativeTtlMs,
} from "./knobs/network.js";
import { hostIdForLog, isLoopbackHost, maskUrlForLog } from "./log-mask.js";
import { log } from "./logger.js";

const MAX_NEGATIVE_CACHE_ENTRIES = 256;
const GZIP_ERROR_PROBE_BYTES = 65_536;

// origin (lowercased scheme://host[:port]) -> expiry epoch ms
const unsupportedOrigins = new Map<string, number>();

export function _resetUpstreamGzipCacheForTest(): void {
    unsupportedOrigins.clear();
}

export function isOriginGzipUnsupported(origin: string, now = Date.now()): boolean {
    const key = origin.toLowerCase();
    const expiresAt = unsupportedOrigins.get(key);
    if (expiresAt === undefined) return false;
    if (now >= expiresAt) {
        unsupportedOrigins.delete(key);
        return false;
    }
    return true;
}

export function markOriginGzipUnsupported(
    origin: string,
    ttlMs = upstreamGzipNegativeTtlMs(),
    now = Date.now(),
): void {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return;
    const key = origin.toLowerCase();
    if (unsupportedOrigins.has(key)) unsupportedOrigins.delete(key);
    unsupportedOrigins.set(key, now + Math.floor(ttlMs));
    while (unsupportedOrigins.size > MAX_NEGATIVE_CACHE_ENTRIES) {
        const oldest = unsupportedOrigins.keys().next().value;
        if (oldest === undefined) break;
        unsupportedOrigins.delete(oldest);
    }
}

function isPrivateOrLocalIpv4(host: string): boolean {
    const parts = host.split(".");
    if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) {
        return false;
    }
    const a = Number(parts[0]);
    const b = Number(parts[1]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
}

function unwrapIpv4MappedIpv6(host: string): string | null {
    const match = /^(.*:)ffff:(.+)$/i.exec(host);
    if (!match) return null;
    const prefix = match[1]!;
    const tail = match[2]!;
    if (!/^[:0]+$/.test(prefix)) return null;
    if (!prefix.includes("::") && prefix.split(":").filter(Boolean).length !== 5) return null;
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(tail)) return tail;
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail);
    if (!hex) return null;
    const hi = Number.parseInt(hex[1]!, 16);
    const lo = Number.parseInt(hex[2]!, 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function isPrivateOrLocalHostname(rawHost: string): boolean {
    const host = rawHost.replace(/^\[|\]$/g, "").split("%", 1)[0]!.replace(/\.+$/, "").toLowerCase();
    if (!host) return true;
    if (isLoopbackHost(host)) return true;
    if (!host.includes(":")) {
        // Single-label dotless hostnames (e.g. Docker/intranet `ollama`, `vllm`) are local.
        if (!host.includes(".")) return true;
        if (
            host.endsWith(".localhost") ||
            host.endsWith(".local") ||
            host.endsWith(".lan") ||
            host.endsWith(".internal")
        ) {
            return true;
        }
        return isPrivateOrLocalIpv4(host);
    }
    // IPv6 unspecified/loopback, ULA (fc00::/7), link-local (fe80::/10),
    // and IPv4-mapped IPv6 (::ffff:127.0.0.1 / ::ffff:7f00:1).
    if (host === "::" || /^(?:0{0,4}:){1,7}0{0,4}$/.test(host) || /^(?:0{0,4}:){1,7}0{0,3}1$/.test(host)) {
        return true;
    }
    if (/^(?:fc|fd|fe[89ab])/i.test(host)) return true;
    const mappedIpv4 = unwrapIpv4MappedIpv6(host);
    if (mappedIpv4 !== null) {
        return isLoopbackHost(mappedIpv4) || isPrivateOrLocalIpv4(mappedIpv4);
    }
    return false;
}

/** True when `hostname` is a remote/public cross-border target eligible for
 *  automatic request-body gzip compression in `auto` mode. */
export function isCrossBorderGzipEligibleHost(hostname: string): boolean {
    return !isPrivateOrLocalHostname(hostname);
}

function isJsonContentType(value: string | undefined): boolean {
    if (!value) return false;
    const mime = value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    return mime === "application/json" || mime === "text/json" || (mime.startsWith("application/") && mime.endsWith("+json"));
}

function hasBodySignatureHeader(lowerHeaders: Map<string, string>): boolean {
    if (lowerHeaders.has("x-sdk-content-sha256") || lowerHeaders.has("x-amz-content-sha256")) {
        return true;
    }
    const auth = lowerHeaders.get("authorization");
    if (auth && /^(?:SDK-HMAC-SHA256|AWS4-HMAC-SHA256)\b/i.test(auth.trim())) {
        return true;
    }
    return false;
}

interface UpstreamGzipPlan {
    origin: string;
    rawBody: string | Buffer | Uint8Array;
    rawBytes: number;
}

export function selectUpstreamGzipPlan(
    url: string,
    req: {
        method?: string;
        headers: Record<string, string>;
        body?: unknown;
    },
    now = Date.now(),
): UpstreamGzipPlan | null {
    const mode = upstreamGzipMode();
    if (mode === "off") return null;

    const method = (req.method ?? "GET").toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return null;

    const body = req.body;
    let rawBody: string | Buffer | Uint8Array;
    let rawBytes: number;
    if (typeof body === "string") {
        rawBody = body;
        rawBytes = Buffer.byteLength(body, "utf8");
    } else if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
        rawBody = body;
        rawBytes = body.byteLength;
    } else {
        return null;
    }

    if (rawBytes < upstreamGzipMinBytes()) return null;

    let parsedUrl: URL;
    try {
        parsedUrl = new URL(url);
    } catch {
        return null;
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") return null;
    if (mode === "auto" && !isCrossBorderGzipEligibleHost(parsedUrl.hostname)) return null;

    const origin = parsedUrl.origin.toLowerCase();
    if (isOriginGzipUnsupported(origin, now)) return null;

    const lowerHeaders = new Map<string, string>();
    for (const [k, v] of Object.entries(req.headers)) {
        lowerHeaders.set(k.toLowerCase(), v);
    }
    const existingEncoding = lowerHeaders.get("content-encoding")?.trim().toLowerCase();
    if (existingEncoding && existingEncoding !== "identity") return null;
    if (hasBodySignatureHeader(lowerHeaders)) return null;
    if (!isJsonContentType(lowerHeaders.get("content-type"))) return null;

    return { origin, rawBody, rawBytes };
}

/** Return a copy of `headers` with `content-encoding: gzip` set and any stale
 *  `content-length` / `content-encoding` variants removed (caller object is
 *  never mutated). */
export function applyGzipRequestHeaders(headers: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
        const lower = k.toLowerCase();
        if (lower === "content-length" || lower === "content-encoding") continue;
        out[k] = v;
    }
    out["content-encoding"] = "gzip";
    return out;
}

const EXPLICIT_ENCODING_REJECT_RE =
    /content[-_\s]?encoding|unsupported\s+(?:media|encoding|compression)|invalid\s+(?:content[-_\s]?)?encoding|\bgzip\b|decompress(?:ion)?|compression\s+(?:is\s+)?not\s+supported/i;

const BINARY_JSON_PARSE_ERROR_RE =
    /unable to parse json|cannot parse json|failed to parse json|unexpected token|unexpected character|invalid character|invalid json|malformed json|json\.parse|syntax\s*error|invalid\s+utf-?8|utf-?8\s+decode/i;

const POST_PARSE_SCHEMA_OR_LIMIT_RE =
    /unknown name|cannot find field|context[\s_-]?length|token[\s_-]?limit|max[\s_-]?tokens|exceeds.*limit|model\s+(?:not\s+found|does\s+not\s+exist)/i;

interface GzipRejectionVerdict {
    shouldFallback: boolean;
    cacheOnAnyRetryOutcome: boolean;
}

export function classifyGzipRejection(status: number, bodyText: string): GzipRejectionVerdict {
    if (status === 415 || status === 501) {
        return { shouldFallback: true, cacheOnAnyRetryOutcome: true };
    }
    if (status !== 400) {
        return { shouldFallback: false, cacheOnAnyRetryOutcome: false };
    }
    if (EXPLICIT_ENCODING_REJECT_RE.test(bodyText)) {
        return { shouldFallback: true, cacheOnAnyRetryOutcome: true };
    }
    const trimmed = bodyText.trim();
    if (trimmed.length === 0 || /^(?:bad request|malformed request)\.?$/i.test(trimmed)) {
        return { shouldFallback: true, cacheOnAnyRetryOutcome: false };
    }
    if (BINARY_JSON_PARSE_ERROR_RE.test(trimmed) && !POST_PARSE_SCHEMA_OR_LIMIT_RE.test(trimmed)) {
        return { shouldFallback: true, cacheOnAnyRetryOutcome: false };
    }
    return { shouldFallback: false, cacheOnAnyRetryOutcome: false };
}

interface BodyProbeResult {
    complete: boolean;
    text: string;
    rebuildResponse: () => Response;
    cancelRemainder: () => Promise<void>;
}

async function probeResponseBodyPrefix(response: Response, maxBytes: number): Promise<BodyProbeResult> {
    if (!response.body) {
        return {
            complete: true,
            text: "",
            rebuildResponse: () =>
                new Response(null, {
                    status: response.status,
                    statusText: response.statusText,
                    headers: response.headers,
                }),
            cancelRemainder: async () => undefined,
        };
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let complete = false;
    try {
        while (total < maxBytes) {
            const { done, value } = await reader.read();
            if (done) {
                complete = true;
                break;
            }
            chunks.push(value);
            total += value.byteLength;
        }
    } catch (err) {
        try { reader.releaseLock(); } catch { /* ignore */ }
        throw err;
    }
    if (complete) {
        reader.releaseLock();
        const combined = Buffer.concat(chunks, total);
        return {
            complete: true,
            text: combined.toString("utf8"),
            rebuildResponse: () =>
                new Response(new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength), {
                    status: response.status,
                    statusText: response.statusText,
                    headers: response.headers,
                }),
            cancelRemainder: async () => undefined,
        };
    }
    let prefixIndex = 0;
    const stitched = new ReadableStream<Uint8Array>({
        async pull(controller) {
            if (prefixIndex < chunks.length) {
                controller.enqueue(chunks[prefixIndex++]!);
                return;
            }
            try {
                const { done, value } = await reader.read();
                if (done) {
                    reader.releaseLock();
                    controller.close();
                    return;
                }
                controller.enqueue(value);
            } catch (err) {
                try { reader.releaseLock(); } catch { /* ignore */ }
                controller.error(err);
            }
        },
        async cancel(reason) {
            try {
                await reader.cancel(reason);
            } catch {
                /* already closed */
            } finally {
                try { reader.releaseLock(); } catch { /* ignore */ }
            }
        },
    });
    return {
        complete: false,
        text: "",
        rebuildResponse: () =>
            new Response(stitched, {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers,
            }),
        cancelRemainder: async () => {
            try {
                await reader.cancel();
            } catch {
                /* ignore */
            } finally {
                try { reader.releaseLock(); } catch { /* ignore */ }
            }
        },
    };
}

interface GzipFallbackContext {
    url: string;
    origin: string;
    response: Response;
    signal: AbortSignal;
    resetPhase1Timer: () => void;
    retryUncompressed: () => Promise<Response>;
}

/** Adaptive probe fallback: when an upstream rejects a gzipped request with
 *  415 / 501 or an encoding/parse 400, transparently retry uncompressed once
 *  and populate the per-origin negative cache with TTL so subsequent sends
 *  skip gzip with zero retry cost. Non-encoding 400s return verbatim. */
export async function maybeFallbackFromGzipRejection(ctx: GzipFallbackContext): Promise<Response> {
    const { url, origin, response, signal, resetPhase1Timer, retryUncompressed } = ctx;
    if (response.status === 415 || response.status === 501) {
        if (response.body) await response.body.cancel().catch(() => undefined);
        if (signal.aborted) {
            throw signal.reason ?? new DOMException("upstream request aborted", "AbortError");
        }
        const ttlMs = upstreamGzipNegativeTtlMs();
        markOriginGzipUnsupported(origin, ttlMs);
        log(
            "warn",
            `[upstream-gzip] ${maskUrlForLog(url)} rejected gzipped request (HTTP ${response.status}); retrying uncompressed and caching ${hostIdForLog(origin)} unsupported (TTL=${Math.round(ttlMs / 1000)}s)`,
        );
        resetPhase1Timer();
        return retryUncompressed();
    }

    if (response.status !== 400) return response;

    const probe = await probeResponseBodyPrefix(response, GZIP_ERROR_PROBE_BYTES);
    if (!probe.complete) {
        return probe.rebuildResponse();
    }
    const verdict = classifyGzipRejection(400, probe.text);
    if (!verdict.shouldFallback) {
        return probe.rebuildResponse();
    }
    await probe.cancelRemainder();
    if (signal.aborted) {
        throw signal.reason ?? new DOMException("upstream request aborted", "AbortError");
    }
    log(
        "info",
        `[upstream-gzip] ${maskUrlForLog(url)} returned HTTP 400 matching gzip/encoding rejection; retrying uncompressed`,
    );
    resetPhase1Timer();
    const retried = await retryUncompressed();
    if (verdict.cacheOnAnyRetryOutcome || retried.ok || retried.status !== 400) {
        const ttlMs = upstreamGzipNegativeTtlMs();
        markOriginGzipUnsupported(origin, ttlMs);
        log(
            "warn",
            `[upstream-gzip] disabled outbound gzip for ${hostIdForLog(origin)} after uncompressed fallback (HTTP ${retried.status}, TTL=${Math.round(ttlMs / 1000)}s)`,
        );
    }
    return retried;
}
