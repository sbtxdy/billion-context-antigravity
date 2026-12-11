import { sessionResidentHardMaxBytes } from "../knobs.js";
import { peekSession } from "../session-table.js";
import { sessionWeight } from "../session-lazy.js";
import type { Session } from "../session.js";
import { toLegacyLike } from "../storage/ingest.js";
import type { PersistedSession, PersistHost } from "./types.js";
import { buildRecord, buildSession, viewToRecord } from "./record.js";
import { withPreoomSnapshot } from "./envelope-io.js";

export function beginSaveWrite(host: PersistHost, id: string): void {
    host.saveWritesInFlight.set(id, (host.saveWritesInFlight.get(id) ?? 0) + 1);
}

export function endSaveWrite(host: PersistHost, id: string): number {
    const next = (host.saveWritesInFlight.get(id) ?? 0) - 1;
    if (next <= 0) {
        host.saveWritesInFlight.delete(id);
        return 0;
    }
    host.saveWritesInFlight.set(id, next);
    return next;
}

export function drainFlushWaiters(host: PersistHost, sessionId: string, ok: boolean): void {
    const ws = host.flushWaiters.get(sessionId);
    if (!ws) return;
    host.flushWaiters.delete(sessionId);
    for (const w of ws) {
        try {
            w(ok);
        } catch {
            // verdict callbacks cannot usefully fail; never let one
            // breaker take down the flush chain
        }
    }
}

/** #4788 D2/D1-A: stamp that the disk copy of id now covers the given
 *  revisionEpoch. Callers capture the epoch BEFORE the write/load that
 *  proves it — build closures read live state at run time, so anything
 *  newer may only ride along, never be missing; the gate's equality check
 *  against the CURRENT epoch makes the whole scheme conservative. */
export function noteDurable(host: PersistHost, id: string, revisionEpoch: number | undefined): void {
    host.durableRevision.set(id, revisionEpoch ?? 0);
}

export function runIdleSpill(host: PersistHost, session: Session): void {
    if (session.inFlight > 0) return;
    // Disk-proof gate: durableRevision EQUAL to the live epoch means every
    // markDirty since the last disk proof has itself landed, so all four
    // fields are reconstructable from disk via their narrow-read loaders;
    // anything newer keeps them resident until its own save settles.
    // (convergeToDisk and the drop internals are untouched — invariant #3:
    // stampOwnWrite always precedes any drop, as here.)
    if (host.durableRevision.get(session.id) !== (session.revisionEpoch ?? 0)) return;
    host.foldResidentTail(session);
    host.dropResidentBlockContents(session);
    host.dropResidentMetadata(session);
    host.dropResidentContentStore(session);
}

/** #4788 D2: post-settle discharge shared by every save-settle path
 *  (debounce timer fire, writerOff microtask, public writeNow, flushSync,
 *  spillBetweenTurns) — the single implementation of the droppable-field
 *  gate, so invariant #5 (index-only paths get equivalent drops) holds by
 *  construction. No-op while another request is in flight or while the
 *  disk proof lags the live revision. */
function runIdleSpillIfIdle(host: PersistHost, id: string): void {
    const s = peekSession(id);
    if (!s || s.inFlight > 0) return;
    host.runIdleSpill(s);
}

/** Schedule a debounced write for a session. Multiple calls within the
 *  window coalesce; the record is built at WRITE time, so the freshest
 *  session state is persisted. Safe to call on the hot path. No-op if
 *  disabled.
 *  #3406: the debounce is host-owned (saveTimers/saveBuilders) — timer
 *  semantics mirror the kernel store's (first call arms, later calls swap
 *  the builder only, unref'd) — but the firing write lands through
 *  store.writeNow AND gets stamped (stampOwnWrite), which the kernel's
 *  internal debounce could not do: every per-turn save then proved its
 *  bytes on disk and the ownership fast path stayed live. */
export function scheduleSave(host: PersistHost, session: Session): void {
    // #5608-D: a committed fold IS the session's next legitimate
    // cache-breaking boundary — run the deferred #4316 citation-space
    // alignment HERE, before saveContentStore/guardedBuild serialize
    // anything (the content-store re-key happens inside and must land in
    // the same write). Cold-load alignment retired: see loadSync note.
    host.consumePendingLedgerAlign(session);
    if (!host.saveContentStore(session)) {
        // #6793-review: this save will not run — drop the #6780 arm so it
        // cannot pin this session's lastMessages + metadata fingerprint
        // in memory forever (leak on eviction).
        host.durabilityArms.delete(session.id);
        return;
    }
    if (host.writerOffActive()) {
        // Phase 3 (#2960): index-only persistence — the builder closure
        // runs the sidecar ingest (raw tail + live CCR) and the stale-disk
        // guard; no envelope write is armed, so no debounce is needed.
        // #3133: coalesce same-tick markDirty storms into ONE build — the
        // builder reads session state at run time, so the batched run
        // persists the freshest view (nothing between now and the
        // microtask can be lost: it re-arms through this same path).
        if (host.writerOffPending.has(session.id)) return;
        const run = (): void => {
            host.writerOffPending.delete(session.id);
            // #4788 D2: prove what THIS build covers BEFORE it starts —
            // the closure reads live state at run time; newer mutations
            // can only ride along, never be missing, so the spill gate's
            // equality check against the CURRENT epoch stays conservative.
            const proofRevision = session.revisionEpoch;
            // #6780 P0: the pre-forward durability ingest (#6326) already ran
            // earlier this tick from the same prepare and ingested this exact
            // state. If nothing changed since — the epoch moved by exactly
            // prepare's own markDirty (markDirty is the mutation chokepoint),
            // the same lastMessages array is live (a re-snapshot does not
            // bump the epoch), no new decomposition payload, no CCR re-key,
            // no pending ledger align, and the metadata bytes are untouched —
            // the full rebuild + full delta-ingest below is a pure no-op
            // that still pays the three-table full reads, the whole-record
            // serialization and a second commit round-trip. Skip the heavy
            // legs; the settle protocol below runs unchanged on the armed
            // fingerprint. Any mismatch takes the full build (the arm is a
            // hint, never a commitment).
            const armed = host.durabilityArms.get(session.id);
            const durabilitySkip = armed !== undefined &&
                (session.revisionEpoch ?? 0) === armed.epoch + 1 &&
                session.lastMessages === armed.messagesRef &&
                session.decompositionLog === undefined &&
                !session.contentStoreDirty &&
                session.pendingLedgerAlign === undefined &&
                session.state === armed.stateRef &&
                session.state.blocks.length === armed.stateBlocksLen &&
                session.state.nextBlockId === armed.stateNextBlockId &&
                session.state.nextRunId === armed.stateNextRunId &&
                JSON.stringify(session.metadata) === armed.metadataFp &&
                JSON.stringify(session.stats) === armed.statsFp &&
                JSON.stringify(session.meta) === armed.metaFp;
            // #6780 P0 (review F2): single-shot arm — this run made the
            // decision; the arm must not survive to justify a skip for a
            // LATER save (a stale arm could match any later epoch exactly
            // one beyond the one it was armed at). The next ingestRowsNow
            // re-arms if its state is durable.
            host.durabilityArms.delete(session.id);
            let settledOk = false;
            try {
                const recMeta = durabilitySkip && armed
                    ? armed.metadata
                    : host.guardedBuild(session, { requireShadowSuccess: true })().metadata ?? {};
                host.maybeCutForkBase(session);
                host.noteMetaFp(session.id, recMeta); // #5506: index-only build landed
                // #4788 D2: the index-only build landed synchronously —
                // run the same settle protocol as a kernel-write land
                // (invariant #5: this routing path gets equivalent
                // drop behavior, gated identically). The JSON-envelope
                // safety valve for a mid-build disable (#3135 ①) was
                // removed together with the 3-strike breaker itself
                // (2026-10-30 owner policy: index writes are never
                // abandoned, jsonWriter=off accepts index-only persistence).
                noteDurable(host, session.id, proofRevision);
                host.lastSaveLanded.set(session.id, true);
                runIdleSpillIfIdle(host, session.id);
                settledOk = true;
                // #3818 writerOff safety valve REMOVED (#4216/#4242):
                // the orphan/reap shape is now representable — its
                // contents ride sessions.orphans_json in the same
                // transaction as everything else, so writerOff's contract
                // ("the index can represent everything I write") holds
                // without a JSON-envelope escape hatch.
            } catch (err) {
                host.lastSaveLanded.set(session.id, false);
                // Kernel-store never-throw save discipline: an uncaughtException
                // escaping this microtask is fatal in embedded/plugin hosts
                // without process-level handlers; the next markDirty retries.
                host.log("error", `[persist] writerOff coalesced build failed for ${session.id}: ${String(err)}`);
            } finally {
                drainFlushWaiters(host, session.id, settledOk);
            }
        };
        host.writerOffPending.set(session.id, run);
        queueMicrotask(() => {
            if (host.writerOffPending.get(session.id) === run) run();
        });
        return;
    }
    // #6793-review: the durability arm is only consulted by the writer-off
    // coalesced run above. The debounced path always builds the full record
    // and never reads the arm — clear it here, otherwise an armed-but-
    // debounced save (JSON-writer process) leaks one arm (pinning
    // lastMessages + a metadata snapshot) per evicted session.
    host.durabilityArms.delete(session.id);
    if (!host.enabled) return;
    host.tryRecoverSidecar(); // #5188: dirty activity is the "still wanted" signal for a lost sidecar
    const id = session.id;
    // #5506: wrap so the settle handler can fingerprint what THIS armed
    // save built (the builder runs inside the kernel chain, out of reach
    // of the .then — only this slot observes its output).
    const guarded = host.guardedBuild(session);
    const armed: { build: () => PersistedSession; rec: PersistedSession | null } = {
        build: () => { const r = guarded(); armed.rec = r; return r; },
        rec: null,
    };
    host.saveBuilders.set(id, armed);
    const existing = host.saveTimers.get(id);
    if (existing) return;
    const timer = setTimeout(() => {
        host.saveTimers.delete(id);
        const slot = host.saveBuilders.get(id);
        host.saveBuilders.delete(id);
        if (!slot) return;
        // #4788 D2: prove what THIS write covers BEFORE the chain starts
        // building (the closure reads live state at chain-run time; newer
        // mutations can only ride along — the spill gate's equality check
        // against the CURRENT epoch stays conservative). peekSession: the
        // debounced path does not keep the Session object itself.
        const proofRevision = peekSession(id)?.revisionEpoch;
        // Errors are logged inside the kernel write chain; swallowing here
        // keeps a failed timer write from becoming an unhandledRejection.
        beginSaveWrite(host, id);
        void withPreoomSnapshot(host, id, peekSession(id)?.meta, () => host.store.writeNow(id, slot.build)).then(() => {
            host.stampOwnWrite(id); // #3406: the write LANDED — prove our bytes are on disk
            if (slot.rec) host.noteMetaFp(id, slot.rec.metadata ?? {}); // #5506: debounced save landed
            noteDurable(host, id, proofRevision);
            host.lastSaveLanded.set(id, true);
            // #4788 D2: discharge the droppable fields once the debounced
            // save has actually settled — before this PR the trio sat on
            // landed writes that fired MID-request (#4788), where it saw
            // inFlight>0 and skipped everything. Each drop re-checks
            // inFlight itself; the request-end boundary (spillBetweenTurns)
            // gives the same discharge at every turn edge.
            runIdleSpillIfIdle(host, id);
        }).catch(() => {
            host.lastSaveLanded.set(id, false);
        }).finally(() => {
            if (endSaveWrite(host, id) === 0) {
                // #5155/#4788 D2: settle waiters even on failure — waiting on a
                // flush must never wedge a caller past a failed write (the next
                // turn re-arms the whole path anyway). The verdict tells spill
                // callers whether a landing proof actually exists.
                drainFlushWaiters(host, id, host.lastSaveLanded.get(id) === true);
            }
        });
    }, host.debounceMs);
    // #4788: the debounce timer is host-owned periodic upkeep and must not
    // pin a process open on its own -- so it is unref'd. But `afterNextFlush`
    // makes it a HOST: a caller that awaits a verdict has no other handle
    // guaranteed to fire, and an unref'd timer is not a reason for Node to
    // stay alive. Awaiting then exits the loop with the promise unresolved
    // (`Promise resolution is still pending but the event loop has already
    // resolved`). Keep the timer referenced exactly while someone waits.
    if (!host.flushWaiters.has(id)) timer.unref?.();
    host.saveTimers.set(id, timer);
}

/** #5155/#4788 D2: resolves once everything currently queued or in flight
 *  for this session has settled on the kernel write chain — true only when
 *  every settle carried a landing proof. Resolves immediately when nothing
 *  is armed and nothing is mid-write. Used by callers that need a "the
 *  row has landed" signal without paying for a synchronous writeNow, and by
 *  the #4788 between-turns spill gate which must never thin resident state
 *  behind a missing/failed write. */
export async function afterNextFlush(host: PersistHost, sessionId: string): Promise<boolean> {
    if (!host.saveTimers.has(sessionId)
        && !host.writerOffPending.has(sessionId)
        && !host.saveWritesInFlight.has(sessionId)) {
        return true;
    }
    return await new Promise<boolean>((resolve) => {
        const ws = host.flushWaiters.get(sessionId) ?? [];
        ws.push((ok: boolean): void => { resolve(ok); });
        host.flushWaiters.set(sessionId, ws);
        // #4788: the timer was armed unref'd (no waiter existed then). The
        // waiter now holds the promise open, so the timer must hold the loop
        // open too -- otherwise the process drains and the verdict is lost.
        host.saveTimers.get(sessionId)?.ref?.();
    });
}

/** #4788 D2/D1-A: the request-end-boundary spill — handle.ts's request
 *  finally block calls this FIRE-AND-FORGET after releaseInFlight, i.e. in
 *  the gap between requests: the same "only drop between requests"
 *  invariant the post-save drops observe (handoff replies keep object
 *  identity sentinels — see handoff-response.ts — so dropping while some
 *  request still references session state would corrupt them). Safety
 *  chain; every link fails closed and skips the drop silently:
 *   1. afterNextFlush → true: everything armed or mid-write settled WITH a
 *      landing proof (any failed settle or missing proof vetoes),
 *   2. inFlight == 0 re-checked after the await,
 *   3. durableRevision === live revisionEpoch: the disk copy provably
 *      covers the EXACT current state, so each dropped field is
 *      transparently rebuildable from disk by its narrow-read loader
 *      (invariants #4/#7: media stays on the disk-only path, metadata
 *      stays a small proxy).
 *  D1-A hard cap: exceeding BILI_SESSION_RESIDENT_HARD_MAX_BYTES forces
 *  this same discharge even for sessions exempt from pool eviction and
 *  warns once per 60 s. The non-droppable remainder (state/transient) is
 *  out of scope here — state is hot every turn; transient is a separate
 *  TODO(owner). The content store became droppable in phase 2
 *  (dropResidentContentStore). Errors are swallowed by design: this is idle
 *  upkeep at a request boundary, never caller-critical. */
export async function spillBetweenTurns(host: PersistHost, session: Session): Promise<void> {
    if (session.inFlight > 0) return;
    let landed: boolean;
    try {
        landed = await afterNextFlush(host, session.id);
    } catch {
        return;
    }
    if (!landed) return;
    if (session.inFlight > 0) return; // re-check across the await
    const cap = sessionResidentHardMaxBytes();
    if (cap > 0 && sessionWeight(session) > cap) {
        const now = Date.now();
        if (now - (host.capWarnAt.get(session.id) ?? 0) >= 60_000) {
            host.capWarnAt.set(session.id, now);
            host.log("warn", `[persist] ${session.id}: resident estimate ${sessionWeight(session)} B exceeds the per-session hard cap ${cap} B (#4788 D1-A) — discharging droppable fields back to disk now, including pool-exempt sessions; remainder (state/transient) is non-droppable`);
        }
    }
    host.runIdleSpill(session);
}

/** Asynchronously persist a session right now (skips the debounce). Throws
 *  on write failure so callers can react (e.g. avoid evicting).
 *
 *  #3406 item 5 — concurrent writeNow on ONE session cannot lose updates,
 *  by construction (verified by tests/issue3406-writenow-concurrent.test.ts):
 *  the kernel store serializes per-id writeNow through its writeChains
 *  (kernel/src/persist/store.ts), and the guardedBuild closure defers
 *  buildRecord(session) to CHAIN-RUN time against the LIVE session — so
 *  each queued write persists the state as of its own turn, never a
 *  snapshot captured at enqueue time. The later writer therefore always
 *  commits a snapshot at least as fresh as anything before it; a mutation
 *  landing between two concurrent calls shows up in BOTH commits. The
 *  writerOff branch below is fully synchronous (no await between the
 *  check and the build), so concurrent callers there cannot interleave
 *  either. Do NOT regress this by eager-snapshotting the record here. */
export async function writeNow(host: PersistHost, session: Session): Promise<void> {
    host.consumePendingLedgerAlign(session); // #5608-D: before any serialization
    if (!host.saveContentStore(session)) {
        // #6793-review: see scheduleSave — the arm is useless without a
        // writer-off coalesced run; clear it before propagating.
        host.durabilityArms.delete(session.id);
        throw new Error(`Originals were not saved for ${session.id}`);
    }
    if (host.writerOffActive()) {
        // #3133: drop the armed microtask (token mismatch below) — this
        // sync build subsumes it; later mutations re-arm on their own.
        host.writerOffPending.delete(session.id);
        const proofRevision = session.revisionEpoch; // #4788 D2: capture BEFORE the sync build
        let rec: PersistedSession;
        try {
            rec = host.guardedBuild(session, { requireShadowSuccess: true })();
        } catch (err) {
            host.lastSaveLanded.set(session.id, false);
            if (!host.saveWritesInFlight.has(session.id)) {
                drainFlushWaiters(host, session.id, false);
            }
            throw err;
        }
        host.maybeCutForkBase(session);
        host.noteMetaFp(session.id, rec.metadata ?? {}); // #5506: index-only build landed
        noteDurable(host, session.id, proofRevision); // #4788 D2: index-only build landed
        host.lastSaveLanded.set(session.id, true);
        host.foldResidentTail(session);
        host.dropResidentBlockContents(session);
        host.dropResidentMetadata(session);
        host.dropResidentContentStore(session);
        if (!host.saveWritesInFlight.has(session.id)) {
            drainFlushWaiters(host, session.id, true);
        }
        return;
    }
    // #6793-review: full-build path (store.writeNow) never consults the
    // durability arm — clear it so it cannot pin state after eviction.
    host.durabilityArms.delete(session.id);
    const proofRevision = session.revisionEpoch; // #4788 D2: capture BEFORE the chain builds
    beginSaveWrite(host, session.id);
    const rec: { v: PersistedSession | null } = { v: null };
    try {
        await withPreoomSnapshot(host, session.id, session.meta, () => host.store.writeNow(session.id, () => { const r = host.guardedBuild(session)(); rec.v = r; return r; }));
    } catch (err) {
        if (endSaveWrite(host, session.id) === 0) {
            drainFlushWaiters(host, session.id, false);
        }
        throw err;
    }
    const remainingWrites = endSaveWrite(host, session.id);
    host.stampOwnWrite(session.id); // #3406: the write LANDED — prove our bytes are on disk
    if (rec.v) host.noteMetaFp(session.id, rec.v.metadata ?? {}); // #5506: immediate save landed
    host.maybeCutForkBase(session);
    noteDurable(host, session.id, proofRevision);
    host.lastSaveLanded.set(session.id, true);
    host.foldResidentTail(session);
    host.dropResidentBlockContents(session);
    host.dropResidentMetadata(session);
    host.dropResidentContentStore(session);
    if (remainingWrites === 0) {
        drainFlushWaiters(host, session.id, true);
    }
}

/** #5874 P2-final: the IN-REQUEST snapshot application — persist the
 *  session's current canonical state right now (single store transaction
 *  through writeNow: legacy tables AND the snapshot plane via
 *  snapShadowSync), so the egress stage of the SAME request reads a plane
 *  that already contains this turn (chain: raw → wire→core → kernel
 *  rewrite → snapshot write → egress rewrite → egress). Before this the
 *  plane write waited for the post-response debounce, so egress always
 *  saw the plane one tick behind and re-stitched the live tail from the
 *  client resend at the seam.
 *
 *  Never throws — a failed flush leaves the round on the legacy egress
 *  path (the seam walk carries it) and the debounced retry is untouched.
 *  On success the armed debounce is settled: our live build already
 *  covers every mutation up to the epoch it captured, so the pending
 *  timer is dropped (its build would be a byte-identical no-op); a
 *  mutation that landed DURING the write's chain-run window re-arms via
 *  the caller's end-of-prepare markDirty (the returned epoch lets it
 *  distinguish "already saved" from "new state since").
 *  @returns { ok: write landed, epoch: revisionEpoch captured BEFORE the
 *  write (compare against session.revisionEpoch afterwards). */
export async function flushSessionNow(host: PersistHost, session: Session): Promise<{ ok: boolean; epoch: number | undefined }> {
    const epoch = session.revisionEpoch;
    try {
        await host.writeNow(session);
    } catch (err) {
        host.log("warn", `[persist] ${session.id}: in-request snapshot flush failed (round stays on the legacy egress path): ${String(err).slice(0, 200)}`);
        return { ok: false, epoch };
    }
    if ((session.revisionEpoch ?? 0) !== (epoch ?? 0)) {
        // Newer mutation landed during the chain-run window — keep the
        // debounce alive for it (re-arm; the pending timer already covers
        // it when the timer still exists).
        host.scheduleSave(session);
    } else {
        const t = host.saveTimers.get(session.id);
        if (t) {
            clearTimeout(t);
            host.saveTimers.delete(session.id);
        }
        host.saveBuilders.delete(session.id);
        const hadWriterOffPending = host.writerOffPending.delete(session.id);
        if (hadWriterOffPending) drainFlushWaiters(host, session.id, true);
        runIdleSpillIfIdle(host, session.id);
    }
    return { ok: true, epoch };
}

/** Synchronous flush for a single session. Used on memory eviction so a
 *  dirty evicted session is not lost. Sync because eviction runs in the
 *  sync getSession path; a single small write is acceptable.
 *  Returns true on success, false on failure (caller must NOT evict on
 *  failure for a never-persisted session or it is lost permanently). */
export function flushSync(host: PersistHost, session: Session): boolean {
    host.consumePendingLedgerAlign(session); // #5608-D: before any serialization
    if (!host.saveContentStore(session)) {
        host.lastSaveLanded.set(session.id, false);
        if (!host.saveWritesInFlight.has(session.id)) {
            drainFlushWaiters(host, session.id, false);
        }
        return false;
    }
    host.tryRecoverSidecar(); // #5188: eviction-time flushes are also a recovery opportunity
    if (host.writerOffActive()) {
        // #3133: same subsume rule as writeNow.
        const hadWriterOffPending = host.writerOffPending.delete(session.id);
        const proofRevision = session.revisionEpoch; // #4788 D2: capture BEFORE the sync build
        let rec: PersistedSession | null = null;
        try {
            rec = host.guardedBuild(session, { requireShadowSuccess: true })();
        } catch (err) {
            host.lastSaveLanded.set(session.id, false);
            // Same never-throw flush contract as the kernel-store branch
            // below: evictOldest (src/session.ts) calls this without an
            // error boundary and relies on false to keep the session
            // resident — a throw would escape the sync eviction path.
            host.log("error", `[persist] writerOff flushSync build failed for ${session.id}: ${String(err)}`);
            if (!host.saveWritesInFlight.has(session.id)) {
                drainFlushWaiters(host, session.id, false);
            }
            return false;
        }
        host.maybeCutForkBase(session);
        if (rec) host.noteMetaFp(session.id, rec.metadata ?? {}); // #5506: index-only flush landed
        noteDurable(host, session.id, proofRevision); // #4788 D2: index-only flush landed
        host.lastSaveLanded.set(session.id, true);
        host.foldResidentTail(session);
        host.dropResidentBlockContents(session);
        host.dropResidentMetadata(session);
        host.dropResidentContentStore(session);
        if (hadWriterOffPending) drainFlushWaiters(host, session.id, true);
        return true;
    }
    // Mirror the kernel flushSync contract: a sync commit supersedes any
    // armed debounce for this id (its builder would just re-write the
    // fresher state moments later — redundant IO racing this fence).
    const armed = host.saveTimers.get(session.id);
    if (armed) {
        clearTimeout(armed);
        host.saveTimers.delete(session.id);
        host.saveBuilders.delete(session.id);
    }
    const proofRevision = session.revisionEpoch; // #4788 D2: capture BEFORE the sync commit
    const syncRec: { v: PersistedSession | null } = { v: null };
    const ok = withPreoomSnapshot<boolean>(host, session.id, session.meta, () => host.store.flushSync(session.id, () => { const r = host.guardedBuild(session)(); syncRec.v = r; return r; }));
    if (ok) {
        host.stampOwnWrite(session.id); // #3406: the write LANDED — prove our bytes are on disk
        if (syncRec.v) host.noteMetaFp(session.id, syncRec.v.metadata ?? {}); // #5506: sync commit landed
        noteDurable(host, session.id, proofRevision);
        host.maybeCutForkBase(session);
        host.foldResidentTail(session);
        host.dropResidentBlockContents(session);
        host.dropResidentMetadata(session);
        host.dropResidentContentStore(session);
    }
    host.lastSaveLanded.set(session.id, ok);
    if (!host.saveWritesInFlight.has(session.id)) {
        drainFlushWaiters(host, session.id, ok);
    }
    return ok;
}

export async function persistForkSession(host: PersistHost, parentId: string, session: Session): Promise<void> {
    await host.ready();
    const record = buildRecord(session, host.liveStorageStamp);
    // No child ingest may precede this transaction: its first identities
    // must inherit the parent's absolute ledger, including retired slots.
    const cloned = host.shadow?.createFork(parentId, toLegacyLike(session)) ?? false;
    if (!cloned) {
        if (!host.flushSync(session)) throw new Error("fork persistence failed");
        return;
    }
    await host.maybeCutForkBaseAsync(session);
    // A failure here leaves a COMPLETE durable fork receipt in the DB.
    // The exact retry repairs its envelope; never delete an uncertain commit.
    if (!host.saveContentStore(session)) throw new Error("fork content persistence failed; retry the same request");
    host.noteOwnCommit(session.id, record);
    if (!host.writerOffActive()) {
        if (!withPreoomSnapshot<boolean>(host, session.id, session.meta, () => host.store.flushSync(session.id, () => record))) throw new Error("fork envelope persistence failed; retry the same request");
        host.stampOwnWrite(session.id);
    }
    // #5506: the fork record is durable here (envelope or unified row) — prove its metadata
    host.noteMetaFp(session.id, record.metadata ?? {});
    host.foldResidentTail(session);
    host.dropResidentBlockContents(session);
    host.dropResidentMetadata(session);
    host.dropResidentContentStore(session);
}

export async function recoverCompletedFork(host: PersistHost, id: string): Promise<void> {
    await host.ready();
    if (host.loadEnvelope(id) !== null) return;
    const view = host.shadow?.viewFor(id);
    if (!view) return;
    const record = viewToRecord(view);
    const receipt = record.metadata?.publicForkReceipt as { requestHash?: unknown; response?: { ok?: unknown; sessionId?: unknown; childConversationId?: unknown } } | undefined;
    if (typeof receipt?.requestHash !== "string" || receipt.response?.ok !== true || receipt.response.sessionId !== id || receipt.response.childConversationId !== id) return;
    const session = buildSession(record);
    if (!host.saveContentStore(session)) throw new Error("fork content recovery failed");
    host.noteOwnCommit(id, record);
    if (!host.writerOffActive()) {
        if (!withPreoomSnapshot<boolean>(host, id, session.meta, () => host.store.flushSync(id, () => record))) throw new Error("fork envelope recovery failed");
        host.stampOwnWrite(id);
    }
    // #5506: recovered record now durable (envelope written or unified row already held it)
    host.noteMetaFp(id, record.metadata ?? {});
    await host.maybeCutForkBaseAsync(session);
}
