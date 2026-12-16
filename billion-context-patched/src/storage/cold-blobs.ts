/**
 * Wave 4.3: Hot/cold column split for `sessions.metadata_json`.
 *
 * Moves bulky, infrequently-rewritten metadata payloads (`cacheLedger.lines`,
 * `foldAnchors`, `foldAnchorOrder`, `foldPositions`, `ingestClean`,
 * `handoffReply`, `handoffResponse`, `latchedTails`, `latchedNudges`) out of
 * the hot `sessions` row into `session_cold_blobs (session_id, blob_key,
 * value_json, updated_at)`.
 *
 * Keeping the main `sessions` row compact (< 4 KB single SQLite page) prevents
 * frequent `updated_at` / hot-counter writes from copying multi-MB SQLite
 * overflow chains on every turn, while leaving hot fields (`status`, `title`,
 * `parentSessionId`, `rawInputTokens`, `cacheLedger.agg`, `cacheLedger.folds`,
 * `conflictEvents`, etc.) inline so `store-gc.ts` and `webSummaryRows()` work
 * with zero breakage.
 *
 * Read paths transparently merge `session_cold_blobs` rows over
 * `sessions.metadata_json` (rows win on conflict; legacy unsplit rows without
 * extension rows — including pre-migration DBs opened strictly read-only —
 * return verbatim with zero writes).
 */

import type { StoreHost } from "./store-types.js";

/** Top-level metadata keys moved off `sessions.metadata_json` into
 *  `session_cold_blobs`. Matches the exact non-summary payload set already
 *  stripped by `webSummaryRows()` in `store-meta.ts`. */
export const COLD_METADATA_TOP_KEYS = [
    "ingestClean",
    "foldAnchors",
    "foldAnchorOrder",
    "foldPositions",
    "handoffReply",
    "handoffResponse",
    "latchedTails",
    "latchedNudges",
] as const;

/** Nested cold blob key for `metadata.cacheLedger.lines` (up to 2048 lines).
 *  Compact summary siblings (`cacheLedger.v`, `cacheLedger.agg`,
 *  `cacheLedger.folds`, etc.) stay inline in `sessions.metadata_json`. */
export const COLD_CACHE_LEDGER_LINES_KEY = "cacheLedger.lines" as const;

const COLD_TOP_KEY_SET: ReadonlySet<string> = new Set(COLD_METADATA_TOP_KEYS);

const COLD_BLOB_CACHE_LIMIT = 128;
const LEGACY_MIGRATION_BATCH = 64;

const COLD_SUBSTRING_PROBES = [
    "\"ingestClean\"",
    "\"foldAnchors\"",
    "\"foldAnchorOrder\"",
    "\"foldPositions\"",
    "\"handoffReply\"",
    "\"handoffResponse\"",
    "\"latchedTails\"",
    "\"latchedNudges\"",
    "\"lines\"",
] as const;

interface MinimalSqlite {
    prepare(sql: string): {
        get(...a: unknown[]): unknown;
        all(...a: unknown[]): unknown[];
        run(...a: unknown[]): unknown;
    };
    transaction<T>(fn: () => T): T;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Fast substring guard avoiding JSON.parse when no cold key can be present. */
export function mayContainColdMetadata(rawMetadataJson: string): boolean {
    if (!rawMetadataJson || rawMetadataJson === "{}") return false;
    for (const needle of COLD_SUBSTRING_PROBES) {
        if (rawMetadataJson.includes(needle)) return true;
    }
    return false;
}

/** Split an in-memory metadata object directly into compact hot JSON plus
 *  serialized cold blob rows (avoids double-stringifying/parsing multi-MB
 *  blobs during `planIngest`). */
export function splitMetadataObject(
    metadata: Record<string, unknown> | null | undefined,
): { hotMetadataJson: string; coldBlobs: Record<string, string>; didSplit: boolean } {
    if (!isPlainRecord(metadata)) {
        return { hotMetadataJson: JSON.stringify(metadata ?? {}), coldBlobs: {}, didSplit: false };
    }
    let hot: Record<string, unknown> | null = null;
    const coldBlobs: Record<string, string> = {};
    let didSplit = false;

    for (const key of COLD_METADATA_TOP_KEYS) {
        if (Object.prototype.hasOwnProperty.call(metadata, key) && metadata[key] !== undefined) {
            if (hot === null) hot = { ...metadata };
            const encoded = JSON.stringify(metadata[key]);
            if (encoded !== undefined) {
                coldBlobs[key] = encoded;
                delete hot[key];
                didSplit = true;
            }
        }
    }

    const rawLedger = metadata.cacheLedger;
    if (
        isPlainRecord(rawLedger) &&
        Object.prototype.hasOwnProperty.call(rawLedger, "lines") &&
        rawLedger.lines !== undefined
    ) {
        const encodedLines = JSON.stringify(rawLedger.lines);
        if (encodedLines !== undefined) {
            if (hot === null) hot = { ...metadata };
            const hotLedger: Record<string, unknown> = { ...rawLedger };
            delete hotLedger.lines;
            hot.cacheLedger = hotLedger;
            coldBlobs[COLD_CACHE_LEDGER_LINES_KEY] = encodedLines;
            didSplit = true;
        }
    }

    if (!didSplit) {
        return { hotMetadataJson: JSON.stringify(metadata), coldBlobs, didSplit: false };
    }
    return { hotMetadataJson: JSON.stringify(hot), coldBlobs, didSplit: true };
}

/** Split a serialized `metadata_json` string into compact hot JSON and cold
 *  blob rows. Corrupt or non-object JSON passes through untouched. */
export function splitMetadataJson(
    rawMetadataJson: string,
): { hotMetadataJson: string; coldBlobs: Record<string, string>; didSplit: boolean } {
    if (!mayContainColdMetadata(rawMetadataJson)) {
        return { hotMetadataJson: rawMetadataJson, coldBlobs: {}, didSplit: false };
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawMetadataJson);
    } catch {
        return { hotMetadataJson: rawMetadataJson, coldBlobs: {}, didSplit: false };
    }
    if (!isPlainRecord(parsed)) {
        return { hotMetadataJson: rawMetadataJson, coldBlobs: {}, didSplit: false };
    }
    const split = splitMetadataObject(parsed);
    if (!split.didSplit) {
        return { hotMetadataJson: rawMetadataJson, coldBlobs: {}, didSplit: false };
    }
    return split;
}

/** Merge extension `session_cold_blobs` rows back into `hotMetadataJson`.
 *  Returns `hotMetadataJson` verbatim when `coldBlobs` is absent or empty
 *  (zero overhead and transparent compatibility with legacy unsplit rows).
 *  Extension rows win over any residual inline copy on key collision. */
export function mergeColdBlobsIntoMetadataJson(
    hotMetadataJson: string,
    coldBlobs: Record<string, string> | null | undefined,
): string {
    if (!coldBlobs) return hotMetadataJson;
    const entries = Object.entries(coldBlobs);
    if (entries.length === 0) return hotMetadataJson;

    let parsed: unknown;
    try {
        parsed = JSON.parse(hotMetadataJson);
    } catch {
        return hotMetadataJson;
    }
    if (!isPlainRecord(parsed)) return hotMetadataJson;

    const merged: Record<string, unknown> = { ...parsed };
    let changed = false;
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

    for (const [blobKey, valueJson] of entries) {
        let value: unknown;
        try {
            value = JSON.parse(valueJson);
        } catch {
            continue;
        }
        if (blobKey === COLD_CACHE_LEDGER_LINES_KEY) {
            const baseLedger = isPlainRecord(merged.cacheLedger) ? { ...merged.cacheLedger } : {};
            baseLedger.lines = value;
            merged.cacheLedger = baseLedger;
            changed = true;
        } else if (COLD_TOP_KEY_SET.has(blobKey)) {
            merged[blobKey] = value;
            changed = true;
        }
    }
    return changed ? JSON.stringify(merged) : hotMetadataJson;
}

/** Probe whether `session_cold_blobs` exists in the connected database.
 *  Cached on `host.state.hasColdBlobsTable`; `false` is re-checked after
 *  `PRAGMA data_version` changes so read-only openers never fail on legacy DBs
 *  that lack the table yet. */
export function hasColdBlobsTable(host: StoreHost): boolean {
    if (host.state.hasColdBlobsTable === true) return true;
    if (host.state.hasColdBlobsTable === false) return false;
    try {
        const row = host.db
            .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'session_cold_blobs'")
            .get() as { ok?: number } | undefined;
        const present = row?.ok === 1;
        host.state.hasColdBlobsTable = present;
        return present;
    } catch {
        return false;
    }
}

function readColdBlobRows(host: StoreHost, sessionId: string): Record<string, string> {
    if (!hasColdBlobsTable(host)) return {};
    const rows = host.db
        .prepare("SELECT blob_key, value_json FROM session_cold_blobs WHERE session_id = ?")
        .all(sessionId) as { blob_key: string; value_json: string }[];
    const out: Record<string, string> = {};
    for (const r of rows) out[r.blob_key] = r.value_json;
    return out;
}

function setColdBlobCache(host: StoreHost, sessionId: string, val: Record<string, string>): void {
    host.state.coldBlobCache.delete(sessionId);
    host.state.coldBlobCache.set(sessionId, val);
    if (host.state.coldBlobCache.size > COLD_BLOB_CACHE_LIMIT) {
        const oldest = host.state.coldBlobCache.keys().next();
        if (!oldest.done) host.state.coldBlobCache.delete(oldest.value);
    }
}

/** Read all cold blob rows for one session (null when none exist or table is
 *  absent on a legacy read-only DB). Callers must have synced `data_version`
 *  when cross-connection freshness matters. */
export function readColdBlobs(host: StoreHost, sessionId: string): Record<string, string> | null {
    if (!hasColdBlobsTable(host)) return null;
    const cached = host.state.coldBlobCache.get(sessionId);
    if (cached !== undefined) {
        return Object.keys(cached).length > 0 ? { ...cached } : null;
    }
    const rows = readColdBlobRows(host, sessionId);
    setColdBlobCache(host, sessionId, rows);
    return Object.keys(rows).length > 0 ? { ...rows } : null;
}

/** Diff-write cold blob rows for one session inside the caller's transaction.
 *  Unchanged blobs perform ZERO SQLite writes; dropped keys are deleted. */
export function applyColdBlobs(
    host: StoreHost,
    sessionId: string,
    blobs: Record<string, string>,
    updatedAt: number,
): void {
    if (!hasColdBlobsTable(host)) return;
    const existing = host.state.coldBlobCache.get(sessionId) ?? readColdBlobRows(host, sessionId);
    const delStmt = host.db.prepare("DELETE FROM session_cold_blobs WHERE session_id = ? AND blob_key = ?");
    for (const key of Object.keys(existing)) {
        if (blobs[key] === undefined) {
            delStmt.run(sessionId, key);
        }
    }
    const entries = Object.entries(blobs);
    if (entries.length > 0) {
        const upsert = host.db.prepare(
            "INSERT INTO session_cold_blobs (session_id, blob_key, value_json, updated_at) VALUES (?, ?, ?, ?) " +
                "ON CONFLICT(session_id, blob_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        );
        const ts = Number.isFinite(updatedAt) ? Math.floor(updatedAt) : Date.now();
        for (const [key, valueJson] of entries) {
            if (existing[key] === valueJson) continue;
            upsert.run(sessionId, key, valueJson, ts);
        }
    }
    setColdBlobCache(host, sessionId, { ...blobs });
}

/** Delete all cold blobs belonging to one session (plus cache eviction).
 *  Defense-in-depth alongside `ON DELETE CASCADE` on `sessions`. */
export function deleteColdBlobsForSession(host: StoreHost, sessionId: string): void {
    host.state.coldBlobCache.delete(sessionId);
    if (!hasColdBlobsTable(host)) return;
    host.db.prepare("DELETE FROM session_cold_blobs WHERE session_id = ?").run(sessionId);
}

/** Sweep any orphan `session_cold_blobs` rows whose parent session no longer
 *  exists or is archived (e.g. if an external tool bypassed FK cascades). */
export function sweepOrphanColdBlobs(host: StoreHost): number {
    if (!hasColdBlobsTable(host)) return 0;
    const res = host.db
        .prepare(
            "DELETE FROM session_cold_blobs WHERE NOT EXISTS (" +
                "SELECT 1 FROM sessions s WHERE s.session_id = session_cold_blobs.session_id AND s.status != 'archived'" +
                ")",
        )
        .run();
    const deleted = Number(res.changes ?? 0);
    if (deleted > 0) host.state.coldBlobCache.clear();
    return deleted;
}

/** Idempotently migrate legacy unsplit `sessions.metadata_json` rows into
 *  `session_cold_blobs` in bounded atomic batches.
 *
 *  Strictly no-op when `PRAGMA query_only` is enabled, when `sessions` or
 *  `session_cold_blobs` is absent, or when all rows are already slimmed
 *  (zero write transactions opened in the already-migrated steady state). */
export function migrateLegacyColdBlobs(
    db: MinimalSqlite,
    coldBlobCache?: Map<string, Record<string, string>>,
): { migratedSessions: number; migratedBlobs: number } {
    try {
        const q = db.prepare("PRAGMA query_only").get() as Record<string, unknown> | undefined;
        if (Number(q ? Object.values(q)[0] : 0) !== 0) {
            return { migratedSessions: 0, migratedBlobs: 0 };
        }
    } catch {
        return { migratedSessions: 0, migratedBlobs: 0 };
    }

    const hasTables = ["sessions", "session_cold_blobs"].every(
        (name) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined,
    );
    if (!hasTables) return { migratedSessions: 0, migratedBlobs: 0 };

    const candidateSql = `SELECT session_id FROM sessions
        WHERE session_id > ?
          AND metadata_json != '{}'
          AND (
              (metadata_json LIKE '%"cacheLedger"%' AND metadata_json LIKE '%"lines"%')
              OR metadata_json LIKE '%"foldAnchors"%'
              OR metadata_json LIKE '%"foldAnchorOrder"%'
              OR metadata_json LIKE '%"foldPositions"%'
              OR metadata_json LIKE '%"ingestClean"%'
              OR metadata_json LIKE '%"handoffReply"%'
              OR metadata_json LIKE '%"handoffResponse"%'
              OR metadata_json LIKE '%"latchedTails"%'
              OR metadata_json LIKE '%"latchedNudges"%'
          )
        ORDER BY session_id
        LIMIT ?`;

    const selectCandidates = db.prepare(candidateSql);
    const selectFresh = db.prepare(
        "SELECT metadata_json, updated_at, status FROM sessions WHERE session_id = ?",
    );
    const insertCold = db.prepare(
        "INSERT INTO session_cold_blobs (session_id, blob_key, value_json, updated_at) VALUES (?, ?, ?, ?) " +
            "ON CONFLICT(session_id, blob_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at " +
            "WHERE excluded.updated_at >= session_cold_blobs.updated_at",
    );
    const updateSession = db.prepare("UPDATE sessions SET metadata_json = ? WHERE session_id = ?");

    let cursor = "";
    let migratedSessions = 0;
    let migratedBlobs = 0;

    for (;;) {
        const candidates = selectCandidates.all(cursor, LEGACY_MIGRATION_BATCH) as Array<{
            session_id: string;
        }>;
        if (candidates.length === 0) break;
        cursor = candidates[candidates.length - 1]!.session_id;

        // Re-read metadata_json, updated_at, and status INSIDE BEGIN IMMEDIATE
        // so concurrent hot updates or archives committed after the candidate
        // scan are never clobbered by a stale snapshot (TOCTOU-safe).
        const batchCounts = db.transaction(() => {
            let batchSessions = 0;
            let batchBlobs = 0;
            for (const c of candidates) {
                const fresh = selectFresh.get(c.session_id) as
                    | { metadata_json: string; updated_at: number; status: string }
                    | undefined;
                if (!fresh) continue;
                const split = splitMetadataJson(fresh.metadata_json);
                if (!split.didSplit) continue;
                const updatedAt =
                    typeof fresh.updated_at === "number" && Number.isFinite(fresh.updated_at)
                        ? fresh.updated_at
                        : Date.now();
                if (fresh.status !== "archived") {
                    for (const [blobKey, valueJson] of Object.entries(split.coldBlobs)) {
                        insertCold.run(c.session_id, blobKey, valueJson, updatedAt);
                        batchBlobs++;
                    }
                }
                updateSession.run(split.hotMetadataJson, c.session_id);
                batchSessions++;
            }
            return { batchSessions, batchBlobs };
        });
        migratedSessions += batchCounts.batchSessions;
        migratedBlobs += batchCounts.batchBlobs;
        if (batchCounts.batchSessions > 0) {
            coldBlobCache?.clear();
        }

        if (candidates.length < LEGACY_MIGRATION_BATCH) break;
    }

    return { migratedSessions, migratedBlobs };
}
