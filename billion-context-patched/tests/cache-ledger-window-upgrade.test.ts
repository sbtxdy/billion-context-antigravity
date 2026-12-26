import assert from "node:assert/strict";
import { test } from "node:test";
import type { Session } from "../src/session.ts";

// Ledger capacity is captured at module load. Reproduce the deployed bounded
// window in this test process without relying on any machine-local settings.
const cap = 2048;
process.env.BILI_CACHE_LEDGER_LINES_MAX = String(cap);
const { getCacheLedger, recordCacheSample } = await import("../src/cache-ledger.ts");
const gemini = "gemini-4-neon-high";

for (const firstModel of [gemini, "claude-sonnet-4"]) {
    test("upgrading a full legacy ledger preserves the first Gemini peak even when switching to " + firstModel, () => {
        const s = {
            id: "legacy-window", metadata: { lastModel: gemini }, stats: {},
            state: { blocks: [], messageRefs: { byRaw: {}, byRef: {} }, tokenSnapshot: {} },
        } as unknown as Session;
        const led = getCacheLedger(s);
        const send = (input: number) => recordCacheSample(s, { at: 1_800_000_000_000 + 1000 * led.sampleSeq, input, cached: 100_000 });
        send(320_000);
        for (let i = 1; i < cap; i++) send(120_000);
        assert.equal(led.lines.length, cap);
        delete led.agg.geminiLongContext;
        s.metadata.lastModel = firstModel;
        send(170_000);
        assert.equal(led.lines[0]!.seq, 2, "legacy peak must actually leave the bounded history");
        s.metadata.lastModel = gemini;
        send(150_000);
        assert.equal(led.lines.length, cap);
        assert.deepEqual(getCacheLedger(s).agg.geminiLongContext, {
            peakInputTokens: 320_000,
            totalObservedTurns: cap + (firstModel === gemini ? 2 : 1),
            crossedTurns: 1,
            crossedFreshTokens: 220_000,
            crossedCachedTokens: 100_000,
        });
    });
}
