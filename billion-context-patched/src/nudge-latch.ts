import { createHash } from "node:crypto";
import type { CoreMessage } from "acp-kernel";

/**
 * Cache-friendly Google nudge latching.
 *
 * On the Google / v1internal wire, `appendGoogleNudge` merges an ephemeral
 * routine nudge into the trailing user/tool `GoogleContent`. If the model
 * ignores that nudge and continues working, removing the nudge text from that
 * message on the next turn rewrites `contents[prevLast]`, which causes Google's
 * implicit prefix cache to collapse back to system+tools (~22K) on ~48% of
 * ignored-nudge turns (300K-400K uncached tokens re-billed).
 *
 * Latching preserves the exact delivered nudge text in place on its anchor
 * message until a later compression fold covers the anchor (or the client
 * rewinds/drops the anchor message), keeping `contents[0..prevLast]` byte-for-
 * byte identical across turns without mutating `session.state`, `messages`, or
 * `compress-audit` inputs.
 */
interface LatchedNudgeEntry {
    /** Stable `CoreMessage.id` of the trailing user/tool message that received the nudge. */
    anchorId: string;
    /** Exact nudge text delivered via `appendGoogleNudge` on the injecting turn. */
    text: string;
    /** Epoch ms when this latch was committed after upstream settlement. */
    latchedAt: number;
    /** Version proof for a proactive historical fact. Absent on ordinary tails. */
    recallStamp?: string;
    /** Optional intra-turn attachment sequence when mixed text+media tails share one timestamp. */
    batchOrder?: number;
}

export interface PendingNudgeLatch {
    anchorId: string;
    text: string;
    recallStamp?: string;
    batchOrder?: number;
    /** True for true-emergency (>= emergencyThresholdPct) nudges that are
     *  allowed to use the dedicated emergency reserve above `MAX_LATCHED_NUDGES`
     *  so an already-delivered emergency nudge never disappears on the next turn. */
    emergency?: boolean;
    /** True when context pressure is in the high-pressure band, granting
     *  `MAX_HIGH_PRESSURE_BONUS_SLOTS` (+2, up to 10 total) without raising
     *  the routine `MAX_LATCHED_NUDGES` cap of 8. */
    highPressure?: boolean;
}

export interface PendingMediaTailLatch {
    anchorId: string;
    text: string;
    imageBase64: string;
    imageMediaType: string;
    batchOrder?: number;
}

export interface LatchedMediaTailEntry {
    anchorId: string;
    text: string;
    imageBase64: string;
    imageMediaType: string;
    latchedAt: number;
    batchOrder?: number;
}

type TransientMediaTailStore = { latchedMediaTails?: LatchedMediaTailEntry[] } | undefined;

type MediaCoreMessage = CoreMessage & { imageBase64?: string; imageMediaType?: string };

/** Deterministic fold-state fingerprint covering both newly created blocks and
 *  in-place refolds (`applyRefolds`, which keeps `blocks.length` unchanged but
 *  assigns a fresh `runId`). Deliberately excludes `active`/`restoredInline`
 *  so a pure `decompress` turn is never misclassified as a fold. */
export function compressFoldSignature(state: {
    blocks: readonly { blockId: string; runId: string }[];
}): string {
    return state.blocks
        .map((b) => `${b.blockId}:${b.runId}`)
        .join("|");
}

/** Upper bound on simultaneously latched nudges per session. When reached, new
 *  nudges are not latched — existing entries are NEVER evicted mid-history,
 *  because deleting an older latched entry would rewrite an earlier prefix. */
export const MAX_LATCHED_NUDGES = 8;
/** Bonus latch slots above `MAX_LATCHED_NUDGES` granted in high-pressure bands
 *  (up to 10 total) while preserving the routine 8-slot cap. */
export const MAX_HIGH_PRESSURE_BONUS_SLOTS = 2;
/** Dedicated reserve slots above `MAX_LATCHED_NUDGES` so true-emergency nudges
 *  that bypass the routine cap still latch and never trigger a next-turn double
 *  prefix-cache invalidation. */
export const MAX_EMERGENCY_LATCHED_NUDGES = 4;

/** Resolve the effective latch cap for a nudge tier:
 *  routine = 8, highPressure = 10, emergency = 12 (emergency outranks highPressure). */
export function effectiveNudgeLatchCap(opts?: { emergency?: boolean; highPressure?: boolean }): number {
    if (opts?.emergency) return MAX_LATCHED_NUDGES + MAX_EMERGENCY_LATCHED_NUDGES;
    if (opts?.highPressure) return MAX_LATCHED_NUDGES + MAX_HIGH_PRESSURE_BONUS_SLOTS;
    return MAX_LATCHED_NUDGES;
}

/** Upper bound on simultaneously latched deferred tails (retrievals & drop
 *  notes) per session and their combined char budget. When either cap is
 *  reached, new tails are not latched — existing entries are NEVER evicted
 *  mid-history so older prefixes stay byte-identical. */
export const MAX_LATCHED_TAILS = 48;
export const MAX_LATCHED_TAIL_CHARS = 512_000;
/** Upper bound on simultaneously latched deferred media tails (in-memory transient). */
export const MAX_LATCHED_MEDIA_TAILS = 8;
export const MAX_LATCHED_MEDIA_TAIL_BYTES = 16 * 1024 * 1024;

export function mediaFingerprint(imageBase64: string): string {
    return createHash("sha256").update(imageBase64).digest("hex");
}

const LATCHED_NUDGES_KEY = "latchedNudges";
const LATCHED_TAILS_KEY = "latchedTails";
const LATCHED_MSG_ID_PREFIX = "acp_latched_nudge_";

function isValidEntry(v: unknown): v is LatchedNudgeEntry {
    if (!v || typeof v !== "object" || Array.isArray(v)) return false;
    const r = v as Record<string, unknown>;
    return (
        typeof r.anchorId === "string" &&
        r.anchorId.length > 0 &&
        typeof r.text === "string" &&
        r.text.length > 0 &&
        typeof r.latchedAt === "number" &&
        Number.isFinite(r.latchedAt) &&
        (r.batchOrder === undefined || (typeof r.batchOrder === "number" && Number.isFinite(r.batchOrder)))
    );
}

function isValidMediaEntry(v: unknown): v is LatchedMediaTailEntry {
    if (!v || typeof v !== "object" || Array.isArray(v)) return false;
    const r = v as Record<string, unknown>;
    return (
        typeof r.anchorId === "string" &&
        r.anchorId.length > 0 &&
        typeof r.text === "string" &&
        typeof r.imageBase64 === "string" &&
        r.imageBase64.length > 0 &&
        typeof r.imageMediaType === "string" &&
        r.imageMediaType.length > 0 &&
        typeof r.latchedAt === "number" &&
        Number.isFinite(r.latchedAt) &&
        (r.batchOrder === undefined || (typeof r.batchOrder === "number" && Number.isFinite(r.batchOrder)))
    );
}

function readEntriesForKey(
    metadata: Record<string, unknown> | undefined,
    key: string,
): LatchedNudgeEntry[] {
    if (!metadata || typeof metadata !== "object") return [];
    const raw = metadata[key];
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const out: LatchedNudgeEntry[] = [];
    for (const item of raw) {
        if (isValidEntry(item)) out.push(item);
    }
    return out;
}

function hasEntryAtForKey(
    metadata: Record<string, unknown> | undefined,
    key: string,
    anchorId: string,
    text?: string,
): boolean {
    if (!anchorId) return false;
    const entries = readEntriesForKey(metadata, key);
    for (const e of entries) {
        if (e.anchorId !== anchorId) continue;
        if (text === undefined || e.text === text) return true;
    }
    return false;
}

function commitEntryForKey(
    metadata: Record<string, unknown>,
    key: string,
    pending: PendingNudgeLatch,
    maxCount: number,
    maxChars: number | undefined,
    nowMs: number,
): boolean {
    if (!pending.anchorId || !pending.text) return false;
    const existing = readEntriesForKey(metadata, key);
    if (existing.some((e) => e.anchorId === pending.anchorId && e.text === pending.text)) {
        return false;
    }
    if (existing.length >= maxCount) {
        return false;
    }
    if (maxChars !== undefined) {
        let totalChars = 0;
        for (const e of existing) totalChars += e.text.length;
        if (totalChars + pending.text.length > maxChars) {
            return false;
        }
    }
    metadata[key] = [
        ...existing,
        {
            anchorId: pending.anchorId,
            text: pending.text,
            latchedAt: nowMs,
            ...(pending.recallStamp ? { recallStamp: pending.recallStamp } : {}),
            ...(typeof pending.batchOrder === "number" && Number.isFinite(pending.batchOrder)
                ? { batchOrder: pending.batchOrder }
                : {}),
        },
    ];
    return true;
}

function pruneEntriesByPredicate(
    metadata: Record<string, unknown>,
    key: string,
    keep: (entry: LatchedNudgeEntry) => boolean,
): number {
    if (!(key in metadata)) return 0;
    const existing = readEntriesForKey(metadata, key);
    if (existing.length === 0) {
        delete metadata[key];
        return 0;
    }
    const kept = existing.filter(keep);
    const removed = existing.length - kept.length;
    if (removed === 0) return 0;
    if (kept.length === 0) {
        delete metadata[key];
    } else {
        metadata[key] = kept;
    }
    return removed;
}

/** Read persisted latched nudges defensively from `session.metadata`. */
export function readLatchedNudges(metadata: Record<string, unknown> | undefined): LatchedNudgeEntry[] {
    return readEntriesForKey(metadata, LATCHED_NUDGES_KEY);
}

/** Read persisted latched deferred tails defensively from `session.metadata`. */
export function readLatchedTails(metadata: Record<string, unknown> | undefined): LatchedNudgeEntry[] {
    return readEntriesForKey(metadata, LATCHED_TAILS_KEY);
}

/** Read transient latched deferred media tails defensively from `session.transient`. */
export function readLatchedMediaTails(transient: TransientMediaTailStore): LatchedMediaTailEntry[] {
    if (!transient || typeof transient !== "object") return [];
    const raw = transient.latchedMediaTails;
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const out: LatchedMediaTailEntry[] = [];
    for (const item of raw) {
        if (isValidMediaEntry(item)) out.push(item);
    }
    return out;
}

/** Read all latched entries in exact Round-1 wire injection order: deferred tails (text + media) first, then nudges. */
export function readAllLatchedEntries(
    metadata: Record<string, unknown> | undefined,
    transient?: TransientMediaTailStore,
): (LatchedNudgeEntry | LatchedMediaTailEntry)[] {
    const tails = readLatchedTails(metadata);
    const mediaTails = readLatchedMediaTails(transient);
    const nudges = readLatchedNudges(metadata);
    if (mediaTails.length === 0) {
        if (tails.length === 0) return nudges;
        if (nudges.length === 0) return tails;
        return [...tails, ...nudges];
    }
    const combined = [
        ...tails.map((e, i) => ({ e: e as LatchedNudgeEntry | LatchedMediaTailEntry, kindRank: 0, i })),
        ...mediaTails.map((e, i) => ({ e: e as LatchedNudgeEntry | LatchedMediaTailEntry, kindRank: 1, i })),
    ]
        .sort(
            (a, b) =>
                a.e.latchedAt - b.e.latchedAt ||
                (a.e.batchOrder ?? 0) - (b.e.batchOrder ?? 0) ||
                a.kindRank - b.kindRank ||
                a.i - b.i,
        )
        .map((x) => x.e);
    return nudges.length === 0 ? combined : [...combined, ...nudges];
}

/** Pick the stable `CoreMessage.id` anchor for a trailing Google user/tool turn.
 *  Returns `undefined` when the trailing message is assistant-side or synthetic,
 *  meaning `appendGoogleNudge` created a standalone turn rather than merging
 *  into an existing client message. */
export function findGoogleNudgeAnchorId(messages: readonly CoreMessage[]): string | undefined {
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (!m) continue;
        if (m.role === "assistant") return undefined;
        if (typeof m.id === "string" && m.id.length > 0 && !m.id.startsWith("acp_")) {
            return m.id;
        }
    }
    return undefined;
}

/** Check whether `anchorId` already carries a latched nudge (optionally matching exact text). */
export function hasLatchedNudgeAt(
    metadata: Record<string, unknown> | undefined,
    anchorId: string,
    text?: string,
): boolean {
    return hasEntryAtForKey(metadata, LATCHED_NUDGES_KEY, anchorId, text);
}

/** Return true when a Google nudge can still be latched without exceeding
 *  its tier cap (`MAX_LATCHED_NUDGES` routine = 8, +`MAX_HIGH_PRESSURE_BONUS_SLOTS`
 *  = 10 under `highPressure`, +`MAX_EMERGENCY_LATCHED_NUDGES` = 12 under `emergency`)
 *  or when `(anchorId, text)` is already latched. */
export function canLatchNudge(
    metadata: Record<string, unknown> | undefined,
    anchorId?: string,
    text?: string,
    opts?: { emergency?: boolean; highPressure?: boolean },
): boolean {
    const existing = readEntriesForKey(metadata, LATCHED_NUDGES_KEY);
    const cap = effectiveNudgeLatchCap(opts);
    if (existing.length < cap) return true;
    return Boolean(
        anchorId &&
        text &&
        existing.some((e) => e.anchorId === anchorId && e.text === text),
    );
}

/** Check whether `anchorId` already carries a latched deferred tail (optionally matching exact text). */
export function hasLatchedTailAt(
    metadata: Record<string, unknown> | undefined,
    anchorId: string,
    text?: string,
): boolean {
    return hasEntryAtForKey(metadata, LATCHED_TAILS_KEY, anchorId, text);
}

/** Check whether `anchorId` already carries a transient latched media tail. */
export function hasLatchedMediaTailAt(
    transient: TransientMediaTailStore,
    anchorId: string,
    text?: string,
    imageBase64?: string,
): boolean {
    if (!anchorId) return false;
    const entries = readLatchedMediaTails(transient);
    for (const e of entries) {
        if (e.anchorId !== anchorId) continue;
        if (text !== undefined && e.text !== text) continue;
        if (imageBase64 !== undefined && e.imageBase64 !== imageBase64) continue;
        return true;
    }
    return false;
}

/** Return true when a Google deferred tail can still be latched without exceeding
 *  `MAX_LATCHED_TAILS` / `MAX_LATCHED_TAIL_CHARS` (or is already latched at `(anchorId, text)`). */
export function canLatchTail(
    metadata: Record<string, unknown> | undefined,
    anchorId: string,
    text: string,
): boolean {
    if (!anchorId || !text) return false;
    const existing = readEntriesForKey(metadata, LATCHED_TAILS_KEY);
    if (existing.some((e) => e.anchorId === anchorId && e.text === text)) {
        return true;
    }
    if (existing.length >= MAX_LATCHED_TAILS) return false;
    let totalChars = 0;
    for (const e of existing) totalChars += e.text.length;
    return totalChars + text.length <= MAX_LATCHED_TAIL_CHARS;
}

/** Commit a delivered nudge into sparse `session.metadata.latchedNudges`.
 *  Idempotent on `(anchorId, text)`; caps at the tier cap (routine 8,
 *  `highPressure` 10, `emergency` 12) without evicting older entries.
 *  Returns `true` iff metadata was mutated. */
export function commitLatchedNudge(
    metadata: Record<string, unknown>,
    pending: PendingNudgeLatch,
    nowMs: number = Date.now(),
    opts?: { emergency?: boolean; highPressure?: boolean },
): boolean {
    const cap = effectiveNudgeLatchCap({
        emergency: pending.emergency || opts?.emergency,
        highPressure: pending.highPressure || opts?.highPressure,
    });
    return commitEntryForKey(metadata, LATCHED_NUDGES_KEY, pending, cap, undefined, nowMs);
}

/** Commit a delivered deferred tail (retrieval/drop-note) into sparse
 *  `session.metadata.latchedTails`. Idempotent on `(anchorId, text)`; caps at
 *  `MAX_LATCHED_TAILS` and `MAX_LATCHED_TAIL_CHARS` without evicting older entries. */
export function commitLatchedTail(
    metadata: Record<string, unknown>,
    pending: PendingNudgeLatch,
    nowMs: number = Date.now(),
): boolean {
    return commitEntryForKey(metadata, LATCHED_TAILS_KEY, pending, MAX_LATCHED_TAILS, MAX_LATCHED_TAIL_CHARS, nowMs);
}

/** Commit a delivered deferred media tail into `session.transient.latchedMediaTails`.
 *  Idempotent on `(anchorId, text, imageBase64)`; bounded by `MAX_LATCHED_MEDIA_TAILS`
 *  and `MAX_LATCHED_MEDIA_TAIL_BYTES` without evicting older entries. */
export function commitLatchedMediaTail(
    transient: { latchedMediaTails?: LatchedMediaTailEntry[] } | undefined,
    pending: PendingMediaTailLatch,
    nowMs: number = Date.now(),
): boolean {
    if (!transient || !pending.anchorId || !pending.imageBase64) return false;
    const existing = readLatchedMediaTails(transient);
    if (
        existing.some(
            (e) =>
                e.anchorId === pending.anchorId &&
                e.text === pending.text &&
                e.imageBase64 === pending.imageBase64,
        )
    ) {
        return false;
    }
    if (existing.length >= MAX_LATCHED_MEDIA_TAILS) return false;
    let totalBytes = 0;
    for (const e of existing) totalBytes += e.imageBase64.length;
    if (totalBytes + pending.imageBase64.length > MAX_LATCHED_MEDIA_TAIL_BYTES) return false;
    transient.latchedMediaTails = [
        ...existing,
        {
            anchorId: pending.anchorId,
            text: pending.text,
            imageBase64: pending.imageBase64,
            imageMediaType: pending.imageMediaType || "image/png",
            latchedAt: nowMs,
            ...(typeof pending.batchOrder === "number" && Number.isFinite(pending.batchOrder)
                ? { batchOrder: pending.batchOrder }
                : {}),
        },
    ];
    return true;
}

/** Prune latched nudges whose `anchorId` is no longer present in `liveIds`
 *  (e.g. folded into a compression block or rewound by the client). Keeps
 *  `metadata.latchedNudges` sparse by deleting the key when empty. */
export function pruneLatchedNudges(
    metadata: Record<string, unknown>,
    liveIds: ReadonlySet<string>,
): number {
    return pruneEntriesByPredicate(metadata, LATCHED_NUDGES_KEY, (e) => liveIds.has(e.anchorId));
}

/** Recycle stale latched nudges whose anchor sits at or after `firstMutatedIndex`
 *  when a sanctioned prefix rewrite (e.g. emergency-snip or batch-prune) already
 *  invalidated that suffix. Entries strictly before `firstMutatedIndex` remain
 *  untouched so the surviving hot prefix stays byte-identical. */
export function pruneLatchedNudgesAtOrAfter(
    metadata: Record<string, unknown>,
    messages: readonly CoreMessage[],
    firstMutatedIndex: number,
): number {
    if (!Number.isFinite(firstMutatedIndex) || firstMutatedIndex < 0) return 0;
    const start = Math.floor(firstMutatedIndex);
    if (start >= messages.length) return 0;
    const invalidatedIds = new Set<string>();
    for (let i = start; i < messages.length; i++) {
        const id = messages[i]?.id;
        if (typeof id === "string" && id.length > 0) invalidatedIds.add(id);
    }
    if (invalidatedIds.size === 0) return 0;
    return pruneEntriesByPredicate(metadata, LATCHED_NUDGES_KEY, (e) => !invalidatedIds.has(e.anchorId));
}

/** Prune latched tails whose `anchorId` is no longer present in `liveIds`.
 *  Keeps `metadata.latchedTails` sparse by deleting the key when empty. */
export function pruneLatchedTails(
    metadata: Record<string, unknown>,
    liveIds: ReadonlySet<string>,
): number {
    return pruneEntriesByPredicate(metadata, LATCHED_TAILS_KEY, (e) => liveIds.has(e.anchorId));
}

/** Filtering for a send stays read-only. Only a full, same-origin main turn
 *  may discard superseded facts. readAllLatchedEntries retains entry identity. */
export function pruneUnverifiedRecallTails(
    metadata: Record<string, unknown>,
    verified: readonly (LatchedNudgeEntry | LatchedMediaTailEntry)[],
): number {
    return pruneEntriesByPredicate(metadata, LATCHED_TAILS_KEY, (e) => !e.recallStamp || verified.includes(e));
}

/** Prune latched nudges whose `anchorId` is now covered by an active fold block. */
export function pruneCoveredLatchedNudges(
    metadata: Record<string, unknown>,
    coveredIds: ReadonlySet<string> | undefined,
): number {
    if (!coveredIds || coveredIds.size === 0) return 0;
    return pruneEntriesByPredicate(metadata, LATCHED_NUDGES_KEY, (e) => !coveredIds.has(e.anchorId));
}

/** Prune latched tails whose `anchorId` is now covered by an active fold block. */
export function pruneCoveredLatchedTails(
    metadata: Record<string, unknown>,
    coveredIds: ReadonlySet<string> | undefined,
): number {
    if (!coveredIds || coveredIds.size === 0) return 0;
    return pruneEntriesByPredicate(metadata, LATCHED_TAILS_KEY, (e) => !coveredIds.has(e.anchorId));
}

function pruneMediaEntriesByPredicate(
    transient: TransientMediaTailStore,
    keep: (entry: LatchedMediaTailEntry) => boolean,
): number {
    if (!transient || !("latchedMediaTails" in transient)) return 0;
    const existing = readLatchedMediaTails(transient);
    if (existing.length === 0) {
        delete transient.latchedMediaTails;
        return 0;
    }
    const kept = existing.filter(keep);
    const removed = existing.length - kept.length;
    if (removed === 0) return 0;
    if (kept.length === 0) delete transient.latchedMediaTails;
    else transient.latchedMediaTails = kept;
    return removed;
}

export function pruneLatchedMediaTails(
    transient: TransientMediaTailStore,
    liveIds: ReadonlySet<string>,
): number {
    return pruneMediaEntriesByPredicate(transient, (e) => liveIds.has(e.anchorId));
}

export function pruneCoveredLatchedMediaTails(
    transient: TransientMediaTailStore,
    coveredIds: ReadonlySet<string> | undefined,
): number {
    if (!coveredIds || coveredIds.size === 0) return 0;
    return pruneMediaEntriesByPredicate(transient, (e) => !coveredIds.has(e.anchorId));
}

interface ReplayLatchedNudgesResult<T extends CoreMessage> {
    messages: (T | CoreMessage)[];
    replayedTexts: string[];
    replayedMediaFingerprints: string[];
    droppedCount: number;
}

interface ReplayEntryPayload {
    text: string;
    imageBase64?: string;
    imageMediaType?: string;
}

/**
 * Project latched nudges into an egress `CoreMessage[]` view right before
 * `coreToGoogle`. Each surviving entry is inserted at the end of the contiguous
 * non-assistant run containing its `anchorId` so `coreToGoogle`'s `flushUser`
 * produces the exact same `normalizeGoogleUserPartOrder` output as
 * `appendGoogleNudge` did on the original injecting turn.
 */
export function replayLatchedNudgesToMessages<T extends CoreMessage>(
    messages: readonly T[],
    entries: readonly { anchorId: string; text: string; imageBase64?: string; imageMediaType?: string }[],
): ReplayLatchedNudgesResult<T> {
    if (entries.length === 0 || messages.length === 0) {
        return {
            messages: messages as (T | CoreMessage)[],
            replayedTexts: [],
            replayedMediaFingerprints: [],
            droppedCount: entries.length,
        };
    }
    const idToIndex = new Map<string, number>();
    for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        if (m && typeof m.id === "string" && m.id.length > 0 && !idToIndex.has(m.id)) {
            idToIndex.set(m.id, i);
        }
    }

    // Map insertion index (end of the contiguous non-assistant run containing anchorId) -> payloads.
    const insertions = new Map<number, ReplayEntryPayload[]>();
    let droppedCount = 0;
    const replayedTexts: string[] = [];
    const replayedMediaFingerprints: string[] = [];

    for (const entry of entries) {
        const anchorIdx = idToIndex.get(entry.anchorId);
        if (anchorIdx === undefined) {
            droppedCount++;
            continue;
        }
        const anchorMsg = messages[anchorIdx];
        if (!anchorMsg || anchorMsg.role === "assistant") {
            droppedCount++;
            continue;
        }
        // Advance to the end of the contiguous non-assistant run (which coreToGoogle
        // merges into one GoogleContent) so the latched text/media lands in the exact same
        // slot as appendGoogleNudge / inlineData attachment placed it on Turn T.
        let runEnd = anchorIdx;
        while (runEnd + 1 < messages.length && messages[runEnd + 1]?.role !== "assistant") {
            runEnd++;
        }
        const entryImg = typeof entry.imageBase64 === "string" && entry.imageBase64.length > 0
            ? entry.imageBase64
            : undefined;
        // Idempotency guard: skip if the same synthetic nudge or tail note/media already sits in this run.
        let alreadyInRun = false;
        for (let k = anchorIdx; k <= runEnd; k++) {
            const cur = messages[k] as MediaCoreMessage | undefined;
            if (
                cur &&
                (cur.id.startsWith(LATCHED_MSG_ID_PREFIX) || cur.id.startsWith("acp_tail_")) &&
                cur.text === entry.text &&
                (typeof cur.imageBase64 === "string" && cur.imageBase64.length > 0 ? cur.imageBase64 : undefined) === entryImg
            ) {
                alreadyInRun = true;
                break;
            }
        }
        if (alreadyInRun) continue;
        let bucket = insertions.get(runEnd);
        if (!bucket) {
            bucket = [];
            insertions.set(runEnd, bucket);
        }
        if (!bucket.some((b) => b.text === entry.text && b.imageBase64 === entryImg)) {
            bucket.push({
                text: entry.text,
                ...(entryImg
                    ? { imageBase64: entryImg, imageMediaType: entry.imageMediaType ?? "image/png" }
                    : {}),
            });
            if (entry.text.length > 0) replayedTexts.push(entry.text);
            if (entryImg) replayedMediaFingerprints.push(mediaFingerprint(entryImg));
        }
    }

    if (insertions.size === 0) {
        return {
            messages: messages as (T | CoreMessage)[],
            replayedTexts: [],
            replayedMediaFingerprints: [],
            droppedCount,
        };
    }

    const out: (T | CoreMessage)[] = [];
    let seq = 0;
    for (let i = 0; i < messages.length; i++) {
        out.push(messages[i]!);
        const items = insertions.get(i);
        if (items) {
            for (const item of items) {
                const msg: MediaCoreMessage = {
                    id: `${LATCHED_MSG_ID_PREFIX}${seq++}`,
                    role: "user",
                    contentType: "text",
                    text: item.text,
                    ...(item.imageBase64
                        ? { imageBase64: item.imageBase64, imageMediaType: item.imageMediaType ?? "image/png" }
                        : {}),
                };
                out.push(msg);
            }
        }
    }
    return { messages: out, replayedTexts, replayedMediaFingerprints, droppedCount };
}
