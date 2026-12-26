/**
 * Legacy → unified mapping (#2671 Phase 1).
 *
 * ingestSession() converts a session as returned by SessionStore.loadSync
 * into UnifiedStore rows. loadLegacyView() reconstructs, from those rows
 * alone, the same view object the corpus pins digests for.
 *
 * Migration contract (every line here is load-bearing for digest equality):
 *  - messages is an APPEND-ONLY LOG keyed by identity (session, msg_id,
 *    content_hash). Split tool-call cores share an id but hold different
 *    content parts → distinct rows. Byte-identical resends are the same row
 *    (kernel identity is id-based; #1476 renumbers new instances, which get
 *    new ids anyway). seq = first-seen arrival order.
 *  - pluginSnapshot / lastMessages are POINTER SEQUENCES into that log
 *    (tail_json): they are views (subsequences), never re-stored as content.
 *    pluginSnapshot is the frozen raw prefix; lastMessages is the folded
 *    visible tail — a suffix SLICE of the log would be wrong because
 *    folding removes entries from the middle.
 *  - ref numbers come from state.messageRefs.byRaw verbatim (TEXT, may be
 *    \"BLOCKED\"); ref_num is the numeric projection for ordering queries.
 *  - blocks.ord = state.blocks array order (== blockContents Map order);
 *    payload_json carries the verbatim CompressionBlock.
 *  - the state object is rebuilt in mergeState field order (persist.ts) —
 *    canonical digests are key-order sensitive.
 *  - dead_refs.ord preserves the kernel's numeric-ascending array order.
 */

import { refToIndex, type CompressionBlock, type CoreMessage } from "acp-kernel";
import type { BlockView } from "../session.js";
import { sha256Hex, type BlockRow, type CcrEntryRow, type IngestSessionInput, type MessageRow, type RefRow, type SessionRow } from "./store-types.js";
import { slimCcrEnvelope, splitKstate } from "./slim.js";
import { splitMetadataObject } from "./cold-blobs.js";
import { splitMediaContent } from "./identity.js";
import { mediaSlotsMatch, mediaSlotsOf, type GoogleMediaSlot } from "./google-tool-media.js";
import { completeBlockContents, identityForStore, serializeForStore } from "./ingest-view.js";

export {
    appendBlockContents,
    completeBlockContents,
    LegacyViewBuilder,
    loadLegacyView,
    mergeOrphanBlockContents,
    resolveCcrContentStore,
    toLegacyLike,
} from "./ingest-view.js";

/**
 * Field order of the hydration merge output — DERIVED from mergeState itself
 * (src/state-hydration.ts), not hand-kept: the hand list had already drifted
 * (#4192). The loader rebuilds the state object in exactly this order.
 */
import { COMPRESSION_STATE_FIELDS as MERGE_STATE_FIELDS } from "../state-hydration.js";

/** Fields owned by dedicated tables/columns — never inside kstate_json. */
const TABLE_OWNED_FIELDS = new Set(["blocks", "messageRefs", "deadRefs", "nextBlockId", "nextRunId"]);

export interface LegacySessionLike {
    id: string;
    createdAt: number;
    lastSeen: number;
    meta: Record<string, unknown>;
    stats: Record<string, unknown>;
    metadata: Record<string, unknown>;
    state: {
        blocks: CompressionBlock[];
        messageRefs: { byRaw: Record<string, string>; byRef: Record<string, string> };
        deadRefs?: string[];
        nextBlockId: number;
        nextRunId: number;
        [k: string]: unknown;
    };
    blockContents: Map<string, { one: BlockView | null; full: BlockView }>;
    lastMessages?: CoreMessage[];
    lastMessagesFolded?: boolean;
    pluginSnapshot?: CoreMessage[];
    /** #3301: external-converter import payload — original message
     *  decompositions interned BEFORE the snapshot/tail so their rows get the
     *  lowest seqs (they are the oldest evidence). Consumed by the full
     *  ingest only; the delta planner falls back to the full path while it is
     *  present (its rows would otherwise be skipped as "trusted prefix"). */
    decompositionLog?: CoreMessage[];
    contentStore?: { version: 1; byHash: Record<string, string>; byRef: Record<string, unknown> };
}

interface IngestPlan extends IngestSessionInput {
    /** Resolved log seqs for pluginSnapshot entries (null when absent). */
    pluginSnapshotSeqs: number[] | null;
    tailSeqs: number[] | null;
    /** Window re-anchor (#7474): every plan row is RESOLVED by indexed
     *  identity point lookup inside the ingest transaction (existing row
     *  keeps its seq, new rows continue after max(seq)) instead of the
     *  full path's O(all rows) identity-map scan. A plan with zero
     *  resolvable rows (nothing anchored yet) refuses in-txn and falls to
     *  the full ingest. */
    reanchor?: boolean;
}

/** #3133 test instrumentation: per-message JSON serializations performed by
 *  the planners in this process (intern pass, delta probe, delta new-tail
 *  pass). The watermark fix exists to make this O(new messages) per save
 *  instead of O(full log) — the storage watermark tests assert exactly
 *  that; production code never reads it. */
export const ingestSerializations = { count: 0 };

/** One messages-log entry with its ABSOLUTE seq already assigned (intern
 *  assigns first-seen order; the delta planner continues after the trusted
 *  prefix). */
/**
 * #3762 media CAS split: pull the top-level imageBase64 payload out of the
 * serialized message. The stored content keeps the key POSITION but carries
 * a {"$media": sha256(bytes)} reference; the bytes themselves live in the
 * content CAS, refcounted via message_media rows. Key order is preserved by
 * JSON.parse, so hydrate-and-restringify is byte-identical — every existing
 * reader (getMessages hydrates before returning) sees the verbatim original.
 * No media (or empty) → passthrough with the plain content hash.
 */
interface LogEntry {
    seq: number;
    msgId: string;
    content: string;
    hash: string;
    identity: string;
    role: string;
    kind: string;
    ref: string | null;
    media?: { hash: string; bytes: string }[];
    /** #4313: first-sight wall-clock stamp carried by the message object
     *  (absent for pre-feature / imported payloads). Stored into the
     *  messages.ts column verbatim; the value is NEVER part of content
     *  (see serializeForStore). */
    ts?: number;
}

/** A persisted turn-final reply row. Stored under the session's
 *  `metadata.handoffReply` (see src/server/handoff-response.ts) — OUTSIDE the
 *  messages table on purpose: the table's seq space is the ref-ledger
 *  substrate (persist.maybeRestampToLedger aligns live refs onto row seq+1,
 *  #4316), so non-view rows would desync every post-fold ref. metadata_json
 *  is persisted in both the legacy file and the unified DB (identical in
 *  both views ⇒ digest-equal), so the reply still lands durably in the DB —
 *  #6947 — without touching the view, the ledger, or any wire. */
export interface HandoffReplyStashRow {
    msgId: string;
    content: string;
    hash: string;
    identity: string;
    role: string;
    kind: string;
    media?: { hash: string; bytes: string }[];
    ts?: number;
}

/** Plan-ready representation of a core the store has never seen through a
 *  request — the turn-final handoff reply. Runs the EXACT serialization
 *  chain the planners use (serializeForStore → splitMediaContent →
 *  identityOfStoredContent), so the row's identity equals the one a client
 *  re-send of the same reply would derive — DB readers can dedup the stash
 *  against view rows by (msgId, identity) if they ever join. Exported so the
 *  host capture (handoff-response.ts) and this module cannot drift apart. */
export function planStoredMessageRow(m: CoreMessage): HandoffReplyStashRow {
    const raw = serializeForStore(m);
    ingestSerializations.count++;
    const parsed = JSON.parse(raw) as { role?: unknown; contentType?: unknown };
    const split = splitMediaContent(raw);
    return {
        msgId: m.id,
        content: split.content,
        hash: split.hash,
        identity: identityForStore(m, split.content),
        role: typeof parsed.role === "string" ? parsed.role : "assistant",
        kind: typeof parsed.contentType === "string" ? parsed.contentType : "message",
        ...(split.media.length > 0 ? { media: split.media } : {}),
        ...(typeof m.ts === "number" ? { ts: m.ts } : {}),
    };
}

/** Builds rows + pointer sequences. Pure: no database touched, so tests can
 *  assert the mapping itself. seq assignment: first-seen over the ordered
 *  union (pluginSnapshot first — frozen raw prefix — then fresh tail ids). */
export function planIngest(session: LegacySessionLike): IngestPlan {
    const byRawRef = session.state.messageRefs.byRaw;

    // Pass 1: ordered union of identities (msg_id + content hash).
    // #3133: no cross-save memo — the wire entry points replace the message
    // array with freshly parsed objects on every request, so an object-
    // identity WeakMap never hits on the production save path. The cost cut
    // lives in planIngestDelta + the sessions.last_ingested_seq watermark.
    const log: LogEntry[] = [];
    const seqByIdentity = new Map<string, number>();
    const intern = (m: CoreMessage): number => {
        const raw = serializeForStore(m);
        ingestSerializations.count++;
        const parsed = JSON.parse(raw) as { role: string; contentType?: string };
        const split = splitMediaContent(raw);
        const entry = { msgId: m.id, content: split.content, hash: split.hash, role: parsed.role, kind: parsed.contentType ?? "message", media: split.media };
        // #4390: the cross-save JOIN key is the POSITION-INDEPENDENT identity
        // (stored-bytes serialization minus id/wireIndex). content_hash stays
        // the byte-faithful CAS key; only the join moves to identity.
        const identity = identityForStore(m, entry.content);
        const key = `${m.id}\u0000${identity}`;
        const existing = seqByIdentity.get(key);
        if (existing !== undefined) return existing;
        const seq = log.length;
        seqByIdentity.set(key, seq);
        log.push({ seq, msgId: m.id, content: entry.content, hash: entry.hash, identity, role: entry.role, kind: entry.kind, ref: byRawRef[m.id] ?? null, ...(entry.media.length > 0 ? { media: entry.media } : {}), ...(typeof m.ts === "number" ? { ts: m.ts } : {}) });
        return seq;
    };
    // #3301: import payload first — its rows must sit below the snapshot/tail
    // seqs so the stored log reads oldest-evidence-first.
    if (session.decompositionLog && session.decompositionLog.length > 0) session.decompositionLog.forEach(intern);
    const pluginSnapshotSeqs = session.pluginSnapshot ? session.pluginSnapshot.map(intern) : null;
    const tailSeqs = session.lastMessages ? session.lastMessages.map(intern) : null;

    return finishPlan(session, byRawRef, log, pluginSnapshotSeqs, tailSeqs);
}

/** #3133 fast-path planner: build the ingest plan for a session whose
 *  stored tail is a VERIFIED trusted prefix — the sessions row's watermark
 *  names the absolute seq backing the LAST tail message at save time, and
 *  `trustedTailSeqs` is that save's persisted tailSeqs (same transaction
 *  wrote both, so they cannot disagree). Soundness of skipping rows 0..L-1:
 *  every one of them was part of the tail that set the watermark (rows
 *  written by that save), and the probe pins slot L-1 to row `watermark`
 *  with nothing above it — so this save only has to append tail[L..] at
 *  watermark+1, watermark+2, … Only messages PAST the trusted prefix pay
 *  stringify+hash; given the same log, finishPlan() emits every row family
 *  byte-identical to planIngest's. The store-state equivalence holds under
 *  a strict-append precondition (#4182): no message in tail[L..] may
 *  carry an ALREADY-STORED identity (msg_id + content_hash). The planner
 *  cannot see stored prefix identities — that is the point of skipping
 *  them — so a resent/replayed message (#3661-class: content-derived ids
 *  mean a resend IS the same identity) is appended as a fresh placeholder
 *  slot, and the RAW PLAN diverges from planIngest, which dedups it onto
 *  its existing seq via seqByIdentity. That divergence is by design,
 *  neutralized at the store layer: UnifiedStore.ingestSession's delta
 *  branch probes every new message's identity against the messages table
 *  inside its transaction (the strictly-append guard behind
 *  UNIQUE(session_id, msg_id, content_hash), SQLite + MySQL) and refuses
 *  the whole plan on any hit; the caller then runs the exact full path,
 *  whose dedup makes the COMMITTED store state equal to a pure full
 *  ingest's anyway. Cost of a violation: one refused delta attempt + one
 *  redundant full write — never wrong rows.
 *
 *  A second, intra-plan facet of the #4182 divergence stays open: two NEW
 *  byte-identical messages inside the same tail share ONE content-derived
 *  identity, so both pass the stored-identity probe above; the UNIQUE
 *  constraint then silently skips the second insert, leaving its tailSeqs
 *  slot pointing at nothing — the read view drops that entry for one save
 *  cycle. The next save self-heals: the boundary probe finds no row at the
 *  new watermark, refuses the delta, and the exact full path re-dedups.
 *  Bounded and unusual-input-only; closing it (an intra-plan seen-set in
 *  the store guard) changes fallback behavior and is a separate decision.
 *
 *  Returns null (→ full ingest) when: a pluginSnapshot is present (its
 *  entries may dedup against the trusted prefix and renumber the log),
 *  the tail is absent or not longer than the trusted prefix (shrunk /
 *  rewound / folded-in-place), or the boundary identity disagrees with the
 *  tail slot at L-1 (edited/deleted/re-minted history). Interior edits
 *  BELOW the boundary are the watermark design's accepted trade-off — they
 *  never mis-attribute, only leave stale rows, and the sampled verify
 *  digest is the backstop. Exception (#3919): the HEAD slot (index 0) is
 *  additionally probed via `head` (id-only, zero serialization cost — core
 *  ids are content-derived, so a rewrite changes the id) so prefix rewrites
 *  fail the delta immediately instead of riding it for ≤ VERIFY_EVERY_
 *  INGESTS saves; deeper same-id byte drift below the boundary stays the
 *  sampled backstop's job. */
export function planIngestDelta(
    session: LegacySessionLike,
    watermark: number,
    trustedTailSeqs: number[],
    boundary: { msgId: string; contentHash: string },
    hasRawTail: boolean,
    head?: { msgId: string } | null,
    trustedMediaSlots?: GoogleMediaSlot[],
): IngestPlan | null {
    if (session.pluginSnapshot && session.pluginSnapshot.length > 0) return null;
    // #3301: an import payload would be skipped as "trusted prefix" here — force
    // the full path so its rows actually land.
    if (session.decompositionLog && session.decompositionLog.length > 0) return null;
    const tail = session.lastMessages;
    const trustedLen = trustedTailSeqs.length;
    if (
        !tail ||
        trustedLen === 0 ||
        !Number.isSafeInteger(watermark) ||
        watermark < 0 ||
        // An equal-length tail is a VALID empty delta, but ONLY on the raw
        // lineage: a caller passing the envelope's bounded folded RE-RENDER
        // (no rawTail — e.g. the stale-convergence record(disk) path) may
        // present the SAME identities in a DIFFERENT order (#2960 ⑤: the
        // table holds the raw tail; the envelope re-renders it folded), and
        // the boundary probe can match while the served view would stay on
        // the raw ordering instead of the envelope render the disk record
        // promised. Envelope renders must fall through to the full ingest,
        // which rebuilds tailSeqs in the envelope's order.
        (tail.length === trustedLen && !hasRawTail) ||
        tail.length < trustedLen ||
        trustedTailSeqs[trustedLen - 1] !== watermark
    ) {
        return null;
    }
    // Boundary probe, content side: ONE serialization+hash of the tail slot
    // at the trusted prefix's end. Identities are content-derived and
    // unique within one conversion pass, so a match proves this tail slot
    // IS the message the watermark was set from.
    const probe = serializeForStore(tail[trustedLen - 1]);
    ingestSerializations.count++;
    // #3762: the stored boundary hash covers the MEDIA-SPLIT serialization;
    // split the probe the same way so image messages verify identically.
    if (tail[trustedLen - 1].id !== boundary.msgId || splitMediaContent(probe).hash !== boundary.contentHash) return null;
    // #3919 head probe: the positional assumption covers the whole trusted
    // prefix, but historically only its LAST slot was vouched for — a
    // rewrite of an older message below the boundary rode the delta until
    // the sampled verify cleared the watermark ≤ VERIFY_EVERY_INGESTS saves
    // later (in full mode those stale bytes could even be served from the
    // index). Id-only compare: core ids are content-derived, so a rewrite
    // changes the id at zero serialization cost per save; mismatch fails
    // soft to the exact full path. Deeper same-id byte drift below the
    // boundary stays the sampled backstop's job (trade-off unchanged).
    if (head !== undefined && head !== null && trustedLen > 1 && tail[0].id !== head.msgId) return null;
    if (trustedMediaSlots && !mediaSlotsMatch(tail, trustedMediaSlots)) return null;
    const byRawRef = session.state.messageRefs.byRaw;
    const log: LogEntry[] = [];
    const appended: number[] = [];
    for (let i = trustedLen; i < tail.length; i++) {
        const m = tail[i];
        const raw = serializeForStore(m);
        ingestSerializations.count++;
        const parsed = JSON.parse(raw) as { role: string; contentType?: string };
        const split = splitMediaContent(raw);
        // Placeholder seqs under the aligned assumption (no rows above the
        // watermark); ingestSession renumbers from max(seq)+1 inside the
        // transaction when a fold left rows above the trusted tip.
        const seq = watermark + 1 + log.length;
        appended.push(seq);
        log.push({
            seq,
            msgId: m.id,
            content: split.content,
            hash: split.hash,
            identity: identityForStore(m, split.content),
            role: parsed.role,
            kind: parsed.contentType ?? "message",
            ref: byRawRef[m.id] ?? null,
            ...(split.media.length > 0 ? { media: split.media } : {}),
            ...(typeof m.ts === "number" ? { ts: m.ts } : {}),
        });
    }
    // planIngest's snapshot ternary replicated on the ORIGINAL value: an
    // array (even empty, as fork receipts carry) maps to [], null stays
    // null — loadLegacyView distinguishes the two, so they must not collapse.
    const pluginSnapshotSeqs = session.pluginSnapshot ? [] : null;
    // tailSeqs stay ABSOLUTE (the trusted prefix's seqs are the stored ones,
    // holes included — folding removes log positions from the middle); the
    // delta path skips remapPlanToAbsolute by construction.
    const tailSeqs = [...trustedTailSeqs, ...appended];
    return finishPlan(session, byRawRef, log, pluginSnapshotSeqs, tailSeqs, mediaSlotsOf(tail, trustedLen, trustedMediaSlots));
}

/** #7474 window re-anchor planner: the pf-window lane persists only the
 *  tail window (~56 rows), so planIngestDelta's strict-append assumption
 *  (the tail EXTENDS the trusted prefix) is structurally false — equal /
 *  sliding / shrinking windows refuse at the gate, and the full ingest
 *  pays O(all session rows) per HIT turn to re-derive what one indexed
 *  point lookup per window row can answer (idx_messages_identity):
 *  existing rows keep their seq, new rows continue after max(seq). Every
 *  window row is identity-probed inside the transaction — no positional
 *  assumption rides below the window (the same trust model the full path
 *  gives window plans; the sampled digest stays the backstop). Any doubt
 *  (all rows new, a tombstone, changed bytes at a stable identity) refuses
 *  to the exact full path. */
export function planIngestReanchor(session: LegacySessionLike): IngestPlan | null {
    if (session.pluginSnapshot && session.pluginSnapshot.length > 0) return null;
    // #3301: import payloads need the full path (sweep + lowest-seq rows).
    if (session.decompositionLog && session.decompositionLog.length > 0) return null;
    const tail = session.lastMessages;
    if (!tail || tail.length === 0) return null;
    const byRawRef = session.state.messageRefs.byRaw;
    const log: LogEntry[] = [];
    for (let i = 0; i < tail.length; i++) {
        const m = tail[i];
        const raw = serializeForStore(m);
        ingestSerializations.count++;
        const parsed = JSON.parse(raw) as { role: string; contentType?: string };
        const split = splitMediaContent(raw);
        // Placeholder seqs in WINDOW ORDER (1..n); the transaction resolves
        // each to its absolute seq (existing row's seq or max(seq)+k) and
        // remaps tailSeqs + block bounds through the same map.
        log.push({
            seq: i + 1,
            msgId: m.id,
            content: split.content,
            hash: split.hash,
            identity: identityForStore(m, split.content),
            role: parsed.role,
            kind: parsed.contentType ?? "message",
            ref: byRawRef[m.id] ?? null,
            ...(split.media.length > 0 ? { media: split.media } : {}),
            ...(typeof m.ts === "number" ? { ts: m.ts } : {}),
        });
    }
    const pluginSnapshotSeqs = session.pluginSnapshot ? [] : null;
    const plan = finishPlan(session, byRawRef, log, pluginSnapshotSeqs, log.map((e) => e.seq));
    plan.reanchor = true;
    return plan;
}

/** Shared plan tail (everything except the messages log): given the same
 *  log + session, byte-identical output for both planners — the watermark
 *  fast path must not change what a full ingest would write. (#4182: the
 *  duplicate-identity case feeds this function DIFFERENT logs by design;
 *  see planIngestDelta's strict-append precondition.) */
/** Reference-validated cache for immutable/rarely-changed block content views
 *  ({ text, count }) so steady-state saves skip repeated multi-MB JSON.stringify
 *  + sha256 work while still immediately invalidating on any in-place mutation. */
const blockViewPlanCache = new WeakMap<object, { text: unknown; count: unknown; keySig: string; json: string; hash: string }>();

function serializeBlockViewCached(view: { text?: unknown; count?: unknown }): { json: string; hash: string } {
    if (view === null || typeof view !== "object" || Array.isArray(view)) {
        const json = JSON.stringify(view);
        return { json, hash: sha256Hex(json) };
    }
    const keys = Object.keys(view);
    const cacheable =
        keys.length <= 2 &&
        keys.every((k) => k === "text" || k === "count") &&
        (view.text === undefined || typeof view.text === "string") &&
        (view.count === undefined || typeof view.count === "number");
    const keySig = cacheable ? keys.join(",") : "";
    if (cacheable) {
        const cached = blockViewPlanCache.get(view);
        if (cached && cached.keySig === keySig && cached.text === view.text && cached.count === view.count) {
            return { json: cached.json, hash: cached.hash };
        }
    }
    const json = JSON.stringify(view);
    const hash = sha256Hex(json);
    if (cacheable) {
        blockViewPlanCache.set(view, { text: view.text, count: view.count, keySig, json, hash });
    }
    return { json, hash };
}

/** Reference-validated cache for CCR original hashes keyed by the StoredEntry
 *  object; exact JS string reference check (`cached.orig === orig`) guarantees
 *  zero staleness even if `byHash` is mutated in place. */
const ccrOrigHashCache = new WeakMap<object, { orig: string; hash: string }>();

function finishPlan(
    session: LegacySessionLike,
    byRawRef: Record<string, string>,
    log: LogEntry[],
    pluginSnapshotSeqs: number[] | null,
    tailSeqs: number[] | null,
    googleMediaSlots = mediaSlotsOf(session.lastMessages),
): IngestPlan {
    // Ref ledger: verbatim, ordered by the persisted map's key order.
    // Ghost ids (dead refs) have rows here and nowhere else — by design.
    const refs: RefRow[] = Object.entries(byRawRef).map(([rawId, ref], ord) => ({
        ord,
        rawId,
        ref,
        refNum: refToIndex(ref),
    }));

    const messages: MessageRow[] = log.map((e) => ({
        seq: e.seq,
        msgId: e.msgId,
        ref: e.ref,
        refNum: e.ref === null ? null : refToIndex(e.ref),
        role: e.role,
        kind: e.kind,
        content: e.content,
        contentHash: e.hash,
        identity: e.identity,
        ...(e.media && e.media.length > 0 ? { media: e.media } : {}),
        ...(typeof e.ts === "number" ? { ts: e.ts } : {}),
    }));

    // #4316 layer 3: the ledger positions of a block's covered messages —
    // min/max seq over the rows its coverage resolves to. Ghost ids (no row
    // in this plan's log) are skipped; a block whose coverage resolves to no
    // row keeps the -1/-1 "unknown bounds" shape (pre-layer-3
    // rows stored 0/0 placeholders; both are simply "no interval evidence"). These bounds are the durable interval form of coverage:
    // independent of message ids, so byte churn can never invalidate them.
    const seqById = new Map<string, number>();
    for (const e of log) if (!seqById.has(e.msgId)) seqById.set(e.msgId, e.seq);

    const completedViews = completeBlockContents(session.blockContents, session.state.blocks);
    const blocks: BlockRow[] = session.state.blocks.map((b, ord) => {
        const views = completedViews.get(b.blockId);
        const full = views?.full ?? { text: b.summary, count: 0 };
        const one = views?.one ?? null;
        const fullSer = serializeBlockViewCached(full);
        const oneSer = one === null ? null : serializeBlockViewCached(one);
        const summaryJson = fullSer.json;
        const oneJson = oneSer === null ? null : oneSer.json;
        const covered = { effectiveMessageIds: b.effectiveMessageIds, directMessageIds: b.directMessageIds };
        let startSeq = -1;
        let endSeq = -1;
        for (const id of b.effectiveMessageIds) {
            const s = seqById.get(id);
            if (s === undefined) continue;
            if (startSeq === -1 || s < startSeq) startSeq = s;
            if (s > endSeq) endSeq = s;
        }
        // #7439 follow-up (C6): the kernel's OWN attested coverage bounds,
        // carried on their native 1-based display space (CoreMessage.ledgerSeq
        // / refs #4316 L3). The transcript resolution above lives in 0-based
        // table space and is what eg-off keeps; egress-on sessions bind from
        // these (see the per-block rule in ingestSession) — without it the
        // flow-folded ids are already D'd from the view at save time and the
        // bound would resolve to the honest no-claim sentinel.
        const proven = typeof b.startSeq === "number" && typeof b.endSeq === "number" && b.startSeq >= 1 && b.endSeq >= b.startSeq
            ? { provenStartSeq: b.startSeq, provenEndSeq: b.endSeq }
            : {};
        return {
            blockId: b.blockId,
            ord,
            startSeq,
            endSeq,
            ...proven,
            startRef: b.startRef !== undefined ? refToIndex(b.startRef) : null,
            endRef: b.endRef !== undefined ? refToIndex(b.endRef) : null,
            tier: b.tier,
            summary: summaryJson,
            one: oneJson,
            // #5744: carry the digests so ingestSession can compare against the
            // stored row BEFORE any CAS op (putContent with a precomputed hash
            // recomputes nothing — same bytes, same utf8, same sha256).
            summaryHash: fullSer.hash,
            oneHash: oneSer === null ? null : oneSer.hash,
            supersedesBlockId: null,
            active: b.active,
            createdAt: b.createdAt,
            coveredHash: sha256Hex(JSON.stringify(covered)),
            payloadJson: JSON.stringify(b),
        };
    });

    // #4216/#4242: the orphan journal — blockContents entries whose block is
    // gone from state.blocks (#2695 reap keeps the contents for decompress).
    // Rides every plan; the store merges it into sessions.orphans_json in the
    // same transaction as the rest of the session. This is what makes the
    // reap shape REPRESENTABLE, so record() no longer skips the ingest (the
    // freeze in #4216: sessions stuck at hours-old rows).
    const knownBlockIds = new Set(session.state.blocks.map((b) => b.blockId));
    const orphanEntries: Record<string, { one: unknown; full: unknown }> = {};
    for (const [blockId, view] of session.blockContents) {
        if (!knownBlockIds.has(blockId)) orphanEntries[blockId] = { one: view.one, full: view.full };
    }
    const orphansJson = Object.keys(orphanEntries).length > 0 ? JSON.stringify(orphanEntries) : null;

    const deadRefs = (session.state.deadRefs ?? []).map((ref, ord) => ({
        ord,
        ref,
        refNum: refToIndex(ref) ?? Number.MAX_SAFE_INTEGER,
        recordedAt: session.lastSeen,
    }));

    const origHashInPass = new Map<string, string>();
    const ccrEntries: CcrEntryRow[] = session.contentStore
        ? Object.entries(session.contentStore.byRef).map(([key, value], ord): CcrEntryRow => {
              const content = JSON.stringify(value);
              // #6785 step 6: the orig half — the kernel invariant
              // (content-store.ts storeOriginal) pins byHash[entry.hash]
              // as the original text behind each entry; the slim column
              // keeps no bytes, so the CAS row must carry them.
              const entry = value as { hash?: unknown } | null;
              const origKey = entry !== null && typeof entry === "object" && typeof entry.hash === "string" ? entry.hash : null;
              if (origKey === null) {
                  // Hashless/null entry (fork-receipt stubs): no original
                  // exists, so the row is complete as-is — "" keeps it
                  // slim-hydratable (null would mark the WHOLE store
                  // file-lane-authoritative and drop the orphan byHash half).
                  return { ord, key, content, contentHash: sha256Hex(content), origContent: "", origHash: sha256Hex("") };
              }
              const stored = session.contentStore!.byHash[origKey];
              // A missing byHash entry (bytes absent from memory/sidecar)
              // must land as null, not "": "" would look like a legitimate
              // empty original and the slim store would reconstruct an
              // empty original instead of degrading to the file lane
              // (getCcrEntries null contract, store.ts).
              const orig = stored === undefined ? null : stored;
              let origHash: string | null = null;
              if (orig !== null) {
                  const cached = entry !== null && typeof entry === "object" ? ccrOrigHashCache.get(entry) : undefined;
                  if (cached && cached.orig === orig) {
                      origHash = cached.hash;
                  } else {
                      const inPass = origHashInPass.get(origKey);
                      if (inPass !== undefined) {
                          origHash = inPass;
                      } else {
                          origHash = sha256Hex(orig);
                          origHashInPass.set(origKey, origHash);
                      }
                      if (entry !== null && typeof entry === "object") {
                          ccrOrigHashCache.set(entry, { orig, hash: origHash });
                      }
                  }
              }
              return { ord, key, content, contentHash: sha256Hex(content), origContent: orig, origHash };
          })
        : [];

    const kstateRaw: Record<string, unknown> = {};
    for (const field of MERGE_STATE_FIELDS) {
        if (TABLE_OWNED_FIELDS.has(field)) continue;
        const v = (session.state as Record<string, unknown>)[field];
        if (v !== undefined) kstateRaw[field] = v;
    }
    // #6785 step 8: the kstate slim split — bounded fields stay in the
    // column (order preserved), unbounded record/array fields ride one row
    // each in state_fields (see splitKstate).
    const { column: kstateColumn, rows: stateFields } = splitKstate(MERGE_STATE_FIELDS, kstateRaw);
    // Wave 4.3: hot/cold metadata split — compact hot fields stay inline in
    // sessions.metadata_json (< 4 KB single page); bulky cold blobs ride one
    // row each in session_cold_blobs.
    const { hotMetadataJson, coldBlobs } = splitMetadataObject(session.metadata);

    const sessionRow: SessionRow = {
        sessionId: session.id,
        // #4390: fork lineage into the unified row — the envelope's
        // metadata.derivedFromSessionId (written by handle.ts at fork time)
        // used to be the ONLY carrier; envelope loss orphaned the family.
        parentSessionId: typeof session.metadata.derivedFromSessionId === "string" && session.metadata.derivedFromSessionId.length > 0
            ? session.metadata.derivedFromSessionId
            : null,
        forkPointSeq: null,
        protocol: typeof session.meta.protocol === "string" ? session.meta.protocol : null,
        label: typeof session.meta.label === "string" ? session.meta.label : null,
        title: typeof session.meta.title === "string" ? session.meta.title : null,
        hostTitle: typeof session.meta.hostTitle === "string" ? session.meta.hostTitle : null,
        // #2960: identity columns — the agent namespace that owns the
        // conversation and the upstream origin the JSON shard was written
        // under. Descriptive here; R2.1 promotes them into the row key.
        namespace: typeof session.metadata.pluginAgent === "string" && session.metadata.pluginAgent
            ? session.metadata.pluginAgent
            : "proxy",
        origin: typeof session.meta.upstreamOrigin === "string" ? session.meta.upstreamOrigin : null,
        status: "active",
        createdAt: session.createdAt,
        updatedAt: session.lastSeen,
        orphansJson,
        nextBlockId: session.state.nextBlockId,
        nextRunId: session.state.nextRunId,
        metaJson: JSON.stringify(session.meta),
        statsJson: JSON.stringify(session.stats),
        metadataJson: hotMetadataJson,
        kstateJson: JSON.stringify(kstateColumn),
        tailJson: JSON.stringify({
            pluginSnapshotSeqs, tailSeqs, tailFolded: session.lastMessagesFolded === true,
            googleMediaSlots: googleMediaSlots.length ? googleMediaSlots : undefined,
        }),
        // #6785 step 6: slim envelope — the column keeps key→hash only; the
        // original bytes live in the CAS behind ccr_entries and are re-fetched
        // on read (byte-identical by construction).
        ccrJson: session.contentStore ? JSON.stringify(slimCcrEnvelope(session.contentStore)) : null,
    };

    return { session: sessionRow, messages, blocks, deadRefs, refs, ccrEntries, stateFields, coldBlobs, pluginSnapshotSeqs, tailSeqs };
}


