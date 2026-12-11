// #5757 review fix: unified-store flushes await sqlite; a wedged volume must
// not hold a graceful exit (or a restart hand-over) hostage forever. The
// pre-migration world flushed to files synchronously and always returned.
// The in-memory view plus whatever landed already is the documented fallback
// on timeout (next boot re-hydrates).
//
// Kept as a leaf module (imports only ./logger.js) so server.ts can share it
// across the die/crash/busy-port/shutdown flush paths without widening its
// static import graph. It was originally split out of upstream restart.ts,
// which this edition no longer ships (auto-update/auto-restart removed).
import { log } from "./logger.js";

export const EXIT_FLUSH_DEADLINE_MS = 5000;

/**
 * Await `op` but never longer than EXIT_FLUSH_DEADLINE_MS. On deadline the
 * warning fires and we proceed anyway (the caller is about to call
 * process.exit() / spawn the replacement); an `op` rejection is logged the
 * same way. The timer is unref'd so it never holds the loop open.
 */
export function withExitDeadline(label: string, op: Promise<unknown>): Promise<void> {
    return new Promise<void>((resolve) => {
        let settled = false;
        const t = setTimeout(() => {
            if (settled) return;
            settled = true;
            log("warn", `[exit-flush] ${label} still pending after ${EXIT_FLUSH_DEADLINE_MS}ms — proceeding`);
            resolve();
        }, EXIT_FLUSH_DEADLINE_MS);
        t.unref?.();
        void Promise.resolve(op)
            .catch((err) => log("warn", `[exit-flush] ${label} failed: ${err instanceof Error ? err.message : String(err)}`))
            .then(() => {
                if (settled) return;
                settled = true;
                clearTimeout(t);
                resolve();
            });
    });
}
