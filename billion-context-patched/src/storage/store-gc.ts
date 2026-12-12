import { statSync } from "node:fs";
import { log as loggerLog } from "../logger.js";
import type {
    GcCandidateRow,
    GcPlan,
    GcPlanCandidate,
    SessionStorageStats,
    StorageDiskSummary,
    StoreHost,
    UnifiedGcCandidate,
} from "./store-types.js";
import {
    CONTENT_ALGO_DEFLATE,
    dbFileSize,
    decodeContentBytes,
    formatDbSize,
    mapGcCandidateRow,
} from "./store-codec.js";

/** #4796: rows per batch of gc()'s zero-ref CAS sweep. Sized so one batch's
 *  page churn stays modest even when the store is dominated by multi-MB
 *  blobs (~22 KB field-measured orphan average → ~44 MB/batch): each batch
 *  commits and checkpoints independently, bounding its WAL growth and
 *  write-lock hold to one batch instead of the whole table. */
const GC_ZERO_REF_BATCH_SIZE = 2000;

const GC_CANDIDATE_SELECT =
    `SELECT s.session_id, s.updated_at, s.stats_json, s.metadata_json,
            (SELECT COUNT(*) FROM blocks b WHERE b.session_id = s.session_id) AS block_count,
            (SELECT COUNT(*) FROM orphan_blocks o WHERE o.session_id = s.session_id) AS orphan_count,
            (SELECT COALESCE(SUM(c.byte_len), 0)
             FROM (
                 SELECT content_hash AS hash FROM ccr_entries WHERE session_id = s.session_id
                 UNION
                 SELECT orig_hash AS hash FROM ccr_entries WHERE session_id = s.session_id AND orig_hash IS NOT NULL
             ) h
             JOIN content c ON c.hash = h.hash) AS ccr_bytes
     FROM sessions s`;

/** #3928: per-session storage footprint for `bili sessions ls`. Counts
 *  never cascade into each other: inline bytes cover only JSON columns,
 *  CAS bytes only content-addressed blobs; the CAS split compares the
 *  global refcount with this deletion's per-hash release count. */
export function sessionStorageStats(host: StoreHost, sessionId: string): SessionStorageStats {
    const counts = host.db
        .prepare(
            "SELECT " +
                "(SELECT COUNT(*) FROM sessions WHERE session_id = ?) AS sessions, " +
                "(SELECT COUNT(*) FROM conversations WHERE session_id = ?) AS conversations, " +
                "(SELECT COUNT(*) FROM messages WHERE session_id = ?) AS messages, " +
                "(SELECT COUNT(*) FROM message_media WHERE session_id = ?) AS media, " +
                "(SELECT COUNT(*) FROM blocks WHERE session_id = ?) AS blocks, " +
                "(SELECT COUNT(*) FROM dead_refs WHERE session_id = ?) AS deadRefs, " +
                "(SELECT COUNT(*) FROM refs WHERE session_id = ?) AS refs, " +
                "(SELECT COUNT(*) FROM ccr_entries WHERE session_id = ?) AS ccrEntries, " +
                "(SELECT COUNT(*) FROM orphan_blocks WHERE session_id = ?) AS orphanBlocks, " +
                "(SELECT COUNT(*) FROM session_ext WHERE session_id = ?) AS ext, " +
                "(SELECT COUNT(*) FROM checkpoints WHERE session_id = ?) AS cps, " +
                "(SELECT COUNT(*) FROM checkpoints WHERE session_id = ? AND pinned = 1) AS pinnedCps, " +
                "(SELECT COUNT(*) FROM state_fields WHERE session_id = ?) AS stateFields",
        )
        .get(sessionId, sessionId, sessionId, sessionId, sessionId, sessionId, sessionId, sessionId, sessionId, sessionId, sessionId, sessionId, sessionId) as {
        sessions: number; conversations: number;
        messages: number; media: number; blocks: number; deadRefs: number;
        refs: number; ccrEntries: number; orphanBlocks: number; ext: number; cps: number; pinnedCps: number;
        stateFields: number;
    };
    const inlineBytes =
        ((host.db
            .prepare(
                "SELECT COALESCE(SUM(LENGTH(CAST(meta_json AS BLOB))), 0) + COALESCE(SUM(LENGTH(CAST(stats_json AS BLOB))), 0) " +
                    "+ COALESCE(SUM(LENGTH(CAST(metadata_json AS BLOB))), 0) + COALESCE(SUM(LENGTH(CAST(kstate_json AS BLOB))), 0) " +
                    "+ COALESCE(SUM(LENGTH(CAST(tail_json AS BLOB))), 0) + COALESCE(SUM(LENGTH(CAST(ccr_json AS BLOB))), 0) " +
                    "+ COALESCE(SUM(LENGTH(CAST(orphans_json AS BLOB))), 0) AS b " +
                    "FROM sessions WHERE session_id = ?",
            )
            .get(sessionId) as { b: number }).b ?? 0) +
        ((host.db
            .prepare("SELECT COALESCE(SUM(LENGTH(CAST(payload_json AS BLOB))), 0) AS b FROM blocks WHERE session_id = ?")
            .get(sessionId) as { b: number }).b ?? 0) +
        ((host.db
            .prepare("SELECT COALESCE(SUM(LENGTH(CAST(value_json AS BLOB))), 0) AS b FROM session_ext WHERE session_id = ?")
            .get(sessionId) as { b: number }).b ?? 0);
    const cas = host.db
        .prepare(
            `WITH owned_refs(hash, released) AS (
                SELECT content_hash, 1 FROM messages WHERE session_id = ?
                UNION ALL SELECT media_hash, 1 FROM message_media WHERE session_id = ?
                UNION ALL SELECT summary_hash, 1 FROM blocks WHERE session_id = ?
                UNION ALL SELECT one_hash, 1 FROM blocks WHERE session_id = ? AND one_hash IS NOT NULL
                UNION ALL SELECT content_hash, 1 FROM ccr_entries WHERE session_id = ?
                UNION ALL SELECT orig_hash, 1 FROM ccr_entries WHERE session_id = ? AND orig_hash IS NOT NULL
                UNION ALL SELECT state_hash, CASE WHEN pinned = 0 THEN 1 ELSE 0 END FROM checkpoints WHERE session_id = ?
             ), releases AS (SELECT hash, SUM(released) AS n FROM owned_refs GROUP BY hash)
             SELECT COALESCE(SUM(CASE WHEN r.n > 0 AND c.refcount <= r.n THEN c.byte_len ELSE 0 END), 0) AS exclusiveBytes,
                    COALESCE(SUM(CASE WHEN r.n > 0 AND c.refcount <= r.n THEN 1 ELSE 0 END), 0) AS exclusiveBlobs,
                    COALESCE(SUM(CASE WHEN c.refcount > r.n THEN 1 ELSE 0 END), 0) AS sharedBlobs
               FROM releases r JOIN content c ON c.hash = r.hash`,
        )
        .get(sessionId, sessionId, sessionId, sessionId, sessionId, sessionId, sessionId) as { exclusiveBytes: number; exclusiveBlobs: number; sharedBlobs: number };
    return {
        rows: {
            sessions: counts.sessions,
            conversations: counts.conversations,
            messages: counts.messages,
            media: counts.media,
            blocks: counts.blocks,
            deadRefs: counts.deadRefs,
            refs: counts.refs,
            ccrEntries: counts.ccrEntries,
            orphanBlocks: counts.orphanBlocks,
            sessionExt: counts.ext,
            checkpoints: counts.cps,
            pinnedCheckpoints: counts.pinnedCps,
            l1Entries: 0,
            stateFields: counts.stateFields,
        },
        inlineBytes,
        casExclusiveBytes: cas.exclusiveBytes,
        casExclusiveBlobs: cas.exclusiveBlobs,
        casSharedBlobs: cas.sharedBlobs,
    };
}

/** #3928: zero-ref CAS garbage report — what `gc` / post-delete sweeps
 *  would release without running them (the gc dry-run plan row). */
export function contentZeroRefReport(host: StoreHost): { rows: number; bytesTotal: number } {
    const r = host.db
        .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(byte_len), 0) AS b FROM content WHERE refcount <= 0")
        .get() as { n: number; b: number };
    return { rows: r.n, bytesTotal: r.b };
}

/** #3928: read-only prediction of what gc(archiveAfterDays) WILL do —
 *  the `bili storage gc --dry-run` plan. Deliberately DB-driven only:
 *  unifiedGc itself sees just index.db, so a plan that also walked files
 *  would predict work the real run never does. days <= 0 means no
 *  age-sweep (same sentinel as gc), collection + vacuum still planned. */
export function gcPlan(host: StoreHost, archiveAfterDays: number, now: number = Date.now()): GcPlan {
    let candidates: GcPlanCandidate[] = [];
    if (archiveAfterDays > 0) {
        const cutoff = now - archiveAfterDays * 86_400_000;
        const rows = (host.db
            .prepare("SELECT session_id, label, updated_at FROM sessions WHERE status = 'active' AND updated_at < ? ORDER BY updated_at")
            .all(cutoff) as Array<{ session_id: string; label: string | null; updated_at: number }>
        );
        for (const r of rows) {
            candidates.push({ sessionId: r.session_id, label: r.label ?? undefined, updatedAt: r.updated_at });
        }
    }
    const zeroRef = contentZeroRefReport(host);
    const pageSize = (host.db.prepare("PRAGMA page_size").get() as { page_size?: number } | undefined)?.page_size ?? 4096;
    return {
        cutoff: archiveAfterDays > 0 ? now - archiveAfterDays * 86_400_000 : null,
        candidates,
        zeroRefRows: zeroRef.rows,
        zeroRefBytes: zeroRef.bytesTotal,
        pageSize,
    };
}

/** #3928: physically shrink index.db after deletions. Order matters in
 *  WAL mode: VACUUM writes the compacted image to the WAL and leaves the
 *  main file at its old size; only a subsequent wal_checkpoint(TRUNCATE)
 *  flushes the compacted pages back and truncates both files
 *  (checkpoint-first leaves the size unchanged). Retries on SQLITE_BUSY
 *  with a short backoff — a live instance sharing this directory
 *  (#2671/#394) may hold a read transaction; busy_timeout already
 *  absorbs most contention. Throws when all attempts fail: the deletion
 *  itself is already committed, the caller reports the shrink as
 *  partial. #7674/#8167 note: with NO known live peer this stays TRUNCATE
 *  (explicit operator shrink); with a live peer PRESENT the checkpoint
 *  degrades TRUNCATE→PASSIVE so it never reclaims WAL frames a peer still reads. */
export function vacuum(host: StoreHost, mode: "full" | "incremental"): void {
    if (mode === "incremental") {
        host.db.exec("PRAGMA incremental_vacuum");
        // Converge frames written by an incremental GC sweep without taking a
        // TRUNCATE floor reclaim (#7674); when an explicit journal_size_limit
        // cap is active on a single-writer store, SQLite also reclaims any
        // transient GC WAL spike back to the configured cap.
        try {
            host.db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
        } catch { /* best-effort; periodic checkpoint retries */ }
        return;
    }
    let lastErr: unknown;
    let vacuumed = false;
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            if (!vacuumed) {
                host.db.exec("VACUUM");
                vacuumed = true;
            }
            if (host.activeForeignWriter() === null) {
                const row = host.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number };
                if (row.busy) throw new Error("SQLITE_BUSY: VACUUM completed but the WAL checkpoint is blocked");
            } else {
                loggerLog("warn", `[storage] VACUUM checkpoint downgraded TRUNCATE→PASSIVE for ${host.state.dbPath}: a live bili peer may still need the WAL floor (#8167/#7156); the file will not shrink below its read horizon`);
                host.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
            }
            return;
        } catch (err) {
            lastErr = err;
            const msg = String(err);
            if (!msg.includes("SQLITE_BUSY") && !msg.includes("database is locked")) throw err;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250 * (attempt + 1));
        }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** #3901/#3463: age-sweep GC. Sessions whose updated_at is older than
 *  the retention cutoff are archived (export + sweep); zero-ref content
 *  rows left by any path are collected. `vacuum: 'full'` additionally
 *  rebuilds the database file — and since #8215 every opener arms
 *  auto_vacuum=0, so the full rewrite is also the one-time migration
 *  that converts a legacy INCREMENTAL-layout header to 0. `vacuum:
 *  'incremental'` hands the freelist back without the rewrite, but only
 *  on an unconverted legacy (auto_vacuum=INCREMENTAL) file; on the #8215
 *  default 0-layout it is a no-op — reclamation there is the offline
 *  full rewrite only. */
export function gc(
    host: StoreHost,
    opts: {
        archiveAfterDays: number;
        archiveDir: string;
        now?: number;
        vacuum?: "full" | "incremental";
        excludeSessionIds?: ReadonlySet<string>;
        onArchived?: (sessionId: string) => void;
    },
): { archived: number; contentRowsDeleted: number } {
    // #4612: full VACUUM is an O(db-size) atomic rewrite under the exclusive
    // write lock with no intermediate progress. Running it against a db that
    // another live process is writing starves that process until its storage
    // layer degrades (field report: shadow 3-strike during a 14-min run on a
    // 14 GB db). Refuse up front with an actionable error instead of silently
    // contending. Incremental / no-vacuum sweeps are short transactions — the
    // existing busy_timeout handling covers them.
    if (opts.vacuum === "full") {
        const writer = host.activeForeignWriter();
        if (writer !== null) {
            throw new Error(`[#4612] gc full VACUUM refused: another process (pid ${writer}) is actively writing this database — the rewrite holds the exclusive write lock across the whole pass and would starve the peer's writes until its storage layer degrades; stop the other process (or wait for it to exit) and retry, or use vacuum:"incremental"`);
        }
    }
    const now = opts.now ?? Date.now();
    let archived = 0;
    let contentRowsDeleted = 0;
    if (opts.archiveAfterDays > 0) {
        const cutoff = now - opts.archiveAfterDays * 86_400_000;
        const stale = host.db.prepare("SELECT session_id, updated_at FROM sessions WHERE status = 'active' AND updated_at < ?").all(cutoff) as { session_id: string; updated_at: number }[];
        for (const s of stale) {
            if (opts.excludeSessionIds?.has(s.session_id)) continue;
            const r = host.archiveSession(s.session_id, { archiveDir: opts.archiveDir });
            if (r.ok) {
                archived++;
                opts.onArchived?.(s.session_id);
            }
            if (r.contentRowsDeleted) contentRowsDeleted += r.contentRowsDeleted;
        }
    }
    const zero = host.db.prepare("SELECT COUNT(*) AS n FROM content WHERE refcount <= 0").get() as { n: number };
    if (zero.n > 0) {
        loggerLog("info", `[#4796] gc: collecting ${zero.n} zero-ref content rows in batches of ${GC_ZERO_REF_BATCH_SIZE}`);
        contentRowsDeleted += collectZeroRefContent(host, GC_ZERO_REF_BATCH_SIZE);
    }
    if (opts.vacuum === "full") {
        const sizeBefore = dbFileSize(host.state.dbPath);
        let walPart = "";
        try {
            walPart = `, ${formatDbSize(statSync(`${host.state.dbPath}-wal`).size)} WAL`;
        } catch {
            /* no WAL file present */
        }
        loggerLog("info", `[#4612] gc: full VACUUM starting — ${formatDbSize(sizeBefore)} main file${walPart}; atomic rewrite holding the exclusive write lock until done (no intermediate progress)`);
        const startedAt = Date.now();
        // #4390: delegate to vacuum() — a bare VACUUM leaves the compacted
        // image in the WAL; only the TRUNCATE checkpoint shrinks the files.
        host.vacuum("full");
        loggerLog("info", `[#4612] gc: full VACUUM finished in ${((Date.now() - startedAt) / 1000).toFixed(1)} s — ${formatDbSize(sizeBefore)} -> ${formatDbSize(dbFileSize(host.state.dbPath))}`);
    } else if (opts.vacuum === "incremental") {
        host.vacuum("incremental");
    }
    return { archived, contentRowsDeleted };
}

/** #4796: batched zero-ref CAS collection — the working half of the fix
 *  (the other half is schema v9's idx_content_refcount). One giant
 *  `DELETE FROM content WHERE refcount <= 0` never commits on a bloated
 *  store: uncommitted deletes stay invisible to every other connection
 *  (field: "ran 8 hours, zero rows changed"), the uncommitted tx's WAL
 *  frames cannot checkpoint (journal_size_limit applies to committed
 *  frames only), and the exclusive write lock is held until the process
 *  dies. Batching turns the sweep into small autocommit statements —
 *  each batch commits and checkpoints independently, so progress
 *  survives a crash (the next run resumes where this one died) and the
 *  write lock is held per batch, not per table.
 *
 *  Deliberately NOT wrapped in an explicit transaction: an explicit tx
 *  pins the read snapshot at the SELECT, so a concurrent writer that
 *  re-references a row between select and delete would be invisible to
 *  us and we would delete freshly-referenced bytes. Each statement runs
 *  in autocommit mode against the latest committed state, and the DELETE
 *  re-filters `refcount <= 0` under its own snapshot — a row that got a
 *  reference back between the two statements is skipped, not deleted. */
export function collectZeroRefContent(host: StoreHost, batchSize: number): number {
    let deleted = 0;
    let batchNo = 0;
    for (;;) {
        const hashes = host.db
            .prepare("SELECT hash FROM content WHERE refcount <= 0 ORDER BY hash LIMIT ?")
            .all(batchSize) as Array<{ hash: string }>;
        if (hashes.length === 0) break;
        batchNo += 1;
        const ph = hashes.map(() => "?").join(", ");
        const r = host.db.prepare(`DELETE FROM content WHERE refcount <= 0 AND hash IN (${ph})`).run(...hashes.map((h) => h.hash));
        deleted += Number(r.changes);
        // Best-effort shrink between batches: committed frames move into
        // the main db and the WAL file truncates back to the cap
        // (#3250 discipline). This stays TRUNCATE under #7674: gc is an
        // explicit operator action (?gc=full / admin), so the reclaim is
        // a requested shrink, not the implicit engine-internal truncate
        // the corruption came from. A busy checkpoint loses nothing — the
        // next batch retries.
        try {
            const checkpointMode = host.activeForeignWriter() === null ? "TRUNCATE" : "PASSIVE";
            host.db.prepare(`PRAGMA wal_checkpoint(${checkpointMode})`).get();
        } catch { /* best-effort; retried by the next batch */ }
        if (batchNo % 10 === 0 || hashes.length < batchSize) {
            loggerLog("info", `[#4796] gc: collected ${deleted} zero-ref content rows so far (batch ${batchNo})`);
        }
    }
    return deleted;
}

/** Test/ops helper: refcount of the content row whose serialized body
 *  contains `needle` (archive-gc tests use unique body texts; the CAS
 *  body is the full message JSON, so prefix matching would miss). */
export function contentRefCountOfBody(host: StoreHost, needle: string): number {
    const rows = host.db.prepare("SELECT refcount, algo, bytes FROM content").all() as { refcount: number; algo?: string; bytes: Buffer | Uint8Array }[];
    for (const row of rows) {
        if (decodeContentBytes(row.bytes, row.algo).toString("utf8").includes(needle)) {
            return row.refcount;
        }
    }
    return 0;
}

/** Active sessions older than `cutoffMs` with block/orphan/CCR counts for
 *  pure-SQLite safe GC (only never-compressed sessions qualify). */
export function listGcCandidates(host: StoreHost, cutoffMs: number): UnifiedGcCandidate[] {
    const rows = host.db.prepare(
        `${GC_CANDIDATE_SELECT}
         WHERE s.status = 'active' AND s.updated_at < ?
         ORDER BY s.updated_at ASC`,
    ).all(cutoffMs) as GcCandidateRow[];
    return rows.map(mapGcCandidateRow);
}

/** Single-session lookup for Loop 1 cross-check so stale legacy .json files
 *  cannot trigger deletion of an active or block-bearing SQLite session. */
export function getGcCandidateById(host: StoreHost, sessionId: string): UnifiedGcCandidate | null {
    const row = host.db.prepare(
        `${GC_CANDIDATE_SELECT}
         WHERE s.status = 'active' AND s.session_id = ?`,
    ).get(sessionId) as GcCandidateRow | undefined;
    return row ? mapGcCandidateRow(row) : null;
}

/** Disk footprint + CAS compression statistics for the dashboard health card. */
export function storageDiskSummary(host: StoreHost): StorageDiskSummary {
    const dbBytes = Math.max(0, dbFileSize(host.state.dbPath));
    let walBytes = 0;
    try {
        walBytes = statSync(`${host.state.dbPath}-wal`).size;
    } catch { /* no WAL */ }
    const cas = host.db.prepare(
        `SELECT COUNT(*) AS n,
                COALESCE(SUM(CASE WHEN algo = '${CONTENT_ALGO_DEFLATE}' THEN 1 ELSE 0 END), 0) AS comp,
                COALESCE(SUM(byte_len), 0) AS uncomp,
                COALESCE(SUM(LENGTH(bytes)), 0) AS stored
         FROM content`,
    ).get() as { n: number; comp: number; uncomp: number; stored: number };
    const sess = host.db.prepare(
        `SELECT COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0) AS active_n,
                COALESCE(SUM(CASE WHEN status = 'archived' THEN 1 ELSE 0 END), 0) AS archived_n
         FROM sessions`,
    ).get() as { active_n: number; archived_n: number };
    return {
        dbPath: host.state.dbPath,
        dbBytes,
        walBytes,
        totalBytes: dbBytes + walBytes,
        contentRows: cas.n,
        compressedRows: cas.comp,
        uncompressedBytes: cas.uncomp,
        storedBlobBytes: cas.stored,
        activeSessions: sess.active_n,
        archivedSessions: sess.archived_n,
    };
}
