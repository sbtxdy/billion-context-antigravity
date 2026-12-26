import { isDeepStrictEqual } from "node:util";
import { canonicalToolArgs, deriveCanonicalMessageId, googlePartsMediaFingerprint, type BiliMessage, type GooglePart } from "acp-kernel/wire";
import { sha256Hex } from "./store-types.js";

function responseOf(m: BiliMessage) {
    if (m?.contentType !== "tool-result" || !Array.isArray(m.rawGoogleParts) || m.rawGoogleParts.length !== 1) return;
    return (m.rawGoogleParts[0] as GooglePart | null)?.functionResponse;
}

// A stabilized id survives both eviction and restoration. Track only media
// positions and their stripped shells, never the ordinary text-only history.
export type GoogleMediaSlot = [position: number, msgId: string, callId: string, stripped?: true];

function baseId(m: BiliMessage): string {
    return m.id.replace(/_\d+$/, "");
}

export function mediaSlotsOf(tail: BiliMessage[] = [], start = 0, previous: GoogleMediaSlot[] = []): GoogleMediaSlot[] {
    const slots = previous.slice();
    for (let i = start; i < tail.length; i++) {
        const m = tail[i];
        const fr = responseOf(m);
        if (!fr) continue;
        if (Array.isArray(fr.parts) && fr.parts.length) {
            slots.push([i, m.id, m.toolCallId ?? ""]);
        } else if (m.toolCallId && baseId(m) !== deriveCanonicalMessageId("tool", "tool-result", m.text ?? "", { toolName: m.toolName })) {
            slots.push([i, m.id, m.toolCallId, true]);
        }
    }
    return slots;
}

export function mediaSlotsMatch(tail: BiliMessage[], slots: GoogleMediaSlot[]): boolean {
    return slots.every(([pos, id, call, stripped]) => {
        const m = tail[pos];
        const fr = responseOf(m);
        if (!fr || m.id !== id || (m.toolCallId ?? "") !== call) return false;
        return (Array.isArray(fr.parts) && fr.parts.length > 0) === !stripped;
    });
}

/** A generated toolCallId is a positional fallback within one request.
 *  After a head trim another call can inherit it, even with identical text. */
export function googleMediaChange(stored: string, fresh: string) {
    if (!stored.includes('"functionResponse"')) return null;
    let before: BiliMessage, after: BiliMessage;
    try {
        before = JSON.parse(stored);
        after = JSON.parse(fresh);
    } catch {
        return null;
    }
    const oldResponse = responseOf(before);
    const newResponse = responseOf(after);
    if (!oldResponse || !newResponse) return null;
    const restoring = !oldResponse.parts?.length;
    const media = restoring ? newResponse.parts : oldResponse.parts;
    const shell = restoring ? oldResponse.parts : newResponse.parts;
    if (!Array.isArray(media) || !media.length || (shell !== undefined && (!Array.isArray(shell) || shell.length))) return null;
    if (typeof oldResponse.id !== "string" || !oldResponse.id.trim() || oldResponse.id !== newResponse.id) return null;
    if (before.role !== "tool" || before.toolCallId !== oldResponse.id || before.toolCallId !== after.toolCallId) return null;
    if (!before.toolName || oldResponse.name !== before.toolName) return null;
    if (!media.every(p => googlePartsMediaFingerprint([p]) !== undefined && Object.keys(p).length === 1)) return null;

    delete oldResponse.parts;
    delete newResponse.parts;
    // Match the store identity contract: a moving window can restamp positions.
    for (const m of [before, after]) {
        delete m.wireIndex;
        delete m.ledgerSeq;
    }
    if (!isDeepStrictEqual(before, after)) return null;
    // Cleaned tool output need not match the text used to mint the id. Bind
    // the occurrence to the complete ordered media (including MIME), without
    // storing the image or the original tool output in the eviction record.
    const digest = sha256Hex(canonicalToolArgs(JSON.stringify([before.id, before.toolCallId, before.toolName, media])));
    return {
        digest,
        restoring,
        matchesLegacyId: () => baseId(before) === deriveCanonicalMessageId("tool", "tool-result", before.text ?? "", {
            toolName: before.toolName, mediaFingerprint: googlePartsMediaFingerprint(media),
        }),
    };
}
