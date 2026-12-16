import { inflateRawSync } from "node:zlib";
import { statSync } from "node:fs";
import type { SqliteDatabase } from "./driver.js";
import { sha256Hex, type StorageCompactResult, type StoreHost } from "./store-types.js";
import {
    CONTENT_ALGO_DEFLATE,
    CONTENT_COMPRESS_MIN_BYTES,
    dbFileSize,
    decodeContentBytes,
    decodeInlineBlockBytes,
    encodeContentBytes,
    encodeInlineBlockBytes,
    hasInlineBlockMagic,
} from "./store-codec.js";
import { migrateLegacyColdBlobs, sweepOrphanColdBlobs } from "./cold-blobs.js";
import { runSqliteMaintenanceInWorker } from "./maint-worker.js";

function measureCompactTotalBytes(host: StoreHost): number {
    const dbBytes = Math.max(0, dbFileSize(host.state.dbPath));
    let walBytes = 0;
    try { walBytes = statSync(`${host.state.dbPath}-wal`).size; } catch { /* no WAL */ }
    return dbBytes + walBytes;
}

function compactContentBatch(
    host: StoreHost,
    selectContent: ReturnType<SqliteDatabase["prepare"]>,
    updateContent: ReturnType<SqliteDatabase["prepare"]>,
    contentCursor: string,
    batchSize: number,
): { done: boolean; nextCursor: string; compressed: number; savedBytes: number } {
    const rows = selectContent.all(contentCursor, CONTENT_ALGO_DEFLATE, CONTENT_COMPRESS_MIN_BYTES, batchSize) as Array<{
        hash: string;
        algo: string;
        bytes: Buffer | Uint8Array | string;
    }>;
    if (rows.length === 0) return { done: true, nextCursor: contentCursor, compressed: 0, savedBytes: 0 };
    const nextCursor = rows[rows.length - 1]!.hash;
    const updates: Array<{ hash: string; oldAlgo: string; stored: Buffer; saved: number }> = [];
    for (const row of rows) {
        const rawBuf = typeof row.bytes === "string"
            ? Buffer.from(row.bytes, "utf8")
            : Buffer.isBuffer(row.bytes)
                ? row.bytes
                : Buffer.from(row.bytes);
        if (rawBuf.byteLength < CONTENT_COMPRESS_MIN_BYTES) continue;
        const encoded = encodeContentBytes(rawBuf);
        if (encoded.algo !== CONTENT_ALGO_DEFLATE) continue;
        // Round-trip proof: never overwrite unless inflated bytes match original byte-for-byte.
        const roundTrip = inflateRawSync(encoded.stored);
        if (roundTrip.byteLength !== rawBuf.byteLength || Buffer.compare(roundTrip, rawBuf) !== 0) {
            continue;
        }
        updates.push({
            hash: row.hash,
            oldAlgo: row.algo,
            stored: encoded.stored,
            saved: rawBuf.byteLength - encoded.stored.byteLength,
        });
    }
    let compressed = 0;
    let savedBytes = 0;
    if (updates.length > 0) {
        host.db.transaction(() => {
            for (const u of updates) {
                const res = updateContent.run(CONTENT_ALGO_DEFLATE, u.stored, u.hash, u.oldAlgo);
                if (res.changes > 0) {
                    compressed++;
                    savedBytes += u.saved;
                }
            }
        });
    }
    return { done: false, nextCursor, compressed, savedBytes };
}

function compactBlocksBatch(
    host: StoreHost,
    selectBlocks: ReturnType<SqliteDatabase["prepare"]>,
    updateBlock: ReturnType<SqliteDatabase["prepare"]>,
    blkSessCursor: string,
    blkIdCursor: string,
    batchSize: number,
): { done: boolean; nextSessCursor: string; nextIdCursor: string; compressed: number; savedBytes: number } {
    const rows = selectBlocks.all(blkSessCursor, blkSessCursor, blkIdCursor, batchSize) as Array<{
        session_id: string;
        block_id: string;
        summary_hash: string;
        summary_bytes: Buffer | Uint8Array | string;
        cas_bytes: Buffer | Uint8Array | string | null;
        cas_algo: string | null;
    }>;
    if (rows.length === 0) return { done: true, nextSessCursor: blkSessCursor, nextIdCursor: blkIdCursor, compressed: 0, savedBytes: 0 };
    const last = rows[rows.length - 1]!;
    const updates: Array<{ sessionId: string; blockId: string; summaryHash: string; stored: Buffer | null; saved: number }> = [];
    for (const row of rows) {
        const rawBuf = typeof row.summary_bytes === "string"
            ? Buffer.from(row.summary_bytes, "utf8")
            : Buffer.isBuffer(row.summary_bytes)
                ? row.summary_bytes
                : Buffer.from(row.summary_bytes);
        // Primary path: deduplicate inline summary_bytes to NULL once the
        // FK-backed `content` CAS row is verified byte-for-byte identical.
        let casVerified = false;
        let inlineText: string | null = null;
        try {
            inlineText = decodeInlineBlockBytes(rawBuf);
        } catch {
            inlineText = null;
        }
        if (inlineText !== null && row.cas_bytes !== null && row.cas_bytes !== undefined) {
            try {
                const casRawBuf = typeof row.cas_bytes === "string"
                    ? Buffer.from(row.cas_bytes, "utf8")
                    : Buffer.isBuffer(row.cas_bytes)
                        ? row.cas_bytes
                        : Buffer.from(row.cas_bytes);
                const casBuf = decodeContentBytes(casRawBuf, row.cas_algo);
                const inlineMatchesCas = hasInlineBlockMagic(rawBuf)
                    ? Buffer.compare(casBuf, Buffer.from(inlineText, "utf8")) === 0
                    : Buffer.compare(casBuf, rawBuf) === 0;
                if (inlineMatchesCas && sha256Hex(casBuf) === row.summary_hash) {
                    casVerified = true;
                }
            } catch {
                casVerified = false;
            }
        }
        if (casVerified) {
            updates.push({
                sessionId: row.session_id,
                blockId: row.block_id,
                summaryHash: row.summary_hash,
                stored: null,
                saved: rawBuf.byteLength,
            });
            continue;
        }
        // Defensive salvage fallback: if the CAS row is missing or diverged,
        // NEVER drop the inline copy — only compress plaintext inline rows.
        if (rawBuf.byteLength < CONTENT_COMPRESS_MIN_BYTES || hasInlineBlockMagic(rawBuf)) continue;
        const text = rawBuf.toString("utf8");
        const encoded = encodeInlineBlockBytes(text);
        if (!hasInlineBlockMagic(encoded) || encoded.byteLength >= rawBuf.byteLength) continue;
        // Byte-exact round-trip proof (catches non-UTF-8 or malformed bytes too).
        if (Buffer.compare(Buffer.from(decodeInlineBlockBytes(encoded), "utf8"), rawBuf) !== 0) continue;
        updates.push({
            sessionId: row.session_id,
            blockId: row.block_id,
            summaryHash: row.summary_hash,
            stored: encoded,
            saved: rawBuf.byteLength - encoded.byteLength,
        });
    }
    let compressed = 0;
    let savedBytes = 0;
    if (updates.length > 0) {
        host.db.transaction(() => {
            for (const u of updates) {
                const res = updateBlock.run(u.stored, u.sessionId, u.blockId, u.summaryHash);
                if (res.changes > 0) {
                    compressed++;
                    savedBytes += u.saved;
                }
            }
        });
    }
    return { done: false, nextSessCursor: last.session_id, nextIdCursor: last.block_id, compressed, savedBytes };
}

function collectZeroRefContentBatch(
    host: StoreHost,
    batchSize: number,
    cursor: string | null,
): { done: boolean; nextCursor: string | null; deleted: number } {
    const hashes = (cursor === null
        ? host.db.prepare("SELECT hash FROM content WHERE refcount <= 0 ORDER BY hash LIMIT ?").all(batchSize)
        : host.db.prepare("SELECT hash FROM content WHERE refcount <= 0 AND hash > ? ORDER BY hash LIMIT ?").all(cursor, batchSize)) as Array<{ hash: string }>;
    if (hashes.length === 0) return { done: true, nextCursor: cursor, deleted: 0 };
    const ph = hashes.map(() => "?").join(", ");
    const r = host.db
        .prepare(`DELETE FROM content WHERE refcount <= 0 AND hash IN (${ph})`)
        .run(...hashes.map((h) => h.hash));
    const deleted = Number(r.changes ?? 0);
    try {
        host.db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
    } catch { /* best-effort */ }
    return {
        done: hashes.length < batchSize,
        nextCursor: hashes[hashes.length - 1]!.hash,
        deleted,
    };
}

function sweepZeroRefBatchedSync(host: StoreHost, batchSize: number): number {
    let deleted = 0;
    let cursor: string | null = null;
    for (;;) {
        const step = collectZeroRefContentBatch(host, batchSize, cursor);
        deleted += step.deleted;
        if (step.done) break;
        cursor = step.nextCursor;
    }
    return deleted;
}

function hasLegacyTable(host: StoreHost, name: "eg_debug" | "egress_usage"): boolean {
    try {
        const row = host.db
            .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
            .get(name) as { present?: number } | undefined;
        return row?.present === 1;
    } catch {
        return false;
    }
}

/** Reclaims rows from a discontinued legacy table (`eg_debug` or `egress_usage`) in
 *  bounded transactions while keeping the table schema intact. */
function collectLegacyTableBatch(
    host: StoreHost,
    name: "eg_debug" | "egress_usage",
    batchSize: number,
): { done: boolean; deleted: number } {
    const limit = Math.max(100, Math.min(2000, batchSize * 5));
    const sql =
        name === "eg_debug"
            ? "DELETE FROM eg_debug WHERE rowid IN (SELECT rowid FROM eg_debug LIMIT ?)"
            : "DELETE FROM egress_usage WHERE rowid IN (SELECT rowid FROM egress_usage LIMIT ?)";
    let deleted = 0;
    try {
        host.db.transaction(() => {
            const res = host.db.prepare(sql).run(limit);
            deleted = Number(res.changes) || 0;
        });
    } catch {
        return { done: true, deleted: 0 };
    }
    try {
        host.db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
    } catch { /* best-effort */ }
    return { done: deleted < limit, deleted };
}

function sweepLegacyTableBatchedSync(host: StoreHost, name: "eg_debug" | "egress_usage", batchSize: number): number {
    if (!hasLegacyTable(host, name)) return 0;
    let deleted = 0;
    for (;;) {
        const step = collectLegacyTableBatch(host, name, batchSize);
        deleted += step.deleted;
        if (step.done) break;
    }
    return deleted;
}

function shouldRunVacuum(
    host: StoreHost,
    requestedVacuum: "full" | "incremental" | "none",
    workDoneCount: number,
): boolean {
    if (requestedVacuum === "none") return false;
    let freelistCount = 0;
    try {
        const row = host.db.prepare("PRAGMA freelist_count").get() as Record<string, unknown> | undefined;
        freelistCount = Number(row ? Object.values(row)[0] : 0) || 0;
    } catch { /* ignore */ }
    let autoVacuumMode = 0;
    if (requestedVacuum === "incremental") {
        try {
            const avRow = host.db.prepare("PRAGMA auto_vacuum").get() as Record<string, unknown> | undefined;
            autoVacuumMode = Number(avRow ? Object.values(avRow)[0] : 0) || 0;
        } catch {
            autoVacuumMode = 0;
        }
    }
    return (
        workDoneCount > 0 ||
        (requestedVacuum === "full" ? freelistCount > 0 : autoVacuumMode !== 0 && freelistCount >= 256)
    );
}

function readCompactPragmaInt(host: StoreHost, sql: string, fallback = 0): number {
    try {
        const row = host.db.prepare(sql).get() as Record<string, unknown> | undefined;
        const val = row ? Number(Object.values(row)[0]) : NaN;
        return Number.isFinite(val) ? val : fallback;
    } catch {
        return fallback;
    }
}

function finalizeCompactStorage(
    host: StoreHost,
    requestedVacuum: "full" | "incremental" | "none",
    contentCompressed: number,
    contentSavedBytes: number,
    blocksCompressed: number,
    blocksSavedBytes: number,
    zeroRefDeleted: number,
    egDebugDeleted: number,
    egressUsageDeleted: number,
    coldBlobsMigrated: number,
    coldBlobsOrphansDeleted: number,
    bytesBefore: number,
    startedAt: number,
    aborted = false,
    preVacuumed?: "full" | "incremental" | "none",
    originalRequestedVacuum?: "full" | "incremental" | "none",
): StorageCompactResult {
    host.state.webSummaryCache.clear();
    host.state.coldBlobCache.clear();
    // 4. Reclaim physical pages when compaction or existing free pages warrant it
    let vacuumed: "full" | "incremental" | "none" = preVacuumed ?? "none";
    if (preVacuumed === undefined && !aborted && requestedVacuum !== "none") {
        const workDone =
            contentCompressed +
            blocksCompressed +
            zeroRefDeleted +
            egDebugDeleted +
            egressUsageDeleted +
            coldBlobsMigrated +
            coldBlobsOrphansDeleted;
        if (shouldRunVacuum(host, requestedVacuum, workDone)) {
            host.vacuum(requestedVacuum);
            vacuumed = requestedVacuum;
        }
    }

    const autoVacuumMode = readCompactPragmaInt(host, "PRAGMA auto_vacuum", 0);
    const pageSize = Math.max(0, readCompactPragmaInt(host, "PRAGMA page_size", 4096));
    const freelistPages = Math.max(0, readCompactPragmaInt(host, "PRAGMA freelist_count", 0));
    const freelistBytesAfter = freelistPages * pageSize;
    const origReq = originalRequestedVacuum ?? requestedVacuum;
    const vacuumEffective =
        vacuumed === "full"
            ? true
            : vacuumed === "incremental"
                ? autoVacuumMode !== 0
                : false;
    let vacuumSkippedReason: StorageCompactResult["vacuumSkippedReason"];
    if (!aborted) {
        if (origReq === "full" && requestedVacuum === "none") {
            vacuumSkippedReason = "in_flight";
        } else if (origReq === "incremental" && autoVacuumMode === 0) {
            vacuumSkippedReason = "auto_vacuum_disabled";
        } else if (origReq !== "none" && vacuumed === "none") {
            vacuumSkippedReason = "no_reclaimable_pages";
        }
    }

    const bytesAfter = measureCompactTotalBytes(host);
    return {
        contentCompressed,
        contentSavedBytes,
        blocksCompressed,
        blocksSavedBytes,
        zeroRefDeleted,
        egDebugDeleted,
        egressUsageDeleted,
        ...(coldBlobsMigrated > 0 ? { coldBlobsMigrated } : {}),
        ...(coldBlobsOrphansDeleted > 0 ? { coldBlobsOrphansDeleted } : {}),
        vacuumed,
        autoVacuumMode,
        vacuumEffective,
        ...(vacuumSkippedReason ? { vacuumSkippedReason } : {}),
        freelistBytesAfter,
        ...(aborted ? { aborted: true } : {}),
        bytesBefore,
        bytesAfter,
        durationMs: Date.now() - startedAt,
    };
}

/** Losslessly re-compress legacy uncompressed CAS content rows and inline
 *  blocks.summary_bytes blobs in small bounded transactions, verifying byte-exact
 *  round-trip inflation before each write, then collect zero-ref orphans in
 *  batches and reclaim freed disk pages. Never deletes sessions, messages, or blocks. */
export function compactStorage(
    host: StoreHost,
    opts: { batchSize?: number; vacuum?: "full" | "incremental" | "none" } = {},
): StorageCompactResult {
    const startedAt = Date.now();
    const rawBatchSize = typeof opts.batchSize === "number" && Number.isFinite(opts.batchSize) ? opts.batchSize : 200;
    const batchSize = Math.max(10, Math.min(500, Math.floor(rawBatchSize)));
    const requestedVacuum = opts.vacuum ?? "full";
    if (requestedVacuum === "full") {
        const writer = host.activeForeignWriter();
        if (writer !== null) {
            throw new Error(`[#4612] compact full VACUUM refused: another process (pid ${writer}) is actively writing this database — stop the other process first or use vacuum="incremental"`);
        }
    }
    const bytesBefore = measureCompactTotalBytes(host);

    let contentCompressed = 0;
    let contentSavedBytes = 0;
    let blocksCompressed = 0;
    let blocksSavedBytes = 0;

    const selectContent = host.db.prepare(
        `SELECT hash, algo, bytes FROM content
         WHERE hash > ? AND algo != ? AND byte_len >= ?
         ORDER BY hash LIMIT ?`,
    );
    const updateContent = host.db.prepare(
        `UPDATE content SET algo = ?, bytes = ? WHERE hash = ? AND algo = ?`,
    );
    let contentCursor = "";
    while (true) {
        const step = compactContentBatch(host, selectContent, updateContent, contentCursor, batchSize);
        if (step.done) break;
        contentCursor = step.nextCursor;
        contentCompressed += step.compressed;
        contentSavedBytes += step.savedBytes;
    }

    const selectBlocks = host.db.prepare(
        `SELECT b.session_id, b.block_id, b.summary_hash, b.summary_bytes,
                c.bytes AS cas_bytes, c.algo AS cas_algo
         FROM blocks b
         LEFT JOIN content c ON c.hash = b.summary_hash
         WHERE (b.session_id > ? OR (b.session_id = ? AND b.block_id > ?))
           AND b.summary_bytes IS NOT NULL
         ORDER BY b.session_id, b.block_id LIMIT ?`,
    );
    const updateBlock = host.db.prepare(
        `UPDATE blocks SET summary_bytes = ? WHERE session_id = ? AND block_id = ? AND summary_hash = ?`,
    );
    let blkSessCursor = "";
    let blkIdCursor = "";
    while (true) {
        const step = compactBlocksBatch(host, selectBlocks, updateBlock, blkSessCursor, blkIdCursor, batchSize);
        if (step.done) break;
        blkSessCursor = step.nextSessCursor;
        blkIdCursor = step.nextIdCursor;
        blocksCompressed += step.compressed;
        blocksSavedBytes += step.savedBytes;
    }

    const zeroRefDeleted = sweepZeroRefBatchedSync(host, batchSize);
    const egDebugDeleted = sweepLegacyTableBatchedSync(host, "eg_debug", batchSize);
    const egressUsageDeleted = sweepLegacyTableBatchedSync(host, "egress_usage", batchSize);
    const coldMigrated = migrateLegacyColdBlobs(host.db, host.state.coldBlobCache).migratedSessions;
    if (coldMigrated > 0) host.state.coldBlobCache.clear();
    const coldOrphansDeleted = sweepOrphanColdBlobs(host);
    return finalizeCompactStorage(
        host,
        requestedVacuum,
        contentCompressed,
        contentSavedBytes,
        blocksCompressed,
        blocksSavedBytes,
        zeroRefDeleted,
        egDebugDeleted,
        egressUsageDeleted,
        coldMigrated,
        coldOrphansDeleted,
        bytesBefore,
        startedAt,
        false,
    );
}

/** Event-loop-cooperative async variant of compactStorage for online HTTP
 *  management calls: yields to the event loop between bounded batches so
 *  in-flight proxy streams and heartbeats are never starved on large DBs,
 *  and honors shouldAbort() before every batch and before VACUUM. */
export async function compactStorageAsync(
    host: StoreHost,
    opts: { batchSize?: number; vacuum?: "full" | "incremental" | "none"; shouldAbort?: () => boolean; canFullVacuum?: () => boolean } = {},
): Promise<StorageCompactResult> {
    const startedAt = Date.now();
    const rawBatchSize = typeof opts.batchSize === "number" && Number.isFinite(opts.batchSize) ? opts.batchSize : 200;
    const batchSize = Math.max(10, Math.min(500, Math.floor(rawBatchSize)));
    const requestedVacuum = opts.vacuum ?? "full";
    const isAborted = () => !host.db.open || opts.shouldAbort?.() === true;
    if (requestedVacuum === "full") {
        const writer = host.activeForeignWriter();
        if (writer !== null) {
            throw new Error(`[#4612] compact full VACUUM refused: another process (pid ${writer}) is actively writing this database — stop the other process first or use vacuum="incremental"`);
        }
    }
    const bytesBefore = measureCompactTotalBytes(host);

    const yieldLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
    let contentCompressed = 0;
    let contentSavedBytes = 0;
    let blocksCompressed = 0;
    let blocksSavedBytes = 0;
    let zeroRefDeleted = 0;
    let egDebugDeleted = 0;
    let egressUsageDeleted = 0;
    let coldBlobsMigrated = 0;
    let coldBlobsOrphansDeleted = 0;

    const finalizeAborted = () => finalizeCompactStorage(
        host,
        requestedVacuum,
        contentCompressed,
        contentSavedBytes,
        blocksCompressed,
        blocksSavedBytes,
        zeroRefDeleted,
        egDebugDeleted,
        egressUsageDeleted,
        coldBlobsMigrated,
        coldBlobsOrphansDeleted,
        bytesBefore,
        startedAt,
        true,
    );

    if (isAborted()) return finalizeAborted();

    const selectContent = host.db.prepare(
        `SELECT hash, algo, bytes FROM content
         WHERE hash > ? AND algo != ? AND byte_len >= ?
         ORDER BY hash LIMIT ?`,
    );
    const updateContent = host.db.prepare(
        `UPDATE content SET algo = ?, bytes = ? WHERE hash = ? AND algo = ?`,
    );
    let contentCursor = "";
    while (true) {
        if (isAborted()) return finalizeAborted();
        const step = compactContentBatch(host, selectContent, updateContent, contentCursor, batchSize);
        if (step.done) break;
        contentCursor = step.nextCursor;
        contentCompressed += step.compressed;
        contentSavedBytes += step.savedBytes;
        await yieldLoop();
    }

    if (isAborted()) return finalizeAborted();

    const selectBlocks = host.db.prepare(
        `SELECT b.session_id, b.block_id, b.summary_hash, b.summary_bytes,
                c.bytes AS cas_bytes, c.algo AS cas_algo
         FROM blocks b
         LEFT JOIN content c ON c.hash = b.summary_hash
         WHERE (b.session_id > ? OR (b.session_id = ? AND b.block_id > ?))
           AND b.summary_bytes IS NOT NULL
         ORDER BY b.session_id, b.block_id LIMIT ?`,
    );
    const updateBlock = host.db.prepare(
        `UPDATE blocks SET summary_bytes = ? WHERE session_id = ? AND block_id = ? AND summary_hash = ?`,
    );
    let blkSessCursor = "";
    let blkIdCursor = "";
    while (true) {
        if (isAborted()) return finalizeAborted();
        const step = compactBlocksBatch(host, selectBlocks, updateBlock, blkSessCursor, blkIdCursor, batchSize);
        if (step.done) break;
        blkSessCursor = step.nextSessCursor;
        blkIdCursor = step.nextIdCursor;
        blocksCompressed += step.compressed;
        blocksSavedBytes += step.savedBytes;
        await yieldLoop();
    }

    let zeroCursor: string | null = null;
    while (true) {
        if (isAborted()) return finalizeAborted();
        const step = collectZeroRefContentBatch(host, batchSize, zeroCursor);
        zeroRefDeleted += step.deleted;
        if (step.done) break;
        zeroCursor = step.nextCursor;
        await yieldLoop();
    }

    if (hasLegacyTable(host, "eg_debug")) {
        while (true) {
            if (isAborted()) return finalizeAborted();
            const step = collectLegacyTableBatch(host, "eg_debug", batchSize);
            egDebugDeleted += step.deleted;
            if (step.done) break;
            await yieldLoop();
        }
    }

    if (hasLegacyTable(host, "egress_usage")) {
        while (true) {
            if (isAborted()) return finalizeAborted();
            const step = collectLegacyTableBatch(host, "egress_usage", batchSize);
            egressUsageDeleted += step.deleted;
            if (step.done) break;
            await yieldLoop();
        }
    }

    if (isAborted()) return finalizeAborted();
    coldBlobsMigrated = migrateLegacyColdBlobs(host.db, host.state.coldBlobCache).migratedSessions;
    if (coldBlobsMigrated > 0) host.state.coldBlobCache.clear();
    coldBlobsOrphansDeleted = sweepOrphanColdBlobs(host);

    await yieldLoop();
    if (isAborted()) return finalizeAborted();
    const effectiveVacuum = requestedVacuum === "full" && opts.canFullVacuum?.() === false ? "none" : requestedVacuum;
    const workDone =
        contentCompressed +
        blocksCompressed +
        zeroRefDeleted +
        egDebugDeleted +
        egressUsageDeleted +
        coldBlobsMigrated +
        coldBlobsOrphansDeleted;

    let preVacuumed: "full" | "incremental" | "none" = "none";
    if (effectiveVacuum !== "none" && shouldRunVacuum(host, effectiveVacuum, workDone)) {
        const dbPath = host.state.dbPath;
        if (dbPath && dbPath !== ":memory:") {
            // Wave 4.3: offload blocking VACUUM / incremental_vacuum + PRAGMA optimize
            // to the low-priority maintenance Worker thread so the main event loop stays free.
            const workerTask = effectiveVacuum === "full" ? "full_vacuum" : "incremental_vacuum";
            const allowTruncateCheckpoint = effectiveVacuum === "full" && host.activeForeignWriter() === null;
            const workerRes = await runSqliteMaintenanceInWorker(dbPath, {
                tasks: [workerTask, "optimize"],
                allowTruncateCheckpoint,
                shouldAbort: isAborted,
            });
            if (workerRes.aborted || isAborted()) {
                return finalizeAborted();
            }
            const vacuumStep = workerRes.steps.find((s) => s.task === workerTask);
            if (!vacuumStep?.ok) {
                throw new Error(vacuumStep?.error ?? workerRes.error ?? `[storage] worker ${workerTask} failed`);
            }
            preVacuumed = effectiveVacuum;
        } else {
            host.vacuum(effectiveVacuum);
            preVacuumed = effectiveVacuum;
        }
    }

    return finalizeCompactStorage(
        host,
        effectiveVacuum,
        contentCompressed,
        contentSavedBytes,
        blocksCompressed,
        blocksSavedBytes,
        zeroRefDeleted,
        egDebugDeleted,
        egressUsageDeleted,
        coldBlobsMigrated,
        coldBlobsOrphansDeleted,
        bytesBefore,
        startedAt,
        false,
        preVacuumed,
        requestedVacuum,
    );
}
