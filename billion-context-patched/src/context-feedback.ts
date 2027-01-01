import { defaultCountTokens, hashContent, parseStoredPlaceholder, type CoreMessage, type MessageContentStore, type StoredEntry } from "acp-kernel";
import { extractAntigravityTaskMessage, isAutoInjectedNotification, isContextualUserFragment } from "./session-title.js";

// Per compression epoch, persisted alongside the store. Keep only bounded,
// non-reversible identifiers here. Never include commands, user text or paths.
type Metadata = Record<string, unknown>;

/** A capped output still acknowledges the input. SSE framing alone and
 *  safety/error finishes never provide evidence for a feedback sample. */
export function acknowledgesGoogleInput(finishReason: unknown): boolean {
    return typeof finishReason === "string" && /^(?:STOP|MAX_TOKENS)$/i.test(finishReason);
}

type ToolKind = "shell" | "read" | "search" | "web" | "other";
type Layer = "ccr" | "prune" | "fold";
type ToolUsage = { kind: ToolKind; archived: number; reused: number };
type RetryUsage = { attempts: number; input: number; output: number; inputSamples: number; outputSamples: number };
export type AdaptiveAssessment = {
    mode: "observe" | "active";
    usageSamples: number;
    usageWindow: number;
    warmRun: number;
    shellSamples: number;
    shellReused: number;
    commandPreviews?: { samples: number; reused: number; pause: boolean };
    baseFloor: number;
    proposedFloor: number;
    baseHorizon: number;
    proposedHorizon: number;
    extraArchives: number;
    extraSaved: number;
    prune?: { baseline: number; proposed: number };
};
type CommandRun = { scope: string; seq: number; pointerOnly?: true; preview?: { saved: number; returned: number } };
type Source = { key: string; rebound?: string; kind: ToolKind; reused: boolean; run?: CommandRun };
type Feedback = {
    version: 1;
    sources: Source[];
    waiting?: (Source & { saved: number })[];
    adaptive?: AdaptiveAssessment;
    retry?: RetryUsage;
    recentReads: string[];
    effectiveReads: number;
    ccrSaved: number;
    foldSaved: number;
    returned: Record<Layer, number>;
};
export type ContextFeedbackSummary = {
    toolWindow: number;
    effectiveReads: number;
    tools: ToolUsage[];
    adaptive?: AdaptiveAssessment;
    retry?: RetryUsage;
    layers: Record<Layer, { saved: number; returned: number; net: number }>;
};

const FEEDBACK_WINDOW = 256;
const kinds: ToolKind[] = ["shell", "read", "search", "web", "other"];
const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;

function readFeedback(metadata: Metadata): Feedback | undefined {
    const v = metadata.contextFeedback as Feedback | undefined;
    if (v?.version !== 1 || !Array.isArray(v.sources) || !Array.isArray(v.recentReads) || !v.returned ||
        (v.waiting !== undefined && !Array.isArray(v.waiting)) ||
        ![v.ccrSaved, v.foldSaved, v.effectiveReads, v.returned.ccr, v.returned.fold, v.returned.prune].every(Number.isSafeInteger)) return;
    return v;
}

function feedback(metadata: Metadata): Feedback {
    const current = readFeedback(metadata);
    if (current) return current;
    const initial: Feedback = {
        version: 1, sources: [], recentReads: [], effectiveReads: 0,
        ccrSaved: 0, foldSaved: 0, returned: { ccr: 0, prune: 0, fold: 0 },
    };
    metadata.contextFeedback = initial;
    return initial;
}

function sourceKey(entry: StoredEntry, rawId = entry.rawId): string {
    return hashContent(JSON.stringify([rawId, entry.hash])).slice(0, 32);
}

// Fold reconciliation can change a raw id without changing the archived
// source. Keep the original key for deduplication and in-flight receipts.
export function rebindFeedbackSource(metadata: Metadata, entry: StoredEntry, rawId: string): void {
    const data = readFeedback(metadata);
    if (!data) return;
    const old = sourceKey(entry);
    const source = data.sources.find(s => (s?.rebound ?? s?.key) === old) ?? data.waiting?.find(s => (s?.rebound ?? s?.key) === old);
    if (source) source.rebound = sourceKey(entry, rawId);
}

function toolKind(entry: StoredEntry): ToolKind {
    switch (entry.kind) {
        case "shell output": return "shell";
        case "file read": return "read";
        case "search results": return "search";
        case "web fetch": return "web";
        default: return "other";
    }
}

function layerOf(entry: StoredEntry): Layer {
    if (entry.foldBackupOnly) return "fold";
    // Incremental reads opt into replay even on CCR-excluded tools, but
    // their savings and retrieval costs both belong to arrival-time CCR.
    if ((entry.reprojectExcluded && !entry.baseId) || entry.dedupCommand) return "prune";
    return "ccr";
}

function commitArchive(data: Feedback, source: Source, saved: number): void {
    data.sources.push(source);
    if (data.sources.length > FEEDBACK_WINDOW) data.sources.shift();
    data.ccrSaved += saved;
}

export function recordIngressArchive(metadata: Metadata, entry: StoredEntry, placeholder: string, pending?: { scope?: string }): void {
    if (layerOf(entry) !== "ccr") return;
    const data = feedback(metadata);
    const key = sourceKey(entry);
    const matches = (s: Source) => s?.key === key || s?.rebound === key;
    if (data.sources.some(matches) || data.waiting?.some(matches)) return;
    const scope = pending?.scope;
    // A grouped command view already exposes the useful output. Its lack of
    // retrieves says nothing about how often ordinary archive stubs need one.
    const saved = count(entry.tokens) - defaultCountTokens(placeholder);
    const run: CommandRun | undefined = scope && entry.toolName === "run_command" ? { scope, seq: 0 } : undefined;
    if (run && entry.previewTier === "command") run.preview = { saved, returned: 0 };
    const source = { key, kind: toolKind(entry), reused: false, ...(run && { run }) };
    if (!pending) return commitArchive(data, source, saved);
    (data.waiting ??= []).push({ ...source, saved });
    if (data.waiting.length > FEEDBACK_WINDOW) data.waiting.shift();
}

function usageSeq(metadata: Metadata): number {
    return (metadata.cacheLedger as { sampleSeq?: number } | undefined)?.sampleSeq ?? 0;
}

// Process totals only. Nothing from a recall decision enters session metadata.
const recallTotals = { injected: 0, conflicts: 0, tokens: 0 };
export function recallSnapshot() {
    return { ...recallTotals };
}

export type RecallSample = { tokens?: number; conflict?: true };
type ArchiveProjection = { epoch: Feedback; keys: Set<string>; beforeSeq: number };
type ConflictReceipt = { turn: string; credited?: true };
export type IngressReceipt = { archive?: ArchiveProjection; recallTokens?: number; conflict?: ConflictReceipt };

// An obsolete latch is removed immediately, even if the upstream rejects the
// turn. Keep one shared, content-free receipt per live session for a retry or
// preflight rebuild. Neither a fact nor its text can be restored by a retry.
const pendingConflicts = new WeakMap<Metadata, ConflictReceipt>();

export function projectedIngress(
    metadata: Metadata, store: MessageContentStore | undefined, messages: readonly CoreMessage[],
    recall?: RecallSample & { origin: string; original: readonly CoreMessage[] },
): IngressReceipt | undefined {
    const archive = projectedArchive(metadata, store, messages);
    let conflict = recall && pendingConflicts.get(metadata);
    if (recall && (conflict || recall.conflict)) {
        // Use the client's stable message IDs, not the possibly refolded wire.
        // Bound to the history guard's 512-message replay + 256-message lookback.
        const { origin, original } = recall;
        const turn = hashContent(JSON.stringify([origin, original.length, original.slice(-768).map(m => m.id)]));
        if (conflict?.turn !== turn) {
            conflict = recall.conflict ? { turn } : undefined;
            if (conflict) pendingConflicts.set(metadata, conflict);
            else pendingConflicts.delete(metadata);
        }
    }
    if (archive || recall?.tokens || conflict) return { archive, recallTokens: recall?.tokens, conflict };
}

// The store can survive an aborted transform or a rejected HTTP request.
// Carry only hashes and deltas until an accepted projection actually includes
// the stub. Redelivery, overlapping requests and old epochs are idempotent.
function projectedArchive(metadata: Metadata, store: MessageContentStore | undefined, messages: readonly CoreMessage[]): ArchiveProjection | undefined {
    const data = readFeedback(metadata);
    if (!data?.waiting?.length || !store) return;
    const waiting = new Map(data.waiting.map(s => [s.rebound ?? s.key, s.key]));
    const keys = new Set<string>();
    for (const m of messages) {
        if (m.contentType !== "tool-result" || !m.text?.includes("[acp-stored #")) continue;
        const stub = parseStoredPlaceholder(m.text);
        const entry = stub && store.byRef[stub.ref];
        if (!entry || entry.rawId !== m.id) continue;
        const key = waiting.get(sourceKey(entry));
        if (key) keys.add(key);
    }
    return keys.size ? { epoch: data, keys, beforeSeq: usageSeq(metadata) } : undefined;
}

export function confirmIngress(metadata: Metadata, pending?: IngressReceipt): boolean {
    // A replacement attempt can acknowledge the very same input twice.
    // Only an archive change should ask the caller to mark the session dirty.
    if (pending?.recallTokens) {
        recallTotals.injected++;
        recallTotals.tokens += pending.recallTokens;
        delete pending.recallTokens;
    }
    const conflict = pending?.conflict;
    if (conflict && !conflict.credited) {
        conflict.credited = true;
        recallTotals.conflicts++;
        if (pendingConflicts.get(metadata) === conflict) pendingConflicts.delete(metadata);
    }
    const receipt = pending?.archive;
    if (!receipt) return false;
    const data = readFeedback(metadata);
    if (receipt.epoch !== data || !data.waiting?.length) return false;
    const before = data.waiting.length;
    const seq = usageSeq(metadata);
    data.waiting = data.waiting.filter(({ saved, ...source }) => {
        if (!receipt.keys.has(source.key)) return true;
        // The first response settles usage before acknowledging the projection.
        // Missing or interleaved reports still count in the archive totals.
        if (source.run) {
            if (Number.isSafeInteger(seq) && seq > 0 && seq === receipt.beforeSeq + 1) source.run.seq = seq;
            else delete source.run;
        }
        commitArchive(data, source, saved);
        return false;
    });
    return before !== data.waiting.length;
}

// Require a chance to be retrieved. A burst of brand-new results cannot
// dilute observed reuse or immediately lower its own archive threshold.
export function commandReuse(metadata: Metadata, scope: string, matureSeqs: ReadonlySet<number>) {
    const rows = readFeedback(metadata)?.sources.filter(s => s?.run?.scope === scope &&
        s.run.preview === undefined && !s.run.pointerOnly && matureSeqs.has(s.run.seq)) ?? [];
    return { shellSamples: rows.length, shellReused: rows.filter(s => s.reused).length };
}

// Parallel commands in one request are correlated. Count one sample per
// accepted request and include the savings from *all* its eligible previews.
export function commandPreviewReuse(metadata: Metadata, scope: string, matureSeqs: ReadonlySet<number>) {
    const samples = new Set<number>(), reused = new Set<number>();
    let saved = 0, returned = 0;
    for (const source of readFeedback(metadata)?.sources ?? []) {
        const run = source?.run;
        if (run?.scope !== scope || !run.preview || run.pointerOnly || !matureSeqs.has(run.seq)) continue;
        const view = run.preview;
        if (!measured(view.saved) || !view.saved || !measured(view.returned)) continue;
        samples.add(run.seq);
        saved += view.saved;
        if (source.reused === true && view.returned) {
            reused.add(run.seq);
            returned += view.returned;
        }
    }
    return { samples: samples.size, reused: reused.size, saved, returned };
}

export function recordAdaptiveAssessment(metadata: Metadata, value: AdaptiveAssessment): void {
    feedback(metadata).adaptive = value;
}

function measured(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function retrySummary(value: RetryUsage | undefined): RetryUsage | undefined {
    if (!value) return;
    const { attempts, input, output, inputSamples, outputSamples } = value;
    if (![attempts, input, output, inputSamples, outputSamples].every(measured) ||
        !attempts || inputSamples > attempts || outputSamples > attempts) return;
    return { attempts, input, output, inputSamples, outputSamples };
}

// Count the extra model call even if its response carried no usage. Prompt
// and output coverage are independent and an explicit zero is a measurement.
export function recordRetryUsage(metadata: Metadata, input: number | undefined, output: number | undefined): void {
    const data = feedback(metadata);
    const retry = retrySummary(data.retry) ?? { attempts: 0, input: 0, output: 0, inputSamples: 0, outputSamples: 0 };
    retry.attempts++;
    if (measured(input)) { retry.input += input; retry.inputSamples++; }
    if (measured(output)) { retry.output += output; retry.outputSamples++; }
    data.retry = retry;
}

function assessmentSummary(value: AdaptiveAssessment | undefined): AdaptiveAssessment | undefined {
    if (value?.mode !== "observe" && value?.mode !== "active") return;
    const { mode, usageWindow, usageSamples, warmRun, shellSamples, shellReused, commandPreviews, baseFloor, proposedFloor,
        baseHorizon, proposedHorizon, extraArchives, extraSaved, prune } = value;
    const fields = { usageWindow, usageSamples, warmRun, shellSamples, shellReused, baseFloor, proposedFloor,
        baseHorizon, proposedHorizon, extraArchives, extraSaved };
    if (!Object.values(fields).every(Number.isSafeInteger)) return;
    const { samples, reused, pause } = commandPreviews ?? {};
    const views = measured(samples) && measured(reused) && reused <= samples && typeof pause === "boolean"
        ? { commandPreviews: { samples, reused, pause } } : {};
    return { mode, ...fields, ...views, ...(prune && Number.isSafeInteger(prune.baseline) && Number.isSafeInteger(prune.proposed) &&
        { prune: { baseline: prune.baseline, proposed: prune.proposed } }) };
}

export function recordFoldSavings(metadata: Metadata, saved: number): void {
    if (Number.isFinite(saved) && saved) feedback(metadata).foldSaved += Math.round(saved);
}

// Ephemeral receipt kept with the proxy result. It carries no payload and
// cannot debit a replacement compression epoch, even on a late response.
export type ReturnFeedback = { epoch: Feedback; layer: Layer; tokens: number; key?: string; read?: string; pointerOnly?: true };
const confirmedReturns = new WeakSet<ReturnFeedback>();

export function recordFoldReturn(metadata: Metadata, tokens: number, pending?: ReturnFeedback[]): void {
    if (!Number.isFinite(tokens) || !tokens) return;
    const data = feedback(metadata);
    const event: ReturnFeedback = { epoch: data, layer: "fold", tokens: Math.round(tokens) };
    if (pending) pending.push(event);
    else applyReturn(data, event);
}

// Function responses in a Google "user" envelope are tool-result cores.
// Select the request's own user message even if another turn is in flight.
function userAnchor(messages: readonly CoreMessage[]): string | undefined {
    for (let i = messages.length - 1; i >= 0; --i) {
        const m = messages[i]!;
        if (m.role !== "user" || m.contentType !== "text" || m.summaryOfBlockId || m.id.startsWith("acp_")) continue;
        const text = m.text?.replace(/^\s*\x3cacp [^>]*>[^<]*\x3c\/acp>\s*/, "").trim();
        if (!text || isContextualUserFragment(text)) continue;
        if (isAutoInjectedNotification(text) && !extractAntigravityTaskMessage(text)) continue;
        return m.id;
    }
    return undefined;
}

/** Count each returned tool payload in the size estimate, but only one
 *  successful inline read per source version and user turn for learning.
 *  A null body denotes an export pointer. An empty string is an empty
 *  inline result (e.g. no matches), not evidence of a file request. */
export function recordRetrieveResponse(metadata: Metadata, messages: readonly CoreMessage[], entry: StoredEntry, receipt: string, inlineBody: string | null, pending?: ReturnFeedback[]): void {
    const data = feedback(metadata);
    const event: ReturnFeedback = { epoch: data, layer: layerOf(entry), tokens: defaultCountTokens(receipt) };
    const anchor = inlineBody?.trim() && userAnchor(messages);
    if (anchor || inlineBody === null) {
        const key = sourceKey(entry);
        event.key = data.sources.find(s => s?.rebound === key)?.key ?? data.waiting?.find(s => s?.rebound === key)?.key ?? key;
        if (inlineBody === null) event.pointerOnly = true;
        else event.read = hashContent(JSON.stringify([anchor, event.key])).slice(0, 32);
    }
    if (pending) pending.push(event);
    else applyReturn(data, event);
}

export function confirmReturns(metadata: Metadata, events: readonly ReturnFeedback[]): boolean {
    const data = readFeedback(metadata);
    if (!data) return false;
    let changed = false;
    for (const event of events) {
        if (event.epoch !== data || confirmedReturns.has(event)) continue;
        applyReturn(data, event);
        confirmedReturns.add(event);
        changed = true;
    }
    return changed;
}

function applyReturn(data: Feedback, { layer, tokens, key, read, pointerOnly }: ReturnFeedback): void {
    data.returned[layer] = Math.max(0, data.returned[layer] + tokens);
    if (!key) return;
    const source = data.sources.find(s => s?.key === key) ?? data.waiting?.find(s => s?.key === key);
    if (pointerOnly && source?.run && !source.reused) source.run.pointerOnly = true;
    // Count actual inline costs even for a second slice in the same user
    // turn. Empty matches and export receipts cannot trigger a pause.
    const view = source?.run?.preview;
    if (read && view && measured(view.returned)) view.returned += tokens;
    if (!read || data.recentReads.includes(read)) return;
    data.recentReads.push(read);
    if (data.recentReads.length > FEEDBACK_WINDOW) data.recentReads.shift();
    data.effectiveReads++;
    if (source) {
        source.reused = true;
        if (source.run) delete source.run.pointerOnly;
    }
}

/** Projection deltas, never cumulative hypothetical bill savings. Batch
 *  commits already have a durable, rollback-aware total including snips. */
export function contextFeedbackSummary(metadata: Metadata): ContextFeedbackSummary | undefined {
    const data = readFeedback(metadata);
    const pruned = count((metadata.batchPrune as { totalSavedTokens?: number } | undefined)?.totalSavedTokens);
    if (!data && !pruned) return;
    const tools: ToolUsage[] = [];
    for (const kind of kinds) {
        const rows = data?.sources.filter(s => s?.kind === kind) ?? [];
        if (rows.length) tools.push({ kind, archived: rows.length, reused: rows.filter(s => s.reused).length });
    }
    const layer = (name: Layer, saved = 0) => {
        const returned = data?.returned[name] ?? 0;
        return { saved, returned, net: saved - returned };
    };
    const adaptive = assessmentSummary(data?.adaptive);
    const retry = retrySummary(data?.retry);
    return {
        toolWindow: FEEDBACK_WINDOW, effectiveReads: data?.effectiveReads ?? 0, tools,
        ...(adaptive && { adaptive }),
        ...(retry && { retry }),
        layers: { ccr: layer("ccr", data?.ccrSaved), prune: layer("prune", pruned), fold: layer("fold", data?.foldSaved) },
    };
}
