import assert from "node:assert/strict";
import { test } from "node:test";
import { googleToCore, type BiliMessage } from "acp-kernel/wire";
import { applyBatchPrunePass, replayBatchPruneCommitted, scaleBatchPruneSavings } from "../src/batch-prune.js";

const config = {
    enabled: true, minSavingsTokens: 100, preserveRecentMessages: 1, horizonTurns: 6,
    shedOldMedia: true, keepRecentMediaTurns: 0,
};
const common = {
    config, nowMs: 100_000, priceProfile: { w: 1, r: 0.05, q: 5 },
    countTokens: (text: string) => text.length, estimateImageTokens: () => 10_000,
};
const recovery = { recoverableRefs: new Set(["m00001"]), refByRawId: { img: "m00001" } };
const image: BiliMessage = {
    id: "img", role: "user", contentType: "text", text: "[image]", imageBase64: "AAAA", imageMediaType: "image/png",
    rawGoogleParts: [{ inlineData: { mimeType: "image/png", data: "AAAA" } }],
};
const tail: BiliMessage = { id: "tail", role: "user", contentType: "text", text: "continue" };
const reads = googleToCore({
    contents: [
        ...["a", "b"].flatMap(id => {
            const call = { id, name: "read_file" };
            const args = { Path: "src/a.ts", StartLine: 1, EndLine: 200 };
            const output = "Showing lines 1-200 of 200\n" + "data".repeat(2_000);
            return [
                { role: "model", parts: [{ functionCall: { ...call, args } }] },
                { role: "user", parts: [{ functionResponse: { ...call, response: { output } } }] },
            ];
        }),
        { role: "user", parts: [{ text: "continue" }] },
    ],
}).msgs;
const mixed = [image, { ...tail, id: "stable", text: "x".repeat(26_000) }, ...reads];

test("text savings and minimum floor share upstream units without rescaling the observed prefix", () => {
    const counts = (cachedPrefixTokens?: number, minSavingsTokens = 100) => [0.6, 1, 1.6].map(savingsScale =>
        applyBatchPrunePass(reads, { ...common, savingsScale, cachedPrefixTokens, config: { ...config, minSavingsTokens } }).committedNow);
    assert.deepEqual(counts(9_000), [0, 1, 1]);
    assert.deepEqual(counts(13_000), [0, 0, 1]);
    assert.deepEqual(counts(0, 8_000), [0, 0, 1]);
    assert.deepEqual(counts(), [0, 0, 0], "the local prefix fallback must scale with the same text");
});

test("both horizons price mixed suffixes identically in observation and execution while reports stay raw", () => {
    const opts = { ...common, ...recovery, cachedPrefixTokens: 28_000 };
    const free = applyBatchPrunePass(mixed, { ...opts, foldJustCommitted: true });
    const media = free.ledger.committed.img!.savedTokens;
    const text = free.committedSavingsTokens - media;
    assert.equal(free.committedMediaSavingsTokens, media);
    // The shorter horizon selects none, the trailing read only, then both the image and the read.
    const raw = [0, text, text + media];
    for (const [savingsScale, baseline, proposed] of [[0.6, 0, 1], [1, 1, 2], [1.6, 2, 2]] as const) {
        const fixed = applyBatchPrunePass(mixed, { ...opts, savingsScale });
        const trial = (observe: boolean) => applyBatchPrunePass(mixed, {
            ...opts, savingsScale, horizonTrial: { turns: 16, observe },
        });
        const { horizonComparison, ...observed } = trial(true);
        const active = trial(false);
        assert.deepEqual(observed, fixed);
        assert.equal(fixed.committedNow, baseline);
        assert.equal(active.committedNow, proposed);
        assert.deepEqual(horizonComparison, { baseline: raw[baseline], proposed: raw[proposed] });
        assert.deepEqual(active.horizonComparison, horizonComparison);
        assert.equal(active.ledger.totalSavedTokens, raw[proposed]);
        assert.equal(active.pendingSavingsTokens, proposed === 1 ? media : 0);
        assert.equal(scaleBatchPruneSavings(free.committedSavingsTokens, savingsScale, media), media + Math.round(text * savingsScale));
    }
});

test("image weights stay fixed in the stable prefix and in emergency savings floors", () => {
    for (const [savingsScale, cachedPrefixTokens, count] of [[0.6, 11_000, 1], [1.6, 24_000, 0]] as const) {
        const result = applyBatchPrunePass([image, ...reads], { ...common, savingsScale, cachedPrefixTokens });
        assert.equal(result.committedNow, count, "the unrecoverable image stays ahead of the priced suffix");
    }
    for (const savingsScale of [0.6, 1, 1.6]) {
        const snips = [4_000, 5_000].map(tokens => applyBatchPrunePass([image, tail], {
            ...common, ...recovery, savingsScale, modelContextLimit: 100_000, cachedPrefixTokens: 90_000,
            currentTokens: 90_000, estimateImageTokens: () => tokens,
            config: { ...config, snipEnabled: true, snipTriggerRatio: 0.85, snipTargetRatio: 0.82, minSavingsTokens: 30_000 },
        }).snipCommittedCount);
        assert.deepEqual(snips, [0, 1], "only the larger image clears the 4,500-token prefix floor");
    }
});

test("snip sizing deducts media replay and fresh text commitments exactly once", () => {
    const opts = { ...common, ...recovery, config: { ...config, snipEnabled: true, snipTriggerRatio: 0.85, snipTargetRatio: 0.8 } };
    const local = applyBatchPrunePass(mixed, { ...opts, cachedPrefixTokens: 28_000, modelContextLimit: 50_000 });
    assert.equal(local.committedNow, 2);
    assert.equal(local.snipCommittedCount, 1, "the post-read estimate still exceeds 42,500 tokens");
    const { ledger } = applyBatchPrunePass([image, tail], { ...opts, foldJustCommitted: true });
    const pre = replayBatchPruneCommitted([image, tail], ledger, recovery);
    assert.equal(pre.replayedMediaSavingsTokens, ledger.committed.img!.savedTokens);
    assert.equal(replayBatchPruneCommitted(pre.messages, ledger, recovery).replayedMediaSavingsTokens, undefined);
    for (const savingsScale of [0.6, 1, 1.6]) {
        const snips = [92_000, 95_000].map(currentTokens => {
            const result = applyBatchPrunePass([image, ...reads], {
                ...opts, ledger, savingsScale, currentTokens, cachedPrefixTokens: 90_000, modelContextLimit: 100_000,
            });
            assert.equal(result.replayedMediaSavingsTokens, pre.replayedMediaSavingsTokens);
            return result.snipCommittedCount;
        });
        assert.deepEqual(snips, [0, 1], "removing the same image straddles the 85,000-token trigger at all scales");
    }
});
