import type { MessageContentStore } from "acp-kernel";
import { log as loggerLog } from "../logger.js";
import type { UnifiedShadow } from "../storage/shadow.js";
import type {
    MessageIdContentRow,
    MessageRefContentRow,
    MessageRow,
    SessionSummaryRow,
    UnifiedStore,
    WebSummaryRow,
} from "../storage/store.js";
import {
    RECON_REPLICAS_POLL_MS,
    RECON_REPLICAS_WAIT_MS,
    SHADOW_REOPEN_READ_CHECK_MS,
    getShadowReopenReadCheckMsOverride,
    type PersistHost,
} from "./types.js";

/** #2960 ③: unified-first CCR read. Full mode only — under shadow the
 *  index may lag files it has not re-recorded, so the sidecar stays the
 *  read of record there. Never throws: a missing/unreadable row simply
 *  falls back to the file path. */
export function unifiedCcrFor(host: PersistHost, id: string): MessageContentStore | null {
    if (!host.shadow?.readsUnified) return null;
    try {
        return host.shadow.getCcr(id);
    } catch {
        return null;
    }
}

/** #3301: stored message decompositions (+ seq±1 neighbors) for
 *  fold-anchor backfill after a wire-shape flip (consumed by
 *  fold-decomposition-lookup → reconcileFoldCoverage.storedMessages).
 *  Full mode only (same gate as the other unified reads); null when
 *  unavailable — callers fall back to wire-side backfill. Never throws. */
export function unifiedMessageRows(
    host: PersistHost,
    sessionId: string,
    msgIds: readonly string[],
): { seq: number; msgId: string; content: string }[] | null {
    if (!host.shadow?.readsUnified || msgIds.length === 0) return null;
    try {
        return host.shadow.messagesForIds(sessionId, msgIds, true);
    } catch {
        return null;
    }
}

/** Which half of replicasAvailable() is down — diagnostic for the fork
 *  raw-tail gate (#5188): missing sidecar (transient open failure,
 *  recoverable without restart) vs latched-disabled sidecar (structural
 *  breakage, stays down by design). */
export function sidecarDownReason(host: PersistHost): "sidecar-missing" | "sidecar-disabled" {
    return host.shadow === undefined ? "sidecar-missing" : "sidecar-disabled";
}

export function replicasAvailable(host: PersistHost): boolean {
    // #5188: a false answer must mean "unavailable right now". When the
    // first sync open died on a transient OS error, save-path hooks alone
    // leave READ-only consumers failing closed until the next write —
    // #5140's cold-restore snapshot 409 fired milliseconds after
    // construction, before any save. Demand-driven recheck on the read
    // path: paced by its own short interval (one maybeOpen per slot),
    // steady state costs two field reads.
    if (host.syncSidecarOpen !== null && host.shadow === undefined) {
        const now = Date.now();
        if (now >= host.sidecarReadCheckNextAttemptAt) {
            host.sidecarReadCheckNextAttemptAt = now + (getShadowReopenReadCheckMsOverride() ?? SHADOW_REOPEN_READ_CHECK_MS);
            host.tryRecoverSidecar(true);
        }
    }
    return host.shadow !== undefined && !host.shadow.stats.disabled;
}

/** #5188 round 3: bounded patient wait for user-visible 409 paths. A first
 *  open that died on a transient spike recovers on its own (the read-check
 *  slot inside replicasAvailable() drives the attempts); #5140's flake was
 *  a request racing that recovery — arriving before the first post-spike
 *  slot could fire. Healthy returns immediately, latched-disabled returns
 *  false immediately (waiting cannot help there), and a still-gone resource
 *  costs at most `timeoutMs` of latency before failing closed as before. */
export async function waitForReplicas(
    host: PersistHost,
    timeoutMs = RECON_REPLICAS_WAIT_MS,
    pollMs = RECON_REPLICAS_POLL_MS,
): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        if (host.replicasAvailable()) return true;
        if (sidecarDownReason(host) !== "sidecar-missing") return false;
        if (Date.now() >= deadline) return false;
        await new Promise((r) => setTimeout(r, pollMs));
    }
}

/** #4804: true only in FULL mode — the one mode whose unified reads
 *  (unifiedMessageIdRows/unifiedMessageRows/…) actually serve data. In
 *  shadow mode every read returns null, so read-dependent lanes gate on
 *  THIS predicate instead of replicasAvailable(). */
export function unifiedReads(host: PersistHost): boolean {
    return host.enabled && host.shadow?.readsUnified === true;
}

/** #4316 PR3/3: raw id → canonical seq map for the one-time ledger
 *  re-stamp (single-row ids only — multi-generation ids are excluded by
 *  the store). Null when the unified store is unavailable; the re-stamp
 *  then degrades to legacy refs (honest skip, never a guess). */
export function unifiedSeqByRaw(host: PersistHost, id: string): Map<string, number> | null {
    if (!host.shadow || host.shadow.stats.disabled) return null;
    try {
        return host.shadow.seqByRaw(id);
    } catch {
        return null;
    }
}

/** #4730/#4911: highest live (non-retired) seq — the fork endpoint's
 *  inclusive throughSeq, awaited from the (async) fork lane. NOT count - 1
 *  from unifiedLiveRowCount: tombstones keep their seq, so a retired
 *  middle row makes the count shortchange the clone and the child
 *  silently loses the newest live rows. Network backends cannot serve the
 *  sync facade — this twin routes through the backend (#4911). Null when
 *  the unified store is unavailable (kernel-only fork) or no live rows. */
export function unifiedLastLiveSeqAsync(host: PersistHost, id: string): Promise<number | null> {
    if (!host.shadow) return Promise.resolve(null);
    try {
        return Promise.resolve(host.shadow.lastLiveSeq(id));
    } catch {
        return Promise.resolve(null);
    }
}

export function unifiedCloneSessionRowsAsync(
    host: PersistHost,
    parentId: string,
    childId: string,
    throughSeq: number,
): Promise<boolean> {
    if (!host.shadow) return Promise.resolve(false);
    try {
        return Promise.resolve(host.shadow.cloneSessionRows(parentId, childId, throughSeq));
    } catch {
        return Promise.resolve(false);
    }
}

/** #5312: foreign-block sweep data access. Null when the unified store is
 *  unavailable (legacy-only lanes) — the sweep then reports "unavailable"
 *  rather than guessing over an empty set. */
export function unifiedAllMessageIds(host: PersistHost, sessionId: string): string[] | null {
    if (!host.shadow || host.shadow.stats.disabled) return null;
    try {
        return host.shadow.allMessageIds(sessionId);
    } catch {
        return null; // sidecar degraded mid-call: treat as unavailable
    }
}

export function unifiedGetBlocks(
    host: PersistHost,
    sessionId: string,
): ReturnType<UnifiedStore["getBlocks"]> | null {
    if (!host.shadow || host.shadow.stats.disabled) return null;
    try {
        return host.shadow.getBlocks(sessionId);
    } catch {
        return null; // sidecar degraded mid-call: treat as unavailable
    }
}

export function unifiedListSessionIds(host: PersistHost): string[] | null {
    if (!host.shadow || host.shadow.stats.disabled) return null;
    try {
        return host.shadow.listSessionIds();
    } catch {
        return null; // sidecar degraded mid-call: treat as unavailable
    }
}

/** #3248: raw canonical history rows (core-form message JSON, seq
 *  order) from the unified messages table. Shadow AND full both qualify —
 *  the shadow sidecar ingests the raw tail on every save (#3007 rawTail +
 *  #3166 watermark), so the table is a faithful canonical log even while
 *  the JSON envelope stays the truth base. Null when the unified store is
 *  unavailable (legacy-only lanes) — callers must not guess. */
export function unifiedRawMessages(
    host: PersistHost,
    sessionId: string,
    fromSeqExclusive?: number,
): { seq: number; content: string; ts: number | null }[] | null {
    if (!host.shadow || host.shadow.stats.disabled) return null;
    try {
        return host.shadow.rawMessages(sessionId, fromSeqExclusive);
    } catch {
        return null; // sidecar degraded mid-call: treat as unavailable
    }
}

/** #3756 snapshot render: the logical transcript view's seq pointers
 *  (tail_json.tailSeqs). Null when the unified store is unavailable. */
export function unifiedTailSeqs(host: PersistHost, sessionId: string): number[] | null {
    if (!host.shadow || host.shadow.stats.disabled) return null;
    try {
        return host.shadow.tailSeqs(sessionId);
    } catch {
        return null;
    }
}

/** #3756 snapshot render: full-identity row view of the unified
 *  transcript (msgId/ref/refNum/contentHash included) in seq order.
 *  Null when the unified store is unavailable — the render lane must
 *  degrade to the legacy path, never guess. */
export function unifiedTailViewRows(host: PersistHost, sessionId: string): MessageRow[] | null {
    if (!host.shadow || host.shadow.stats.disabled) return null;
    try {
        return host.shadow.tailViewRows(sessionId);
    } catch {
        return null; // sidecar degraded mid-call: treat as unavailable
    }
}

/** #4738: per-ref message bodies from the unified store — the web fallback
 *  for hosts whose native compaction pruned the resident window. Null when
 *  the unified store is unavailable — callers keep their legacy "missing"
 *  posture and never guess. */
export function unifiedMessageContentByRefs(
    host: PersistHost,
    sessionId: string,
    refNums: readonly number[],
): MessageRefContentRow[] | null {
    if (!host.shadow || host.shadow.stats.disabled) return null;
    try {
        return host.shadow.messageContentByRefNums(sessionId, refNums);
    } catch {
        return null; // sidecar degraded mid-call: treat as unavailable
    }
}

/** #6029: per-msg_id message bodies from the unified store — the restamp-proof
 *  web fallback. restampRefsToLedger renumbers the live refs at cold load, so
 *  a ref-number join (unifiedMessageContentByRefs) misses every row whose live
 *  ref drifted off its index-time number; msg_id is invariant across restamps.
 *  Null when the unified store is unavailable — callers keep their legacy
 *  "missing" posture and never guess. */
export function unifiedMessageContentByIds(
    host: PersistHost,
    sessionId: string,
    msgIds: readonly string[],
): MessageIdContentRow[] | null {
    if (!host.shadow || host.shadow.stats.disabled) return null;
    try {
        return host.shadow.messageContentByMsgIds(sessionId, msgIds);
    } catch {
        return null; // sidecar degraded mid-call: treat as unavailable
    }
}

/** #D5-5 render windowing: identity-only rows (seq + msg_id). Null when
 *  the unified store is unavailable — the render lane degrades, never
 *  guesses. */
export function unifiedMessageIdRows(host: PersistHost, sessionId: string): { seq: number; msgId: string }[] | null {
    if (!host.shadow || host.shadow.stats.disabled) return null;
    try {
        return host.shadow.messageIdRows(sessionId);
    } catch {
        return null;
    }
}

/** #D5-5 render windowing: content rows outside the covered intervals.
 *  Null when the unified store is unavailable. */
export function unifiedUncoveredRows(
    host: PersistHost,
    sessionId: string,
    intervals: readonly [number, number][],
): MessageRow[] | null {
    if (!host.shadow || host.shadow.stats.disabled) return null;
    try {
        return host.shadow.uncoveredRows(sessionId, intervals);
    } catch {
        return null;
    }
}

/** #2960 R2.1: summary rows for list surfaces (CLI export, web exposure
 *  tick). Full mode only — in shadow the JSON tree is the truth base and
 *  rows may lag files never yet recorded, so list surfaces must walk.
 *  Null when unavailable (legacy/shadow/degraded) — callers fall back to
 *  the legacy file walk. */
export function unifiedSessionSummaries(host: PersistHost): SessionSummaryRow[] | null {
    if (!host.shadow?.readsUnified) return null;
    try {
        return host.shadow.sessionSummaries();
    } catch {
        return null; // sidecar degraded mid-call: fall back to the walk
    }
}

/** #3199: which authority backs the web list surfaces for THIS store.
 *  "authoritative" (full mode): the rows alone are complete — organic
 *  import on every load/write keeps them whole, so a session whose JSON
 *  file vanished stays listed (R2.1 self-sufficient index). "reconcile"
 *  (shadow mode): the rows are a BASELINE only — the JSON tree is still
 *  the truth base, so callers must reconcile against it (adopt fresh
 *  rows, decode files newer than their row or never recorded, drop ghost
 *  rows whose file vanished). null = legacy/degraded — plain file walk. */
export function webSummaryBaseline(host: PersistHost): "authoritative" | "reconcile" | null {
    if (!host.shadow || host.shadow.stats.disabled) return null;
    return host.shadow.mode === "full" ? "authoritative" : "reconcile";
}

/** #2960 R2.2 / #3199: web list rows — stats/metadata JSON + block
 *  aggregates from one SQL. Full mode serves them as the authoritative
 *  answer; shadow mode (#3199) serves them as a BASELINE the caller must
 *  reconcile against the JSON tree (see webSummaryBaseline) — shadow rows
 *  may lag files never yet recorded, and ghost rows must be dropped there.
 *  Null → the web falls back to the bounded disk index walk. */
export function unifiedWebSummaries(host: PersistHost): WebSummaryRow[] | null {
    if (webSummaryBaseline(host) === null) return null;
    const shadow = host.shadow;
    if (!shadow) return null;
    try {
        return shadow.webSummaryRows();
    } catch (e) {
        // #7156: this catch used to swallow the error silently — a corrupt
        // payload_json made the panel show "0 historical sessions" with NO
        // trace in the server log. Log it so the fallback is diagnosable.
        loggerLog("warn", `[persist] unifiedWebSummaries: ${String(e)} — falling back to the disk-index walk`);
        return null; // sidecar degraded mid-call: fall back to the walk
    }
}

/** #2960 R2.1: durable identity lookup — (namespace, conversation id) →
 *  sessions row key. Null when unavailable or unclaimed. */
export function lookupConversation(host: PersistHost, namespace: string, conversationId: string): string | null {
    if (!host.replicasAvailable()) return null;
    try {
        return (host.shadow as UnifiedShadow).lookupConversation(namespace, conversationId);
    } catch {
        return null;
    }
}

// ------------------------------------------------------------------
// Extension namespaces (#3069 v4). Available in shadow AND full (like
// checkpoints); legacy-only instances fail fast with the same 501-able
// message the replica routes use. These are HOST/PLUGIN/UI state — the
// kernel session state stays in kstate_json and never flows here.
// ------------------------------------------------------------------

export function setSessionExt(host: PersistHost, sessionId: string, key: string, value: unknown): void {
    host.liveShadow().setSessionExt(sessionId, key, value);
}

export function getSessionExt(host: PersistHost, sessionId: string, key: string): unknown {
    return host.liveShadow().getSessionExt(sessionId, key);
}

export function listSessionExt(host: PersistHost, sessionId: string): { key: string; value: unknown; updatedAt: number }[] {
    return host.liveShadow().listSessionExt(sessionId);
}

export function deleteSessionExt(host: PersistHost, sessionId: string, key?: string): number {
    return host.liveShadow().deleteSessionExt(sessionId, key);
}

export function setKv(host: PersistHost, namespace: string, key: string, value: unknown): void {
    host.liveShadow().setKv(namespace, key, value);
}

export function getKv(host: PersistHost, namespace: string, key: string): unknown {
    return host.liveShadow().getKv(namespace, key);
}

export function listKv(
    host: PersistHost,
    namespace?: string,
    keyPrefix?: string,
): { namespace: string; key: string; value: unknown; updatedAt: number }[] {
    return host.liveShadow().listKv(namespace, keyPrefix);
}

export function deleteKv(host: PersistHost, namespace: string, key?: string): number {
    return host.liveShadow().deleteKv(namespace, key);
}

export function clearPersistedConflictEvents(
    host: PersistHost,
    sessionId?: string,
): { events: number; sessions: number; found: boolean; clearedById: Record<string, number> } {
    if (!host.shadow) return { events: 0, sessions: 0, found: false, clearedById: {} };
    return host.shadow.clearConflictEvents(sessionId);
}

export function setKvAsync(host: PersistHost, namespace: string, key: string, value: unknown): Promise<void> {
    host.liveShadow().setKv(namespace, key, value);
    return Promise.resolve();
}

export function getKvAsync(host: PersistHost, namespace: string, key: string): Promise<unknown> {
    return Promise.resolve(host.liveShadow().getKv(namespace, key));
}

export function listKvAsync(
    host: PersistHost,
    namespace?: string,
    keyPrefix?: string,
): Promise<{ namespace: string; key: string; value: unknown; updatedAt: number }[]> {
    return Promise.resolve(host.liveShadow().listKv(namespace, keyPrefix));
}

export function deleteKvAsync(host: PersistHost, namespace: string, key?: string): Promise<number> {
    return Promise.resolve(host.liveShadow().deleteKv(namespace, key));
}
