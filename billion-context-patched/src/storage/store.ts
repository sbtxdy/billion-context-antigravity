/**
 * Unified storage store (#2671 Phase 1).
 *
 * One SQLite database (index.db, WAL) + content-addressed blobs in the
 * content table. Every mutation is one transaction; messages and content
 * are append-only. Domain implementations live in acyclic `store-*.ts`
 * modules; `UnifiedStore` is the public facade + state host.
 */

import type { MessageContentStore } from "acp-kernel";
import type { SqliteDatabase, SqliteEngineName, SqliteEngineSource } from "./driver.js";
import {
    ARCHIVE_LOG_NAME,
    BLOCK_ARCHIVE_LOG_NAME,
    type BlockRow,
    type CcrEntryRow,
    type CheckpointRow,
    type GcPlan,
    type IngestSessionInput,
    type MessageIdContentRow,
    type MessageRefContentRow,
    type MessageRow,
    type RefRow,
    type SessionRow,
    type SessionStorageStats,
    type SessionSummaryRow,
    type StorageCompactResult,
    type StorageContentStats,
    type StorageDiskSummary,
    type StorageFastDiskSummary,
    type StoreHost,
    type StoreState,
    type UnifiedGcCandidate,
    type WebSummaryRow,
} from "./store-types.js";
import { isSharedTopologyPath } from "./store-codec.js";
import { cancelBlockPrefetches, prefetchBlock } from "./block-prefetch.js";
import {
    getOrphansJson,
    getOrphanViews,
    getStateFields,
    mediaRefCount,
    walDiagnosticsSuffix,
} from "./store-cas.js";
import {
    activeForeignWriter,
    backupStoreInto,
    closeUnifiedStore,
    lockHolder,
    noteForeignWriterSeen,
    noteIntegrityOk,
    openUnifiedStore,
    readSnapshot,
    sessionCounters,
} from "./store-lifecycle.js";
import {
    clearIngestWatermark,
    headRowMsgId,
    ingestWatermark,
    primeIngestTrust,
    probeIngestBoundary,
    tailSeqs,
} from "./store-ingest-remap.js";
import {
    checkpointState,
    contentDedupReport,
    counts,
    deleteCheckpoint,
    deleteKv,
    deleteSessionExt,
    getCheckpoint,
    getKv,
    getSessionExt,
    insertCheckpoint,
    listCheckpoints,
    listConversationBindings,
    listKv,
    listSessionExt,
    listSessionIds,
    lookupConversation,
    probeWritable,
    sessionIdentity,
    sessionSummaries,
    sessionUpdatedAt,
    setKv,
    setSessionExt,
    verifyProjections,
    webSummaryRows,
} from "./store-meta.js";
import {
    activeBlockCount,
    getBlockContents,
    getBlockSnapshot,
    getBlocks,
    getCcr,
    getCcrEntries,
    getColdBlobs,
    getDeadRefs,
    getLoadHeader,
    getMessages,
    getMetadataJson,
    getRefs,
    getSessionRow,
    lastLiveSeq,
    liveRowCount,
    messageContentByMsgIds,
    messageContentByRefNums,
    messageIdRows,
    messagesForIds,
    seqByRaw,
    uncoveredRows,
} from "./store-reads.js";
import {
    allMessageIds,
    archiveBlock,
    archiveSession,
    clearConflictEventsInDb,
    deleteSession,
    reapBlocks,
    restoreArchived,
    restoreBlock,
} from "./store-archive.js";
import {
    collectZeroRefContent,
    contentRefCountOfBody,
    contentZeroRefReport,
    gc,
    gcPlan,
    getGcCandidateById,
    listGcCandidates,
    sessionStorageStats,
    storageContentStats,
    storageDiskSummary,
    storageFastDiskSummary,
    vacuum,
} from "./store-gc.js";
import { compactStorage, compactStorageAsync } from "./store-compact.js";
import {
    areReadOnlyMaintenanceTasks,
    runSqliteMaintenanceInWorker,
    type SqliteMaintenanceOptions,
    type SqliteMaintenanceResult,
} from "./maint-worker.js";
import { cloneSessionRows, ingestSession } from "./store-ingest.js";

export {
    messageRowReads,
    sha256Hex,
    StorageIntegrityError,
    StorageSecondWriterError,
    type BlockRow,
    type CcrEntryRow,
    type CheckpointRow,
    type GcPlan,
    type IngestSessionInput,
    type MessageIdContentRow,
    type MessageRefContentRow,
    type MessageRow,
    type RefRow,
    type SessionRow,
    type SessionStorageStats,
    type SessionSummaryRow,
    type StorageCompactResult,
    type StorageContentStats,
    type StorageDiskSummary,
    type StorageFastDiskSummary,
    type UnifiedGcCandidate,
    type WebSummaryRow,
} from "./store-types.js";
export {
    dbFileIsAlreadyWal,
    findLiveForeignWriterPid,
    verifySqliteBackupQuickCheck,
} from "./store-codec.js";
export {
    drainSqliteMaintenanceWorkers,
    hasMaintenanceWorkerInflight,
    type SqliteMaintenanceOptions,
    type SqliteMaintenanceResult,
    type SqliteMaintenanceStepResult,
    type SqliteMaintenanceTask,
} from "./maint-worker.js";

export class UnifiedStore {
    static readonly ARCHIVE_LOG_NAME = ARCHIVE_LOG_NAME;
    static readonly BLOCK_ARCHIVE_LOG_NAME = BLOCK_ARCHIVE_LOG_NAME;

    readonly engine: SqliteEngineName;
    readonly engineSource: SqliteEngineSource;
    private readonly db: SqliteDatabase;
    readonly sharedTopology: boolean;
    private readonly host: StoreHost;

    private constructor(
        db: SqliteDatabase,
        engine: SqliteEngineName,
        engineSource: SqliteEngineSource,
        lockPath: string | null,
        peerLockPath: string | null,
        foreignLockHolder: { pid: number } | null,
        dbPath: string,
        readOnly = false,
    ) {
        this.db = db;
        this.engine = engine;
        this.engineSource = engineSource;
        this.sharedTopology = isSharedTopologyPath(dbPath);
        const state: StoreState = {
            ingestCount: 0,
            lastWalTick: null,
            pendingWalCheckpointTimer: null,
            webSummaryCache: new Map(),
            webSummaryDataVersion: null,
            ingestDataVersion: null,
            foreignLockHolder,
            lockPath,
            peerLockPath,
            dbPath,
            lastIntegrityOk: false,
            sawForeignWriter: false,
            releaseDecrement: null,
            releaseDelete: null,
            refsSyncMemo: new Map(),
            stateFieldCache: new Map(),
            coldBlobCache: new Map(),
            hasColdBlobsTable: null,
            readOnly,
            retiredCountMemo: new Map(),
            ingestTouchedThisProcess: new Set(),
        };
        const self = this;
        this.host = {
            get db(): SqliteDatabase { return self.db; },
            engine: this.engine,
            engineSource: this.engineSource,
            sharedTopology: this.sharedTopology,
            state,
            activeForeignWriter: () => this.activeForeignWriter(),
            vacuum: (mode) => this.vacuum(mode),
            ingestSession: (input, delta, opts, reanchor) => this.ingestSession(input, delta, opts, reanchor),
            archiveSession: (sessionId, opts) => this.archiveSession(sessionId, opts),
            getCheckpoint: (cpId) => this.getCheckpoint(cpId),
            getOrphansJson: (sessionId) => this.getOrphansJson(sessionId),
        };
    }

    static open(
        path: string,
        engine?: SqliteEngineName,
        opts?: { walJournalSizeLimitBytes?: number; backgroundIntegrity?: boolean; readOnly?: boolean },
    ): UnifiedStore {
        return openUnifiedStore(
            path,
            engine,
            opts,
            (db, used, source, lockPath, peerLockPath, foreignLockHolder, dbPath, readOnly) =>
                new UnifiedStore(db, used, source, lockPath, peerLockPath, foreignLockHolder, dbPath, readOnly),
        );
    }

    noteIntegrityOk(): void {
        noteIntegrityOk(this.host);
    }

    noteForeignWriterSeen(pid: number): void {
        noteForeignWriterSeen(this.host, pid);
    }

    readSnapshot<T>(read: () => T): T {
        return readSnapshot(this.host, read);
    }

    close(): void {
        cancelBlockPrefetches(this.host);
        closeUnifiedStore(this.host);
    }

    lockHolder(): { pid: number } | null {
        return lockHolder(this.host);
    }

    activeForeignWriter(): number | null {
        return activeForeignWriter(this.host);
    }

    backupInto(dstPath: string, opts: { verify?: boolean } = {}): number {
        return backupStoreInto(this.host, dstPath, opts);
    }

    sessionCounters(sessionId: string): { requests: number; nextBlockId: number } | null {
        return sessionCounters(this.host, sessionId);
    }

    getStateFields(sessionId: string): Record<string, string> | null {
        return getStateFields(this.host, sessionId);
    }

    getOrphanViews(sessionId: string): Record<string, { one: unknown; full: unknown }> | null {
        return getOrphanViews(this.host, sessionId);
    }

    ingestSession(
        input: IngestSessionInput,
        delta?: { trustedSeq: number; boundaryMsgId: string; boundaryHash: string; trustedTailSeqs: number[] },
        opts?: { completeLog?: boolean; envelopeImport?: boolean; deferWalCheckpoint?: boolean },
        reanchor?: { trustedTailSeqs: number[] },
    ): boolean {
        return ingestSession(this.host, input, delta, opts, reanchor);
    }

    walDiagnosticsSuffix(): string | null {
        return walDiagnosticsSuffix(this.host);
    }

    ingestWatermark(sessionId: string): ReturnType<typeof ingestWatermark> {
        return ingestWatermark(this.host, sessionId);
    }

    tailSeqs(sessionId: string): number[] | null {
        return tailSeqs(this.host, sessionId);
    }

    clearIngestWatermark(sessionId: string): void {
        clearIngestWatermark(this.host, sessionId);
    }

    primeIngestTrust(sessionId: string): void {
        primeIngestTrust(this.host, sessionId);
    }

    probeIngestBoundary(sessionId: string, seq: number): { msgId: string; contentHash: string; maxSeq: number } | null {
        return probeIngestBoundary(this.host, sessionId, seq);
    }

    headRowMsgId(sessionId: string, seq: number): string | null {
        return headRowMsgId(this.host, sessionId, seq);
    }

    messagesForIds(sessionId: string, msgIds: readonly string[], includeNeighbors: boolean): { seq: number; msgId: string; content: string }[] {
        return messagesForIds(this.host, sessionId, msgIds, includeNeighbors);
    }

    messageContentByRefNums(sessionId: string, refNums: readonly number[]): MessageRefContentRow[] {
        return messageContentByRefNums(this.host, sessionId, refNums);
    }

    messageContentByMsgIds(sessionId: string, msgIds: readonly string[]): MessageIdContentRow[] {
        return messageContentByMsgIds(this.host, sessionId, msgIds);
    }

    reapBlocks(sessionId: string, reapedIds: Set<string>, orphanContents: Map<string, { one: unknown; full: unknown }>): void {
        reapBlocks(this.host, sessionId, reapedIds, orphanContents);
    }

    deleteSession(sessionId: string): void {
        deleteSession(this.host, sessionId);
    }

    clearConflictEventsInDb(sessionId?: string): { events: number; sessions: number; found: boolean; clearedById: Record<string, number> } {
        return clearConflictEventsInDb(this.host, sessionId);
    }

    sessionStorageStats(sessionId: string): SessionStorageStats {
        return sessionStorageStats(this.host, sessionId);
    }

    contentZeroRefReport(): { rows: number; bytesTotal: number } {
        return contentZeroRefReport(this.host);
    }

    gcPlan(archiveAfterDays: number, now: number = Date.now()): GcPlan {
        return gcPlan(this.host, archiveAfterDays, now);
    }

    vacuum(mode: "full" | "incremental"): void {
        vacuum(this.host, mode);
    }

    archiveSession(sessionId: string, opts: { archiveDir: string }): { ok: boolean; exportPath?: string; reason?: string; contentRowsDeleted?: number } {
        return archiveSession(this.host, sessionId, opts);
    }

    restoreArchived(sessionId: string, opts: { archiveDir: string }): { ok: boolean; reason?: string } {
        return restoreArchived(this.host, sessionId, opts);
    }

    allMessageIds(sessionId: string): string[] {
        return allMessageIds(this.host, sessionId);
    }

    archiveBlock(sessionId: string, blockId: string, opts: { archiveDir: string }): { ok: boolean; exportPath?: string; reason?: string; contentRowsDeleted?: number } {
        return archiveBlock(this.host, sessionId, blockId, opts);
    }

    restoreBlock(sessionId: string, blockId: string, opts: { archiveDir: string }): { ok: boolean; reason?: string } {
        return restoreBlock(this.host, sessionId, blockId, opts);
    }

    gc(opts: { archiveAfterDays: number; archiveDir: string; now?: number; vacuum?: "full" | "incremental"; excludeSessionIds?: ReadonlySet<string>; onArchived?: (sessionId: string) => void }): { archived: number; contentRowsDeleted: number } {
        return gc(this.host, opts);
    }

    /** @internal test seam (also exercised via gc) */
    collectZeroRefContent(batchSize: number): number {
        return collectZeroRefContent(this.host, batchSize);
    }

    contentRefCountOfBody(needle: string): number {
        return contentRefCountOfBody(this.host, needle);
    }

    listGcCandidates(cutoffMs: number): UnifiedGcCandidate[] {
        return listGcCandidates(this.host, cutoffMs);
    }

    getGcCandidateById(sessionId: string): UnifiedGcCandidate | null {
        return getGcCandidateById(this.host, sessionId);
    }

    storageFastDiskSummary(): StorageFastDiskSummary {
        return storageFastDiskSummary(this.host);
    }

    storageContentStats(): StorageContentStats {
        return storageContentStats(this.host);
    }

    storageDiskSummary(): StorageDiskSummary {
        return storageDiskSummary(this.host);
    }

    compactStorage(opts: { batchSize?: number; vacuum?: "full" | "incremental" | "none" } = {}): StorageCompactResult {
        return compactStorage(this.host, opts);
    }

    async compactStorageAsync(opts: { batchSize?: number; vacuum?: "full" | "incremental" | "none"; shouldAbort?: () => boolean; canFullVacuum?: () => boolean } = {}): Promise<StorageCompactResult> {
        return compactStorageAsync(this.host, opts);
    }

    insertCheckpoint(cp: {
        cpId: string;
        sessionId: string;
        seqAt: number;
        blockSetHash: string;
        kind: "auto" | "manual" | "replica" | "fork_base";
        label?: string | null;
        pinned: boolean;
        createdAt: number;
        stateJson: string;
    }): void {
        insertCheckpoint(this.host, cp);
    }

    listCheckpoints(sessionId?: string): CheckpointRow[] {
        return listCheckpoints(this.host, sessionId);
    }

    setSessionExt(sessionId: string, key: string, value: unknown): void {
        setSessionExt(this.host, sessionId, key, value);
    }

    getSessionExt(sessionId: string, key: string): unknown {
        return getSessionExt(this.host, sessionId, key);
    }

    listSessionExt(sessionId: string): { key: string; value: unknown; updatedAt: number }[] {
        return listSessionExt(this.host, sessionId);
    }

    deleteSessionExt(sessionId: string, key?: string): number {
        return deleteSessionExt(this.host, sessionId, key);
    }

    probeWritable(): void {
        probeWritable(this.host);
    }

    setKv(namespace: string, key: string, value: unknown): void {
        setKv(this.host, namespace, key, value);
    }

    getKv(namespace: string, key: string): unknown {
        return getKv(this.host, namespace, key);
    }

    listKv(namespace?: string, keyPrefix?: string): { namespace: string; key: string; value: unknown; updatedAt: number }[] {
        return listKv(this.host, namespace, keyPrefix);
    }

    deleteKv(namespace: string, key?: string): number {
        return deleteKv(this.host, namespace, key);
    }

    sessionUpdatedAt(sessionId: string): number | null {
        return sessionUpdatedAt(this.host, sessionId);
    }

    sessionIdentity(sessionId: string): { protocol?: string; origin?: string } | null {
        return sessionIdentity(this.host, sessionId);
    }

    getCheckpoint(cpId: string): CheckpointRow | undefined {
        return getCheckpoint(this.host, cpId);
    }

    checkpointState(cpId: string): { stateJson: string; byteLen: number } {
        return checkpointState(this.host, cpId);
    }

    deleteCheckpoint(cpId: string): boolean {
        return deleteCheckpoint(this.host, cpId);
    }

    verifyProjections(sessionId: string): { ok: true; checks: number } | { ok: false; error: string } {
        return verifyProjections(this.host, sessionId);
    }

    counts(): Record<string, number> {
        return counts(this.host);
    }

    contentDedupReport(): { rows: number; bytesTotal: number; refcounted: number } {
        return contentDedupReport(this.host);
    }

    listSessionIds(): string[] {
        return listSessionIds(this.host);
    }

    lookupConversation(namespace: string, conversationId: string): string | null {
        return lookupConversation(this.host, namespace, conversationId);
    }

    listConversationBindings(namespace?: string): { namespace: string; conversationId: string; sessionId: string; claimedAt: number }[] {
        return listConversationBindings(this.host, namespace);
    }

    sessionSummaries(): SessionSummaryRow[] {
        return sessionSummaries(this.host);
    }

    webSummaryRows(): WebSummaryRow[] {
        return webSummaryRows(this.host);
    }

    activeBlockCount(sessionId: string): number {
        return activeBlockCount(this.host, sessionId);
    }

    getLoadHeader(sessionId: string): { requests: number; nextBlockId: number; activeBlockCount: number; mappedRefCount: number } | null {
        return getLoadHeader(this.host, sessionId);
    }

    getMetadataJson(sessionId: string): string | null {
        return getMetadataJson(this.host, sessionId);
    }

    getColdBlobs(sessionId: string): Record<string, string> | null {
        return getColdBlobs(this.host, sessionId);
    }

    /** Wave 4.3: offload heavy SQLite maintenance (`incremental_vacuum`,
     *  `optimize`, `analyze`, `wal_checkpoint`, `quick_check`, `integrity_check`,
     *  `cold_blob_split`, `full_vacuum`) to a low-priority Worker thread.
     *  RED LINE #4: refuses writable tasks on a read-only UnifiedStore handle. */
    runMaintenanceInWorker(opts: SqliteMaintenanceOptions): Promise<SqliteMaintenanceResult> {
        if (this.host.state.readOnly && !areReadOnlyMaintenanceTasks(opts.tasks)) {
            return Promise.resolve({
                ok: false,
                aborted: false,
                dbPath: this.host.state.dbPath,
                steps: [],
                totalBusyRetries: 0,
                durationMs: 0,
                error: "[storage] refused writable maintenance task on read-only UnifiedStore handle (RED LINE #4)",
            });
        }
        return runSqliteMaintenanceInWorker(this.host.state.dbPath, opts);
    }

    getOrphansJson(sessionId: string): string | null {
        return getOrphansJson(this.host, sessionId);
    }

    prefetchBlock(sessionId: string, blockId: string, signal: AbortSignal): Promise<boolean> {
        return prefetchBlock(this.host, sessionId, blockId, signal);
    }

    getBlockSnapshot(sessionId: string, blockId: string) {
        return getBlockSnapshot(this.host, sessionId, blockId);
    }

    getBlockContents(sessionId: string, opts: { limit: number; offset?: number }): Pick<BlockRow, "blockId" | "summary" | "one">[] {
        return getBlockContents(this.host, sessionId, opts);
    }

    getSessionRow(sessionId: string): SessionRow | null {
        return getSessionRow(this.host, sessionId);
    }

    liveRowCount(sessionId: string): number {
        return liveRowCount(this.host, sessionId);
    }

    lastLiveSeq(sessionId: string): number | null {
        return lastLiveSeq(this.host, sessionId);
    }

    seqByRaw(sessionId: string): Map<string, number> {
        return seqByRaw(this.host, sessionId);
    }

    cloneSessionRows(parentId: string, childId: string, throughSeq: number, initial?: IngestSessionInput): boolean {
        return cloneSessionRows(this.host, parentId, childId, throughSeq, initial);
    }

    messageIdRows(sessionId: string): { seq: number; msgId: string; ts: number | null }[] {
        return messageIdRows(this.host, sessionId);
    }

    uncoveredRows(sessionId: string, intervals: readonly [number, number][]): (MessageRow & { contentHash: string })[] {
        return uncoveredRows(this.host, sessionId, intervals);
    }

    getMessages(sessionId: string, opts?: { includeRetired?: boolean; seqs?: readonly number[]; fromSeqExclusive?: number }): (MessageRow & { contentHash: string; retiredAt: number | null })[] {
        return getMessages(this.host, sessionId, opts);
    }

    mediaRefCount(bytes: string): number {
        return mediaRefCount(this.host, bytes);
    }

    getBlocks(sessionId: string, opts?: { limit: number; offset?: number }): (BlockRow & { summaryHash: string; oneHash: string | null })[] {
        return getBlocks(this.host, sessionId, opts);
    }

    getDeadRefs(sessionId: string): { ord: number; ref: string; refNum: number; recordedAt: number }[] {
        return getDeadRefs(this.host, sessionId);
    }

    getRefs(sessionId: string): RefRow[] {
        return getRefs(this.host, sessionId);
    }

    getCcr(sessionId: string): MessageContentStore | null {
        return getCcr(this.host, sessionId);
    }

    getCcrEntries(sessionId: string): CcrEntryRow[] {
        return getCcrEntries(this.host, sessionId);
    }
}
