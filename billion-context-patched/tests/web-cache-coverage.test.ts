import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { settleUsageReport } from "../src/cache-ledger.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _resetSessionsForTest, getSession } from "../src/session.ts";
import { CacheRateTotals } from "../src/web/cache-rates.ts";
import { buildSessionReportMd, buildSessionReportSvg } from "../src/web/report.ts";
import { _resetDiskCacheForTest, buildOverview, buildSessionDetail, buildSessionList } from "../src/web/sessions-data.ts";
import { rmrf } from "./tmp-rm.ts";

function sample(id: string, total: number, reportedCached: number | null) {
    const session = getSession(id, { protocol: "google" });
    session.stats.requests++;
    settleUsageReport(session, { protocol: "google", total, reportedCached, upstream: "https://example.invalid" });
    return session;
}

test("cache coverage survives cold SQLite reads, preserves full usage and keeps Google confirmed zeroes", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-web-coverage-"));
    const { BILI_SESSIONS_DIR, BILI_STORAGE_UNIFIED } = process.env;
    t.after(() => {
        _resetSessionsForTest();
        _resetDiskCacheForTest(); // closes the active store before Windows removes its SQLite files
        if (BILI_SESSIONS_DIR === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = BILI_SESSIONS_DIR;
        if (BILI_STORAGE_UNIFIED === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = BILI_STORAGE_UNIFIED;
        rmrf(dir);
    });
    process.env.BILI_SESSIONS_DIR = dir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    const store = new SessionStore({ dir, debounceMs: 0, enabled: true });
    _setStoreForTest(store);
    const mixed = sample("mixed", 100_000, null);
    sample("mixed", 102_400, 98_304);
    const missing = sample("missing", 5_000, null);
    const zero = sample("zero", 50_000, 35_000);
    sample("zero", 50_000, null); // once confirmed, omitted Google cached count means measured zero
    const legacy = getSession("legacy", { protocol: "google" });
    Object.assign(legacy.stats, { requests: 1, contextTokens: 12_000, inputTokens: 12_000, cachedTokens: 6_000 });
    const olderMissing = getSession("legacy-no-cache-data", { protocol: "google" });
    Object.assign(olderMissing.stats, { requests: 2, inputTokens: 1_000 });
    const olderZero = getSession("legacy-zero", { protocol: "google" });
    Object.assign(olderZero.stats, { requests: 2, inputTokens: 1_000, cacheSamples: 2 });

    for (const live of [true, false]) {
        if (!live) {
            for (const session of [mixed, missing, zero, legacy, olderMissing, olderZero]) await store.writeNow(session);
            _resetSessionsForTest();
            _resetDiskCacheForTest();
            _setStoreForTest(new SessionStore({ dir, debounceMs: 0, enabled: true }));
        }
        const list = await buildSessionList();
        const row = list.find((s) => s.id === "mixed");
        const detail = await buildSessionDetail("mixed");
        assert.ok(row && detail);
        for (const s of [row, detail]) {
            assert.equal(s.live, live);
            assert.equal(s.inputTokens, 202_400);
            assert.equal(s.cacheHitPct, 96);
            assert.equal(s.cacheRateInput, 102_400);
            assert.deepEqual([s.missDropNew, s.missDropComp, s.missDropTtl], [2.3, 0, 1.7]);
        }
        assert.equal(detail.ledger?.totals.hitPct, row.cacheHitPct);
        const md = buildSessionReportMd(detail);
        assert.match(md, /\| cache hit % \| 96\.0% \|/);
        assert.match(md, /\| cache rate input \| 102K \(50\.6%, 100K excluded\) \|/);
        const { svg } = buildSessionReportSvg(detail);
        assert.match(svg, /96\.0%/);
        assert.doesNotMatch(svg, /48\.6%/);
        assert.match(svg, /统计覆盖 50\.6%，100K 输入未计入命中率/);
        const unknown = await buildSessionDetail("missing");
        assert.ok(unknown);
        assert.match(buildSessionReportMd(unknown), /\| cache hit % \| — \|/);
        assert.match(buildSessionReportSvg(unknown).svg, /统计覆盖 0\.0%，5\.0K 输入未计入命中率/);
        assert.equal(list.find((s) => s.id === "missing")?.cacheHitPct, null);
        assert.equal(list.find((s) => s.id === "zero")?.cacheHitPct, 35);
        assert.equal(list.find((s) => s.id === "legacy")?.cacheHitPct, 50);
        assert.equal(list.find((s) => s.id === "legacy-no-cache-data")?.cacheHitPct, null);
        assert.equal(list.find((s) => s.id === "legacy-zero")?.cacheHitPct, 0);
        const mixedAge = new CacheRateTotals();
        mixedAge.add(list.find((s) => s.id === "missing")!);
        assert.equal(mixedAge.summary().hitPct, null);
        mixedAge.add(list.find((s) => s.id === "legacy")!);
        assert.equal(mixedAge.overview().hitPct, 50);
        assert.equal(mixedAge.overview().cacheRateInput, 12_000);
        assert.equal(mixedAge.overview().missInputTotal, 0);
        const overview = await buildOverview();
        const protocol = overview.byProtocol.find((p) => p.protocol === "google");
        assert.ok(protocol);
        for (const summary of [overview, protocol]) {
            assert.equal(summary.inputTokens, 321_400);
            assert.equal(summary.cachedTokens, 139_304);
            assert.equal(summary.cacheRateInput, 202_400);
            assert.equal(summary.hitPct, 65.9);
        }
        assert.equal(overview.missInputTotal, 202_400);
        assert.equal(overview.missNewTotal + overview.missCompTotal + overview.missTtlTotal, 202_400 - 133_304);
    }
});
