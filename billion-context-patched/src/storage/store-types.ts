import { createHash } from "node:crypto";
import type { GeminiLongContextAggregate } from "../billing.js";
import type { SqliteDatabase, SqliteEngineName, SqliteEngineSource } from "./driver.js";

/** #3901/#3463: single append-only archive log — one JSON line per
 *  archived session, not one tiny file per session. */
export const ARCHIVE_LOG_NAME = "archive.jsonl";

/** #5312: block-granularity archive log — one JSON line per archived fold
 *  block. Separate from the session log so a block archive never rewrites
 *  (or is rewritten by) whole-session exports. */
export const BLOCK_ARCHIVE_LOG_NAME = "block-archive.jsonl";

/** #4739 test instrumentation: message rows materialized by getMessages
 *  (including content decoding + media hydration). Production code never
 *  reads this; tests assert ordinary loads stop decoding the whole
 *  historical log. */
export const messageRowReads = { count: 0 };

export function sha256Hex(bytes: string | Buffer): string {
    return createHash("sha256").update(bytes).digest("hex");
}

/**
 * #4175: raised when PRAGMA quick_check fails at open. Migrations must never
 * run against a corrupt file, so this fires BEFORE migrateSchema (and from the
 * migration catch for large stores, where the scan was size-skipped); the
 * shadow layer catches it and STARTS WITHOUT THE INDEX — loud alarm, files
 * left EXACTLY in place (no automatic rename/repair/copy/rebuild; auto-
 * recovery from JSON withdrawn because full data recovery cannot be
 * guaranteed without operator involvement). A FAIL verdict is never cached —
 * every boot re-scans fresh; the operator's manual fix (back up, then move
 * index.db{-wal,-shm} aside by hand, start again) is named in the alarm.
 */
export class StorageIntegrityError extends Error {
    readonly dbPath: string;
    readonly detail: string;
    constructor(dbPath: string, detail: string) {
        super(`[storage] integrity quick_check failed for ${dbPath}: ${detail}`);
        this.dbPath = dbPath;
        this.detail = detail;
        this.name = "StorageIntegrityError";
    }
}

/** @deprecated Public export surface only — no code path inside this repo
 *  throws it anymore (owner decision 2026-10-31: whatever lanes are involved,
 *  a second-writer condition NEVER blocks startup, it reports and coexists).
 *  Under the withdrawn #5046/B policy (2026-10-29→10-30) callers could opt
 *  into secondWriterPolicy:"degrade" and this error made the open REFUSE when
 *  a live foreign bili process held <db>.lock outside a proven cross-lane
 *  share (#3923/#3959). Owner decision 2026-10-31: multiple processes writing
 *  one index.db IS the supported topology (#5082/#5091) — SQLite WAL is
 *  multi-process safe on a local filesystem — so the condition went back to
 *  informational reporting plus the web/status surface; the genuine hazard,
 *  two instances writing the SAME session, alarms via the split-brain contest.
 *  Kept exported for external code that still imports/catches it. */
export class StorageSecondWriterError extends Error {
    readonly pid: number;
    readonly dbPath: string;
    constructor(pid: number, dbPath: string) {
        super(`another bili process (pid ${pid}) is already writing ${dbPath}`);
        this.name = "StorageSecondWriterError";
        this.pid = pid;
        this.dbPath = dbPath;
    }
}

export interface SessionRow {
    sessionId: string;
    parentSessionId?: string | null;
    forkPointSeq?: number | null;
    /** #7658: the FLOW-clock watermark (MAX op_seq of the parent's
     *  egress_flow at fork time) the four egress tables were copied at.
     *  fork_point_seq carries the unified-message through-seq — NULL for
     *  egress-on parents whose unified leg is frozen, so the egress fork
     *  point needs its own carrier. NULL = no egress copy (egress-off or
     *  the MySQL lane, which has no egress tables). */
    forkEgressWatermark?: number | null;
    protocol?: string | null;
    label?: string | null;
    title?: string | null;
    hostTitle?: string | null;
    /** #2960: owning agent namespace (metadata.pluginAgent, "proxy" for
     *  bare proxy lanes) and the persistence-time upstream origin. Identity
     *  metadata — R2.1 will make them part of the row key. */
    namespace?: string;
    origin?: string | null;
    status?: string;
    createdAt: number;
    updatedAt: number;
    nextBlockId: number;
    nextRunId: number;
    metaJson: string;
    statsJson: string;
    metadataJson: string;
    /** Kernel-state fields with no dedicated tables yet, EXCLUDING
     *  blocks/messageRefs/deadRefs/nextBlockId/nextRunId (those come from
     *  tables). Key order inside is irrelevant — loadLegacyView rebuilds the
     *  state object in mergeState field order. */
    kstateJson: string;
    /** View pointers: {tailSeqs: number[]|null, tailFolded: boolean,
     *  pluginSnapshotSeqs?: number[]|null} (loadLegacyView's contract).
     *  Content itself lives in messages. */
    tailJson: string;
    /** Verbatim CCR store JSON (dying subsystem, Phase 3 removes it). */
    ccrJson: string | null;
    /** #3133 ingest watermark: highest absolute message seq whose bytes this
     *  index has verified (NULL = no trusted prefix → next save ingests
     *  fully). Computed by ingestSession only (delta provenance or full-path
     * alignment) — never by planners or callers; read via ingestWatermark(). */
    lastIngestedSeq?: number | null;
    /** #3841 reap journal: contents of reaped blocks (state.blocks lost
     *  the entry, blockContents keeps the text). Served via loadLegacyView
     *  merge into blockContents; never resurrects state.blocks. */
    orphansJson?: string | null;
}

export interface MessageRow {
    seq: number;
    msgId: string;
    /** Verbatim ref token from state.messageRefs.byRaw (may be "BLOCKED"). */
    ref: string | null;
    /** Numeric projection of ref (null when ref is null or non-numeric). */
    refNum: number | null;
    role: string;
    kind: string;
    /** Verbatim serialized message (includes id; exact parsed-file bytes). */
    content: string;
    /** #3133: sha256(content) as computed by the planner's intern pass —
     *  lets ingestSession skip re-hashing every message on every save.
     *  Identical value to sha256Hex(content); optional for direct callers. */
    contentHash?: string;
    /** #3762: media payloads split out of `content` (bytes live in the
     *  content CAS, refcounted via message_media rows). Ingest-only —
     *  readers always receive hydrated content. */
    media?: { hash: string; bytes: string }[];
    /** #4313: immutable local time-of-occurrence (epoch ms). Ingest input:
     *  taken from the message's first-sight stamp when present, else the
     *  per-batch sampled now. Readers: NULL for pre-v10 rows (no backfill).
     *  Never UPDATEd once written — INSERT OR IGNORE keeps the first value. */
    ts?: number | null;
    /** #4390: position-independent identity (stored-bytes serialization
     *  minus id/wireIndex) — the cross-save JOIN key. content_hash stays
     *  the byte-faithful CAS key; identity is what remap/sweep/guard join
     *  on, so a client head-truncation (wireIndex shift) no longer re-mints
     *  the surviving generation. Optional for direct callers. */
    identity?: string;
}

/** #4738: one stored message addressed by its mNNNNN ref number — the web
 *  hydration row, served when the resident window no longer carries the bytes. */
export type MessageRefContentRow = { refNum: number; role: string; kind: string; content: string };

/** #6029: one stored message addressed by its STABLE msg_id (the content-derived
 *  identity). Unlike ref_num — frozen at index time — msg_id never moves under a
 *  restampRefsToLedger renumbering, so it is the correct join key for the web
 *  hydration lane once the live ref space has diverged from the stored numbers. */
export type MessageIdContentRow = { msgId: string; role: string; kind: string; content: string };

export interface BlockRow {
    blockId: string;
    ord: number;
    startSeq: number;
    endSeq: number;
    startRef: number | null;
    endRef: number | null;
    tier: number;
    /** JSON of the full BlockView {text, count}. */
    summary: string;
    /** #5744: sha256(summary) computed by the planner — lets ingest
     *  compare against the stored row BEFORE any CAS op, so an
     *  unchanged block costs neither a re-hash nor a refcount dance. */
    summaryHash: string;
    /** JSON of the one-line BlockView, or null (legacy #401 collapse). */
    one: string | null;
    /** #5744: sha256(one), or null with `one`. */
    oneHash: string | null;
    supersedesBlockId: string | null;
    active: boolean;
    createdAt: number;
    coveredHash: string;
    /** Verbatim serialized CompressionBlock (includes summary). */
    payloadJson: string;
    /** #7439 ruling 2: self-contained summary bytes (inline, no content JOIN). */
    summaryBytes?: string | null;
    /** #7439 ruling 2: msgid of the first message in the block. */
    startMsgid?: string | null;
    /** #7439 ruling 2: msgid of the last message in the block. */
    endMsgid?: string | null;
    /** #7439 follow-up (C6): kernel-attested coverage bounds in the 1-based
     *  flow display space (CoreMessage.ledgerSeq / refs #4316 L3). Bound when
     *  the kernel could prove the fold covered a single contiguous span of
     *  stamped messages; absent otherwise. Egress-on sessions bind block seq
     *  coordinates from these (ingestSession); eg-off never reads them. */
    provenStartSeq?: number;
    provenEndSeq?: number;
}

export interface RefRow {
    ord: number;
    rawId: string;
    /** Verbatim ref token ("m00123" or "BLOCKED"). */
    ref: string;
    refNum: number | null;
}

export interface CcrEntryRow {
    ord: number;
    key: string;
    content: string;
    /** #5744: sha256(content) from the planner — unchanged entries skip the
     *  CAS bump/release round-trips entirely on steady-state ingests. */
    contentHash: string;
    /** #6785 step 6: the original text behind entry.hash (the byHash half
     *  of the content store) — the slim ccr_json envelope has no bytes of
     *  its own, the CAS behind these rows is the content home. */
    origContent: string | null;
    /** null with origContent null — the entry HAS a hash but its byHash
     *  bytes are missing (the file lane stays authority); "" = hashless
     *  entry (no original exists) or a legitimate empty original. */
    origHash: string | null;
}

/** One checkpoint/replica row (Phase 2, #2671). `state_hash` never leaves
 *  the store — list/get return this projection only; the blob itself is
 *  read via checkpointState() when restoring. */
export interface CheckpointRow {
    cp_id: string;
    session_id: string;
    seq_at: number;
    block_set_hash: string;
    kind: "auto" | "manual" | "replica" | "fork_base";
    created_at: number;
    pinned: number;
    label: string | null;
}

/** Summary row for the export/web list fast path (#2960 R2.1). Parity
 *  contract with the legacy walk in export.ts listSessions. updatedAt (#3199)
 *  = sessions.updated_at (ms epoch, last ingest time) — boot uses it as the
 *  alias savedAt when seeding label aliases from rows without decoding files. */
export interface SessionSummaryRow {
    sessionId: string;
    title: string | undefined;
    label: string | undefined;
    protocol: string | undefined;
    origin: string | undefined;
    namespace: string;
    blocks: number;
    latestBlockAt: number | undefined;
    contextTokens: number | undefined;
    updatedAt: number;
    /** #3928: 'active' or 'archived' — archived rows are tombstones kept for
     *  restore (see archiveSession); the CLI surfaces both. */
    status: string;
    /** #7595: raw stored fields for the display-title fallback (the export
     *  list + handoff need hostTitle separately from the merged `title`, and
     *  the first block's topic/summary to fall back to when `title` is the
     *  subagent dispatch boilerplate). `title` stays the merged
     *  `hostTitle ?? title` for existing consumers. */
    hostTitle?: string | null;
    firstTopic?: string | null;
    firstSummary?: string | null;
}

/** #2960 R2.2: row backing the WEB session list in full mode. Carries the
 *  JSON columns the web summaryOf needs (stats/metadata) plus block
 *  aggregates extracted from payloads (topic/summary lead of the first
 *  block, gross compressed tokens over ACTIVE blocks) — everything the
 *  bounded disk index used to decode whole envelope files for. */
export interface WebSummaryRow {
    sessionId: string;
    title: string | undefined;
    hostTitle: string | undefined;
    label: string | undefined;
    protocol: string | undefined;
    origin: string | undefined;
    /** #3928: 'active' or 'archived' (see SessionSummaryRow.status). */
    status: string;
    updatedAt: number;
    statsJson: string;
    metadataJson: string;
    blocks: number;
    firstTopic: string | null;
    firstSummary: string | null;
    activeCompressedTokens: number;
    /** #B4 (KDD#25): non-system egress_state rows — set on a 7-table (egress)
     *  instance (where the legacy `blocks` table is absent and the blocks
     *  fields are zero); a >0 count marks a session that has egress records,
     *  so isEmptyStub doesn't mistake a single-turn egress session for an
     *  empty stub. Always 0 on legacy instances (their block/ledger signals
     *  already cover it). */
    egressRecords: number;
    /** Compact Gemini >200K tier aggregate backfilled once for legacy cold rows
     *  whose `cacheLedger.lines` live in `session_cold_blobs` and predate
     *  `cacheLedger.agg.geminiLongContext`. */
    geminiLongContext?: GeminiLongContextAggregate;
}

/** #3928: per-session footprint inside index.db, backing `bili sessions ls`.
 *  CAS ownership follows the references deleteSession releases: several
 *  references within one session can own one blob, while a pinned checkpoint
 *  retains its reference even after that session is removed. */
export interface SessionStorageStats {
    rows: {
        sessions: number;
        conversations: number;
        messages: number;
        media: number;
        blocks: number;
        deadRefs: number;
        refs: number;
        ccrEntries: number;
        /** #6785 step 7: the reaped-block journal rows (orphan_blocks). */
        orphanBlocks: number;
        sessionExt: number;
        checkpoints: number;
        pinnedCheckpoints: number;
        /** #5874: the L1 identity entry this session owns (l1_world, keyed
         *  by the raw host session id). Zero for a never-observed session. */
        l1Entries: number;
        /** #6785 step 8: the row-backed CompressionState fields (state_fields). */
        stateFields: number;
    };
    /** Bytes held in inline JSON columns of this session's rows (sessions
     *  record + blocks payload_json + session_ext value_json) — everything
     *  except the content-addressed blobs. */
    inlineBytes: number;
    /** CAS payload bytes whose last references are released by deletion. */
    casExclusiveBytes: number;
    /** Number of the distinct CAS rows represented by casExclusiveBytes. */
    casExclusiveBlobs: number;
    /** Referenced CAS blobs retained by other sessions or pinned checkpoints. */
    casSharedBlobs: number;
}

/** #3928: one age-sweep candidate in a gc plan. */
export interface GcPlanCandidate {
    sessionId: string;
    label?: string;
    updatedAt: number;
}

/** #3928: read-only gc prediction (see UnifiedStore.gcPlan). */
export interface GcPlan {
    /** Age cutoff in ms; null when days <= 0 (no age-sweep planned). */
    cutoff: number | null;
    candidates: GcPlanCandidate[];
    zeroRefRows: number;
    zeroRefBytes: number;
    pageSize: number;
}

/** Candidate row evaluated by pure-SQLite safe uncompressed-session GC. */
export interface UnifiedGcCandidate {
    sessionId: string;
    updatedAt: number;
    statsJson: string;
    metadataJson: string;
    blockCount: number;
    orphanCount: number;
    ccrBytes: number;
}

export interface GcCandidateRow {
    session_id: string;
    updated_at: number;
    stats_json: string;
    metadata_json: string;
    block_count: number;
    orphan_count: number;
    ccr_bytes: number;
}

/** Fast O(1) disk footprint + SQLite header/freelist + indexed session counts. */
export interface StorageFastDiskSummary {
    dbPath: string;
    dbBytes: number;
    walBytes: number;
    totalBytes: number;
    autoVacuum: number;
    pageSize: number;
    pageCount: number;
    freelistPages: number;
    freelistBytes: number;
    activeSessions: number;
    archivedSessions: number;
}

/** CAS compression statistics scanned from the content table (expensive on large DBs). */
export interface StorageContentStats {
    contentRows: number;
    compressedRows: number;
    uncompressedBytes: number;
    storedBlobBytes: number;
}

/** Disk footprint and CAS compression summary for the dashboard health card. */
export interface StorageDiskSummary extends StorageFastDiskSummary, StorageContentStats {}

/** Summary returned by lossless in-place storage compaction. */
export interface StorageCompactResult {
    contentCompressed: number;
    contentSavedBytes: number;
    blocksCompressed: number;
    blocksSavedBytes: number;
    zeroRefDeleted: number;
    /** Rows reclaimed from legacy discontinued `eg_debug` diagnostic table (table schema retained). */
    egDebugDeleted?: number;
    /** Rows reclaimed from legacy discontinued `egress_usage` table (table schema retained). */
    egressUsageDeleted?: number;
    /** Wave 4.3: legacy sessions whose cold metadata blobs were migrated during compact. */
    coldBlobsMigrated?: number;
    /** Wave 4.3: orphan/archived `session_cold_blobs` rows reclaimed during compact. */
    coldBlobsOrphansDeleted?: number;
    vacuumed: "full" | "incremental" | "none";
    /** Active SQLite `PRAGMA auto_vacuum` mode (0=NONE, 1=FULL, 2=INCREMENTAL). */
    autoVacuumMode?: number;
    /** Whether the vacuum step actually reclaimed physical file pages. */
    vacuumEffective?: boolean;
    /** Explains why physical file shrinkage did not occur during compact. */
    vacuumSkippedReason?: "auto_vacuum_disabled" | "in_flight" | "no_reclaimable_pages";
    /** Remaining freelist bytes inside index.db after compact completes. */
    freelistBytesAfter?: number;
    aborted?: boolean;
    bytesBefore: number;
    bytesAfter: number;
    durationMs: number;
}

export interface IngestSessionInput {
    session: SessionRow;
    messages: MessageRow[];
    blocks: BlockRow[];
    deadRefs: { ord: number; ref: string; refNum: number; recordedAt: number }[];
    refs: RefRow[];
    ccrEntries: CcrEntryRow[];
    /** Plan-space pointer sequences (indices into `messages`), if the caller
     *  has them. ingestSession rewrites both the rows and these pointers to
     *  absolute seqs before insert — see remapPlanSeqs. */
    pluginSnapshotSeqs?: number[] | null;
    tailSeqs?: number[] | null;
    /** Serialized orphan map (Record<blockId, {one, full}>) — blockContents
     *  entries whose block is absent from state.blocks (#4216/#4242: the reap
     *  shape is REPRESENTABLE; rides the same transaction so the session row,
     *  blocks and tail keep advancing). MERGE semantics on write: existing
     *  journal entries survive, because LazyBlockContents means a live
     *  session's in-memory map may not carry entries trimmed earlier. */
    orphansJson?: string | null;
    /** #6785 step 8: the unbounded CompressionState fields as one row each
     *  (field → JSON value) — the kstate slim split. The kstateJson column
     *  keeps only the bounded fields; rows are upserted on change and a row
     *  for a field that becomes undefined is dropped (bounded ≤ 9). */
    stateFields?: Record<string, string>;
    /** Wave 4.3: bulky cold metadata blobs split off `sessions.metadata_json`
     *  (`cacheLedger.lines`, `foldAnchors`, `ingestClean`, …) stored one row
     *  per key in `session_cold_blobs`. Optional for direct callers — when
     *  absent, `ingestSession` splits `session.metadataJson` automatically. */
    coldBlobs?: Record<string, string>;
}

/** Mutable caches, timers, and open-time metadata owned by a UnifiedStore
 *  instance and shared with its domain modules via StoreHost. */
export interface StoreState {
    /** #3250: ingest counter driving the cadence-tick WAL checkpoint. */
    ingestCount: number;
    /** #5744: last periodic checkpoint result (plus its wall time) for the
     *  slow-ingest warn line. Null until the first tick. */
    lastWalTick: { busy: number; log: number; checkpointed: number; ms: number } | null;
    pendingWalCheckpointTimer: ReturnType<typeof setTimeout> | null;
    webSummaryCache: Map<string, { sig: string; row: WebSummaryRow }>;
    webSummaryDataVersion: number | null;
    ingestDataVersion: number | null;
    /** #4175: the live foreign pid found holding <db>.lock (or peer lock) at open, if any. */
    readonly foreignLockHolder: { pid: number } | null;
    readonly lockPath: string | null;
    readonly peerLockPath: string | null;
    readonly dbPath: string;
    lastIntegrityOk: boolean;
    sawForeignWriter: boolean;
    releaseDecrement: ReturnType<SqliteDatabase["prepare"]> | null;
    releaseDelete: ReturnType<SqliteDatabase["prepare"]> | null;
    /** Steady-state saves re-send the same ref array; memoized as (digest, count:max(ord)). */
    refsSyncMemo: Map<string, { digest: string; stamp: string }>;
    /** Last state_fields map this process wrote or observed for a session. */
    stateFieldCache: Map<string, Record<string, string>>;
    /** Wave 4.3: last `session_cold_blobs` map this process wrote or observed per session. */
    coldBlobCache: Map<string, Record<string, string>>;
    /** Wave 4.3: cached probe of whether `session_cold_blobs` exists (null = unprobed). */
    hasColdBlobsTable: boolean | null;
    /** Strictly read-only handle (RED LINE #4: zero migrations, locks, or WAL writes). */
    readonly readOnly: boolean;
    /** Retired-row signature (count:max(retired_at)) per session, recorded by the last ingest. */
    retiredCountMemo: Map<string, string>;
    readonly ingestTouchedThisProcess: Set<string>;
}

/** Internal host bridge constructed once by UnifiedStore and passed to
 *  `store-*.ts` domain modules. Dynamic `db` getter and method forwarders
 *  preserve test reflection / monkey-patching on UnifiedStore instances. */
export interface StoreHost {
    readonly db: SqliteDatabase;
    readonly engine: SqliteEngineName;
    readonly engineSource: SqliteEngineSource;
    readonly sharedTopology: boolean;
    readonly state: StoreState;
    activeForeignWriter(): number | null;
    vacuum(mode: "full" | "incremental"): void;
    ingestSession(
        input: IngestSessionInput,
        delta?: { trustedSeq: number; boundaryMsgId: string; boundaryHash: string; trustedTailSeqs: number[] },
        opts?: { completeLog?: boolean; envelopeImport?: boolean; deferWalCheckpoint?: boolean },
        reanchor?: { trustedTailSeqs: number[] },
    ): boolean;
    archiveSession(
        sessionId: string,
        opts: { archiveDir: string },
    ): { ok: boolean; exportPath?: string; reason?: string; contentRowsDeleted?: number };
    getCheckpoint(cpId: string): CheckpointRow | undefined;
    getOrphansJson(sessionId: string): string | null;
}

