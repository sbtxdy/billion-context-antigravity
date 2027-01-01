import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { CompressionBlock } from "acp-kernel";
import { getCacheLedger, recordCacheFoldsFromBlocks, type UsageReport } from "../src/cache-ledger.ts";
import { settleAndWarnCacheCollapse, warnCacheCollapse } from "../src/cache-warn.ts";
import { setLogCapture } from "../src/logger.ts";
import type { Session } from "../src/session.ts";

const warnings: string[] = [];

beforeEach(() => {
    warnings.length = 0;
    setLogCapture((level, msg) => {
        if (level === "warn") warnings.push(msg);
    });
});

afterEach(() => {
    setLogCapture(null);
});

function makeSession(): Session {
    return {
        id: `cw-${Math.random().toString(36).slice(2, 8)}`,
        metadata: {},
        stats: { lastInputTokens: 0, inputTokens: 0, cachedTokens: 0, cacheSamples: 0 },
        state: { blocks: [], messageRefs: { byRaw: {}, byRef: {} }, tokenSnapshot: {} },
    } as unknown as Session;
}

test("collapse after a healthy cache warns exactly once", () => {
    const session = makeSession();
    warnCacheCollapse(session, 50000, 45000);
    for (let i = 0; i < 10; i++) warnCacheCollapse(session, 50000, 100);
    const hits = warnings.filter((w) => w.includes("prompt-cache collapse"));
    assert.equal(hits.length, 1, "warns once");
    assert.match(hits[0]!, /input=50000, cached=100/);
});

test("no warning without a prior high-hit sample", () => {
    const session = makeSession();
    for (let i = 0; i < 10; i++) warnCacheCollapse(session, 50000, 0);
    assert.equal(warnings.filter((w) => w.includes("prompt-cache collapse")).length, 0);
});

test("a mid-run partial hit resets the low streak", () => {
    const session = makeSession();
    warnCacheCollapse(session, 50000, 45000);
    warnCacheCollapse(session, 50000, 0);
    warnCacheCollapse(session, 50000, 0);
    warnCacheCollapse(session, 50000, 0);
    warnCacheCollapse(session, 50000, 0);
    warnCacheCollapse(session, 50000, 10000, );
    for (let i = 0; i < 4; i++) warnCacheCollapse(session, 50000, 0);
    assert.equal(warnings.filter((w) => w.includes("prompt-cache collapse")).length, 0, "streak broken at 4 < 5");
    warnCacheCollapse(session, 50000, 0);
    assert.equal(warnings.filter((w) => w.includes("prompt-cache collapse")).length, 1, "a full second streak warns");
});

test("small inputs are never counted", () => {
    const session = makeSession();
    warnCacheCollapse(session, 50000, 45000);
    for (let i = 0; i < 10; i++) warnCacheCollapse(session, 500, 0);
    assert.equal(warnings.filter((w) => w.includes("prompt-cache collapse")).length, 0);
});

const collapseLogs = () => warnings.filter((w) => w.includes("prompt-cache collapse"));
const baseTime = 1_800_000_000_000;

function sample(session: Session, turn: number, cached: number | null, overrides: Partial<UsageReport> = {}) {
    return settleAndWarnCacheCollapse(session, {
        total: 100_000 + turn * 500, reportedCached: cached, at: baseTime + turn * 1000,
        protocol: "google", upstream: "https://primary.example", model: "gemini-4-neon-medium",
        ...overrides,
    });
}

for (const cached of [0, null]) {
    test(`Gemini +500 input turns warn once after five large losses (reportedCached=${cached})`, () => {
        const session = makeSession();
        assert.equal(sample(session, 0, 90_000), 90_000);
        for (let turn = 1; turn <= 6; turn++) {
            assert.equal(sample(session, turn, cached), 0);
            const line = getCacheLedger(session).lines.at(-1)!;
            assert.equal(line.hitPct, 0);
            assert.equal(line.sdtr, undefined);
            assert.equal(collapseLogs().length, turn < 5 ? 0 : 1);
        }
        assert.match(collapseLogs()[0]!, /input=102500, cached=0/);
        assert.equal(session.stats.cachedTokens, 90_000);
        assert.equal(session.stats.cacheSamples, 7);
        assert.equal(getCacheLedger(session).agg.unknownSamples, 0);
    });
}

test("missing cache counts require a positive read on this Google upstream", () => {
    const session = makeSession();
    const other = { upstream: "https://unverified.example" };
    assert.equal(sample(session, 0, null), null);
    assert.equal(sample(session, 1, 90_000), 90_000);
    assert.equal(sample(session, 2, 0, other), 0);
    assert.equal(sample(session, 3, null, other), null);
    assert.equal(sample(session, 4, null, { protocol: "responses" }), null);
    assert.equal(sample(session, 5, 0, { total: 0 }), null);
    assert.equal(sample(session, 6, null), 0);
    assert.equal(session.stats.cacheSamples, 3);
    assert.equal(getCacheLedger(session).agg.unknownSamples, 3);
    assert.equal(collapseLogs().length, 0);
});

test("an unmeasured response breaks a low streak", () => {
    const session = makeSession();
    sample(session, 0, 90_000);
    for (let turn = 1; turn <= 4; turn++) sample(session, turn, 0);
    assert.equal(sample(session, 5, null, { protocol: "responses" }), null);
    for (let turn = 6; turn <= 9; turn++) sample(session, turn, 0);
    assert.equal(collapseLogs().length, 0);
    sample(session, 10, null);
    assert.equal(collapseLogs().length, 1);
});

test("a switched model needs its own warm baseline before collapse detection", () => {
    const session = makeSession();
    sample(session, 0, 90_000);
    const switched = { model: "gemini-4-hydrogen-xhigh" };
    for (let turn = 1; turn <= 11; turn++) sample(session, turn, null, switched);
    assert.equal(getCacheLedger(session).lines[1]?.sw, 1);
    assert.equal(collapseLogs().length, 0);
    sample(session, 12, 100_000, switched);
    for (let turn = 13; turn <= 17; turn++) sample(session, turn, null, switched);
    assert.equal(collapseLogs().length, 1);
});

test("an earlier warning does not silence a different cache namespace after it warms", () => {
    const session = makeSession();
    sample(session, 0, 90_000);
    for (let turn = 1; turn <= 6; turn++) sample(session, turn, 0);
    assert.equal(collapseLogs().length, 1);
    const other = { upstream: "https://second.example" };
    for (let turn = 7; turn <= 16; turn++) sample(session, turn, 0, other);
    assert.equal(collapseLogs().length, 1);
    sample(session, 17, 100_000, other);
    for (let turn = 18; turn <= 24; turn++) sample(session, turn, 0, other);
    assert.equal(collapseLogs().length, 2);
});

test("a measured tail re-bill and fold-attributed misses do not count as a collapse", () => {
    const session = makeSession();
    sample(session, 0, 98_000);
    sample(session, 1, 99_500);
    assert.equal(getCacheLedger(session).lines[1]?.sdtr, 1);
    recordCacheFoldsFromBlocks(session, [{
        blockId: "b1", createdAt: baseTime + 1500, compressedTokens: 35_000, summary: "brief",
    } as CompressionBlock]);
    for (let turn = 2; turn <= 6; turn++) {
        assert.equal(sample(session, turn, null, { total: 70_000 + turn * 500 }), 0);
    }
    assert.equal(getCacheLedger(session).lines[2]?.foldSeq, 1);
    assert.equal(collapseLogs().length, 0);
});
