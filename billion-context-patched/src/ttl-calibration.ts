/**
 * Cross-session empirical upstream prompt-cache TTL interval calibration.
 *
 * Strictly observational: records `(gapMs, outcome)` around warm cache hits
 * and unexplained byte-stable cold misses per `(origin, modelFamily)` and
 * persists bounded snapshots to SQLite `kv_store`. Never alters requests or
 * triggers keepalive pings.
 */
import { kvStore } from "./persist.js";
import { persistDebounceMs, persistMaxDelayMs } from "./knobs.js";
import { normalizeUpstreamOrigin } from "./util.js";

const TTL_NS = "ttl-calibration";
const TTL_KEY = "v3";
const LEGACY_TTL_KEYS = ["v1", "v2"] as const;

const DEFAULT_STATUS_TTL_MS = 300_000;
const DEFAULT_LEDGER_TTL_GAP_MS = 600_000;
const MIN_CALIBRATED_TTL_MS = 300_000;
const MAX_CALIBRATED_TTL_MS = 3_600_000;
const MAX_IDLE_COLD_CALIBRATED_MS = 25 * 60_000;
const MIN_WARM_GAP_MS = 30_000;
const MIN_COLD_GAP_MS = 60_000;
const MAX_SAMPLES_PER_KEY = 64;
const MAX_SAMPLES_PER_OUTCOME = 32;
const WARM_HIGH_BAND_MIN_MS = [3 * 60_000, 8 * 60_000, 15 * 60_000, 30 * 60_000] as const;
const MAX_WARM_PER_HIGH_BAND = 4;
const COLD_HIGH_BAND_MIN_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000] as const;
const MAX_COLD_PER_HIGH_BAND = 4;
const MAX_SAMPLE_AGE_RELATIVE_MS = 7 * 24 * 60 * 60_000;
const MAX_KEYS = 32;
const DEFAULT_COLD_SAFETY_MULTIPLIER = 1.15;
const MIN_COLD_SAFETY_MULTIPLIER = 1;
const MAX_COLD_SAFETY_MULTIPLIER = 4;

interface ConfirmedColdThreshold {
    thresholdMs: number;
    coldAnchorMs: number;
    warmBoundMs: number;
    warmSamples: number;
    coldSamples: number;
}

interface TtlSample {
    gapMs: number;
    outcome: "warm" | "cold";
    ts: number;
}

export interface TtlStatusView {
    effectiveTtlSec: number;
    source: "calibrated" | "lower-bound" | "default";
    confidence: "high" | "medium" | "low" | "none";
    warmSamples: number;
    coldSamples: number;
    lowerBoundSec: number | null;
    upperBoundSec: number | null;
    remainingSec: number | null;
    state: "warm" | "expiring" | "expired" | "unknown";
    lastSampleAt: number | null;
}

const VARIANT_SUFFIX_RE = /(?:-(?:interleaved-thinking|thinking|reasoning|extended|tiered|fast|xhigh|high|medium|low))+$/i;

const buckets = new Map<string, TtlSample[]>();
let timer: NodeJS.Timeout | null = null;
let pendingSince: number | null = null;
let hydrated = false;
let legacyCleaned = false;
let kvChain: Promise<void> = Promise.resolve();

function normalizeModelFamily(model: string | undefined): string {
    if (!model) return "default";
    const trimmed = model.trim();
    if (!trimmed) return "default";
    const slash = trimmed.lastIndexOf("/");
    const base = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
    const stripped = base.replace(VARIANT_SUFFIX_RE, "").toLowerCase();
    return (stripped || base.toLowerCase()).slice(0, 96);
}

function ttlBucketKey(upstream?: string, model?: string): string {
    const origin = normalizeUpstreamOrigin(upstream) || "default";
    const family = normalizeModelFamily(model);
    return `${origin}|${family}`;
}

function clampMs(v: number, lo: number, hi: number): number {
    return Math.min(hi, Math.max(lo, v));
}

function highBandIndex(gapMs: number, bands: readonly number[]): number {
    for (let b = bands.length - 1; b >= 0; b--) {
        if (gapMs >= bands[b]!) return b;
    }
    return -1;
}

function stratifySamples(
    sorted: readonly TtlSample[],
    maxCount: number,
    bands: readonly number[],
    maxPerBand: number,
): TtlSample[] {
    if (sorted.length <= maxCount) return sorted.slice();
    const bandIndices: number[][] = bands.map(() => []);
    for (let i = 0; i < sorted.length; i++) {
        const band = highBandIndex(sorted[i]!.gapMs, bands);
        if (band >= 0) bandIndices[band]!.push(i);
    }
    const chosen = new Set<number>();
    for (const indices of bandIndices) {
        const keep = indices.slice(-maxPerBand);
        for (const idx of keep) chosen.add(idx);
    }
    for (let i = sorted.length - 1; i >= 0 && chosen.size < maxCount; i--) {
        chosen.add(i);
    }
    return Array.from(chosen)
        .sort((a, b) => a - b)
        .map((idx) => sorted[idx]!);
}

/** Keep separate quotas for warm and cold outcomes so high-frequency warm hits
 *  never evict rare cold-miss upper-bound samples, and stratify both warm and
 *  cold retention across high-gap bands so bursts of short-gap noise never
 *  evict long-gap survival/expiry evidence. Also drops samples older than 7d
 *  relative to the bucket's newest observation so stale telemetry decays
 *  automatically. */
function capBalancedSamples(samples: readonly TtlSample[]): TtlSample[] {
    let latestTs = 0;
    for (const s of samples) {
        if (s.ts > latestTs) latestTs = s.ts;
    }
    const freshCutoff = latestTs > 0 ? latestTs - MAX_SAMPLE_AGE_RELATIVE_MS : 0;
    const warm: TtlSample[] = [];
    const cold: TtlSample[] = [];
    for (const s of samples) {
        if (s.ts < freshCutoff) continue;
        if (s.outcome === "warm") warm.push(s);
        else cold.push(s);
    }
    warm.sort((a, b) => a.ts - b.ts);
    cold.sort((a, b) => a.ts - b.ts);
    const keptWarm = stratifySamples(warm, MAX_SAMPLES_PER_OUTCOME, WARM_HIGH_BAND_MIN_MS, MAX_WARM_PER_HIGH_BAND);
    const keptCold = stratifySamples(cold, MAX_SAMPLES_PER_OUTCOME, COLD_HIGH_BAND_MIN_MS, MAX_COLD_PER_HIGH_BAND);
    const merged = [...keptWarm, ...keptCold];
    merged.sort((a, b) => a.ts - b.ts);
    return merged.length > MAX_SAMPLES_PER_KEY ? merged.slice(-MAX_SAMPLES_PER_KEY) : merged;
}

function parseBuckets(raw: unknown, opts?: { warmOnly?: boolean }): Map<string, TtlSample[]> {
    const out = new Map<string, TtlSample[]>();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    const rec = (raw as { buckets?: unknown }).buckets;
    if (!rec || typeof rec !== "object" || Array.isArray(rec)) return out;
    const warmOnly = opts?.warmOnly === true;
    for (const [k, list] of Object.entries(rec as Record<string, unknown>)) {
        if (!k || k.length > 256 || !Array.isArray(list)) continue;
        const cleaned: TtlSample[] = [];
        for (const item of list) {
            if (!item || typeof item !== "object" || Array.isArray(item)) continue;
            const s = item as Record<string, unknown>;
            if (
                typeof s.gapMs === "number" && Number.isFinite(s.gapMs) && s.gapMs >= 0 &&
                (s.outcome === "warm" || s.outcome === "cold") &&
                typeof s.ts === "number" && Number.isFinite(s.ts) && s.ts > 0
            ) {
                if (warmOnly && s.outcome !== "warm") continue;
                const gapMs = Math.round(s.gapMs);
                if (s.outcome === "warm" && gapMs < MIN_WARM_GAP_MS) continue;
                if (s.outcome === "cold" && gapMs < MIN_COLD_GAP_MS) continue;
                cleaned.push({ gapMs, outcome: s.outcome, ts: Math.floor(s.ts) });
            }
        }
        if (cleaned.length > 0) {
            cleaned.sort((a, b) => a.ts - b.ts);
            out.set(k, capBalancedSamples(cleaned));
        }
    }
    return out;
}

function mergeSampleLists(a: readonly TtlSample[], b: readonly TtlSample[]): TtlSample[] {
    const seen = new Set<string>();
    const combined: TtlSample[] = [];
    for (const list of [a, b]) {
        for (const s of list) {
            const key = `${s.ts}|${s.gapMs}|${s.outcome}`;
            if (seen.has(key)) continue;
            seen.add(key);
            combined.push(s);
        }
    }
    combined.sort((x, y) => x.ts - y.ts);
    return capBalancedSamples(combined);
}

function enforceBucketCap(map: Map<string, TtlSample[]>): void {
    while (map.size > MAX_KEYS) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
    }
}

function serializeBuckets(): Record<string, TtlSample[]> {
    const obj: Record<string, TtlSample[]> = {};
    for (const [k, list] of buckets.entries()) {
        if (list.length > 0) obj[k] = list;
    }
    return obj;
}

function persistSnapshotNow(): Promise<void> {
    const store = kvStore();
    if (!store) return Promise.resolve();
    kvChain = kvChain.then(async () => {
        const existing = parseBuckets(await store.getKvAsync(TTL_NS, TTL_KEY));
        for (const [k, remoteList] of existing.entries()) {
            const localList = buckets.get(k);
            buckets.set(k, localList ? mergeSampleLists(remoteList, localList) : remoteList);
        }
        enforceBucketCap(buckets);
        await store.setKvAsync(TTL_NS, TTL_KEY, { version: 3, buckets: serializeBuckets() });
        if (!legacyCleaned && typeof store.deleteKvAsync === "function") {
            legacyCleaned = true;
            for (const legacyKey of LEGACY_TTL_KEYS) {
                await store.deleteKvAsync(TTL_NS, legacyKey).catch(() => {});
            }
        }
    }).catch(() => {
        // Fail-open: never disturb proxy traffic on kv_store write contention.
    });
    return kvChain;
}

function schedulePersist(): void {
    const now = Date.now();
    if (pendingSince === null) pendingSince = now;
    if (timer) clearTimeout(timer);
    const budget = persistMaxDelayMs() - (now - pendingSince);
    timer = setTimeout(() => {
        timer = null;
        pendingSince = null;
        void persistSnapshotNow();
    }, Math.max(0, Math.min(persistDebounceMs(), budget)));
    timer.unref?.();
}

export function recordTtlObservation(input: {
    upstream?: string;
    model?: string;
    gapMs: number;
    outcome: "warm" | "cold";
    ts?: number;
}): boolean {
    if (!Number.isFinite(input.gapMs) || input.gapMs < 0) return false;
    const gapMs = Math.round(input.gapMs);
    if (input.outcome === "warm" && gapMs < MIN_WARM_GAP_MS) return false;
    if (input.outcome === "cold" && gapMs < MIN_COLD_GAP_MS) return false;
    const ts = typeof input.ts === "number" && Number.isFinite(input.ts) && input.ts > 0 ? Math.floor(input.ts) : Date.now();
    const key = ttlBucketKey(input.upstream, input.model);
    const existing = buckets.get(key) ?? [];
    if (buckets.has(key)) buckets.delete(key);
    existing.push({ gapMs, outcome: input.outcome, ts });
    const bounded = capBalancedSamples(existing);
    buckets.set(key, bounded);
    enforceBucketCap(buckets);
    schedulePersist();
    return true;
}

function computeInterval(samples: readonly TtlSample[]): {
    effectiveTtlMs: number;
    source: "calibrated" | "lower-bound" | "default";
    confidence: "high" | "medium" | "low" | "none";
    warmSamples: number;
    coldSamples: number;
    lowerBoundMs: number | null;
    upperBoundMs: number | null;
} {
    const warmGaps = samples
        .filter((s) => s.outcome === "warm" && s.gapMs >= MIN_WARM_GAP_MS)
        .map((s) => s.gapMs)
        .sort((a, b) => a - b);
    const coldGaps = samples
        .filter((s) => s.outcome === "cold" && s.gapMs >= MIN_COLD_GAP_MS)
        .map((s) => s.gapMs)
        .sort((a, b) => a - b);

    const lowerBoundMs =
        warmGaps.length === 0
            ? null
            : warmGaps.length >= 5
                ? Math.max(warmGaps[Math.floor((warmGaps.length - 1) * 0.9)]!, warmGaps[warmGaps.length - 2]!)
                : warmGaps[warmGaps.length - 1]!;
    const coldAboveLower = lowerBoundMs !== null
        ? coldGaps.filter((g) => g > lowerBoundMs)
        : coldGaps;
    const cleanColdGaps =
        lowerBoundMs !== null &&
        coldAboveLower.length >= 2 &&
        coldAboveLower.length >= Math.ceil(coldGaps.length * 0.5)
            ? coldAboveLower
            : coldGaps;
    const upperBoundMs =
        cleanColdGaps.length === 0
            ? null
            : cleanColdGaps.length >= 5
                ? cleanColdGaps[Math.max(1, Math.floor((cleanColdGaps.length - 1) * 0.1))]!
                : cleanColdGaps[0]!;

    if (warmGaps.length >= 3 && coldGaps.length >= 2 && lowerBoundMs !== null && upperBoundMs !== null && lowerBoundMs < upperBoundMs) {
        return {
            effectiveTtlMs: clampMs(Math.round((lowerBoundMs + upperBoundMs) / 2), MIN_CALIBRATED_TTL_MS, MAX_CALIBRATED_TTL_MS),
            source: "calibrated",
            confidence: warmGaps.length >= 5 && coldGaps.length >= 3 ? "high" : "medium",
            warmSamples: warmGaps.length,
            coldSamples: coldGaps.length,
            lowerBoundMs,
            upperBoundMs,
        };
    }

    if (warmGaps.length >= 3 && lowerBoundMs !== null && lowerBoundMs > DEFAULT_STATUS_TTL_MS) {
        return {
            effectiveTtlMs: clampMs(lowerBoundMs, MIN_CALIBRATED_TTL_MS, MAX_CALIBRATED_TTL_MS),
            source: "lower-bound",
            confidence: "low",
            warmSamples: warmGaps.length,
            coldSamples: coldGaps.length,
            lowerBoundMs,
            upperBoundMs,
        };
    }

    return {
        effectiveTtlMs: DEFAULT_STATUS_TTL_MS,
        source: "default",
        confidence: "none",
        warmSamples: warmGaps.length,
        coldSamples: coldGaps.length,
        lowerBoundMs,
        upperBoundMs,
    };
}

export function getEffectiveTtlThresholdMs(upstream?: string, model?: string): number {
    const samples = buckets.get(ttlBucketKey(upstream, model));
    if (!samples || samples.length === 0) return DEFAULT_LEDGER_TTL_GAP_MS;
    const est = computeInterval(samples);
    return est.source === "calibrated" ? est.effectiveTtlMs : DEFAULT_LEDGER_TTL_GAP_MS;
}

/**
 * Conservative empirical threshold after which the upstream prompt cache for
 * `(upstream, modelFamily)` is reliably past its TTL expiry. Requires at least
 * 3 warm hits and 2 clean cold misses above the observed warm bound (`warmMaxMs`,
 * filtering out mid-window random evictions and isolated warm outliers), taking
 * a 20th-percentile anchor capped at 25 min when `warmBoundMs < 25 min` (or
 * 60 min / `warmBoundMs + 1` when longer) times a safety multiplier so hot
 * caches are never broken prematurely while single long-idle/sleep outliers
 * cannot inflate the threshold. Returns `null` when uncalibrated or noisy.
 */
export function getConfirmedColdThresholdMs(
    upstream?: string,
    model?: string,
    safetyMultiplier = DEFAULT_COLD_SAFETY_MULTIPLIER,
): ConfirmedColdThreshold | null {
    const samples = buckets.get(ttlBucketKey(upstream, model));
    if (!samples || samples.length === 0) return null;

    const warmGaps = samples
        .filter((s) => s.outcome === "warm" && s.gapMs >= MIN_WARM_GAP_MS)
        .map((s) => s.gapMs)
        .sort((a, b) => a - b);
    const coldGaps = samples
        .filter((s) => s.outcome === "cold" && s.gapMs >= MIN_COLD_GAP_MS)
        .map((s) => s.gapMs)
        .sort((a, b) => a - b);

    if (warmGaps.length < 3 || coldGaps.length < 2) return null;

    let warmBoundMs = warmGaps[warmGaps.length - 1]!;
    let coldAboveWarm = coldGaps.filter((g) => g > warmBoundMs);
    if (coldAboveWarm.length < 2 || coldAboveWarm.length < Math.ceil(coldGaps.length * 0.5)) {
        // Resist a single isolated warm outlier (e.g. sleep/wake clock skew >= 3x for
        // 4..7 warm samples or >= 2.5x for >= 8 warm samples) blinding a clean bucket
        // for 7 days, without downgrading corroborated multi-sample long-TTL tails.
        if (warmGaps.length >= 4) {
            const secondMaxMs = warmGaps[warmGaps.length - 2]!;
            const outlierRatio = warmGaps.length >= 8 ? 2.5 : 3;
            if (warmBoundMs >= secondMaxMs * outlierRatio) {
                const coldAboveSecond = coldGaps.filter((g) => g > secondMaxMs);
                if (
                    coldAboveSecond.length >= 2 &&
                    coldAboveSecond.length >= Math.ceil(coldGaps.length * 0.65)
                ) {
                    warmBoundMs = secondMaxMs;
                    coldAboveWarm = coldAboveSecond;
                }
            }
        }
    }
    if (coldAboveWarm.length < 2 || coldAboveWarm.length < Math.ceil(coldGaps.length * 0.5)) {
        return null;
    }

    const anchorIdx = Math.floor((coldAboveWarm.length - 1) * 0.2);
    const rawColdAnchorMs = coldAboveWarm[anchorIdx]!;
    const cappedColdAnchorMs =
        warmBoundMs < MAX_IDLE_COLD_CALIBRATED_MS
            ? Math.min(rawColdAnchorMs, MAX_IDLE_COLD_CALIBRATED_MS)
            : Math.min(rawColdAnchorMs, Math.max(MAX_CALIBRATED_TTL_MS, warmBoundMs + 1));
    const anchorMs = Math.max(cappedColdAnchorMs, warmBoundMs, MIN_CALIBRATED_TTL_MS);
    const rawMult =
        typeof safetyMultiplier === "number" && Number.isFinite(safetyMultiplier)
            ? safetyMultiplier
            : DEFAULT_COLD_SAFETY_MULTIPLIER;
    const mult = clampMs(rawMult, MIN_COLD_SAFETY_MULTIPLIER, MAX_COLD_SAFETY_MULTIPLIER);

    return {
        thresholdMs: Math.round(anchorMs * mult),
        coldAnchorMs: cappedColdAnchorMs,
        warmBoundMs,
        warmSamples: warmGaps.length,
        coldSamples: coldAboveWarm.length,
    };
}

/**
 * Conservative lower bound on upstream prompt-cache survival proven by recent
 * warm hits for `(upstream, modelFamily)`. Acts as a safety floor when
 * `getConfirmedColdThresholdMs` returns `null` (not enough clean cold misses
 * above the warm envelope) so static `idleColdMinutes` never prunes a cache
 * that has already been observed staying warm past that idle gap.
 */
export function getObservedWarmFloorMs(upstream?: string, model?: string): number | null {
    const samples = buckets.get(ttlBucketKey(upstream, model));
    if (!samples || samples.length === 0) return null;
    const warmGaps = samples
        .filter((s) => s.outcome === "warm" && s.gapMs >= MIN_WARM_GAP_MS)
        .map((s) => s.gapMs)
        .sort((a, b) => a - b);
    if (warmGaps.length < 3) return null;
    // Reject an isolated extreme warm outlier (e.g. sleep/wake clock skew) using
    // the same ratio guard as getConfirmedColdThresholdMs.
    let warmBoundMs = warmGaps[warmGaps.length - 1]!;
    if (warmGaps.length >= 4) {
        const secondMaxMs = warmGaps[warmGaps.length - 2]!;
        const outlierRatio = warmGaps.length >= 8 ? 2.5 : 3;
        if (warmBoundMs >= secondMaxMs * outlierRatio) {
            warmBoundMs = secondMaxMs;
        }
    }
    return clampMs(warmBoundMs, MIN_WARM_GAP_MS, MAX_CALIBRATED_TTL_MS);
}

/** Resolve calibrated idle-cold options for `applyBatchPrunePass`: prefers the
 *  confirmed cold threshold, falling back to the observed warm-survival floor
 *  so static `idleColdMinutes` never prunes a cache proven warm past that gap. */
export function resolveIdleColdTtlOptions(
    upstream?: string,
    model?: string,
    safetyMultiplier?: number,
): { calibratedIdleColdMs?: number; observedWarmFloorMs?: number } {
    const confirmed = getConfirmedColdThresholdMs(upstream, model, safetyMultiplier);
    if (confirmed !== null) return { calibratedIdleColdMs: confirmed.thresholdMs };
    const warmFloor = getObservedWarmFloorMs(upstream, model);
    return warmFloor !== null ? { observedWarmFloorMs: warmFloor } : {};
}

export function getTtlStatus(
    upstream?: string,
    model?: string,
    lastSampleAt?: number | null,
    nowMs = Date.now(),
): TtlStatusView {
    const samples = buckets.get(ttlBucketKey(upstream, model)) ?? [];
    const est = computeInterval(samples);
    const effectiveTtlSec = Math.round(est.effectiveTtlMs / 1000);
    const validLastAt = typeof lastSampleAt === "number" && Number.isFinite(lastSampleAt) && lastSampleAt > 0 ? lastSampleAt : null;
    let remainingSec: number | null = null;
    let state: TtlStatusView["state"] = "unknown";
    if (validLastAt !== null) {
        const elapsedMs = Math.max(0, nowMs - validLastAt);
        remainingSec = Math.max(0, Math.round((est.effectiveTtlMs - elapsedMs) / 1000));
        const expiringWindowSec = Math.min(60, Math.round(effectiveTtlSec * 0.25));
        state = remainingSec <= 0 ? "expired" : remainingSec <= expiringWindowSec ? "expiring" : "warm";
    }
    return {
        effectiveTtlSec,
        source: est.source,
        confidence: est.confidence,
        warmSamples: est.warmSamples,
        coldSamples: est.coldSamples,
        lowerBoundSec: est.lowerBoundMs !== null ? Math.round(est.lowerBoundMs / 1000) : null,
        upperBoundSec: est.upperBoundMs !== null ? Math.round(est.upperBoundMs / 1000) : null,
        remainingSec,
        state,
        lastSampleAt: validLastAt,
    };
}

export async function hydrateTtlCalibration(): Promise<void> {
    if (hydrated) return;
    const store = kvStore();
    if (!store) return;
    try {
        const rawV3 = await store.getKvAsync(TTL_NS, TTL_KEY);
        const loaded = parseBuckets(rawV3);
        let migratedFromV2 = false;
        if (rawV3 == null && loaded.size === 0) {
            // Migrate clean warm survival bounds from v2 while dropping historical
            // v2 cold samples (which could include pre-fix <180s / partial-hit /
            // system-tools seam misses). Persist v3 before deleting v2 so warm
            // bounds survive a crash mid-migration.
            const legacyV2 = parseBuckets(await store.getKvAsync(TTL_NS, "v2"), { warmOnly: true });
            if (legacyV2.size > 0) {
                for (const [k, warmList] of legacyV2.entries()) {
                    loaded.set(k, warmList);
                }
                migratedFromV2 = true;
            }
        }
        for (const [k, remoteList] of loaded.entries()) {
            const localList = buckets.get(k);
            buckets.set(k, localList ? mergeSampleLists(remoteList, localList) : remoteList);
        }
        enforceBucketCap(buckets);
        hydrated = true;
        if (migratedFromV2) {
            await store.setKvAsync(TTL_NS, TTL_KEY, { version: 3, buckets: serializeBuckets() });
        }
        if (!legacyCleaned && typeof store.deleteKvAsync === "function") {
            legacyCleaned = true;
            for (const legacyKey of LEGACY_TTL_KEYS) {
                await store.deleteKvAsync(TTL_NS, legacyKey).catch(() => {});
            }
        }
    } catch {
        // Fail-open on boot hydration errors.
    }
}

export async function flushTtlCalibration(): Promise<void> {
    if (timer) {
        clearTimeout(timer);
        timer = null;
    }
    pendingSince = null;
    await persistSnapshotNow();
}

export function _resetTtlCalibrationForTest(): void {
    buckets.clear();
    hydrated = false;
    legacyCleaned = false;
    pendingSince = null;
    if (timer) {
        clearTimeout(timer);
        timer = null;
    }
    kvChain = Promise.resolve();
}
