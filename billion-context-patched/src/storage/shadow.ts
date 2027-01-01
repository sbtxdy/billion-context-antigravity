/**
 * Unified-storage sidecar (#2671).
 *
 * Selections via BILI_STORAGE_UNIFIED / storage.unified:
 *   - absent or `sqlite` (the DEFAULT since #6480, "pure-sqlite"): the
 *     drop-in replacement. Reads go unified-first with organic import (a
 *     session the index has not seen is imported from its legacy file on
 *     first load) and legacy fallback on any miss, and the JSON envelope
 *     WRITER defaults off — index.db is the only persistent copy (restore
 *     dual-write with storage.jsonWriter=on).
 *   - `full`: the historical #3818 posture — the same unified-first
 *     machinery, but the JSON envelope writer defaults ON (dual-write;
 *     rollback = unset the knob).
 *   - `1`/`true`/`shadow` (Phase 1): double-write dry-run. Every session
 *     record the legacy SessionStore commits is ALSO ingested into
 *     <sessionsDir>/index.db, and the reconstructed view is digest-checked
 *     against what the legacy loader (buildSession) would serve after a
 *     restart. Any drift is logged as an error — that is the entire point:
 *     the unified layer must replay legacy bytes exactly, and production
 *     traffic becomes the migration test corpus. The JSON envelope stays
 *     the sole source of truth at this level.
 *   - `legacy`: the one-line escape hatch — no sidecar at all.
 *
 * Failure policy: sidecar problems must NEVER break the legacy write path.
 * All work is try/catch'd. The sidecar NEVER gives up on index writes
 * (2026-10-30 owner policy): an ingest failure is recorded loudly — one warn
 * per DISTINCT error message, so a stuck failure mode does not spam every
 * turn's log line — and every subsequent save retries the index write as
 * usual. No self-disable / circuit breaker exists anymore; the JSON envelope
 * remains the recovery source either way.
 */

import { log as loggerLog } from "../logger.js";
import type { StorageMode } from "../knobs.js";
import { planIngest, type LegacySessionLike } from "./ingest.js";
import type { SqliteMaintenanceOptions, SqliteMaintenanceResult, UnifiedStore } from "./store.js";
import type {
    CheckpointRow,
    GcPlan,
    MessageIdContentRow,
    MessageRefContentRow,
    MessageRow,
    SessionStorageStats,
    SessionSummaryRow,
    StorageCompactResult,
    StorageContentStats,
    StorageDiskSummary,
    StorageFastDiskSummary,
    UnifiedGcCandidate,
    WebSummaryRow,
} from "./store-types.js";
import type { ResidentFields, ShadowStats } from "./shadow-policy.js";
import { openUnifiedShadow } from "./shadow-open.js";
import {
    activeBlockCountShadow,
    importRecordShadow,
    readResidentFieldsShadow,
    recordShadow,
    viewForShadow,
    type ShadowHost,
} from "./shadow-ops.js";
import type { CoreMessage, MessageContentStore } from "acp-kernel";

// Canonical home for StorageMode/resolveStorageMode is src/knobs.ts (env-var
// discipline, #2030); re-exported here for the storage-layer importers.
export { resolveStorageMode, type StorageMode } from "../knobs.js";
export {
    formatShadowFailure,
    hadIntegrityQuickCheckFailure,
    INGEST_FAILURE_ESCALATION_STEPS,
    legacyDegradeAllowed,
    orphanContents,
    resetIntegrityQuickCheckLatchForTests,
    sqliteOpenFailureHint,
    storageStancePureSqlite,
} from "./shadow-policy.js";

export class UnifiedShadow {
    readonly mode: StorageMode;
    readonly stats: ShadowStats = { ingests: 0, deltaIngests: 0, verifySamples: 0, verifyOk: 0, verifyDrift: 0, imports: 0, disabled: false, lastError: null, orphanSkips: 0 };
    private readonly sync: UnifiedStore;
    private closed = false;
    private readonly legacyLoad: (record: unknown) => LegacySessionLike | null;
    private readonly dbPath: string;
    private consecutiveFailures = 0;
    private lastWarnKey: string | null = null;

    private constructor(mode: StorageMode, store: UnifiedStore, legacyLoad: (record: unknown) => LegacySessionLike | null, dbPath: string) {
        this.mode = mode;
        this.sync = store;
        this.legacyLoad = legacyLoad;
        this.dbPath = dbPath;
    }

    private opsHost(): ShadowHost {
        const self = this;
        return {
            get sync() { return self.sync; },
            get stats() { return self.stats; },
            get legacyLoad() { return self.legacyLoad; },
            get dbPath() { return self.dbPath; },
            get consecutiveFailures() { return self.consecutiveFailures; },
            set consecutiveFailures(v: number) { self.consecutiveFailures = v; },
            get lastWarnKey() { return self.lastWarnKey; },
            set lastWarnKey(v: string | null) { self.lastWarnKey = v; },
        };
    }

    /** #8210: the current consecutive-ingest-failure streak, exposed for the
     *  status wire. The per-failure log line is deduped (#5140) so a 12-hour
     *  persistence death left the panel/host blind; the streak + latest error
     *  on the wire is what makes "persistence is dead" visible without
     *  re-reading the log. Resets to 0 on the next successful ingest. */
    get ingestFailures(): number {
        return this.consecutiveFailures;
    }

    get engineInfo(): { name: string; source: string } {
        return { name: this.sync.engine, source: this.sync.engineSource };
    }

    static maybeOpen(
        dir: string,
        env: NodeJS.ProcessEnv = process.env,
        legacyLoad?: (record: unknown) => LegacySessionLike | null,
        fileUnified?: string,
        fileWalLimit?: number,
        fileJsonWriter?: string,
        backgroundIntegrity = true,
    ): UnifiedShadow | null {
        return openUnifiedShadow(
            dir,
            env,
            legacyLoad,
            fileUnified,
            fileWalLimit,
            fileJsonWriter,
            backgroundIntegrity,
            (mode, store, load, dbPath) => new UnifiedShadow(mode, store, load, dbPath),
        );
    }

    /** True when reads should go unified-first (full mode). A failing sidecar
     *  still serves reads through the drift/lag guards (loadSync watermark +
     *  #4323 richer-view pick), so ingest health is not part of this gate. */
    get readsUnified(): boolean {
        return this.mode === "full";
    }

    // engine/engineSource introspection lives in engineInfo (sqlite-only
    // diagnostics widened for network backends); runtime-status reads that.

    /** Ingest + verify one committed record. Never throws.
     *
     *  `rawTail` (#2960 ⑤): the live in-memory conversation tail when the
     *  caller has one. The envelope persists only a pruned+truncated view of
     *  it (boundedFoldedSnapshot) — the unified store is supposed to hold the
     *  message log authoritatively, so the ingest uses the raw tail whenever
     *  available; both digest legs go through the same override, so parity
     *  accounting stays honest. */
    record(
        record: unknown,
        rawTail?: { lastMessages: CoreMessage[]; lastMessagesFolded?: boolean },
        liveCcr?: MessageContentStore,
        opts?: { deferWalCheckpoint?: boolean },
    ): boolean {
        return recordShadow(this.opsHost(), record, rawTail, liveCcr, opts);
    }

    /** True when the session holds an archived tombstone in SQLite, so cold
     *  loads never silently revive it from a stale legacy .json file. */
    isArchived(id: string): boolean {
        const store = this.sync;
        if (store === null) return false;
        try {
            return store.getSessionRow(id)?.status === "archived";
        } catch {
            return false;
        }
    }

    /** Loads the unified view of one session (full mode read path).
     *  Returns null on miss — the caller falls back to the legacy file. */
    viewFor(id: string): LegacySessionLike | null {
        return viewForShadow(this.opsHost(), id);
    }

    prefetchBlockFor(id: string, blockId: string, signal: AbortSignal): Promise<boolean> {
        return this.readsUnified && !this.closed ? this.sync.prefetchBlock(id, blockId, signal) : Promise.resolve(false);
    }

    readBlockSnapshotFor(id: string, blockId: string) {
        return this.readsUnified ? this.sync.getBlockSnapshot(id, blockId) : null;
    }

    /** Lazy resident fields share the same source header without rebuilding a session. */
    readResidentFieldsFor(id: string, fields: { metadata?: boolean; blockContents?: boolean }): ResidentFields | null {
        return readResidentFieldsShadow(this.opsHost(), id, fields);
    }

    activeBlockCount(id: string): number | null {
        return activeBlockCountShadow(this.opsHost(), id);
    }

    /** Organic import (full mode): ingest a legacy record the index has not
     *  seen so future loads serve from the unified store. The envelope is a
     *  PRUNED render (possibly from another writer): the index's stored block
     *  lineage and lifetime stats stay authoritative (ingestSession's
     *  envelopeImport contract, 2026-11-21 / #7156) — the envelope contributes
     *  its new messages, and its block structure only when the index has none
     *  for the session. Never throws. */
    importRecord(record: unknown): LegacySessionLike | null {
        return importRecordShadow(this.opsHost(), record);
    }

    /** GC parity: remove the session's rows when the legacy files are deleted. */
    remove(id: string): void {
        try {
            this.sync.deleteSession(id);
        } catch (err) {
            loggerLog("warn", `[storage] unified remove failed for ${id} (${String(err)})`);
        }
    }

    // ---- Phase 2 checkpoints/replicas (#2671) -------------------------------
    // Thin pass-throughs so callers never touch the raw UnifiedStore. All
    // throw (never log-and-swallow): replica management is an explicit
    // operator action, unlike the never-throw shadow mirrors above.

    createCheckpoint(cp: Parameters<UnifiedStore["insertCheckpoint"]>[0]): void {
        if (this.sync === null) throw new Error("[storage] sync checkpoint API unavailable on a network backend — use the async twin");
        this.sync.insertCheckpoint(cp);
    }

    listCheckpoints(sessionId?: string): CheckpointRow[] {
        return this.sync.listCheckpoints(sessionId);
    }

    /** Ingest freshness watermark for load-side import gating (null = never
     *  ingested). See SessionStore.buildForLoadAll for the race this guards. */
    sessionUpdatedAt(sessionId: string): number | null {
        if (this.sync === null) return null;
        return this.sync.sessionUpdatedAt(sessionId);
    }

    sessionIdentity(sessionId: string): { protocol?: string; origin?: string } | null {
        if (this.sync === null) return null;
        return this.sync.sessionIdentity(sessionId);
    }

    /** #3301: message rows for specific ids (+ seq±1 neighbors) — stored
     *  decompositions for fold-anchor backfill after a wire-shape flip. */
    messagesForIds(sessionId: string, msgIds: readonly string[], includeNeighbors: boolean): { seq: number; msgId: string; content: string }[] {
        if (!this.sync) return []; // network backends cannot serve the sync decomposition lookup (#3931 architecture)
        return this.sync.messagesForIds(sessionId, msgIds, includeNeighbors);
    }

    /** All sessions row ids present in the index (#2960 R2.1). Used by the
     *  full-mode boot union so rows whose legacy file disappeared remain
     *  enumerable. */
    listSessionIds(): string[] {
        if (this.sync === null) return [];
        return this.sync.listSessionIds();
    }

    /** Identity lookup passthrough (#2960 R2.1). */
    lookupConversation(namespace: string, conversationId: string): string | null {
        if (this.sync === null) return null;
        return this.sync.lookupConversation(namespace, conversationId);
    }

    /** #3049: O(1) counter probe backing the persist stale-guard fast path.
     *  Throws like every other pass-through when the store rejects it; the
     *  guard treats any failure as "no fast path" and falls back to the full
     *  envelope read. */
    sessionCounters(sessionId: string): { requests: number; nextBlockId: number } | null {
        if (this.sync === null) return null;
        return this.sync.sessionCounters(sessionId);
    }

    listConversationBindings(namespace?: string): { namespace: string; conversationId: string; sessionId: string; claimedAt: number }[] {
        if (this.sync === null) return [];
        return this.sync.listConversationBindings(namespace);
    }

    /** Summary fast-path rows (#2960 R2.1): export/web lists serve from one
     *  SQL instead of walking + parsing every legacy file. */
    /** #3248: raw canonical rows for the incremental lane (core-form
     *  message JSON in seq order — exactly what planIngest interned). */
    /** #3901/#3463: pass-through GC + restore (see UnifiedStore.gc). */
    /** #4175: online consistent snapshot (sqlite only — VACUUM INTO). */
    backupInto(dstPath: string, opts?: { verify?: boolean }): number {
        if (this.sync === null) throw new Error("backup is a sqlite-store operation (VACUUM INTO)");
        return this.sync.backupInto(dstPath, opts);
    }

    gc(opts: { archiveAfterDays: number; archiveDir: string; vacuum?: "full" | "incremental"; excludeSessionIds?: ReadonlySet<string>; onArchived?: (sessionId: string) => void }): { archived: number; contentRowsDeleted: number } {
        if (this.sync === null) return { archived: 0, contentRowsDeleted: 0 };
        return this.sync.gc(opts);
    }

    restoreArchived(sessionId: string, opts: { archiveDir: string }): { ok: boolean; reason?: string } {
        if (this.sync === null) return { ok: false, reason: "async backend — use restoreArchivedAsync" };
        return this.sync.restoreArchived(sessionId, opts);
    }

    /** #3928: pass-through single-session archive / footprint / shrink
     *  (see UnifiedStore equivalents) for the CLI maintenance surface.
     *  Network backends (#3931 step 3) have no sync store — degrade like
     *  the neighboring sync facades. */
    archiveSession(sessionId: string, opts: { archiveDir: string }): { ok: boolean; exportPath?: string; reason?: string; contentRowsDeleted?: number } {
        if (this.sync === null) return { ok: false, reason: "async backend — single-session archive unavailable" };
        return this.sync.archiveSession(sessionId, opts);
    }

    /** #5312: full transcript id set + block rows for the foreign-block sweep
     *  (reads degrade like the neighboring sync facades on network backends). */
    allMessageIds(sessionId: string): string[] {
        if (this.sync === null) return [];
        return this.sync.allMessageIds(sessionId);
    }

    getBlocks(sessionId: string): ReturnType<UnifiedStore["getBlocks"]> {
        if (this.sync === null) return [];
        return this.sync.getBlocks(sessionId);
    }

    /** #5312: reversible single-block archive / restore (see UnifiedStore). */
    archiveBlock(sessionId: string, blockId: string, opts: { archiveDir: string }): { ok: boolean; exportPath?: string; reason?: string; contentRowsDeleted?: number } {
        if (this.sync === null) return { ok: false, reason: "async backend — single-block archive unavailable" };
        return this.sync.archiveBlock(sessionId, blockId, opts);
    }

    restoreBlock(sessionId: string, blockId: string, opts: { archiveDir: string }): { ok: boolean; reason?: string } {
        if (this.sync === null) return { ok: false, reason: "async backend — single-block restore unavailable" };
        return this.sync.restoreBlock(sessionId, blockId, opts);
    }

    sessionStorageStats(sessionId: string): SessionStorageStats | null {
        if (this.sync === null) return null;
        return this.sync.sessionStorageStats(sessionId);
    }

    vacuum(mode: "full" | "incremental"): void {
        if (this.sync === null) throw new Error("[storage] sync vacuum unavailable on a network backend");
        return this.sync.vacuum(mode);
    }

    gcPlan(archiveAfterDays: number, now?: number): GcPlan | null {
        if (this.sync === null) return null;
        return this.sync.gcPlan(archiveAfterDays, now);
    }

    listGcCandidates(cutoffMs: number): UnifiedGcCandidate[] {
        if (this.sync === null) return [];
        return this.sync.listGcCandidates(cutoffMs);
    }

    getGcCandidateById(sessionId: string): UnifiedGcCandidate | null {
        if (this.sync === null) return null;
        return this.sync.getGcCandidateById(sessionId);
    }

    storageFastDiskSummary(): StorageFastDiskSummary | null {
        if (this.sync === null) return null;
        return this.sync.storageFastDiskSummary();
    }

    storageContentStats(): StorageContentStats | null {
        if (this.sync === null) return null;
        return this.sync.storageContentStats();
    }

    storageDiskSummary(): StorageDiskSummary | null {
        if (this.sync === null) return null;
        return this.sync.storageDiskSummary();
    }

    compactStorage(opts?: { batchSize?: number; vacuum?: "full" | "incremental" | "none" }): StorageCompactResult | null {
        if (this.sync === null) return null;
        return this.sync.compactStorage(opts);
    }

    async compactStorageAsync(opts?: { batchSize?: number; vacuum?: "full" | "incremental" | "none"; shouldAbort?: () => boolean; canFullVacuum?: () => boolean }): Promise<StorageCompactResult | null> {
        if (this.sync === null) return null;
        return await this.sync.compactStorageAsync(opts);
    }

    async runMaintenanceInWorker(opts: SqliteMaintenanceOptions): Promise<SqliteMaintenanceResult | null> {
        if (this.sync === null) return null;
        return await this.sync.runMaintenanceInWorker(opts);
    }

    /** #4612: live foreign writer on the unified db (#4175 lock discipline) —
     *  the gc full-vacuum preflight signal. Null when unavailable or nobody
     *  else is provably writing. */
    activeForeignWriter(): number | null {
        if (this.sync === null) return null;
        return this.sync.activeForeignWriter();
    }

    rawMessages(sessionId: string, fromSeqExclusive?: number): { seq: number; content: string; ts: number | null }[] {
        if (this.sync === null) return [];
        return this.sync.getMessages(sessionId, fromSeqExclusive !== undefined ? { fromSeqExclusive } : undefined).map((m) => ({ seq: m.seq, content: m.content, ts: m.ts ?? null }));
    }

    /** #3756 snapshot render: the logical view's seq pointer list
     *  (tail_json.tailSeqs). Null when absent/malformed. */
    tailSeqs(sessionId: string): number[] | null {
        if (this.sync === null) return null;
        return this.sync.tailSeqs(sessionId);
    }

    /** #3756 snapshot render: full row view (id/ref/hash included) of the
     *  unified transcript in seq order — the render source for the outbound
     *  prefix. Same rows as rawMessages, plus the identity columns the
     *  coverage matcher needs (msgId for fast path, ref for the
     *  upgrade-tolerant interval path, contentHash for the exact-content
     *  dedup path). */
    /** #D5-5: identity-only rows (no content bytes) for the render lane. */
    messageIdRows(sessionId: string): { seq: number; msgId: string }[] {
        if (this.sync === null) return [];
        return this.sync.messageIdRows(sessionId);
    }

    /** #D5-5: content rows outside the covered intervals only. */
    uncoveredRows(sessionId: string, intervals: readonly [number, number][]): (MessageRow & { contentHash: string })[] {
        if (this.sync === null) return [];
        return this.sync.uncoveredRows(sessionId, intervals);
    }

    tailViewRows(sessionId: string): MessageRow[] {
        if (this.sync === null) return [];
        return this.sync.getMessages(sessionId);
    }

    /** #4738: per-ref stored message bodies (sync store only, like
     *  tailViewRows) — the web preview fallback when host-side native
     *  compaction pruned the resident window. */
    messageContentByRefNums(sessionId: string, refNums: readonly number[]): MessageRefContentRow[] {
        if (this.sync === null || refNums.length === 0) return [];
        return this.sync.messageContentByRefNums(sessionId, refNums);
    }

    /** #6029: per-msg_id stored bodies — the restamp-proof twin of
     *  messageContentByRefNums (sync store only, like its sibling). */
    messageContentByMsgIds(sessionId: string, msgIds: readonly string[]): MessageIdContentRow[] {
        if (this.sync === null || msgIds.length === 0) return [];
        return this.sync.messageContentByMsgIds(sessionId, msgIds);
    }

    sessionSummaries(): SessionSummaryRow[] {
        if (this.sync === null) return [];
        return this.sync.sessionSummaries();
    }

    /** #2960 ③: whole-store CCR read from the sessions row's ccr mirror. */
    getCcr(sessionId: string): MessageContentStore | null {
        if (this.sync === null) return null;
        return this.sync.getCcr(sessionId);
    }

    /** #4316 PR3/3: raw id → canonical seq (single-row ids only) for the
     *  one-time ledger re-stamp. Shadow mode's index may lag files it has
     *  not re-recorded, so like getCcr this is full-trust only: sync store
     *  or nothing — a stale map would re-bind citations wrongly. */
    seqByRaw(sessionId: string): Map<string, number> | null {
        if (this.sync === null) return null;
        return this.sync.seqByRaw(sessionId);
    }

    /** #4316 PR3/3: live (non-retired) message row count. */
    liveRowCount(sessionId: string): number {
        if (this.sync !== null) return this.sync.liveRowCount(sessionId);
        return -1;
    }

    /** #4730: highest live seq — the fork endpoint's inclusive throughSeq
     *  (NOT count - 1: tombstones keep their seq). Null when the unified
     *  store is unavailable or the session has no live rows. */
    lastLiveSeq(sessionId: string): number | null {
        if (this.sync === null) return null;
        return this.sync.lastLiveSeq(sessionId);
    }

    /** #4316 PR3/3: fork adoption row clone (SYNC facade — sqlite only).
     *  Works in shadow AND full mode: cloning parent rows the shadow has
     *  already mirrored keeps the child view self-consistent in both modes;
     *  a parent with no rows (never mirrored) clones nothing and reports
     *  false so the fork proceeds kernel-only. Network backends
     *  (sync === null) cannot serve this sync facade — the fork lane awaits
     *  cloneSessionRowsAsync instead (#4911). */
    cloneSessionRows(parentId: string, childId: string, throughSeq: number): boolean {
        if (this.sync !== null) return this.sync.cloneSessionRows(parentId, childId, throughSeq);
        return false;
    }

    /** #2960 R2.2: web list rows (stats/metadata JSON + block aggregates). */
    webSummaryRows(): WebSummaryRow[] {
        if (this.sync === null) return [];
        return this.sync.webSummaryRows();
    }

    clearConflictEvents(sessionId?: string): { events: number; sessions: number; found: boolean; clearedById: Record<string, number> } {
        if (this.sync === null) return { events: 0, sessions: 0, found: false, clearedById: {} };
        return this.sync.clearConflictEventsInDb(sessionId);
    }

    // ------------------------------------------------------------------
    // Extension namespaces (#3069 v4): thin passthroughs. Works in shadow
    // AND full mode — extension state is side-table substrate (like
    // checkpoints), not part of the legacy load path.
    // ------------------------------------------------------------------

    setSessionExt(sessionId: string, key: string, value: unknown): void {
        if (this.sync === null) return;
        this.sync.setSessionExt(sessionId, key, value);
    }

    getSessionExt(sessionId: string, key: string): unknown {
        if (this.sync === null) return null;
        return this.sync.getSessionExt(sessionId, key);
    }

    listSessionExt(sessionId: string): { key: string; value: unknown; updatedAt: number }[] {
        if (this.sync === null) return [];
        return this.sync.listSessionExt(sessionId);
    }

    deleteSessionExt(sessionId: string, key?: string): number {
        if (this.sync === null) return 0;
        return this.sync.deleteSessionExt(sessionId, key);
    }

    setKv(namespace: string, key: string, value: unknown): void {
        if (this.sync === null) return;
        this.sync.setKv(namespace, key, value);
    }

    getKv(namespace: string, key: string): unknown {
        if (this.sync === null) return null;
        return this.sync.getKv(namespace, key);
    }

    listKv(namespace?: string, keyPrefix?: string): { namespace: string; key: string; value: unknown; updatedAt: number }[] {
        if (this.sync === null) return [];
        return this.sync.listKv(namespace, keyPrefix);
    }

    deleteKv(namespace: string, key?: string): number {
        if (this.sync === null) return 0;
        return this.sync.deleteKv(namespace, key);
    }

    /** Fork publication is strict: clone and initial state land together, or nothing lands. */
    createFork(parentId: string, child: LegacySessionLike): boolean {
        const initial = planIngest(child);
        const throughSeq = this.sync.lastLiveSeq(parentId);
        return this.sync.cloneSessionRows(parentId, child.id, throughSeq ?? -1, initial);
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        try {
            this.sync.close();
        } catch (err) {
            loggerLog("warn", `[storage] sidecar sqlite close failed — handle may stay locked: ${String(err)}`);
        }
    }
}
