import { createHash } from "node:crypto";
import { decodeImageDims } from "./image-tokens.js";
import { tryRescaleImageInWorker, type RescaleWorkerMime } from "./image-rescale-worker.js";

/** Trigger gate: longest edge above maxDim OR decoded bytes above this. */
const RESCALE_TRIGGER_BYTES = 100 * 1024;
/** Same-dimension already-compressed JPEG fast-skip ceiling (bytes/pixel):
 *  q=80 JPEG outputs sit around 0.20-0.35 B/px, so already-compact JPEGs at or
 *  below 0.20 B/px (e.g. 1024x1018 browser screenshots at ~150-162KB, ~0.15 B/px)
 *  cannot save >=20% without downscaling and should skip pure-JS Jimp decode. */
const JPEG_SAME_DIM_SKIP_BPP = 0.2;
/** Keep-smaller rule: adopt the re-encoding only when it saves ≥20%. */
const KEEP_RATIO = 0.8;
/** Explicit JPEG quality for already-JPEG inputs — pinned so output is deterministic. */
const JPEG_QUALITY = 80;
/** Perceptual photo transcode JPEG quality (PNG/BMP -> JPEG dual-path, Wave 4.7). */
const PHOTO_JPEG_QUALITY = 88;
/** Process-lifetime encode cache cap (unique images per process). */
const ENCODE_CACHE_MAX = 512;
/** Retained base64 payloads, excluding temporary buffers used by the codec. */
const ENCODE_CACHE_MAX_BYTES = 64 * 1024 * 1024;

type RescaledMime = RescaleWorkerMime;

const MIME_TO_JIMP: Record<string, RescaledMime> = {
    "image/png": "image/png",
    "image/jpeg": "image/jpeg",
    "image/jpg": "image/jpeg",
    "image/bmp": "image/bmp",
};

export function normalizeMime(mediaType: string | undefined): RescaledMime | undefined {
    if (typeof mediaType !== "string") return undefined;
    return MIME_TO_JIMP[mediaType.trim().toLowerCase()];
}

export function outputMimeFor(origMime: string, rescaledMime: string): string {
    return rescaledMime === normalizeMime(origMime) ? origMime : rescaledMime;
}

/** Decoded byte length of a base64 payload (exact for valid base64). */
export function b64Bytes(b64: string): number {
    const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
    return Math.max(0, Math.floor(b64.length / 4) * 3 - pad);
}

export interface RescaledImage {
    base64: string;
    width: number;
    height: number;
    origWidth: number;
    origHeight: number;
    origBytes: number;
    newBytes: number;
    mime: string;
    /** True when this result came from an actual encode (cache miss). */
    fresh: boolean;
}

// hash → pending/finished encoding. A promise map doubles as the in-flight
// de-duplication: concurrent requests for the same image share one encode.
interface EncodeCacheEntry {
    pending: Promise<RescaledImage | null>;
    bytes: number;
}
const encodeCache = new Map<string, EncodeCacheEntry>();
let encodeCacheBytes = 0;
let encodeCacheByteLimit = ENCODE_CACHE_MAX_BYTES;

function trimEncodeCache(): void {
    while (encodeCache.size > ENCODE_CACHE_MAX) {
        const oldest = encodeCache.entries().next().value;
        if (oldest === undefined) break;
        encodeCache.delete(oldest[0]);
        encodeCacheBytes -= oldest[1].bytes;
    }
    // Pending encodes have no retained output yet. Keep their de-duplication
    // entries while releasing the oldest completed payloads under pressure.
    for (const [hash, entry] of encodeCache) {
        if (encodeCacheBytes <= encodeCacheByteLimit) break;
        if (entry.bytes === 0) continue;
        encodeCache.delete(hash);
        encodeCacheBytes -= entry.bytes;
    }
}

type EncodeAttempt = RescaledImage | null | undefined;

function cacheEncode(hash: string, pending: Promise<EncodeAttempt>): Promise<RescaledImage | null> {
    const settled = pending.then(result => {
        // Worker failures are transient. Share this attempt with in-flight
        // callers, but never cache it as a completed no-op.
        if (result === undefined) {
            if (encodeCache.get(hash) === entry) encodeCache.delete(hash);
            return null;
        }
        // A cleared/evicted encode must not account bytes against a newer
        // entry with the same key, or resurrect itself after cache reset.
        if (encodeCache.get(hash) !== entry || result === null) return result;
        const bytes = result.base64.length; // base64 is ASCII: one byte per character
        if (bytes > encodeCacheByteLimit) {
            // Serve the caller but retain no oversized result; smaller useful
            // entries must not all be evicted to accommodate a single image.
            encodeCache.delete(hash);
            return result;
        }
        entry.bytes = bytes;
        encodeCacheBytes += bytes;
        trimEncodeCache();
        return result;
    });
    const entry: EncodeCacheEntry = { pending: settled, bytes: 0 };
    encodeCache.set(hash, entry);
    trimEncodeCache();
    return entry.pending;
}

// Heavy Jimp decode/resize/re-encode runs off the event loop in
// image-rescale-worker.ts; under node:test, honor explicit Jimp.read mocks.
async function doRescale(mime: RescaledMime, b64: string, origBytes: number, maxDim: number): Promise<EncodeAttempt> {
    if (process.env.NODE_TEST_CONTEXT !== undefined) {
        try {
            const mod = await import("jimp");
            if (typeof (mod.Jimp.read as { mock?: unknown }).mock === "object") {
                const img = await mod.Jimp.read(Buffer.from(b64, "base64"));
                const ow = img.width, oh = img.height;
                const scale = Math.min(1, maxDim / Math.max(ow, oh));
                if (scale >= 1 && origBytes <= RESCALE_TRIGGER_BYTES) return null;
                const tw = Math.max(1, Math.round(ow * scale)), th = Math.max(1, Math.round(oh * scale));
                if (tw !== ow || th !== oh) await img.resize({ w: tw, h: th });
                const outMime = mime === "image/bmp" ? "image/png" : mime;
                const out = outMime === "image/jpeg" ? await img.getBuffer("image/jpeg", { quality: JPEG_QUALITY }) : await img.getBuffer(outMime);
                if (out.length >= origBytes * KEEP_RATIO) return null;
                return { base64: out.toString("base64"), width: tw, height: th, origWidth: ow, origHeight: oh, origBytes, newBytes: out.length, mime: outMime, fresh: true };
            }
        } catch {
            return null;
        }
    }
    const res = await tryRescaleImageInWorker({ mime, b64, origBytes, maxDim, keepRatio: KEEP_RATIO, jpegQuality: JPEG_QUALITY, photoJpegQuality: PHOTO_JPEG_QUALITY, triggerBytes: RESCALE_TRIGGER_BYTES });
    return res ? { ...res, fresh: true } : res;
}

/** Decide + encode ONE image occurrence. Returns null when the original must
 *  be forwarded untouched (unsupported format, below the gate, low benefit,
 *  or decode failure). Cached per content hash with LRU eviction while the
 *  entry fits within the process-wide count and retained-payload limits. */
export async function rescaleImage(mediaType: string, b64: string, maxDim: number): Promise<RescaledImage | null> {
    const mime = normalizeMime(mediaType);
    if (!mime || typeof b64 !== "string" || b64.length === 0) return null;
    const origBytes = b64Bytes(b64);
    const dims = decodeImageDims(b64);
    const needsResize = dims !== undefined && Math.max(dims.w, dims.h) > maxDim;
    const gated = needsResize || origBytes > RESCALE_TRIGGER_BYTES;
    if (!gated) return null;
    if (
        mime === "image/jpeg" &&
        !needsResize &&
        dims !== undefined &&
        dims.w > 0 &&
        dims.h > 0 &&
        origBytes <= dims.w * dims.h * JPEG_SAME_DIM_SKIP_BPP
    ) {
        return null;
    }
    const hash = createHash("sha256").update(`${mime}:${maxDim}:${b64}`, "utf8").digest("hex");
    const cachedEntry = encodeCache.get(hash);
    let pending = cachedEntry?.pending;
    const cacheHit = cachedEntry !== undefined;
    if (cachedEntry !== undefined) {
        // Refresh recency for LRU eviction without disturbing byte accounting.
        encodeCache.delete(hash);
        encodeCache.set(hash, cachedEntry);
    }
    if (!pending) {
        pending = cacheEncode(hash, doRescale(mime, b64, origBytes, maxDim));
    }
    const result = await pending;
    // A cache hit serves the stored encode result again — mark it non-fresh so
    // the compression log fires exactly once per unique image (#3400 §8).
    if (result !== null && cacheHit) return { ...result, fresh: false };
    return result;
}

/** Test seam: reset cache state; an optional small budget avoids huge fixtures.
 *  Calling without arguments restores the production budget. */
export function clearRescaleEncodeCache(maxBytesForTest = ENCODE_CACHE_MAX_BYTES): void {
    encodeCache.clear();
    encodeCacheBytes = 0;
    encodeCacheByteLimit = maxBytesForTest;
}
