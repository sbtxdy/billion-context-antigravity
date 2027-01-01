import {
    assignRefs, collectBlockContent, createCore, createInitialState, defaultConfig, defaultCountTokens, prune, summaryMessageId,
    type CompressionState, type CoreMessage,
} from "acp-kernel";
import { coreToGoogle } from "acp-kernel/wire";
import { executeSearchContext } from "../src/decompress-shared.js";
import { commitLatchedTail, replayLatchedNudgesToMessages } from "../src/nudge-latch.js";
import { appendGoogleNudge, googleHistoryLatches, historicalTail } from "../src/server/google-history.js";
import { createSession } from "../src/session.js";

interface StateSample {
    messages: CoreMessage[];
    state: CompressionState;
    projected: CoreMessage[];
    decision: CoreMessage;
    ownerId: string;
    variant: "faithful" | "lossy";
    turn: number;
    delayed: boolean;
}

const query = "cacheFormat";
const decisions = new Map([[1, "json"], [30, "yaml"], [60, "json"]]);
const probes = new Set([10, 39, 69, 100]);

function user(id: string, text: string): CoreMessage {
    return { id, role: "user", contentType: "text", text };
}

function counters() {
    return { visible: 0, immediate: 0, delayed: 0, notes: 0, addedTokens: 0, replayMatches: 0, expiryChanges: 0 };
}

// Natural revisions get their own denominator. A withdrawal points at the
// instruction itself. Its previous value is deliberately not inferred.
function measureNaturalDecisions(failures: string[]) {
    const core = createCore();
    const cases = [
        ["edit", "请把 cacheFormat 从 YAML 改成 CSV"],
        ["edit", "Actually, change cacheFormat to toml."],
        ["undo", "撤销上次对 cacheFormat 的修改"],
        ["undo", "Undo the last change to cacheFormat."],
        ["rollback", "请将 cacheFormat 改回 JSON"],
        ["rollback", "Roll back cacheFormat to JSON."],
    ] as const;
    const score = { probes: cases.length, baseline: 0, top1: 0, edit: 0, undo: 0, rollback: 0 };
    for (const [kind, text] of cases) {
        const state = createInitialState();
        const messages = [user("first", "cacheFormat = json"), user("second", "cacheFormat = yaml"), user("last", text)];
        state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
        state.blocks = messages.map(({ id }, i) => ({
            blockId: "b" + (i + 1), runId: "natural", tier: 1, active: true, generation: "young",
            summary: "cacheFormat discussed. ".repeat(3 - i), createdAt: i + 1, survivedCount: 0,
            directMessageIds: [id], effectiveMessageIds: [id], directBlockIds: [], compressedTokens: 0,
        }));
        const args = { query, limit: 1 };
        const first = (source?: CoreMessage[]) => executeSearchContext(
            args, core, state, undefined, undefined, undefined, undefined, source,
        ).text.match(/^b\d+(?= \()/m)?.[0];
        const baseline = first();
        if (!baseline) failures.push("Missing natural decision baseline");
        if (baseline === "b3") score.baseline++;
        if (first(messages) === "b3") { score.top1++; score[kind]++; }
        else failures.push("Failed to rank the latest named " + kind);
    }
    return score;
}

// Negative controls: equal results are required, even when a newer block
// contains a plausible but unverified status or correction. Keep these out
// of the positive top-k denominator.
function measureFalsePromotions(failures: string[]) {
    const core = createCore();
    const controls = [
        ["deploy", "deploy: failed.", "deploy is slow."],
        ["cacheFormat", "cacheFormat = json", "cacheFormat is broken."],
        ["cacheFormat", "cacheFormat = json", "cacheFormat: todo."],
        ...["请把 cacheFormat 改为 toml", "Actually set cacheFormat to toml", "cacheFormat -> toml",
            "cacheFormat 已取消", "Actually, use csv instead.", "x".repeat(520) + " cacheFormat = csv",
            "cacheFormat = csv"].map(line => ["cacheFormat", "cacheFormat = json", "cacheFormat = yaml", line]),
    ];
    let changed = 0;
    for (const [key, first, second, correction] of controls) {
        const state = createInitialState();
        const messages = [user("first", first!), user("second", second!)];
        state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
        state.blocks = messages.map(({ id }, i) => ({
            blockId: "b" + (i + 1), runId: "controls", tier: 1, active: true, generation: "young",
            summary: (key + " discussion ").repeat(i ? 1 : 3), createdAt: i + 1, survivedCount: 0,
            directMessageIds: [id], effectiveMessageIds: [id], directBlockIds: [], compressedTokens: 0,
        }));
        if (correction) messages.push(user("live", correction));
        const args = { query: key, limit: 1 };
        const original = executeSearchContext(args, core, state);
        const result = executeSearchContext(args, core, state, undefined, undefined, undefined, undefined, messages);
        if (!/^b1 \(/m.test(original.text)) failures.push("Invalid negative control baseline");
        if (original.text !== result.text) changed++;
    }
    if (changed) failures.push("Unverified user setting changed the top result");
    return { probes: controls.length, changed };
}

// Score the owner summary only, never an older summary that happens to say
// "json". Exercise actual tail attachment and replay without a model or disk.
function measureBoundary(sample: StateSample, enabled: boolean, score: ReturnType<typeof counters>, failures: string[]) {
    const { messages, projected, decision, state, ownerId, delayed, variant, turn } = sample;
    const origin = "https://example.test";
    const session = createSession("boundary-bench", { protocol: "google", upstreamOrigin: origin });
    session.state = state;
    const anchor = messages.at(-1)!.id;
    const note = historicalTail(session, messages, projected, anchor, origin, 512, undefined, enabled);
    const expected = JSON.stringify({ key: query, value: decision.text!.split(" = ")[1] });
    const label = `${variant} turn ${turn} (boundary=${enabled})`;
    const summary = projected.find(m => m.id === summaryMessageId(ownerId))!;
    const base = coreToGoogle(projected);
    const sent = note ? appendGoogleNudge(base, note.text) : base;
    const parts = sent.flatMap(c => c.parts ?? []);
    const inSummary = summary.text!.split("\n").includes(decision.text!) &&
        parts.some(p => p.text?.includes(summary.text!));
    const inNote = note?.text.endsWith("\n" + expected) && parts.some(p => p.text === note.text);
    if (inSummary || inNote) {
        score.visible++;
        if (delayed) score.delayed++;
        else score.immediate++;
    }
    if (note) {
        score.notes++;
        score.addedTokens += defaultCountTokens(note.text);
        if (!inNote || !enabled || delayed || inSummary || !commitLatchedTail(session.metadata, note)) {
            failures.push(label + ": incorrect, duplicate or expired setting");
        }
    }
    const replay = (extra: CoreMessage[]) => {
        const entries = googleHistoryLatches(session, [...messages, ...extra], origin, undefined, undefined, enabled);
        const view = replayLatchedNudgesToMessages([...projected, ...extra], entries).messages;
        return coreToGoogle(view);
    };
    const reply: CoreMessage = { id: "reply", role: "assistant", contentType: "text", text: "OK" };
    const prefix = JSON.stringify(sent);
    if (JSON.stringify(replay([reply]).slice(0, sent.length)) === prefix) score.replayMatches++;
    else failures.push(label + ": changed prefix before expiry");
    const next = user("next", "Check the remaining fixtures.");
    const expired = replay([reply, next]);
    if (JSON.stringify(expired.slice(0, sent.length)) !== prefix) score.expiryChanges++;
    if (JSON.stringify(expired) !== JSON.stringify(coreToGoogle([...projected, reply, next]))) {
        failures.push(label + ": next user request retained stale evidence");
    }
}

/** Two 100-turn traces. Only the authored summaries vary. Search has access to
 *  folded originals but receives neither a ref nor the expected value. Score
 *  the returned source, since the initial and rollback values are identical. */
export function evaluateStateTracking() {
    const failures: string[] = [];
    const off = counters(), on = counters();
    const baseline = { probes: 0, top1: 0, top3: 0, staleFirst: 0, missing: 0 };
    const scores = { ...baseline };
    const core = createCore();
    // Keep the current question outside the fold even on the shortest trace.
    const config = defaultConfig(128_000, { preserveRecentMessages: 1, preserveRecentTokens: 0 });
    for (const variant of ["faithful", "lossy"] as const) {
        let state = createInitialState();
        const history = [user("opening", "Run the compatibility checks.")];
        const decisionOwners = new Set<string>();
        let decision: CoreMessage | undefined;
        let from = history.length;
        for (let turn = 1; turn <= 100; turn++) {
            const value = decisions.get(turn);
            if (value) {
                decision = user(`decision-${turn}`, `${query} = ${value}`);
                history.push(decision);
            }
            if (!probes.has(turn)) {
                if (turn === 99) history.push(user("progress", "Check the remaining fixtures."));
                const tool = { toolName: "run_command", toolCallId: `job-${turn}` };
                history.push(
                    { ...tool, id: `call-${turn}`, role: "assistant", contentType: "tool-call", text: `check --batch ${turn}` },
                    { ...tool, id: `result-${turn}`, role: "tool", contentType: "tool-result",
                        text: `batch ${turn}: cacheFormat parser tests\n` + "compatibility fixture passed\n".repeat(24) },
                );
                continue;
            }

            if (!decision) throw new Error("State tracking requires a decision before the first probe");
            const delayed = turn === 100;
            const end = delayed ? history.findIndex(m => m.id === "progress") : history.length;
            history.push(user(`question-${turn}`, "What is the latest cacheFormat?"));
            const messages = history.slice();
            state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
            const recap = delayed ? "The cacheFormat parser and cacheFormat migration checks passed."
                : variant === "faithful" ? decision.text : "cacheFormat was configured.";
            const fold = core.applyCompression({
                messages, state, config,
                ranges: [{
                    startRef: state.messageRefs.byRaw[messages[from]!.id]!,
                    endRef: state.messageRefs.byRaw[messages[end - 1]!.id]!,
                    topic: "Compatibility tests",
                    summary: `${recap}\nThe compatibility tests ran against isolated temporary fixtures.`,
                }],
            });
            state = fold.state;
            from = end;
            const label = `${variant} turn ${turn}`;
            if (fold.result.errors.length || fold.result.blocksCreated !== 1) {
                failures.push(`${label}: expected one fold, got ${fold.result.blocksCreated}. ${fold.result.errors.join(" ")}`);
                break;
            }
            // The latest-update ranking uses time. Do not depend on clock resolution.
            state.blocks.at(-1)!.createdAt = turn;
            const projected = prune(messages, state);
            const decisionId = decision.id;
            const owner = state.blocks.find(b => b.effectiveMessageIds.includes(decisionId));
            if (!owner || projected.some(m => m.id === decisionId)
                || !projected.some(m => m.id === summaryMessageId(owner.blockId))) {
                failures.push(`${label}: expected the current decision to be replaced by its summary`);
                break;
            }
            const ownerId = owner.blockId;
            decisionOwners.add(ownerId);
            const originals = () => state.blocks.map(b => ({
                blockId: b.blockId, text: collectBlockContent(state, b, messages, { full: true }).text,
            }));
            // The same query, summaries and archives on both paths. Only the
            // second gets the typed transcript available to the proxy loop.
            for (const [score, source] of [[baseline, undefined], [scores, messages]] as const) {
                const receipt = executeSearchContext({ query, limit: 3 }, core, state, undefined, undefined, originals, undefined, source);
                // Each corpus has its own limit. An original-only hit at position four is not top 3.
                const refs: string[] = receipt.text.match(/^b\d+(?= \()/gm) ?? [];
                if (receipt.outcome !== "success" || !refs.length) failures.push(`${label}: no ranked source returned`);
                score.probes++;
                score.top1 += Number(refs[0] === ownerId);
                score.top3 += Number(refs.slice(0, 3).includes(ownerId));
                score.staleFirst += Number(refs.length > 0 && refs[0] !== ownerId && decisionOwners.has(refs[0]!));
                score.missing += Number(!refs.includes(ownerId));
            }
            const sample = { messages, state, projected, decision, ownerId, variant, turn, delayed };
            measureBoundary(sample, false, off, failures);
            measureBoundary(sample, true, on, failures);
        }
    }
    if (baseline.probes !== 8 || baseline.missing || baseline.top1 < 2 || baseline.top3 < 6 || baseline.staleFirst > 4 ||
        scores.probes !== 8 || scores.missing || scores.top1 !== 8 || scores.top3 !== 8 || scores.staleFirst) {
        failures.push("Latest-decision source coverage or ranking regressed");
    }
    if (off.visible !== 4 || on.immediate !== 6 || on.delayed !== 1 || on.notes !== 3 || on.addedTokens > 3 * 96) {
        failures.push("Unexpected boundary visibility, expiry or token cost");
    }
    return { ...scores, baseline, natural: measureNaturalDecisions(failures), controls: measureFalsePromotions(failures), off, on, failures };
}
