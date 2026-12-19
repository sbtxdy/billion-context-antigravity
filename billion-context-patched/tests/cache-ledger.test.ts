import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCacheReport, type CacheSample, type CoreMessage, type FoldEvent, type CompressionBlock } from "acp-kernel";
import { buildSessionCacheReport, canonicalSysFpForSettle, getCacheLedger, handleAcpCache, noteForwardedBody, noteInboundMessages, noteOutboundContextEstimates, recordCacheFoldsFromBlocks, recordCacheSample, settleUsageReport, withCacheCapture } from "../src/cache-ledger.ts";
import { METADATA_CANONICAL_SYS_FP } from "../src/fold-reconcile.ts";
import { displayContextBest, type Session } from "../src/session.ts";
import { _resetTtlCalibrationForTest, getTtlStatus } from "../src/ttl-calibration.ts";

let seq = 0;
function makeSession(): Session {
    seq += 1;
    return {
        id: `cl-${seq}`,
        metadata: {},
        stats: {},
        state: { blocks: [], messageRefs: { byRaw: {}, byRef: {} }, tokenSnapshot: {} },
    } as unknown as Session;
}

/** tokenSnapshot: m00001..m00020 @ 500 tok each; byRef maps ref→raw. */
function withView20(session: Session): void {
    const st = session.state as { messageRefs: { byRaw: Record<string, string>; byRef: Record<string, string> }; tokenSnapshot: Record<string, number>; blocks: CompressionBlock[] };
    for (let i = 1; i <= 20; i++) {
        const ref = `m${String(i).padStart(5, "0")}`;
        st.messageRefs.byRef[ref] = `raw${i}`;
        st.messageRefs.byRaw[`raw${i}`] = ref;
        st.tokenSnapshot[ref] = 500;
    }
}

function block(id: string, at: number, S: number, sigmaChars: number, startRef?: string): CompressionBlock {
    return {
        blockId: id,
        createdAt: at,
        compressedTokens: S,
        summary: "s".repeat(sigmaChars),
        startRef,
    } as unknown as CompressionBlock;
}

const T0 = Date.parse("2026-09-15T10:00:00Z");

test("incremental ledger closes the same identity as kernel batch", () => {
    const session = makeSession();
    withView20(session);

    // t=1000: cold start, 10% miss — no baseline, so the whole residual is
    // initial content (#1891), not a prefix re-pay.
    recordCacheSample(session, { at: T0 + 1000, input: 10000, cached: 9000 });
    // t=1500: fold b1 removes 5000 tok, summary 2048 tok, diverges at m00010 (X=4500).
    recordCacheFoldsFromBlocks(session, [block("b1", T0 + 1500, 5000, 8192, "m00010")], { V: 10000, Vp: 5000 });
    // t=2000: post-fold cliff: 6000 billed, only 1000 cached.
    recordCacheSample(session, { at: T0 + 2000, input: 6000, cached: 1000 });
    // t=2500: fold b2 removes 2000 tok, diverges at m00015 (X=7000 — near the tail).
    recordCacheFoldsFromBlocks(session, [block("b2", T0 + 2500, 2000, 4096, "m00015")], { V: 6000, Vp: 4000 });
    // t=3000: growth 1000 + a miss beyond it with no structural excess.
    recordCacheSample(session, { at: T0 + 3000, input: 7000, cached: 2000 });
    // t=4000: warm append, fully explained by growth.
    recordCacheSample(session, { at: T0 + 4000, input: 7500, cached: 7000 });

    const rawSamples: CacheSample[] = [
        { at: T0 + 1000, input: 10000, cached: 9000 },
        { at: T0 + 2000, input: 6000, cached: 1000 },
        { at: T0 + 3000, input: 7000, cached: 2000 },
        { at: T0 + 4000, input: 7500, cached: 7000 },
    ];
    const rawFolds: FoldEvent[] = [
        { at: T0 + 1500, tokensCompressed: 5000, summaryTokens: 2048, firstFoldStartTokens: 4500, viewBefore: 10000, viewAfter: 5000 },
        { at: T0 + 2500, tokensCompressed: 2000, summaryTokens: 1024, firstFoldStartTokens: 7000, viewBefore: 6000, viewAfter: 4000 },
    ];

    const inc = buildSessionCacheReport(session);
    const batch = buildCacheReport(rawSamples, rawFolds);
    // Parity with kernel batch holds for every bucket EXCEPT the single
    // intentional #1891 divergence: the no-baseline opener's residual is
    // rebooked ttlRepay → newContent in the incremental ledger (the kernel
    // batch path still books it as ttlRepay; bili never renders that path).
    assert.equal(inc.totals.input, batch.totals.input);
    assert.equal(inc.totals.cached, batch.totals.cached);
    assert.equal(inc.totals.compRepay, batch.totals.compRepay);
    assert.equal(inc.totals.residual, 0);
    assert.equal(inc.totals.balanced, true);
    assert.equal(inc.totals.newContent, batch.totals.newContent + 1000, "opener residual moved into new content");
    assert.equal(inc.totals.ttlRepay, batch.totals.ttlRepay - 1000, "opener residual removed from ttl re-pay");

    // Hand-computed expectations.
    // #2929: the @3000 sample (28.6% — cold) is now fold b1's SECOND claim
    // under the cold-tail window, so its structural excess (7000 − 4500 −
    // 1000 growth = 1500) moves from the unattributed ttl bucket into
    // compRepay; the batch path claims it identically.
    assert.equal(inc.totals.input, 30500);
    assert.equal(inc.totals.cached, 19000);
    assert.equal(inc.totals.newContent, 2500);
    assert.equal(inc.totals.compRepay, 3000);
    assert.equal(inc.totals.ttlRepay, 6000);
    // Line-level: the opener is no-baseline initial content. The nb flag lives
    // on the raw ledger line — report lines follow the kernel line shape.
    const rawOpener = getCacheLedger(session).lines[0]!;
    assert.equal(rawOpener.nb, 1);
    const opener = inc.lines.find((l) => l.seq === 1)!;
    assert.equal(opener.newContent, 1000);
    assert.equal(opener.ttlRepay, 0);
    // Line-level: the cliff request splits into comp 1500 (= input − X) / ttl 3500.
    const cliff = inc.lines.find((l) => l.seq === 2)!;
    assert.equal(cliff.missed, 5000);
    assert.equal(cliff.newContent, 0);
    assert.equal(cliff.compRepay, 1500);
    assert.equal(cliff.ttlRepay, 3500);
    assert.equal(cliff.foldSeq, 1);
    // #2929: the cold @3000 sample is b1's continuation claim — comp absorbs
    // the structural excess instead of leaking into the unattributed bucket.
    const cont = inc.lines.find((l) => l.seq === 3)!;
    assert.equal(cont.newContent, 1000);
    assert.equal(cont.compRepay, 1500);
    assert.equal(cont.ttlRepay, 2500);
    assert.equal(cont.foldSeq, 1);
    // Fold economics carry the measured values.
    const f1 = inc.folds.find((f) => f.seq === 1)!;
    assert.equal(f1.T, 3000);
    assert.equal(f1.hPct, 16.7);
    assert.equal(f1.S, 5000);
    assert.equal(f1.sigma, 2048);
    // k counts samples with f.at < s.at <= nextFold.at: only the @2000 cliff.
    assert.equal(f1.turnsToNextFold, 1);
});

test("incremental k spans ALL intermediate samples (parity with batch, #1286)", () => {
    const session = makeSession();
    withView20(session);
    recordCacheSample(session, { at: T0 + 1000, input: 10000, cached: 0 });
    // F1: S=12140, σ=1000 → breakevenTurns ≈ 2.5009 at the default {w:1,r:0.1,q:4}.
    recordCacheFoldsFromBlocks(session, [block("b1", T0 + 1500, 12140, 4000, "m00010")], { V: 10000, Vp: 5000 });
    recordCacheSample(session, { at: T0 + 2000, input: 10000, cached: 10000 });
    recordCacheSample(session, { at: T0 + 2600, input: 10000, cached: 10000 });
    recordCacheSample(session, { at: T0 + 3200, input: 10000, cached: 10000 });
    recordCacheFoldsFromBlocks(session, [block("b2", T0 + 4000, 2000, 4000, "m00015")], { V: 10000, Vp: 8000 });

    const rawSamples: CacheSample[] = [
        { at: T0 + 1000, input: 10000, cached: 0 },
        { at: T0 + 2000, input: 10000, cached: 10000 },
        { at: T0 + 2600, input: 10000, cached: 10000 },
        { at: T0 + 3200, input: 10000, cached: 10000 },
    ];
    const rawFolds: FoldEvent[] = [
        { at: T0 + 1500, tokensCompressed: 12140, summaryTokens: 1000, firstFoldStartTokens: 4500, viewBefore: 10000, viewAfter: 5000 },
        { at: T0 + 4000, tokensCompressed: 2000, summaryTokens: 1000, firstFoldStartTokens: 7000, viewBefore: 10000, viewAfter: 8000 },
    ];

    const inc = buildSessionCacheReport(session);
    const batch = buildCacheReport(rawSamples, rawFolds);
    assert.equal(inc.folds.length, batch.folds.length);
    for (let i = 0; i < inc.folds.length; i++) {
        const a = inc.folds[i]!;
        const b = batch.folds[i]!;
        for (const key of ["seq", "at", "S", "sigma", "Vprime", "hPct", "T", "requestsAfter", "savedSoFar", "turnsToNextFold", "netTokenDelta", "oneTimeCostUnits", "perTurnSavingUnits", "breakevenTurns", "paidBack", "cadenceOk"] as const) {
            assert.deepEqual(a[key], b[key], `fold ${i} ${key}: incremental ${String(a[key])} !== batch ${String(b[key])}`);
        }
    }
    for (const key of ["folds", "grossSaved", "repayCost", "summaryCost", "netTokens", "paidBackCount", "notPaidBackCount", "unobservedCount"] as const) {
        assert.deepEqual(inc.economics[key], batch.economics[key], `economics.${key}`);
    }

    // Hand-computed expectations: before #1286 the incremental path froze
    // F1.k at 1 (consumedFoldSeq gate ended its counting after one sample),
    // making paidBack false even though cadence (3) passes breakeven (≈2.5).
    const f1 = inc.folds.find((f) => f.seq === 1)!;
    assert.equal(f1.requestsAfter, 3);
    assert.equal(f1.turnsToNextFold, 3);
    assert.equal(f1.hPct, 100);
    assert.equal(f1.T, 0);
    assert.ok(Math.abs(f1.breakevenTurns! - 2.5008976660682225) < 1e-9);
    assert.equal(f1.paidBack, true);
    assert.equal(f1.cadenceOk, true);
    assert.equal(f1.savedSoFar, (12140 - 1000) * 3);
    const f2 = inc.folds.find((f) => f.seq === 2)!;
    assert.equal(f2.turnsToNextFold, null);
    // #2044: the last fold is now evaluable on the full post-fold window —
    // zero post-fold requests against a positive n* is NOT PAID BACK (yet),
    // no longer unobserved; cadenceOk stays null with no next fold.
    assert.equal(f2.paidBack, false);
    assert.equal(f2.cadenceOk, null);
    assert.equal(f2.requestsAfter, 0);
    assert.equal(inc.totals.balanced, true);
});

test("cold-start miss lands in the new-content bucket (no baseline, #1891); pure append is new content", () => {
    const session = makeSession();
    recordCacheSample(session, { at: T0 + 1000, input: 1000, cached: 0 });
    recordCacheSample(session, { at: T0 + 2000, input: 2000, cached: 1000 });
    const r = buildSessionCacheReport(session);
    const l1 = r.lines.find((l) => l.seq === 1)!;
    // #1891: no prior bill means nothing could have expired — the opener's
    // uncached input is initial content, not a prefix re-pay. (nb lives on the
    // raw ledger line — report lines follow the kernel line shape.)
    assert.equal(getCacheLedger(session).lines[0]!.nb, 1);
    assert.equal(l1.newContent, 1000);
    assert.equal(l1.ttlRepay, 0);
    assert.equal(l1.compRepay, 0);
    const l2 = r.lines.find((l) => l.seq === 2)!;
    assert.equal(l2.newContent, 1000);
    assert.equal(l2.ttlRepay, 0);
    assert.equal(r.initialBills.samples, 1);
    assert.equal(r.initialBills.inputTokens, 1000);
    assert.equal(r.totals.balanced, true);
});

test("bootstrap ignores pre-existing blocks; later blocks become folds", () => {
    const session = makeSession();
    withView20(session);
    const st = session.state as { blocks: CompressionBlock[] };
    st.blocks.push(block("b1", T0 + 100, 4000, 6400, "m00005"));
    st.blocks.push(block("b2", T0 + 200, 3000, 4800, "m00012"));
    recordCacheSample(session, { at: T0 + 1000, input: 9000, cached: 8000 });
    let led = (session.metadata as Record<string, { folds: unknown[]; lastBlockId: number }> & object)["cacheLedger"]!;
    assert.equal(led.folds.length, 0, "historical blocks are not folds");
    assert.equal(led.lastBlockId, 2);
    st.blocks.push(block("b3", T0 + 1500, 5000, 8192, "m00010"));
    recordCacheSample(session, { at: T0 + 2000, input: 5000, cached: 1000 });
    led = (session.metadata as Record<string, { folds: unknown[]; lastBlockId: number }> & object)["cacheLedger"]!;
    assert.equal(led.folds.length, 1);
    const r = buildSessionCacheReport(session);
    const l2 = r.lines.find((l) => l.seq === 2)!;
    assert.ok(l2.compRepay > 0, "post-bootstrap fold attributes re-pay");
    assert.equal(l2.foldSeq, 1);
});

test("plugin-mode lazy detection catches pi-created blocks at usage time", () => {
    const session = makeSession();
    withView20(session);
    recordCacheSample(session, { at: T0 + 1000, input: 10000, cached: 9000 });
    // pi compresses locally between requests; proxy sees the new block only
    // when the next request's state sync lands — no eager call here.
    const st = session.state as { blocks: CompressionBlock[] };
    st.blocks.push(block("b1", T0 + 1400, 5000, 8192, "m00010"));
    recordCacheSample(session, { at: T0 + 2000, input: 6000, cached: 1000 });
    const r = buildSessionCacheReport(session);
    assert.equal(r.folds.length, 1);
    const l2 = r.lines.find((l) => l.seq === 2)!;
    assert.equal(l2.compRepay, 1500);
    assert.equal(l2.ttlRepay, 3500);
    assert.equal(r.folds[0]!.T, 1500);
});

test("folds stamped after the current sample wait for the next one", () => {
    const session = makeSession();
    withView20(session);
    recordCacheSample(session, { at: T0 + 1000, input: 10000, cached: 9000 });
    recordCacheFoldsFromBlocks(session, [block("b1", T0 + 2500, 5000, 8192, "m00010")], { V: 10000, Vp: 5000 });
    // Sample before the fold's timestamp: nothing to attribute yet.
    recordCacheSample(session, { at: T0 + 2000, input: 10500, cached: 9000 });
    const mid = buildSessionCacheReport(session).lines.find((l) => l.seq === 2)!;
    assert.equal(mid.compRepay, 0);
    assert.equal(mid.newContent, 500);
    assert.equal(mid.ttlRepay, 1000);
    recordCacheSample(session, { at: T0 + 3000, input: 6000, cached: 1000 });
    const after = buildSessionCacheReport(session).lines.find((l) => l.seq === 3)!;
    assert.equal(after.compRepay, 1500);
    assert.equal(after.foldSeq, 1);
});

test("ledger retains every sample past the old 512 cap (#1489)", () => {
    const session = makeSession();
    let input = 1000;
    for (let i = 0; i < 600; i++) {
        recordCacheSample(session, { at: T0 + 1000 + i * 60_000, input, cached: Math.floor(input * 0.9), output: 100 });
        input += 100;
    }
    const led = (session.metadata as Record<string, { lines: unknown[]; sampleSeq: number; agg: { requests: number; input: number } }> & object)["cacheLedger"]!;
    assert.equal(led.sampleSeq, 600);
    assert.equal(led.lines.length, 600);
    assert.equal(led.agg.requests, 600);
    const expectedInput = Array.from({ length: 600 }, (_, i) => 1000 + i * 100).reduce((a, b) => a + b, 0);
    assert.equal(led.agg.input, expectedInput);
    const r = buildSessionCacheReport(session);
    assert.equal(r.linesOmitted, 0);
    assert.equal(r.lines[0]!.seq, 1);
    assert.equal(r.lines[r.lines.length - 1]!.seq, 600);
    assert.equal(r.totals.requests, 600);
    assert.equal(r.totals.balanced, true);
});

test("ledger retains every fold past the old 256 cap (#1489)", () => {
    const session = makeSession();
    for (let i = 1; i <= 260; i++) {
        recordCacheFoldsFromBlocks(session, [block(`b${i}`, T0 + i * 1000, 1000, 400)]);
    }
    const led = (session.metadata as Record<string, { folds: unknown[] }> & object)["cacheLedger"]!;
    assert.equal(led.folds.length, 260);
    const r = buildSessionCacheReport(session);
    assert.equal(r.folds.length, 260);
    assert.equal(r.folds[0]!.seq, 1);
    assert.equal(r.economics.folds, 260);
});

test("handleAcpCache full detail windows the text view past 512 lines (#1489)", () => {
    const session = makeSession();
    for (let i = 0; i < 600; i++) {
        recordCacheSample(session, { at: T0 + 1000 * i, input: 100000, cached: 99000 });
    }
    const full = handleAcpCache(session, { detail: "full" }).text;
    assert.match(full, /LINE ITEMS \(last 512 of 600\):/);
    const rows = full.split("\n").filter((l) => /\s+99\.0%\s/.test(l));
    assert.equal(rows.length, 512);
    const r = buildSessionCacheReport(session);
    assert.equal(r.lines.length, 600);
    assert.equal(r.linesOmitted, 0);
});

test("legacy-trimmed sessions keep their historical deficit honest through the window (#1489)", () => {
    const session = makeSession();
    for (let i = 0; i < 600; i++) {
        recordCacheSample(session, { at: T0 + 1000 * i, input: 100000, cached: 99000 });
    }
    const led = (session.metadata as Record<string, { lines: unknown[]; sampleSeq: number }> & object)["cacheLedger"]!;
    led.lines.splice(0, 88);
    assert.equal(led.lines.length, 512);
    assert.equal(led.sampleSeq, 600);
    for (let i = 0; i < 100; i++) {
        recordCacheSample(session, { at: T0 + 1000 * (600 + i), input: 100000, cached: 99000 });
    }
    const r = buildSessionCacheReport(session);
    assert.equal(r.lines.length, 612);
    assert.equal(r.linesOmitted, 88);
    const full = handleAcpCache(session, { detail: "full" }).text;
    assert.match(full, /LINE ITEMS \(last 512 of 700\):/);
});

test("handleAcpCache renders the grand ledger with a closing identity", () => {
    const session = makeSession();
    withView20(session);
    recordCacheSample(session, { at: T0 + 1000, input: 10000, cached: 9000 });
    recordCacheFoldsFromBlocks(session, [block("b1", T0 + 1500, 5000, 8192, "m00010")], { V: 10000, Vp: 5000 });
    recordCacheSample(session, { at: T0 + 2000, input: 6000, cached: 1000 });
    const text = handleAcpCache(session).text;
    assert.match(text, /ACP CACHE REPORT \(cl-\d+\)/);
    assert.match(text, /GRAND LEDGER/);
    assert.match(text, /identity check\s+OK/);
    assert.match(text, /FOLD ECONOMICS/);
    assert.match(text, /LINE ITEMS/);
});

test("empty session reports zero balanced totals", () => {
    const session = makeSession();
    const r = buildSessionCacheReport(session);
    assert.equal(r.totals.requests, 0);
    assert.equal(r.totals.balanced, true);
    assert.match(handleAcpCache(session).text, /identity check\s+OK/);
});

test("handleAcpCache defaults to summary; detail full restores the per-line listing", () => {
    const session = makeSession();
    withView20(session);
    for (let i = 0; i < 12; i++) {
        recordCacheSample(session, { at: T0 + 1000 * i, input: 100000, cached: 99000 });
    }
    recordCacheFoldsFromBlocks(session, [block("b1", T0 + 12500, 5000, 8192, "m00010")], { V: 10000, Vp: 5000 });
    for (let i = 0; i < 12; i++) {
        recordCacheSample(session, { at: T0 + 13000 + 1000 * i, input: 100000, cached: 99000 });
    }
    const summary = handleAcpCache(session).text;
    assert.match(summary, /\[summary — detail:"full" for every fold & line\]/);
    assert.match(summary, /no anomalies \(24 requests, median hit 99\.0%\)/);
    const full = handleAcpCache(session, { detail: "full" }).text;
    assert.ok(!full.includes("[summary"));
    const rows = full.split("\n").filter((l) => /\s+99\.0%\s/.test(l));
    assert.equal(rows.length, 24);
});

test("handleAcpCache rejects non-full detail values back to summary", () => {
    const session = makeSession();
    withView20(session);
    recordCacheSample(session, { at: T0 + 1000, input: 10000, cached: 9000 });
    assert.match(handleAcpCache(session, { detail: "everything" }).text, /\[summary/);
});

/** Two-fold session with ONE fully-cached sample between the folds (T stays 0,
 *  k=1 on both the incremental and kernel-batch paths): fold #1 S=5000 σ=1000,
 *  fold #2 S=1000 σ=100. */
function makeTwoFoldSession(): Session {
    const s = makeSession();
    recordCacheSample(s, { at: T0 + 1000, input: 100000, cached: 99000 });
    recordCacheFoldsFromBlocks(s, [block("b1", T0 + 1100, 5000, 4000)], { V: 100000, Vp: 96000 });
    recordCacheSample(s, { at: T0 + 2000, input: 96000, cached: 96000 });
    recordCacheFoldsFromBlocks(s, [block("b2", T0 + 3000, 1000, 400)], { V: 96000, Vp: 95100 });
    recordCacheSample(s, { at: T0 + 4000, input: 95100, cached: 95100 });
    return s;
}

test("unstamped sessions keep the pre-#1279 default profile and economics", () => {
    const r = buildSessionCacheReport(makeTwoFoldSession());
    assert.deepEqual(r.profile, { w: 1, r: 0.1, q: 4 });
    const f = r.folds[0]!;
    // (w−r)·T + q·σ − r·S with T=0 → 4·1000 − 0.1·5000
    assert.equal(f.oneTimeCostUnits, 3500);
    assert.equal(f.perTurnSavingUnits, 400);
});

test("stamped priceProfile re-prices fold economics end to end (#1279)", () => {
    const baseline = buildSessionCacheReport(makeTwoFoldSession());
    const ds = makeTwoFoldSession();
    ds.metadata.cachePriceProfile = { w: 1, r: 0.1, q: 1.5 };
    const r = buildSessionCacheReport(ds);

    assert.deepEqual(r.profile, { w: 1, r: 0.1, q: 1.5 });
    const fb = baseline.folds[0]!;
    const fd = r.folds[0]!;
    assert.equal(fd.T, fb.T);
    assert.equal(fd.S, fb.S);
    assert.equal(fd.sigma, fb.sigma);
    assert.equal(fd.netTokenDelta, fb.netTokenDelta);
    assert.equal(fd.turnsToNextFold, fb.turnsToNextFold);
    assert.equal(fb.oneTimeCostUnits, 3500);
    assert.equal(fd.oneTimeCostUnits, 1000);
    assert.equal(fb.perTurnSavingUnits, 400);
    assert.equal(fd.perTurnSavingUnits, 400);
    assert.equal(fb.breakevenTurns, 8.75);
    assert.equal(fd.breakevenTurns, 2.5);
    assert.equal(fb.paidBack, false);
    assert.equal(fd.paidBack, false);
    assert.match(handleAcpCache(ds).text, /FOLD ECONOMICS \(2 folds @ w=1 r=0\.1 q=1\.5\)/);

    const batch = buildCacheReport(
        [
            { at: T0 + 1000, input: 100000, cached: 99000 },
            { at: T0 + 2000, input: 96000, cached: 96000 },
            { at: T0 + 4000, input: 95100, cached: 95100 },
        ],
        [
            { at: T0 + 1100, tokensCompressed: 5000, summaryTokens: 1000, viewBefore: 100000, viewAfter: 96000 },
            { at: T0 + 3000, tokensCompressed: 1000, summaryTokens: 100, viewBefore: 96000, viewAfter: 95100 },
        ],
        { priceProfile: { w: 1, r: 0.1, q: 1.5 } },
    );
    const bf = batch.folds[0]!;
    assert.deepEqual(r.profile, batch.profile);
    assert.equal(fd.oneTimeCostUnits, bf.oneTimeCostUnits);
    assert.equal(fd.perTurnSavingUnits, bf.perTurnSavingUnits);
    assert.equal(fd.breakevenTurns, bf.breakevenTurns);
    assert.equal(fd.paidBack, bf.paidBack);
});

test("partial stamped profile falls back per field to kernel defaults (#1279)", () => {
    const s = makeTwoFoldSession();
    s.metadata.cachePriceProfile = { q: 2 };
    const r = buildSessionCacheReport(s);
    assert.deepEqual(r.profile, { w: 1, r: 0.1, q: 2 });
    assert.equal(r.folds[0]!.oneTimeCostUnits, 2 * 1000 - 0.1 * 5000);
});

test("corrupt stamped profile degrades to kernel defaults instead of poisoning the report (#1279)", () => {
    for (const bad of ["junk", [1, 0.1], null, { w: -1 }, { r: "cheap" }, { q: Number.NaN }]) {
        const s = makeTwoFoldSession();
        (s.metadata as Record<string, unknown>).cachePriceProfile = bad;
        const r = buildSessionCacheReport(s);
        assert.deepEqual(r.profile, { w: 1, r: 0.1, q: 4 }, JSON.stringify(bad));
        assert.equal(r.folds[0]!.oneTimeCostUnits, 3500, JSON.stringify(bad));
    }
});

test("model switch flags the first sample after a change and attributes its residual (#1535)", () => {
    const session = makeSession();
    session.metadata.lastModel = "gpt-5";
    recordCacheSample(session, { at: T0 + 1000, input: 10000, cached: 9000 });
    recordCacheSample(session, { at: T0 + 2000, input: 10500, cached: 10000 });
    session.metadata.lastModel = "claude-opus-4-6";
    recordCacheSample(session, { at: T0 + 3000, input: 11000, cached: 0 });
    const r = buildSessionCacheReport(session);
    assert.equal(r.modelSwitches.count, 1);
    // missed 11000 = growth 500 (new content) + 10500 re-billed stable prefix.
    assert.equal(r.modelSwitches.missedTokens, 10500);
    const ev = r.modelSwitches.events[0]!;
    assert.equal(ev.seq, 3);
    assert.equal(ev.from, "gpt-5");
    assert.equal(ev.to, "claude-opus-4-6");
    assert.equal(ev.attributed, 10500);
    const l3 = r.lines.find((l) => l.seq === 3)!;
    assert.equal(l3.newContent, 500);
    assert.equal(l3.ttlRepay, 10500);
    assert.equal(l3.compRepay, 0);
    // Kernel buckets untouched — identity still closes exactly.
    assert.equal(r.totals.residual, 0);
    assert.equal(r.totals.balanced, true);
});

test("unknown or missing models never flag a switch (#1535)", () => {
    const session = makeSession();
    recordCacheSample(session, { at: T0 + 1000, input: 10000, cached: 9000 });
    session.metadata.lastModel = "gpt-5";
    recordCacheSample(session, { at: T0 + 2000, input: 10500, cached: 9500 });
    delete session.metadata.lastModel;
    recordCacheSample(session, { at: T0 + 3000, input: 11000, cached: 9500 });
    session.metadata.lastModel = "";
    recordCacheSample(session, { at: T0 + 4000, input: 11500, cached: 9500 });
    const r = buildSessionCacheReport(session);
    assert.equal(r.modelSwitches.count, 0);
    assert.equal(r.modelSwitches.missedTokens, 0);
    assert.deepEqual(r.modelSwitches.events, []);
});

test("round-trip A→B→A counts two switches (#1535)", () => {
    const session = makeSession();
    session.metadata.lastModel = "a";
    recordCacheSample(session, { at: T0 + 1000, input: 10000, cached: 9000 });
    session.metadata.lastModel = "b";
    recordCacheSample(session, { at: T0 + 2000, input: 10000, cached: 0 });
    session.metadata.lastModel = "a";
    recordCacheSample(session, { at: T0 + 3000, input: 10000, cached: 0 });
    const r = buildSessionCacheReport(session);
    assert.equal(r.modelSwitches.count, 2);
    assert.equal(r.modelSwitches.missedTokens, 20000);
    assert.deepEqual(
        r.modelSwitches.events.map((e) => [e.from, e.to]),
        [
            ["a", "b"],
            ["b", "a"],
        ],
    );
});

test("switch aggregates stay exact across heavy sampling with a complete event list (#1535)", () => {
    const flat = { at: 0, input: 10000, cached: 9000 };
    const warm = { at: 0, input: 12000, cached: 12000 };
    const session = makeSession();
    session.metadata.lastModel = "m1";
    for (let i = 0; i < 100; i++) recordCacheSample(session, { ...flat, at: T0 + i * 60_000 });
    session.metadata.lastModel = "m2";
    recordCacheSample(session, { at: T0 + 100 * 60_000, input: 12000, cached: 0 });
    for (let i = 0; i < 512; i++) recordCacheSample(session, { ...warm, at: T0 + (101 + i) * 60_000 });
    const r = buildSessionCacheReport(session);
    assert.equal(r.modelSwitches.count, 1);
    // missed 12000 − growth 2000 (new content) = 10000 re-billed stable prefix.
    assert.equal(r.modelSwitches.missedTokens, 10000);
    // Lines are kept in full (#1489), so the event list is complete: the
    // switch line's predecessor survived and the from→to pair is intact.
    assert.equal(r.modelSwitches.events.length, 1);
    assert.deepEqual(r.modelSwitches.events[0]!, {
        seq: 101,
        at: T0 + 100 * 60_000,
        from: "m1",
        to: "m2",
        input: 12000,
        cached: 0,
        hitPct: 0,
        attributed: 10000,
    });
    assert.equal(r.totals.balanced, true);
});

test("pre-#1535 persisted ledgers normalize instead of NaN-ing (#1535)", () => {
    const session = makeSession();
    session.metadata["cacheLedger"] = {
        v: 1,
        lastBlockId: 0,
        consumedFoldSeq: 0,
        sampleSeq: 1,
        foldSeqCounter: 0,
        folds: [],
        lines: [{ seq: 1, at: T0, input: 10000, cached: 9000, output: 0, hitPct: 90, missed: 1000, nc: 0, cr: 0, tr: 1000, foldSeq: null }],
        agg: { requests: 1, input: 10000, cached: 9000, output: 0, nc: 0, cr: 0, tr: 1000 },
    };
    session.metadata.lastModel = "gpt-5";
    recordCacheSample(session, { at: T0 + 1000, input: 10500, cached: 10000 });
    const r = buildSessionCacheReport(session);
    assert.equal(r.modelSwitches.count, 0, "old line without model cannot flag");
    assert.doesNotMatch(JSON.stringify(r), /NaN/);
    assert.equal(r.totals.balanced, true);
});

test("handleAcpCache renders the model-switch section in both modes (#1535)", () => {
    const session = makeSession();
    session.metadata.lastModel = "gpt-5";
    recordCacheSample(session, { at: T0 + 1000, input: 10000, cached: 9000 });
    session.metadata.lastModel = "claude-opus-4-6";
    recordCacheSample(session, { at: T0 + 2000, input: 11000, cached: 0 });
    const text = handleAcpCache(session).text;
    assert.match(text, /MODEL SWITCHES/);
    assert.match(text, /1 switch\(es\)/);
    assert.match(text, /gpt-5 → claude-opus-4-6/);
    assert.match(text, /attributed 10\.0K/);
    const full = handleAcpCache(session, { detail: "full" }).text;
    assert.match(full, /MODEL SWITCHES/);
    const none = makeSession();
    assert.match(handleAcpCache(none).text, /MODEL SWITCHES\n  none observed/);
});

test("unknown-cache sample is quarantined out of the closure, not booked as a miss (#1536)", () => {
    const session = makeSession();
    recordCacheSample(session, { at: T0 + 1000, input: 10000, cached: 9000 });
    // provider reports no cache tokens -> cached null (unmeasurable, not a 0% miss)
    recordCacheSample(session, { at: T0 + 2000, input: 11000, cached: null });
    recordCacheSample(session, { at: T0 + 3000, input: 11500, cached: 11000 });
    const r = buildSessionCacheReport(session);
    assert.equal(r.unmeasured.samples, 1);
    assert.equal(r.unmeasured.inputTokens, 11000);
    // the unknown line is dropped from the rendered set (it would be a bogus 0% row)
    assert.equal(r.lines.length, 2);
    assert.ok(!r.lines.some((l) => l.seq === 2));
    // closure still closes exactly over the measurable subset
    assert.equal(r.totals.residual, 0);
    assert.equal(r.totals.balanced, true);
});

test("unknown-cache sample must not eat a pending fold — the next measured sample still attributes compRepay (#1536)", () => {
    // Regression pin for the consume-cursor known-gate: an unmeasured sample
    // arriving between a fold and the next measured sample advances neither
    // consumedFoldSeq nor the fold owner's T; the measured sample that follows
    // still sees the fold as pending and charges its compRepay to the owner.
    // (Mutation check: dropping the `known &&` on the cursor advance makes the
    // unknown sample eat the fold — owner T stays 0 and line 3 loses foldSeq.)
    const session = makeSession();
    withView20(session);
    recordCacheSample(session, { at: T0 + 1000, input: 10000, cached: 9000 });
    // fold materializes between samples: covers m00001..m00010 (5000 tok)
    recordCacheFoldsFromBlocks(session, [block("b1", T0 + 1500, 5000, 400, "m00001")]);
    // unmeasured post-fold sample arrives FIRST — must not consume the fold
    recordCacheSample(session, { at: T0 + 2000, input: 11000, cached: null });
    // measured post-fold sample: re-sends the folded region → compRepay lands on the owner
    recordCacheSample(session, { at: T0 + 3000, input: 10500, cached: 9000 });
    const r = buildSessionCacheReport(session);
    const l3 = r.lines.find((l) => l.seq === 3)!;
    assert.ok(!r.lines.some((l) => l.seq === 2), "unknown line is quarantined out of the rendered set");
    assert.equal(l3.foldSeq, 1, "measured sample owns the fold’s compRepay");
    const fold = r.folds.find((f) => f.seq === 1)!;
    assert.ok(fold && fold.T > 0, "owner T > 0 — the fold’s re-pay reached its owner through the measured sample");
    assert.equal(r.unmeasured.samples, 1);
    assert.equal(r.totals.balanced, true);
});

test("wire-protocol switch is attributed as a distinct cause (#1536)", () => {
    const session = makeSession();
    session.metadata.lastModel = "gpt-5";
    recordCacheSample(session, { at: T0 + 1000, input: 10000, cached: 9000, protocol: "anthropic" });
    recordCacheSample(session, { at: T0 + 2000, input: 11000, cached: 0, protocol: "openai" });
    const r = buildSessionCacheReport(session);
    assert.equal(r.wireSwitches.count, 1);
    assert.equal(r.wireSwitches.events[0]!.from, "anthropic");
    assert.equal(r.wireSwitches.events[0]!.to, "openai");
    assert.equal(r.modelSwitches.count, 0, "model did not change");
    assert.ok(r.invalidation.wire > 0);
    assert.equal(r.totals.balanced, true);
});

test("upstream-origin switch is attributed as a distinct cause (#1536)", () => {
    const session = makeSession();
    session.metadata.lastModel = "gpt-5";
    recordCacheSample(session, { at: T0 + 1000, input: 10000, cached: 9000, protocol: "openai", upstream: "https://api.openai.com" });
    recordCacheSample(session, { at: T0 + 2000, input: 11000, cached: 0, protocol: "openai", upstream: "https://relay.example.com" });
    const r = buildSessionCacheReport(session);
    assert.equal(r.upstreamSwitches.count, 1);
    assert.equal(r.upstreamSwitches.events[0]!.from, "https://api.openai.com");
    assert.equal(r.upstreamSwitches.events[0]!.to, "https://relay.example.com");
    assert.equal(r.wireSwitches.count, 0, "wire did not change");
    assert.ok(r.invalidation.upstream > 0);
    assert.equal(r.totals.balanced, true);
});

test("first sample under a new daemon boot is attributed to restart/refork (#1536 #499)", () => {
    const session = makeSession();
    session.metadata.lastModel = "gpt-5";
    recordCacheSample(session, { at: T0 + 1000, input: 10000, cached: 9000 });
    // simulate the ledger surviving a daemon restart: lastBoot points at another process
    (session.metadata["cacheLedger"] as Record<string, unknown>).lastBoot = "previous-boot";
    recordCacheSample(session, { at: T0 + 2000, input: 11000, cached: 0 });
    // next sample in the SAME boot must not re-flag
    recordCacheSample(session, { at: T0 + 3000, input: 11500, cached: 11000 });
    const r = buildSessionCacheReport(session);
    assert.equal(r.restartDrops.count, 1);
    assert.equal(r.restartDrops.events[0]!.to, "(restart)");
    assert.ok(r.invalidation.restart > 0);
    assert.equal(r.totals.balanced, true);
});

test("handleAcpCache renders the CACHE INVALIDATION breakdown incl. unmeasured (#1536)", () => {
    const session = makeSession();
    session.metadata.lastModel = "gpt-5";
    recordCacheSample(session, { at: T0 + 1000, input: 10000, cached: 9000, protocol: "anthropic", upstream: "https://api.openai.com" });
    recordCacheSample(session, { at: T0 + 2000, input: 11000, cached: 0, protocol: "openai", upstream: "https://relay.example.com" });
    recordCacheSample(session, { at: T0 + 3000, input: 11500, cached: null });
    const text = handleAcpCache(session).text;
    assert.match(text, /CACHE INVALIDATION/);
    assert.match(text, /wire switch:/);
    assert.match(text, /upstream switch:/);
    assert.match(text, /restart\/refork:/);
    assert.match(text, /unmeasured .*excluded from hit rate/);
});

test("handleAcpCache renders per-line WIRE/UPSTREAM SWITCHES with timestamps like MODEL/KEY (#3307)", () => {
    // wire-only flip (mirrors the #1536 wire fixture) — wire wins its own partition
    const wireSession = makeSession();
    wireSession.metadata.lastModel = "gpt-5";
    recordCacheSample(wireSession, { at: T0 + 1000, input: 10000, cached: 9000, protocol: "anthropic" });
    recordCacheSample(wireSession, { at: T0 + 2000, input: 11000, cached: 0, protocol: "openai" });
    const wireText = handleAcpCache(wireSession).text;
    assert.match(wireText, /WIRE SWITCHES/);
    assert.match(wireText, /anthropic → openai/);
    // upstream-only flip (mirrors the #1536 upstream fixture) — upstream wins its own partition
    const upSession = makeSession();
    upSession.metadata.lastModel = "gpt-5";
    recordCacheSample(upSession, { at: T0 + 1000, input: 10000, cached: 9000, protocol: "openai", upstream: "https://api.openai.com" });
    recordCacheSample(upSession, { at: T0 + 2000, input: 11000, cached: 0, protocol: "openai", upstream: "https://relay.example.com" });
    const upText = handleAcpCache(upSession).text;
    assert.match(upText, /UPSTREAM SWITCHES/);
    assert.match(upText, /https:\/\/api\.openai\.com → https:\/\/relay\.example\.com/);
});

test("handleAcpCache renders a per-line RESTART/REFORK section with its event (#3307)", () => {
    const session = makeSession();
    session.metadata.lastModel = "gpt-5";
    recordCacheSample(session, { at: T0 + 1000, input: 10000, cached: 9000 });
    (session.metadata["cacheLedger"] as Record<string, unknown>).lastBoot = "previous-boot";
    recordCacheSample(session, { at: T0 + 2000, input: 11000, cached: 0 });
    const text = handleAcpCache(session).text;
    assert.match(text, /RESTART\/REFORK/);
    assert.match(text, /→ \(restart\)/);
});

test("per-cause buckets partition a multi-flag sample's residual (#1847)", () => {
    const session = makeSession();
    session.metadata.lastModel = "gpt-5";
    recordCacheSample(session, { at: T0 + 1000, input: 10000, cached: 10000, protocol: "anthropic", upstream: "https://a.example" });
    // one request where model AND wire AND upstream all change at once, cold prefix
    session.metadata.lastModel = "claude-opus";
    recordCacheSample(session, { at: T0 + 2000, input: 10000, cached: 0, protocol: "openai", upstream: "https://b.example" });
    const r = buildSessionCacheReport(session);
    assert.equal(r.totals.ttlRepay, 10000);
    // charged exactly ONCE, to the highest-priority dimension (model > wire > upstream)
    assert.equal(r.invalidation.model, 10000);
    assert.equal(r.invalidation.wire, 0);
    assert.equal(r.invalidation.upstream, 0);
    assert.equal(r.invalidation.restart, 0);
    const named = r.invalidation.model + r.invalidation.wire + r.invalidation.upstream + r.invalidation.restart;
    assert.equal(named, r.totals.ttlRepay, "buckets are a partition: named + remaining closes exactly");
    assert.equal(r.invalidation.remaining, 0);
    // #2784: the counters follow the partition too — only the winning dimension (model)
    // narrates the line; the wire/upstream flips stay visible on the line itself (flags + values).
    assert.equal(r.modelSwitches.count, 1);
    assert.equal(r.wireSwitches.count, 0);
    assert.equal(r.upstreamSwitches.count, 0);
    assert.equal(r.totals.balanced, true);
});

test("switch is detected across an unmeasured boundary line (#1847)", () => {
    const session = makeSession();
    session.metadata.lastModel = "gpt-5";
    recordCacheSample(session, { at: T0 + 1000, input: 10000, cached: 10000 });
    // client switches model but this request reports NO cache tokens (unmeasurable)
    session.metadata.lastModel = "claude-opus";
    recordCacheSample(session, { at: T0 + 2000, input: 10500, cached: null });
    // next MEASURED request on the new model: cold prefix re-bill
    recordCacheSample(session, { at: T0 + 3000, input: 11000, cached: 0 });
    const r = buildSessionCacheReport(session);
    assert.ok(r.modelSwitches.count >= 1, "the switch is observed");
    assert.ok(r.invalidation.model > 0, "cold tail after an unmeasured switch is charged to the switch");
    assert.ok(r.invalidation.remaining < r.totals.ttlRepay, "not everything is left unattributed");
});

test("post-switch cold rounds are attributed within a bounded window and stopped by a warm round (#1847)", () => {
    const session = makeSession();
    session.metadata.lastModel = "gpt-5";
    recordCacheSample(session, { at: T0 + 1000, input: 10000, cached: 10000 });   // warm baseline
    session.metadata.lastModel = "claude-opus";
    recordCacheSample(session, { at: T0 + 2000, input: 10000, cached: 0 });        // switch, cold
    recordCacheSample(session, { at: T0 + 3000, input: 10000, cached: 0 });        // still cold (continuation)
    recordCacheSample(session, { at: T0 + 4000, input: 10000, cached: 10000 });    // warm -> retires the window
    recordCacheSample(session, { at: T0 + 5000, input: 10000, cached: 0 });        // later TTL miss, NOT the switch
    const r = buildSessionCacheReport(session);
    assert.equal(r.invalidation.model, 20000, "switch line + exactly one continuation round");
    assert.equal(r.invalidation.remaining, 10000, "the post-warm miss stays provider-side");
    assert.equal(r.totals.balanced, true);
});

test("unmeasured lines store a null hit rate, not a falsifiable 0% (#1847)", () => {
    const session = makeSession();
    recordCacheSample(session, { at: T0 + 1000, input: 10000, cached: 9000 });
    recordCacheSample(session, { at: T0 + 2000, input: 11000, cached: null });
    const led = (session.metadata as Record<string, { lines: Array<{ unk?: number; hitPct: number | null }> }> & object)["cacheLedger"]!;
    const unkLine = led.lines.find((l) => l.unk === 1)!;
    assert.equal(unkLine.hitPct, null, "unmeasured hit rate is null, not 0");
    const r = buildSessionCacheReport(session);
    assert.ok(!r.lines.some((l) => l.seq === 2), "still quarantined out of the rendered set");
});

test("a large never-caused unattributed residual gets an explicit provider-side hint, not silence (#1847)", () => {
    const session = makeSession();
    session.metadata.lastModel = "gpt-5";
    for (let i = 0; i < 5; i++) {
        recordCacheSample(session, { at: T0 + 1000 * (i + 1), input: 100000, cached: 90000 });
    }
    const text = handleAcpCache(session).text;
    assert.match(text, /CACHE INVALIDATION/);
    assert.match(text, /no observable cause|no cause observed/i);
    assert.match(text, /NOT a bili bug|not a bili bug/i);
});

test("post-switch cold-tail rounds stay attributed, not flagged as seam suspects (#1847)", () => {
    const session = makeSession();
    session.metadata.lastModel = "gpt-5";
    settleUsageReport(session, { total: 40000, reportedCached: 40000 });   // warm baseline
    session.metadata.lastModel = "claude-opus";
    settleUsageReport(session, { total: 40000, reportedCached: 0 });       // the switch itself (flagged)
    settleUsageReport(session, { total: 40000, reportedCached: 0 });       // cold-tail continuation
    const r = buildSessionCacheReport(session);
    assert.equal(r.seam.suspects, 0, "a cause-attributed cold-tail round is not a seam candidate");
    assert.equal(r.invalidation.model, 80000, "both cold rounds stay charged to the switch");
});

test("pre-#1847 ledger lines keep their historical per-event attribution (#1847)", () => {
    const session = makeSession();
    session.metadata.lastModel = "gpt-5";
    recordCacheSample(session, { at: T0 + 1000, input: 40000, cached: 40000 });
    session.metadata.lastModel = "claude-opus";
    recordCacheSample(session, { at: T0 + 2000, input: 40000, cached: 0 });
    // Emulate a ledger persisted before #1847: drop the new per-line `cause` field.
    const meta = (session.metadata as Record<string, { lines: Array<{ cause?: string }> }> & object)["cacheLedger"]!;
    delete meta.lines[1].cause;
    const r = buildSessionCacheReport(session);
    assert.equal(r.modelSwitches.events.length, 1);
    assert.equal(r.modelSwitches.events[0].attributed, 40000, "legacy sw line keeps its historical charge display");
    assert.doesNotMatch(handleAcpCache(session).text, /cold rounds/, "legacy charge is not mislabeled as post-switch cold tail");
});

test("canonicalSysFpForSettle is gated to the responses wire only (#2973)", () => {
    // A session that ran on responses then switched lanes still holds the last
    // responses request's fp in the persisted metadata slot — that stale value
    // must NOT leak into non-responses settles (#2973 / #2867 attribution).
    const session = makeSession();
    session.metadata[METADATA_CANONICAL_SYS_FP] = { fp: "deadbeefcafe1234", size: 12 };
    assert.equal(canonicalSysFpForSettle(session, "responses"), "deadbeefcafe1234");
    assert.equal(canonicalSysFpForSettle(session, "anthropic"), undefined, "anthropic settle must not carry the stale responses fp");
    assert.equal(canonicalSysFpForSettle(session, "openai"), undefined);
    assert.equal(canonicalSysFpForSettle(session, "google"), undefined);
    assert.equal(canonicalSysFpForSettle(session, undefined), undefined);
    // Empty/absent slot yields nothing even on responses.
    const empty = makeSession();
    empty.metadata[METADATA_CANONICAL_SYS_FP] = { fp: "", size: 0 };
    assert.equal(canonicalSysFpForSettle(empty, "responses"), undefined);
    assert.equal(canonicalSysFpForSettle(makeSession(), "responses"), undefined);
});

test("AC-R3-H3: detectBatchPruneCommits matrix across legacy/mixed entries, two-sample single consumption, and restart/reset recovery", () => {
    const mkTrackedSession = (): Session => {
        const s = makeSession();
        s.stats = {
            requests: 0,
            totalCompressions: 0,
            totalDecompressions: 0,
            totalTokensSaved: 0,
            lastInputTokens: 0,
            contextTokens: 0,
            cachedTokens: 0,
            cacheSamples: 0,
        } as unknown as Session["stats"];
        return s;
    };
    const mkBody = (tag: string) => ({
        contents: [
            { role: "user", parts: [{ text: "stable prefix " + "a".repeat(200) }] },
            { role: "model", parts: [{ text: `mid content ${tag} ` + "b".repeat(200) }] },
            { role: "user", parts: [{ text: "tail question" }] },
        ],
    });
    const settleWithBody = (s: Session, body: Record<string, unknown>, input: number, cached: number) => {
        noteForwardedBody(s, JSON.stringify(body), 3, undefined, undefined, body);
        settleUsageReport(s, { total: input, reportedCached: cached, output: 50, protocol: "google", upstream: "http://u" });
    };

    // 1. Sparse untouched session keeps batch-prune ledger keys absent; first-sample pre-existing commits only baseline.
    {
        const s0 = mkTrackedSession();
        settleWithBody(s0, mkBody("v1"), 100_000, 95_000);
        const led0 = getCacheLedger(s0);
        assert.equal(led0.lastBatchPruneCommits, undefined, "untouched session keeps lastBatchPruneCommits absent");
        assert.equal(led0.batchPruneThisSample, undefined);

        const sFirst = mkTrackedSession();
        sFirst.metadata.batchPrune = {
            commits: 2,
            committed: { m1: { kind: "dedup-read", savedTokens: 5_000, committedAtTurn: 1, committedAt: Date.now() } },
        };
        settleWithBody(sFirst, mkBody("v1"), 100_000, 10_000);
        const ledFirst = getCacheLedger(sFirst);
        assert.equal(ledFirst.lastBatchPruneCommits, 2, "first sample baselines pre-existing commit count");
        assert.equal(ledFirst.batchPruneThisSample, undefined, "first sample (!prevLine) must never attribute batchPruneThisSample");
    }

    // 2. Cold lastBatchPruneCommits === undefined after prevLine: legacy / stale / mixed-fresh / empty-stub matrix.
    const coldCases: Array<{
        name: string;
        buildBatchPrune: (prevAt: number) => Record<string, unknown>;
        expectAttributed: boolean;
    }> = [
        {
            name: "legacy-only entries without committedAt",
            buildBatchPrune: () => ({
                commits: 2,
                committed: {
                    old1: { kind: "dedup-read", savedTokens: 4_000, committedAtTurn: 2 },
                },
            }),
            expectAttributed: false,
        },
        {
            name: "mixed legacy (no committedAt) + stale timestamp (< prevLine.at)",
            buildBatchPrune: (prevAt) => ({
                commits: 2,
                committed: {
                    old1: { kind: "dedup-read", savedTokens: 4_000, committedAtTurn: 2 },
                    old2: { kind: "dedup-read", savedTokens: 3_000, committedAtTurn: 3, committedAt: prevAt - 500 },
                },
            }),
            expectAttributed: false,
        },
        {
            name: "mixed legacy (no committedAt) + fresh timestamp (>= prevLine.at)",
            buildBatchPrune: (prevAt) => ({
                commits: 2,
                committed: {
                    old1: { kind: "dedup-read", savedTokens: 4_000, committedAtTurn: 2 },
                    fresh1: { kind: "emergency-snip", savedTokens: 9_000, committedAtTurn: 5, committedAt: prevAt + 10 },
                },
            }),
            expectAttributed: true,
        },
        {
            name: "minimal synthetic stub { commits: 1, committed: {} }",
            buildBatchPrune: () => ({ commits: 1, committed: {} }),
            expectAttributed: true,
        },
    ];

    for (const tc of coldCases) {
        const s = mkTrackedSession();
        settleWithBody(s, mkBody("base"), 100_000, 95_000);
        const led = getCacheLedger(s);
        const prevAt = led.lines[led.lines.length - 1]!.at;
        s.metadata.batchPrune = tc.buildBatchPrune(prevAt);
        delete led.lastBatchPruneCommits;
        settleWithBody(s, mkBody("rewritten"), 100_000, 10_000);
        const rep = buildSessionCacheReport(s);
        if (tc.expectAttributed) {
            assert.equal(rep.seam.batchPrune.count, 1, `${tc.name}: expected batch-prune attribution`);
            assert.equal(rep.seam.suspects, 0, `${tc.name}: attributed break must not be flagged as suspect`);
        } else {
            assert.equal(rep.seam.batchPrune.count, 0, `${tc.name}: must baseline without masking unrelated seam`);
            assert.equal(rep.seam.suspects, 1, `${tc.name}: unrelated mid-history rewrite must stay suspect`);
        }
    }

    // 3. Two-sample single consumption: one commit attributes Sample 2 ONLY; Sample 3 with unchanged commits catches real seam.
    const sLive = mkTrackedSession();
    settleWithBody(sLive, mkBody("s1"), 100_000, 95_000);
    const livePrevAt = getCacheLedger(sLive).lines[0]!.at;
    sLive.metadata.batchPrune = {
        commits: 1,
        committed: {
            c1: { kind: "emergency-snip", savedTokens: 12_000, committedAtTurn: 2, committedAt: livePrevAt + 10 },
        },
    };
    settleWithBody(sLive, mkBody("s2-pruned"), 100_000, 10_000);
    let repLive = buildSessionCacheReport(sLive);
    assert.equal(repLive.seam.batchPrune.count, 1, "Sample 2 consumes the 0->1 batch-prune commit");
    assert.equal(repLive.seam.suspects, 0);

    // Sample 3: commits stays at 1 (no new prune) while mid-history changes again -> must NOT reuse Sample 2's credit!
    settleWithBody(sLive, mkBody("s3-unexplained-break"), 100_000, 10_000);
    repLive = buildSessionCacheReport(sLive);
    assert.equal(repLive.seam.batchPrune.count, 1, "Sample 3 with delta=0 must NOT consume prior commit a second time");
    assert.equal(repLive.seam.suspects, 1, "Sample 3 unrelated mid-history break must be caught as seam suspect");
    assert.equal(getCacheLedger(sLive).batchPruneThisSample, undefined, "batchPruneThisSample must be cleared when delta=0");

    // 4. Restart / reload recovery (persisted metadata hydrated into fresh process session with different lastBoot) + post-reset recovery.
    const reloaded = mkTrackedSession();
    reloaded.metadata = structuredClone(sLive.metadata);
    const reloadedLed = getCacheLedger(reloaded);
    assert.equal(reloadedLed.lastBatchPruneCommits, 1, "reloaded ledger retains persisted high-water mark");
    // Emulate proxy restart (different BOOT_ID than persisted lastBoot)
    (reloadedLed as unknown as { lastBoot?: string }).lastBoot = "previous-process-boot-id";

    // Sample R1: first sample after restart (rs=1); commits still 1 -> stays baselined at 1, updates lastBoot
    settleWithBody(reloaded, mkBody("r1-after-restart"), 100_000, 95_000);
    assert.equal(getCacheLedger(reloaded).lastBatchPruneCommits, 1);
    assert.equal(getCacheLedger(reloaded).batchPruneThisSample, undefined);

    // Sample R2: still commits=1, unrelated mid-history rewrite -> flagged as suspect (not masked by pre-restart commit)
    settleWithBody(reloaded, mkBody("r2-unrelated-seam"), 100_000, 10_000);
    let repReloaded = buildSessionCacheReport(reloaded);
    assert.equal(repReloaded.seam.batchPrune.count, 1, "post-restart unchanged commits must not mask unrelated seam");
    assert.equal(repReloaded.seam.suspects, 2, "post-restart unrelated mid-history break must increment suspects");

    // Sample R3: new post-restart commit bumps 1 -> 2 -> attributed cleanly
    reloaded.metadata.batchPrune = {
        commits: 2,
        committed: {
            c1: { kind: "emergency-snip", savedTokens: 12_000, committedAtTurn: 2, committedAt: livePrevAt + 10 },
            c2: { kind: "dedup-read", savedTokens: 8_000, committedAtTurn: 6, committedAt: Date.now() },
        },
    };
    settleWithBody(reloaded, mkBody("r3-post-restart-prune"), 100_000, 10_000);
    repReloaded = buildSessionCacheReport(reloaded);
    assert.equal(repReloaded.seam.batchPrune.count, 2, "post-restart commit delta 1->2 must attribute cleanly");
    assert.equal(repReloaded.seam.suspects, 2, "attributed post-restart prune must not increment suspects");

    // Sample R4 & R5: after rebase/reset clears batchPrune (commits drops 2 -> 0), a fresh generation commit (0 -> 1) attributes again
    delete reloaded.metadata.batchPrune;
    settleWithBody(reloaded, mkBody("r4-post-reset-warm"), 100_000, 95_000);
    assert.equal(getCacheLedger(reloaded).lastBatchPruneCommits, 0, "resetting batchPrune re-anchors high-water to 0");
    assert.equal(getCacheLedger(reloaded).batchPruneThisSample, undefined);

    reloaded.metadata.batchPrune = {
        commits: 1,
        committed: {
            g2_1: { kind: "emergency-snip", savedTokens: 10_000, committedAtTurn: 1, committedAt: Date.now() },
        },
    };
    settleWithBody(reloaded, mkBody("r5-new-gen-prune"), 100_000, 10_000);
    repReloaded = buildSessionCacheReport(reloaded);
    assert.equal(repReloaded.seam.batchPrune.count, 3, "new-generation commit 0->1 after reset must attribute cleanly");
    assert.equal(repReloaded.seam.suspects, 2);
});

test("Google v1internal proto3 zero-omission: mid-session cached=null on confirmed Google upstream is billed as 0% hit, not hidden in unmeasured", () => {
    const googleUp = "https://daily-cloudcode-pa.googleapis.com";

    // 1. Non-caching Google relay (never reported cached > 0) stays quarantined as unmeasured
    const nonCaching = makeSession();
    nonCaching.metadata.lastModel = "gemini-4-neon-xhigh";
    recordCacheSample(nonCaching, { at: T0 + 1000, input: 40_000, cached: null, protocol: "google", upstream: "https://no-cache-relay.example" });
    recordCacheSample(nonCaching, { at: T0 + 2000, input: 45_000, cached: null, protocol: "google", upstream: "https://no-cache-relay.example" });
    const rNon = buildSessionCacheReport(nonCaching);
    assert.equal(rNon.unmeasured.samples, 2, "never-caching relay stays unmeasured");
    assert.equal(rNon.totals.input, 0);

    // 2. Confirmed Google upstream: Turn 1 cold (null) stays unmeasured; Turn 2 warm confirms caching;
    //    Turn 3 post-fold (null = proto3 0) is promoted to cached=0 and charged to compRepay + fold.T!
    const folded = makeSession();
    withView20(folded);
    folded.metadata.lastModel = "gemini-4-hydrogen-tiered-xhigh";
    recordCacheSample(folded, { at: T0 + 1000, input: 50_000, cached: null, protocol: "google", upstream: googleUp });
    recordCacheSample(folded, { at: T0 + 2000, input: 55_000, cached: 48_000, protocol: "google", upstream: googleUp });
    recordCacheFoldsFromBlocks(folded, [block("b1", T0 + 2500, 25_000, 800, "m00001")]);
    recordCacheSample(folded, { at: T0 + 3000, input: 32_000, cached: null, protocol: "google", upstream: googleUp });
    const rFold = buildSessionCacheReport(folded);
    assert.equal(rFold.unmeasured.samples, 1, "only Turn 1 cold start remains unmeasured; post-fold proto3 0 is measured");
    const postFoldLine = rFold.lines.find((l) => l.seq === 3);
    assert.ok(postFoldLine, "post-fold proto3 zero sample must appear in measured lines");
    assert.equal(postFoldLine.cached, 0);
    assert.equal(postFoldLine.hitPct, 0);
    assert.equal(postFoldLine.foldSeq, 1, "post-fold proto3 zero must claim the pending fold");
    assert.ok(rFold.totals.compRepay > 0, "post-fold re-pay must land in compRepay instead of unknownSamples");
    const foldRow = rFold.folds.find((f) => f.seq === 1);
    assert.ok(foldRow && foldRow.T > 0, "fold owner T must include the proto3 0%-hit post-fold re-pay");
    assert.equal(rFold.totals.balanced, true);

    // 3. Plan<->Execute model switch (cached=null) on confirmed Google upstream is charged to invalidation.model
    //    and settleUsageReport increments session.stats.cacheSamples; switching to an unverified upstream stays unmeasured.
    const switched = makeSession();
    switched.stats.cachedTokens = 0;
    switched.stats.cacheSamples = 0;
    switched.metadata.lastModel = "gemini-4-neon-xhigh";
    settleUsageReport(switched, { total: 100_000, reportedCached: 90_000, output: 100, protocol: "google", upstream: googleUp });
    assert.equal(switched.stats.cacheSamples, 1);
    switched.metadata.lastModel = "gemini-4-hydrogen-xhigh";
    settleUsageReport(switched, { total: 105_000, reportedCached: null, output: 100, protocol: "google", upstream: googleUp });
    assert.equal(switched.stats.cacheSamples, 2, "promoted Google proto3 0-cached sample must count toward cacheSamples");
    const rSw = buildSessionCacheReport(switched);
    assert.equal(rSw.unmeasured.samples, 0);
    assert.equal(rSw.modelSwitches.count, 1);
    assert.ok(rSw.invalidation.model >= 100_000, `model switch cold miss must be charged to invalidation.model, got ${rSw.invalidation.model}`);
    assert.equal(rSw.totals.balanced, true);

    // Switching to a brand-new unverified Google upstream must NOT falsely promote cached=null
    settleUsageReport(switched, { total: 110_000, reportedCached: null, output: 100, protocol: "google", upstream: "https://unverified-relay.example" });
    const rOtherUp = buildSessionCacheReport(switched);
    assert.equal(rOtherUp.unmeasured.samples, 1, "unverified new upstream stays unmeasured until it reports cached > 0");
});

test("ledger trims heavy bd/captureId forensic fields older than the 32-line tail while preserving full #1489 rows and stability stats", () => {
    const session = makeSession();
    for (let i = 0; i < 45; i++) {
        recordCacheSample(session, { at: T0 + 1000 * (i + 1), input: 10_000 + i * 100, cached: 9_000 + i * 90 });
        const led = (session.metadata as Record<string, { lines: Array<Record<string, unknown>> }>)["cacheLedger"]!;
        const last = led.lines[led.lines.length - 1]!;
        last.bd = "a".repeat(64);
        last.captureId = `req-${i}`;
        last.captureRound = 1;
        last.be = 1;
    }
    // Trigger one more sample so pruning runs against the 45th line as well
    recordCacheSample(session, { at: T0 + 1000 * 46, input: 15_000, cached: 14_000 });
    const led = (session.metadata as Record<string, { lines: Array<Record<string, unknown>> }>)["cacheLedger"]!;
    assert.equal(led.lines.length, 46, "all #1489 ledger rows remain retained");
    // Old lines (0..13) have heavy forensic correlation fields stripped, keeping be=1
    for (let i = 0; i < 46 - 32; i++) {
        assert.equal(led.lines[i]!.bd, undefined, `old line ${i} must strip bd`);
        assert.equal(led.lines[i]!.captureId, undefined, `old line ${i} must strip captureId`);
        assert.equal(led.lines[i]!.captureRound, undefined, `old line ${i} must strip captureRound`);
        assert.equal(led.lines[i]!.be, 1, `old line ${i} must preserve body-equality stability flag`);
    }
    // Recent tail lines (14..44) keep bd/captureId intact
    for (let i = 46 - 32; i < 45; i++) {
        assert.equal(led.lines[i]!.bd, "a".repeat(64), `tail line ${i} must retain bd`);
        assert.equal(led.lines[i]!.captureId, `req-${i}`, `tail line ${i} must retain captureId`);
    }
    const r = buildSessionCacheReport(session);
    assert.equal(r.linesOmitted, 0);
    assert.equal(r.stability.equal, 45);
});

test("same-batch 3-range fold splits T proportionally with exact incremental vs batch parity", () => {
    const session = makeSession();
    withView20(session);
    const batchAt = T0 + 1500;
    recordCacheSample(session, { at: T0 + 1000, input: 150_000, cached: 145_000 });
    recordCacheFoldsFromBlocks(session, [
        block("b1", batchAt, 8_000, 1_600, "m00001"),
        block("b2", batchAt + 1, 50_000, 6_000, "m00008"),
        block("b3", batchAt + 2, 70_000, 8_000, "m00020"),
    ]);
    recordCacheSample(session, { at: T0 + 2000, input: 30_000, cached: 5_000 });
    for (let i = 3; i <= 18; i++) {
        recordCacheSample(session, { at: T0 + i * 1000, input: 30_000 + i * 100, cached: 29_000 + i * 100 });
    }

    const rawSamples: CacheSample[] = [
        { at: T0 + 1000, input: 150_000, cached: 145_000 },
        { at: T0 + 2000, input: 30_000, cached: 5_000 },
        ...Array.from({ length: 16 }, (_, k) => ({
            at: T0 + (k + 3) * 1000,
            input: 30_000 + (k + 3) * 100,
            cached: 29_000 + (k + 3) * 100,
        })),
    ];
    const led = getCacheLedger(session);
    const rawFolds: FoldEvent[] = led.folds.map((f) => ({
        at: f.at,
        tokensCompressed: f.S,
        summaryTokens: f.sigma,
        firstFoldStartTokens: f.X,
    }));

    const inc = buildSessionCacheReport(session);
    const batch = buildCacheReport(rawSamples, rawFolds);
    assert.equal(inc.folds.length, 3);
    assert.equal(inc.folds.reduce((sum, f) => sum + f.T, 0), 25_000);
    for (let i = 0; i < 3; i++) {
        for (const key of ["seq", "at", "S", "sigma", "T", "breakevenTurns", "paidBack"] as const) {
            assert.deepEqual(inc.folds[i]![key], batch.folds[i]![key], `fold ${i} ${key}`);
        }
    }
    for (const key of ["folds", "grossSaved", "repayCost", "summaryCost", "netTokens", "paidBackCount", "notPaidBackCount", "unobservedCount"] as const) {
        assert.deepEqual(inc.economics[key], batch.economics[key], `economics.${key}`);
    }
    assert.equal(inc.economics.notPaidBackCount, 0);
});

test("same-millisecond equal-remainder ties match buildCacheReport order regardless of block creation order", () => {
    const session = makeSession();
    withView20(session);
    const batchAt = T0 + 1500;
    recordCacheSample(session, { at: T0 + 1000, input: 100_000, cached: 95_000 });
    // Creation order has larger S first (30K, 10K, 10K) at the exact same millisecond.
    recordCacheFoldsFromBlocks(session, [
        block("b1", batchAt, 30_000, 0, "m00001"),
        block("b2", batchAt, 10_000, 0, "m00008"),
        block("b3", batchAt, 10_000, 0, "m00015"),
    ]);
    // Missed = 10_003 across weights [10_000, 10_000, 30_000] -> exact [2000.6, 2000.6, 6001.8] (equal-remainder tie on the two 10K blocks).
    recordCacheSample(session, { at: T0 + 2000, input: 15_003, cached: 5_000 });

    const led = getCacheLedger(session);
    const rawFolds: FoldEvent[] = led.folds.map((f) => ({
        at: f.at,
        tokensCompressed: f.S,
        summaryTokens: f.sigma,
        firstFoldStartTokens: f.X,
    }));
    const rawSamples: CacheSample[] = [
        { at: T0 + 1000, input: 100_000, cached: 95_000 },
        { at: T0 + 2000, input: 15_003, cached: 5_000 },
    ];
    const inc = buildSessionCacheReport(session);
    const batch = buildCacheReport(rawSamples, rawFolds);
    assert.deepEqual(
        [...inc.folds].sort((a, b) => a.at - b.at || a.S - b.S).map((f) => f.T),
        batch.folds.map((f) => f.T),
        "equal-timestamp remainder tie-breaks must match buildCacheReport exactly",
    );
});

test("originEvidenceJson strips server-minted h_* ids while preserving host-declared ids (#8195)", () => {
    const bodyOf = (msgs: string[]) => JSON.stringify({ model: "m", messages: msgs.map((c) => ({ role: "user", content: c })) });

    // Server-minted h_* id reminting (e.g. bootstrap h_ -> pin remint) must NOT blame client.
    const sMinted = makeSession();
    noteInboundMessages(sMinted, [
        { id: "h_0123456789abcdef", role: "user", contentType: "text", text: "a" },
        { id: "h_1111111111111111", role: "assistant", contentType: "text", text: "b" },
        { id: "h_2222222222222222", role: "user", contentType: "text", text: "c" },
    ] as unknown as CoreMessage[]);
    noteForwardedBody(sMinted, bodyOf(["a", "b", "c"]));
    settleUsageReport(sMinted, { total: 100_000, reportedCached: 99_000, output: 0, protocol: "openai", upstream: "http://u" });

    noteInboundMessages(sMinted, [
        { id: "h_fedcba9876543210_1", role: "user", contentType: "text", text: "a" },
        { id: "h_1111111111111111", role: "assistant", contentType: "text", text: "b" },
        { id: "h_2222222222222222", role: "user", contentType: "text", text: "c" },
        { id: "h_3333333333333333", role: "assistant", contentType: "text", text: "d" },
    ] as unknown as CoreMessage[]);
    noteForwardedBody(sMinted, bodyOf(["a", "B2", "c", "d"]));
    settleUsageReport(sMinted, { total: 100_000, reportedCached: 20_000, output: 0, protocol: "openai", upstream: "http://u" });

    const mintedLine = getCacheLedger(sMinted).lines.at(-1)!;
    assert.equal(mintedLine.seam, 1, "outbound mid-list divergence with only h_* remints stays seam");
    assert.equal(mintedLine.prov, undefined, "server-minted id churn must not trigger client blame");

    // Host-declared id changes remain real client-side evidence.
    const sHost = makeSession();
    noteInboundMessages(sHost, [
        { id: "host-msg-0", role: "user", contentType: "text", text: "a" },
        { id: "host-msg-1", role: "assistant", contentType: "text", text: "b" },
        { id: "host-msg-2", role: "user", contentType: "text", text: "c" },
    ] as unknown as CoreMessage[]);
    noteForwardedBody(sHost, bodyOf(["a", "b", "c"]));
    settleUsageReport(sHost, { total: 100_000, reportedCached: 99_000, output: 0, protocol: "openai", upstream: "http://u" });

    noteInboundMessages(sHost, [
        { id: "host-msg-0-renamed", role: "user", contentType: "text", text: "a" },
        { id: "host-msg-1", role: "assistant", contentType: "text", text: "b" },
        { id: "host-msg-2", role: "user", contentType: "text", text: "c" },
        { id: "host-msg-3", role: "assistant", contentType: "text", text: "d" },
    ] as unknown as CoreMessage[]);
    noteForwardedBody(sHost, bodyOf(["a-renamed", "b", "c", "d"]));
    settleUsageReport(sHost, { total: 100_000, reportedCached: 20_000, output: 0, protocol: "openai", upstream: "http://u" });

    const hostLine = getCacheLedger(sHost).lines.at(-1)!;
    assert.equal(hostLine.prov, "client", "host-declared id divergence still attributes client");
    assert.equal(hostLine.seam, undefined);
});

test("tiny trailing alignment dust (<1000 tok) does not trigger the unattributed provider-side warning", () => {
    const session = makeSession();
    session.metadata.lastModel = "gemini-4-neon-medium";
    let total = 100_000;
    recordCacheSample(session, { at: T0 + 1000, input: total, cached: 95_000 });
    for (let i = 1; i <= 10; i++) {
        const prev = total;
        total += 3_000;
        recordCacheSample(session, { at: T0 + 1000 * (i + 1), input: total, cached: prev - 2 });
    }
    const r = buildSessionCacheReport(session);
    assert.equal(r.invalidation.remaining, 20);
    const text = handleAcpCache(session).text;
    assert.doesNotMatch(text, /no observable cause|unnameable provider-side behavior/i);
});

test("warm model switch does not open a model cold window for a subsequent unrelated miss", () => {
    const session = makeSession();
    session.metadata.lastModel = "gemini-4-neon-xhigh";
    noteForwardedBody(session, "body-1", 4);
    settleUsageReport(session, { total: 400_000, reportedCached: 395_000, protocol: "google", upstream: "https://u" }, undefined);

    // Switch back to an already-warm model: the switch turn itself hits 97.9% (>= WARM_HIT_PCT).
    session.metadata.lastModel = "gemini-4-hydrogen-xhigh";
    noteForwardedBody(session, "body-2", 6);
    settleUsageReport(session, { total: 396_000, reportedCached: 387_640, protocol: "google", upstream: "https://u" }, undefined);

    // Next turn stays on the same model and hits an unrelated provider miss: must NOT be blamed on model switch.
    noteForwardedBody(session, "body-3", 8);
    settleUsageReport(session, { total: 416_000, reportedCached: 34_600, protocol: "google", upstream: "https://u" }, undefined);

    const led = getCacheLedger(session);
    const l2 = led.lines.find((l) => l.seq === 2)!;
    const l3 = led.lines.find((l) => l.seq === 3)!;
    assert.equal(l2.sw, 1);
    assert.equal(l3.cause, undefined, "warm model switch must not bleed cause='model' onto subsequent cold miss");
    const r = buildSessionCacheReport(session);
    assert.equal(r.modelSwitches.count, 1);
    assert.equal(r.modelSwitches.missedTokens, l2.tr);

    // Cold model switch (hit < WARM_HIT_PCT) still opens invModel and claims the cold tail.
    session.metadata.lastModel = "gemini-4-neon-xhigh";
    noteForwardedBody(session, "body-4", 10);
    settleUsageReport(session, { total: 420_000, reportedCached: 0, protocol: "google", upstream: "https://u" }, undefined);
    noteForwardedBody(session, "body-5", 12);
    settleUsageReport(session, { total: 422_000, reportedCached: 50_000, protocol: "google", upstream: "https://u" }, undefined);
    const l5 = getCacheLedger(session).lines.find((l) => l.seq === 5)!;
    assert.equal(l5.cause, "model", "cold model switch continues to claim subsequent cold rounds");
});

test("warm key/restart dust and Gemini-4 sdtr stay out of key/restart drop buckets, and long-idle restarts book ttl", () => {
    // 1. Warm OAuth key rotation with tiny residual (tr=2) and Gemini-4 sdtr (tr<=2050)
    const keySess = makeSession();
    keySess.metadata.lastModel = "gemini-4-neon-xhigh";
    recordCacheSample(keySess, { at: T0 + 1_000, input: 100_000, cached: 98_000, keyFp: "k1", upstream: "https://key-test.local" });
    // Warm key flip with 2-tok dust
    recordCacheSample(keySess, { at: T0 + 5_000, input: 100_500, cached: 99_998, keyFp: "k2", upstream: "https://key-test.local" });
    // Warm key flip with Gemini-4 sdtr (deltaInput=1000 < 2050, tr=1500 <= 2050)
    recordCacheSample(keySess, { at: T0 + 10_000, input: 101_500, cached: 99_000, keyFp: "k3", upstream: "https://key-test.local" });
    let rep = buildSessionCacheReport(keySess);
    assert.equal(rep.keySwitches.count, 0, "warm key dust / sdtr must not count as key drop");
    assert.equal(rep.keySwitches.missedTokens, 0);
    assert.deepEqual(rep.keySwitches.events, [], "suppressed warm key rotations must not appear in keySwitches.events");
    const ledgerKey = getCacheLedger(keySess);
    assert.equal(ledgerKey.lines[1]!.kw, 1, "raw forensic kw flag still preserved on line 2");
    assert.equal(ledgerKey.lines[2]!.kw, 1, "raw forensic kw flag still preserved on line 3");
    assert.equal(ledgerKey.agg.tailGranularityHits, 2, "Gemini-4 sdtr still claims tailGranularityHits on both warm small-delta turns");

    // Cold key switch still attributes to key — events list matches count (1, not 3)
    recordCacheSample(keySess, { at: T0 + 15_000, input: 102_000, cached: 0, keyFp: "k4", upstream: "https://key-test.local" });
    rep = buildSessionCacheReport(keySess);
    assert.equal(rep.keySwitches.count, 1, "cold key flip still counts as key drop");
    assert.equal(rep.keySwitches.events.length, 1, "keySwitches.events lists only attributed cold switch");
    assert.equal(rep.keySwitches.events[0]!.to, "k4");
    assert.ok(rep.invalidation.key > 0);
    const fullText = handleAcpCache(keySess, { detail: "full" }).text;
    assert.match(fullText, /1 switch\(es\)/);
    assert.ok(!fullText.includes("k1 → k2"), "warm dust OAuth rotation omitted from KEY SWITCHES narrative");
    assert.ok(!fullText.includes("k2 → k3"), "warm sdtr OAuth rotation omitted from KEY SWITCHES narrative");
    assert.ok(fullText.includes("k3 → k4"), "real cold key rotation rendered in KEY SWITCHES narrative");

    // 2. Warm restart with Gemini-4 sdtr does NOT increment restartDrops or list restartEvents
    const warmRs = makeSession();
    warmRs.metadata.lastModel = "gemini-4-neon-xhigh";
    recordCacheSample(warmRs, { at: T0 + 1_000, input: 100_000, cached: 98_000, upstream: "https://rs-warm.local" });
    (warmRs.metadata["cacheLedger"] as Record<string, unknown>).lastBoot = "previous-boot";
    recordCacheSample(warmRs, { at: T0 + 5_000, input: 101_000, cached: 98_500, upstream: "https://rs-warm.local" });
    const repWarmRs = buildSessionCacheReport(warmRs);
    assert.equal(repWarmRs.restartDrops.count, 0, "warm restart sdtr must not increment restartDrops");
    assert.deepEqual(repWarmRs.restartDrops.events, [], "warm restart sdtr must not appear in restartDrops.events");
    assert.equal(getCacheLedger(warmRs).lines[1]!.rs, 1, "raw forensic rs flag preserved");
    assert.equal(getCacheLedger(warmRs).agg.tailGranularityHits, 1);

    // 3. Long-idle restart (> 600s default TTL, cached=0) books seam.providerTtl instead of restartDrops
    const idleRs = makeSession();
    idleRs.metadata.lastModel = "gemini-4-neon-xhigh";
    const now = Date.now();
    const bodyA = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] });
    noteForwardedBody(idleRs, bodyA, 1);
    settleUsageReport(idleRs, { total: 100_000, reportedCached: 98_000, output: 10, protocol: "google", upstream: "https://rs-idle.local" });
    const idleLed = getCacheLedger(idleRs);
    idleLed.lines[0]!.at = now - 1_200_000;
    idleLed.lastBoot = "previous-boot";
    noteForwardedBody(idleRs, bodyA, 1);
    settleUsageReport(idleRs, { total: 100_000, reportedCached: 0, output: 10, protocol: "google", upstream: "https://rs-idle.local" });
    const repIdleRs = buildSessionCacheReport(idleRs);
    assert.equal(repIdleRs.restartDrops.count, 0, "long-idle restart past TTL must not blame restartDrops");
    assert.deepEqual(repIdleRs.restartDrops.events, [], "long-idle restart must not appear in restartDrops.events");
    assert.equal(repIdleRs.seam.suspects, 0, "long-idle restart must not trigger seamSuspects");
    assert.equal(repIdleRs.seam.providerTtl.count, 1, "long-idle restart books providerTtl");
    assert.equal(idleLed.lines[1]!.prov, "ttl");
    assert.equal(idleLed.lines[1]!.rs, 1);
});

test("Gemini-4 small-delta large cache collapse (tr > 2050) does not stamp sdtr and still runs detectSeam", () => {
    const sess = makeSession();
    const model = "gemini-4-hydrogen-xhigh";
    const upstream = "https://sdtr-bound.local";
    sess.metadata.lastModel = model;

    const baseContents = [
        { role: "user", parts: [{ text: "prefix " + "a".repeat(200) }] },
        { role: "model", parts: [{ text: "response " + "b".repeat(200) }] },
    ];
    const b1 = { contents: baseContents };
    const b2 = {
        contents: [
            ...baseContents,
            { role: "user", parts: [{ text: "small tail nudge" }] },
        ],
    };

    noteForwardedBody(sess, JSON.stringify(b1), 2, undefined, undefined, b1);
    settleUsageReport(sess, { total: 300_000, reportedCached: 295_000, output: 10, protocol: "google", upstream, model });

    noteForwardedBody(sess, JSON.stringify(b2), 2, undefined, undefined, b2);
    settleUsageReport(sess, { total: 301_500, reportedCached: 30_500, output: 10, protocol: "google", upstream, model });

    const led = getCacheLedger(sess);
    const line2 = led.lines[1]!;
    assert.equal(line2.sdtr, undefined, "tr > GEMINI4_TAIL_GRANULARITY_MAX_TOKENS must not stamp sdtr=1");
    assert.equal(led.agg.tailGranularityHits ?? 0, 0, "large cache collapse must not count as tailGranularityHits");
    assert.equal(line2.prov, "side", "detectSeam must still classify short-gap stable-prefix collapse as provider-side");

    const rep = buildSessionCacheReport(sess);
    assert.equal(rep.seam.providerSide.count, 1);
    assert.equal(rep.seam.providerSide.missed, 269_500);
});

test("batch-prune seam attributes to ttl when idle past TTL with cached=0, and stays batch-prune when warm or partially cached", () => {
    const mkBody = (tag: string) => ({
        contents: [
            { role: "user", parts: [{ text: "prefix " + "a".repeat(200) }] },
            { role: "model", parts: [{ text: `mid ${tag} ` + "b".repeat(200) }] },
        ],
    });
    const mkSess = (id: string) =>
        ({
            id,
            metadata: {},
            stats: {},
            state: { blocks: [], messageRefs: { byRaw: {}, byRef: {} }, tokenSnapshot: {} },
        }) as unknown as Session;

    // 1. Long-idle (>600s) + cached=0 + batchPrune commit -> prov="ttl", providerTtl.count=1, batchPrune.count=0
    const sCold = mkSess("bp-ttl-ride");
    const tNow = Date.now();
    const b1 = mkBody("v1");
    const b2 = mkBody("v2");
    noteForwardedBody(sCold, JSON.stringify(b1), 2, undefined, undefined, b1);
    settleUsageReport(sCold, { total: 100_000, reportedCached: 95_000, output: 10, protocol: "google", upstream: "https://bp-ttl.local" });
    const ledCold = getCacheLedger(sCold);
    ledCold.lines[0]!.at = tNow - 1_200_000;
    sCold.metadata.batchPrune = {
        commits: 1,
        committed: { m1: { kind: "idle-cold-cache", savedTokens: 15_000, committedAtTurn: 2, committedAt: tNow - 10 } },
    };
    noteForwardedBody(sCold, JSON.stringify(b2), 2, undefined, undefined, b2);
    settleUsageReport(sCold, { total: 100_000, reportedCached: 0, output: 10, protocol: "google", upstream: "https://bp-ttl.local" });
    const repCold = buildSessionCacheReport(sCold);
    assert.equal(ledCold.lines[1]!.prov, "ttl");
    assert.equal(repCold.seam.providerTtl.count, 1);
    assert.equal(repCold.seam.batchPrune.count, 0);
    assert.equal(repCold.seam.suspects, 0);

    // 2. Short gap (<TTL) + cached=0 + batchPrune commit -> stays batch-prune
    const sWarmGap = mkSess("bp-short-gap");
    noteForwardedBody(sWarmGap, JSON.stringify(b1), 2, undefined, undefined, b1);
    settleUsageReport(sWarmGap, { total: 100_000, reportedCached: 95_000, output: 10, protocol: "google", upstream: "https://bp-warm.local" });
    const ledWarmGap = getCacheLedger(sWarmGap);
    sWarmGap.metadata.batchPrune = {
        commits: 1,
        committed: { m1: { kind: "emergency-snip", savedTokens: 15_000, committedAtTurn: 2, committedAt: ledWarmGap.lines[0]!.at + 5 } },
    };
    noteForwardedBody(sWarmGap, JSON.stringify(b2), 2, undefined, undefined, b2);
    settleUsageReport(sWarmGap, { total: 100_000, reportedCached: 0, output: 10, protocol: "google", upstream: "https://bp-warm.local" });
    const repWarmGap = buildSessionCacheReport(sWarmGap);
    assert.equal(ledWarmGap.lines[1]!.prov, "batch-prune");
    assert.equal(repWarmGap.seam.batchPrune.count, 1);
    assert.equal(repWarmGap.seam.providerTtl.count, 0);

    // 3. Long gap (>TTL) + partial cached (>0) + batchPrune commit -> stays batch-prune
    const sPartial = mkSess("bp-partial-hit");
    noteForwardedBody(sPartial, JSON.stringify(b1), 2, undefined, undefined, b1);
    settleUsageReport(sPartial, { total: 100_000, reportedCached: 95_000, output: 10, protocol: "google", upstream: "https://bp-part.local" });
    const ledPartial = getCacheLedger(sPartial);
    ledPartial.lines[0]!.at = tNow - 1_200_000;
    sPartial.metadata.batchPrune = {
        commits: 1,
        committed: { m1: { kind: "emergency-snip", savedTokens: 15_000, committedAtTurn: 2, committedAt: tNow - 10 } },
    };
    noteForwardedBody(sPartial, JSON.stringify(b2), 2, undefined, undefined, b2);
    settleUsageReport(sPartial, { total: 100_000, reportedCached: 20_000, output: 10, protocol: "google", upstream: "https://bp-part.local" });
    const repPartial = buildSessionCacheReport(sPartial);
    assert.equal(ledPartial.lines[1]!.prov, "batch-prune");
    assert.equal(repPartial.seam.batchPrune.count, 1);
    assert.equal(repPartial.seam.providerTtl.count, 0);
});

test("midExplained includes ttl-attributed batch-prune seams and CACHE INVALIDATION credits batchPrune/ephemeralLoop seams", async () => {
    const mkBody = (msgs: Array<{ role: string; text: string }>) => ({
        systemInstruction: { parts: [{ text: "sys" }] },
        contents: msgs.map((m) => ({ role: m.role, parts: [{ text: m.text }] })),
    });
    const mkSess = (id: string) =>
        ({
            id,
            metadata: {},
            stats: {},
            state: { blocks: [], messageRefs: { byRaw: {}, byRef: {} }, tokenSnapshot: {} },
        }) as unknown as Session;

    // 1. idle-cold-cache batch-prune with ttlExpired && cached=0 books prov="ttl" and counts as midExplained (0 unexplained)
    const sCold = mkSess("mid-ttl-explained");
    const tNow = Date.now();
    const b1 = mkBody([
        { role: "user", text: "prefix " + "a".repeat(1200) },
        { role: "model", text: "mid v1 " + "b".repeat(200) },
    ]);
    const b2 = mkBody([
        { role: "user", text: "prefix " + "a".repeat(1200) },
        { role: "model", text: "mid v2 " + "b".repeat(200) },
    ]);
    noteForwardedBody(sCold, JSON.stringify(b1), 2, undefined, undefined, b1);
    settleUsageReport(sCold, { total: 100_000, reportedCached: 95_000, output: 10, protocol: "google", upstream: "https://mid-ttl.local" });
    const ledCold = getCacheLedger(sCold);
    ledCold.lines[0]!.at = tNow - 1_200_000;
    sCold.metadata.batchPrune = {
        commits: 1,
        committed: { m1: { kind: "idle-cold-cache", savedTokens: 15_000, committedAtTurn: 2, committedAt: tNow - 10 } },
    };
    noteForwardedBody(sCold, JSON.stringify(b2), 2, undefined, undefined, b2);
    settleUsageReport(sCold, { total: 100_000, reportedCached: 0, output: 10, protocol: "google", upstream: "https://mid-ttl.local" });
    const repCold = buildSessionCacheReport(sCold);
    assert.equal(ledCold.lines[1]!.prov, "ttl");
    assert.equal(repCold.stability.mid, 1);
    assert.equal(repCold.stability.midExplained, 1, "ttl-attributed idle-cold-cache batch-prune must not leave 1 unexplained mid divergence");
    assert.equal(repCold.seam.suspects, 0);

    // 2. batchPrune + ephemeralLoop re-bills close in CACHE INVALIDATION and suppress false "no observable cause" warning
    const sSeam = mkSess("invalidation-local-seams");
    const baseMsgs = [
        { role: "user", text: "history prefix " + "h".repeat(200) },
        { role: "model", text: "middle content " + "m".repeat(200) },
        { role: "user", text: "tail question" },
    ];
    const bWarm = mkBody(baseMsgs);
    noteForwardedBody(sSeam, JSON.stringify(bWarm), 3, undefined, undefined, bWarm);
    settleUsageReport(sSeam, { total: 350_000, reportedCached: 340_000, output: 10, protocol: "google", upstream: "https://seam-inv.local" });

    // 2a. emergency-snip commit breaks mid-history prefix -> batchPrune bucket
    const bSnip = mkBody([
        baseMsgs[0]!,
        { role: "model", text: "[acp-stored #m00002]" },
        baseMsgs[2]!,
    ]);
    sSeam.metadata.batchPrune = {
        commits: 1,
        committed: { m2: { kind: "emergency-snip", savedTokens: 20_000, committedAtTurn: 3, committedAt: getCacheLedger(sSeam).lines[0]!.at + 5 } },
    };
    noteForwardedBody(sSeam, JSON.stringify(bSnip), 3, undefined, undefined, bSnip);
    settleUsageReport(sSeam, { total: 340_000, reportedCached: 20_000, output: 10, protocol: "google", upstream: "https://seam-inv.local" });

    // 2b. ephemeral proxy loop round 1 -> round 2 -> rollback on next client turn -> ephemeralLoop bucket
    const bPreLoop = mkBody([
        baseMsgs[0]!,
        { role: "model", text: "[acp-stored #m00002]" },
        baseMsgs[2]!,
    ]);
    const bLoop = mkBody([
        baseMsgs[0]!,
        { role: "model", text: "[acp-stored #m00002]" },
        baseMsgs[2]!,
        { role: "model", text: "calling acp_retrieve" },
        { role: "user", text: "[acp-retrieved #m00002]" },
    ]);
    await withCacheCapture(sSeam, async () => {
        noteForwardedBody(sSeam, JSON.stringify(bPreLoop), 3, undefined, undefined, bPreLoop);
        settleUsageReport(sSeam, { total: 342_000, reportedCached: 340_000, output: 10, protocol: "google", upstream: "https://seam-inv.local" });
        noteForwardedBody(sSeam, JSON.stringify(bLoop), 5, undefined, undefined, bLoop);
        settleUsageReport(sSeam, { total: 345_000, reportedCached: 342_000, output: 10, protocol: "google", upstream: "https://seam-inv.local" });
    });

    const bAfterLoop = mkBody([
        baseMsgs[0]!,
        { role: "model", text: "[acp-stored #m00002]" },
        baseMsgs[2]!,
        { role: "model", text: "final answer" },
        { role: "user", text: "next user turn" },
    ]);
    await withCacheCapture(sSeam, async () => {
        noteForwardedBody(sSeam, JSON.stringify(bAfterLoop), 5, undefined, undefined, bAfterLoop);
        settleUsageReport(sSeam, { total: 350_000, reportedCached: 20_000, output: 10, protocol: "google", upstream: "https://seam-inv.local" });
    });

    const repSeam = buildSessionCacheReport(sSeam);
    assert.equal(repSeam.seam.batchPrune.count, 1);
    assert.equal(repSeam.seam.ephemeralLoop.count, 1);
    assert.equal(repSeam.invalidation.batchPrune, repSeam.seam.batchPrune.missed);
    assert.equal(repSeam.invalidation.ephemeralLoop, repSeam.seam.ephemeralLoop.missed);
    assert.ok(repSeam.invalidation.batchPrune > 300_000);
    assert.ok(repSeam.invalidation.ephemeralLoop > 300_000);
    const named =
        repSeam.invalidation.model +
        repSeam.invalidation.effort +
        repSeam.invalidation.key +
        repSeam.invalidation.prompt +
        repSeam.invalidation.projection +
        repSeam.invalidation.wire +
        repSeam.invalidation.upstream +
        repSeam.invalidation.restart +
        repSeam.invalidation.tailGranularity +
        repSeam.invalidation.batchPrune +
        repSeam.invalidation.ephemeralLoop +
        repSeam.invalidation.emergencyTruncate +
        repSeam.invalidation.orphanSweep +
        repSeam.invalidation.rewind +
        repSeam.invalidation.client;
    assert.equal(named + repSeam.invalidation.remaining, repSeam.totals.ttlRepay, "named + remaining must close exactly to ttlRepay");
    assert.equal(repSeam.invalidation.remaining, 0);

    const rendered = handleAcpCache(sSeam).text;
    assert.match(rendered, /batch prune:/);
    assert.match(rendered, /ephemeral loop:/);
    assert.doesNotMatch(rendered, /no observable cause/i);
});

test("long-gap warm Gemini-4 2049 tail-block miss classifies as tailGranularity AND preserves warm TTL calibration (while long-gap cold tiny prompt stays TTL)", () => {
    _resetTtlCalibrationForTest();
    try {
        const up = "https://sdtr-long-gap.local";
        const model = "gemini-4-neon-xhigh";
        const body = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "a".repeat(200) }] }] });
        const bodyNext = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "a".repeat(200) }] }, { role: "model", parts: [{ text: "ok" }] }] });

        // 1. Warm turn after 322s (>300s) with deltaInput=+280, tr=2049, hit=97.8%
        const warmSess = makeSession();
        warmSess.metadata.lastModel = model;
        const t1 = Date.now() - 400_000;
        noteForwardedBody(warmSess, body, 1);
        settleUsageReport(warmSess, { total: 107_320, reportedCached: 105_200, output: 20, protocol: "google", upstream: up });
        getCacheLedger(warmSess).lines[0]!.at = t1;

        noteForwardedBody(warmSess, bodyNext, 2);
        settleUsageReport(warmSess, { total: 107_600, reportedCached: 105_271, output: 20, protocol: "google", upstream: up });
        const warmLed = getCacheLedger(warmSess);
        assert.equal(warmLed.lines[1]!.tr, 2049);
        assert.equal(warmLed.lines[1]!.sdtr, 1, "warm >300s turn with tr=2049 must stamp sdtr=1");
        const warmRep = buildSessionCacheReport(warmSess);
        assert.equal(warmRep.tailGranularity.count, 1);
        assert.equal(warmRep.invalidation.tailGranularity, 2049);
        assert.equal(warmRep.invalidation.remaining, 0);

        const ttlAfterWarm = getTtlStatus(up, model);
        assert.equal(ttlAfterWarm.warmSamples, 1, "warm long-gap sdtr=1 turn must still record warm TTL survival");
        assert.equal(ttlAfterWarm.coldSamples, 0);

        // 2. Short-gap (<300s) non-warm tiny prompt with sdtr=1 must NOT record a false cold TTL observation
        const tinyShort = makeSession();
        tinyShort.metadata.lastModel = model;
        noteForwardedBody(tinyShort, body, 1);
        settleUsageReport(tinyShort, { total: 2_000, reportedCached: 1_500, output: 10, protocol: "google", upstream: up });
        getCacheLedger(tinyShort).lines[0]!.at = Date.now() - 120_000;
        noteForwardedBody(tinyShort, bodyNext, 2);
        settleUsageReport(tinyShort, { total: 2_500, reportedCached: 0, output: 10, protocol: "google", upstream: up });
        assert.equal(getCacheLedger(tinyShort).lines[1]!.sdtr, 1);
        assert.equal(getTtlStatus(up, model).coldSamples, 0, "sdtr=1 must never poison cold TTL calibration");

        // 3. Long-gap (45m) COLD tiny prompt (hit=0%, !isWarm) must NOT stamp sdtr=1
        const tinyCold = makeSession();
        tinyCold.metadata.lastModel = model;
        const tOld = Date.now() - 45 * 60_000;
        recordCacheSample(tinyCold, { at: tOld, input: 2_000, cached: 1_800, protocol: "google", upstream: up });
        recordCacheSample(tinyCold, { at: tOld + 45 * 60_000, input: 2_500, cached: 0, protocol: "google", upstream: up });
        assert.equal(getCacheLedger(tinyCold).lines[1]!.sdtr, undefined, "long-gap cold tiny prompt must remain TTL expiry, not sdtr");
        assert.equal(buildSessionCacheReport(tinyCold).tailGranularity.count, 0);
    } finally {
        _resetTtlCalibrationForTest();
    }
});

test("noteOutboundContextEstimates and displayContextBest round fractional EMA upperBound to integers", () => {
    const sess = makeSession();
    noteOutboundContextEstimates(sess, {
        upperBound: 125_266.37499113564,
        scaledText: 90_000.4,
        imageTokens: 12_000.3,
        calibrated: true,
    });
    assert.equal(sess.stats.localInputEstimate, 125_266);
    assert.equal(sess.stats.contextTokens, 125_266);
    assert.equal(sess.stats.contextEstimateTokens, 102_001);
    assert.equal(Number.isInteger(sess.stats.localInputEstimate), true);
    assert.equal(Number.isInteger(sess.stats.contextTokens), true);
    assert.equal(displayContextBest(sess)?.tokens, 125_266);

    // Even if a pre-patch float was restored directly into stats.contextTokens, displayContextBest rounds it
    sess.stats.contextTokens = 105_336.6663830072;
    assert.equal(displayContextBest(sess)?.tokens, 105_337);
});
