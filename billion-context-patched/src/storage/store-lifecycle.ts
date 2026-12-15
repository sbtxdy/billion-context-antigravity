import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { unlinkWithRetrySync } from "../fs-retry.js";
import { log as loggerLog } from "../logger.js";
import { listInstances, type RegistryEntry } from "../instance.js";
import { checkBackupDiskSpaceSync } from "./backup-worker.js";
import { abortMaintenanceWorkersSync } from "./maint-worker.js";
import { openSqliteDatabase, type SqliteDatabase, type SqliteEngineName, type SqliteEngineSource } from "./driver.js";
import { migrateSchema, storagePragmas, WAL_JOURNAL_SIZE_LIMIT } from "./schema.js";
import { recordBackupOutcome, recordIntegrityOutcome, recordSecondProcessOwner } from "./runtime-status.js";
import {
    backgroundIntegrityInflightForTests,
    integrityModeFor,
    noteIntegrityCheckRun,
    scheduleBackgroundIntegrityCheck,
    writeIntegrityCache,
} from "./integrity-check.js";
import { sqliteCorruptionDetail } from "./sqlite-errors.js";
import { StorageIntegrityError, type StoreHost } from "./store-types.js";
import {
    dbFileIsAlreadyWal,
    findLiveForeignWriterPid,
    processAlive,
    readLockPid,
    verifySqliteBackupQuickCheck,
} from "./store-codec.js";
import type { UnifiedStore } from "./store.js";

export function openUnifiedStore(
    path: string,
    engine: SqliteEngineName | undefined,
    opts: { walJournalSizeLimitBytes?: number; backgroundIntegrity?: boolean; readOnly?: boolean } | undefined,
    createStore: (
        db: SqliteDatabase,
        engine: SqliteEngineName,
        engineSource: SqliteEngineSource,
        lockPath: string | null,
        peerLockPath: string | null,
        foreignLockHolder: { pid: number } | null,
        dbPath: string,
        readOnly: boolean,
    ) => UnifiedStore,
): UnifiedStore {
    if (opts?.readOnly === true) {
        // RED LINE #4: strictly read-only inspection open — zero DDL, zero
        // migrations, zero lockfile / .chk / WAL / journal writes.
        const { db, engine: used, source } = openSqliteDatabase(path, engine, { readOnly: true });
        try {
            db.exec("PRAGMA busy_timeout = 5000");
            db.exec("PRAGMA query_only = ON");
        } catch (err) {
            try { db.close(); } catch { /* ignore */ }
            throw err;
        }
        return createStore(db, used, source, null, null, null, path, true);
    }
    mkdirSync(dirname(path), { recursive: true });
    const { db, engine: used, source } = openSqliteDatabase(path, engine);
    // The pre-migration quick_check below runs BEFORE the storagePragmas
    // loop installs the connection's busy handler — on a bare handle the
    // first statement throws raw SQLITE_BUSY the instant a concurrent
    // writer holds the lock. That is a real, reachable shape, not a lab
    // artifact: the launcher kills its proxy fire-and-forget on exit
    // (stopProxy is a bare SIGTERM, no wait-for-exit), so the NEXT launch's
    // opener routinely starts while the previous instance is still
    // draining its graceful flush against the SAME shared sessions dir
    // (one index.db per machine is the supported topology, #5082). The
    // e2e #2195 gate hit exactly this: the fresh proxy parked on the
    // startup-failure page ("database is locked") and the launcher burned
    // its 60 s health budget on a child whose only problem was a missing
    // busy handler. busy_timeout is a connection-level pragma that never
    // touches the file, so it is safe to install before the corruption
    // classification below; storagePragmas reapplies the same value
    // idempotently for the remaining opens.
    db.exec("PRAGMA busy_timeout = 5000");
    // #4175/#4609: integrity self-check, verdict-cached and size-gated.
    // An unchanged file set (index.db + -wal stats + schema version) skips
    // the rescan; a small store checks synchronously BEFORE migrations (a
    // corrupt file must never be migrated against — #4175's premise,
    // preserved wherever it is cheap); a large store checks in the
    // background post-open (#4609: a 14 GB quick_check costs ~260 s and
    // the 60 s native spawn budget killed the child mid-scan). A proven
    // failure throws StorageIntegrityError as an INTERNAL signal — the
    // shadow layer alarms loudly and starts WITHOUT the index (files left
    // exactly in place; owner chain 2026-10-30 final form). Only PASS
    // verdicts are cached (rescan skip); FAILs are never persisted, so a
    // stale FAIL left behind by an older version is treated as a miss and
    // re-scanned fresh. BILI_STORAGE_QUICK_CHECK=0 opts out of all
    // of it (no check, no cache IO).
    // #7156 review: read the ownership lock BEFORE any ok verdict is
    // cached (the claim below at #4175 happens AFTER the integrity block
    // and would overwrite this evidence). A live foreign holder means the
    // file may change outside this process's writes while our scan runs —
    // an ok verdict stamped in that window poisons every later boot
    // (cache hit skips the rescan; the incident's .chk ok at 19:19:23 was
    // written by exactly such a scan while the wedged predecessor was
    // still writing). Fail-open like the #4175 block: unreadable means
    // "no evidence".
    const foreignLockPidAtBoot: number | null = findLiveForeignWriterPid(path, process.pid);
    let bootVerdictFresh = false; // this lifetime actually scanned ok (sync or background)
    const mode = integrityModeFor(path);
    if (mode.kind === "cached-ok") {
        recordIntegrityOutcome(path, true, 0, "verdict cache hit (file set unchanged since the last check)");
    } else if (mode.kind === "sync") {
        noteIntegrityCheckRun();
        const started = Date.now();
        let verdict: string;
        try {
            const rows = db.prepare("PRAGMA quick_check").all() as Array<{ quick_check?: unknown }>;
            verdict = rows.map((row) => String(row.quick_check ?? "")).join(" ").trim();
        } catch (err) {
            // Corrupt header (NOTADB) throws from the statement itself, so
            // the verdict branch never runs: close the handle we opened
            // before rethrowing — the #2771 fallback tells operators to
            // MOVE the file aside by hand (backed up first), and Windows
            // refuses to move a file this process still holds (EBUSY,
            // #4347 probe).
            // #5108/#4816: corruption-shaped THROWS (truncated file, garbage
            // header, broken overflow chain) must become StorageIntegrityError
            // like the verdict-row path does — the raw rethrow escaped the
            // shadow's integrity guard (#4175) and left the corrupt set in
            // place forever. Transient shapes (BUSY/IOERR/CANTOPEN) stay raw:
            // quarantining a locked-but-healthy index would be the bug.
            // #8167: same shared-topology rule as close() — a normal close
            // of a connection whose WAL may be shared can unlink the peer's
            // -wal/-shm; PRIVATE path closes normally (Windows EBUSY, #4347),
            // SHARED path stays open until process exit.
            recordIntegrityOutcome(path, false, Date.now() - started, String(err).slice(0, 400));
            try { db.close(); } catch { /* ignore */ }
            const detail = sqliteCorruptionDetail(err);
            if (detail !== null) {
                // 2026-10-30 owner policy (final form): this FRESH in-boot
                // finding throws to the shadow layer, which alarms and
                // starts WITHOUT the index — files untouched, nothing
                // cached as a boot-blocker; the next start re-scans and
                // decides from fresh evidence.
                throw new StorageIntegrityError(path, detail.slice(0, 400));
            }
            throw err;
        }
        const durationMs = Date.now() - started;
        recordIntegrityOutcome(path, verdict === "ok", durationMs, verdict === "ok" ? undefined : verdict.slice(0, 400));
        if (verdict !== "ok") {
            // Same policy as the throwing-scan branch above: throw the typed
            // signal (shadow layer alarms + starts without the index),
            // persist nothing — every future boot rechecks with its own
            // live scan.
            // Release the just-opened local handle so Windows does not hold
            // EBUSY on a corrupt store; normal close() keeps #8167 shared rule.
            try { db.close(); } catch { /* ignore */ }
            throw new StorageIntegrityError(path, verdict.slice(0, 400));
        }
        // #7156 review: never cache an ok verdict stamped while a live
        // foreign writer holds the lock — same reasoning as the boot-time
        // pre-read above; the next boot re-scans fresh instead of trusting
        // a scan that raced a second writer.
        if (foreignLockPidAtBoot === null) {
            writeIntegrityCache(path, true);
        } else {
            loggerLog("info", `[storage] quick_check passed for ${path}, but live foreign writer pid ${foreignLockPidAtBoot} holds ${path}.lock — NOT caching the ok verdict (the file may change outside this process's writes); the next boot re-scans fresh (#7156)`);
        }
        bootVerdictFresh = true;
    }
    // #4175: second-process-on-the-same-db detection. A live foreign pid
    // is surfaced (web wire + banner) as INFORMATIONAL ONLY. #5082: sharing
    // one index.db is the SUPPORTED topology — SQLite WAL is multi-process
    // safe on a local filesystem and the machine-global sessions dir is
    // deliberately shared — so coexistence with a live foreign writer never
    // blocks startup, whatever lane the foreign pid maps to (or none:
    // inline lanes never register). Owner decision 2026-10-31: the former
    // #5046/B refuse-to-start policy for risky double-write shapes was
    // withdrawn — no lane condition blocks anymore. The real hazard, two
    // instances writing the SAME session, has its own per-session alarm
    // (the #3923 split-brain contest). A dead pid means a stale lock:
    // take it over. #8167: a LIVE foreign pid means the first writer owns
    // the file — record it as our holder but do NOT overwrite it.
    const lockPath = `${path}.lock`;
    let peerLockPath: string | null = null;
    let foreignLockHolder: { pid: number } | null = null;
    let stampLock = true;
    let wrotePrimaryLock = false;
    let wrotePeerLock = false;
    const noteForeignWriter = (pid: number): { pid: number } => {
        // When stale entries share the pid (restarted instance),
        // the newest startedAt is the live one.
        const peer = listInstances()
            .filter((e) => e.pid === pid)
            .reduce<RegistryEntry | undefined>((best, e) => (best === undefined || (e.startedAt ?? 0) > (best.startedAt ?? 0) ? e : best), undefined);
        // #5091/#5082 (owner decision 2026-10-31): reporting is
        // INFORMATIONAL for every live foreign holder — whatever
        // its lane identity (same lane, cross-lane, or unregistered
        // inline/pre-#5046 marker). SQLite WAL multi-process open
        // is safe on a local disk; the real hazard (two instances
        // writing the SAME session) alarms separately (split-brain
        // contest).
        const peerOf = peer !== undefined ? ` (lane ${peer.lane ?? "?"}, instance ${peer.instanceId.slice(0, 8)})` : "";
        loggerLog("info", `[storage] process pid ${pid}${peerOf} is also using ${path} — multiple instances sharing one sessions dir is the supported topology (#5082/#3923); two instances walking the SAME session alarm separately (split-brain contest)`);
        recordSecondProcessOwner(pid, { lane: peer?.lane, instanceId: peer?.instanceId, benign: true });
        return { pid };
    };
    try {
        const primary = readLockPid(lockPath);
        if (primary.alive && primary.pid !== null && primary.pid !== process.pid) {
            stampLock = false;
            foreignLockHolder = noteForeignWriter(primary.pid);
            peerLockPath = `${lockPath}.${process.pid}`;
            writeFileSync(peerLockPath, JSON.stringify({ pid: process.pid, boot: Date.now() }));
            wrotePeerLock = true;
        } else {
            const livePeerPid = findLiveForeignWriterPid(path, process.pid);
            if (livePeerPid !== null) foreignLockHolder = noteForeignWriter(livePeerPid);
        }
        if (stampLock) {
            const hadOwnPrimary = primary.pid === process.pid;
            writeFileSync(lockPath, JSON.stringify({ pid: process.pid, boot: Date.now() }));
            if (!hadOwnPrimary) wrotePrimaryLock = true;
        }
    } catch (err) {
        loggerLog("warn", `[storage] lockfile discipline skipped for ${path}: ${String(err)}`);
    }
    try {
        const requestedLimit = opts?.walJournalSizeLimitBytes ?? WAL_JOURNAL_SIZE_LIMIT;
        const limit = requestedLimit > 0 && foreignLockHolder !== null ? 0 : requestedLimit;
        if (requestedLimit > 0 && foreignLockHolder !== null) {
            loggerLog(
                "warn",
                `[storage] walJournalSizeLimitBytes=${requestedLimit} bypassed for ${path}: live foreign writer pid ${foreignLockHolder.pid} active (#7674/#7156)`,
            );
        }
        for (const pragma of storagePragmas(limit)) {
            if (pragma === "PRAGMA journal_mode = WAL") {
                // The #2195 trap: `PRAGMA journal_mode` needs exclusive
                // access and BYPASSES the connection's busy handler — it
                // throws raw SQLITE_BUSY instantly while a peer holds a
                // write transaction (repro: holder BEGIN IMMEDIATE +
                // insert, fresh handle with busy_timeout=5000 installed →
                // journal_mode throws at 0 ms, quick_check is fine).
                // That peer is the normal one: stopProxy is fire-and-
                // forget, so the previous proxy may still be draining its
                // final flush on this same machine-global file when the
                // next launch opens it (#5082). Two cases:
                if (dbFileIsAlreadyWal(path)) {
                    // The store is ALREADY WAL (created WAL, never
                    // switched back) — skipping the pragma is a strict
                    // no-op and saves the exclusive acquisition entirely.
                    continue;
                }
                try {
                    db.exec(pragma);
                } catch (err) {
                    const msg = String((err as { message?: unknown })?.message ?? err);
                    if (!msg.includes("SQLITE_BUSY") && !msg.includes("database is locked")) throw err;
                    // The file is still in its legacy journal mode and a
                    // peer holds the write transaction, so the switch
                    // cannot run right now. #5082 owner decision
                    // 2026-10-31: a live foreign writer never blocks
                    // startup — defer the switch to the next open (the
                    // previous open already moved the file to WAL in the
                    // normal case) and continue in the current journal
                    // mode, which is safe multi-process, just less
                    // concurrent.
                    loggerLog("warn", `[storage] journal_mode=WAL deferred for ${path} — a peer holds the write lock (#5082); continuing in the current journal mode, switch retries on the next open`);
                    continue;
                }
            }
            db.exec(pragma);
        }
        migrateSchema(db);
        // Probe-create status+updated_at composite index on upgraded databases
        // (new databases also get it via STORAGE_DDL_V1_CORE).
        try {
            db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_status_updated ON sessions(status, updated_at)");
        } catch {
            /* best-effort on restricted/corrupt schemas */
        }
    } catch (err) {
        // The handle we just opened must not leak when the file turns out
        // to be corrupt: the #2771 fallback tells operators to MOVE the
        // file aside by hand (backed up first) to reset the index — and
        // Windows refuses to move a file a live process still holds open.
        // Close, then rethrow — the shadow layer alarms and starts WITHOUT
        // the index (files left exactly in place; no cache writes at all).
        // #5108/#4816: large stores (> sync threshold) skip the pre-migration
        // scan, so a corruption can surface HERE first — classify it the same
        // way instead of letting an unexplained raw driver error out.
        // Release the handle opened during this failed open() regardless of
        // sharedTopology so Windows EBUSY does not block recovery.
        try { db.close(); } catch { /* ignore */ }
        if (wrotePeerLock && peerLockPath !== null) {
            try { unlinkWithRetrySync(peerLockPath); } catch { /* best-effort */ }
        }
        if (wrotePrimaryLock && readLockPid(lockPath).pid === process.pid) {
            try { unlinkWithRetrySync(lockPath); } catch { /* best-effort */ }
        }
        const detail = sqliteCorruptionDetail(err);
        if (detail !== null) throw new StorageIntegrityError(path, detail.slice(0, 400));
        throw err;
    }
    const store = createStore(db, used, source, lockPath, peerLockPath, foreignLockHolder, path, false);
    if (foreignLockHolder !== null) store.noteForeignWriterSeen(foreignLockHolder.pid);
    if (bootVerdictFresh) store.noteIntegrityOk();
    // #3250: converge the frames an unclean exit left behind (SIGKILL /
    // power loss never reaches close()). Moving committed frames into the
    // main db now shortens the NEXT crash's recovery replay. Isolated from
    // the open contract above on purpose: under a multi-process shared
    // directory (#2671) a checkpoint can come back busy while a foreign
    // connection is mid-transaction — that must log, not fail the open;
    // the periodic and close-time passes retry. #7674: PASSIVE, not
    // TRUNCATE — a TRUNCATE reclaim fetches the WAL file and its -shm
    // index out from under live peers; a peer holding a stale view of
    // that index then writes into reclaimed offsets, the #7156 damage
    // shape (pages double-allocated, "2nd reference to page", index
    // pages corrupting before table pages). PASSIVE moves every frame it
    // can without touching the file: same replay shortening, no floor
    // reclaim. The file stays at its historical high-water mark
    // (bounded; shrink on demand with ?vacuum=full or an explicit
    // storage.walJournalSizeLimitBytes).
    try {
        db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
    } catch (err) {
        loggerLog("warn", `[storage] WAL checkpoint on open failed for ${path}: ${String(err)}`);
    }
    // #4609: a large store's cache-miss check runs post-open on a second
    // read-only connection — open() returns immediately; the verdict
    // lands in runtime-status as an ALARM ONLY (2026-10-30 owner policy:
    // a running store's background verdict never refuses future boots —
    // each next boot re-scans fresh; no automatic file moves, #4175).
    // #7156 review: the completion-side ok cache write is gated on the
    // same foreign-writer evidence as the close-time refresh — the
    // incident's .chk ok was written by THIS path (background quick_check
    // started 19:19:02 while the wedged predecessor was still writing).
    if (mode.kind === "async" && opts?.backgroundIntegrity !== false) scheduleBackgroundIntegrityCheck(
        path,
        (ok) => { if (ok) store.noteIntegrityOk(); },
        () => store.activeForeignWriter(),
        (pid) => store.noteForeignWriterSeen(pid),
    );
    return store;
}

/** #4609: mark this instance's file set as verified by a scan that ran IN
 * THIS LIFETIME (sync or background ok) so a clean close refreshes the
 * verdict cache onto the post-checkpoint stats. A boot-time cached ok
 * does NOT call this — see the field comment for why re-stamping an
 * unverified verdict would perpetuate a poisoned cache. */
export function noteIntegrityOk(host: StoreHost): void {
    host.state.lastIntegrityOk = true;
}

/** #7156 review: a live foreign writer was proven present at some point
 * in this lifetime — suppress every ok-verdict cache write from here on
 * (the file moved outside this process's verified writes; the next boot
 * re-scans fresh). Idempotent; the first sighting logs. */
export function noteForeignWriterSeen(host: StoreHost, pid: number): void {
    if (host.state.sawForeignWriter) return;
    host.state.sawForeignWriter = true;
    loggerLog("info", `[storage] live foreign writer pid ${pid} observed in this lifetime — the ${host.state.dbPath} verdict cache will not be refreshed by this process; the next boot re-scans fresh (#7156)`);
}

/** Keep paged reads on one generation without taking the writer lock. */
export function readSnapshot<T>(host: StoreHost, read: () => T): T {
    return host.db.readTransaction(read);
}

export function closeUnifiedStore(host: StoreHost): void {
    abortMaintenanceWorkersSync(host.state.dbPath);
    if (host.state.pendingWalCheckpointTimer !== null) {
        clearTimeout(host.state.pendingWalCheckpointTimer);
        host.state.pendingWalCheckpointTimer = null;
    }
    host.state.webSummaryCache.clear();
    host.state.webSummaryDataVersion = null;
    host.state.ingestDataVersion = null;
    host.state.stateFieldCache.clear();
    host.state.coldBlobCache.clear();
    host.state.hasColdBlobsTable = null;
    host.state.refsSyncMemo.clear();
    host.state.retiredCountMemo.clear();
    if (host.state.readOnly) {
        if (host.db.open) {
            host.db.close();
        }
        return;
    }
    // #3250: converge the WAL before releasing the handle so a clean exit
    // leaves nothing for the next boot's recovery to replay. Same isolation
    // as open(): a checkpoint hiccup logs and never throws — callers treat
    // close() as best-effort shutdown work.
    // #7674: PASSIVE, not TRUNCATE. The dying process's FINAL checkpoint
    // was the proven #7156 vector — the incident's old sidecar ran its
    // shutdown checkpoint while its replacement was already writing, and
    // that truncate reclaimed the WAL under a live peer. PASSIVE moves
    // every committable frame into the main db without touching the WAL
    // file: the replay tail is converged, the floor is not reclaimed from
    // under a live successor.
    // Best-effort query-planner stats refresh before closing a live writable DB.
    if (host.db.open) {
        try {
            const q = host.db.prepare("PRAGMA query_only").get() as Record<string, unknown> | undefined;
            if (!Number(q ? Object.values(q)[0] : 0)) {
                host.db.exec("PRAGMA optimize");
            }
        } catch {
            /* best-effort: never fail shutdown on optimize */
        }
    }
    try {
        host.db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
    } catch (err) {
        loggerLog("warn", `[storage] WAL checkpoint on close failed: ${String(err)}`);
    }
    if (!host.sharedTopology) {
        host.db.close();
    }
    // #4609: a clean close of a VERIFIED store refreshes the PASS memo onto
    // post-checkpoint stats so the next boot skips the rescan. FAIL verdicts
    // are alarm-only by owner policy (2026-10-30) and are never cached,
    // so there is nothing else to carry here. Deferred while a background
    // check is still in flight (its own completion writes the cache).
    // #7156: the refresh must NOT run while a live foreign writer is present.
    // lastIntegrityOk is a boot-time flag that is never invalidated, so a
    // store that booted healthy but whose file was corrupted by a concurrent
    // second writer (the #7156 dual-writer incident: the wedged predecessor
    // shut down 7s AFTER its replacement had already opened index.db) would
    // otherwise stamp a FRESH ok verdict onto the corrupted file's stats at
    // close — and every boot after that skips the rescan (cache hit) and
    // dies on the first write. A live foreign writer means the file may have
    // moved outside this process's verified writes: skip the refresh so the
    // next boot re-scans fresh. A read-only foreign opener is a safe false
    // positive (it only costs one extra rescan, never a wrong verdict).
    if (!backgroundIntegrityInflightForTests(host.state.dbPath)) {
        if (host.state.lastIntegrityOk && !host.state.sawForeignWriter) {
            const foreign = host.activeForeignWriter();
            if (foreign === null) {
                writeIntegrityCache(host.state.dbPath, true);
            } else {
                loggerLog("info", `[storage] skipping the close-time integrity-cache refresh for ${host.state.dbPath}: live foreign writer pid ${foreign} present — the file may have changed outside this process's verified writes, so the next boot re-scans fresh (#7156)`);
            }
        } else if (host.state.lastIntegrityOk && host.state.sawForeignWriter) {
            loggerLog("info", `[storage] skipping the close-time integrity-cache refresh for ${host.state.dbPath}: a live foreign writer was seen during this lifetime — the file may have changed outside this process's verified writes, so the next boot re-scans fresh (#7156)`);
        }
    }
    if (host.state.peerLockPath !== null) {
        try {
            unlinkWithRetrySync(host.state.peerLockPath);
        } catch {
            /* best-effort cleanup of own peer lock */
        }
    }
    // #4175/#8167: only a lockfile that still records US may be unlinked —
    // the file records the FIRST live writer (later openers no longer
    // overwrite it), so whoever's pid the file holds owns its lifetime.
    if (host.state.lockPath !== null) {
        try {
            const parsed = JSON.parse(readFileSync(host.state.lockPath, "utf8")) as { pid?: unknown };
            const pid = typeof parsed.pid === "number" ? parsed.pid : null;
            if (pid === process.pid) {
                unlinkWithRetrySync(host.state.lockPath);
            } else {
                loggerLog("info", `[storage] leaving ${host.state.lockPath} in place on close: it records pid ${pid}, not ours (${process.pid}) — the first live writer owns the file's lifetime (#8167)`);
            }
        } catch {
            /* best-effort: a missing or unreadable lock needs no cleanup; a stale one is taken over at next open */
        }
    }
}

/** #4175: the live foreign pid seen holding <db>.lock at open, or null. */
export function lockHolder(host: StoreHost): { pid: number } | null {
    return host.state.foreignLockHolder;
}

/** #4612: a live pid besides ours currently writing this db — checks the
 *  foreign holder captured at open, `<db>.lock`, and any `<db>.lock.<pid>`
 *  peer locks so later writers stay visible even after the first exits. */
export function activeForeignWriter(host: StoreHost): number | null {
    if (host.state.foreignLockHolder !== null && processAlive(host.state.foreignLockHolder.pid)) {
        return host.state.foreignLockHolder.pid;
    }
    return findLiveForeignWriterPid(host.state.dbPath, process.pid);
}

/**
 * #4175: online consistent snapshot via SQLite's native VACUUM INTO —
 * safe while WAL writers are active (it reads a consistent snapshot and
 * never blocks them). Refuses an existing target (atomicity discipline:
 * a backup path is produced exactly once). Runs PRAGMA quick_check(1)
 * before returning (unless verify=false for callers that run their own
 * single-pass verification). Returns the produced byte length.
 */
export function backupStoreInto(host: StoreHost, dstPath: string, opts: { verify?: boolean } = {}): number {
    if (existsSync(dstPath)) {
        throw new Error(`[storage] backup target already exists: ${dstPath}`);
    }
    const targetDir = dirname(dstPath);
    mkdirSync(targetDir, { recursive: true });
    checkBackupDiskSpaceSync(targetDir, host.state.dbPath);
    const quoted = dstPath.replace(/'/g, "''");
    host.db.exec(`VACUUM INTO '${quoted}'`);
    if (opts.verify !== false) {
        const verdict = verifySqliteBackupQuickCheck(dstPath);
        if (!verdict.ok) {
            try { unlinkWithRetrySync(dstPath); } catch { /* best-effort cleanup */ }
            try { unlinkWithRetrySync(`${dstPath}-wal`); } catch { /* best-effort cleanup */ }
            try { unlinkWithRetrySync(`${dstPath}-shm`); } catch { /* best-effort cleanup */ }
            throw new Error(`[storage] backup failed PRAGMA quick_check(1): ${verdict.detail}`);
        }
    }
    const bytes = statSync(dstPath).size;
    if (opts.verify !== false) {
        recordBackupOutcome(dstPath, bytes);
    }
    return bytes;
}

/** #3049: O(1) ownership probe for the persist stale-guard. Reads only
 *  the two monotonic counters the rollback guard compares (stats.requests,
 *  state.nextBlockId) — never the payload columns — so the guard can skip
 *  its full envelope read+parse when nothing else has committed since this
 *  process's last save. next_block_id is a dedicated column; requests is
 *  the one small stats_json parse. Null = no row yet (organic import
 *  pending / foreign id). */
export function sessionCounters(host: StoreHost, sessionId: string): { requests: number; nextBlockId: number } | null {
    const row = host.db
        .prepare("SELECT next_block_id, stats_json FROM sessions WHERE session_id = ?")
        .get(sessionId) as { next_block_id: number; stats_json: string } | undefined;
    if (!row) return null;
    try {
        const stats = JSON.parse(row.stats_json) as { requests?: unknown };
        return {
            requests: typeof stats.requests === "number" ? stats.requests : 0,
            nextBlockId: row.next_block_id,
        };
    } catch {
        return null;
    }
}
