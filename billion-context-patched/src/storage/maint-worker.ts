/**
 * Wave 4.3: Low-priority Worker thread for heavy SQLite maintenance.
 *
 * Offloads blocking maintenance operations (`incremental_vacuum`, `full_vacuum`,
 * `optimize`, `analyze`, `wal_checkpoint`, `quick_check`, `integrity_check`,
 * `cold_blob_split`) onto a dedicated `node:worker_threads` worker using the
 * same self-contained `eval: true` pattern as `backup-worker.ts` and
 * `integrity-check.ts`, so worker resolution works identically in `tsx` dev/test
 * runs AND single-file bundled `dist/index.js` without external file paths.
 *
 * Key guarantees:
 * - Zero event-loop stall on the main proxy thread.
 * - Windows EBUSY / SQLITE_BUSY retry tolerance with `PRAGMA busy_timeout` and
 *   bounded exponential backoff (`Atomics.wait` on a shared cancellation cell).
 * - Immediate cooperative cancellation + handle close on graceful shutdown via
 *   `SharedArrayBuffer` wakeup (plus bounded `worker.terminate()` fallback).
 * - Read-only checks (`quick_check`, `integrity_check`) open `index.db` with
 *   `{ readOnly: true }` (RED LINE #4).
 */

import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { log as loggerLog } from "../logger.js";
import { createIntegrityWorkerStderrFilter } from "./integrity-check.js";
import { MAINT_WORKER_SOURCE } from "./maint-worker-source.js";

export type SqliteMaintenanceTask =
    | "incremental_vacuum"
    | "full_vacuum"
    | "optimize"
    | "analyze"
    | "wal_checkpoint"
    | "quick_check"
    | "integrity_check"
    | "cold_blob_split"
    | "content_stats";

export interface SqliteMaintenanceStepResult {
    task: SqliteMaintenanceTask;
    ok: boolean;
    skipped?: boolean;
    skippedReason?: string;
    aborted?: boolean;
    busyRetries: number;
    durationMs: number;
    detail?: string;
    stats?: Record<string, number>;
    error?: string;
}

export interface SqliteMaintenanceResult {
    ok: boolean;
    aborted: boolean;
    dbPath: string;
    steps: SqliteMaintenanceStepResult[];
    totalBusyRetries: number;
    durationMs: number;
    error?: string;
}

export interface SqliteMaintenanceOptions {
    tasks: readonly SqliteMaintenanceTask[];
    /** Per-statement SQLite busy_timeout inside the worker (default 5000 ms). */
    busyTimeoutMs?: number;
    /** Max outer retries per step on SQLITE_BUSY / Windows EBUSY (default 5). */
    maxBusyRetries?: number;
    /** Base exponential backoff delay on BUSY retries (default 50 ms). */
    retryBaseDelayMs?: number;
    /** Pages reclaimed per incremental_vacuum chunk (default 256). */
    incrementalVacuumPages?: number;
    /** Max incremental_vacuum chunks per run (default 8). */
    incrementalVacuumMaxChunks?: number;
    /** PRAGMA analysis_limit cap for optimize/analyze (default 400). */
    analysisLimit?: number;
    /** Allow TRUNCATE checkpoint after full_vacuum (false under foreign peers). */
    allowTruncateCheckpoint?: boolean;
    /** Cooperative low-priority pause between steps/chunks (default 15 ms). */
    stepYieldMs?: number;
    /** Optional AbortSignal for cooperative shutdown/cancellation. */
    signal?: AbortSignal;
    /** Optional synchronous abort predicate polled while the worker runs. */
    shouldAbort?: () => boolean;
}

interface ActiveMaintRun {
    readonly dbPathKey: string;
    readonly cancel: () => void;
    readonly terminate: () => Promise<void>;
    readonly done: Promise<void>;
}

const READ_ONLY_TASKS: ReadonlySet<SqliteMaintenanceTask> = new Set([
    "quick_check",
    "integrity_check",
    "content_stats",
]);

/** Whether every requested maintenance task is strictly read-only. */
export function areReadOnlyMaintenanceTasks(tasks: readonly SqliteMaintenanceTask[]): boolean {
    return tasks.every((t) => READ_ONLY_TASKS.has(t));
}

function normalizeDbPathKey(dbPath: string): string {
    const resolved = path.resolve(dbPath);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isUnsupportedWorkerDbPath(dbPath: string): boolean {
    const trimmed = typeof dbPath === "string" ? dbPath.trim() : "";
    if (!trimmed) return true;
    const lower = trimmed.toLowerCase();
    return lower === ":memory:" || lower.startsWith("file::memory:");
}

const activeRuns = new Set<ActiveMaintRun>();

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
    if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
    return Math.max(min, Math.min(max, Math.floor(value)));
}

/** Run heavy SQLite maintenance tasks off the main event loop in a dedicated
 *  low-priority Worker thread with Windows EBUSY / SQLITE_BUSY tolerance and
 *  cooperative SharedArrayBuffer cancellation. */
export function runSqliteMaintenanceInWorker(
    dbPath: string,
    opts: SqliteMaintenanceOptions,
): Promise<SqliteMaintenanceResult> {
    const started = Date.now();
    const tasks = [...opts.tasks];
    if (isUnsupportedWorkerDbPath(dbPath)) {
        return Promise.resolve({
            ok: false,
            aborted: false,
            dbPath,
            steps: [],
            totalBusyRetries: 0,
            durationMs: 0,
            error: "[storage] maintenance worker requires a file-backed SQLite dbPath (cannot target empty or :memory:)",
        });
    }
    if (tasks.length === 0) {
        return Promise.resolve({
            ok: true,
            aborted: false,
            dbPath,
            steps: [],
            totalBusyRetries: 0,
            durationMs: 0,
        });
    }
    if (opts.signal?.aborted || opts.shouldAbort?.() === true) {
        return Promise.resolve({
            ok: false,
            aborted: true,
            dbPath,
            steps: [],
            totalBusyRetries: 0,
            durationMs: 0,
        });
    }

    const dbPathKey = normalizeDbPathKey(dbPath);
    const readOnly = areReadOnlyMaintenanceTasks(tasks);
    const cancelSab = new SharedArrayBuffer(4);
    const cancelView = new Int32Array(cancelSab);

    const workerData = {
        dbPath,
        tasks,
        readOnly,
        cancelSab,
        busyTimeoutMs: clampInt(opts.busyTimeoutMs, 5_000, 10, 60_000),
        maxBusyRetries: clampInt(opts.maxBusyRetries, 5, 0, 20),
        retryBaseDelayMs: clampInt(opts.retryBaseDelayMs, 50, 5, 2_000),
        incrementalVacuumPages: clampInt(opts.incrementalVacuumPages, 256, 1, 16_384),
        incrementalVacuumMaxChunks: clampInt(opts.incrementalVacuumMaxChunks, 8, 1, 128),
        analysisLimit: clampInt(opts.analysisLimit, 400, 100, 10_000),
        allowTruncateCheckpoint: opts.allowTruncateCheckpoint === true,
        stepYieldMs: clampInt(opts.stepYieldMs, 15, 0, 2_000),
    };

    return new Promise<SqliteMaintenanceResult>((resolve) => {
        let settled = false;
        let resolvedResult: SqliteMaintenanceResult | null = null;
        let pollTimer: ReturnType<typeof setInterval> | null = null;
        let resolveDone!: () => void;
        const done = new Promise<void>((r) => { resolveDone = r; });

        const worker = new Worker(MAINT_WORKER_SOURCE, {
            eval: true,
            workerData,
            stderr: true,
        });
        worker.unref();

        if (worker.stderr) {
            const keep = createIntegrityWorkerStderrFilter();
            let pending = "";
            const emit = (line: string): void => {
                if (line === "") return;
                if (keep(line)) loggerLog("warn", `[storage] maintenance worker stderr: ${line}`);
            };
            worker.stderr.on("data", (chunk: Buffer | string) => {
                pending += typeof chunk === "string" ? chunk : chunk.toString("utf8");
                let nl: number;
                while ((nl = pending.indexOf("\n")) >= 0) {
                    emit(pending.slice(0, nl));
                    pending = pending.slice(nl + 1);
                }
            });
            worker.stderr.on("close", () => {
                if (pending.length > 0) emit(pending);
            });
        }

        const triggerCancel = (): void => {
            if (Atomics.compareExchange(cancelView, 0, 0, 1) === 0) {
                Atomics.notify(cancelView, 0);
            }
        };

        const runHandle: ActiveMaintRun = {
            dbPathKey,
            cancel: triggerCancel,
            terminate: async () => {
                triggerCancel();
                try {
                    await worker.terminate();
                } catch { /* already exited */ }
            },
            done,
        };
        activeRuns.add(runHandle);

        const cleanupListeners = (): void => {
            if (pollTimer !== null) {
                clearInterval(pollTimer);
                pollTimer = null;
            }
            if (opts.signal) {
                opts.signal.removeEventListener("abort", triggerCancel);
            }
        };

        const finish = (result: SqliteMaintenanceResult): void => {
            if (settled) return;
            settled = true;
            cleanupListeners();
            activeRuns.delete(runHandle);
            resolveDone();
            resolve(result);
        };

        if (opts.signal) {
            opts.signal.addEventListener("abort", triggerCancel, { once: true });
            if (opts.signal.aborted) triggerCancel();
        }
        if (opts.shouldAbort) {
            pollTimer = setInterval(() => {
                try {
                    if (opts.shouldAbort?.() === true) triggerCancel();
                } catch { /* ignore predicate throw */ }
            }, 25);
            pollTimer.unref();
        }

        worker.on("message", (msg: SqliteMaintenanceResult) => {
            resolvedResult = msg;
        });

        worker.on("error", (err) => {
            const aborted = Atomics.load(cancelView, 0) !== 0;
            finish(
                resolvedResult ?? {
                    ok: false,
                    aborted,
                    dbPath,
                    steps: [],
                    totalBusyRetries: 0,
                    durationMs: Date.now() - started,
                    error: String(err instanceof Error ? err.message : err),
                },
            );
        });

        worker.on("exit", (code) => {
            if (resolvedResult !== null) {
                finish(resolvedResult);
                return;
            }
            const aborted = Atomics.load(cancelView, 0) !== 0;
            finish({
                ok: false,
                aborted,
                dbPath,
                steps: [],
                totalBusyRetries: 0,
                durationMs: Date.now() - started,
                ...(aborted ? {} : { error: `maintenance worker exited with code ${code}` }),
            });
        });
    });
}

/** Synchronously signal cancellation to active maintenance workers (wakes
 *  Atomics.wait immediately so DB handles close promptly on shutdown). */
export function abortMaintenanceWorkersSync(dbPath?: string): number {
    const targetKey = dbPath === undefined ? undefined : normalizeDbPathKey(dbPath);
    let count = 0;
    for (const run of activeRuns) {
        if (targetKey === undefined || run.dbPathKey === targetKey) {
            run.cancel();
            count += 1;
        }
    }
    return count;
}

/** Whether any maintenance worker is currently running (optionally filtered by dbPath). */
export function hasMaintenanceWorkerInflight(dbPath?: string): boolean {
    if (dbPath === undefined) return activeRuns.size > 0;
    const targetKey = normalizeDbPathKey(dbPath);
    for (const run of activeRuns) {
        if (run.dbPathKey === targetKey) return true;
    }
    return false;
}

/** Gracefully drain active maintenance workers on shutdown (or test cleanup).
 *  By default signals cooperative abort first so SQLite finishes its current
 *  statement and closes its DB handle cleanly, falling back to worker.terminate()
 *  only if the bounded timeout expires. */
export async function drainSqliteMaintenanceWorkers(opts?: {
    dbPath?: string;
    abort?: boolean;
    timeoutMs?: number;
}): Promise<{ drained: number; timedOut: number }> {
    const targetKey = opts?.dbPath === undefined ? undefined : normalizeDbPathKey(opts.dbPath);
    const matching = [...activeRuns].filter((r) => targetKey === undefined || r.dbPathKey === targetKey);
    if (matching.length === 0) return { drained: 0, timedOut: 0 };

    if (opts?.abort !== false) {
        for (const run of matching) run.cancel();
    }

    const timeoutMs = clampInt(opts?.timeoutMs, 5_000, 10, 60_000);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            Promise.allSettled(matching.map((r) => r.done)),
            new Promise<void>((resolve) => {
                timer = setTimeout(resolve, timeoutMs);
                timer.unref?.();
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }

    let timedOut = 0;
    const stillRunning = matching.filter((r) => activeRuns.has(r));
    if (stillRunning.length > 0) {
        timedOut = stillRunning.length;
        await Promise.allSettled(stillRunning.map((r) => r.terminate()));
    }
    return { drained: matching.length - timedOut, timedOut };
}
