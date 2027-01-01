import { detectErrorToolResult, type CompressionBlock, type CompressionState } from "acp-kernel";
import type { BiliMessage, GooglePart } from "acp-kernel/wire";
import {
    extractAntigravityMutationPaths, isAntigravityMutationTool, isAntigravityReadTool,
} from "./antigravity-tools.js";
import { normalizeFilePath, pathCompareKey } from "./path-normalize.js";

type FileHistory = { latest: CompressionBlock; repeated: Set<string> };
type Call = { message: BiliMessage; read: boolean; single: boolean; index: number };
type Pair = { call: Call; result: BiliMessage; index: number };
const ABSOLUTE = /^(?:[a-z]:\/|\/)/i;
const NATIVE_WRITE = /^(?:default_api:)?(edit_file|write_file)$/;

function record(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

function part(m: BiliMessage): GooglePart | undefined {
    const p = m.rawGoogleParts?.length === 1 && m.rawGoogleParts[0];
    if (record(p)) return p;
}

// The native wire uses a positive edit count or a creation receipt. Treat
// unfamiliar responses as uncertain, never as a successful write. In
// particular a non-empty output can say "no edits were applied".
function outcome({ call, result }: Pair): "failed" | "unknown" | "read" | "write" {
    const m = call.message, fc = part(m)?.functionCall, fr = part(result)?.functionResponse;
    if (!fc || !fr || fc.name !== m.toolName || fr.name !== fc.name || result.toolName !== fc.name ||
        fc.id !== m.toolCallId || fr.id !== fc.id || !record(fc.args) || !record(fr.response)) return "unknown";
    const r = fr.response;
    if (result.toolIsError || ("isError" in result && result.isError) || r.error || r.isError || r.is_error ||
        r.success === false || r.ok === false || r.exit_code || r.exitCode) return "failed";
    if (typeof r.output !== "string" || r.output !== result.text) return "unknown";
    const head = r.output.slice(0, 512).trimStart();
    if (!head || !call.single || m.toolPolicy || m.toolIsError) return "unknown";
    if (call.read) return detectErrorToolResult(head, fc.name).isError ? "failed" : "read";
    const name = NATIVE_WRITE.exec(fc.name)?.[1];
    if (!name) return "unknown";
    if (fc.args.DryRun || fc.args.dry_run || fc.args.dryRun) return "failed";
    if (/^(?:error\b|permission denied\b|target not found\b|no match found\b)|\bno edits were applied\b/i.test(head)) return "failed";
    if (Object.keys(r).length !== 1 || detectErrorToolResult(head, fc.name).isError ||
        /\b(?:failed|failure|not applied|dry[ -]run|rolled back|no changes)\b/i.test(head)) return "unknown";
    const success = name === "write_file" ? /^Created file\.?(?:\r?\n|$)/i
        : /^(?:Made [1-9]\d* replacements?|Applied [1-9]\d* edits?)\b/i;
    return success.test(head) ? "write" : "unknown";
}

// Match a single path (or unambiguous suffix) on component boundaries.
// The path's filesystem, not the host running the search, determines case.
function matches(path: string, query: string): boolean {
    if (ABSOLUTE.test(query)) return path === pathCompareKey(query);
    const suffix = /^[a-z]:\/|^\/\//i.test(path) ? query.toLowerCase() : query;
    return path === suffix || path.endsWith("/" + suffix);
}

// Look only at structured calls, not strings in summaries or returned file
// contents. Collect matches first so interleaved replies can be verified in
// completion order without depending on adjacency or fallback FIFO pairing.
export function fileHistoryForQuery(
    raw: string, messages: readonly BiliMessage[], state: CompressionState,
): FileHistory | undefined {
    if (raw.length > 2048 || !/[.\\/]/.test(raw) || /[\s*?\x00-\x1f]|[\\/]$/.test(raw)) return;
    const query = normalizeFilePath(raw);
    if (!query || query === ".." || query.startsWith("../") || (!query.includes("/") && !/\.[\p{L}\p{N}_-]+$/u.test(query))) return;
    let target: string | undefined;
    const calls = new Map<string, Call>();
    for (const [index, m] of messages.entries()) {
        if (m.role !== "assistant" || m.contentType !== "tool-call") continue;
        const tool = m.toolPolicy?.name ?? m.toolName;
        const read = isAntigravityReadTool(tool);
        if (!read && !isAntigravityMutationTool(tool)) continue;
        const args = m.toolPolicy?.args ?? part(m)?.functionCall?.args;
        if (!record(args)) continue;
        const paths = extractAntigravityMutationPaths(args);
        for (const value of paths) {
            const path = pathCompareKey(value);
            if (!matches(path, query)) continue;
            if (!ABSOLUTE.test(path) || (target && path !== target) || !m.toolCallId?.trim() || calls.has(m.toolCallId)) return;
            target = path;
            calls.set(m.toolCallId, { message: m, read, single: paths.length === 1, index });
        }
    }
    if (!calls.size) return;

    const seen = new Set<string>();
    const reads = new Map<string, Pair & { version: number }>();
    let version = 0;
    let latest: Pair | undefined;
    for (const [index, result] of messages.entries()) {
        const id = result.toolCallId;
        if (!id) continue;
        const call = calls.get(id);
        if (!call || index === call.index) continue;
        if (index < call.index || result.role !== "tool" || result.contentType !== "tool-result") return;
        if (seen.has(id)) {
            // A duplicated read receipt invalidates that frequency signal,
            // not an independently confirmed write. Keep writes fail-closed.
            if (!call.read || result.toolName !== call.message.toolName) return;
            reads.delete(id);
            continue;
        }
        seen.add(id);
        const pair = { call, result, index };
        const status = outcome(pair);
        if (status === "read") reads.set(id, { ...pair, version });
        if (!call.read && status !== "failed") {
            // A read on each side of a mutation is not a duplicate.
            version++;
            latest = status === "write" ? pair : undefined;
        }
    }
    if (!latest) return;
    for (const [id, call] of calls) if (!call.read && !seen.has(id)) return;

    // Only a unique live fold owning BOTH sides can stand in for the write.
    // A newer visible or split write must not promote an older folded one.
    const { byRaw, byRef } = state.messageRefs;
    const needed = new Set([latest.call.message.id, latest.result.id]);
    for (const pair of reads.values()) {
        needed.add(pair.call.message.id);
        needed.add(pair.result.id);
    }
    const owners = new Map<string, CompressionBlock | null>();
    for (const b of state.blocks) {
        if (!b.active || b.retired || b.expanded || b.restoredInline) continue;
        let direct: Set<string> | undefined;
        for (const id of b.effectiveMessageIds) {
            if (!needed.has(id)) continue;
            const ref = byRaw[id];
            const valid = ref && byRef[ref] === id && !owners.has(id) &&
                (b.directBlockIds.length || (direct ??= new Set(b.directMessageIds)).has(id));
            owners.set(id, valid ? b : null);
        }
    }
    const owner = ({ call, result }: Pair) => {
        const b = owners.get(call.message.id);
        return b && owners.get(result.id) === b ? b : undefined;
    };
    const block = owner(latest);
    if (!block) return;
    const lastRead = new Map<string, number>(), repeated = new Set<string>();
    for (const pair of reads.values()) {
        const b = owner(pair);
        if (!b || b === block) continue;
        if (pair.index > latest.index) repeated.delete(b.blockId);
        else if (lastRead.get(b.blockId) === pair.version) repeated.add(b.blockId);
        lastRead.set(b.blockId, pair.version);
    }
    return { latest: block, repeated };
}
