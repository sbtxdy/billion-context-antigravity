/**
 * Unified storage schema v1 DDL & pragma constants (#2671, upstream 6-OVERALL-DESIGN.md §schema).
 *
 * Principles encoded here:
 *  - messages/content/blocks are append-only facts (UPDATE is a bug; the
 *    only legal mutations are inserts and the documented active/supersedes
 *    transitions on blocks, plus refcount maintenance on content).
 *  - The compression ledger (blocks) is the crown jewel: every state change
 *    to it is one transaction.
 *  - Views are NEVER stored as content. Phase 1 does carry VIEW POINTERS
 *    (blocks.ord, sessions.tail_json) so the legacy load view can be
 *    reconstructed byte-exactly while the content itself lives once.
 *
 * Phase 1 representation discipline ("verbatim fact + verified projection"):
 *  - blocks.payload_json / messages.content / sessions.{meta,stats,metadata,
 *    kstate,ccr}_json hold the VERBATIM serialized facts (exact bytes the
 *    legacy reader would parse back).
 *  - Every scalar column is a PROJECTION extracted from those facts for
 *    querying. The dry-run verifier asserts projection == fact, so the
 *    columns cannot silently drift while reads still come from facts.
 *    Later phases flip readers to the projections one field at a time,
 *    guarded by the same assertions.
 *
 * Deltas from the public design sketch, all documented in the PR:
 *  - dead_refs table: tombstones are ledger family (kernel state carries
 *    them; #2370) — the sketch omitted them.
 *  - sessions.meta_json/stats_json/metadata_json/kstate_json/ccr_json and
 *    blocks.payload_json: single-column carry for kernel internals and
 *    legacy bags. One column = the #2388 "cloner drops a field" bug class
 *    is structurally impossible; column-level normalization is deferred
 *    until a consumer needs to query inside a bag.
 *  - content.bytes BLOB: chunks/ file extraction (open design question #6)
 *    is deferred — under a few GiB the single-file layout is simpler and
 *    keeps ingest atomic. `algo` names the digest; layout can move later.
 */

// v1: initial release shape (dev window) — sessions WITHOUT the identity
//        provenance columns.
// v2: identity registry (#2960/#2963) — sessions gains `namespace` and
//        `origin` (NULL-safe, constant defaults). Fresh databases create the
//        v2 shape directly; dev-window v1 databases upgrade in place via
//        idempotent ALTER TABLE (column presence probed first, so a dev
//        build that already carried the columns in its V1 DDL also lands
//        cleanly). §7.4: persisted-format changes are human-gated — this
//        bump is the review finding ② follow-up on merged #2815.
//      - v3: conversations identity index (#2960 R2.1). Fresh databases
//        create the v3 shape directly; older libs backfill idempotently.
//      - v4: extension namespaces (#3069) — session_ext (per-session
//        arbitrary state, swept with the session) + kv_store (namespaced
//        key/value for lane-level and global host state, caller-managed
//        lifecycle). Both are host/plugin/UI substrate: kernel state stays
//        in kstate_json and NEVER migrates here (no digest parity churn —
//        these tables are outside the LegacySessionLike view). Fresh
//        databases create the v4 shape directly; the migration is two
//        idempotent CREATE TABLE IF NOT EXISTS statements.
//      - v5: per-session ingest watermark (#3133) — sessions gains
//        `last_ingested_seq`, the absolute seq backing the last tail
//        message of the most recent save (NULL = no trusted prefix, full
//        ingest). The trusted prefix length is re-read from the existing
//        tail_json tailSeqs written by the same transaction — no second
//        column. Point lookups and MAX(seq) stay on the pre-existing
//        PRIMARY KEY (session_id, seq) / idx_messages_session — no new
//        index. Both directions compatible: an older build opening a v5
//        file no-ops at the version gate (extra column ignored); a newer
//        build upgrades a v4 file with one idempotent ALTER TABLE.
//      - v10: immutable per-message local time-of-occurrence (#4313) —
//        messages gains nullable `ts` (epoch ms, stamped once at ingest,
//        never updated). No backfill: pre-feature rows stay NULL and keep
//        rendering without the tag's time attribute. Same both-directions
//        compatibility as v5 (older build ignores, newer build ALTERs).
//      - v11: FK child indexes on content.hash (#5539) — every column that
//        REFERENCES content(hash) gains its own index: messages(content_hash),
//        blocks(one_hash), blocks(summary_hash), ccr_entries(content_hash),
//        message_media(media_hash), checkpoints(state_hash). With
//        foreign_keys=ON, deleting a parent content row must prove no child
//        row still references it; without an index on the child column
//        SQLite full-scans the whole child table once PER deleted parent row.
//        releaseContent() removes one parent per released hash (~3K/turn on a
//        busy session), so every turn paid ~3K × 6 full scans — field report
//        #5539: 20–35 s/turn at ~18K messages, 4–5 s after adding the five
//        child indexes he listed (checkpoints.state_hash is this fix's sixth,
//        same mechanism, missed by the field audit). Same idempotent-CREATE
//        discipline as v9 (#4796); building them once costs about what
//        open-time quick_check pays on EVERY open (#4175). Additive-only: an
//        older build opening a v11 file ignores the extra indexes.
//      - v12: snapshot foundation v2 (#5874 P0, pure-incremental redesign
//        after the owner ruling) — ONE additive table (l1_world, the
//        stage-0 identity ledger; the original four-table plane was retired
//        before merge — superseded by upstream docs/pr-6785-unified-storage-and-flows.md).
//        No backfill. Additive-only: an older build opening a v12 file
//        ignores the extra tables. (The fold-journal / egress-snapshot /
//        scope-rev tables that once lived here were retired before merge —
//        discussions/7439; the egress op-log below is self-contained.)
//        Applied PROBE-FIRST (table-existence check), NOT version-gated:
//        the unmerged fastpath re-land (#5855) numbers its two table groups
//        v12/v13 and landed them into a SHARED database first (field,
//        2026-11-08: user_version 13 + pf_* present, l1_world absent →
//        stage-0 died with "no such table: l1_world"). The probe makes
//        both merge orderings coexist; whichever branch lands second in
//        master still renumbers its constant mechanically (hygiene only —
//        the DDL shapes are independent).
export const STORAGE_SCHEMA_VERSION = 12;

/** #3250 → #7674: default for `journal_size_limit` is now UNLIMITED (0).
 *  The old 8 MiB default made the engine truncate the WAL file internally
 *  after every completed checkpoint — a reclaim that bypasses every
 *  JS-side guard and comes back to fetch frames out from under live peer
 *  connections sharing the directory (#2671 topology: five daemons, kill-9
 *  handovers). That floor-reclaim is the #7156 damage shape (pages
 *  double-allocated in the tail, "2nd reference to page", index pages
 *  corrupting before table pages): three field events on this host
 *  (2026-11-19, 2026-11-21, 2026-11-23) plus the #7156 incident itself,
 *  all on a growing multi-GB index with peers. The engine never shrinks a
 *  WAL it did not truncate, so without the limit the file sits at its
 *  historical high-water mark (field: 55 MiB flat — bounded, harmless,
 *  what opencode runs: 13 concurrent writers, 9.55 GB db, 4.7 MB WAL,
 *  zero corruption). Explicit reclamation stays available: operators set
 *  a positive cap via storage.walJournalSizeLimitBytes /
 *  BILI_STORAGE_WAL_JOURNAL_SIZE_LIMIT_BYTES (resolved by src/knobs.ts) or
 *  shrink on demand with ?vacuum=full. */
export const WAL_JOURNAL_SIZE_LIMIT = 0;

/** Connection pragmas for every index.db opener. The journal cap is
 *  per-opener and only issued when positive (0 = unlimited, the SQLite
 *  default); the default list below is what short-lived openers (export
 *  fast path) and tests apply. */
export function storagePragmas(walJournalSizeLimitBytes: number): string[] {
    const pragmas = [
        // #8215 (owner decision 2026-12-04): index.db files are created with
        // auto_vacuum=0 — the opencode-aligned layout (same field record the
        // WAL_JOURNAL_SIZE_LIMIT note above cites: 13 concurrent writers,
        // 9.55 GB db, zero corruption). The INCREMENTAL layout (#3901/#3463,
        // bought for online `incremental_vacuum` reclamation) makes SQLite
        // move pages and rewrite the page map on every reclaim; #8210's
        // corruption signature (bad page-map entries under hours of
        // dual-writer load) is the field evidence for retiring it. Trade-off
        // (accepted): on a 0-layout file `incremental_vacuum` reclaims
        // nothing — freed pages are reused in place and the file only shrinks
        // with the offline full VACUUM (#4612 discipline unchanged).
        // The pragma is issued EXPLICITLY rather than dropped even though 0
        // is the fresh-file default: on an EXISTING INCREMENTAL-layout file
        // the pragma only arms the mode for THIS connection — arming does not
        // cross connections. The conversion works because every current-build
        // open re-arms 0 and the full VACUUM (gc --vacuum full / ?vacuum=full /
        // `bili sessions rm`) runs on that same connection; that rewrite
        // converts the header to 0 in one atomic pass — the one-time migration
        // for existing databases. A full VACUUM run by a PRE-#8215 build
        // (arms INCREMENTAL) converts a 0-layout file back to 2, so upgrade
        // first before migrating.
        // Kept FIRST per #6323 (SQLite only honours auto_vacuum while the file
        // is empty; WAL switch writes page 1) — harmless at 0, and it keeps
        // the migration arming in one place.
        "PRAGMA auto_vacuum = 0",
        "PRAGMA journal_mode = WAL",
        "PRAGMA synchronous = NORMAL",
        "PRAGMA busy_timeout = 5000",
        "PRAGMA foreign_keys = ON",
        "PRAGMA temp_store = MEMORY",
        "PRAGMA cache_size = -65536",
    ];
    // Deliberately omit PRAGMA mmap_size on Windows: mmap on WAL databases
    // complicates file-handle release during backup/repair/unlink and risks
    // EBUSY/access-violation edge cases on truncated files.
    if (walJournalSizeLimitBytes > 0) {
        pragmas.push(`PRAGMA journal_size_limit = ${walJournalSizeLimitBytes}`);
    } else {
        // Only raise wal_autocheckpoint when no explicit journal_size_limit cap
        // is configured; positive journal_size_limit retains SQLite's 1000-page
        // default so WAL autocheckpoint truncation remains responsive (#3250).
        pragmas.push("PRAGMA wal_autocheckpoint = 4000");
    }
    return pragmas;
}

export const STORAGE_PRAGMAS = storagePragmas(WAL_JOURNAL_SIZE_LIMIT);

/** egress-mode table creation gate (KDD #25, discussions/7735). The CORE
 *  group — sessions (identity rows + R3 latch + point-fork children),
 *  session_ext (pf:state), kv_store (small config rows) — is created on
 *  EVERY instance; the LEGACY group (the 9 unified-projection tables) is
 *  created unless the store opens in egress mode (featureEnabled(
 *  "egressPlane")). Both groups are pure CREATE ... IF NOT EXISTS with the
 *  v12 (#5874) probe-first convergence: nothing is ever dropped, and a
 *  later open with the gate flipped recreates whatever is missing. */
export const STORAGE_DDL_V1_CORE = `CREATE TABLE IF NOT EXISTS sessions (
    session_id          TEXT PRIMARY KEY,
    parent_session_id   TEXT,
    fork_point_seq      INTEGER,
    fork_egress_watermark INTEGER,
    protocol            TEXT,
    label               TEXT,
    title               TEXT,
    host_title          TEXT,
    namespace           TEXT NOT NULL DEFAULT 'proxy',
    origin              TEXT,
    status              TEXT NOT NULL DEFAULT 'active',
    created_at          INTEGER NOT NULL,
    updated_at          INTEGER NOT NULL,
    next_block_id       INTEGER NOT NULL DEFAULT 1,
    next_run_id         INTEGER NOT NULL DEFAULT 1,
    meta_json           TEXT NOT NULL DEFAULT '{}',
    stats_json          TEXT NOT NULL DEFAULT '{}',
    metadata_json       TEXT NOT NULL DEFAULT '{}',
    kstate_json         TEXT NOT NULL DEFAULT '{}',
    tail_json           TEXT NOT NULL DEFAULT '{}',
    ccr_json            TEXT,
    last_ingested_seq   INTEGER,
    orphans_json        TEXT,
    r3_latched_at       INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sessions_status_updated ON sessions(status, updated_at);

-- Per-session arbitrary state (#3069 v4): the escape hatch for host /
-- plugin / UI state that must survive restarts but is NOT kernel session
-- state. Keys are namespaced by convention ("r3:...", "web:...",
-- "plugin:<name>:..."); values are inline JSON (small, frequently
-- rewritten — the content CAS is wrong for this shape). Rows are swept
-- with the session (no pin semantics; checkpoint the session instead).
CREATE TABLE IF NOT EXISTS session_ext (
    session_id      TEXT NOT NULL,
    key             TEXT NOT NULL,
    value_json      TEXT NOT NULL,
    updated_at      INTEGER NOT NULL,
    PRIMARY KEY (session_id, key)
) WITHOUT ROWID;

-- Namespaced key/value store (#3069 v4): cross-session state (lane-level,
-- per-agent, global). Lifecycle is caller-managed — deleting a session
-- never touches kv_store rows; namespace owners clean up after themselves
-- (e.g. "lane:<id>:*" when a lane retires).
CREATE TABLE IF NOT EXISTS kv_store (
    namespace       TEXT NOT NULL,
    key             TEXT NOT NULL,
    value_json      TEXT NOT NULL,
    updated_at      INTEGER NOT NULL,
    PRIMARY KEY (namespace, key)
) WITHOUT ROWID;
`;

export const STORAGE_DDL_V1_LEGACY = `CREATE TABLE IF NOT EXISTS content (
    hash        TEXT PRIMARY KEY,
    byte_len    INTEGER NOT NULL,
    refcount    INTEGER NOT NULL DEFAULT 0,
    algo        TEXT NOT NULL DEFAULT 'sha256',
    bytes       BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
    session_id      TEXT NOT NULL,
    seq             INTEGER NOT NULL,
    msg_id          TEXT NOT NULL,
    ref             TEXT,
    ref_num         INTEGER,
    role            TEXT NOT NULL,
    kind            TEXT NOT NULL DEFAULT 'message',
    content_hash    TEXT NOT NULL REFERENCES content(hash),
    identity        TEXT NOT NULL DEFAULT '',
    retired_at      INTEGER,
    ts              INTEGER,
    PRIMARY KEY (session_id, seq),
    UNIQUE (session_id, msg_id, content_hash)
);

CREATE TABLE IF NOT EXISTS blocks (
    block_id            TEXT NOT NULL,
    session_id          TEXT NOT NULL,
    ord                 INTEGER NOT NULL,
    start_seq           INTEGER NOT NULL,
    end_seq             INTEGER NOT NULL,
    start_ref           INTEGER,
    end_ref             INTEGER,
    tier                INTEGER NOT NULL,
    summary_hash        TEXT NOT NULL REFERENCES content(hash),
    one_hash            TEXT REFERENCES content(hash),
    supersedes_block_id TEXT,
    active              INTEGER NOT NULL DEFAULT 1,
    created_at          INTEGER NOT NULL,
    covered_hash        TEXT NOT NULL,
    payload_json        TEXT NOT NULL,
    summary_bytes       BLOB,
    start_msgid         TEXT,
    end_msgid           TEXT,
    PRIMARY KEY (session_id, block_id)
);

CREATE TABLE IF NOT EXISTS dead_refs (
    session_id      TEXT NOT NULL,
    ord             INTEGER NOT NULL,
    ref             TEXT NOT NULL,
    ref_num         INTEGER NOT NULL,
    recorded_at     INTEGER NOT NULL,
    PRIMARY KEY (session_id, ord)
);

-- Kernel ref ledger, verbatim: one row per messageRefs.byRaw entry, ord =
-- JSON key order of the persisted map. Dead refs (ghost ids with no message
-- row anywhere) live here forever — Kernel Contract: numbers are never
-- reused and death never removes the mapping (#2362/#2370).
CREATE TABLE IF NOT EXISTS refs (
    session_id      TEXT NOT NULL,
    ord             INTEGER NOT NULL,
    raw_id          TEXT NOT NULL,
    ref             TEXT NOT NULL,
    ref_num         INTEGER,
    PRIMARY KEY (session_id, ord),
    UNIQUE (session_id, raw_id)
);

CREATE TABLE IF NOT EXISTS checkpoints (
    cp_id           TEXT PRIMARY KEY,
    session_id      TEXT NOT NULL,
    seq_at          INTEGER NOT NULL,
    block_set_hash  TEXT NOT NULL,
    kind            TEXT NOT NULL,
    created_at      INTEGER NOT NULL,
    pinned          INTEGER NOT NULL DEFAULT 0,
    label           TEXT,
    -- Phase 2 (#2671): the full serialized session record this checkpoint
    -- freezes, in the content CAS. The row owns one refcount on the blob;
    -- pinned checkpoints therefore outlive deleteSession (GC protection).
    state_hash      TEXT NOT NULL REFERENCES content(hash)
);

CREATE TABLE IF NOT EXISTS ccr_entries (
    session_id      TEXT NOT NULL,
    ord             INTEGER NOT NULL,
    ccr_key         TEXT NOT NULL,
    content_hash    TEXT NOT NULL REFERENCES content(hash),
    -- #6785 step 6: the ORIGINAL text behind entry.hash (byHash half of the
    -- content store). NULL only on pre-step-6 rows — their full ccr_json
    -- envelope still carries the text. See src/storage/slim.ts.
    orig_hash       TEXT REFERENCES content(hash),
    PRIMARY KEY (session_id, ord)
);

-- Identity index (#2960 R2.1): the (namespace, conversation_id) pair is the
-- durable identity of a conversation; sessions.session_id is the row key it
-- currently resolves to. While the v1 mapping is the identity (row key ==
-- conversation id), the table exists to make the uniqueness contract
-- load-bearing and to give row-key decoupling (R1/Phase 3) a migration-free
-- landing zone. ON CONFLICT DO NOTHING on ingest: first claimant wins and a
-- same-id re-ingest is a no-op.
CREATE TABLE IF NOT EXISTS conversations (
    namespace        TEXT NOT NULL,
    conversation_id  TEXT NOT NULL,
    session_id       TEXT NOT NULL,
    claimed_at       INTEGER NOT NULL,
    PRIMARY KEY (namespace, conversation_id)
) WITHOUT ROWID;

-- #6785 review: the stage-0 plane resolves the conversation binding per turn
-- (store.ts snapSessRawOf: WHERE session_id = ?) — the PK cannot serve it.
CREATE INDEX IF NOT EXISTS idx_conversations_session ON conversations(session_id);

-- #3762 media CAS: one row per (message, media blob) reference. The message
-- content stores {"$media": hash} in the imageBase64 slot; the bytes live in
-- the content CAS, refcounted by these mapping rows. Swept with the session
-- (and on idempotent re-receipt undo, same discipline as messages.content).
CREATE TABLE IF NOT EXISTS message_media (
    session_id      TEXT NOT NULL,
    seq             INTEGER NOT NULL,
    media_hash      TEXT NOT NULL REFERENCES content(hash),
    PRIMARY KEY (session_id, seq, media_hash)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, seq);
CREATE INDEX IF NOT EXISTS idx_messages_msg_id ON messages(session_id, msg_id);
CREATE INDEX IF NOT EXISTS idx_blocks_session ON blocks(session_id, ord);
CREATE INDEX IF NOT EXISTS idx_dead_refs_session ON dead_refs(session_id, ord);
CREATE INDEX IF NOT EXISTS idx_refs_session ON refs(session_id, ord);
CREATE INDEX IF NOT EXISTS idx_checkpoints_session ON checkpoints(session_id, created_at);
-- FK child indexes (#5539): with foreign_keys=ON, every DELETE from the
-- content parent proves no child row still references it by scanning each
-- child table UNLESS the child's ref column is indexed. releaseContent()
-- removes one parent per released hash (~3K/turn), so unindexed = ~3K × 6
-- full scans per turn (field: 20–35 s/turn at ~18K messages).
CREATE INDEX IF NOT EXISTS idx_messages_content_hash ON messages(content_hash);
CREATE INDEX IF NOT EXISTS idx_blocks_one_hash ON blocks(one_hash);
CREATE INDEX IF NOT EXISTS idx_blocks_summary_hash ON blocks(summary_hash);
CREATE INDEX IF NOT EXISTS idx_ccr_entries_content_hash ON ccr_entries(content_hash);
-- #6785 step 6: orig_hash is the SECOND FK child column of content(hash) —
-- #5539's discipline applies to it too, or every parent delete full-scans
-- ccr_entries.
CREATE INDEX IF NOT EXISTS idx_ccr_entries_orig_hash ON ccr_entries(orig_hash);
CREATE INDEX IF NOT EXISTS idx_message_media_media_hash ON message_media(media_hash);
CREATE INDEX IF NOT EXISTS idx_checkpoints_state_hash ON checkpoints(state_hash);
-- v9's refcount sweep index (#4796) rides the legacy group too, so an
-- egress-mode fresh DB that later converges back to legacy (flag off)
-- gets it in the same probe pass instead of full-scanning on first gc().
CREATE INDEX IF NOT EXISTS idx_content_refcount ON content(refcount);
`;

/** The full v1 shape (core + legacy). INTERNAL_ONLY — migrateSchema uses
 *  _CORE/_LEGACY directly and the only consumer is the test alias below
 *  (STORAGE_DDL_V1_FOR_TESTS); the egress-mode open path splits it (see
 *  migrateSchema's opts). */
const STORAGE_DDL_V1 = STORAGE_DDL_V1_CORE + "\n" + STORAGE_DDL_V1_LEGACY;

/** #5874 snapshot foundation v2 (pure-incremental, 2026-11-15 owner ruling) —
 *  one additive table for the stage-0 identity ledger. The original four-table
 *  plane (snap_rows/snap_log/snap_ckpt, #5874 v1) was RETIRED before merge in
 *  favor of the pure-incremental skeleton: the per-position materialized state
 *  is re-derived from the append-only substrate (messages × blocks × refs ×
 *  fold journal) instead of being stored as its own updatable table. This DDL
 *  stays ADDITIVE + probe-first exactly as the plane's did (T1): fresh
 *  installs and in-place upgrades converge on the same shape, rollback is
 *  DROP + user_version rewind, and a sibling branch that consumed a version
 *  number after v11 (real-world 2026-11-08: #5855 landed the pf_* planes)
 *  coexists without renumbering.
 *
 *  l1_world: stage-0 identity ledger — the raw host session id (sess_raw)
 *  maps to the proxy's ledger identity (ledger_id = sessions.session_id).
 *  witness_probe is the sampled id fingerprint the arm decision was based on
 *  (composite-probe evidence). issued_at precedes armed_at until one full
 *  echo round validates the mapping (the "one round of arming" the proposal
 *  charges for a fresh identity). envelope_json/envelope_checksum carry the
 *  per-element msgid ENVELOPE ({id, pos} canon, #6181 §4.0) — originally
 *  consumed by upstream src/snapshot/identity.ts matchWorld (retired here);
 *  the R3 breaker latch (r3_latched_at, #6181 M3) persists so a
 *  proxy restart does not re-arm a misbehaving host's envelope.
 *
 *  #7064 msgid-storage slimming (owner ruling 2026-11-17): the per-element
 *  world is a BOOKKEEPING CURSOR, not a full canon — tail_json/head_json
 *  hold the last/first id windows of the previous turn's host array
 *  (WORLD_TAIL_K/WORLD_HEAD_K in upstream src/snapshot/identity.ts), count its length,
 *  max_pos the append-only pos frontier. The full {id,pos} envelope
 *  (envelope_json/envelope_checksum) is GONE: D1 (an id verdict never
 *  diverges) and D2 (conversation-bound sessions skip the verdict) made the
 *  full canon unnecessary. Pre-slimming rows migrate on first open
 *  (probe below). */
/** #6785 step 7: the ORPHAN BLOCKS table. The orphan journal (#4216/#4242:
 *  blockContents entries whose block was reaped out of state.blocks) used to
 *  accumulate in sessions.orphans_json — an ever-growing JSON blob re-merged
 *  and re-written on every save of the session. It is now ONE ROW PER BLOCK
 *  (immutable content; a refreshed view for the same id is an UPDATE), the
 *  same table-ization as #6325's kstate/ccr columns. The column becomes a
 *  one-time migration source (legacy rows move onto the table on first
 *  ingest, then the column is cleared). Probed separately (probe-first,
 *  no version bump). */
export const ORPHAN_BLOCKS_DDL = `-- #6785 step 7: one row per reaped block's retained contents.
CREATE TABLE IF NOT EXISTS orphan_blocks (
    session_id TEXT NOT NULL,
    block_id TEXT NOT NULL,
    one_json TEXT,
    full_json TEXT NOT NULL,
    PRIMARY KEY (session_id, block_id)
);
`;

/** #6785 step 8: one row per UNBOUNDED CompressionState field (the kstate
 *  slim split). The sessions.kstate_json column keeps only the bounded
 *  fields; these rows carry the rest (tokenSnapshot, tsStamps, viewLatches,
 *  absorbed, rules, …). The field set is FROZEN in src/storage/slim.ts
 *  (ROW_BACKED_KSTATE_FIELDS) and pinned by tests/issue5874-state-fields.
 *  Probe-first, no version bump. */
export const STATE_FIELDS_DDL = `-- #6785 step 8: unbounded CompressionState fields off the sessions row.
CREATE TABLE IF NOT EXISTS state_fields (
    session_id TEXT NOT NULL,
    field TEXT NOT NULL,
    value_json TEXT NOT NULL,
    PRIMARY KEY (session_id, field)
);
`;

/** Wave 4.3: bulky cold metadata blobs split out of sessions.metadata_json
 *  (cacheLedger.lines, foldAnchors, foldAnchorOrder, foldPositions,
 *  ingestClean, handoffReply, handoffResponse, latchedTails, latchedNudges)
 *  so the hot sessions row stays compact (< 4 KB single SQLite page).
 *  Probe-first, idempotent, no version bump; ON DELETE CASCADE guarantees
 *  cleanup when sessions are deleted. */
export const SESSION_COLD_BLOBS_DDL = `-- Wave 4.3: cold metadata blobs off the hot sessions row.
CREATE TABLE IF NOT EXISTS session_cold_blobs (
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    blob_key   TEXT NOT NULL,
    value_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, blob_key)
);
`;

/** Test-only alias of the fresh-install DDL (unused-export gate: INTERNAL_ONLY
 *  symbols fail CI; this one is consumed by tests/storage-unified.test.ts to
 *  synthesize faithful pre-#2963 v1 databases for the schema-v2 migration
 *  proof — the column set must track the real DDL, not a hand-copied stub). */
export const STORAGE_DDL_V1_FOR_TESTS = STORAGE_DDL_V1;
