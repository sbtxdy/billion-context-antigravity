import fs from "node:fs";

const TRANSIENT_LOCK_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const RETRY_DELAYS_MS = [10, 20, 40, 80, 160] as const;
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));

function withWindowsLockRetrySync<T>(op: () => T, maxAttempts: number): T {
    const attempts = Math.max(1, Number.isFinite(maxAttempts) ? Math.floor(maxAttempts) : 5);
    for (let attempt = 0; ; attempt++) {
        try {
            return op();
        } catch (err) {
            const code = (err as NodeJS.ErrnoException | null)?.code;
            if (attempt + 1 >= attempts || !code || !TRANSIENT_LOCK_CODES.has(code)) {
                throw err;
            }
            const delayMs = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]!;
            Atomics.wait(SLEEP_CELL, 0, 0, delayMs);
        }
    }
}

/** Synchronous fs.renameSync with bounded Atomics.wait backoff on Windows
 *  transient lock errors (EBUSY / EPERM / EACCES, e.g. Defender / indexer scans).
 *  Non-transient errors (such as ENOENT) throw immediately. */
export function renameWithRetrySync(from: string, to: string, maxAttempts = 5): void {
    withWindowsLockRetrySync(() => fs.renameSync(from, to), maxAttempts);
}

/** Synchronous fs.unlinkSync with bounded Atomics.wait backoff on Windows
 *  transient lock errors (EBUSY / EPERM / EACCES).
 *  Non-transient errors (such as ENOENT) throw immediately. */
export function unlinkWithRetrySync(target: string, maxAttempts = 5): void {
    withWindowsLockRetrySync(() => fs.unlinkSync(target), maxAttempts);
}
