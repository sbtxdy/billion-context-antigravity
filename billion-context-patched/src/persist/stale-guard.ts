import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import * as path from "node:path";
import { flatFileNameFor } from "acp-kernel/persist";
import { sha256Hex } from "../storage/store.js";
import type { Session } from "../session.js";
import {
    OWN_WRITE_STAMP_EPSILON_MS,
    STALE_WARN_THROTTLE_MS,
    relPathFor,
    type PersistedSession,
    type PersistHost,
} from "./types.js";
import { buildSession, viewToRecord, withSkippedBoundedSnapshot } from "./record.js";

/** #3049: stat the envelope the way loadEnvelope would resolve it — the
 *  kernel-discovered source file first, then the canonical live paths.
 *  Null when no file exists yet (first save: the full read correctly
 *  returns null-fast via loadEnvelope's miss). */
function statEnvelope(
    host: PersistHost,
    id: string,
    meta?: { protocol?: string; upstreamOrigin?: string },
): { size: number; mtimeMs: number } | null {
    const candidates: string[] = [];
    const known = host.sourceFiles.get(id);
    if (known) candidates.push(known);
    candidates.push(
        path.join(host.sessionsDir, relPathFor(id, meta?.protocol, meta?.upstreamOrigin)),
        path.join(host.sessionsDir, relPathFor(id)),
        path.join(host.sessionsDir, flatFileNameFor(id)),
    );
    for (const file of candidates) {
        try {
            const st = statSync(file);
            return { size: st.size, mtimeMs: st.mtimeMs };
        } catch {
            // try next
        }
    }
    return null;
}

/** #5805: cheap identity of the envelope file's current state — the
 *  index-only lane's stand-in for the "written" post-write stamp. The
 *  mtime stays at full float precision (NO rounding): an untouched file
 *  re-stats to the identical value on every supported filesystem, so the
 *  comparison degrades conservatively (worst case: an extra exact read)
 *  while rounding would blind the guard to a same-size foreign rewrite
 *  landing within half a millisecond of the recorded stat (#5805). */
function envelopeFileKey(host: PersistHost, id: string, meta?: { protocol?: string; upstreamOrigin?: string }): string {
    const stat = statEnvelope(host, id, meta);
    return stat ? `${stat.size}:${stat.mtimeMs}` : "absent";
}

/** #3049/#3406 ownership fast path — proves "the disk envelope is still
 *  the record this process last committed" with three cheap signals, no
 *  payload read:
 *
 *  1. Unified row counters equal OUR last commit's counters. Every
 *     shadow/full instance sharing the directory shares index.db (#394
 *     multi-process topology), and each commit ingests before it writes
 *     the file — so a sibling's newer commit bumps the row first and this
 *     comparison fails, falling back to the exact full read.
 *  2. #3406: the token carries the stat of a write that actually LANDED
 *     ("written", stamped after the awaited write resolves — see
 *     stampOwnWrite — including host-debounced saves, whose debounce is
 *     host-owned precisely so their landing goes through the stamped
 *     writeNow path), and the envelope file still matches it BYTE-FOR-
 *     BYTE: same size, mtime not newer beyond sub-ms clock skew. Any
 *     difference means a writer that does NOT share the index (legacy-
 *     mode sibling, manual edit) touched the file after our last write,
 *     so the full read decides. An unstamped token (restore-replica seed,
 *     crash before stamping) is unproven and never takes this path — the
 *     old #3286 grace window (builtAtMs + 1.5s) mis-classified exactly
 *     those foreign writes as ours when they landed inside the window
 *     (#3406 item 2).
 *  3. The incoming counters are not behind our own commit — they cannot
 *     be, in-process (same session object, monotonic counters), but the
 *     check keeps this path self-contained; any surprise defers to the
 *     full read.
 *
 *  Residual: a foreign write landing in the microsecond gap between our
 *  awaited write resolving and the stamp's statSync can be adopted as
 *  "ours" for one cycle — vs the 1.5s window it replaces. A foreign
 *  write byte-identical to ours changes nothing observable. Crash safety
 *  is clean: a process that dies between its DB ingest and its file write
 *  leaves no stamped token here (fresh map), so the next boot always
 *  takes the full read. */
function ownershipFastPath(host: PersistHost, incoming: PersistedSession): boolean {
    const own = host.ownCommit.get(incoming.id);
    if (!own) return false;
    const shadow = host.shadow;
    if (!shadow || shadow.stats.disabled) return false; // shadow/full only — legacy stays exact
    const incRequests = incoming.stats?.requests ?? incoming.requests ?? 0;
    const incBlocks = incoming.state?.nextBlockId ?? 0;
    if (incRequests < own.requests || incBlocks < own.nextBlockId) return false;
    let row: { requests: number; nextBlockId: number } | null = null;
    try {
        row = shadow.sessionCounters(incoming.id);
    } catch {
        return false; // sidecar hiccup — full read decides
    }
    if (!row || row.requests !== own.requests || row.nextBlockId !== own.nextBlockId) return false;
    // #5805: index-only saves (writerOff, or a per-session envelope freeze)
    // never touch the file, so "written" never exists and the proof below
    // would fall back to the expensive full read on EVERY save — on a
    // 100+ MiB session that was a 138 MB read + parse per turn. Replace it
    // with the "no foreign writer since our last build" shape: the unified
    // rows above already prove no sibling committed, and an unchanged
    // envelope stat proves nothing wrote the file behind our back.
    if (host.writerOffActive()) {
        return envelopeFileKey(host, incoming.id, incoming.meta) === own.writerOffFile;
    }
    const stat = statEnvelope(host, incoming.id, incoming.meta);
    if (!stat) return false;
    if (!own.written) return false; // unproven token (see stampOwnWrite) — full read decides
    if (stat.size !== own.written.size) return false; // any byte-count change is a foreign write (bigger OR smaller)
    if (stat.mtimeMs > own.written.mtimeMs + OWN_WRITE_STAMP_EPSILON_MS) return false;
    return true;
}

/** #405 fix #4: dual-instance rollback guard. When two proxy processes
 *  share BILI_SESSIONS_DIR, whoever saves last used to win — an instance
 *  holding a STALE in-memory copy would roll counters back (requests:3 →
 *  2). Both signals below are monotonic per session id, so either being
 *  strictly smaller proves staleness. Returns the fresher-on-disk payload
 *  when the incoming record is stale, else null.
 *
 *  #3049: the guard used to re-read and re-parse the ENTIRE envelope on
 *  every save just to compare these two numbers (~320ms and a full file
 *  read per turn on >40MiB sessions). ownershipFastPath proves — without
 *  reading the file — that no other writer has committed since OUR last
 *  build, in which case the disk record is exactly the one this builder
 *  chain last wrote (or converged to), and the in-process comparison
 *  below (monotonic counters, same session object) is sufficient. */
function staleDiskResolution(host: PersistHost, incoming: PersistedSession): { payload: PersistedSession; fromUnified: boolean } | null {
    if (ownershipFastPath(host, incoming)) return null;
    host.staleGuardFullReads++;
    const incRequests = incoming.stats?.requests ?? incoming.requests ?? 0;
    const incBlocks = incoming.state?.nextBlockId ?? 0;
    const envelope = host.loadEnvelope(incoming.id, incoming.meta);
    let disk = envelope?.payload ?? null;
    let fromUnified = false;
    if (host.shadow?.readsUnified) {
        let uniCounters: { requests: number; nextBlockId: number } | null = null;
        try {
            uniCounters = host.shadow.sessionCounters(incoming.id);
        } catch {
            uniCounters = null;
        }
        if (uniCounters) {
            const envRequests = disk ? (disk.stats?.requests ?? disk.requests ?? 0) : -1;
            const envBlocks = disk ? (disk.state?.nextBlockId ?? 0) : -1;
            const uniAheadOfEnv = !disk || uniCounters.requests > envRequests || (uniCounters.requests === envRequests && uniCounters.nextBlockId > envBlocks);
            const uniAheadOfInc = uniCounters.requests > incRequests || (uniCounters.requests === incRequests && uniCounters.nextBlockId > incBlocks);
            if (uniAheadOfEnv && uniAheadOfInc) {
                const unified = host.loadUnified(incoming.id);
                if (unified) {
                    disk = viewToRecord(unified);
                    fromUnified = true;
                }
            }
        }
    }
    if (!disk) return null;
    const diskRequests = disk.stats?.requests ?? disk.requests ?? 0;
    if (incRequests < diskRequests) return { payload: disk, fromUnified };
    if (incRequests === diskRequests) {
        const diskBlocks = disk.state?.nextBlockId ?? 0;
        if (incBlocks < diskBlocks) return { payload: disk, fromUnified };
    }
    return null;
}

/** #3818: decoded-size proxy for budget arbitration of index-only
 *  sessions — the serialized record the JSON writer would emit, which
 *  is what readRawFileWithBytes measures for file-backed candidates
 *  (#2803: the budget is a RAM proxy, not a disk one). */
export function estimateDecodedBytes(host: PersistHost, session: Session): number {
    try {
        return JSON.stringify(guardedBuild(host, session, { keepSnapshot: true })()).length;
    } catch {
        return Number.MAX_SAFE_INTEGER;
    }
}

/** #3049: record what THIS builder chain just committed (the record it
 *  returned — our fresh build, or the disk payload the guard made us
 *  adopt). The unified row was ingested from the same payload in the same
 *  closure, so token counters === row counters until any other writer
 *  commits. Called from inside the guardedBuild closure only.
 *  #3406: the LANDED-write stamp ("written") and the record's identity
 *  meta are carried across rebuilds — envelope-writing lanes re-stamp
 *  after their write lands (stampOwnWrite), and writerOff/index-only
 *  saves never touch the file, so the previous stamp stays valid. */
export function noteOwnCommit(host: PersistHost, id: string, committed: PersistedSession): void {
    const prev = host.ownCommit.get(id);
    host.ownCommit.set(id, {
        requests: committed.stats?.requests ?? committed.requests ?? 0,
        nextBlockId: committed.state?.nextBlockId ?? 0,
        builtAtMs: Date.now(),
        written: prev?.written,
        // #5805: index-only lanes produce no write stamp — record the
        // envelope's stat as of this build instead (see ownershipFastPath).
        writerOffFile: host.writerOffActive()
            ? envelopeFileKey(host, id, committed.meta ?? prev?.meta)
            : undefined,
        meta: committed.meta
            ? { protocol: committed.meta.protocol, upstreamOrigin: committed.meta.upstreamOrigin }
            : prev?.meta,
    });
    try {
        host.sessionCommitListener?.(id);
    } catch {
        // observability hook — a failure must never break the save chain
    }
}

/** #3406: stamp the envelope's post-write stat into the ownership token —
 *  the proof that OUR bytes are the ones on disk right now, replacing the
 *  #3286 build-time grace window. Called ONLY after a write has LANDED —
 *  the explicit writeNow resolved, the host-debounced save fired through
 *  writeNow, or flushSync reported ok. A missing file (null stat) or a
 *  write failure leaves the token unstamped, which ownershipFastPath
 *  treats as unproven → full read. */
export function stampOwnWrite(host: PersistHost, id: string): void {
    const token = host.ownCommit.get(id);
    if (!token) return;
    const stat = statEnvelope(host, id, token.meta);
    if (!stat) return;
    token.written = stat;
}

/** #2401: read-side convergence. Replace the live session's persisted
 *  surfaces with the newer disk record, in place (the object identity is
 *  load-bearing — request handlers and the pool map hold references to
 *  THIS object). The client/agent re-sends full history on the next
 *  request in BOTH compression modes, so any in-turn progress made on the
 *  losing lineage is re-derived from the resend; worst case costs one
 *  extra compression round-trip. Deliberately NOT copied: contentStore
 *  (separate-file lifecycle — degrades to retrieve misses, never crashes),
 *  runtime-only fields (inFlight, pendingRetrievals handled below,
 *  restored, lockChain), and metadata (kept local; re-stamped per request
 *  where it matters). */
export function convergeToDisk(host: PersistHost, session: Session, disk: PersistedSession): void {
    const fresh = buildSession(disk);
    const droppedRetrievals = session.pendingRetrievals.length;
    session.state = fresh.state;
    session.blockContents = fresh.blockContents;
    session.stats = fresh.stats;
    // #2960 ⑤: a tailless disk record never clears the in-memory tail —
    // the envelope tail is a bounded snapshot of THIS session's live tail
    // (or was skipped by a full-mode writer), so the in-memory copy is
    // never older than what the disk copy carries.
    session.lastMessages = fresh.lastMessages ?? session.lastMessages;
    session.lastMessagesFolded = fresh.lastMessages !== undefined ? fresh.lastMessagesFolded : session.lastMessagesFolded;
    session.pluginSnapshot = fresh.pluginSnapshot;
    session.decompositionLog = fresh.decompositionLog ?? session.decompositionLog;
    session.lastSeen = fresh.lastSeen;
    if (!session.meta.protocol && fresh.meta.protocol) session.meta.protocol = fresh.meta.protocol;
    if (!session.meta.upstreamOrigin && fresh.meta.upstreamOrigin) session.meta.upstreamOrigin = fresh.meta.upstreamOrigin;
    if (!session.meta.label && fresh.meta.label) session.meta.label = fresh.meta.label;
    // Queued injections reference refs of the replaced lineage — drop them
    // the way a full rebase does (#1343 rationale) instead of misattributing
    // the expected loss as a proxy-restart drop later.
    session.pendingRetrievals.length = 0;
    delete session.metadata.ccrUndelivered;
    delete session.metadata.ccrDropNotes;
    if (droppedRetrievals > 0) {
        host.log("warn", `[persist] ${session.id}: dropped ${droppedRetrievals} queued retrieval(s) during state convergence to the newer disk record (#2401)`);
    }
    session.revisionEpoch = (session.revisionEpoch ?? 0) + 1;
    host.scheduleSave(session);
}

export function guardedBuild(
    host: PersistHost,
    session: Session,
    opts?: { requireShadowSuccess?: boolean; keepSnapshot?: boolean },
): () => PersistedSession {
    // #2671: capture the storage-mode stamp EAGERLY, at enqueue time —
    // the kernel write chain may invoke the builder on a later tick than
    // the caller (serialized chains, #2674), and the stamp must describe
    // the mode under which the caller asked to persist, not whatever the
    // env says when a background chain happens to reach the build.
    // #3135 ③/#3818: "the mode under which the caller asked to persist"
    // is the INSTANCE's live stamp, not the raw knob — once full is the
    // default, a dead/absent sidecar (engine missing, 3-strike disable,
    // mkdir'd index.db path) means the record will only ever exist on
    // the JSON envelope, and the stamp must say legacy for that copy.
    const stamp = host.liveStorageStamp;
    return () => {
        const skipSnapshot = host.writerOffActive() && opts?.keepSnapshot !== true;
        const record = skipSnapshot
            ? withSkippedBoundedSnapshot(() => host.buildRecordForSave(session, stamp))
            : host.buildRecordForSave(session, stamp);
        const stale = staleDiskResolution(host, record);
        if (stale === null) {
            // #3301: external-converter import payload rides exactly ONE
            // save into the unified index (first-open imports take the
            // importRecord path), then is consumed so steady saves keep
            // the delta fast path (#3133) instead of paying full
            // re-ingests forever. buildRecord omits it, so the disk file
            // never carries it.
            const payload = session.decompositionLog;
            if (payload !== undefined) session.decompositionLog = undefined;
            // #2960 ⑤: the table holds the RAW tail (full fidelity); the
            // envelope keeps its bounded folded view for legacy readers.
            // ②a caveat: once foldResidentTail has folded the resident
            // tail (lastMessagesFolded), the in-memory copy is a bounded
            // RE-RENDER, not the live raw log — claiming rawness here
            // would let the equal-length watermark delta skip the
            // tail-pointer rebuild while the re-render reorders the
            // summary (first-render yields to the leading user message,
            // #2755), and the sampled digest would rightly flag drift.
            // The raw rows stay interned from the saves that saw them;
            // folded saves present the envelope render (no override),
            // which the delta path already routes to the full ingest.
            const tail = session.lastMessagesFolded !== true ? session.lastMessages : undefined;
            const recorded = host.shadow?.record(
                payload !== undefined ? { ...record, decompositionLog: payload } : record,
                tail && tail.length > 0
                    ? { lastMessages: tail, lastMessagesFolded: session.lastMessagesFolded }
                    : undefined,
                session.contentStore ?? undefined,
            );
            if (opts?.requireShadowSuccess && host.shadow !== undefined && recorded === false) {
                if (payload !== undefined && session.decompositionLog === undefined) {
                    session.decompositionLog = payload;
                }
                throw new Error(`unified shadow.record failed for ${session.id}`);
            }
            noteOwnCommit(host, session.id, record);
            return record;
        }
        const disk = stale.payload;
        const now = Date.now();
        const last = host.staleWarnAt.get(record.id) ?? 0;
        if (now - last >= STALE_WARN_THROTTLE_MS) {
            host.staleWarnAt.set(record.id, now);
            host.log(
                "warn",
                `[persist] rejected stale snapshot for session ${record.id}: in-memory copy is older than the on-disk one (another bili instance holds newer state) — keeping disk state and converging in-memory state to it, so subsequent requests serve the fuller fold coverage instead of the stale view (#405/#2401)`,
            );
        }
        // #2401: the guard proved the disk record is strictly newer — but
        // only protecting DISK left this resident serving forever-stale
        // fold state (missing blocks' covered content re-entered the wire
        // unfolded and got re-billed until restart). Apply the disk record
        // to the live session so serving converges on the same newest-wins
        // arbitration the write side just used.
        host.convergeToDisk(session, disk);
        if (!stale.fromUnified) {
            const diskRecorded = host.shadow?.record(disk);
            if (opts?.requireShadowSuccess && host.shadow !== undefined && diskRecorded === false) {
                throw new Error(`unified shadow.record (converge) failed for ${session.id}`);
            }
        }
        // Rewrite the disk's own payload: content-identical no-op that
        // preserves the newer state while satisfying the write chain.
        noteOwnCommit(host, session.id, disk);
        return disk;
    };
}

/** #6780 P0: record that `record` (just ingested by ingestRowsNow) is
 *  exactly the session's current state, so the writer-off coalesced
 *  build armed by this tick's prepare markDirty can skip its duplicate
 *  heavy legs. Validated against LIVE state at run time — see
 *  scheduleSave's writerOff branch for the gate. */
function armDurabilitySkip(host: PersistHost, session: Session, record: PersistedSession): void {
    host.durabilityArms.set(session.id, {
        epoch: session.revisionEpoch ?? 0,
        messagesRef: session.lastMessages,
        metadata: record.metadata ?? {},
        // buildRecordForSave already ran above (its
        // publicSnapshotStoredRefs mutation is idempotent), so this
        // fingerprint is stable as long as nothing else touches the
        // metadata before the coalesced build runs.
        metadataFp: JSON.stringify(session.metadata),
        statsFp: JSON.stringify(session.stats),
        metaFp: JSON.stringify(session.meta),
        stateRef: session.state,
        stateBlocksLen: session.state.blocks.length,
        stateNextBlockId: session.state.nextBlockId,
        stateNextRunId: session.state.nextRunId,
    });
}

export function ingestRowsNow(host: PersistHost, session: Session, opts?: { armSkip?: boolean }): void {
    if (!host.shadow) return; // legacy-only (no unified index) — nothing to back
    const armSkip = opts?.armSkip !== false;
    try {
        const stamp = host.liveStorageStamp;
        const record = host.writerOffActive()
            ? withSkippedBoundedSnapshot(() => host.buildRecordForSave(session, stamp))
            : host.buildRecordForSave(session, stamp);
        const stale = staleDiskResolution(host, record);
        if (stale !== null) {
            const disk = stale.payload;
            // #2401/#405: disk is strictly newer — converge + ingest the disk view
            // (same as the debounced path, minus the envelope rewrite). Log the same
            // "rejected stale snapshot" line (throttled identically) so the
            // multi-instance guard stays observable when this durability pass
            // converges before the debounced save gets to it.
            const now = Date.now();
            const last = host.staleWarnAt.get(record.id) ?? 0;
            if (now - last >= STALE_WARN_THROTTLE_MS) {
                host.staleWarnAt.set(record.id, now);
                host.log(
                    "warn",
                    `[persist] rejected stale snapshot for session ${record.id} (durability-before-render): in-memory copy is older than the on-disk one (another bili instance holds newer state) — keeping disk state and converging in-memory state to it, so subsequent requests serve the fuller fold coverage instead of the stale view (#405/#2401)`,
                );
            }
            host.convergeToDisk(session, disk);
            if (!stale.fromUnified) {
                const diskOk = host.shadow.record(disk, undefined, undefined, { deferWalCheckpoint: true });
                if (diskOk === false) {
                    host.durabilityArms.delete(session.id);
                    host.log("warn", `[persist] ingestRowsNow did not land for ${session.id} (shadow.record returned false) — deferring to coalesced retry`);
                    return;
                }
            }
            noteOwnCommit(host, session.id, disk);
            if (armSkip) armDurabilitySkip(host, session, disk); // #6780 P0: the disk view is what is durable now
            else host.durabilityArms.delete(session.id);
            return;
        }
        const payload = session.decompositionLog;
        if (payload !== undefined) session.decompositionLog = undefined;
        const tail = session.lastMessagesFolded !== true ? session.lastMessages : undefined;
        const ok = host.shadow.record(
            payload !== undefined ? { ...record, decompositionLog: payload } : record,
            tail && tail.length > 0
                ? { lastMessages: tail, lastMessagesFolded: session.lastMessagesFolded }
                : undefined,
            session.contentStore ?? undefined,
            { deferWalCheckpoint: true },
        );
        if (ok === false) {
            if (payload !== undefined && session.decompositionLog === undefined) session.decompositionLog = payload;
            host.durabilityArms.delete(session.id);
            host.log("warn", `[persist] ingestRowsNow did not land for ${session.id} (shadow.record returned false) — deferring to coalesced retry`);
            return;
        }
        noteOwnCommit(host, session.id, record);
        if (armSkip) armDurabilitySkip(host, session, record); // #6780 P0: arm the same-tick dedup for prepare's markDirty
        else host.durabilityArms.delete(session.id);
    } catch (err) {
        host.durabilityArms.delete(session.id);
        host.log("warn", `[persist] ingestRowsNow failed for ${session.id}: ${String(err)} — the debounced save retries the full path`);
    }
}

/** Async wrapper around the fork-base cut path (Antigravity single-line mode
 *  runs synchronously on native node:sqlite). Fire-and-forget from save paths. */
export async function maybeCutForkBaseAsync(host: PersistHost, session: Session): Promise<void> {
    if (!host.shadow || host.shadow.stats.disabled) return;
    // #7577 D5: egress-on sessions fork via point copy (egressPointFork),
    // not a fork_base checkpoint — skip the checkpoint cut entirely.
    if (session.metadata["egressAuthority"] === true) return;
    const retained = session.metadata.publicForkReceipt !== undefined
        || session.metadata.publicSnapshotRetained === true;
    if (!retained || !Array.isArray(session.pluginSnapshot) || session.pluginSnapshot.length === 0) return;
    if (host.forkBaseCut.has(session.id)) return;
    try {
        if (host.shadow.listCheckpoints(session.id).some((cp) => cp.kind === "fork_base")) {
            host.forkBaseCut.add(session.id);
            return;
        }
        const record = host.buildRecordForSave(session);
        const activeBlockIds = session.state.blocks
            .filter((b) => (b as { active?: boolean }).active !== false)
            .map((b) => b.blockId)
            .sort();
        host.shadow.createCheckpoint({
            cpId: `cp-${randomUUID()}`,
            sessionId: session.id,
            seqAt: session.pluginSnapshot!.length,
            blockSetHash: sha256Hex(JSON.stringify(activeBlockIds)),
            kind: "fork_base",
            label: `fork-base ${session.id}`,
            pinned: true,
            createdAt: Date.now(),
            stateJson: JSON.stringify(record),
        });
        host.forkBaseCut.add(session.id);
    } catch (err) {
        host.log("warn", `[storage] fork_base checkpoint cut failed for ${session.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
}

/** #2960 ②: fork↔replica convergence (write half). The moment a
 *  session's raw snapshot becomes an external contract — a fork receipt
 *  on this session (child) or a retained-parent flag — the unified store
 *  cuts a PINNED fork_base checkpoint holding the exact record the
 *  envelope persists (pluginSnapshot + forkContentStore included). The
 *  pinned row survives session deletion (deleteSession sweeps only
 *  unpinned checkpoints), so the fork substrate can be resurrected via
 *  restoreReplica even after the session row and envelope are gone —
 *  the substrate Phase 3 needs to stop writing the envelope blobs. */
export function maybeCutForkBase(host: PersistHost, session: Session): void {
    void maybeCutForkBaseAsync(host, session);
}
