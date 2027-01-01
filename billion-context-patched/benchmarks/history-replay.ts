import { posix } from "node:path";
import { createCore, detectErrorToolResult, type CompressionState } from "acp-kernel";
import type { BiliMessage, GooglePart } from "acp-kernel/wire";
import { executeSearchContext } from "../src/decompress-shared.js";
import { extractAntigravityMutationPaths, isAntigravityMutationTool, isAntigravityReadTool } from "../src/antigravity-tools.js";
import { pathCompareKey } from "../src/path-normalize.js";
import type { HistorySession } from "./history-reader.js";

type Call = { index: number; path: string; name: string; read: boolean; native: boolean; dryRun: boolean; overlapping: boolean };
type Event = Call & { completed: number; owner?: string };

function record(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

// Establish labels independently of the ranker's evidence extractor. An
// unknown write invalidates the previous label. An explicit failure doesn't.
function outcome(call: Call, result: BiliMessage, r: Record<string, unknown>) {
    if (call.dryRun || r.error || r.isError || r.is_error || r.success === false || r.ok === false ||
        r.exit_code || r.exitCode || result.toolIsError) return "failed";
    if (!call.native) return "unknown";
    const output = typeof r.output === "string" ? r.output.trim() : "";
    if (call.read) {
        if (!output || /^permission denied\b/i.test(output) || detectErrorToolResult(output, call.name).isError) return "failed";
        return "confirmed";
    }
    if (/\bno edits were applied\b|^(?:error|permission denied|target not found|no match found)\b/i.test(output)) return "failed";
    if (/\b(?:failed|failure|not applied|rolled back|no changes|dry[ -]run)\b/i.test(output)) return "unknown";
    const success = call.name.endsWith("write_file") ? /^Created file\b/i : /^(?:Applied [1-9]\d* edits?|Made [1-9]\d* replacements?)\b/i;
    return success.test(output) ? "confirmed" : "unknown";
}

function eventsOf({ messages, state }: HistorySession) {
    const owners = new Map<string, string | undefined>();
    for (const b of state.blocks) {
        if (!b.active || b.retired || b.expanded || b.restoredInline) continue;
        for (const id of b.effectiveMessageIds) owners.set(id, owners.has(id) ? undefined : b.blockId);
    }
    const calls = new Map<string, Call[]>();
    const answered = new Set<string>(), duplicates = new Set<string>();
    const paths = new Map<string, string | undefined>();
    const writePaths = new Set<string>(), confirmedPaths = new Set<string>();
    const pending = new Map<string, number>();
    const events: Event[] = [];
    for (const [index, m] of messages.entries()) {
        const { toolName: name, toolCallId: id } = m;
        const raw = (m as BiliMessage).rawGoogleParts;
        const part = raw?.length === 1 ? raw[0] as GooglePart : undefined;
        if (m.role === "assistant" && m.contentType === "tool-call") {
            const fc = part?.functionCall;
            const tool = m.toolPolicy?.name ?? name, args = m.toolPolicy?.args ?? fc?.args;
            const read = isAntigravityReadTool(tool);
            if ((!read && !isAntigravityMutationTool(tool)) || !record(args)) continue;
            const targets = extractAntigravityMutationPaths(args).map(pathCompareKey);
            const paired = !!(id && name && fc?.name === name && fc.id === id);
            const native = !m.toolPolicy && targets.length === 1 && paired &&
                /^(?:default_api:)?(?:edit_file|write_file|read_file|view_file)$/.test(name!);
            for (const path of targets) {
                const key = posix.basename(path);
                if (!read) writePaths.add(path);
                // Only veto ambiguous identities across the full trace.
                // An unknown mutation is a barrier until the next known write.
                const supported = /^(?:[a-z]:\/|\/)/.test(path) && key.length <= 2048 &&
                    !/[\s*?\x00-\x1f]/.test(key) && /\.[\p{L}\p{N}_-]+$/u.test(key);
                if (!supported || (!paired && !read) || (paths.has(key) && paths.get(key) !== path)) paths.set(key, undefined);
                else paths.set(key, path);
            }
            if (!paired || !id || !name || !targets.length || (read && !native)) continue;
            if (calls.has(id)) {
                for (const prior of calls.get(id)!) if (!prior.read) paths.set(posix.basename(prior.path), undefined);
                duplicates.add(id);
            }
            const dryRun = !!(args.dry_run || args.dryRun || args.DryRun);
            calls.set(id, targets.map(path => {
                const overlapping = read && pending.has(path);
                if (!read && !dryRun) pending.set(path, (pending.get(path) ?? 0) + 1);
                return { index, path, name, read, native, dryRun, overlapping };
            }));
            continue;
        }
        if (!id || !name) continue;
        const batch = calls.get(id), fr = part?.functionResponse;
        if (!batch || batch[0]?.name !== name || m.role !== "tool" || m.contentType !== "tool-result" ||
            fr?.name !== name || fr.id !== id || !record(fr.response)) continue;
        if (answered.has(id)) { duplicates.add(id); continue; }
        answered.add(id);
        for (const call of batch) {
            if (!call.read && !call.dryRun) {
                const remaining = pending.get(call.path)! - 1;
                if (remaining) pending.set(call.path, remaining);
                else pending.delete(call.path);
            }
            const status = outcome(call, m, fr.response);
            if (status === "failed") continue;
            if (!call.read && status === "confirmed") confirmedPaths.add(call.path);
            const owner = status === "confirmed" ? owners.get(messages[call.index]!.id) : undefined;
            events.push({ ...call, completed: index, owner: owner === owners.get(m.id) ? owner : undefined });
        }
    }
    for (const id of duplicates) {
        for (const call of calls.get(id)!) if (!call.read) paths.set(posix.basename(call.path), undefined);
    }
    const foldedPaths = new Map<string, string | undefined>();
    for (const [key, path] of paths) {
        const lower = key.normalize("NFKC").toLowerCase();
        foldedPaths.set(lower, foldedPaths.has(lower) ? undefined : path);
    }
    const excluded = [...writePaths].filter(p => !confirmedPaths.has(p) || paths.get(posix.basename(p)) !== p).length;
    return { foldedPaths, pending, excluded, events: events.filter(e => !duplicates.has(messages[e.index]!.toolCallId!) &&
        paths.get(posix.basename(e.path)) === e.path) };
}

function counts() {
    return { top1: 0, top3: 0, staleFirst: 0, otherFirst: 0, missing: 0 };
}

function cohort() {
    return { probes: 0, sessions: 0, baseline: counts(), current: counts() };
}

type Cohort = ReturnType<typeof cohort>;
type Ranking = { baseline: string[]; current: string[] };

function score(group: Cohort, seen: Set<Cohort>, ranking: Ranking, target: string, stale: Set<string>) {
    if (!seen.has(group)) group.sessions++;
    seen.add(group);
    group.probes++;
    for (const method of ["baseline", "current"] as const) {
        const ids = ranking[method], score = group[method];
        if (ids[0] === target) score.top1++;
        else if (ids[0] && stale.has(ids[0])) score.staleFirst++;
        else if (ids.length) score.otherFirst++;
        if (ids.slice(0, 3).includes(target)) score.top3++;
        if (!ids.includes(target)) score.missing++;
    }
}

function prefix(s: HistorySession, at: number): HistorySession | undefined {
    const when = s.messages[at]!.ts;
    if (!when) return;
    const messages = s.messages.slice(0, at);
    if (messages.some(m => !m.ts || m.ts > when)) return;
    const past = new Set(messages.map(m => m.id));
    const blocks = s.state.blocks.filter(b => b.createdAt < when);
    // Inactive children are valid only if their consuming folds already
    // existed. A later rewrite cannot be undone from the final snapshot.
    const consumed = new Set(blocks.flatMap(b => b.directBlockIds));
    if (blocks.some(b => (!b.active && !consumed.has(b.blockId)) || b.retired || b.expanded || b.restoredInline || (b.rewrittenAt ?? 0) >= when ||
        b.effectiveMessageIds.some(id => !past.has(id)))) return;
    const refs = s.state.messageRefs;
    const byRaw: CompressionState["messageRefs"]["byRaw"] = Object.create(null);
    const byRef: CompressionState["messageRefs"]["byRef"] = Object.create(null);
    for (const id of past) {
        const ref = refs.byRaw[id];
        if (ref && refs.byRef[ref] === id) {
            byRaw[id] = ref;
            byRef[ref] = id;
        }
    }
    const ids = new Set(blocks.map(b => b.blockId));
    return { messages, state: { ...s.state, blocks, messageRefs: { byRaw, byRef } },
        originals: s.originals.filter(b => ids.has(b.blockId)) };
}

function sharedTerms(state: CompressionState): string[] {
    const counts = new Map<string, number>();
    for (const b of state.blocks) {
        const text = ((b.topic ?? "") + " " + b.summary).normalize("NFKC").toLowerCase();
        for (const k of new Set(text.match(/[\p{L}_][\p{L}\p{N}_-]*(?:\.[\p{L}_][\p{L}\p{N}_-]*)*/gu))) {
            if (k.length >= 3 && k.length <= 64) counts.set(k, (counts.get(k) ?? 0) + 1);
        }
    }
    return [...counts].filter(([, n]) => n >= 2).map(([key]) => key);
}

/** Replay locally without retaining queries, paths, transcripts or identifiers
 * in the report. The baseline receives the identical two corpora, without
 * the typed history used for decision and file re-ranking. */
export function evaluateHistoryReplay(sessions: Iterable<HistorySession>) {
    const core = createCore();
    const groups = { uniqueReads: cohort(), allReads: cohort(), multiVersion: cohort(), endFile: cohort() };
    const shared = { probes: 0, changedFirst: 0, matchesLastWrite: 0 };
    const failures: string[] = [];
    let sessionCount = 0, skippedSnapshots = 0, emptySessions = 0, excludedFiles = 0;
    function search(s: HistorySession, query: string): Ranking {
        const run = (withHistory: boolean) => {
            const result = executeSearchContext({ query, limit: 3 }, core, s.state, undefined, undefined,
                () => s.originals, undefined, withHistory ? s.messages : undefined);
            const ids = result.text.match(/^b\d+(?= \((?:T[123]|original text, not in any summary)\))/gm) ?? [];
            if (result.outcome !== "success" || ids.length !== new Set(ids).size ||
                ids.some(id => !s.state.blocks.some(b => b.blockId === id))) throw new Error("Invalid history search receipt");
            return ids;
        };
        return { baseline: run(false), current: run(true) };
    }
    for (const session of sessions) {
        sessionCount++;
        if (!session.messages.length) { emptySessions++; continue; }
        const { foldedPaths, pending, events, excluded } = eventsOf(session);
        excludedFiles += excluded;
        const writes = new Map<string, Event[]>();
        const seen = new Set<Cohort>(), unique = new Set<string>();
        for (const event of events) {
            const { path, index, read } = event;
            const history = writes.get(path) ?? [];
            if (!read) {
                history.push(event);
                writes.set(path, history);
                continue;
            }
            // A parallel write that completed during this read is future
            // information even if its response precedes the read response.
            const before = history.filter(w => w.completed < index);
            const target = before.at(-1)?.owner;
            if (!target || !session.state.blocks.some(b => b.blockId === target && b.createdAt < (session.messages[index]!.ts ?? 0))) continue;
            if (event.overlapping) { skippedSnapshots++; continue; }
            const snapshot = prefix(session, index);
            if (!snapshot) { skippedSnapshots++; continue; }
            const ranked = search(snapshot, posix.basename(path));
            const stale = new Set(before.flatMap(w => w.owner && w.owner !== target &&
                snapshot.state.blocks.some(b => b.blockId === w.owner) ? [w.owner] : []));
            score(groups.allReads, seen, ranked, target, stale);
            const version = path + "\0" + target;
            if (unique.has(version)) continue;
            unique.add(version);
            score(groups.uniqueReads, seen, ranked, target, stale);
            if (stale.size) score(groups.multiVersion, seen, ranked, target, stale);
        }
        for (const [path, history] of writes) {
            const target = history.at(-1)?.owner;
            if (!target || pending.has(path)) continue;
            const stale = new Set(history.flatMap(w => w.owner && w.owner !== target ? [w.owner] : []));
            if (stale.size) score(groups.endFile, seen, search(session, posix.basename(path)), target, stale);
        }
        // Unlabelled queries measure changes, never correctness.
        for (const key of sharedTerms(session.state)) {
            const path = foldedPaths.get(key);
            const ranked = search(session, path ? posix.basename(path) : key);
            shared.probes++;
            if (ranked.baseline[0] === ranked.current[0]) continue;
            shared.changedFirst++;
            if (path && !pending.has(path) && ranked.current[0] && writes.get(path)?.at(-1)?.owner === ranked.current[0]) shared.matchesLastWrite++;
        }
    }
    if (!groups.uniqueReads.probes) failures.push("No eligible read-after-write probes");
    if (groups.allReads.current.top1 !== groups.allReads.probes || groups.endFile.current.top1 !== groups.endFile.probes) {
        failures.push("Latest write was not first for every labelled file probe");
    }
    return { sessionCount, skippedSnapshots, emptySessions, excludedFiles, groups, shared, failures };
}
