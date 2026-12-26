import { createHash } from "node:crypto";
import { ClusterCounter, deriveCanonicalMessageId, type BiliMessage, type GooglePart } from "acp-kernel/wire";
import { normalizedIdentity, type FoldAnchor } from "../fold-reconcile.js";
import { coveredRealHistoryIds, type Session } from "../session.js";

const MEDIA_TOOL_RESULT_IDS_KEY = "mediaToolResultIds";
const MAX_MEDIA_TOOL_RESULT_RECORDS = 512;

interface MediaToolResultRecord {
    id: string;
    toolName: string;
    textHash: string;
}

function hashMediaToolText(text: string): string {
    return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function baseId(id: string): string {
    return id.replace(/_\d+$/, "");
}

// The parser also pairs id-less results with position-derived call IDs.
// Those IDs can change owners after a head trim and cannot attest continuity.
function wireCall(m: BiliMessage): string | undefined {
    if (m.contentType !== "tool-result") return;
    const id = (m.rawGoogleParts?.[0] as GooglePart | undefined)?.functionResponse?.id;
    return typeof id === "string" && id.trim() && id === m.toolCallId ? id : undefined;
}

function readRecords(session: Session): Map<string, MediaToolResultRecord> {
    const raw = session.metadata[MEDIA_TOOL_RESULT_IDS_KEY];
    const records = new Map<string, MediaToolResultRecord>();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return records;
    for (const [call, value] of Object.entries(raw)) {
        const rec = value as Partial<MediaToolResultRecord> | null;
        if (typeof rec?.id === "string" && /^h_[0-9a-f]{16}(?:_\d+)?$/.test(rec.id) &&
            typeof rec.toolName === "string" && typeof rec.textHash === "string") {
            records.set(call, { id: rec.id, toolName: rec.toolName, textHash: rec.textHash });
        }
    }
    return records;
}

type SnapshotMessage = BiliMessage & { googleMediaTextHash?: string };

// The stored text can already have passed through ingest cleaning or CCR.
// Keep the pre-clean witness on those media rows only, never their raw text.
export function googleMediaSnapshot(raw: BiliMessage[], cleaned: BiliMessage[]): BiliMessage[] {
    if (raw === cleaned) return cleaned;
    let out: SnapshotMessage[] | undefined;
    for (let i = 0; i < raw.length; i++) {
        const m = raw[i]!, saved = cleaned[i];
        if (saved?.id !== m.id || saved.text === m.text || m.contentType !== "tool-result" || !m.rawGoogleParts) continue;
        if (baseId(m.id) === deriveCanonicalMessageId("tool", "tool-result", m.text ?? "", { toolName: m.toolName })) continue;
        out ??= cleaned.slice();
        out[i] = { ...saved, googleMediaTextHash: hashMediaToolText(m.text ?? "") };
    }
    return out ?? cleaned;
}

function sameSnapshotText(before: SnapshotMessage, raw: BiliMessage, hash?: string): boolean {
    return before.googleMediaTextHash
        ? before.googleMediaTextHash === (hash ?? hashMediaToolText(raw.text ?? ""))
        : before.text === raw.text;
}

// Older calls still on the wire can outlive the bounded metadata table.
// Match a unique, explicit owner against the last snapshot without promoting
// it on every resend (which would evict another live call on every turn).
function snapshotOwners(session: Session, records: Map<string, MediaToolResultRecord>) {
    const byCall = new Map<string, SnapshotMessage | null>();
    for (const prior of session.lastMessages ?? []) {
        const call = wireCall(prior);
        if (!call || records.has(call)) continue;
        byCall.set(call, byCall.has(call) ? null : prior);
    }
    return byCall;
}

// Without a unique wire owner an equal image hash alone is insufficient.
// For both repeated explicit tags and calls without a response ID,
// require the old prefix through the last sibling of the call as well: after
// a trim even the first callee, its arguments and its index can all match.
function positionalOwners(last: BiliMessage[], current: BiliMessage[]) {
    const slots = new Map<number, BiliMessage>();
    if (current.length < last.length) return slots;
    // Group by the caller, never its output. In A,A,B → A,B,tail the
    // last B is evidence of the trim even though its pixels differ from A.
    // An unpaired response uses its own content ID as toolCallId, so only
    // its tool name is stable. A paired synthetic ID encodes the arguments.
    const key = (m: BiliMessage) => {
        const tag = wireCall(m);
        if (tag) return "tag:" + tag;
        const call = baseId(m.toolCallId ?? "");
        return !call || call === baseId(m.id) ? "tool:" + m.toolName : "call:" + call;
    };
    const lastSibling = new Map<string, number>();
    let prefix = 0;
    for (const [i, before] of last.entries()) {
        const next = current[i]!;
        if (before.contentType === "tool-result") lastSibling.set(key(before), i);
        if (prefix !== i || before.contentType !== next.contentType) continue;
        if (before.contentType !== "tool-result") {
            if (before.id === next.id && before.toolCallId === next.toolCallId) prefix++;
            continue;
        }
        // An edit or removal of the payload can leave the call sequence
        // intact. It may corroborate the surrounding slots, but the edited
        // result itself can only reclaim an exact media hash below.
        if (wireCall(before) !== wireCall(next) || before.toolName !== next.toolName) continue;
        if (baseId(before.id) === baseId(next.id) || sameSnapshotText(before, next)) prefix++;
    }
    for (let i = 0; i < prefix; i++) {
        const m = last[i]!;
        if (m.contentType === "tool-result" && lastSibling.get(key(m))! < prefix) slots.set(i, m);
    }
    return slots;
}

// Sessions folded before we kept the media table can still have an unambiguous
// call + normalized text witness. A lite anchor's length alone isn't evidence.
function foldedResults(session: Session): Map<string, { id: string; anchor: FoldAnchor } | null> {
    const byCall = new Map<string, { id: string; anchor: FoldAnchor } | null>();
    const anchors = session.metadata.foldAnchors as Record<string, FoldAnchor> | undefined;
    if (!anchors) return byCall;
    for (const id of coveredRealHistoryIds(session.state.blocks)) {
        const anchor = anchors[id];
        if (!anchor?.t || anchor.c !== "tool-result") continue;
        byCall.set(anchor.t, byCall.has(anchor.t) ? null : { id, anchor });
    }
    return byCall;
}

/** The host can strip just the nested media from a tool response. Reserve
 *  previously observed occurrences BEFORE allocating new ones: otherwise a
 *  later read of the same pixels takes the stripped call's bare ID and its
 *  fold, image ref and pruning receipt. The caller saves metadata together
 *  with the new transcript, never against the previous turn's snapshot. */
export function stabilizeGoogleStrippedMediaToolResults(
    session: Session,
    msgs: BiliMessage[],
    opts?: { readonly?: boolean },
): { messages: BiliMessage[]; stabilized: number; dirty: boolean } {
    const records = readRecords(session);
    const legacy = records.size === 0 && !session.lastMessages;
    const atCapacity = records.size >= MAX_MEDIA_TOOL_RESULT_RECORDS;
    let overflow: ReturnType<typeof snapshotOwners> | undefined;
    const reserved = new Set(Array.from(records.values(), rec => rec.id));
    const claimed = new Set<string>();
    const firstCall = new Map<string, number>();
    const ambiguous = new Set<string>();
    for (let i = 0; i < msgs.length; i++) {
        const call = wireCall(msgs[i]!);
        if (!call) continue;
        if (firstCall.has(call)) ambiguous.add(call);
        else firstCall.set(call, i);
    }
    const pending: { index: number; call?: string; textHash: string }[] = [];
    const compactText = new Set<string>();
    let anchors: ReturnType<typeof foldedResults> | undefined;
    let out: BiliMessage[] | undefined;
    let stabilized = 0;
    let dirty = false;

    function assign(index: number, id: string): void {
        if (msgs[index]!.id === id) return;
        (out ??= msgs.slice())[index] = { ...msgs[index]!, id };
        stabilized++;
    }

    for (let i = 0; i < msgs.length; i++) {
        const m = msgs[i]!;
        if (m.contentType !== "tool-result") continue;
        const call = wireCall(m);
        const fr = (m.rawGoogleParts?.[0] as GooglePart | undefined)?.functionResponse;
        if (!fr) continue;
        const toolName = m.toolName ?? "";
        const hasMedia = Array.isArray(fr.parts) && fr.parts.length > 0;
        // The codec already hashed all payloads. A non-media parts array
        // has the plain canonical ID and must never stand in for a removal.
        if (hasMedia && baseId(m.id) === deriveCanonicalMessageId("tool", "tool-result", m.text ?? "", { toolName })) continue;
        const unique = call !== undefined && !ambiguous.has(call);
        // A later duplicate tag cannot displace the original exact image.
        // Never let a sibling claim it if the first occurrence lost its bytes.
        const rec = call && (unique || (!session.lastMessages && hasMedia && firstCall.get(call) === i)) ? records.get(call) : undefined;
        const prior = !rec && unique && session.metadata.foldAnchors ? (anchors ??= foldedResults(session)).get(call) : undefined;
        const snapshot = atCapacity && unique && !rec ? (overflow ??= snapshotOwners(session, records)).get(call) : undefined;
        if (!hasMedia && !rec && !prior && (!snapshot || baseId(snapshot.id) === baseId(m.id))) continue;
        const textHash = hashMediaToolText(m.text ?? "");
        let id: string | undefined;
        if (rec?.toolName === toolName && rec.textHash === textHash) {
            if (!hasMedia || baseId(rec.id) === baseId(m.id)) id = rec.id;
        } else if (snapshot && !reserved.has(snapshot.id) && snapshot.toolName === toolName &&
            sameSnapshotText(snapshot, m, textHash) &&
            (baseId(snapshot.id) === baseId(m.id)) === hasMedia) {
            id = snapshot.id;
            reserved.add(id);
        } else if (prior && call && (overflow ??= snapshotOwners(session, records)).get(call) !== null) {
            if (!reserved.has(prior.id) && prior.anchor.r === m.role &&
                prior.anchor.b === (m.text?.length ?? 0) && prior.anchor.n === normalizedIdentity(m) &&
                (baseId(prior.id) === baseId(m.id)) === hasMedia) {
                id = prior.id;
                records.set(call, { id, toolName, textHash });
                reserved.add(id);
                dirty = true;
            }
        }
        if (id && !claimed.has(id)) {
            claimed.add(id);
            assign(i, id);
            if (!hasMedia) compactText.add(baseId(m.id));
        } else if (hasMedia) {
            pending.push({ index: i, call, textHash });
        }
    }

    // A removed image also occupies a slot in the plain-text cluster during
    // conversion. Close that gap so unrelated, genuinely text-only calls
    // keep their original ordinals.
    const clusters = new ClusterCounter();
    if (compactText.size) {
        for (let i = 0; i < msgs.length; i++) {
            const m = msgs[i]!;
            if (m.contentType !== "tool-result" || (out && out[i] !== m)) continue;
            const base = baseId(m.id);
            if (compactText.has(base)) assign(i, clusters.next(base));
        }
    }
    // Replacing an image or aging out its table entry does not retire its
    // historical ref, fold or receipt. Only the previous owner may reuse it.
    const covered = pending.length ? coveredRealHistoryIds(session.state.blocks) : undefined;
    const receipts = (session.metadata.batchPrune as { committed?: Record<string, unknown> } | undefined)?.committed;
    // Reserve unchanged siblings before allocating replacements, including
    // when a prior sibling lost media and is restored on a later request.
    const matched = new Set<number>();
    if (session.lastMessages && pending.some(p => !p.call || ambiguous.has(p.call))) {
        const slots = positionalOwners(session.lastMessages, out ?? msgs);
        for (const { index, call } of pending) {
            if (call && !ambiguous.has(call)) continue;
            const prior = slots.get(index);
            if (!prior || baseId(prior.id) !== baseId(msgs[index]!.id)) continue;
            if (reserved.has(prior.id) && (!call || records.get(call)?.id !== prior.id)) continue;
            reserved.add(prior.id);
            matched.add(index);
            assign(index, prior.id);
        }
    }
    function heldByHistory(id: string, call: string | undefined): boolean {
        if (!session.state.messageRefs.byRaw[id] && !covered?.has(id) && !receipts?.[id]) return false;
        // Before ownership was recorded, a bare numeric ref alone is not
        // evidence of a conflicting owner. Keep unchanged unfurled IDs.
        if (legacy && !covered?.has(id) && !receipts?.[id]) return false;
        if (!call || ambiguous.has(call)) return true;
        return (overflow ??= snapshotOwners(session, records)).get(call)?.id !== id;
    }
    for (const { index, call, textHash } of pending) {
        if (matched.has(index)) continue;
        const m = msgs[index]!;
        const base = baseId(m.id);
        let id = clusters.next(base);
        while (reserved.has(id) || heldByHistory(id, call)) id = clusters.next(base);
        reserved.add(id);
        assign(index, id);
        if (!call || ambiguous.has(call)) continue;
        records.set(call, { id, toolName: m.toolName ?? "", textHash });
        dirty = true;
    }

    // Once the host reuses a call tag it no longer proves the identity of
    // a later singleton. Only the matched snapshot slots may carry it on.
    if (session.lastMessages) {
        for (const call of ambiguous) if (records.delete(call)) dirty = true;
    }
    if (dirty && !opts?.readonly) {
        session.metadata[MEDIA_TOOL_RESULT_IDS_KEY] = Object.fromEntries([...records].slice(-MAX_MEDIA_TOOL_RESULT_RECORDS));
    }
    return { messages: out ?? msgs, stabilized, dirty: dirty && !opts?.readonly };
}
