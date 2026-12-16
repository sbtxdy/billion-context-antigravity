import { runSqliteMaintenanceInWorker } from "../storage/maint-worker.js";
import type { StorageContentStats, StorageDiskSummary, StorageFastDiskSummary } from "../storage/store-types.js";

const CONTENT_STATS_CACHE_TTL_MS = 300_000;
const CONTENT_STATS_WORKER_MIN_BYTES = 32 * 1024 * 1024;

export interface StorageDiskSummaryStoreLike {
    unifiedStorageFastDiskSummary?: () => StorageFastDiskSummary | null;
    unifiedStorageContentStats?: () => StorageContentStats | null;
    unifiedStorageDiskSummary: () => StorageDiskSummary | null;
}

interface StorageHealthCacheOptions {
    forceRefresh?: boolean;
    ttlMs?: number;
    workerMinBytes?: number;
    now?: number;
}

interface ContentStatsCacheEntry {
    store: unknown;
    dbPath: string;
    at: number;
    epoch: number;
    stats: StorageContentStats;
}

interface ContentStatsInFlight {
    store: unknown;
    dbPath: string;
    epoch: number;
    promise: Promise<StorageContentStats | null>;
}

let cacheEpoch = 0;
let contentStatsCache: ContentStatsCacheEntry | null = null;
let contentStatsInFlight: ContentStatsInFlight | null = null;

/** Mark cached content-table CAS compression statistics stale (e.g. after GC/compact/restore). */
export function invalidateStorageDiskSummaryCache(): void {
    cacheEpoch += 1;
    contentStatsCache = null;
    contentStatsInFlight = null;
}

function isFileBackedDbPath(dbPath: string): boolean {
    const trimmed = dbPath.trim();
    if (!trimmed) return false;
    const lower = trimmed.toLowerCase();
    return lower !== ":memory:" && !lower.startsWith("file::memory:");
}

async function computeContentStats(
    store: StorageDiskSummaryStoreLike,
    fast: StorageFastDiskSummary,
    workerMinBytes: number,
): Promise<StorageContentStats | null> {
    if (isFileBackedDbPath(fast.dbPath) && fast.dbBytes >= workerMinBytes) {
        try {
            const res = await runSqliteMaintenanceInWorker(fast.dbPath, {
                tasks: ["content_stats"],
                busyTimeoutMs: 2_000,
                maxBusyRetries: 2,
                stepYieldMs: 0,
            });
            const step = res.steps.find((s) => s.task === "content_stats");
            if (res.aborted || step?.aborted) {
                return null;
            }
            if (res.ok && step?.ok && step.stats) {
                return {
                    contentRows: Number(step.stats.contentRows ?? 0),
                    compressedRows: Number(step.stats.compressedRows ?? 0),
                    uncompressedBytes: Number(step.stats.uncompressedBytes ?? 0),
                    storedBlobBytes: Number(step.stats.storedBlobBytes ?? 0),
                };
            }
        } catch {
            // Fall back to synchronous main-thread query when worker execution is unavailable.
        }
    }
    return store.unifiedStorageContentStats ? store.unifiedStorageContentStats() : null;
}

/**
 * Two-tier disk summary for GET /__bili/dashboard-health:
 * - Fast O(1) fields (db/WAL bytes, auto_vacuum, freelist, indexed session counts) are read fresh.
 * - Slow content-table aggregation is cached for 5 minutes (invalidated on mutations), coalesced
 *   with single-flight, and offloaded to a read-only SQLite worker on large DBs (>= 32 MiB).
 */
export async function cachedStorageDiskSummaryAsync(
    store: StorageDiskSummaryStoreLike,
    opts: StorageHealthCacheOptions = {},
): Promise<StorageDiskSummary | null> {
    if (!store.unifiedStorageFastDiskSummary || !store.unifiedStorageContentStats) {
        return store.unifiedStorageDiskSummary();
    }
    const fast = store.unifiedStorageFastDiskSummary();
    if (!fast) return null;

    const now = opts.now ?? Date.now();
    const ttlMs = opts.ttlMs ?? CONTENT_STATS_CACHE_TTL_MS;
    const workerMinBytes = opts.workerMinBytes ?? CONTENT_STATS_WORKER_MIN_BYTES;

    if (
        !opts.forceRefresh &&
        contentStatsCache &&
        contentStatsCache.store === store &&
        contentStatsCache.dbPath === fast.dbPath &&
        now - contentStatsCache.at < ttlMs
    ) {
        return { ...fast, ...contentStatsCache.stats };
    }

    if (opts.forceRefresh) {
        cacheEpoch += 1;
        contentStatsInFlight = null;
    }

    const reqEpoch = cacheEpoch;
    let statsPromise: Promise<StorageContentStats | null>;
    if (
        !opts.forceRefresh &&
        contentStatsInFlight &&
        contentStatsInFlight.store === store &&
        contentStatsInFlight.dbPath === fast.dbPath &&
        contentStatsInFlight.epoch === reqEpoch
    ) {
        statsPromise = contentStatsInFlight.promise;
    } else {
        const p = computeContentStats(store, fast, workerMinBytes);
        const flight: ContentStatsInFlight = { store, dbPath: fast.dbPath, epoch: reqEpoch, promise: p };
        contentStatsInFlight = flight;
        statsPromise = p.finally(() => {
            if (contentStatsInFlight === flight) contentStatsInFlight = null;
        });
    }

    const stats = await statsPromise;
    if (!stats) return null;
    if (cacheEpoch === reqEpoch) {
        contentStatsCache = { store, dbPath: fast.dbPath, at: opts.now ?? Date.now(), epoch: reqEpoch, stats };
    }
    return { ...fast, ...stats };
}
