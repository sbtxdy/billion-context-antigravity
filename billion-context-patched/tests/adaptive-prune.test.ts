import assert from "node:assert/strict";
import { test } from "node:test";
import type { BiliMessage } from "acp-kernel/wire";
import { applyBatchPrunePass, createBatchPruneLedger, evaluateBatchCommitGate } from "../src/batch-prune.js";
import { selectProfitablePruneSuffix } from "../src/batch-prune-policy.js";

type Options = NonNullable<Parameters<typeof applyBatchPrunePass>[1]>;
const config = { enabled: true, minSavingsTokens: 100, preserveRecentMessages: 1, horizonTurns: 2 };
const defaults = { config, nowMs: 100_000, countTokens: (text: string) => text.length, cachedPrefixTokens: 13_000 };
const trial = { turns: 10, observe: false };

function duplicateReads(): BiliMessage[] {
    const text = "Showing lines 1-200 of 200\n" + "data".repeat(2000);
    const messages: BiliMessage[] = [];
    for (const id of ["a", "b"]) {
        const args = { Path: "src/a.ts", StartLine: 1, EndLine: 200 };
        const call = { id, name: "read_file" };
        messages.push({
            id: "call-" + id, role: "assistant", contentType: "tool-call", toolCallId: id,
            toolName: call.name, text: JSON.stringify(args), rawGoogleParts: [{ functionCall: { ...call, args } }],
        }, {
            id: "result-" + id, role: "tool", contentType: "tool-result", toolCallId: id,
            toolName: call.name, text, rawGoogleParts: [{ functionResponse: { ...call, response: { output: text } } }],
        });
    }
    messages.push({ id: "tail", role: "user", contentType: "text", text: "continue" });
    return messages;
}

test("observed horizon only predicts savings, active horizon commits the selected batch once", () => {
    const messages = duplicateReads();
    const fixed = applyBatchPrunePass(messages, defaults);
    assert.equal(fixed.gateReason, "cadoc-unprofitable");
    const { horizonComparison, ...observed } = applyBatchPrunePass(messages, {
        ...defaults, horizonTrial: { ...trial, observe: true },
    });
    assert.deepEqual(observed, fixed);
    const active = applyBatchPrunePass(messages, { ...defaults, horizonTrial: trial });
    assert.equal(active.gateReason, "cadoc-profitable");
    assert.equal(active.committedNow, 1);
    assert.equal(active.ledger.commits, 1);
    assert.deepEqual(horizonComparison, { baseline: 0, proposed: active.committedSavingsTokens });
    assert.deepEqual(active.horizonComparison, horizonComparison);
    const replay = applyBatchPrunePass(messages, { ...defaults, horizonTrial: trial, ledger: active.ledger });
    assert.equal(replay.replayedCount, 1);
    assert.equal(replay.committedNow, 0);
    assert.equal(replay.horizonComparison, undefined);
    const shorter = applyBatchPrunePass(messages, {
        ...defaults, config: { ...config, horizonTurns: trial.turns }, horizonTrial: { turns: 2, observe: false },
    });
    assert.deepEqual(shorter.horizonComparison, { baseline: active.committedSavingsTokens, proposed: 0 });
    assert.equal(shorter.committedNow, 0);
    assert.equal(shorter.pendingCount, 1);
});

test("both horizons can choose different profitable suffixes of a single batch", () => {
    const result = selectProfitablePruneSuffix({
        candidates: [{ messageIndex: 2, savedTokens: 5_000 }, { messageIndex: 0, savedTokens: 1_000 }],
        messageTokens: [2_000, 4_000, 6_000],
        cachedPrefixTokens: 12_000,
        freeRewrite: false,
        horizonTrial: { turns: 12, observe: false },
        evaluateGate: (pendingSavingsTokens, affectedPrefixTokens, horizonTurns = 4) => evaluateBatchCommitGate({
            foldJustCommitted: false, pendingSavingsTokens, affectedPrefixTokens,
            cachedPrefixTokens: 12_000, turnsSinceLastCommit: 10,
            config: { minSavingsTokens: 1_000, horizonTurns },
        }),
    });
    assert.deepEqual(result.horizonComparison, { baseline: 5_000, proposed: 6_000 });
    assert.deepEqual(result.selected.map(c => c.messageIndex), [0, 2]);
});

test("invalid trials and non-economic gates keep the entire fixed-horizon result", () => {
    const messages = duplicateReads();
    const fixed = applyBatchPrunePass(messages, defaults);
    for (const turns of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
        assert.deepEqual(applyBatchPrunePass(messages, { ...defaults, horizonTrial: { ...trial, turns } }), fixed);
    }
    const cases: Array<[string, Options]> = [
        ["model-switch", { modelSwitched: true }],
        ["cadoc-unprofitable", { modelSwitched: true, config: { ...config, modelSwitchFreePrune: false } }],
        ["cadoc-profitable", { cachedPrefixTokens: 1 }],
        ["fold-piggyback", { foldJustCommitted: true, freeRewriteFromIndex: 0 }],
        ["idle-cold-cache", { config: { ...config, idleColdMinutes: 1 }, lastUpstreamAtMs: 1 }],
        ["below-min-savings", { config: { ...config, minSavingsTokens: 20_000 } }],
        ["cooldown", { ledger: { ...createBatchPruneLedger(), lastCommitTurn: 0, commits: 1 } }],
        ["emergency-snip", { config: { ...config, snipEnabled: true }, currentTokens: 9_800, modelContextLimit: 10_000 }],
        ["cadoc-unprofitable", { config: { ...config, snipEnabled: false }, currentTokens: 9_600, modelContextLimit: 10_000, hardCliffRatio: 0.95 }],
        ["hot-tail-unsealed", { currentModel: "gemini-4-hydrogen-medium", hotTailAnchorTokens: 4096, hotTailAnchorTailId: "call-a" }],
    ];
    for (const [reason, extra] of cases) {
        const opts = { ...defaults, ...extra };
        const baseline = applyBatchPrunePass(messages, opts);
        assert.equal(baseline.gateReason, reason);
        assert.deepEqual(applyBatchPrunePass(messages, { ...opts, horizonTrial: trial }), baseline);
    }
});
