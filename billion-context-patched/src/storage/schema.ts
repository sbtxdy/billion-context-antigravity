import { inflateRawSync } from "node:zlib";
import { identityOfStoredContent } from "./identity.js";
import { log as loggerLog } from "../logger.js";
import {
    ORPHAN_BLOCKS_DDL,
    SESSION_COLD_BLOBS_DDL,
    STATE_FIELDS_DDL,
    STORAGE_DDL_V1_CORE,
    STORAGE_DDL_V1_LEGACY,
    STORAGE_SCHEMA_VERSION,
} from "./schema-ddl.js";
import { migrateLegacyColdBlobs } from "./cold-blobs.js";

export {
    STORAGE_DDL_V1_FOR_TESTS,
    STORAGE_PRAGMAS,
    STORAGE_SCHEMA_VERSION,
    storagePragmas,
    WAL_JOURNAL_SIZE_LIMIT,
} from "./schema-ddl.js";

/** Applied inside one transaction whenever user_version < STORAGE_SCHEMA_VERSION. */
export function migrateSchema(db: {
    exec(sql: string): void;
    prepare(sql: string): { get(...a: unknown[]): unknown; all(...a: unknown[]): unknown[]; run(...a: unknown[]): unknown };
    transaction<T>(fn: () => T): T;
}): { from: number; to: number } {
    const row = db.prepare("PRAGMA user_version").get() as { user_version: number } | undefined;
    const from = row?.user_version ?? 0;
    // v12 (#5874) is PROBE-FIRST, not version-gated. A sibling branch may
    // have consumed the version numbers after v11 for its own additive DDL
    // while ours was still unmerged — real-world 2026-11-08: #5855 landed
    // v12+v13 (the pf_* planes) into a SHARED database, and this branch's
    // old `if (from < 12)` block was skipped by the early return below, so
    // the plane died on first save with "no such table: l1_world". The DDL
    // is pure CREATE ... IF NOT EXISTS (no backfill, no rewrite of existing
    // rows), so it is safe to run at ANY from-version; probing for the
    // table itself (the discipline v2/v5/v6/v8 already use) makes both
    // merge orderings coexist without renumbering — the final master
    // version number stays a mechanical merge-time hygiene step.
    const hasOrphanBlocks = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'orphan_blocks'")
        .get();
    if (!hasOrphanBlocks) db.exec(ORPHAN_BLOCKS_DDL);
    const hasStateFields = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'state_fields'")
        .get();
    if (!hasStateFields) db.exec(STATE_FIELDS_DDL);
    const hasColdBlobs = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_cold_blobs'")
        .get();
    if (!hasColdBlobs) db.exec(SESSION_COLD_BLOBS_DDL);
    const hasAllLegacyTables = ["content", "messages", "blocks", "dead_refs", "refs", "checkpoints", "ccr_entries", "conversations", "message_media"].every(
        (name) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined,
    );
    if (!hasAllLegacyTables) db.exec(STORAGE_DDL_V1_LEGACY);
    // 2×2 (#5874 brief, element-level world): the L1 world carries the
    // per-element msgid ENVELOPE ({id, pos} canon, §4.0) in addition to the
    // session-level witness_probe. Pure additive probe-first ALTER (a dev
    // #7439 step 6: blocks self-contained — the summary bytes and msgid
    // coordinates move INTO the blocks table (zero cross-table pointers).
    // PROBE-FIRST, not version-gated: the blocks table is a master table
    // (pre-existing), so a probe-first ALTER is the safe pattern.
    const blocksCols = (db.prepare("PRAGMA table_info(blocks)").all() as unknown as { name?: unknown }[])
        .map((c) => (typeof c?.name === "string" ? c.name : ""));
    if (blocksCols.length > 0) {
        if (!blocksCols.includes("summary_bytes")) db.exec("ALTER TABLE blocks ADD COLUMN summary_bytes BLOB");
        if (!blocksCols.includes("start_msgid")) db.exec("ALTER TABLE blocks ADD COLUMN start_msgid TEXT");
        if (!blocksCols.includes("end_msgid")) db.exec("ALTER TABLE blocks ADD COLUMN end_msgid TEXT");
    }
    // #6785 step 6: ccr_entries.orig_hash — PROBE-FIRST, not version-gated:
    // a db whose user_version is already at the current version (the #5855
    // field build wrote v12/v13 into shared databases) takes the early
    // return below and would never pick the column up if the probe sat
    // inside the transaction. Every pre-existing db must get it, so probe
    // unconditionally; a fresh db's table does not exist yet at this point
    // (PRAGMA table_info → empty) and the base DDL above already carries
    // the column. Pre-step-6 rows keep NULL; their full ccr_json envelope
    // remains the read authority (slim.ts). The index rides the same probe
    // (#5539 FK-child discipline; a lib that already carried the column but
    // not the key converges on the idempotent CREATE).
    const ccrCols = (db.prepare("PRAGMA table_info(ccr_entries)").all() as unknown as { name?: unknown }[])
        .map((c) => (typeof c?.name === "string" ? c.name : ""));
    if (ccrCols.length > 0) {
        if (!ccrCols.includes("orig_hash")) {
            db.exec("ALTER TABLE ccr_entries ADD COLUMN orig_hash TEXT REFERENCES content(hash)");
        }
        db.exec("CREATE INDEX IF NOT EXISTS idx_ccr_entries_orig_hash ON ccr_entries(orig_hash)");
    }
    // 身份表收拢 (discussions/7591): the R3 breaker latch moves onto the
    // sessions row — the l1_world row it used to latch is a dead carrier
    // once egress-on stops writing that table. PROBE-FIRST, not version-
    // gated (same discipline as the ccr/blocks probes above): a db whose
    // user_version already sits at the current version still picks the
    // column up here; a fresh db already carries it from the base DDL.
    // NULL/0 = not latched, else the epoch-ms of the latch.
    const sessionCols = (db.prepare("PRAGMA table_info(sessions)").all() as unknown as { name?: unknown }[])
        .map((c) => (typeof c?.name === "string" ? c.name : ""));
    if (sessionCols.length > 0 && !sessionCols.includes("r3_latched_at")) {
        db.exec("ALTER TABLE sessions ADD COLUMN r3_latched_at INTEGER");
    }
    // #7658: the egress fork point (FLOW-clock watermark the four egress
    // tables were copied at) — probe-first, same discipline as r3_latched_at.
    if (sessionCols.length > 0 && !sessionCols.includes("fork_egress_watermark")) {
        db.exec("ALTER TABLE sessions ADD COLUMN fork_egress_watermark INTEGER");
    }
    // Wave 4.3: one-time cold-blob split ONLY when upgrading a legacy DB
    // (either session_cold_blobs was just created on a pre-Wave-4.3 DB, or
    // user_version < STORAGE_SCHEMA_VERSION). On an already-migrated steady-state
    // open (from >= STORAGE_SCHEMA_VERSION && hasColdBlobs), return immediately
    // with zero sessions B-tree scan / zero writes (#7156 open contract).
    if (from >= STORAGE_SCHEMA_VERSION) {
        if (!hasColdBlobs && sessionCols.length > 0) {
            runLegacyColdBlobMigration(db);
        }
        return { from, to: from };
    }
    let needV8Backfill = false;
    db.transaction(() => {
        if (from < 1) {
            db.exec(STORAGE_DDL_V1_CORE);
            db.exec(STORAGE_DDL_V1_LEGACY);
        }
        if (from < 2) {
            // v2 identity columns — probe first: dev-window builds whose V1
            // DDL already carried them must not fail on duplicate columns.
            const cols = (db.prepare("PRAGMA table_info(sessions)").all() as unknown as { name?: unknown }[])
                .map((c) => (typeof c?.name === "string" ? c.name : ""));
            if (!cols.includes("namespace")) {
                db.exec("ALTER TABLE sessions ADD COLUMN namespace TEXT NOT NULL DEFAULT 'proxy'");
            }
            if (!cols.includes("origin")) {
                db.exec("ALTER TABLE sessions ADD COLUMN origin TEXT");
            }
        }
        if (from < 3) {
            // v3 identity index (#2960 R2.1): create + backfill from the
            // sessions rows themselves. Both statements are idempotent
            // (IF NOT EXISTS / OR IGNORE) so any dev-window lib that already
            // carried the table re-lands cleanly.
            db.exec("CREATE TABLE IF NOT EXISTS conversations (\n                namespace        TEXT NOT NULL,\n                conversation_id  TEXT NOT NULL,\n                session_id       TEXT NOT NULL,\n                claimed_at       INTEGER NOT NULL,\n                PRIMARY KEY (namespace, conversation_id)\n            ) WITHOUT ROWID");
            db.exec("INSERT OR IGNORE INTO conversations (namespace, conversation_id, session_id, claimed_at) " +
                "SELECT namespace, session_id, session_id, updated_at FROM sessions");
        }
        if (from < 4) {
            // v4 extension namespaces (#3069): host/plugin state substrate.
            // Idempotent CREATEs so any dev-window lib that already carried
            // the tables re-lands cleanly.
            db.exec("CREATE TABLE IF NOT EXISTS session_ext (\n                session_id      TEXT NOT NULL,\n                key             TEXT NOT NULL,\n                value_json      TEXT NOT NULL,\n                updated_at      INTEGER NOT NULL,\n                PRIMARY KEY (session_id, key)\n            ) WITHOUT ROWID");
            db.exec("CREATE TABLE IF NOT EXISTS kv_store (\n                namespace       TEXT NOT NULL,\n                key             TEXT NOT NULL,\n                value_json      TEXT NOT NULL,\n                updated_at      INTEGER NOT NULL,\n                PRIMARY KEY (namespace, key)\n            ) WITHOUT ROWID");
        }
        if (from < 7) {
            // v7 media CAS (#3762): message→media mapping table. Idempotent
            // CREATE — pre-v7 rows keep their inline bytes and read back
            // verbatim (lazy: no backfill rehash).
            db.exec("CREATE TABLE IF NOT EXISTS message_media (\n                session_id      TEXT NOT NULL,\n                seq             INTEGER NOT NULL,\n                media_hash      TEXT NOT NULL REFERENCES content(hash),\n                PRIMARY KEY (session_id, seq, media_hash)\n            ) WITHOUT ROWID");
        }
        if (from < 5) {
            // v5 ingest watermark (#3133): additive NULLable column on
            // sessions. Probe first — same duplicate-column discipline as v2
            // (a dev-window build that already carried it re-lands cleanly).
            const cols = (db.prepare("PRAGMA table_info(sessions)").all() as unknown as { name?: unknown }[])
                .map((c) => (typeof c?.name === "string" ? c.name : ""));
            if (!cols.includes("last_ingested_seq")) {
                db.exec("ALTER TABLE sessions ADD COLUMN last_ingested_seq INTEGER");
            }
        }
        if (from < 6) {
            // v6 reap journal (#3841): nullable column holding the block
            // contents of REAPED blocks (#2695 reap keeps blockContents
            // while state.blocks loses the entry — the journal carries that
            // content across restarts so reaped blocks never resurrect).
            // NULL = the session has no reaped orphans (pre-v6 rows keep
            // old behavior).
            const cols = (db.prepare("PRAGMA table_info(sessions)").all() as unknown as { name?: unknown }[])
                .map((c) => (typeof c?.name === "string" ? c.name : ""));
            if (!cols.includes("orphans_json")) {
                db.exec("ALTER TABLE sessions ADD COLUMN orphans_json TEXT");
            }
        }
        if (from < 8) {
            // v8 position-independent identity + historian tombstones
            // (#4390). identity: the cross-save JOIN key (stored-bytes
            // serialization minus id/wireIndex) — content_hash stays the
            // byte-faithful CAS key. retired_at: the authoritative-set sweep
            // tombstones absent rows instead of deleting them (rewind/undo
            // history survives; getMessages filters retired rows).
            // Probe-first: dev-window builds whose DDL already carried the
            // columns must not fail on duplicate ALTERs (v2 discipline).
            const msgCols = (db.prepare("PRAGMA table_info(messages)").all() as unknown as { name?: unknown }[])
                .map((c) => (typeof c?.name === "string" ? c.name : ""));
            if (!msgCols.includes("identity")) {
                db.exec("ALTER TABLE messages ADD COLUMN identity TEXT NOT NULL DEFAULT ''");
            }
            if (!msgCols.includes("retired_at")) {
                db.exec("ALTER TABLE messages ADD COLUMN retired_at INTEGER");
            }
            db.exec("CREATE INDEX IF NOT EXISTS idx_messages_identity ON messages (session_id, msg_id, identity)");
            // The identity backfill runs AFTER this transaction (see
            // migrateV8Identities below), one session per transaction:
            // v0.1.207 loaded EVERY message's content bytes into memory in a
            // single .all() here inside one transaction, so multi-GB stores
            // OOM'd on first open — and because the user_version bump sat in
            // the same transaction, every subsequent open re-ran the whole
            // migration and re-OMM'd: permanently unopenable stores (#4677).
            needV8Backfill = true;
        }
        if (from < 9) {
            // v9 zero-ref collection index (#4796): gc()'s sweep and the
            // dry-run count address content BY refcount — without this index
            // every run full-scans the CAS table. Field report: 766K rows /
            // ~20 GB, one uncommitted `DELETE ... WHERE refcount <= 0` ran
            // 8 hours with zero committed rows, its WAL frames could never
            // checkpoint, and the held write lock starved live proxies. The
            // index makes candidate selection an index range scan; building
            // it once on an already-bloated db costs about what open-time
            // quick_check pays on EVERY open (#4175). Idempotent CREATE so a
            // dev-window lib that already carried it re-lands cleanly.
            db.exec("CREATE INDEX IF NOT EXISTS idx_content_refcount ON content(refcount)");
        }
        if (from < 10) {
            // v10 (#4313): immutable message wall-clock stamp. Nullable, no
            // backfill — pre-feature rows read NULL and render without the
            // time attribute (legacy bytes unchanged). Probe-first like v8.
            const tsCols = (db.prepare("PRAGMA table_info(messages)").all() as unknown as { name?: unknown }[])
                .map((c) => (typeof c?.name === "string" ? c.name : ""));
            if (!tsCols.includes("ts")) {
                db.exec("ALTER TABLE messages ADD COLUMN ts INTEGER");
            }
        }
        // #6785 step 6: ccr_entries.orig_hash — probe-first, moved ABOVE the
        // version early return (a #5855-era db already at user_version 12
        // must pick the column up; the in-transaction probe it was at never
        // ran there). See the probe-first note before the early return.
        if (from < 11) {
            // v11 (#5539): FK child indexes on content.hash — see the header
            // note and the DDL comment above for the mechanism and field
            // evidence. Idempotent CREATEs, same discipline as v9; a
            // dev-window lib that already carried them re-lands cleanly.
            db.exec("CREATE INDEX IF NOT EXISTS idx_messages_content_hash ON messages(content_hash)");
            db.exec("CREATE INDEX IF NOT EXISTS idx_blocks_one_hash ON blocks(one_hash)");
            db.exec("CREATE INDEX IF NOT EXISTS idx_blocks_summary_hash ON blocks(summary_hash)");
            db.exec("CREATE INDEX IF NOT EXISTS idx_ccr_entries_content_hash ON ccr_entries(content_hash)");
            db.exec("CREATE INDEX IF NOT EXISTS idx_message_media_media_hash ON message_media(media_hash)");
            db.exec("CREATE INDEX IF NOT EXISTS idx_checkpoints_state_hash ON checkpoints(state_hash)");
        }
        // v12 (#5874 P0): snapshot-table compression foundation — ensured
        // PROBE-FIRST above (coexists with sibling-branch DDL that consumed
        // the v12/v13 numbers, see the note before the early return).
        // Pure additivity: no backfill, no rewrite of existing rows.
        // Rollback = DROP the tables and set user_version back
        // (T1 pins the byte-identical behavior in both directions).
    });
    if (needV8Backfill) migrateV8Identities(db);
    if (from > 0) runLegacyColdBlobMigration(db);
    db.exec(`PRAGMA user_version = ${STORAGE_SCHEMA_VERSION}`);
    // #7574: idx_conversations_session ships inside STORAGE_DDL_V1, so only
    // a database BORN on a current build ever had it — a library that
    // climbed to its user_version from an earlier release took the versioned
    // steps above and never the v1 DDL, so every conversations(session_id)
    // lookup stayed a full scan. Probe the index itself and create it on the
    // first open that misses it (the table exists on every path: v1 DDL on a
    // fresh file, the `from < 3` step, or already).
    const hasConversations = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversations'")
        .get();
    const hasConversationsIndex = hasConversations ? db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_conversations_session'")
        .get() : undefined;
    if (hasConversations && hasConversationsIndex === undefined) {
        db.exec("CREATE INDEX IF NOT EXISTS idx_conversations_session ON conversations(session_id)");
    }
    return { from, to: STORAGE_SCHEMA_VERSION };
}

function runLegacyColdBlobMigration(db: {
    prepare(sql: string): { get(...a: unknown[]): unknown; all(...a: unknown[]): unknown[]; run(...a: unknown[]): unknown };
    transaction<T>(fn: () => T): T;
}): void {
    const coldMig = migrateLegacyColdBlobs(db);
    if (coldMig.migratedSessions > 0) {
        loggerLog(
            "info",
            `[storage] migrated ${coldMig.migratedSessions} legacy session(s) (${coldMig.migratedBlobs} cold blob(s)) into session_cold_blobs`,
        );
    }
}

/** Same v7 shape as the wireIndex-split generations the polluted formula
 *  minted: same (msg_id, identity) after the strip → keep the FIRST arrival
 *  (lowest seq), drop the later duplicates and hand their CAS refs back —
 *  but streamed one session per transaction (#4677): a crash between sessions
 *  leaves the done sessions committed and user_version still 7, so the next
 *  open skips them (no rows with identity = '') and resumes; memory holds one
 *  page window + one session's keeper keys, never the store's bytes. Rows
 *  whose content bytes are missing from the CAS get the ABSENT marker — a
 *  "absent:" prefix — a string no sha256 hex output can equal (it carries a
 *  ':' and is shorter than 64 hex chars), so their session terminates
 *  instead of rescanning forever; joins treat it exactly like the v0.1.207
 *  leftover '' (neither can match a live-computed identity). Printable on
 *  purpose: node:sqlite truncates bound strings at an embedded NUL, so the
 *  \u0000-shaped marker silently bound as '' — the row looked unmigrated
 *  forever and got rescanned on every open. */
const ABSENT_IDENTITY = "absent:";
const V8_BACKFILL_PAGE = 500;

function migrateV8Identities(db: {
    exec(sql: string): void;
    prepare(sql: string): { get(...a: unknown[]): unknown; all(...a: unknown[]): unknown[]; run(...a: unknown[]): unknown };
    transaction<T>(fn: () => T): T;
}): void {
    const sessions = db.prepare("SELECT DISTINCT session_id FROM messages WHERE identity = ''").all() as { session_id: string }[];
    if (sessions.length === 0) return;
    // Backfilling a multi-GB store takes minutes-to-hours — log start,
    // steady-state progress and completion so a slow first open reads as
    // "migrating", not "hung" (#4677 fix direction 4).
    loggerLog(
        "info",
        `[storage] schema v8 migration: streaming identity backfill over ${sessions.length} session(s), one transaction per session (resumable — committed sessions are not reprocessed after a crash)`,
    );
    const total = sessions.length;
    let done = 0;
    const page = db.prepare(
        "SELECT m.seq AS seq, m.msg_id AS msg_id, m.content_hash AS content_hash, c.bytes AS content, c.algo AS algo " +
            "FROM messages m LEFT JOIN content c ON c.hash = m.content_hash " +
            "WHERE m.session_id = ? AND m.identity = '' AND m.seq > ? ORDER BY m.seq LIMIT ?",
    );
    const upd = db.prepare("UPDATE messages SET identity = ? WHERE session_id = ? AND seq = ?");
    const decRef = db.prepare("UPDATE content SET refcount = refcount - 1 WHERE hash = ? AND refcount > 0");
    const delMedia = db.prepare("DELETE FROM message_media WHERE session_id = ? AND seq = ?");
    const mediaOf = db.prepare("SELECT media_hash FROM message_media WHERE session_id = ? AND seq = ?");
    const delMsg = db.prepare("DELETE FROM messages WHERE session_id = ? AND seq = ?");
    try {
        for (const s of sessions) {
            const keep = new Set<string>();
            const updates: { seq: number; identity: string }[] = [];
            const drops: { seq: number; content_hash: string }[] = [];
            let cursor = -1;
            for (;;) {
                const rows = page.all(s.session_id, cursor, V8_BACKFILL_PAGE) as {
                    seq: number;
                    msg_id: string;
                    content_hash: string;
                    content: string | Uint8Array | null;
                    algo?: string | null;
                }[];
                if (rows.length === 0) break;
                for (const r of rows) {
                    cursor = r.seq;
                    // node:sqlite returns BLOB as Uint8Array — normalize to utf8
                    // before hashing (JSON.parse would coerce it to a comma list
                    // and silently hash the wrong input).
                    const decodedText =
                        r.content == null
                            ? null
                            : typeof r.content === "string"
                              ? r.content
                              : (() => {
                                    const buf = Buffer.from(r.content);
                                    if (r.algo !== "sha256+deflate") return buf.toString("utf8");
                                    try { return inflateRawSync(buf).toString("utf8"); } catch { return buf.toString("utf8"); }
                                })();
                    const identity =
                        decodedText === null
                            ? ABSENT_IDENTITY
                            : identityOfStoredContent(decodedText);
                    const key = `${r.msg_id}\u0000${identity}`;
                    if (keep.has(key)) drops.push({ seq: r.seq, content_hash: r.content_hash });
                    else {
                        keep.add(key);
                        updates.push({ seq: r.seq, identity });
                    }
                }
                if (rows.length < V8_BACKFILL_PAGE) break;
            }
            // One transaction per session: keepers get their identity, the later
            // duplicates hand their media mappings + message rows + CAS refs back
            // (delete referencing rows FIRST — the #4242 discipline; refcount may
            // reach 0, the next gc run collects those content rows). The > 0
            // floor on decRef mirrors the releaseContent guards so an
            // already-corrupt ledger cannot go negative during migration.
            db.transaction(() => {
                for (const u of updates) upd.run(u.identity, s.session_id, u.seq);
                for (const d of drops) {
                    for (const mm of mediaOf.all(s.session_id, d.seq) as { media_hash: string }[]) {
                        decRef.run(mm.media_hash);
                    }
                    delMedia.run(s.session_id, d.seq);
                    delMsg.run(s.session_id, d.seq);
                    decRef.run(d.content_hash);
                }
            });
            done += 1;
            if (done % 100 === 0 || done === total) {
                loggerLog("info", `[storage] schema v8 migration: ${done}/${total} session(s) backfilled`);
            }
        }
    } catch (err) {
        loggerLog(
            "error",
            `[storage] schema v8 migration failed after ${done}/${total} session(s) — committed sessions keep their progress and the migration resumes automatically on the next open (no data loss, no need to touch user_version by hand). Error: ${String(err)}`,
        );
        throw err;
    }
}

