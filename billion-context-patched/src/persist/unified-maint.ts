import { existsSync, readdirSync, statSync } from "node:fs";
import * as path from "node:path";
const { join } = path;
import { unlinkWithRetrySync } from "../fs-retry.js";
import {
    resolveArchiveAfterDays,
    fileStorageUnified,
    fileStorageJsonWriter,
    fileStorageArchiveAfterDays,
    fileStorageWalJournalSizeLimit,
} from "../knobs.js";
import { abortAndDrainBackupWorkers, abortBackupWorkersSync, runVacuumBackupInWorker } from "../storage/backup-worker.js";
import { abortMaintenanceWorkersSync, drainSqliteMaintenanceWorkers } from "../storage/maint-worker.js";
import { recordBackupOutcome } from "../storage/runtime-status.js";
import { UnifiedShadow, hadIntegrityQuickCheckFailure } from "../storage/shadow.js";
import {
    verifySqliteBackupQuickCheck,
    type GcPlan,
    type SessionStorageStats,
    type SqliteMaintenanceOptions,
    type SqliteMaintenanceResult,
    type SqliteMaintenanceTask,
    type StorageCompactResult,
    type StorageContentStats,
    type StorageDiskSummary,
    type StorageFastDiskSummary,
    type UnifiedGcCandidate,
} from "../storage/store.js";
import {
    SHADOW_REOPEN_COOLDOWN_MS,
    getShadowReopenCooldownMsOverride,
    type PersistHost,
} from "./types.js";

const activeBackupPromises = new WeakMap<PersistHost, Promise<unknown>>();

/** #3901/#3463: run the unified-store GC (age-sweep archive + zero-ref
 *  collection + optional vacuum) through the live sidecar. Returns null
 *  when the unified store is unavailable (legacy-only lanes). The
 *  archive dir defaults to <sessions>/archive next to the envelopes. */
export function unifiedGc(
    host: PersistHost,
    opts: { archiveAfterDays?: number; vacuum?: "full" | "incremental"; archiveDir?: string; excludeSessionIds?: ReadonlySet<string>; onArchived?: (sessionId: string) => void } = {},
): { archived: number; contentRowsDeleted: number } | null {
    if (!host.shadow || host.shadow.stats.disabled) return null;
    if (host.backupInProgress || host.compactInProgress || host.maintenanceInProgress) {
        host.log("warn", "[persist] unified gc skipped: storage backup, compact, or maintenance is already in progress");
        return null;
    }
    try {
        const days = opts.archiveAfterDays ?? resolveArchiveAfterDays(undefined, fileStorageArchiveAfterDays());
        return host.shadow.gc({
            archiveAfterDays: days,
            archiveDir: opts.archiveDir ?? join(host.sessionsDir, "archive"),
            vacuum: opts.vacuum,
            ...(opts.excludeSessionIds ? { excludeSessionIds: opts.excludeSessionIds } : {}),
            ...(opts.onArchived ? { onArchived: opts.onArchived } : {}),
        });
    } catch (err) {
        host.log("warn", `[persist] unified gc failed: ${String(err)}`);
        return null;
    }
}

function cleanupBackupArtifacts(target: string): void {
    for (const p of [target, `${target}-wal`, `${target}-shm`]) {
        try { unlinkWithRetrySync(p); } catch { /* best-effort cleanup */ }
    }
}

function rotateDefaultBackups(backupsDir: string, target: string, keepOpt?: number): number {
    const keep = Math.max(1, typeof keepOpt === "number" && Number.isFinite(keepOpt) ? Math.floor(keepOpt) : 3);
    let pruned = 0;
    try {
        const targetResolved = path.resolve(target);
        const snapshots = readdirSync(backupsDir)
            .filter((f) => /^index-.*\.db$/.test(f))
            .map((f) => {
                const full = join(backupsDir, f);
                let mtimeMs = 0;
                try { mtimeMs = statSync(full).mtimeMs; } catch { /* skip race */ }
                return { full, name: f, mtimeMs };
            })
            .sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
        for (const item of snapshots.slice(keep)) {
            if (path.resolve(item.full) === targetResolved) continue;
            try {
                unlinkWithRetrySync(item.full);
                pruned++;
            } catch { /* best-effort rotation */ }
        }
    } catch { /* best-effort rotation */ }
    return pruned;
}

/** #4175: online consistent snapshot of the unified store (VACUUM INTO,
 *  sqlite only). Default destination lives beside the archive dir so a
 *  backups/ tree grows in one place: sessionsDir/backups/index-<ts>.db.
 *  When using the default backups/ dir, rotates oldest snapshots beyond
 *  `keep` (default 3) while never deleting the freshly created snapshot. */
export function unifiedBackup(
    host: PersistHost,
    dst?: string,
    opts: { keep?: number } = {},
): { ok: boolean; path?: string; bytes?: number; pruned?: number; error?: string } {
    if (!host.shadow || host.shadow.stats.disabled) return { ok: false, error: "unavailable" };
    const backupsDir = join(host.sessionsDir, "backups");
    const defaultTarget = dst === undefined;
    const target = dst ?? join(backupsDir, `index-${new Date().toISOString().replace(/[:.]/g, "-")}.db`);
    const existedBefore = existsSync(target);
    try {
        const bytes = host.shadow.backupInto(target, { verify: false });
        const verdict = verifySqliteBackupQuickCheck(target);
        if (!verdict.ok) {
            if (!existedBefore) cleanupBackupArtifacts(target);
            const error = `backup failed PRAGMA quick_check(1): ${verdict.detail}`;
            host.log("warn", `[persist] unified backup rejected (${target}): ${error}`);
            return { ok: false, error };
        }
        recordBackupOutcome(target, bytes);
        const pruned = defaultTarget ? rotateDefaultBackups(backupsDir, target, opts.keep) : 0;
        host.log("info", `[persist] unified backup written: ${target} (${bytes} bytes${pruned > 0 ? `, rotated ${pruned} old backup(s)` : ""})`);
        return { ok: true, path: target, bytes, pruned };
    } catch (err) {
        if (!existedBefore && existsSync(target)) cleanupBackupArtifacts(target);
        const error = String(err);
        host.log("warn", `[persist] unified backup failed: ${error}`);
        return { ok: false, error };
    }
}

async function runUnifiedBackupAsyncUnlocked(
    host: PersistHost,
    dst?: string,
    opts: { keep?: number } = {},
): Promise<{ ok: boolean; path?: string; bytes?: number; pruned?: number; error?: string }> {
    if (!host.shadow || host.shadow.stats.disabled) return { ok: false, error: "unavailable" };
    if (host.compactAbortRequested) return { ok: false, error: "storage backup aborted: shutdown in progress" };
    const backupsDir = join(host.sessionsDir, "backups");
    const defaultTarget = dst === undefined;
    const target = dst ?? join(backupsDir, `index-${new Date().toISOString().replace(/[:.]/g, "-")}.db`);
    const existedBefore = existsSync(target);
    try {
        // Respect explicit own-property shadow.backupInto overrides in unit tests.
        const customShadowBackup = Object.prototype.hasOwnProperty.call(host.shadow, "backupInto");
        if (customShadowBackup) {
            host.shadow.backupInto(target, { verify: false });
        } else {
            await runVacuumBackupInWorker(
                join(host.sessionsDir, "index.db"),
                target,
                undefined,
                { shouldAbort: () => host.compactAbortRequested },
            );
        }
        if (host.compactAbortRequested) {
            if (!existedBefore && existsSync(target)) cleanupBackupArtifacts(target);
            return { ok: false, error: "storage backup aborted: shutdown in progress" };
        }
        const verdict = verifySqliteBackupQuickCheck(target);
        if (!verdict.ok) {
            if (!existedBefore) cleanupBackupArtifacts(target);
            const error = `backup failed PRAGMA quick_check(1): ${verdict.detail}`;
            host.log("warn", `[persist] unified backup rejected (${target}): ${error}`);
            return { ok: false, error };
        }
        const bytes = statSync(target).size;
        recordBackupOutcome(target, bytes);
        const pruned = defaultTarget ? rotateDefaultBackups(backupsDir, target, opts.keep) : 0;
        host.log("info", `[persist] unified backup written (worker): ${target} (${bytes} bytes${pruned > 0 ? `, rotated ${pruned} old backup(s)` : ""})`);
        return { ok: true, path: target, bytes, pruned };
    } catch (err) {
        if (!existedBefore && existsSync(target)) cleanupBackupArtifacts(target);
        if (host.compactAbortRequested) {
            return { ok: false, error: "storage backup aborted: shutdown in progress" };
        }
        const error = String(err);
        host.log("warn", `[persist] unified backup failed: ${error}`);
        return { ok: false, error };
    }
}

/** Async single-flight backup running `VACUUM INTO` in a background Worker
 *  thread so `/__bili/storage/backup` never blocks the proxy event loop on
 *  multi-GB databases. */
export async function unifiedBackupAsync(
    host: PersistHost,
    dst?: string,
    opts: { keep?: number } = {},
): Promise<{ ok: boolean; path?: string; bytes?: number; pruned?: number; inProgress?: boolean; error?: string }> {
    if (!host.shadow || host.shadow.stats.disabled) return { ok: false, error: "unavailable" };
    if (host.compactAbortRequested) {
        return { ok: false, error: "storage backup aborted: shutdown in progress" };
    }
    if (host.backupInProgress || host.compactInProgress || host.maintenanceInProgress) {
        return { ok: false, inProgress: true, error: "storage backup, compact, or maintenance is already in progress — please wait for the active run to finish" };
    }
    host.backupInProgress = true;
    const run = runUnifiedBackupAsyncUnlocked(host, dst, opts);
    activeBackupPromises.set(host, run);
    try {
        return await run;
    } finally {
        host.backupInProgress = false;
        if (activeBackupPromises.get(host) === run) activeBackupPromises.delete(host);
    }
}

/** #3928: read-only prediction of unifiedGc for `bili storage gc --dry-run`.
 *  Same mode gate as unifiedGc (null on legacy-only); DB-driven by design —
 *  the plan must predict what the real run does, and the real run sees only
 *  index.db. */
export function unifiedGcPlan(host: PersistHost, archiveAfterDays?: number, now?: number): GcPlan | null {
    if (!host.shadow || host.shadow.stats.disabled) return null;
    try {
        const days = archiveAfterDays ?? resolveArchiveAfterDays(undefined, fileStorageArchiveAfterDays());
        return host.shadow.gcPlan(days, now);
    } catch {
        return null;
    }
}

export function unifiedListGcCandidates(host: PersistHost, cutoffMs: number): UnifiedGcCandidate[] {
    if (!host.shadow || host.shadow.stats.disabled) return [];
    try {
        return host.shadow.listGcCandidates(cutoffMs);
    } catch {
        return [];
    }
}

export function unifiedGetGcCandidate(host: PersistHost, sessionId: string): UnifiedGcCandidate | null {
    if (!host.shadow || host.shadow.stats.disabled) return null;
    try {
        return host.shadow.getGcCandidateById(sessionId);
    } catch {
        return null;
    }
}

export function unifiedIsArchived(host: PersistHost, sessionId: string): boolean {
    if (!host.shadow || host.shadow.stats.disabled) return false;
    try {
        return host.shadow.isArchived(sessionId);
    } catch {
        return false;
    }
}

export function isWriterOff(host: PersistHost): boolean {
    return host.writerOffActive();
}

export function unifiedStorageFastDiskSummary(host: PersistHost): StorageFastDiskSummary | null {
    if (!host.shadow || host.shadow.stats.disabled) return null;
    try {
        return host.shadow.storageFastDiskSummary();
    } catch {
        return null;
    }
}

export function unifiedStorageContentStats(host: PersistHost): StorageContentStats | null {
    if (!host.shadow || host.shadow.stats.disabled) return null;
    try {
        return host.shadow.storageContentStats();
    } catch {
        return null;
    }
}

export function unifiedStorageDiskSummary(host: PersistHost): StorageDiskSummary | null {
    if (!host.shadow || host.shadow.stats.disabled) return null;
    try {
        return host.shadow.storageDiskSummary();
    } catch {
        return null;
    }
}

/** Signal any in-flight async storage compaction or low-priority SQLite
 *  maintenance worker to abort cleanly and await completion (bounded by
 *  timeoutMs) before graceful shutdown flushes and closes SQLite handles. */
export async function requestCompactAbortAndWait(host: PersistHost, timeoutMs = 5_000): Promise<void> {
    host.compactAbortRequested = true;
    const dbPath = join(host.sessionsDir, "index.db");
    abortMaintenanceWorkersSync(dbPath);
    abortBackupWorkersSync(dbPath);
    const waitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 5_000;
    const waiters: Promise<unknown>[] = [];
    if (host.compactPromise) waiters.push(host.compactPromise.then(() => undefined, () => undefined));
    if (host.maintenancePromise) waiters.push(host.maintenancePromise.then(() => undefined, () => undefined));
    const backupPromise = activeBackupPromises.get(host);
    if (backupPromise) waiters.push(backupPromise.then(() => undefined, () => undefined));
    waiters.push(drainSqliteMaintenanceWorkers({ dbPath, abort: true, timeoutMs: waitMs }));
    waiters.push(abortAndDrainBackupWorkers(dbPath, waitMs));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            Promise.allSettled(waiters),
            new Promise<void>((resolve) => {
                timer = setTimeout(resolve, waitMs);
                timer.unref?.();
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

const DEFAULT_PERIODIC_MAINT_TASKS: readonly SqliteMaintenanceTask[] = [
    "wal_checkpoint",
    "incremental_vacuum",
    "optimize",
];

/** Wave 4.3: run heavy SQLite maintenance (`incremental_vacuum`, `optimize`,
 *  `analyze`, `wal_checkpoint`, `quick_check`, `integrity_check`,
 *  `cold_blob_split`, `full_vacuum`) off the main event loop in a dedicated
 *  low-priority Worker thread, coordinated with backup/compact locks and
 *  graceful shutdown drain. */
export async function unifiedMaintenanceAsync(
    host: PersistHost,
    opts: Partial<Omit<SqliteMaintenanceOptions, "shouldAbort">> = {},
): Promise<{
    ok: boolean;
    aborted?: boolean;
    inProgress?: boolean;
    conflictPid?: number;
    result?: SqliteMaintenanceResult;
    error?: string;
}> {
    if (!host.shadow || host.shadow.stats.disabled) return { ok: false, error: "unavailable" };
    if (host.compactAbortRequested) {
        return { ok: false, aborted: true, error: "storage maintenance aborted: shutdown in progress" };
    }
    if (host.maintenanceInProgress || host.compactInProgress || host.backupInProgress) {
        return { ok: false, inProgress: true, error: "storage maintenance, backup, or compact is already in progress" };
    }
    const tasks = opts.tasks && opts.tasks.length > 0 ? opts.tasks : DEFAULT_PERIODIC_MAINT_TASKS;
    if (tasks.includes("full_vacuum")) {
        const writer = host.unifiedActiveWriter();
        if (writer !== null) {
            return {
                ok: false,
                conflictPid: writer,
                error: `another process (pid ${writer}) is actively writing index.db — full_vacuum requires exclusive access`,
            };
        }
    }
    host.maintenanceInProgress = true;
    const run = (async () => {
        try {
            const allowTruncateCheckpoint =
                opts.allowTruncateCheckpoint ?? (tasks.includes("full_vacuum") && host.unifiedActiveWriter() === null);
            const result = await host.shadow!.runMaintenanceInWorker({
                ...opts,
                tasks,
                allowTruncateCheckpoint,
                shouldAbort: () => host.compactAbortRequested,
            });
            if (!result) return { ok: false, error: "unified store unavailable mid-call" };
            return {
                ok: result.ok,
                ...(result.aborted ? { aborted: true } : {}),
                result,
                ...(result.error ? { error: result.error } : {}),
            };
        } catch (err) {
            return { ok: false, error: String(err) };
        }
    })();
    host.maintenancePromise = run;
    try {
        return await run;
    } finally {
        host.maintenanceInProgress = false;
        if (host.maintenancePromise === run) host.maintenancePromise = null;
    }
}

/** Losslessly compact legacy uncompressed content + inline block summary blobs,
 *  ALWAYS taking a consistent online backup first. Refuses if another compact
 *  is already running in-process, if backup fails, or if another live process
 *  holds the DB write lock during a full VACUUM. */
export function unifiedCompact(
    host: PersistHost,
    opts: { vacuum?: "full" | "incremental" | "none"; batchSize?: number; keepBackups?: number } = {},
): {
    ok: boolean;
    backupPath?: string;
    backupBytes?: number;
    result?: StorageCompactResult;
    conflictPid?: number;
    inProgress?: boolean;
    error?: string;
} {
    if (!host.shadow || host.shadow.stats.disabled) return { ok: false, error: "unavailable" };
    if (host.backupInProgress || host.compactInProgress || host.maintenanceInProgress) {
        return { ok: false, inProgress: true, error: "storage backup, compact, or maintenance is already in progress — please wait for the active run to finish" };
    }
    const vacuum = opts.vacuum ?? "none";
    if (vacuum === "full") {
        const writer = host.unifiedActiveWriter();
        if (writer !== null) {
            return {
                ok: false,
                conflictPid: writer,
                error: `another process (pid ${writer}) is actively writing index.db — full VACUUM holds the exclusive write lock; stop the other process first or use vacuum="incremental"`,
            };
        }
    }
    host.compactInProgress = true;
    try {
        const backup = host.unifiedBackup(undefined, { keep: opts.keepBackups });
        if (!backup.ok) {
            return { ok: false, error: `pre-compact backup failed (aborted safely): ${backup.error ?? "unknown error"}` };
        }
        try {
            const result = host.shadow.compactStorage({ vacuum, batchSize: opts.batchSize });
            if (!result) return { ok: false, backupPath: backup.path, backupBytes: backup.bytes, error: "unified store unavailable mid-call" };
            host.log(
                "info",
                `[persist] unified compact complete: content=${result.contentCompressed} (-${result.contentSavedBytes}B) blocks=${result.blocksCompressed} (-${result.blocksSavedBytes}B) zeroRef=${result.zeroRefDeleted}${result.egDebugDeleted ? ` egDebug=${result.egDebugDeleted}` : ""}${result.egressUsageDeleted ? ` egressUsage=${result.egressUsageDeleted}` : ""} vacuum=${result.vacuumed} (${result.bytesBefore} -> ${result.bytesAfter} bytes in ${result.durationMs}ms; backup=${backup.path ?? "-"})`,
            );
            return {
                ok: true,
                backupPath: backup.path,
                backupBytes: backup.bytes,
                result,
            };
        } catch (err) {
            const error = String(err);
            host.log("warn", `[persist] unified compact failed: ${error}`);
            const pidMatch = /\[#4612\][^\r\n]*pid\s+(\d+)/i.exec(error);
            const conflictPid = pidMatch ? Number(pidMatch[1]) : undefined;
            return { ok: false, backupPath: backup.path, backupBytes: backup.bytes, conflictPid, error };
        }
    } finally {
        host.compactInProgress = false;
    }
}

/** Event-loop-cooperative async variant of unifiedCompact with in-process
 *  reentrancy lock, shutdown abort coordination, and automatic backup
 *  rotation (used by POST /__bili/storage/compact). */
export async function unifiedCompactAsync(
    host: PersistHost,
    opts: { vacuum?: "full" | "incremental" | "none"; batchSize?: number; keepBackups?: number; canFullVacuum?: () => boolean } = {},
): Promise<{
    ok: boolean;
    backupPath?: string;
    backupBytes?: number;
    result?: StorageCompactResult;
    conflictPid?: number;
    inProgress?: boolean;
    error?: string;
}> {
    if (!host.shadow || host.shadow.stats.disabled) return { ok: false, error: "unavailable" };
    if (host.compactAbortRequested) {
        return { ok: false, error: "storage compact aborted: shutdown in progress" };
    }
    if (host.compactInProgress) {
        return { ok: false, inProgress: true, error: "storage compact is already in progress — please wait for the active run to finish" };
    }
    const vacuum = opts.vacuum ?? "none";
    if (vacuum === "full") {
        const writer = host.unifiedActiveWriter();
        if (writer !== null) {
            return {
                ok: false,
                conflictPid: writer,
                error: `another process (pid ${writer}) is actively writing index.db — full VACUUM holds the exclusive write lock; stop the other process first or use vacuum="incremental"`,
            };
        }
    }
    if (host.backupInProgress || host.maintenanceInProgress) {
        return { ok: false, inProgress: true, error: "storage backup or maintenance is already in progress — please wait for it to finish before compacting" };
    }
    host.compactInProgress = true;
    host.backupInProgress = true;
    const run = (async () => {
        let backup: { ok: boolean; path?: string; bytes?: number; pruned?: number; error?: string };
        try {
            await new Promise<void>((resolve) => setImmediate(resolve));
            if (host.compactAbortRequested) {
                return { ok: false, error: "storage compact aborted: shutdown in progress" };
            }
            backup = await runUnifiedBackupAsyncUnlocked(host, undefined, { keep: opts.keepBackups });
        } finally {
            host.backupInProgress = false;
        }
        if (host.compactAbortRequested) {
            return { ok: false, error: "storage compact aborted: shutdown in progress" };
        }
        if (!backup.ok) {
            return { ok: false, error: `pre-compact backup failed (aborted safely): ${backup.error ?? "unknown error"}` };
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (host.compactAbortRequested) {
            return {
                ok: true,
                backupPath: backup.path,
                backupBytes: backup.bytes,
                result: {
                    contentCompressed: 0,
                    contentSavedBytes: 0,
                    blocksCompressed: 0,
                    blocksSavedBytes: 0,
                    zeroRefDeleted: 0,
                    vacuumed: "none" as const,
                    aborted: true,
                    bytesBefore: 0,
                    bytesAfter: 0,
                    durationMs: 0,
                },
            };
        }
        try {
            const result = await host.shadow!.compactStorageAsync({
                vacuum,
                batchSize: opts.batchSize,
                shouldAbort: () => host.compactAbortRequested,
                canFullVacuum: opts.canFullVacuum,
            });
            if (!result) return { ok: false, backupPath: backup.path, backupBytes: backup.bytes, error: "unified store unavailable mid-call" };
            host.log(
                "info",
                `[persist] unified compact ${result.aborted ? "aborted for shutdown" : "complete"}: content=${result.contentCompressed} (-${result.contentSavedBytes}B) blocks=${result.blocksCompressed} (-${result.blocksSavedBytes}B) zeroRef=${result.zeroRefDeleted}${result.egDebugDeleted ? ` egDebug=${result.egDebugDeleted}` : ""}${result.egressUsageDeleted ? ` egressUsage=${result.egressUsageDeleted}` : ""} vacuum=${result.vacuumed} (${result.bytesBefore} -> ${result.bytesAfter} bytes in ${result.durationMs}ms; backup=${backup.path ?? "-"})`,
            );
            return {
                ok: true,
                backupPath: backup.path,
                backupBytes: backup.bytes,
                result,
            };
        } catch (err) {
            const error = String(err);
            host.log("warn", `[persist] unified compact failed: ${error}`);
            const pidMatch = /\[#4612\][^\r\n]*pid\s+(\d+)/i.exec(error);
            const conflictPid = pidMatch ? Number(pidMatch[1]) : undefined;
            return { ok: false, backupPath: backup.path, backupBytes: backup.bytes, conflictPid, error };
        }
    })();
    host.compactPromise = run;
    try {
        return await run;
    } finally {
        host.compactInProgress = false;
        if (host.compactPromise === run) host.compactPromise = null;
    }
}

/** #4612: live foreign writer on the unified db (#4175 lock discipline) —
 *  the gc full-vacuum preflight signal for the CLI/HTTP surfaces. Null when
 *  the unified store is unavailable or nobody else is provably writing. */
export function unifiedActiveWriter(host: PersistHost): number | null {
    if (!host.shadow || host.shadow.stats.disabled) return null;
    try {
        return host.shadow.activeForeignWriter();
    } catch {
        return null; // sidecar degraded mid-call: no evidence of a writer
    }
}

/** #3901/#3463: restore an archived session from its export file. */
export function unifiedRestoreArchived(host: PersistHost, sessionId: string, archiveDir?: string): { ok: boolean; reason?: string } | null {
    if (!host.shadow || host.shadow.stats.disabled) return null;
    if (host.backupInProgress || host.compactInProgress || host.maintenanceInProgress) {
        return { ok: false, reason: "storage backup, compact, or maintenance is already in progress — please wait for the active run to finish" };
    }
    try {
        return host.shadow.restoreArchived(sessionId, { archiveDir: archiveDir ?? join(host.sessionsDir, "archive") });
    } catch (err) {
        host.log("warn", `[persist] unified restore failed: ${String(err)}`);
        return null;
    }
}

/** #3928: archive one session through the live sidecar (`bili sessions
 *  archive`) — same single append-only archive log as the gc age-sweep. */
export function unifiedArchiveSession(
    host: PersistHost,
    sessionId: string,
    archiveDir?: string,
): { ok: boolean; exportPath?: string; reason?: string; contentRowsDeleted?: number } | null {
    if (!host.shadow || host.shadow.stats.disabled) return null;
    try {
        return host.shadow.archiveSession(sessionId, { archiveDir: archiveDir ?? join(host.sessionsDir, "archive") });
    } catch (err) {
        host.log("warn", `[persist] unified archive failed: ${String(err)}`);
        return null;
    }
}

/** #5312: reversible single-block archive / restore (see UnifiedStore). */
export function unifiedArchiveBlock(
    host: PersistHost,
    sessionId: string,
    blockId: string,
    archiveDir?: string,
): { ok: boolean; exportPath?: string; reason?: string; contentRowsDeleted?: number } | null {
    if (!host.shadow || host.shadow.stats.disabled) return null;
    try {
        return host.shadow.archiveBlock(sessionId, blockId, { archiveDir: archiveDir ?? join(host.sessionsDir, "archive") });
    } catch (err) {
        host.log("warn", `[persist] unified block archive failed: ${String(err)}`);
        return null;
    }
}

export function unifiedRestoreBlock(
    host: PersistHost,
    sessionId: string,
    blockId: string,
    archiveDir?: string,
): { ok: boolean; reason?: string } | null {
    if (!host.shadow || host.shadow.stats.disabled) return null;
    try {
        return host.shadow.restoreBlock(sessionId, blockId, { archiveDir: archiveDir ?? join(host.sessionsDir, "archive") });
    } catch (err) {
        host.log("warn", `[persist] unified block restore failed: ${String(err)}`);
        return null;
    }
}

export function liveShadow(host: PersistHost): UnifiedShadow {
    if (!host.replicasAvailable()) throw new Error("[storage] replicas require the unified store (storage.unified=shadow|full or BILI_STORAGE_UNIFIED); this instance runs legacy-only");
    return host.shadow as UnifiedShadow;
}

/** #3928: per-session index.db footprint for `bili sessions ls`. Null when
 *  the unified store is unavailable (legacy-only lanes) — sizes then
 *  degrade to the JSON-tree view. */
export function unifiedSessionStorageStats(host: PersistHost, sessionId: string): SessionStorageStats | null {
    if (!host.replicasAvailable()) return null;
    try {
        return liveShadow(host).sessionStorageStats(sessionId);
    } catch {
        return null; // sidecar degraded mid-call: sizes degrade to JSON-only
    }
}

export function unifiedVacuum(host: PersistHost, mode: "full" | "incremental" = "full"): void {
    liveShadow(host).vacuum(mode);
}

/** #5188: recover a sidecar whose FIRST synchronous open died on a
 *  transient OS error (fd exhaustion under test/CI load, momentary
 *  disk-full, a spike of EBUSY). Before this, one failure at
 *  construction time degraded the whole process for its lifetime and the
 *  fork raw-tail rebuild failed closed at replicasAvailable() (#5140's
 *  409s). Two triggers share this attempt: the save path (the natural
 *  "this store is still wanted" signal), gated by the long cooldown, and
 *  replicasAvailable() (read path), which bypasses the cooldown but paces
 *  itself on its own short interval — a read deserves a fresh availability
 *  answer. Under the 2026-10-30 owner chain MaybeOpen DOES throw for
 *  transient environment failures (that is how boot refuses), so this
 *  in-process hook catches: the never-throw save/evict contract survives,
 *  one log line per cooldown window, no sidecar until a later attempt
 *  succeeds. A proven-corrupt index (hadIntegrityQuickCheckFailure) is
 *  never retried in-process — alarm + operator hand-fix by design. */
export function tryRecoverSidecar(host: PersistHost, force = false): void {
    const args = host.syncSidecarOpen;
    if (!args || host.shadow !== undefined) return;
    if (hadIntegrityQuickCheckFailure()) return;
    const now = Date.now();
    if (!force && now < host.sidecarReopenNextAttemptAt) return;
    const cooldown = getShadowReopenCooldownMsOverride() ?? SHADOW_REOPEN_COOLDOWN_MS;
    host.sidecarReopenNextAttemptAt = now + cooldown;
    try {
        host.shadow = UnifiedShadow.maybeOpen(host.sessionsDir, process.env, args.legacyLoad, fileStorageUnified(), fileStorageWalJournalSizeLimit(), fileStorageJsonWriter(), args.backgroundIntegrity) ?? undefined;
    } catch (err) {
        // Transient refusal class re-occurred mid-process (unreachable via
        // boot — that path exits first — kept defensive per #5188):
        // record loudly once per window, keep serving from envelopes.
        // The 2026-11-21 proven-corruption refusal latches: no further
        // in-process retries, the operator fixes the files by hand.
        host.log("error", hadIntegrityQuickCheckFailure()
            ? `[storage] sidecar reopen attempt REFUSED — the index is proven corrupt (${String(err)}); no further in-process retries (2026-11-21 refusal policy; operator hand-fix or BILI_STORAGE_ALLOW_LEGACY_DEGRADE=1)`
            : `[storage] sidecar reopen attempt failed (${String(err)}) — still envelope-served; will retry next window (#5188)`);
        return;
    }
    if (host.shadow !== undefined) {
        host.log("info", "[storage] unified sidecar recovered after a transient open failure — unified surfaces resume without a restart (#5188)");
        return;
    }
}
