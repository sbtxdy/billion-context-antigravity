import * as path from "node:path";
import { StateStore, type PersistedEnvelope } from "acp-kernel/persist";
import type { CompressionState, MessageContentStore } from "acp-kernel";
import {
    effectiveJsonWriterOff as knobEffectiveJsonWriterOff,
    jsonWriterOffRequested as knobJsonWriterOffRequested,
    resolveJsonWriterChoice,
    fileStorageUnified,
    fileStorageJsonWriter,
    fileStorageWalJournalSizeLimit,
} from "../knobs.js";
import { recordRequestedMode } from "../storage/runtime-status.js";
import type { BlockContent } from "../session-lazy.js";
import type { Session } from "../session.js";
import { UnifiedShadow, type StorageMode } from "../storage/shadow.js";
import type { LegacySessionLike } from "../storage/ingest.js";
import type {
    GcPlan,
    MessageIdContentRow,
    MessageRefContentRow,
    MessageRow,
    SessionStorageStats,
    SessionSummaryRow,
    SqliteMaintenanceOptions,
    SqliteMaintenanceResult,
    StorageCompactResult,
    StorageContentStats,
    StorageDiskSummary,
    StorageFastDiskSummary,
    UnifiedGcCandidate,
    UnifiedStore,
    WebSummaryRow,
} from "../storage/store.js";
import {
    PERSIST_VERSION,
    RECON_REPLICAS_POLL_MS,
    RECON_REPLICAS_WAIT_MS,
    defaultDebounce,
    defaultDir,
    defaultLogger,
    relPathFor,
    resolveStorageModeSafe,
    type DurabilityArm,
    type Logger,
    type OwnCommitToken,
    type PersistedSession,
    type PersistHost,
    type SaveBuilderSlot,
} from "./types.js";
import { isValidRecord, recordToLegacyView } from "./record.js";
import {
    decodedBytesOf,
    loadSessionFromFile,
    readRawFile,
    readRawFileWithBytes,
} from "./envelope-io.js";
import {
    contentStoreById,
    contentStoreLanded,
    dropResidentBlockContents,
    dropResidentContentStore,
    dropResidentMetadata,
    foldResidentTail,
    loadContentStore,
    noteMetaFp,
    saveContentStore,
} from "./content-store.js";
import { boot, loadAll } from "./boot.js";
import {
    applyLegacyMigration,
    findSessionFiles,
    isUnifiedAuthoritative,
    migrateLegacyIds,
    removeSession,
    sweepStaleTemps,
    unifiedRemoveOnly,
} from "./migrate.js";
import {
    buildRecordForSave,
    consumePendingLedgerAlign,
    loadAsync,
    loadEnvelope,
    loadResidentFields,
    readBlockSnapshot,
    loadStateForSearch,
    loadSync,
    loadUnified,
    maybeRestampToLedger,
} from "./load.js";
import {
    isWriterOff,
    liveShadow,
    requestCompactAbortAndWait,
    tryRecoverSidecar,
    unifiedActiveWriter,
    unifiedArchiveBlock,
    unifiedArchiveSession,
    unifiedBackup,
    unifiedBackupAsync,
    unifiedCompact,
    unifiedCompactAsync,
    unifiedGc,
    unifiedGcPlan,
    unifiedGetGcCandidate,
    unifiedIsArchived,
    unifiedListGcCandidates,
    unifiedMaintenanceAsync,
    unifiedRestoreArchived,
    unifiedRestoreBlock,
    unifiedSessionStorageStats,
    unifiedStorageContentStats,
    unifiedStorageDiskSummary,
    unifiedStorageFastDiskSummary,
    unifiedVacuum,
} from "./unified-maint.js";
import {
    clearPersistedConflictEvents,
    deleteKv,
    deleteKvAsync,
    deleteSessionExt,
    getKv,
    getKvAsync,
    getSessionExt,
    listKv,
    listKvAsync,
    listSessionExt,
    lookupConversation,
    replicasAvailable,
    setKv,
    setKvAsync,
    setSessionExt,
    sidecarDownReason,
    unifiedAllMessageIds,
    unifiedCcrFor,
    unifiedCloneSessionRowsAsync,
    unifiedGetBlocks,
    unifiedLastLiveSeqAsync,
    unifiedListSessionIds,
    unifiedMessageContentByIds,
    unifiedMessageContentByRefs,
    unifiedMessageIdRows,
    unifiedMessageRows,
    unifiedRawMessages,
    unifiedReads,
    unifiedSeqByRaw,
    unifiedSessionSummaries,
    unifiedTailSeqs,
    unifiedTailViewRows,
    unifiedUncoveredRows,
    unifiedWebSummaries,
    waitForReplicas,
    webSummaryBaseline,
} from "./unified-reads.js";
import {
    convergeToDisk,
    estimateDecodedBytes,
    guardedBuild,
    ingestRowsNow,
    maybeCutForkBase,
    maybeCutForkBaseAsync,
    noteOwnCommit,
    stampOwnWrite,
} from "./stale-guard.js";
import {
    afterNextFlush,
    beginSaveWrite,
    drainFlushWaiters,
    endSaveWrite,
    flushSessionNow,
    flushSync,
    noteDurable,
    persistForkSession,
    recoverCompletedFork,
    runIdleSpill,
    scheduleSave,
    spillBetweenTurns,
    writeNow,
} from "./save.js";
import {
    cancelAll,
    cancelPendingSave,
    closeQuietly,
    closeQuietlyAsync,
    closeStorage,
    flushAll,
    forgetSessionState,
    hasPending,
    writerOffActive,
} from "./lifecycle.js";

/** Session persistence policy over the kernel StateStore mechanism. The
 *  public API predates the extraction and is kept stable for session.ts /
 *  server.ts / export.ts. Domain implementations live in acyclic `persist/*.ts`
 *  modules; `SessionStore` holds all instance fields directly and delegates
 *  through a dynamic `PersistHost` so test reflection and monkey-patches
 *  continue to intercept every cross-domain call. */
export class SessionStore {
    private static _singletonResolver: (() => SessionStore | null) | null = null;

    static _setSingletonResolver(resolver: () => SessionStore | null): void {
        SessionStore._singletonResolver = resolver;
    }

    /** #5874 P2-final: lane-facing wrapper — a missing or PARTIAL store (test
     *  stubs that answer only the accessors under test) degrades to "not
     *  flushed" instead of throwing into the lane's kernel-fail catch. */
    static async flushOrSkip(session: Session): Promise<{ ok: boolean; epoch: number | undefined }> {
        const st = SessionStore._singletonResolver?.();
        if (!st || typeof st.flushSessionNow !== "function") return { ok: false, epoch: session.revisionEpoch };
        return st.flushSessionNow(session);
    }

    private readonly syncSidecarOpen: { backgroundIntegrity?: boolean; legacyLoad: (rec: unknown) => LegacySessionLike | null } | null = null;
    private sidecarReopenNextAttemptAt = 0;
    private sidecarReadCheckNextAttemptAt = 0;

    readonly enabled: boolean;
    private readonly sessionsDir: string;
    private readonly store: StateStore<PersistedSession>;
    private readonly log: Logger;
    private readonly staleWarnAt = new Map<string, number>();
    private readonly ownCommit = new Map<string, OwnCommitToken>();
    private sessionCommitListener?: (sessionId: string) => void;
    private staleGuardFullReads = 0;
    private boundedReads = false;
    private diskFiles: string[] = [];
    private diskFilesSeeded = false;
    private readonly legacyAliases = new Map<string, { file: string; id: string; savedAt: number }>();
    private readonly sourceFiles = new Map<string, string>();
    private remainderScan: Promise<void> | null = null;
    private tmpSeq = 0;
    private readonly preoomPending = new Set<string>();
    private shadow?: UnifiedShadow;
    private residentFieldsForBuild?: {
        id: string;
        fields: { metadata?: Record<string, unknown>; blockContents?: Record<string, BlockContent> } | null;
    };
    private readonly forkBaseCut = new Set<string>();
    private readonly storageMode: StorageMode;
    private readonly jsonWriterOff: boolean;
    private readonly writerOffPending = new Map<string, () => void>();
    private readonly durabilityArms = new Map<string, DurabilityArm>();
    private readonly saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private readonly saveBuilders = new Map<string, SaveBuilderSlot>();
    private readonly flushWaiters = new Map<string, Array<(ok: boolean) => void>>();
    private readonly lastSaveLanded = new Map<string, boolean>();
    private readonly saveWritesInFlight = new Map<string, number>();
    private readonly durableRevision = new Map<string, number>();
    private readonly committedMetaFp = new Map<string, string>();
    private readonly capWarnAt = new Map<string, number>();
    private readonly debounceMs: number;
    private backupInProgress = false;
    private compactInProgress = false;
    private compactAbortRequested = false;
    private compactPromise: Promise<unknown> | null = null;
    private maintenanceInProgress = false;
    private maintenancePromise: Promise<unknown> | null = null;
    private readonly host: PersistHost;

    constructor(opts?: { dir?: string; debounceMs?: number; enabled?: boolean; log?: Logger; shadow?: UnifiedShadow; backgroundIntegrity?: boolean }) {
        const debounceMs = opts?.debounceMs ?? defaultDebounce();
        this.enabled = (opts?.enabled ?? true) && debounceMs >= 0;
        this.debounceMs = Math.max(0, debounceMs);
        this.sessionsDir = opts?.dir ?? defaultDir();
        const baseLog = opts?.log ?? defaultLogger;
        this.log = baseLog;
        const storageMode = resolveStorageModeSafe();
        this.storageMode = storageMode;
        recordRequestedMode(storageMode, false, !this.enabled);
        const jsonWriterOffChoice = resolveJsonWriterChoice(process.env, fileStorageJsonWriter());
        this.jsonWriterOff = knobEffectiveJsonWriterOff(process.env, fileStorageJsonWriter(), fileStorageUnified()) && storageMode === "full";
        if (this.jsonWriterOff && jsonWriterOffChoice === "unset") {
            baseLog("info", "[storage] json envelope writer off (pure-sqlite default — index.db is the only persistent copy; restore dual-write with storage.jsonWriter=on)");
        }
        if (knobJsonWriterOffRequested(process.env, fileStorageJsonWriter()) && !this.jsonWriterOff) {
            baseLog("warn", "[storage] storage.jsonWriter=off ignored — requires the unified full/sqlite posture (shadow/legacy keep the JSON envelope as sole source of truth)");
        }
        const legacyLoad = recordToLegacyView;
        if (opts?.shadow !== undefined) {
            this.shadow = opts.shadow;
        } else if (this.enabled) {
            this.syncSidecarOpen = { legacyLoad, backgroundIntegrity: opts?.backgroundIntegrity };
            this.shadow = UnifiedShadow.maybeOpen(this.sessionsDir, process.env, legacyLoad, fileStorageUnified(), fileStorageWalJournalSizeLimit(), fileStorageJsonWriter(), opts?.backgroundIntegrity) ?? undefined;
        } else {
            this.shadow = undefined;
        }
        this.store = new StateStore<PersistedSession>({
            dir: this.sessionsDir,
            version: PERSIST_VERSION,
            debounceMs: this.debounceMs,
            enabled: this.enabled,
            log: (level, msg) => { baseLog(level, msg); },
            relPath: (id, payload) =>
                relPathFor(id, payload.meta?.protocol ?? payload.protocol, payload.meta?.upstreamOrigin ?? payload.upstreamOrigin),
            legacy: (parsed) => (isValidRecord(parsed) ? { id: parsed.id, payload: parsed, version: parsed.version, savedAt: parsed.savedAt } : null),
            validate: (envelope) => isValidRecord(envelope.payload),
            foreignFile: (file) => path.basename(file).endsWith(".content-store.json"),
        });

        const self = this;
        this.host = {
            get enabled() { return self.enabled; },
            get sessionsDir() { return self.sessionsDir; },
            get store() { return self.store; },
            get log() { return self.log; },
            get storageMode() { return self.storageMode; },
            get jsonWriterOff() { return self.jsonWriterOff; },
            get debounceMs() { return self.debounceMs; },
            get syncSidecarOpen() { return self.syncSidecarOpen; },
            get liveStorageStamp() { return self.liveStorageStamp; },
            get shadow() { return self.shadow; },
            set shadow(v) { self.shadow = v; },
            get sidecarReopenNextAttemptAt() { return self.sidecarReopenNextAttemptAt; },
            set sidecarReopenNextAttemptAt(v) { self.sidecarReopenNextAttemptAt = v; },
            get sidecarReadCheckNextAttemptAt() { return self.sidecarReadCheckNextAttemptAt; },
            set sidecarReadCheckNextAttemptAt(v) { self.sidecarReadCheckNextAttemptAt = v; },
            get sessionCommitListener() { return self.sessionCommitListener; },
            set sessionCommitListener(v) { self.sessionCommitListener = v; },
            get staleGuardFullReads() { return self.staleGuardFullReads; },
            set staleGuardFullReads(v) { self.staleGuardFullReads = v; },
            get boundedReads() { return self.boundedReads; },
            set boundedReads(v) { self.boundedReads = v; },
            get diskFiles() { return self.diskFiles; },
            set diskFiles(v) { self.diskFiles = v; },
            get diskFilesSeeded() { return self.diskFilesSeeded; },
            set diskFilesSeeded(v) { self.diskFilesSeeded = v; },
            get remainderScan() { return self.remainderScan; },
            set remainderScan(v) { self.remainderScan = v; },
            get tmpSeq() { return self.tmpSeq; },
            set tmpSeq(v) { self.tmpSeq = v; },
            get residentFieldsForBuild() { return self.residentFieldsForBuild; },
            set residentFieldsForBuild(v) { self.residentFieldsForBuild = v; },
            get backupInProgress() { return self.backupInProgress; },
            set backupInProgress(v) { self.backupInProgress = v; },
            get compactInProgress() { return self.compactInProgress; },
            set compactInProgress(v) { self.compactInProgress = v; },
            get compactAbortRequested() { return self.compactAbortRequested; },
            set compactAbortRequested(v) { self.compactAbortRequested = v; },
            get compactPromise() { return self.compactPromise; },
            set compactPromise(v) { self.compactPromise = v; },
            get maintenanceInProgress() { return self.maintenanceInProgress; },
            set maintenanceInProgress(v) { self.maintenanceInProgress = v; },
            get maintenancePromise() { return self.maintenancePromise; },
            set maintenancePromise(v) { self.maintenancePromise = v; },
            get staleWarnAt() { return self.staleWarnAt; },
            get ownCommit() { return self.ownCommit; },
            get legacyAliases() { return self.legacyAliases; },
            get sourceFiles() { return self.sourceFiles; },
            get preoomPending() { return self.preoomPending; },
            get forkBaseCut() { return self.forkBaseCut; },
            get writerOffPending() { return self.writerOffPending; },
            get durabilityArms() { return self.durabilityArms; },
            get saveTimers() { return self.saveTimers; },
            get saveBuilders() { return self.saveBuilders; },
            get flushWaiters() { return self.flushWaiters; },
            get lastSaveLanded() { return self.lastSaveLanded; },
            get saveWritesInFlight() { return self.saveWritesInFlight; },
            get durableRevision() { return self.durableRevision; },
            get committedMetaFp() { return self.committedMetaFp; },
            get capWarnAt() { return self.capWarnAt; },

            ready: () => self.ready(),
            readRawFileWithBytes: (file) => self.readRawFileWithBytes(file),
            readRawFile: (file) => self.readRawFile(file),
            loadEnvelope: (id, meta) => self.loadEnvelope(id, meta),
            loadSync: (id, meta, o) => self.loadSync(id, meta, o),
            loadUnified: (id) => loadUnified(self.host, id),
            loadResidentFields: (id, meta, fields) => loadResidentFields(self.host, id, meta, fields),
            buildRecordForSave: (session, storageMode) => self.buildRecordForSave(session, storageMode),
            maybeRestampToLedger: (session) => self.maybeRestampToLedger(session),
            consumePendingLedgerAlign: (session) => consumePendingLedgerAlign(self.host, session),
            unifiedCcrFor: (id) => self.unifiedCcrFor(id),
            contentStoreById: (id, meta) => self.contentStoreById(id, meta),
            contentStoreLanded: (id, meta) => self.contentStoreLanded(id, meta),
            saveContentStore: (session) => saveContentStore(self.host, session),
            foldResidentTail: (session) => foldResidentTail(session),
            dropResidentBlockContents: (session) => dropResidentBlockContents(self.host, session),
            dropResidentMetadata: (session) => self.dropResidentMetadata(session),
            dropResidentContentStore: (session) => dropResidentContentStore(self.host, session),
            noteMetaFp: (id, metadata) => noteMetaFp(self.host, id, metadata),
            sweepStaleTemps: () => sweepStaleTemps(self.host),
            applyLegacyMigration: (loaded) => applyLegacyMigration(self.host, loaded),
            replicasAvailable: () => self.replicasAvailable(),
            liveShadow: () => liveShadow(self.host),
            tryRecoverSidecar: (force) => tryRecoverSidecar(self.host, force),
            unifiedSeqByRaw: (id) => self.unifiedSeqByRaw(id),
            unifiedActiveWriter: () => self.unifiedActiveWriter(),
            unifiedBackup: (dst, o) => self.unifiedBackup(dst, o),
            estimateDecodedBytes: (session) => estimateDecodedBytes(self.host, session),
            guardedBuild: (session, o) => guardedBuild(self.host, session, o),
            noteOwnCommit: (id, committed) => noteOwnCommit(self.host, id, committed),
            stampOwnWrite: (id) => stampOwnWrite(self.host, id),
            convergeToDisk: (session, disk) => self.convergeToDisk(session, disk),
            maybeCutForkBase: (session) => maybeCutForkBase(self.host, session),
            maybeCutForkBaseAsync: (session) => maybeCutForkBaseAsync(self.host, session),
            scheduleSave: (session) => self.scheduleSave(session),
            writeNow: (session) => self.writeNow(session),
            flushSync: (session) => self.flushSync(session),
            runIdleSpill: (session) => self.runIdleSpill(session),
            noteDurable: (id, revisionEpoch) => noteDurable(self.host, id, revisionEpoch),
            beginSaveWrite: (id) => beginSaveWrite(self.host, id),
            endSaveWrite: (id) => endSaveWrite(self.host, id),
            drainFlushWaiters: (sessionId, ok) => drainFlushWaiters(self.host, sessionId, ok),
            writerOffActive: () => writerOffActive(self.host),
        };
    }

    setSessionCommitListener(fn?: (sessionId: string) => void): void { this.sessionCommitListener = fn; }
    __staleGuardFullReadsForTests(): number { return this.staleGuardFullReads; }
    __ownWriteStampedForTests(id: string): boolean { return this.ownCommit.get(id)?.written !== undefined; }
    ready(): Promise<void> { return Promise.resolve(); }
    backgroundScanComplete(): Promise<void> { return this.remainderScan ?? Promise.resolve(); }
    get dir(): string { return this.sessionsDir; }

    get liveStorageStamp(): "legacy" | "shadow" | "full" {
        if (!this.enabled) return "legacy";
        if (!this.shadow || this.shadow.stats.disabled) return "legacy";
        return this.storageMode;
    }

    // Content store & lazy resident field helpers
    loadContentStore(session: Session): MessageContentStore | null { return loadContentStore(this.host, session); }
    private contentStoreById(id: string, meta?: { protocol?: string; upstreamOrigin?: string } | null): MessageContentStore | null { return contentStoreById(this.host, id, meta); }
    private contentStoreLanded(id: string, meta?: { protocol?: string; upstreamOrigin?: string } | null): boolean { return contentStoreLanded(this.host, id, meta); }
    private dropResidentMetadata(session: Session): void { dropResidentMetadata(this.host, session); }

    // Boot & migration
    async loadAll(): Promise<Map<string, Session>> { return loadAll(this.host); }
    async boot(limits?: { maxSessions: number; maxBytes: number }): Promise<Map<string, Session>> { return boot(this.host, limits); }
    async migrateLegacyIds(): Promise<void> { return migrateLegacyIds(this.host); }
    async findSessionFiles(id: string, meta?: { protocol?: string; upstreamOrigin?: string }): Promise<string[]> { return findSessionFiles(this.host, id, meta); }
    isUnifiedAuthoritative(): boolean { return isUnifiedAuthoritative(this.host); }
    unifiedRemoveOnly(id: string): boolean { return unifiedRemoveOnly(this.host, id); }
    async removeSession(id: string): Promise<{ envelopeFound: boolean; unifiedHadRows: boolean }> { return removeSession(this.host, id); }

    // Session load & record build
    private loadEnvelope(id: string, meta?: { protocol?: string; upstreamOrigin?: string }): PersistedEnvelope<PersistedSession> | null { return loadEnvelope(this.host, id, meta); }
    loadSync(id: string, meta?: { protocol?: string; upstreamOrigin?: string }, opts?: { readOnly?: boolean }): Session | null { return loadSync(this.host, id, meta, opts); }
    async loadAsync(id: string, meta?: { protocol?: string; upstreamOrigin?: string }, opts?: { readOnly?: boolean }): Promise<Session | null> { return loadAsync(this.host, id, meta, opts); }
    private maybeRestampToLedger(session: Session): void { maybeRestampToLedger(this.host, session); }
    private buildRecordForSave(session: Session, storageMode: "legacy" | "shadow" | "full" = this.liveStorageStamp): PersistedSession { return buildRecordForSave(this.host, session, storageMode); }
    loadStateForSearch(id: string): CompressionState | null { return loadStateForSearch(this.host, id); }
    /** Cold read only. Live Session maps take precedence, including unsaved edits. */
    readBlockSnapshot(id: string, blockId: string): BlockContent | undefined { return readBlockSnapshot(this.host, id, blockId); }

    // Raw file I/O
    async loadSessionFromFile(file: string, expectId?: string): Promise<Session | null> { return loadSessionFromFile(this.host, file, expectId); }
    private async readRawFileWithBytes(file: string): Promise<{ value: unknown; bytes: number } | null> { return readRawFileWithBytes(file); }
    async readRawFile(file: string): Promise<unknown | null> { return readRawFile(this.host, file); }
    async decodedBytesOf(file: string): Promise<number | null> { return decodedBytesOf(this.host, file); }

    // Unified read & extension / KV surfaces
    unifiedCcrFor(id: string): MessageContentStore | null { return unifiedCcrFor(this.host, id); }
    unifiedMessageRows(sessionId: string, msgIds: readonly string[]): { seq: number; msgId: string; content: string }[] | null { return unifiedMessageRows(this.host, sessionId, msgIds); }
    sidecarDownReason(): "sidecar-missing" | "sidecar-disabled" { return sidecarDownReason(this.host); }
    replicasAvailable(): boolean { return replicasAvailable(this.host); }
    async waitForReplicas(timeoutMs = RECON_REPLICAS_WAIT_MS, pollMs = RECON_REPLICAS_POLL_MS): Promise<boolean> { return waitForReplicas(this.host, timeoutMs, pollMs); }
    unifiedReads(): boolean { return unifiedReads(this.host); }
    unifiedSeqByRaw(id: string): Map<string, number> | null { return unifiedSeqByRaw(this.host, id); }
    unifiedLastLiveSeqAsync(id: string): Promise<number | null> { return unifiedLastLiveSeqAsync(this.host, id); }
    unifiedCloneSessionRowsAsync(parentId: string, childId: string, throughSeq: number): Promise<boolean> { return unifiedCloneSessionRowsAsync(this.host, parentId, childId, throughSeq); }
    unifiedAllMessageIds(sessionId: string): string[] | null { return unifiedAllMessageIds(this.host, sessionId); }
    unifiedGetBlocks(sessionId: string): ReturnType<UnifiedStore["getBlocks"]> | null { return unifiedGetBlocks(this.host, sessionId); }
    unifiedListSessionIds(): string[] | null { return unifiedListSessionIds(this.host); }
    unifiedRawMessages(sessionId: string, fromSeqExclusive?: number): { seq: number; content: string; ts: number | null }[] | null { return unifiedRawMessages(this.host, sessionId, fromSeqExclusive); }
    unifiedTailSeqs(sessionId: string): number[] | null { return unifiedTailSeqs(this.host, sessionId); }
    unifiedTailViewRows(sessionId: string): MessageRow[] | null { return unifiedTailViewRows(this.host, sessionId); }
    unifiedMessageContentByRefs(sessionId: string, refNums: readonly number[]): MessageRefContentRow[] | null { return unifiedMessageContentByRefs(this.host, sessionId, refNums); }
    unifiedMessageContentByIds(sessionId: string, msgIds: readonly string[]): MessageIdContentRow[] | null { return unifiedMessageContentByIds(this.host, sessionId, msgIds); }
    unifiedMessageIdRows(sessionId: string): { seq: number; msgId: string }[] | null { return unifiedMessageIdRows(this.host, sessionId); }
    unifiedUncoveredRows(sessionId: string, intervals: readonly [number, number][]): MessageRow[] | null { return unifiedUncoveredRows(this.host, sessionId, intervals); }
    unifiedSessionSummaries(): SessionSummaryRow[] | null { return unifiedSessionSummaries(this.host); }
    webSummaryBaseline(): "authoritative" | "reconcile" | null { return webSummaryBaseline(this.host); }
    unifiedWebSummaries(): WebSummaryRow[] | null { return unifiedWebSummaries(this.host); }
    lookupConversation(namespace: string, conversationId: string): string | null { return lookupConversation(this.host, namespace, conversationId); }
    setSessionExt(sessionId: string, key: string, value: unknown): void { setSessionExt(this.host, sessionId, key, value); }
    getSessionExt(sessionId: string, key: string): unknown { return getSessionExt(this.host, sessionId, key); }
    listSessionExt(sessionId: string): { key: string; value: unknown; updatedAt: number }[] { return listSessionExt(this.host, sessionId); }
    deleteSessionExt(sessionId: string, key?: string): number { return deleteSessionExt(this.host, sessionId, key); }
    setKv(namespace: string, key: string, value: unknown): void { setKv(this.host, namespace, key, value); }
    getKv(namespace: string, key: string): unknown { return getKv(this.host, namespace, key); }
    listKv(namespace?: string, keyPrefix?: string): { namespace: string; key: string; value: unknown; updatedAt: number }[] { return listKv(this.host, namespace, keyPrefix); }
    deleteKv(namespace: string, key?: string): number { return deleteKv(this.host, namespace, key); }
    clearPersistedConflictEvents(sessionId?: string): { events: number; sessions: number; found: boolean; clearedById: Record<string, number> } { return clearPersistedConflictEvents(this.host, sessionId); }
    setKvAsync(namespace: string, key: string, value: unknown): Promise<void> { return setKvAsync(this.host, namespace, key, value); }
    getKvAsync(namespace: string, key: string): Promise<unknown> { return getKvAsync(this.host, namespace, key); }
    listKvAsync(namespace?: string, keyPrefix?: string): Promise<{ namespace: string; key: string; value: unknown; updatedAt: number }[]> { return listKvAsync(this.host, namespace, keyPrefix); }
    deleteKvAsync(namespace: string, key?: string): Promise<number> { return deleteKvAsync(this.host, namespace, key); }

    // Unified maintenance & backup / compact
    unifiedGc(opts: { archiveAfterDays?: number; vacuum?: "full" | "incremental"; archiveDir?: string; excludeSessionIds?: ReadonlySet<string>; onArchived?: (sessionId: string) => void } = {}): { archived: number; contentRowsDeleted: number } | null { return unifiedGc(this.host, opts); }
    unifiedBackup(dst?: string, opts: { keep?: number } = {}): { ok: boolean; path?: string; bytes?: number; pruned?: number; error?: string } { return unifiedBackup(this.host, dst, opts); }
    async unifiedBackupAsync(dst?: string, opts: { keep?: number } = {}): Promise<{ ok: boolean; path?: string; bytes?: number; pruned?: number; inProgress?: boolean; error?: string }> { return unifiedBackupAsync(this.host, dst, opts); }
    unifiedGcPlan(archiveAfterDays?: number, now?: number): GcPlan | null { return unifiedGcPlan(this.host, archiveAfterDays, now); }
    unifiedListGcCandidates(cutoffMs: number): UnifiedGcCandidate[] { return unifiedListGcCandidates(this.host, cutoffMs); }
    unifiedGetGcCandidate(sessionId: string): UnifiedGcCandidate | null { return unifiedGetGcCandidate(this.host, sessionId); }
    unifiedIsArchived(sessionId: string): boolean { return unifiedIsArchived(this.host, sessionId); }
    isWriterOff(): boolean { return isWriterOff(this.host); }
    isStorageMaintenanceInProgress(): boolean { return this.backupInProgress || this.compactInProgress || this.maintenanceInProgress; }
    unifiedStorageFastDiskSummary(): StorageFastDiskSummary | null { return unifiedStorageFastDiskSummary(this.host); }
    unifiedStorageContentStats(): StorageContentStats | null { return unifiedStorageContentStats(this.host); }
    unifiedStorageDiskSummary(): StorageDiskSummary | null { return unifiedStorageDiskSummary(this.host); }
    async requestCompactAbortAndWait(timeoutMs = 5_000): Promise<void> { return requestCompactAbortAndWait(this.host, timeoutMs); }
    unifiedCompact(opts: { vacuum?: "full" | "incremental" | "none"; batchSize?: number; keepBackups?: number } = {}): { ok: boolean; backupPath?: string; backupBytes?: number; result?: StorageCompactResult; conflictPid?: number; inProgress?: boolean; error?: string } { return unifiedCompact(this.host, opts); }
    async unifiedCompactAsync(opts: { vacuum?: "full" | "incremental" | "none"; batchSize?: number; keepBackups?: number; canFullVacuum?: () => boolean } = {}): Promise<{ ok: boolean; backupPath?: string; backupBytes?: number; result?: StorageCompactResult; conflictPid?: number; inProgress?: boolean; error?: string }> { return unifiedCompactAsync(this.host, opts); }
    async unifiedMaintenanceAsync(opts: Partial<Omit<SqliteMaintenanceOptions, "shouldAbort">> = {}): Promise<{ ok: boolean; aborted?: boolean; inProgress?: boolean; conflictPid?: number; result?: SqliteMaintenanceResult; error?: string }> { return unifiedMaintenanceAsync(this.host, opts); }
    unifiedActiveWriter(): number | null { return unifiedActiveWriter(this.host); }
    unifiedRestoreArchived(sessionId: string, archiveDir?: string): { ok: boolean; reason?: string } | null { return unifiedRestoreArchived(this.host, sessionId, archiveDir); }
    unifiedArchiveSession(sessionId: string, archiveDir?: string): { ok: boolean; exportPath?: string; reason?: string; contentRowsDeleted?: number } | null { return unifiedArchiveSession(this.host, sessionId, archiveDir); }
    unifiedArchiveBlock(sessionId: string, blockId: string, archiveDir?: string): { ok: boolean; exportPath?: string; reason?: string; contentRowsDeleted?: number } | null { return unifiedArchiveBlock(this.host, sessionId, blockId, archiveDir); }
    unifiedRestoreBlock(sessionId: string, blockId: string, archiveDir?: string): { ok: boolean; reason?: string } | null { return unifiedRestoreBlock(this.host, sessionId, blockId, archiveDir); }
    unifiedSessionStorageStats(sessionId: string): SessionStorageStats | null { return unifiedSessionStorageStats(this.host, sessionId); }
    unifiedVacuum(mode: "full" | "incremental" = "full"): void { unifiedVacuum(this.host, mode); }

    // Stale guard, save & fork persistence
    private convergeToDisk(session: Session, disk: PersistedSession): void { convergeToDisk(this.host, session, disk); }
    ingestRowsNow(session: Session, opts?: { armSkip?: boolean }): void { ingestRowsNow(this.host, session, opts); }
    scheduleSave(session: Session): void { scheduleSave(this.host, session); }
    async afterNextFlush(sessionId: string): Promise<boolean> { return afterNextFlush(this.host, sessionId); }
    async spillBetweenTurns(session: Session): Promise<void> { return spillBetweenTurns(this.host, session); }
    private runIdleSpill(session: Session): void { runIdleSpill(this.host, session); }
    async writeNow(session: Session): Promise<void> { return writeNow(this.host, session); }
    async flushSessionNow(session: Session): Promise<{ ok: boolean; epoch: number | undefined }> { return flushSessionNow(this.host, session); }
    flushSync(session: Session): boolean { return flushSync(this.host, session); }
    async persistForkSession(parentId: string, session: Session): Promise<void> { return persistForkSession(this.host, parentId, session); }
    async recoverCompletedFork(id: string): Promise<void> { return recoverCompletedFork(this.host, id); }

    // Lifecycle & shutdown
    async flushAll(sessions: Iterable<Session> = [], opts?: { closeStorage?: boolean }): Promise<void> { return flushAll(this.host, sessions, opts); }
    closeStorage(): void { closeStorage(this.host); }
    closeQuietly(): void { closeQuietly(this.host); }
    async closeQuietlyAsync(): Promise<void> { return closeQuietlyAsync(this.host); }
    hasPending(id: string): boolean { return hasPending(this.host, id); }
    cancelPendingSave(id: string): void { cancelPendingSave(this.host, id); }
    forgetSessionState(id: string): void { forgetSessionState(this.host, id); }
    cancelAll(): void { cancelAll(this.host); }
}
