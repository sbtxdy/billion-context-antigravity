import { createHash } from "node:crypto";
import type { CoreMessage } from "acp-kernel";
import type { BiliMessage, GooglePart } from "acp-kernel/wire";

// The public codec ignores text in functionResponse.parts for cross-protocol
// identity, but CCR archives it. Hash boundaries without joining large strings.
export function attachedTextHash(parts: GooglePart[] | undefined): string | undefined {
    if (!Array.isArray(parts)) return;
    let hash: ReturnType<typeof createHash> | undefined;
    for (const part of parts) {
        if (typeof part?.text !== "string" || !part.text || part.inlineData != null || part.inline_data != null ||
            part.fileData != null || part.file_data != null) continue;
        (hash ??= createHash("sha256")).update(String(part.text.length) + ":").update(part.text);
    }
    return hash?.digest("hex").slice(0, 16);
}

// Only an exact positional match can carry this fold across a re-minted ID.
// Media and anonymous positional calls still require their original raw ID.
export function isAttachedResultFingerprint(value: unknown): boolean {
    return typeof value === "string" && /^fr:[0-9a-f]{16}$/.test(value);
}

export function attachedResultFingerprint(message: CoreMessage): string | undefined {
    const raw = (message as BiliMessage).rawGoogleParts;
    if (!message.toolCallId || raw?.length !== 1) return;
    const fr = (raw[0] as GooglePart | undefined)?.functionResponse;
    if (!fr?.parts?.length || (!fr.id && /^h_[0-9a-f]{16}(?:_\d+)?$/.test(message.toolCallId))) return;
    if (!Array.isArray(fr.parts) || !fr.parts.every(p => typeof p?.text === "string" && Object.keys(p).length === 1)) return;
    const digest = attachedTextHash(fr.parts);
    if (!digest) return;
    const hash = createHash("sha256").update(JSON.stringify([message.role, message.toolName, message.toolCallId, digest]));
    return "fr:" + hash.update(message.text ?? "").digest("hex").slice(0, 16);
}
