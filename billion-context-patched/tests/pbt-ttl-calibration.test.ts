import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import {
    _resetTtlCalibrationForTest,
    flushTtlCalibration,
    getConfirmedColdThresholdMs,
    getEffectiveTtlThresholdMs,
    getTtlStatus,
    hydrateTtlCalibration,
    recordTtlObservation,
} from "../src/ttl-calibration.ts";
import { rmrf } from "./tmp-rm.ts";

function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

test("PBT: ttl-calibration bounds sample counts, protects high-gap warm strata, decays >7d stale entries, and keeps thresholds monotonic/finite", async () => {
    const SEED = 0x517cc1b7;
    const rng = mulberry32(SEED);
    const origin = "https://daily-cloudcode-pa.googleapis.com";
    const baseTs = 1_700_000_000_000;

    try {
        for (let trial = 0; trial < 40; trial++) {
            _resetTtlCalibrationForTest();
            const model = `gemini-4-pbt-${trial}-xhigh`;
            let ts = baseTs;

            // Inject a few high-gap warm observations (e.g. 10m and 20m) before flooding short warm samples.
            const longWarmGaps = [600_000, 1_200_000, 1_900_000];
            for (const g of longWarmGaps) {
                assert.equal(recordTtlObservation({ upstream: origin, model, gapMs: g, outcome: "warm", ts: (ts += 1_000) }), true);
            }

            // Record random warm/cold sequence across 50..85 observations.
            const count = 50 + Math.floor(rng() * 35);
            for (let i = 0; i < count; i++) {
                const outcome: "warm" | "cold" = rng() < 0.78 ? "warm" : "cold";
                const gapMs = outcome === "warm"
                    ? 30_000 + Math.floor(rng() * 150_000)
                    : 60_000 + Math.floor(rng() * 3_500_000);
                ts += 1_000 + Math.floor(rng() * 30_000);
                const accepted = recordTtlObservation({ upstream: origin, model, gapMs, outcome, ts });
                assert.equal(accepted, true);

                const status = getTtlStatus(origin, model, ts, ts + Math.floor(rng() * 600_000));
                assert.ok(Number.isFinite(status.effectiveTtlSec) && status.effectiveTtlSec > 0);
                assert.ok(status.warmSamples <= 32, `warmSamples (${status.warmSamples}) exceeded 32`);
                assert.ok(status.coldSamples <= 32, `coldSamples (${status.coldSamples}) exceeded 32`);
                assert.ok(status.warmSamples + status.coldSamples <= 64, "total sample cap <= 64 violated");
                if (status.remainingSec !== null) {
                    assert.ok(Number.isFinite(status.remainingSec) && status.remainingSec >= 0);
                }

                const effMs = getEffectiveTtlThresholdMs(origin, model);
                assert.ok(Number.isFinite(effMs) && effMs >= 300_000 && effMs <= 3_600_000);

                // Safety multiplier clamping & conservative monotonicity on getConfirmedColdThresholdMs
                const multRaw = rng() < 0.2 ? NaN : rng() * 10 - 1; // tests negative, >4, NaN, and normal [1..4]
                const cold = getConfirmedColdThresholdMs(origin, model, multRaw);
                if (cold !== null) {
                    assert.ok(cold.thresholdMs >= cold.warmBoundMs, `thresholdMs ${cold.thresholdMs} < warmBoundMs ${cold.warmBoundMs}`);
                    assert.ok(cold.thresholdMs >= 300_000, `thresholdMs ${cold.thresholdMs} < 300_000`);
                    assert.ok(cold.thresholdMs <= Math.max(3_600_000, cold.warmBoundMs) * 4 + 4, "safety multiplier cap <= 4 violated");
                    assert.ok(cold.coldAnchorMs > cold.warmBoundMs, "cold anchor must exceed warm bound");
                }
            }

            // High-gap warm evidence must survive short-gap flooding (stratum retention).
            const postFloodStatus = getTtlStatus(origin, model);
            assert.ok(
                (postFloodStatus.lowerBoundSec ?? 0) >= 1_200,
                `trial=${trial}: high-gap warm evidence lost during short-gap flood (lowerBoundSec=${postFloodStatus.lowerBoundSec})`,
            );

            // >7d jump evicts old observations relative to newest timestamp.
            const jumpTs = ts + 8 * 86_400_000;
            recordTtlObservation({ upstream: origin, model, gapMs: 45_000, outcome: "warm", ts: jumpTs });
            const decayedStatus = getTtlStatus(origin, model, jumpTs, jumpTs);
            assert.equal(decayedStatus.warmSamples, 1, "samples older than 7d relative to newest ts must decay");
            assert.equal(decayedStatus.coldSamples, 0);
        }

        // Hydrate / flush idempotency across kv_store roundtrip
        const dir = mkdtempSync(path.join(tmpdir(), "bili-pbt-ttl-"));
        const sessDir = path.join(dir, "sessions");
        mkdirSync(sessDir, { recursive: true });
        const prevUnified = process.env.BILI_STORAGE_UNIFIED;
        try {
            _resetTtlCalibrationForTest();
            process.env.BILI_STORAGE_UNIFIED = "full";
            const store = new SessionStore({ dir: sessDir, debounceMs: 0, enabled: true });
            _setStoreForTest(store);
            let ts = baseTs + 10_000;
            for (const g of [40_000, 90_000, 150_000, 210_000]) {
                recordTtlObservation({ upstream: origin, model: "gemini-4-hydrate", gapMs: g, outcome: "warm", ts: (ts += 1_000) });
            }
            for (const g of [400_000, 500_000]) {
                recordTtlObservation({ upstream: origin, model: "gemini-4-hydrate", gapMs: g, outcome: "cold", ts: (ts += 1_000) });
            }
            await flushTtlCalibration();
            const beforeHydrate = getTtlStatus(origin, "gemini-4-hydrate");
            const beforeCold = getConfirmedColdThresholdMs(origin, "gemini-4-hydrate", 1.15);

            _resetTtlCalibrationForTest();
            await hydrateTtlCalibration();
            const afterFirst = getTtlStatus(origin, "gemini-4-hydrate");
            await flushTtlCalibration();
            await hydrateTtlCalibration();
            const afterSecond = getTtlStatus(origin, "gemini-4-hydrate");

            assert.deepEqual(afterFirst.warmSamples, beforeHydrate.warmSamples);
            assert.deepEqual(afterFirst.coldSamples, beforeHydrate.coldSamples);
            assert.deepEqual(afterSecond.effectiveTtlSec, afterFirst.effectiveTtlSec);
            assert.deepEqual(getConfirmedColdThresholdMs(origin, "gemini-4-hydrate", 1.15), beforeCold);
        } finally {
            _resetStoreForTest();
            if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
            else process.env.BILI_STORAGE_UNIFIED = prevUnified;
            rmrf(dir);
        }

        // Stratified outlier resistance & monotonic bounds against adversarial extreme gaps
        for (let trial = 0; trial < 30; trial++) {
            _resetTtlCalibrationForTest();
            const m = `gemini-4-outlier-${trial}`;
            let ts = baseTs;
            for (const g of [120_000, 180_000, 240_000, 300_000]) {
                recordTtlObservation({ upstream: origin, model: m, gapMs: g, outcome: "warm", ts: (ts += 1_000) });
            }
            for (let k = 0; k < 24; k++) {
                const gap = 15_000 + Math.floor(rng() * 25_000);
                recordTtlObservation({ upstream: origin, model: m, gapMs: gap, outcome: "warm", ts: (ts += 1_000) });
            }
            const beforeOutlier = getEffectiveTtlThresholdMs(origin, m);
            // Single extreme warm outlier must remain bounded and finite
            recordTtlObservation({ upstream: origin, model: m, gapMs: 7_200_000, outcome: "warm", ts: (ts += 1_000) });
            const eff = getEffectiveTtlThresholdMs(origin, m);
            assert.ok(Number.isFinite(eff) && eff >= 300_000 && eff <= 3_600_000);
            assert.ok(eff >= beforeOutlier);
            const coldBound = getConfirmedColdThresholdMs(origin, m, 1.15);
            assert.equal(coldBound, null, "without cold observations confirmed cold threshold stays null");
        }
    } finally {
        _resetTtlCalibrationForTest();
    }
});
