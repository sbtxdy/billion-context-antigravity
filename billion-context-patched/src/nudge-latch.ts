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
}

export interface PendingNudgeLatch {
    anchorId: string;
    text: string;
}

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

const LATCHED_NUDGES_KEY = "latchedNudges";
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
        Number.isFinite(r.latchedAt)
    );
}

/** Read persisted latched nudges defensively from `session.metadata`. */
export function readLatchedNudges(metadata: Record<string, unknown> | undefined): LatchedNudgeEntry[] {
    if (!metadata || typeof metadata !== "object") return [];
    const raw = metadata[LATCHED_NUDGES_KEY];
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const out: LatchedNudgeEntry[] = [];
    for (const item of raw) {
        if (isValidEntry(item)) out.push(item);
    }
    return out;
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
    if (!anchorId) return false;
    const entries = readLatchedNudges(metadata);
    for (const e of entries) {
        if (e.anchorId !== anchorId) continue;
        if (text === undefined || e.text === text) return true;
    }
    return false;
}

/** Commit a delivered nudge into sparse `session.metadata.latchedNudges`.
 *  Idempotent on `(anchorId, text)`; caps at `MAX_LATCHED_NUDGES` without
 *  evicting older entries. Returns `true` iff metadata was mutated. */
export function commitLatchedNudge(
    metadata: Record<string, unknown>,
    pending: PendingNudgeLatch,
    nowMs: number = Date.now(),
): boolean {
    if (!pending.anchorId || !pending.text) return false;
    const existing = readLatchedNudges(metadata);
    if (existing.some((e) => e.anchorId === pending.anchorId && e.text === pending.text)) {
        return false;
    }
    if (existing.length >= MAX_LATCHED_NUDGES) {
        return false;
    }
    metadata[LATCHED_NUDGES_KEY] = [
        ...existing,
        { anchorId: pending.anchorId, text: pending.text, latchedAt: nowMs },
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
    if (!(LATCHED_NUDGES_KEY in metadata)) return 0;
    const existing = readLatchedNudges(metadata);
    if (existing.length === 0) {
        delete metadata[LATCHED_NUDGES_KEY];
        return 0;
    }
    const kept = existing.filter((e) => liveIds.has(e.anchorId));
    const removed = existing.length - kept.length;
    if (removed === 0) return 0;
    if (kept.length === 0) {
        delete metadata[LATCHED_NUDGES_KEY];
    } else {
        metadata[LATCHED_NUDGES_KEY] = kept;
    }
    return removed;
}

/** Prune latched nudges whose `anchorId` is now covered by an active fold block. */
export function pruneCoveredLatchedNudges(
    metadata: Record<string, unknown>,
    coveredIds: ReadonlySet<string> | undefined,
): number {
    if (!coveredIds || coveredIds.size === 0 || !(LATCHED_NUDGES_KEY in metadata)) return 0;
    const existing = readLatchedNudges(metadata);
    if (existing.length === 0) {
        delete metadata[LATCHED_NUDGES_KEY];
        return 0;
    }
    const kept = existing.filter((e) => !coveredIds.has(e.anchorId));
    const removed = existing.length - kept.length;
    if (removed === 0) return 0;
    if (kept.length === 0) {
        delete metadata[LATCHED_NUDGES_KEY];
    } else {
        metadata[LATCHED_NUDGES_KEY] = kept;
    }
    return removed;
}

interface ReplayLatchedNudgesResult<T extends CoreMessage> {
    messages: (T | CoreMessage)[];
    replayedTexts: string[];
    droppedCount: number;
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
    entries: readonly Pick<LatchedNudgeEntry, "anchorId" | "text">[],
): ReplayLatchedNudgesResult<T> {
    if (entries.length === 0 || messages.length === 0) {
        return {
            messages: messages as (T | CoreMessage)[],
            replayedTexts: [],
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

    // Map insertion index (end of the contiguous non-assistant run containing anchorId) -> texts.
    const insertions = new Map<number, string[]>();
    let droppedCount = 0;
    const replayedTexts: string[] = [];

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
        // merges into one GoogleContent) so the latched text lands in the exact same
        // slot as appendGoogleNudge placed it on Turn T.
        let runEnd = anchorIdx;
        while (runEnd + 1 < messages.length && messages[runEnd + 1]?.role !== "assistant") {
            runEnd++;
        }
        // Idempotency guard: skip if the same synthetic nudge text already sits in this run.
        let alreadyInRun = false;
        for (let k = anchorIdx; k <= runEnd; k++) {
            const cur = messages[k];
            if (cur && cur.id.startsWith(LATCHED_MSG_ID_PREFIX) && cur.text === entry.text) {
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
        if (!bucket.includes(entry.text)) {
            bucket.push(entry.text);
            replayedTexts.push(entry.text);
        }
    }

    if (insertions.size === 0) {
        return {
            messages: messages as (T | CoreMessage)[],
            replayedTexts: [],
            droppedCount,
        };
    }

    const out: (T | CoreMessage)[] = [];
    let seq = 0;
    for (let i = 0; i < messages.length; i++) {
        out.push(messages[i]!);
        const texts = insertions.get(i);
        if (texts) {
            for (const text of texts) {
                out.push({
                    id: `${LATCHED_MSG_ID_PREFIX}${seq++}`,
                    role: "user",
                    contentType: "text",
                    text,
                });
            }
        }
    }
    return { messages: out, replayedTexts, droppedCount };
}
