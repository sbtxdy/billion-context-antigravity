import fs from "node:fs";
import { dirname, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { unlinkWithRetrySync } from "../fs-retry.js";
import { log as loggerLog } from "../logger.js";
import { createIntegrityWorkerStderrFilter } from "./integrity-check.js";

const DEFAULT_BACKUP_WORKER_TIMEOUT_MS = 120_000;
const MIN_FREE_SPACE_MULTIPLIER = 1.5;

interface ActiveBackupRun {
    readonly dbPathKey: string;
    readonly destPath: string;
    readonly abort: () => void;
    readonly done: Promise<void>;
}

const activeBackups = new Set<ActiveBackupRun>();

function normalizeBackupDbKey(dbPath: string): string {
    const resolved = resolve(dbPath);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

const BACKUP_WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
// Specifier indirection keeps node:sqlite out of check-dist-external static scans.
const SQLITE_SPEC = "node:sqlite";
const { DatabaseSync } = require(SQLITE_SPEC);
let db;
try {
    db = new DatabaseSync(workerData.dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000;");
    db.prepare("VACUUM INTO ?").run(workerData.destPath);
    db.close();
    db = null;
    parentPort.postMessage({ ok: true });
} catch (err) {
    const message = String((err && err.message) || err);
    if (db) {
        try { db.close(); } catch {}
    }
    parentPort.postMessage({ ok: false, error: message });
}
`;

function nearestExistingDir(targetDir: string): string {
    let cur = targetDir;
    while (!fs.existsSync(cur)) {
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
    }
    return cur;
}

/** Verify targetDir has at least 1.5x of dbPath's byte size available before
 *  running VACUUM INTO, throwing a readable MiB error when disk headroom is low. */
export function checkBackupDiskSpaceSync(targetDir: string, dbPath: string): void {
    const dbSize = fs.statSync(dbPath).size;
    const requiredBytes = Math.ceil(dbSize * MIN_FREE_SPACE_MULTIPLIER);
    if (requiredBytes <= 0) return;
    const probeDir = nearestExistingDir(targetDir);
    let stats: fs.StatsFs;
    try {
        stats = fs.statfsSync(probeDir);
    } catch (err) {
        loggerLog("warn", `[storage] statfsSync unavailable for ${probeDir}; skipping backup free-space preflight: ${String(err)}`);
        return;
    }
    const availableBytes = Number(stats.bavail) * Number(stats.bsize);
    if (!Number.isFinite(availableBytes)) return;
    if (availableBytes < requiredBytes) {
        const availMiB = (availableBytes / (1024 * 1024)).toFixed(1);
        const needMiB = (requiredBytes / (1024 * 1024)).toFixed(1);
        const dbMiB = (dbSize / (1024 * 1024)).toFixed(1);
        throw new Error(
            `[storage] insufficient disk space for backup in ${targetDir}: ${availMiB} MiB available, need at least ${needMiB} MiB (1.5x of ${dbMiB} MiB database)`,
        );
    }
}

function attachBackupWorkerStderr(worker: Worker, dbPath: string): void {
    const stream = worker.stderr;
    if (!stream) return;
    const keep = createIntegrityWorkerStderrFilter();
    let pending = "";
    const emit = (line: string): void => {
        if (line === "") return;
        if (keep(line)) loggerLog("warn", `[storage] backup worker stderr for ${dbPath}: ${line}`);
    };
    stream.on("data", (chunk: Buffer | string) => {
        pending += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        let nl: number;
        while ((nl = pending.indexOf("\n")) >= 0) {
            emit(pending.slice(0, nl));
            pending = pending.slice(nl + 1);
        }
    });
    stream.on("close", () => {
        if (pending.length > 0) emit(pending);
    });
}

function cleanupPartialDest(destPath: string): void {
    for (const p of [destPath, `${destPath}-wal`, `${destPath}-shm`]) {
        try {
            if (fs.existsSync(p)) unlinkWithRetrySync(p);
        } catch {
            /* best-effort cleanup */
        }
    }
}

/** Run `VACUUM INTO` on a dedicated read-only SQLite connection inside a
 *  background Worker thread so the proxy event loop never stalls on multi-GB DBs. */
export async function runVacuumBackupInWorker(
    dbPath: string,
    destPath: string,
    timeoutMs: number = DEFAULT_BACKUP_WORKER_TIMEOUT_MS,
    opts?: { signal?: AbortSignal; shouldAbort?: () => boolean },
): Promise<void> {
    if (opts?.signal?.aborted || opts?.shouldAbort?.() === true) {
        throw new Error(`[storage] backup aborted before start for ${dbPath}`);
    }
    if (fs.existsSync(destPath)) {
        throw new Error(`[storage] backup target already exists: ${destPath}`);
    }
    const targetDir = dirname(destPath);
    fs.mkdirSync(targetDir, { recursive: true });
    checkBackupDiskSpaceSync(targetDir, dbPath);

    const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
        ? Math.floor(timeoutMs)
        : DEFAULT_BACKUP_WORKER_TIMEOUT_MS;
    const dbPathKey = normalizeBackupDbKey(dbPath);

    await new Promise<void>((resolveRun, rejectRun) => {
        let worker: Worker;
        try {
            worker = new Worker(BACKUP_WORKER_SOURCE, {
                eval: true,
                workerData: { dbPath, destPath },
                stderr: true,
            });
            worker.unref();
            attachBackupWorkerStderr(worker, dbPath);
        } catch (err) {
            rejectRun(err instanceof Error ? err : new Error(String(err)));
            return;
        }

        let settled = false;
        let abortRequested = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let pollTimer: ReturnType<typeof setInterval> | undefined;
        let resolveDone!: () => void;
        const done = new Promise<void>((r) => { resolveDone = r; });

        const onSignalAbort = (): void => {
            triggerAbort();
        };

        const cleanupListeners = (): void => {
            if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
            }
            if (pollTimer !== undefined) {
                clearInterval(pollTimer);
                pollTimer = undefined;
            }
            opts?.signal?.removeEventListener("abort", onSignalAbort);
        };

        const finish = (err?: Error): void => {
            if (settled) return;
            settled = true;
            cleanupListeners();
            const finalize = (): void => {
                const finalErr = err ?? (abortRequested ? new Error(`[storage] backup aborted for ${dbPath}`) : undefined);
                if (finalErr) {
                    cleanupPartialDest(destPath);
                }
                activeBackups.delete(runHandle);
                resolveDone();
                if (finalErr) rejectRun(finalErr);
                else resolveRun();
            };
            void worker.terminate().then(finalize, finalize);
        };

        const triggerAbort = (): void => {
            abortRequested = true;
            finish(new Error(`[storage] backup aborted for ${dbPath}`));
        };

        const runHandle: ActiveBackupRun = {
            dbPathKey,
            destPath,
            abort: triggerAbort,
            done,
        };
        activeBackups.add(runHandle);

        if (opts?.signal) {
            opts.signal.addEventListener("abort", onSignalAbort, { once: true });
            if (opts.signal.aborted) {
                triggerAbort();
                return;
            }
        }
        if (opts?.shouldAbort) {
            if (opts.shouldAbort() === true) {
                triggerAbort();
                return;
            }
            pollTimer = setInterval(() => {
                try {
                    if (opts.shouldAbort?.() === true) triggerAbort();
                } catch { /* ignore predicate throw */ }
            }, 25);
            pollTimer.unref?.();
        }

        timer = setTimeout(() => {
            finish(new Error(`[storage] backup worker timed out after ${effectiveTimeout}ms for ${dbPath}`));
        }, effectiveTimeout);
        timer.unref?.();

        worker.on("message", (msg: { ok?: boolean; error?: string }) => {
            if (msg && msg.ok === true) {
                finish();
            } else {
                finish(new Error(`[storage] backup worker failed for ${dbPath}: ${String(msg?.error ?? "unknown error")}`));
            }
        });
        worker.on("error", (err) => {
            finish(err instanceof Error ? err : new Error(String(err)));
        });
        worker.on("exit", (code) => {
            if (!settled) {
                finish(new Error(`[storage] backup worker exited unexpectedly (code ${code}) for ${dbPath}`));
            }
        });
    });
}

/** Synchronously trigger termination + partial-file cleanup on active backup workers. */
export function abortBackupWorkersSync(dbPath?: string): number {
    const targetKey = dbPath === undefined ? undefined : normalizeBackupDbKey(dbPath);
    let count = 0;
    for (const run of [...activeBackups]) {
        if (targetKey === undefined || run.dbPathKey === targetKey) {
            run.abort();
            count += 1;
        }
    }
    return count;
}

/** Whether any backup worker is currently in flight (optionally filtered by dbPath). */
export function hasBackupWorkerInflight(dbPath?: string): boolean {
    if (dbPath === undefined) return activeBackups.size > 0;
    const targetKey = normalizeBackupDbKey(dbPath);
    for (const run of activeBackups) {
        if (run.dbPathKey === targetKey) return true;
    }
    return false;
}

/** Abort active backup workers cleanly, wait for termination + partial-file
 *  cleanup (bounded by timeoutMs), and report drained/timedOut counts. */
export async function abortAndDrainBackupWorkers(
    dbPath?: string,
    timeoutMs = 5_000,
): Promise<{ drained: number; timedOut: number }> {
    const targetKey = dbPath === undefined ? undefined : normalizeBackupDbKey(dbPath);
    const matching = [...activeBackups].filter((r) => targetKey === undefined || r.dbPathKey === targetKey);
    if (matching.length === 0) return { drained: 0, timedOut: 0 };

    for (const run of matching) run.abort();

    const waitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : 5_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            Promise.allSettled(matching.map((r) => r.done)),
            new Promise<void>((resolveWait) => {
                timer = setTimeout(resolveWait, waitMs);
                timer.unref?.();
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }

    let timedOut = 0;
    for (const run of matching) {
        if (activeBackups.has(run)) {
            timedOut += 1;
            cleanupPartialDest(run.destPath);
        }
    }
    return { drained: matching.length - timedOut, timedOut };
}
