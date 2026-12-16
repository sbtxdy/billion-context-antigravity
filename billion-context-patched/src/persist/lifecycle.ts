import * as path from "node:path";
import { peekSession } from "../session-table.js";
import type { Session } from "../session.js";
import { abortAndDrainBackupWorkers, abortBackupWorkersSync } from "../storage/backup-worker.js";
import { abortMaintenanceWorkersSync, drainSqliteMaintenanceWorkers } from "../storage/maint-worker.js";
import type { PersistedSession, PersistHost } from "./types.js";
import { withPreoomSnapshot } from "./envelope-io.js";

/** #3133: run and clear armed writerOff builds now (shutdown path). */
function drainWriterOffPending(host: PersistHost): void {
    if (host.writerOffPending.size === 0) return;
    const runs = [...host.writerOffPending.values()];
    host.writerOffPending.clear();
    for (const run of runs) run();
}

/** #3406: drain the host-owned debounced saves before the kernel store's
 *  own flushAll — its timers no longer know about them. Mirrors the
 *  kernel's drain: clear timers, write each pending builder now (stamped),
 *  log failures; store.flushAll then also drains any still-in-flight chain. */
async function flushScheduledSaves(host: PersistHost): Promise<void> {
    const ids = [...host.saveTimers.keys()];
    for (const timer of host.saveTimers.values()) clearTimeout(timer);
    host.saveTimers.clear();
    const armed = new Map<string, { build: () => PersistedSession; rec: PersistedSession | null }>();
    for (const id of ids) {
        const slot = host.saveBuilders.get(id);
        if (slot) armed.set(id, slot);
        host.saveBuilders.delete(id);
    }
    await Promise.all([...armed.entries()].map(([id, slot]) => {
        host.beginSaveWrite(id);
        return withPreoomSnapshot(host, id, peekSession(id)?.meta, () => host.store.writeNow(id, slot.build)).then(() => {
            host.stampOwnWrite(id);
            if (slot.rec) host.noteMetaFp(id, slot.rec.metadata ?? {}); // #5506: shutdown flush landed
            host.lastSaveLanded.set(id, true);
        }).catch((e) => {
            host.lastSaveLanded.set(id, false);
            host.log("error", `[persist] shutdown flush failed for ${id}: ${String(e)}`);
        }).finally(() => {
            if (host.endSaveWrite(id) === 0) {
                host.drainFlushWaiters(id, host.lastSaveLanded.get(id) === true);
            }
        });
    }));
}

/** Flush all dirty content stores, then pending session writes. Called on
 *  SIGTERM/SIGINT for graceful shutdown. Content stores live outside the
 *  kernel StateStore, so retry them from the resident session list before
 *  the kernel drains its pending writes and in-flight chains. */
export async function flushAll(host: PersistHost, sessions: Iterable<Session> = [], opts?: { closeStorage?: boolean }): Promise<void> {
    // #3133: run armed writerOff builds BEFORE the sidecar closes below —
    // a stray microtask would build against a closed store and burn a
    // 3-strike disable for no reason.
    try {
        drainWriterOffPending(host);
        for (const session of sessions) host.saveContentStore(session);
        await flushScheduledSaves(host);
        await host.store.flushAll();
    } finally {
        if (opts?.closeStorage !== false) {
            host.compactAbortRequested = true;
            const dbPath = path.join(host.sessionsDir, "index.db");
            await Promise.allSettled([
                drainSqliteMaintenanceWorkers({ dbPath, abort: true, timeoutMs: 3_000 }),
                abortAndDrainBackupWorkers(dbPath, 3_000),
            ]);
            host.shadow?.close();
        }
    }
}

/** Close the unified SQLite handle after all shutdown-time kv flushes settle. */
export function closeStorage(host: PersistHost): void {
    host.compactAbortRequested = true;
    const dbPath = path.join(host.sessionsDir, "index.db");
    abortMaintenanceWorkersSync(dbPath);
    abortBackupWorkersSync(dbPath);
    host.shadow?.close();
}

/** Cancel all pending writes without flushing (e.g. for tests). */
export function cancelAll(host: PersistHost): void {
    for (const timer of host.saveTimers.values()) clearTimeout(timer);
    host.saveTimers.clear();
    host.saveBuilders.clear();
    host.store.cancelAll();
    host.writerOffPending.clear();
    for (const id of [...host.flushWaiters.keys()]) {
        if (!host.saveWritesInFlight.has(id)) {
            host.drainFlushWaiters(id, false);
        }
    }
}

/** Close the unified sidecar without flushing pending writes. Intended for
 *  short-lived stores (CLI export, one-shot loaders): cancels debounced
 *  writes first so nothing builds against a closed handle. Windows cannot
 *  delete a directory while index.db is open, so leaking the handle pins
 *  the caller's cleanup. Never throws. */
export function closeQuietly(host: PersistHost): void {
    host.compactAbortRequested = true;
    const dbPath = path.join(host.sessionsDir, "index.db");
    abortMaintenanceWorkersSync(dbPath);
    abortBackupWorkersSync(dbPath);
    cancelAll(host);
    host.shadow?.close();
}

/** Async shutdown helper that drains any in-flight SQLite maintenance & backup
 *  workers before closing the handle cleanly (prevents Windows EBUSY on file cleanup). */
export async function closeQuietlyAsync(host: PersistHost): Promise<void> {
    host.compactAbortRequested = true;
    const dbPath = path.join(host.sessionsDir, "index.db");
    await Promise.allSettled([
        drainSqliteMaintenanceWorkers({ dbPath, abort: true, timeoutMs: 3_000 }),
        abortAndDrainBackupWorkers(dbPath, 3_000),
    ]);
    closeQuietly(host);
}

/** Whether a write is currently pending (debounce timer armed or in-flight write) for an id. */
export function hasPending(host: PersistHost, id: string): boolean {
    return host.saveTimers.has(id) || host.writerOffPending.has(id) || host.saveWritesInFlight.has(id);
}

/** Phase 3 (#2960): the JSON envelope is skipped while the operator asked
 *  for index-only persistence AND the sidecar opened. Static decision:
 *  the 3-strike breaker that used to re-arm envelope writes mid-run was
 *  removed (2026-10-30 owner policy — index writes are never abandoned,
 *  so there is nothing to fall back FROM anymore). */
export function writerOffActive(host: PersistHost): boolean {
    return host.jsonWriterOff && host.shadow !== undefined;
}

/** Cancel any debounced or microtask-queued pending save for a single session
 *  without disturbing sibling sessions (e.g., before online GC or restore). */
export function cancelPendingSave(host: PersistHost, id: string): void {
    const timer = host.saveTimers.get(id);
    if (timer) clearTimeout(timer);
    host.saveTimers.delete(id);
    host.saveBuilders.delete(id);
    host.writerOffPending.delete(id);
    host.durabilityArms.delete(id);
    host.ownCommit.delete(id);
    if (!host.saveWritesInFlight.has(id)) {
        host.drainFlushWaiters(id, false);
    }
}

/** Purge long-lived per-session tracking containers on deletion, GC, or
 *  safe LRU eviction so multi-day runs do not leak unbounded Maps/Sets. */
export function forgetSessionState(host: PersistHost, id: string): void {
    const src = host.sourceFiles.get(id);
    host.staleWarnAt.delete(id);
    host.ownCommit.delete(id);
    host.sourceFiles.delete(id);
    host.preoomPending.delete(id);
    if (src) host.preoomPending.delete(src);
    host.forkBaseCut.delete(id);
    host.durableRevision.delete(id);
    host.committedMetaFp.delete(id);
    host.capWarnAt.delete(id);
    host.lastSaveLanded.delete(id);
    host.durabilityArms.delete(id);
    host.legacyAliases.delete(id);
    for (const [label, alias] of host.legacyAliases) {
        if (alias.id === id) host.legacyAliases.delete(label);
    }
}
