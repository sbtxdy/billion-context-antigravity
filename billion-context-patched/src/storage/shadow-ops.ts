import { log as loggerLog } from "../logger.js";
import { appendBlockContents, LegacyViewBuilder, mergeOrphanBlockContents, planIngest, planIngestDelta, planIngestReanchor, type LegacySessionLike } from "./ingest.js";
import { sqliteCorruptionDetail } from "./sqlite-errors.js";
import { formatShadowFailure, INGEST_FAILURE_ESCALATION_STEPS, markIntegrityQuickCheckFailed, sqliteOpenFailureHint, warnTailGaps, type ResidentFields, type ShadowStats } from "./shadow-policy.js";
import type { UnifiedStore } from "./store.js";
import type { CoreMessage, MessageContentStore } from "acp-kernel";

/** Bound transient CAS strings during normal cold loads, not the retained history. */
const VIEW_READ_BATCH_SIZE = 32;
const SLOW_INGEST_WARN_MS = 500;

export interface ShadowHost {
    readonly sync: UnifiedStore;
    readonly stats: ShadowStats;
    readonly legacyLoad: (record: unknown) => LegacySessionLike | null;
    readonly dbPath: string;
    consecutiveFailures: number;
    lastWarnKey: string | null;
}

/** #5103 / 2026-10-30 owner policy (never abandon index writes): record
 *  every ingest failure with the file named — but the SAME error message
 *  warns once (a permanently broken index must not add a log line to
 *  every turn), while any NEW message warns immediately.
 *  Nothing is ever disabled; the next save retries the write
 *  unconditionally.
 *  #5627: the recorded detail names the failing PHASE + SESSION + top
 *  stack frames (formatShadowFailure) — an engine verdict like
 *  "RangeError: Maximum call stack size exceeded" names nothing on its
 *  own. The dedup key stays the MESSAGE (the #5140 pin: one warn per
 *  distinct message), and the enrichment makes that key honest: the
 *  serializer re-throw names the offending row (#5627), so distinct
 *  victims carry distinct messages and each still gets its ONE warning,
 *  while shared-root-cause failures (one SQLITE_BUSY across many
 *  sessions) stay a single line. stats.lastError always carries the
 *  LATEST failure's full detail regardless of dedup. */
function noteIngestFailure(host: ShadowHost, err: unknown, phase: string, sessionId?: string): void {
    const detail = formatShadowFailure(err, phase, sessionId);
    host.consecutiveFailures += 1;
    host.stats.lastError = detail;
    const key = String(err);
    if (key !== host.lastWarnKey) {
        host.lastWarnKey = key;
        loggerLog("warn", `[storage] unified sidecar ${host.dbPath ?? "backend"} failed to ingest (${host.consecutiveFailures} in a row; ${detail})${sqliteOpenFailureHint(String(err))} — the index write will be RETRIED on every subsequent save until it succeeds again (no self-disable; the JSON envelope keeps serving meanwhile)`);
    }
    // #7156 (2026-11-21): open no longer writes — with the per-session
    // watermark prime, the FIRST write of a process happens at its first
    // ingest. If that write hits proven corruption before the integrity
    // verdict has landed (large store: async quick_check in flight, or a
    // cached .chk verdict skipped the rescan), say so LOUDLY and trip the
    // latch so the status surface shows the proven-corrupt state; the
    // save itself falls back to the envelope as usual (the warn above).
    const corruption = sqliteCorruptionDetail(err);
    if (corruption !== null) {
        markIntegrityQuickCheckFailed();
        loggerLog("error", `[storage] index.db FAILED at an ingest write (${corruption}) — the integrity check has not run/landed yet (large store / cached verdict), so the corruption surfaced here instead of at quick_check. No file moved, no copy, no automatic rebuild (2026-10-30 owner policy): back up ${host.dbPath ?? "index.db"}{,-wal,-shm}, then MOVE those files aside by hand and start again (#7156)`);
    }
    // #8210: the per-failure lines above are deduped (#5140) — a 12-hour
    // persistence death (3,460 failed ingests in the field) left the host
    // and panel blind because nothing RE-escalated. Cross a threshold and
    // emit one clear ERROR so the streak is unmistakable in the log; the
    // status wire (ingestFailures + sidecarLastError) carries the same
    // fact for the panel. One line per threshold, not per failure.
    if (INGEST_FAILURE_ESCALATION_STEPS.includes(host.consecutiveFailures)) {
        loggerLog("error", `[storage] ${host.consecutiveFailures} CONSECUTIVE ingest failures on ${host.dbPath ?? "backend"} — persistence has been failing every save since the first one; the JSON envelope keeps serving but NOTHING new is being durably written. Check the panel's storage section (ingestFailures) and the first failure above for the cause.`);
    }
}

/** #3133 delta ingest attempt for one record's legacy view — returns
 *  true when the O(new-messages) fast path committed. Every doubt
 *  routes to `false` (→ the caller's full ingest); failures here must
 *  never throw into record(), whose catch counts toward disabling the
 *  shadow — a watermark hiccup is not a storage health problem. */
function ingestDeltaShadow(host: ShadowHost, legacy: LegacySessionLike, hasRawTail: boolean, deferWalCheckpoint = false): boolean {
    if (host.sync === null) return false;
    try {
        // #3285 (2026-11-21 per-session): prime THIS session's trust
        // before reading the watermark — a foreign-set watermark
        // (previous process) must not vouch for its rows; own watermarks
        // stay trusted (idempotent, no second write).
        host.sync.primeIngestTrust(legacy.id);
        const mark = host.sync.ingestWatermark(legacy.id);
        if (!mark) return false;
        // The pre-transaction probe is an optimization (skip building a
        // doomed plan); ingestSession re-verifies the boundary inside
        // BEGIN IMMEDIATE, which is the authoritative check.
        const boundary = host.sync.probeIngestBoundary(legacy.id, mark.seq);
        if (!boundary) return false;
        // #3919: the head slot of the trusted prefix rides the same
        // positional assumption as every slot below the boundary — probe
        // its stored identity too so prefix rewrites fail the delta NOW
        // instead of waiting for the sampled verify. trustedLen === 1:
        // the head IS the boundary slot, already probed above. A MISSING
        // row means a dangling pointer — refuse, never trust.
        let head: { msgId: string } | undefined;
        if (mark.tailSeqs.length > 1) {
            const headMsgId = host.sync.headRowMsgId(legacy.id, mark.tailSeqs[0]);
            if (headMsgId === null) return false;
            head = { msgId: headMsgId };
        }
        const plan = planIngestDelta(legacy, mark.seq, mark.tailSeqs, { msgId: boundary.msgId, contentHash: boundary.contentHash }, hasRawTail, head, mark.googleMediaSlots);
        if (plan) {
            const applied = host.sync.ingestSession(plan, {
                trustedSeq: mark.seq,
                boundaryMsgId: boundary.msgId,
                boundaryHash: boundary.contentHash,
                trustedTailSeqs: mark.tailSeqs,
            }, deferWalCheckpoint ? { deferWalCheckpoint: true } : undefined);
            if (applied) host.stats.deltaIngests++;
            return applied;
        }
        // #7474 window re-anchor: envelope (folded-render) shapes that
        // violate strict-append — the pf-window lane's sliding tail
        // window — resolve per-row by indexed identity instead of the
        // O(all rows) full remap. Raw lineage never enters (its delta
        // gates stay authoritative there); any in-txn doubt returns the
        // caller to the exact full path.
        if (!hasRawTail) {
            const rp = planIngestReanchor(legacy);
            if (rp) {
                const applied = host.sync.ingestSession(
                    rp,
                    undefined,
                    deferWalCheckpoint ? { deferWalCheckpoint: true } : undefined,
                    { trustedTailSeqs: mark.tailSeqs },
                );
                if (applied) host.stats.deltaIngests++;
                return applied;
            }
        }
        return false;
    } catch {
        return false;
    }
}

export function recordShadow(
    host: ShadowHost,
    record: unknown,
    rawTail?: { lastMessages: CoreMessage[]; lastMessagesFolded?: boolean },
    liveCcr?: MessageContentStore,
    opts?: { deferWalCheckpoint?: boolean },
): boolean {
    // #5627: which stage is running — the failure forensics must name
    // the operation that died, not just the engine's one-line verdict.
    let phase = "legacy-load";
    let sessionId: string | undefined;
    try {
        const loaded = host.legacyLoad(record);
        if (!loaded) return false;
        sessionId = loaded.id;
        // #4216/#4242: the reap shape (blockContents without their
        // state.blocks entries) is now REPRESENTABLE — planIngest
        // journals the orphan contents into sessions.orphans_json and
        // the store merges it in the same transaction, while the blocks
        // stale-sweep drops the reaped rows. The old early-return here
        // froze every subsequent save for such sessions (rows stuck at
        // hours-old state, #4216). Normal ingest for everyone.
        let legacy = loaded;
        let hasRawTail = false;
        if (rawTail && rawTail.lastMessages.length > 0) {
            hasRawTail = true;
            legacy = { ...legacy, lastMessages: rawTail.lastMessages, lastMessagesFolded: rawTail.lastMessagesFolded === true };
        }
        // #2960 ③: the live kernel content store when the caller has one
        // materialized — the envelope only serializes it for fork-receipt
        // sessions, so without this override the unified ccr mirror would
        // stay empty for every plain compressed session. Both digest legs
        // flow through the same override.
        if (liveCcr) legacy = { ...legacy, contentStore: liveCcr };
        // #3133 watermark: pay the full O(log) ingest only when the
        // trusted-prefix probe cannot vouch for the stored prefix —
        // steady-state saves stringify+hash+INSERT just the NEW tail.
        // Any doubt (no watermark, foreign edit, tail shorter than the
        // watermark, snapshot-bearing session) falls back to the exact
        // full path below; the delta itself re-verifies the boundary
        // inside the ingest transaction, so a racing writer degrades to
        // a full ingest, never a corrupt one.
        // #5744: wall-clock guard on the ingest itself — message count is
        // a bad proxy (one reporter session: 0.8s and 14.5s saves at the
        // SAME ~3k msgs). Names the path so a spike is attributable
        // (delta fast path vs full fallback) without a profiler.
        const tIngestStart = performance.now();
        let ingestPath = "delta";
        phase = "ingest-delta";
        // #5677: while drift-latched the sampled digest has PROVEN the
        // stored view diverges from the live one — vouching for a trusted
        // prefix is exactly the trust that sample just voided. A host that
        // re-writes history slots below the watermark on every save (the
        // #4614 producer class) makes the delta path re-diverge within ≤
        // VERIFY_EVERY_INGESTS saves of each heal, so the samples drift in
        // a row, the streak escalates and the envelope freezes — the
        // chronic ESCALATED→FROZEN loop reported in #5677. Forcing the
        // exact full path for every latched save keeps both legs
        // same-generation at sample time: the next sample passes, the
        // latch releases, the delta resumes. Bounded cost (full ingest per
        // save) paid only by sessions whose views are already proven
        // divergent; healthy sessions never see it.
        const deferWalCheckpoint = opts?.deferWalCheckpoint === true;
        const deltaApplied = ingestDeltaShadow(host, legacy, hasRawTail, deferWalCheckpoint);
        if (!deltaApplied) {
            ingestPath = "full";
            phase = "plan-ingest";
            const plan = planIngest(legacy);
            phase = "ingest-session";
            host.sync.ingestSession(plan, undefined, { completeLog: hasRawTail, deferWalCheckpoint });
        }
        host.stats.ingests++;
        const ingestMs = Math.round(performance.now() - tIngestStart);
        if (ingestMs > SLOW_INGEST_WARN_MS) {
            const walSuffix = host.sync.walDiagnosticsSuffix() ?? "";
            loggerLog("warn", `[storage] slow-ingest: ${legacy.id} path=${ingestPath} took=${ingestMs}ms${walSuffix} — synchronous per-save storage work is starving the event loop (#5744); path=full means the delta fast path fell back (watermark missing/cleared or tail shape changed)`);
        }
        host.consecutiveFailures = 0;
        return true;
    } catch (err) {
        noteIngestFailure(host, err, phase, sessionId);
        return false;
    }
}

export function viewForShadow(host: ShadowHost, id: string): LegacySessionLike | null {
    const store = host.sync;
    if (store === null) return null;
    try {
        const unified = store.readSnapshot(() => {
            const sessionRow = store.getSessionRow(id);
            if (!sessionRow || sessionRow.status === "archived") return null;
            const builder = new LegacyViewBuilder(sessionRow, store.getRefs(id), store.getDeadRefs(id));
            for (let offset = 0; ; offset += VIEW_READ_BATCH_SIZE) {
                const blocks = store.getBlocks(id, { limit: VIEW_READ_BATCH_SIZE, offset });
                builder.addBlocks(blocks);
                if (blocks.length < VIEW_READ_BATCH_SIZE) break;
            }
            for (let offset = 0; offset < builder.messageSeqs.length; offset += VIEW_READ_BATCH_SIZE) {
                builder.addMessages(store.getMessages(id, { seqs: builder.messageSeqs.slice(offset, offset + VIEW_READ_BATCH_SIZE) }));
            }
            // #6785 step 6: slim ccr envelopes hydrate from the CAS-backed
            // ledger; full legacy envelopes ignore these rows.
            builder.addCcrEntries(store.getCcrEntries(id));
            // #6785 step 7: the orphan journal now lives in orphan_blocks;
            // getOrphanViews also unions any legacy column entries.
            builder.addOrphanViews(store.getOrphanViews(id) ?? {});
            builder.addStateFields(store.getStateFields(id) ?? {});
            // The builder preserves every MERGE_STATE_FIELDS key; its
            // generic state declaration only needs widening here.
            const view = builder.finish();
            return view as LegacySessionLike;
        });
        if (!unified) return null;
        warnTailGaps(id, unified as unknown as { tailGaps?: number });
        return unified;
    } catch (err) {
        loggerLog("warn", `[storage] unified load failed for ${id} (${String(err)}) — falling back to the legacy file`);
        return null;
    }
}

export function readResidentFieldsShadow(
    host: ShadowHost,
    id: string,
    fields: { metadata?: boolean; blockContents?: boolean },
): ResidentFields | null {
    const store = host.sync;
    if (store === null) return null;
    try {
        return store.readSnapshot(() => {
            const header = store.getLoadHeader(id);
            if (!header) return null;
            const result: ResidentFields = { header };
            if (fields.metadata) {
                const json = store.getMetadataJson(id);
                if (json === null) return null;
                result.metadata = JSON.parse(json) as Record<string, unknown>;
            }
            if (fields.blockContents) {
                const contents: NonNullable<ResidentFields["blockContents"]> = new Map();
                for (let offset = 0; ; offset += VIEW_READ_BATCH_SIZE) {
                    const page = store.getBlockContents(id, { limit: VIEW_READ_BATCH_SIZE, offset });
                    const blocks = Array.isArray(page) ? page : [];
                    appendBlockContents(contents, blocks);
                    if (blocks.length < VIEW_READ_BATCH_SIZE) break;
                }
                mergeOrphanBlockContents(contents, JSON.stringify(store.getOrphanViews(id) ?? {}));
                result.blockContents = contents;
            }
            return result;
        });
    } catch (err) {
        loggerLog("warn", `[storage] resident field load failed for ${id} (${String(err)}) — falling back to the legacy file`);
        return null;
    }
}

export function activeBlockCountShadow(host: ShadowHost, id: string): number | null {
    if (host.sync === null) return null;
    try {
        return host.sync.activeBlockCount(id);
    } catch {
        return null;
    }
}

export function importRecordShadow(host: ShadowHost, record: unknown): LegacySessionLike | null {
    if (host.sync === null) return null;
    try {
        const legacy = host.legacyLoad(record);
        if (!legacy) return null;
        // #3818: same orphan-contents guard as record() — a record the
        // index cannot represent faithfully must not be served from a
        // viewFor rebuild; callers fall back to the envelope itself.
        // #4216/#4242: orphan shape is representable (journal rides the
        // plan) — import normally instead of rejecting.
        host.sync.ingestSession(planIngest(legacy), undefined, { envelopeImport: true });
        host.stats.imports++;
        loggerLog("info", `[storage] unified import on first open: ${legacy.id}`);
        return legacy;
    } catch (err) {
        loggerLog("warn", `[storage] unified import failed for a legacy record (${String(err)}) — serving the legacy view`);
        return null;
    }
}
