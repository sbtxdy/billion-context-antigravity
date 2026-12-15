import { createHash } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { flatFileNameFor, type PersistedEnvelope, type StateStore } from "acp-kernel/persist";
import type { CompressionState, CoreMessage, MessageContentStore } from "acp-kernel";
import { sessionsDir, sessionsDirRelocated } from "../paths.js";
import {
    persistEnabled as knobPersistEnabled,
    persistDebounceMs as knobPersistDebounceMs,
    persistTailTokens as knobPersistTailTokens,
    effectiveJsonWriterOff as knobEffectiveJsonWriterOff,
    fileStorageUnified,
    fileStorageJsonWriter,
} from "../knobs.js";
import { log as loggerLog } from "../logger.js";
import type { BlockContent } from "../session-lazy.js";
import type { Session } from "../session.js";
import { resolveStorageMode, type StorageMode, type UnifiedShadow } from "../storage/shadow.js";
import type { LegacySessionLike } from "../storage/ingest.js";
import type { WireProtocol } from "../util.js";

export const PERSIST_VERSION = 3;
// #5188: wall-clock cooldown between sidecar reopen attempts driven by the
// SAVE path (see tryRecoverSidecar). A fixed constant — no config surface
// (#5140): 30 s of spacing bounds the retry cost while still healing an
// fd-spike-class outage within one agent turn. The READ path
// (replicasAvailable) paces itself much faster below, because a read asking
// "are replicas available?" must get a fresh answer instead of waiting for
// the next write (#5140's cold-restore snapshot 409 arrived milliseconds
// after construction, before any save could trigger a retry).
export const SHADOW_REOPEN_COOLDOWN_MS = 30_000;
export const SHADOW_REOPEN_READ_CHECK_MS = 100;
// #5188 round 3: patient-wait budget for the user-visible 409 paths
// (snapshot/fork) when the sidecar is missing after a transient first-open
// failure. The read-check slot above drives the recovery ATTEMPTS; this only
// bounds how long a request waits for that recovery before failing closed
// exactly as before. Latched-disabled never waits (nothing brings it back
// without a restart), so the wait can never mask structural breakage.
export const RECON_REPLICAS_WAIT_MS = 750;
export const RECON_REPLICAS_POLL_MS = 50;

let shadowReopenCooldownMsOverride: number | null = null;
let shadowReopenReadCheckMsOverride: number | null = null;

/** Test seam: shrink/restore the #5188 sidecar-reopen save-path cooldown (null = default).
 *  Mirrors setSqliteEnginesUnavailableForTests — always reset by the tests. */
export function setShadowReopenCooldownMsForTests(ms: number | null): void {
    shadowReopenCooldownMsOverride = ms;
}

/** Test seam: shrink/restore the #5188 read-path availability-check interval (null = default). */
export function setShadowReopenReadCheckMsForTests(ms: number | null): void {
    shadowReopenReadCheckMsOverride = ms;
}

export function getShadowReopenCooldownMsOverride(): number | null {
    return shadowReopenCooldownMsOverride;
}

export function getShadowReopenReadCheckMsOverride(): number | null {
    return shadowReopenReadCheckMsOverride;
}

/** Dotfile (invisible to the kernel's .json walk): written after the first
 *  successful #286 migration pass so later boots skip the scan entirely. */
export const MIGRATION_MARKER = ".bili-migration-286.done";

export const STALE_WARN_THROTTLE_MS = 60_000;

/** #3406: mtime slack for the ownership stamp check — the same physical write
 *  can surface slightly different mtimeMs across statSync calls on some
 *  filesystems (FUSE, coarse-grained timestamps); the landed-write stamp is
 *  taken from the file we just wrote, so a sub-ms drift must not void our own
 *  ownership. Anything at or below this epsilon is OUR write; anything newer
 *  with a size change is foreign and forces the full read. */
export const OWN_WRITE_STAMP_EPSILON_MS = 1;

/** #5219: decoded-file-count guards for the #3199 bounded-boot parse window.
 *  The window's stop condition (candidates ≥ maxSessions AND bytes ≥ maxBytes)
 *  degenerates when neither term binds: at maxSessions=0 (the sessionWarmMax()
 *  default) the count term is vacuous and the loop decoded the WHOLE corpus
 *  pre-listen before the savedAt-desc trim popped every candidate anyway;
 *  with many small files the byte budget fills one file at a time and does
 *  the same. Decoded attempts are capped — 0 when nothing survives the trim,
 *  otherwise a multiple of the warm-set size, clamped so normal corpora never
 *  hit it (the byte budget stops first there). Files past the cap stay
 *  lazy-loadable through loadSync; their alias bookkeeping lands in
 *  scanRemainderInBackground. */
export const BOOT_WINDOW_DECODES_PER_SESSION = 16;
export const BOOT_WINDOW_MIN_DECODES = 64;
export const BOOT_WINDOW_MAX_DECODES = 2048;

/** #5779: forensic retention cap for `.corrupt-<ts>` quarantine copies per base
 *  file, counting the just-created copy. The newest copy carries the forensics;
 *  older copies of the same base are redundant history of an already-fresh-
 *  started session. */
export const CORRUPT_SIBLING_CAP = 1;

// #5408: a cold-loaded view older than this on a session that has compressed
// is treated as stale (its fold state predates unseen turns). Observability
// only — the warn never changes what is served.
export const STALE_COLD_LOAD_WARN_MIN = 30;

export interface PersistedSession {
    version: number;
    savedAt: number;
    id: string;
    /** Identity / descriptive metadata (v2+). Absent on v1 files; read via the
     *  flat fallbacks below. */
    meta?: {
        protocol?: WireProtocol;
        upstreamOrigin?: string;
        label?: string;
        title?: string;
        activePack?: string;
        hostTitle?: string;
    };
    /** Cumulative usage stats (v2+). Absent on v1 files; read via the flat
     *  fallbacks below. */
    stats?: {
        requests?: number;
        tokensSaved?: number;
        inputTokens?: number;
        cachedTokens?: number;
        outputTokens?: number;
        thinkingTokens?: number;
        cacheSamples?: number;
        lastInputTokens?: number;
        lastInputTokensSource?: string;
        emergencyShrinkAt?: number;
        emergencyShrinkEstimate?: number;
        lastInputTokensOrigin?: string;
        lastInputTokensModel?: string;
        overflowArmTokens?: number;
        preflightRuns?: number;
        overflowArmCompletionReserve?: number;
        overflowArmMismatchWarned?: boolean;
        // #3450 follow-up: provider-lifetime completion proof + its scope.
        provenCompletionWall?: number;
        provenCompletionWallOrigin?: string;
        provenCompletionWallModel?: string;
        contextTokens?: number;
        contextTokensSource?: string;
        // #2129: measurement-state fields buildRecord persists via spread —
        // declared here so the on-disk schema documents what the loader must
        // restore (the five decision-grade ones below plus the in-memory-only
        // pendingFoldUsage / lastLocalTextEstimate(+Origin), which ride along
        // but are deliberately not restored — see buildSession).
        localInputEstimate?: number;
        lastUsagePayloadUpper?: number;
        lastUsageGradeTokens?: number;
        calibratedEstimate?: number;
        calibratedEstimateOrigin?: string;
        calibratedEstimateModel?: string;
        calibratedEstimateProvenance?: string;
        calibrationRing?: { origin: string; model?: string; values: number[]; provenances?: (string | undefined)[] };
        pendingFoldUsage?: boolean;
        lastLocalTextEstimate?: number;
        lastLocalTextEstimateOrigin?: string;
        retrieveCalls?: number;
        retrieveHits?: number;
        retrieveMisses?: number;
        retrieveDropped?: number;
        retrieveDelivered?: number;
        storedBytes?: number;
        storeBytesSaved?: number;
        rangeRestores?: number;
        wholeBlockRestores?: number;
        wholeBlockRestoresPreciseAvailable?: number;
        // #5303: USD spend ledger (#4899) rides along via buildRecord's spread;
        // buildSession restores it (dropping it zeroed historical spend on
        // every cold load).
        costUsd?: { input: number; cacheRead: number; cacheWrite: number; output: number };
    };
    /** Free-form escape hatch (v2+). */
    metadata?: Record<string, unknown>;
    createdAt: number;
    // Legacy flat fields (v1). Kept optional only so buildSession can read
    // older files; v2 records emit grouped meta/stats instead.
    protocol?: WireProtocol;
    upstreamOrigin?: string;
    label?: string;
    requests?: number;
    tokensSaved?: number;
    inputTokens?: number;
    cachedTokens?: number;
    outputTokens?: number;
    cacheSamples?: number;
    lastInputTokens?: number;
    contextTokens?: number;
    state: CompressionState;
    /** blockContents serialized as a plain record (Maps do not survive JSON). */
    blockContents: Record<string, BlockContent>;
    /** Latest folded-view conversation snapshot (v3+): prune() rendered
     *  summaries in place of folded ranges, then truncated to the newest
     *  BILI_PERSIST_TAIL_TOKENS tokens (#401) — the raw full history is NOT
     *  persisted (it duplicated 63% of the corpus; originals of folded
     *  ranges remain available offline via blockContents). Absent on v2
     *  files and when the tail budget is 0 — export falls back to
     *  block-only rendering. */
    messages?: CoreMessage[];
    /** True when `messages` is an already-pruned folded snapshot (see above);
     *  absent on records written before #401, whose `messages` held the raw
     *  history and must still be pruned at export time. */
    messagesFolded?: boolean;
    pluginSnapshot?: CoreMessage[];
    /** #3301: external-converter import payload (see Session.decompositionLog) —
     *  accepted on read; buildRecord deliberately does not emit it. */
    decompositionLog?: CoreMessage[];
    forkContentStore?: MessageContentStore;
}

export type Logger = (level: "info" | "warn" | "error", msg: string) => void;

export interface OwnCommitToken {
    requests: number;
    nextBlockId: number;
    builtAtMs: number;
    written?: { size: number; mtimeMs: number };
    writerOffFile?: string;
    meta?: { protocol?: string; upstreamOrigin?: string };
}

export interface DurabilityArm {
    epoch: number;
    messagesRef: CoreMessage[] | undefined;
    metadata: Record<string, unknown>;
    metadataFp: string;
    statsFp: string;
    metaFp: string;
    stateRef: CompressionState;
    stateBlocksLen: number;
    stateNextBlockId: number;
    stateNextRunId: number;
}

export interface SaveBuilderSlot {
    build: () => PersistedSession;
    rec: PersistedSession | null;
}

export interface PersistHost {
    readonly enabled: boolean;
    readonly sessionsDir: string;
    readonly store: StateStore<PersistedSession>;
    readonly log: Logger;
    readonly storageMode: StorageMode;
    readonly jsonWriterOff: boolean;
    readonly debounceMs: number;
    readonly syncSidecarOpen: { backgroundIntegrity?: boolean; legacyLoad: (rec: unknown) => LegacySessionLike | null } | null;
    readonly liveStorageStamp: "legacy" | "shadow" | "full";

    shadow: UnifiedShadow | undefined;
    sidecarReopenNextAttemptAt: number;
    sidecarReadCheckNextAttemptAt: number;
    sessionCommitListener: ((sessionId: string) => void) | undefined;
    staleGuardFullReads: number;
    boundedReads: boolean;
    diskFiles: string[];
    diskFilesSeeded: boolean;
    remainderScan: Promise<void> | null;
    tmpSeq: number;
    residentFieldsForBuild: {
        id: string;
        fields: { metadata?: Record<string, unknown>; blockContents?: Record<string, BlockContent> } | null;
    } | undefined;
    backupInProgress: boolean;
    compactInProgress: boolean;
    compactAbortRequested: boolean;
    compactPromise: Promise<unknown> | null;
    maintenanceInProgress: boolean;
    maintenancePromise: Promise<unknown> | null;

    readonly staleWarnAt: Map<string, number>;
    readonly ownCommit: Map<string, OwnCommitToken>;
    readonly legacyAliases: Map<string, { file: string; id: string; savedAt: number }>;
    readonly sourceFiles: Map<string, string>;
    readonly preoomPending: Set<string>;
    readonly forkBaseCut: Set<string>;
    readonly writerOffPending: Map<string, () => void>;
    readonly durabilityArms: Map<string, DurabilityArm>;
    readonly saveTimers: Map<string, ReturnType<typeof setTimeout>>;
    readonly saveBuilders: Map<string, SaveBuilderSlot>;
    readonly flushWaiters: Map<string, Array<(ok: boolean) => void>>;
    readonly lastSaveLanded: Map<string, boolean>;
    readonly saveWritesInFlight: Map<string, number>;
    readonly durableRevision: Map<string, number>;
    readonly committedMetaFp: Map<string, string>;
    readonly capWarnAt: Map<string, number>;

    ready(): Promise<void>;
    readRawFileWithBytes(file: string): Promise<{ value: unknown; bytes: number } | null>;
    readRawFile(file: string): Promise<unknown | null>;
    loadEnvelope(id: string, meta?: { protocol?: string; upstreamOrigin?: string }): PersistedEnvelope<PersistedSession> | null;
    loadSync(id: string, meta?: { protocol?: string; upstreamOrigin?: string }, opts?: { readOnly?: boolean }): Session | null;
    loadUnified(id: string): LegacySessionLike | null;
    loadResidentFields(
        id: string,
        meta: { protocol?: string; upstreamOrigin?: string },
        fields: { metadata?: boolean; blockContents?: boolean },
    ): { metadata?: Record<string, unknown>; blockContents?: Record<string, BlockContent> } | null;
    buildRecordForSave(session: Session, storageMode?: "legacy" | "shadow" | "full"): PersistedSession;
    maybeRestampToLedger(session: Session): void;
    consumePendingLedgerAlign(session: Session): void;
    unifiedCcrFor(id: string): MessageContentStore | null;
    contentStoreById(id: string, meta?: { protocol?: string; upstreamOrigin?: string } | null): MessageContentStore | null;
    contentStoreLanded(id: string, meta?: { protocol?: string; upstreamOrigin?: string } | null): boolean;
    saveContentStore(session: Session): boolean;
    foldResidentTail(session: Session): void;
    dropResidentBlockContents(session: Session): void;
    dropResidentMetadata(session: Session): void;
    dropResidentContentStore(session: Session): void;
    noteMetaFp(id: string, metadata: Record<string, unknown>): void;
    sweepStaleTemps(): Promise<void>;
    applyLegacyMigration(loaded: Map<string, PersistedEnvelope<PersistedSession>>): Promise<void>;
    replicasAvailable(): boolean;
    liveShadow(): UnifiedShadow;
    tryRecoverSidecar(force?: boolean): void;
    unifiedSeqByRaw(id: string): Map<string, number> | null;
    unifiedActiveWriter(): number | null;
    unifiedBackup(dst?: string, opts?: { keep?: number }): { ok: boolean; path?: string; bytes?: number; pruned?: number; error?: string };
    estimateDecodedBytes(session: Session): number;
    guardedBuild(session: Session, opts?: { requireShadowSuccess?: boolean }): () => PersistedSession;
    noteOwnCommit(id: string, committed: PersistedSession): void;
    stampOwnWrite(id: string): void;
    convergeToDisk(session: Session, disk: PersistedSession): void;
    maybeCutForkBase(session: Session): void;
    maybeCutForkBaseAsync(session: Session): Promise<void>;
    scheduleSave(session: Session): void;
    writeNow(session: Session): Promise<void>;
    flushSync(session: Session): boolean;
    runIdleSpill(session: Session): void;
    noteDurable(id: string, revisionEpoch: number | undefined): void;
    beginSaveWrite(id: string): void;
    endSaveWrite(id: string): number;
    drainFlushWaiters(sessionId: string, ok: boolean): void;
    writerOffActive(): boolean;
    forgetSessionState?(id: string): void;
}

/** Extract a short host label from an upstream origin URL, safe for a
 *  filename. Uses the full hostname (sanitized) rather than guessing the
 *  registrable domain — a public-suffix-list lookup is overkill, and the full
 *  host is unambiguous and grep-able. e.g.
 *    "https://coding.dashscope.aliyuncs.com" -> "coding.dashscope.aliyuncs.com"
 *  Falls back to a hash of the origin if parsing fails, so two distinct
 *  origins never collide. */
export function hostLabel(upstreamOrigin?: string): string {
    if (!upstreamOrigin) return "unknown";
    try {
        const host = new URL(upstreamOrigin).hostname || "unknown";
        return host.replace(/[^a-zA-Z0-9.-]/g, "-").slice(0, 48) || "unknown";
    } catch {
        return "unknown-" + createHash("sha256").update(upstreamOrigin, "utf8").digest("hex").slice(0, 6);
    }
}

/** Relative path (under the sessions dir) for a session, namespaced by
 *  protocol and upstream host so a human can tell sessions apart at a glance:
 *    anthropic/bailian_<hash>.json
 *    openai/zhipu_<hash>.json
 *    responses/comfly_<hash>.json
 *  When protocol meta is absent (e.g. a session loaded from an old file
 *  written before meta was captured), fall back to _unknown/ so it still
 *  loads — it will be rewritten with the right namespace on next persist.
 *  Deterministic from (id, protocol, upstreamOrigin), so loadAll can verify
 *  the filename matches the body and loadSync can reverse-lookup. */
export function relPathFor(id: string, protocol?: string, upstreamOrigin?: string): string {
    const proto = protocol ?? "_unknown";
    const host = protocol ? hostLabel(upstreamOrigin) + "_" : "";
    return path.join(proto, `${host}${createHash("sha256").update(id, "utf8").digest("hex").slice(0, 24)}.json`);
}

/** Durable synchronous write: open → write → fsync → close. tmp+rename alone
 *  only makes the RENAME atomic — the bytes stay in the page cache until the OS
 *  flushes them, so a power loss / kernel panic between write and rename leaves
 *  a size-correct, VDL=0 all-zero file on disk (#3157). The fsync makes the DATA
 *  durable before the caller's rename publishes the name. Mirrors the repo's
 *  existing atomicWriteConfig / credential-store idiom and the kernel
 *  StateStore.atomicWriteDurable. `mode` applies on create (as writeFileSync's
 *  mode option does). */
export function durableWriteFile(file: string, data: Buffer | string, mode?: number): void {
    const fd = openSync(file, "w", mode);
    try {
        writeFileSync(fd, data);
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }
}

/** #1097: the kernel CCR content-store envelope lives in ONE dedicated file
 *  per session, next to the session JSON (same namespace): the originals are
 *  payload bytes, not state — keeping them out of the session record preserves
 *  .json discovery and the bounded in-memory session cache (the envelope is
 *  lazily loaded per session). */
export function contentStoreRelPathFor(id: string, protocol?: string, upstreamOrigin?: string): string {
    const base = relPathFor(id, protocol, upstreamOrigin);
    return base.slice(0, -".json".length) + ".content-store.json";
}

/** #1937: true when a walked FILENAME is the canonical (or legacy flat /
 *  .fb fallback) name for record `id` — mirrors the kernel StateStore.loadAll
 *  owner check so independent directory walkers agree with loadSync about
 *  which files are addressable. Renamed files fail this check and stay
 *  invisible, exactly as they do for boot/reload. */
export function fileNameMatchesId(base: string, id: string, protocol?: string, upstreamOrigin?: string): boolean {
    const relBase = path.basename(relPathFor(id, protocol, upstreamOrigin));
    const flatBase = flatFileNameFor(id);
    if (base === relBase || base === flatBase) return true;
    if (base.endsWith(".fb.json")) {
        const canonicalBase = `${base.slice(0, -".fb.json".length)}.json`;
        return canonicalBase === relBase || canonicalBase === flatBase;
    }
    return false;
}

/** #5779: bound `.corrupt-<ts>` quarantine copies so a hot session can no
 *  longer accumulate unbounded forensic weight on disk (issue #5779: 273 ×
 *  ~0.6 GiB in one tree). Keeps at most CORRUPT_SIBLING_CAP siblings of
 *  `baseFile` in total — `keepPath` (the just-created copy) always survives
 *  even under clock skew; older ones are deleted. Best-effort: an unreadable
 *  dir or a locked file (Windows AV) skips the entry and the next quarantine
 *  retries the sweep. Returns removal counts for log lines; never throws. */
export function pruneCorruptSiblings(baseFile: string, keepPath?: string): { removed: number; locked: number } {
    const dir = path.dirname(baseFile);
    const prefix = `${path.basename(baseFile)}.corrupt-`;
    const keepName = keepPath ? path.basename(keepPath) : undefined;
    let names: string[];
    try {
        names = readdirSync(dir);
    } catch {
        return { removed: 0, locked: 0 };
    }
    const stampOf = (name: string): number => {
        const n = Number(name.slice(prefix.length));
        return Number.isFinite(n) ? n : 0;
    };
    const others = names.filter((n) => n.startsWith(prefix) && n !== keepName).sort((a, b) => stampOf(b) - stampOf(a));
    let removed = 0;
    let locked = 0;
    for (const name of others.slice(Math.max(0, CORRUPT_SIBLING_CAP - 1))) {
        try {
            unlinkSync(path.join(dir, name));
            removed++;
        } catch {
            locked++;
        }
    }
    return { removed, locked };
}

/** #5779: true when a decode failure is resource exhaustion — V8 reports both
 *  allocation families ("Array buffer allocation failed", "JavaScript heap out
 *  of memory") as RangeError. Such a file must NOT be quarantined: the bytes
 *  are fine, the process just could not afford them this round. The
 *  "Maximum call stack size exceeded" RangeError is structural pathology
 *  (genuinely pathological payload depth) and stays on the corruption side. */
export function isAllocationFailureError(error: unknown): boolean {
    return error instanceof RangeError && /allocation failed|heap out of memory/i.test(error.message);
}

export function errText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** resolveStorageMode guarded for the constructor: env parsing cannot throw
 *  (resolveStorageMode is total), so this only exists to keep the call site
 *  honest about the default when the knob is absent. */
export function resolveStorageModeSafe(): StorageMode {
    return resolveStorageModeForProcess();
}

/** Mode resolution as the running lane sees it: env tier first, then the
 *  config-file tier, then legacy (#2671). One seam so the constructor, the
 *  per-file stamp, and the status label can never disagree. */
export function resolveStorageModeForProcess(): StorageMode {
    return resolveStorageMode(process.env, fileStorageUnified());
}

/** One-line effective-storage label for status panels (#2671). Mirrors the
 *  constructor's mode resolution so a panel can never claim a mode the store
 *  didn't take. */
export function storageStatusLabel(): string {
    const mode = resolveStorageModeForProcess();
    if (mode === "legacy") return "storage: legacy (json only)";
    if (mode !== "full") return "storage: shadow (dual-write dry-run → index.db)";
    return knobEffectiveJsonWriterOff(process.env, fileStorageJsonWriter(), fileStorageUnified())
        ? "storage: sqlite (unified-only, json envelope off)"
        : "storage: full (unified-first reads, dual-write)";
}

let testRunnerStoreDir: string | undefined;

function inTestRunnerTestFile(): boolean {
    if (process.env.NODE_TEST_CONTEXT === undefined) return false;
    const entry = process.argv[1];
    if (entry === undefined) return false;
    const base = path.basename(entry);
    return base.endsWith(".test.ts") || base.endsWith(".test.mjs") || base.endsWith(".test.js") || base.endsWith(".test.cjs");
}

function ambientXdgUnderTemp(): boolean {
    const xdg = process.env.XDG_DATA_HOME;
    if (xdg === undefined || xdg === "") return false;
    const resolvedXdg = path.resolve(xdg);
    const resolvedBase = path.resolve(os.tmpdir());
    if (process.platform === "win32") {
        const lx = resolvedXdg.toLowerCase();
        const lb = resolvedBase.toLowerCase();
        return lx === lb || lx.startsWith(lb + path.sep);
    }
    return resolvedXdg === resolvedBase || resolvedXdg.startsWith(resolvedBase + path.sep);
}

function ensureTestRunnerStoreDir(): string {
    if (testRunnerStoreDir === undefined) {
        const root = mkdtempSync(path.join(os.tmpdir(), "bili-test-store-"));
        testRunnerStoreDir = path.join(root, "sessions");
        mkdirSync(testRunnerStoreDir, { recursive: true });
    }
    return testRunnerStoreDir;
}

export function defaultDir(): string {
    if (inTestRunnerTestFile() && !sessionsDirRelocated() && !ambientXdgUnderTemp()) return ensureTestRunnerStoreDir();
    return sessionsDir();
}

/** #8167 test seam: the guard's decision, for the unit truth table. */
export function _defaultDirForTest(): { guard: boolean; dir: string } {
    return { guard: inTestRunnerTestFile() && !sessionsDirRelocated() && !ambientXdgUnderTemp(), dir: defaultDir() };
}

export function defaultDebounce(): number {
    return knobPersistDebounceMs();
}

export function persistEnabled(): boolean {
    return knobPersistEnabled();
}

/** True for any temp-file name bili or the kernel leaves in the sessions tree:
 *  a `.tmp-*` prefix (kernel session-write temps AND the atomic content-store
 *  companion temps, #2674) or the legacy `<file>.tmp-enc-<pid>-<ts>` codec
 *  suffix. A process death between write and rename orphans one; any such name
 *  present at boot is stale by definition (the walk runs before this boot writes
 *  anything) and gets swept. #2674 widened this from `.tmp-enc-*` to all `.tmp-*`. */
export function isStaleTempName(name: string): boolean {
    return name.startsWith(".tmp-") || /\.tmp-enc-\d+-\d+$/.test(name);
}

/** #3931 step 3 sync twin — the lazy disk index for loadEnvelope. */
export function walkJsonFilesSync(dir: string, out: string[] = []): string[] {
    let entries;
    try {
        entries = readdirSync(dir, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walkJsonFilesSync(full, out);
        else if (e.isFile() && (isStaleTempName(e.name) || e.name.endsWith(".json"))) out.push(full);
    }
    return out;
}

export async function walkJsonFiles(dir: string): Promise<string[]> {
    const entries = await readdir(dir, { withFileTypes: true });
    const out: string[] = [];
    for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
            out.push(...(await walkJsonFiles(full)));
        } else if (e.isFile() && (isStaleTempName(e.name) || e.name.endsWith(".json"))) {
            out.push(full);
        }
    }
    return out;
}

/** Token budget for the persisted folded-view snapshot (#401). The raw full
 *  history is never persisted — prune() first replaces folded ranges with
 *  their summaries (exactly what `bili export` renders by default), then the
 *  OLDEST messages are dropped until the view fits. 0 disables message
 *  persistence entirely (block summaries + blockContents survive). */
export function persistTailTokens(): number {
    return knobPersistTailTokens();
}

export function defaultLogger(level: string, m: string): void {
    // Route through the tee logger (file + stderr) when available; fall back
    // to console.error only if the logger hasn't been configured yet (e.g.
    // during early init or tests).
    loggerLog(level, m);
}
