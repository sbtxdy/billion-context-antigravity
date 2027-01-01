import assert from "node:assert/strict";
import test from "node:test";
import { aggregateSuiteReport, formatMarkdownReport, scenarioResult } from "../benchmarks/metrics.js";
import { ALL_SCENARIOS } from "../benchmarks/scenarios.js";
import { evaluatePrefetch } from "../benchmarks/prefetch.js";

const sample = { id: "sample", title: "Sample", durationMs: 1, failures: [] };

test("Antigravity SSE cache fixture cannot contribute compression, replay or upstream usage samples", () => {
    const s = ALL_SCENARIOS.find(item => item.id === "antigravity-v1internal-hotpaths")!.run();
    assert.deepEqual(s.failures, []);
    assert.equal(s.efficiency.rawTokens, null);
    assert.equal(s.efficiency.finalTokens, null);
    assert.equal(s.efficiency.stages.foldSavedTokens, null);
    assert.equal(s.cacheStability.prefixByteChecks, 0);
    const report = aggregateSuiteReport([s], 1);
    const a = report.aggregate;
    assert.equal(a.compressionSamples, 0);
    assert.equal(a.avgTokenReductionPct, null);
    assert.equal(a.prefixStabilityPct, null);
    assert.equal(a.errorPreservationPct, null);
    assert.equal(a.losslessRecoveryPct, null);
    assert.equal(a.sliceSavingsPct, null);
    assert.equal(a.retryUsage, null);
    assert.equal(a.cacheUsage, null);
    assert.deepEqual(a.fixtureCacheUsage, { promptTokens: 12000, cachedTokens: 9600, cacheHitPct: 80 });
    const md = formatMarkdownReport(report);
    assert.match(md, /Mean input reduction \*\*N\/A\*\*/);
    assert.match(md, /Upstream cache hit \*\*N\/A\*\*/);
    assert.doesNotMatch(md, /null|undefined|NaN|N\/A%/);

    const measured = scenarioResult({
        ...sample, efficiency: { rawTokens: 100, finalTokens: 75, stages: { ccrSavedTokens: 25 } },
        cacheStability: { prefixByteChecks: 2, prefixByteMatches: 1 },
    });
    const mixed = aggregateSuiteReport([s, measured], 2).aggregate;
    assert.equal(mixed.compressionSamples, 1);
    assert.equal(mixed.avgTokenReductionPct, 25);
    assert.equal(mixed.prefixStabilityPct, 50);
});

test("a recorded false positive survives aggregation even without a benign sample count", () => {
    const unknown = scenarioResult(sample);
    const hit = scenarioResult({ ...sample, fidelity: { secretFalsePositives: 1 } });
    const clean = scenarioResult({ ...sample, fidelity: { benignSamples: 3 } });
    assert.equal(unknown.fidelity.secretFalsePositives, null);
    assert.equal(hit.fidelity.secretFalsePositives, 1);
    assert.equal(clean.fidelity.secretFalsePositives, 0);
    assert.equal(aggregateSuiteReport([unknown, hit, clean], 3).aggregate.secretFalsePositives, 1);
});

test("real zeroes, growth, retries and paired retrieves use independent denominators", () => {
    const zero = scenarioResult({
        ...sample, efficiency: { rawTokens: 100, finalTokens: 100, stages: { ccrSavedTokens: 0 } },
        cacheUsage: { promptTokens: 100, cachedTokens: 0 },
        recovery: { archivedItemsTotal: 1, losslessExactMatches: 1, rawExactMatches: 0, fullRetrieveTokens: 50, slicedRetrieveTokens: 10 },
        fidelity: { errorOutputsTotal: 1, errorOutputsPreserved: 1, finalErrorSignalsTotal: 2, finalErrorSignalsRetained: 2, finalErrorsVerbatim: 0 },
    });
    const growth = scenarioResult({
        ...sample, efficiency: { rawTokens: 200, finalTokens: 240, stages: { ccrSavedTokens: -40 } },
        cacheUsage: { promptTokens: 300, cachedTokens: 200 },
        retryUsage: { attempts: 2, inputTokens: 37, outputTokens: 13 },
        recovery: { archivedItemsTotal: 2, losslessExactMatches: 1, rawExactMatches: 1, fullRetrieveTokens: 500, slicedRetrieveTokens: null },
        failures: ["No matching slice"],
    });
    assert.equal(zero.cacheUsage?.cacheHitPct, 0);
    assert.equal(zero.efficiency.stages.ccrSavedTokens, 0);
    assert.equal(growth.recovery.sliceSavingsPct, null);
    const report = aggregateSuiteReport([zero, growth], 2);
    assert.equal(report.allPassed, false);
    const a = report.aggregate;
    assert.equal(a.avgTokenReductionPct, -10);
    assert.equal(a.cacheUsage?.cacheHitPct, 50);
    assert.deepEqual(a.retryUsage, growth.retryUsage);
    assert.equal(a.retrievePairs, 1);
    assert.equal(a.fullRetrieveTokens, 50);
    assert.equal(a.slicedRetrieveTokens, 10);
    assert.equal(a.sliceSavingsPct, 80);
    assert.equal(a.losslessRecoveryPct, 66.67);
    assert.equal(a.rawRecoveryPct, 33.33);
    assert.equal(a.finalErrorSignalPct, 100);
    assert.equal(a.finalErrorVerbatimPct, 0);
});

test("prefetch predicts before later versions arrive and charges unused reads even on silent turns", () => {
    const replay = evaluatePrefetch([
        { ref: "a", preview: "ledger", bytes: 100 },
        { ref: "b", preview: "relay", bytes: 300 },
        { query: "ledger" }, { read: "a" }, { read: "a" },
        { ref: "c", preview: "ledger ledger", bytes: 50 }, // Must not affect the first ranking.
        { query: "relay" },
        { ref: "b", preview: "relay", bytes: 250 }, { read: "b" }, // Stale prediction misses.
        { query: "ledger" }, // Both matches wasted.
    ]);
    assert.equal(replay.readTurns, 2);
    assert.equal(replay.demandBytes, 350);
    assert.deepEqual(replay.ranked1, {
        hitTurns: 1, hitPct: 50, prefetchedBytes: 450, missedBytes: 250, wastedBytes: 350, readAmplification: 2,
    });
    assert.deepEqual(replay.ranked3, {
        hitTurns: 1, hitPct: 50,
        prefetchedBytes: 550, missedBytes: 250, wastedBytes: 450, readAmplification: 800 / 350,
    });
    assert.equal(replay.recent1.hitTurns, 0);
    assert.equal(replay.recent3.hitTurns, 1);
});

test("a Top 3 hit still charges the unpredicted fourth item in a multi-read turn", () => {
    const replay = evaluatePrefetch([
        { ref: "a", preview: "ledger", bytes: 100 },
        { ref: "b", preview: "ledger ledger", bytes: 200 },
        { ref: "c", preview: "ledger ledger ledger", bytes: 300 },
        { ref: "d", preview: "ledger ledger ledger ledger", bytes: 400 },
        { query: "ledger" }, { read: "a" }, { read: "b" },
    ]);
    assert.equal(replay.demandBytes, 300);
    assert.deepEqual(replay.ranked1, {
        hitTurns: 0, hitPct: 0, prefetchedBytes: 400, missedBytes: 300, wastedBytes: 400, readAmplification: 700 / 300,
    });
    assert.deepEqual(replay.ranked3, {
        hitTurns: 1, hitPct: 100,
        prefetchedBytes: 900, missedBytes: 100, wastedBytes: 700, readAmplification: 1000 / 300,
    });
});

test("prefetch uses a distinct synthetic denominator and reports unknown rates when nothing was read", () => {
    const p = evaluatePrefetch([{ ref: "a", preview: "缓存", bytes: 128 }, { query: "缓存" }]);
    for (const policy of [p.ranked1, p.ranked3, p.recent1, p.recent3]) {
        assert.equal(policy.hitPct, null);
        assert.equal(policy.readAmplification, null);
        assert.equal(policy.wastedBytes, 128);
    }
    const report = aggregateSuiteReport([scenarioResult({ ...sample, prefetch: p })], 1);
    assert.equal(report.aggregate.cacheUsage, null);
    assert.equal(report.aggregate.compressionSamples, 0);
    assert.equal(report.aggregate.losslessRecoveryPct, null);
    const markdown = formatMarkdownReport(report);
    assert.match(markdown, /Ranked Top 1 \| N\/A \| 128 \| 128 \| 0 \| N\/A/);
    assert.match(markdown, /Ranked Top 3 \| N\/A \| 128 \| 128 \| 0 \| N\/A/);
    assert.doesNotMatch(markdown, /NaN|Infinity|null|undefined|0\/0/);
});
