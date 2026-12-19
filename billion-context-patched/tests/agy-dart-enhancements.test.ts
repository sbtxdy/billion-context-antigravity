import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { buildCacheReport, defaultConfig } from "acp-kernel";
import { setBillingOverrides, resolveBillingPrice } from "../src/billing.ts";
import { buildSessionCacheReport, getCacheLedger, handleAcpCache, noteForwardedBody, settleUsageReport } from "../src/cache-ledger.ts";
import { warnCacheCollapse } from "../src/cache-warn.ts";
import { setLogCapture } from "../src/logger.ts";
import { parseRouteEntry, resolveModelEntryOnRoute, type ProxyOptions } from "../src/config.ts";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import { _resetForTest, _setForTest, peekRegistryCostRow, peekRegistryPriceProfile } from "../src/registry.ts";
import { _resetSafetyMonitorForTest, flushSafetyMonitor, getSafetyMonitorSummary, hydrateSafetyMonitor, recordSafetyMonitorCall, recordSafetyMonitorStatus } from "../src/safety-monitor.ts";
import { startServer } from "../src/server.ts";
import { listSessions, type Session } from "../src/session.ts";
import { _resetTtlCalibrationForTest, flushTtlCalibration, getEffectiveTtlThresholdMs, getTtlStatus, hydrateTtlCalibration, recordTtlObservation } from "../src/ttl-calibration.ts";
import { MESSAGES } from "../src/web/i18n.ts";
import { renderPage } from "../src/web/page.ts";
import { buildSessionDetail } from "../src/web/sessions-data.ts";
import { WEB_CLIENT } from "../src/web/client.ts";
import { rmrf } from "./tmp-rm.ts";

process.env.BILI_STORAGE_UNIFIED = "sqlite";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");

function closeServer(server: http.Server): Promise<void> {
    return new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

async function freePort(): Promise<number> {
    const s = http.createServer();
    s.listen(0, "127.0.0.1");
    await once(s, "listening");
    const port = (s.address() as { port: number }).port;
    await closeServer(s);
    return port;
}

function makeBaseOpts(upstream: string, logFile?: string): ProxyOptions {
    return {
        port: 0,
        host: "127.0.0.1",
        upstream,
        routes: {},
        proxy: "",
        proxyMode: "direct",
        proxySource: "direct",
        modelContextLimit: 400_000,
        kernelConfig: defaultConfig(400_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
        ...(logFile ? { logFile } : {}),
    };
}

function makeLedgerSession(id: string, model: string): Session {
    return {
        id,
        meta: { protocol: "google", upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com" },
        stats: {
            requests: 0,
            tokensSaved: 0,
            inputTokens: 0,
            cachedTokens: 0,
            outputTokens: 0,
            cacheSamples: 0,
            lastInputTokens: 0,
            contextTokens: 0,
            compressCreditTokens: 0,
            retrieveCalls: 0,
            retrieveHits: 0,
            retrieveMisses: 0,
            storedBytes: 0,
            storeBytesSaved: 0,
            rangeRestores: 0,
        },
        metadata: { lastModel: model },
        state: {
            blocks: [],
            messageRefs: { byRaw: {}, byRef: {} },
            tokenSnapshot: {},
            stats: { compressionCount: 0, totalTokensCompressed: 0, totalCompressions: 0 },
        } as unknown as Session["state"],
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
        pendingRetrievals: [],
    };
}

test("AC-2: Antigravity pricing fallback honors priority, bili-antigravity.json sets r=0.05, and Gemini 4 <2050 delta skips false providerSide seam while preserving ledger closure", () => {
    try {
        // 1. Pre-warmed snapshot runtime: Gemini 4 & Claude 5.5/5.2 fallback rows resolve on Cloud Code host
        const neonRow = peekRegistryCostRow("gemini-4-neon-xhigh", "daily-cloudcode-pa.googleapis.com");
        assert.ok(neonRow, "gemini-4-neon-xhigh resolves via built-in fallback");
        assert.equal(neonRow!.input, 0.5);
        assert.equal(neonRow!.cache_read, 0.025, "Gemini 4 fallback preserves 95% cache read discount");
        const neonProf = peekRegistryPriceProfile("gemini-4-neon-xhigh", "daily-cloudcode-pa.googleapis.com");
        assert.deepEqual(neonProf, { w: 0.5, r: 0.025, q: 3 });

        const carbonRow = peekRegistryCostRow("gemini-4-carbon-high", "daily-cloudcode-pa.googleapis.com");
        assert.ok(carbonRow);
        assert.equal(carbonRow!.input, 2.0);
        const argonRow = peekRegistryCostRow("gemini-4-argon-xhigh", "daily-cloudcode-pa.googleapis.com");
        assert.ok(argonRow);
        assert.equal(argonRow!.input, 0.15);
        const helixRow = peekRegistryCostRow("gemini-4-helix-high", "daily-cloudcode-pa.googleapis.com");
        assert.ok(helixRow);
        assert.equal(helixRow!.input, 1.25);
        for (const hm of ["gemini-helium-high", "gemini-helium-xhigh", "gemini-helium-tiered-xhigh"]) {
            const heliumRow = peekRegistryCostRow(hm, "daily-cloudcode-pa.googleapis.com");
            assert.ok(heliumRow, `${hm} resolves via built-in fallback`);
            assert.equal(heliumRow!.input, 1.5);
            assert.equal(heliumRow!.output, 7.5);
            assert.equal(heliumRow!.cache_read, 0.075, `${hm} preserves 95% cache read discount`);
            assert.deepEqual(peekRegistryPriceProfile(hm, "daily-cloudcode-pa.googleapis.com"), { w: 1.5, r: 0.075, q: 7.5 });
        }
        const sonnet55 = peekRegistryCostRow("claude-sonnet-5-5-high", "daily-cloudcode-pa.googleapis.com");
        assert.ok(sonnet55);
        assert.equal(sonnet55!.input, 2.0);
        const fable52 = peekRegistryCostRow("claude-fable-5-2", "daily-cloudcode-pa.googleapis.com");
        assert.ok(fable52);
        assert.equal(fable52!.input, 10.0);

        // 2. User billing.prices override beats built-in fallback
        setBillingOverrides({ "google/gemini-4-neon": { input: 9.0, output: 18.0, cacheRead: 0.9 } });
        const overridden = resolveBillingPrice("gemini-4-neon-xhigh", "daily-cloudcode-pa.googleapis.com");
        assert.ok(overridden);
        assert.equal(overridden!.source, "config");
        assert.equal(overridden!.input, 9.0);
        setBillingOverrides(undefined);

        // 3. _setForTest custom table is never contaminated by built-in fallback
        _setForTest({ "custom/only": { limit: { context: 100_000, output: 8192 } } }, { "custom/only": { input: 1, output: 2 } });
        assert.equal(peekRegistryCostRow("gemini-4-neon-xhigh", "daily-cloudcode-pa.googleapis.com"), undefined);

        // 4. _resetForTest cold cache returns undefined
        _resetForTest();
        assert.equal(peekRegistryCostRow("gemini-4-neon-xhigh", "daily-cloudcode-pa.googleapis.com"), undefined);

        // 5. bili-antigravity.json priceProfile.r=0.05 & codename models (via wildcard inheritance)
        const cfg = JSON.parse(readFileSync(path.join(repoRoot, "bili-antigravity.json"), "utf8")) as {
            providers: Record<string, { compress?: { priceProfile?: { r?: number } }; models?: Record<string, unknown> }>;
        };
        const ag = cfg.providers["https://daily-cloudcode-pa.googleapis.com"]!;
        assert.equal(ag.compress?.priceProfile?.r, 0.05, "Gemini 4 default cache read factor is 0.05");
        const parsedAg = parseRouteEntry(ag);
        assert.ok(parsedAg, "Antigravity route entry parses");
        for (const m of [
            "gemini-4-neon-xhigh",
            "gemini-4-carbon-xhigh",
            "gemini-4-argon-xhigh",
            "gemini-4-helix-xhigh",
            "gemini-4-hydrogen-xhigh",
            "gemini-helium-high",
            "gemini-helium-xhigh",
            "gemini-helium-tiered-xhigh",
        ]) {
            assert.ok(resolveModelEntryOnRoute(parsedAg, m).entry, `bili-antigravity.json resolves ${m}`);
        }

        // 6. Gemini 4 <2050 delta with <=2050 tail-block repay skips false providerSideMisses while preserving ledger closure
        const body1 = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello".repeat(20) }] }] });
        const body2 = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello".repeat(20) }] }, { role: "user", parts: [{ text: "small delta" }] }] });
        const body3 = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello".repeat(20) }] }, { role: "user", parts: [{ text: "small delta" }] }, { role: "user", parts: [{ text: "large delta ".repeat(50) }] }] });

        const g4Settle = makeLedgerSession("s-g4-settle", "gemini-4-carbon-high");
        noteForwardedBody(g4Settle, body1);
        settleUsageReport(g4Settle, { total: 20_000, reportedCached: 18_000, output: 100, protocol: "google", upstream: "https://daily-cloudcode-pa.googleapis.com" });
        noteForwardedBody(g4Settle, body2);
        settleUsageReport(g4Settle, { total: 21_200, reportedCached: 18_000, output: 100, protocol: "google", upstream: "https://daily-cloudcode-pa.googleapis.com" });

        const ledSettle = getCacheLedger(g4Settle);
        assert.equal(ledSettle.lines[1]?.sdtr, 1, "Gemini 4 <2050 delta miss sets sparse sdtr=1");
        assert.equal(ledSettle.agg.providerSideMisses, 0, "sdtr=1 must not inflate providerSideMisses");
        assert.equal(ledSettle.agg.seamSuspects, 0, "sdtr=1 must not trigger seamSuspects");
        const report = buildSessionCacheReport(g4Settle);
        assert.equal(report.totals.balanced, true, "ledger closure missed === nc + cr + tr remains balanced");
        const batch = buildCacheReport(
            ledSettle.lines.map((l) => ({ at: l.at, input: l.input, cached: l.cached })),
            [],
        );
        assert.equal(report.totals.compRepay, batch.totals.compRepay);
        assert.equal(report.totals.newContent + report.totals.ttlRepay, batch.totals.newContent + batch.totals.ttlRepay);

        // Large delta (>= 2050) without sdtr DOES still attribute as providerSideMisses
        noteForwardedBody(g4Settle, body3);
        settleUsageReport(g4Settle, { total: 24_200, reportedCached: 1_000, output: 100, protocol: "google", upstream: "https://daily-cloudcode-pa.googleapis.com" });
        assert.equal(ledSettle.lines[2]?.sdtr, undefined);
        assert.equal(ledSettle.agg.providerSideMisses, 1, "delta >= 2050 retains normal providerSideMisses attribution");

        // warnCacheCollapse skips false warnings for Gemini 4 <2050 deltas
        const warnSession = makeLedgerSession("s-g4-warn", "gemini-4-neon-xhigh");
        const collapseLogs: string[] = [];
        setLogCapture((level, msg) => {
            if (level === "warn" && msg.includes("prompt-cache collapse")) collapseLogs.push(msg);
        });
        try {
            warnCacheCollapse(warnSession, 20_000, 18_000);
            for (let i = 1; i <= 6; i++) {
                warnSession.stats.lastInputTokens = 20_000 + (i - 1) * 1000;
                warnCacheCollapse(warnSession, 20_000 + i * 1000, 0);
            }
            assert.equal(collapseLogs.length, 0, "Gemini 4 <2050 deltas must not trigger prompt-cache collapse warning");
        } finally {
            setLogCapture(null);
        }

        // Real collapse (>= 2050 delta or 0 delta) immediately after an sdtr=1 turn MUST still warn after 5 low runs
        const sPostSdtr = makeLedgerSession("s-g4-post-sdtr", "gemini-4-neon-xhigh");
        const postLogs: string[] = [];
        setLogCapture((level, msg) => {
            if (level === "warn" && msg.includes("prompt-cache collapse")) postLogs.push(msg);
        });
        try {
            const b0 = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "base ".repeat(30) }] }] });
            const bSmall = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "base ".repeat(30) }] }, { role: "user", parts: [{ text: "tiny" }] }] });
            const bBig = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "base ".repeat(30) }] }, { role: "user", parts: [{ text: "tiny" }] }, { role: "user", parts: [{ text: "big ".repeat(60) }] }] });
            noteForwardedBody(sPostSdtr, b0);
            settleUsageReport(sPostSdtr, { total: 20_000, reportedCached: 18_000, output: 10, protocol: "google", upstream: "https://daily-cloudcode-pa.googleapis.com" });
            warnCacheCollapse(sPostSdtr, 20_000, 18_000, 0);

            noteForwardedBody(sPostSdtr, bSmall);
            const prevSmall = sPostSdtr.stats.lastInputTokens;
            settleUsageReport(sPostSdtr, { total: 21_000, reportedCached: 18_000, output: 10, protocol: "google", upstream: "https://daily-cloudcode-pa.googleapis.com" });
            warnCacheCollapse(sPostSdtr, 21_000, 18_000, prevSmall);
            assert.equal(getCacheLedger(sPostSdtr).lines[1]?.sdtr, 1);

            for (let i = 0; i < 5; i++) {
                noteForwardedBody(sPostSdtr, bBig);
                const prev = sPostSdtr.stats.lastInputTokens;
                const nextIn = 21_000 + (i + 1) * 3_000;
                settleUsageReport(sPostSdtr, { total: nextIn, reportedCached: 0, output: 10, protocol: "google", upstream: "https://daily-cloudcode-pa.googleapis.com" });
                warnCacheCollapse(sPostSdtr, nextIn, 0, prev);
            }
            assert.equal(postLogs.length, 1, "genuine collapses immediately after sdtr=1 turn must still warn");
        } finally {
            setLogCapture(null);
        }
    } finally {
        setBillingOverrides(undefined);
        _resetForTest();
    }
});

test("AC-2b: Gemini 4 2048-token tail-block boundary re-bills attribute to tailGranularity and suppress false unattributed warning", () => {
    const s = makeLedgerSession("s-g4-tail-gran", "gemini-4-neon-medium");
    const b1 = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "ctx ".repeat(40) }] }] });
    const b2 = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "ctx ".repeat(40) }] }, { role: "user", parts: [{ text: "small turn" }] }] });
    const b3 = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "ctx ".repeat(40) }] }, { role: "user", parts: [{ text: "small turn" }] }, { role: "user", parts: [{ text: "next small turn" }] }] });

    noteForwardedBody(s, b1);
    settleUsageReport(s, { total: 173_845, reportedCached: 171_733, output: 100, protocol: "google", upstream: "https://daily-cloudcode-pa.googleapis.com" });

    // Small delta (+678 tok) with 2049-tok tail-block boundary miss -> attributed to tailGranularity
    noteForwardedBody(s, b2);
    settleUsageReport(s, { total: 174_523, reportedCached: 171_796, output: 100, protocol: "google", upstream: "https://daily-cloudcode-pa.googleapis.com" });

    const rep = buildSessionCacheReport(s);
    assert.equal(rep.invalidation.tailGranularity, 2049);
    assert.deepEqual(rep.tailGranularity, { count: 1, missedTokens: 2049 });
    assert.equal(rep.invalidation.remaining, 0);
    assert.equal(rep.totals.balanced, true);

    const rendered = handleAcpCache(s).text;
    assert.match(rendered, /tail granularity:\s+2049 \(1\)/);
    assert.doesNotMatch(rendered, /no observable cause/i);

    // Large multi-block miss (ttlRepay=19_000 > 2050) on a small delta must NOT book into tailGranularity
    noteForwardedBody(s, b3);
    settleUsageReport(s, { total: 175_200, reportedCached: 154_845, output: 100, protocol: "google", upstream: "https://daily-cloudcode-pa.googleapis.com" });

    const rep2 = buildSessionCacheReport(s);
    assert.equal(rep2.invalidation.tailGranularity, 2049);
    assert.equal(rep2.tailGranularity.count, 1);
    assert.equal(rep2.invalidation.remaining, 19_678);
    assert.equal(rep2.totals.balanced, true);
});

test("AC-1: safety monitor tracks 5h calls, heavy escalations, 429 correlation, persists via kv_store, and surfaces on /__bili/dashboard-health", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-agy-ac1-"));
    const sessDir = path.join(dir, "sessions");
    mkdirSync(sessDir, { recursive: true });
    const cfgPath = path.join(dir, "bili-cfg.json");
    writeFileSync(cfgPath, '{"providers":{}}\n', "utf8");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = cfgPath;

    let store: SessionStore | null = null;
    let proxy: http.Server | null = null;
    try {
        _resetSafetyMonitorForTest();
        store = new SessionStore({ dir: sessDir, debounceMs: 0, enabled: true });
        _setStoreForTest(store);

        const now = Date.now();
        // Status update on same event must NOT duplicate after flush + reload
        const e1 = recordSafetyMonitorCall({ model: "gemini-2.5-flash", bytes: 4000, estTokens: 1000, ts: now - 120_000 });
        await flushSafetyMonitor();
        recordSafetyMonitorStatus(e1, 429);

        // 7 more 429 prechecks + 3 heavy bursts within 5 minutes
        for (let i = 0; i < 7; i++) {
            const ev = recordSafetyMonitorCall({ model: "gemini-2.5-flash-lite", bytes: 3200, estTokens: 800, ts: now - 60_000 + i * 100 });
            recordSafetyMonitorStatus(ev, 429);
        }
        recordSafetyMonitorCall({ model: "sonar-safety-model", bytes: 12_000, estTokens: 3000, ts: now - 30_000 });
        recordSafetyMonitorCall({ model: "severe_internal_risks_v2", bytes: 15_000, estTokens: 3750, ts: now - 20_000 });
        recordSafetyMonitorCall({ model: "gemini-4-neon", bytes: 160_000, estTokens: 40_000, ts: now - 10_000 });

        await flushSafetyMonitor();
        _resetSafetyMonitorForTest();
        await hydrateSafetyMonitor(now);

        const summary = getSafetyMonitorSummary(now);
        assert.equal(summary.totalCalls, 11, "status update after flush must not duplicate event");
        assert.equal(summary.precheckCalls, 8);
        assert.equal(summary.heavyCalls, 3);
        assert.equal(summary.heavyBurst5m, 3);
        assert.equal(summary.http429Count, 8);
        assert.equal(summary.maxPayloadBytes, 160_000);
        assert.equal(summary.status, "critical");
        assert.ok(summary.reasons.some((r) => r.startsWith("429_avalanche:")));
        assert.ok(summary.reasons.some((r) => r.startsWith("heavy_burst_5m:")));

        const upstreamPort = await freePort();
        proxy = await startServer(makeBaseOpts(`http://127.0.0.1:${upstreamPort}`, path.join(dir, "bili.log")));
        await once(proxy, "listening");
        const port = (proxy.address() as { port: number }).port;

        const healthRes = await fetch(`http://127.0.0.1:${port}/__bili/dashboard-health`);
        assert.equal(healthRes.status, 200);
        const health = await healthRes.json() as { ok: boolean; safetyMonitor: ReturnType<typeof getSafetyMonitorSummary> };
        assert.equal(health.ok, true);
        assert.equal(health.safetyMonitor.totalCalls, 11);
        assert.equal(health.safetyMonitor.heavyCalls, 3);
        assert.equal(health.safetyMonitor.http429Count, 8);
        assert.equal(health.safetyMonitor.status, "critical");
    } finally {
        if (proxy) {
            proxy.closeAllConnections?.();
            await closeServer(proxy);
        }
        _resetSafetyMonitorForTest();
        _resetStoreForTest();
        store?.closeQuietly();
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        rmrf(dir);
    }
});

test("AC-5: empirical TTL calibration, Google thoughtsTokenCount plumbing, session contextComposition, and dashboard UI rendering", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-agy-ac5-"));
    const sessDir = path.join(dir, "sessions");
    mkdirSync(sessDir, { recursive: true });
    let store: SessionStore | null = null;
    let proxy: http.Server | null = null;
    let upstream: http.Server | null = null;

    try {
        _resetTtlCalibrationForTest();
        store = new SessionStore({ dir: sessDir, debounceMs: 0, enabled: true });
        _setStoreForTest(store);

        const origin = "https://daily-cloudcode-pa.googleapis.com";
        const model = "gemini-4-neon-xhigh";

        // 1. Insufficient samples fall back safely to 300s display / 600s ledger threshold
        assert.equal(getEffectiveTtlThresholdMs(origin, model), 600_000);
        const initTtl = getTtlStatus(origin, model);
        assert.equal(initTtl.effectiveTtlSec, 300);
        assert.equal(initTtl.source, "default");
        assert.equal(initTtl.confidence, "none");

        // Feed 3 warm gaps (720s, 780s, 840s) and 2 cold gaps (1200s, 1320s) -> calibrated midpoint = 1020s
        const baseTs = Date.now() - 10_000;
        recordTtlObservation({ upstream: origin, model, gapMs: 720_000, outcome: "warm", ts: baseTs + 1 });
        recordTtlObservation({ upstream: origin, model, gapMs: 780_000, outcome: "warm", ts: baseTs + 2 });
        recordTtlObservation({ upstream: origin, model, gapMs: 840_000, outcome: "warm", ts: baseTs + 3 });
        recordTtlObservation({ upstream: origin, model, gapMs: 1_200_000, outcome: "cold", ts: baseTs + 4 });
        recordTtlObservation({ upstream: origin, model, gapMs: 1_320_000, outcome: "cold", ts: baseTs + 5 });

        await flushTtlCalibration();
        _resetTtlCalibrationForTest();
        await hydrateTtlCalibration();

        const calibrated = getTtlStatus(origin, model, baseTs + 5, baseTs + 65_000);
        assert.equal(calibrated.source, "calibrated");
        assert.equal(calibrated.confidence, "medium");
        assert.equal(calibrated.effectiveTtlSec, 1020);
        assert.equal(calibrated.state, "warm");
        assert.equal(getEffectiveTtlThresholdMs(origin, model), 1_020_000);

        // Verify detectSeam uses calibrated 1020s threshold instead of hardcoded 600s
        const bodyA = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "prefix ".repeat(30) }] }] });
        const bodyB = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "prefix ".repeat(30) }] }, { role: "user", parts: [{ text: "next ".repeat(100) }] }] });
        // Drive detectSeam explicitly through settleUsageReport on clean session with timestamped lines
        const sGap = makeLedgerSession("s-ttl-gap", model);
        noteForwardedBody(sGap, bodyA);
        settleUsageReport(sGap, { total: 20_000, reportedCached: 18_000, output: 50, protocol: "google", upstream: origin });
        const gapLed = getCacheLedger(sGap);
        // Backdate line[0] by 700s relative to Date.now() so live settleUsageReport measures 700s gap
        gapLed.lines[0]!.at = Date.now() - 700_000;
        noteForwardedBody(sGap, bodyB);
        settleUsageReport(sGap, { total: 23_000, reportedCached: 1_000, output: 50, protocol: "google", upstream: origin });
        assert.equal(gapLed.lines[1]?.prov, "side", "700s < calibrated 1020s must classify as side miss, not ttl");

        // 2. End-to-end Google thoughtsTokenCount plumbing (streaming + non-streaming) + persist/restore + buildSessionDetail
        upstream = http.createServer((req, res) => {
            const reqUrl = req.url ?? "";
            req.resume();
            req.once("end", () => {
                if (reqUrl.includes(":generateContent")) {
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(JSON.stringify({
                        candidates: [{ content: { role: "model", parts: [{ text: "Non-stream answer." }] }, finishReason: "STOP", index: 0 }],
                        modelVersion: "gemini-4-neon-xhigh",
                        usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 800, candidatesTokenCount: 40, thoughtsTokenCount: 90, totalTokenCount: 1130 },
                    }));
                    return;
                }
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write(`data: ${JSON.stringify({
                    candidates: [{ content: { role: "model", parts: [{ thought: true, text: "thinking step" }] }, index: 0 }],
                    modelVersion: "gemini-4-neon-xhigh",
                })}\n\n`);
                res.write(`data: ${JSON.stringify({
                    candidates: [{ content: { role: "model", parts: [{ text: "Final answer." }] }, finishReason: "STOP", index: 0 }],
                    modelVersion: "gemini-4-neon-xhigh",
                    usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 800, candidatesTokenCount: 50, thoughtsTokenCount: 150, totalTokenCount: 1200 },
                })}\n\n`);
                res.end();
            });
        });
        upstream.listen(0, "127.0.0.1");
        await once(upstream, "listening");
        const upPort = (upstream.address() as { port: number }).port;

        proxy = await startServer(makeBaseOpts(`http://127.0.0.1:${upPort}`, path.join(dir, "bili-ac5.log")));
        await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;

        const resp = await fetch(`http://127.0.0.1:${proxyPort}/v1beta/models/gemini-4-neon-xhigh:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "sess-thoughts-1" },
            body: JSON.stringify({
                systemInstruction: { parts: [{ text: "You are a concise assistant." }] },
                contents: [
                    { role: "user", parts: [{ text: "Read src/index.ts and explain it." }, { inlineData: { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" } }] },
                    { role: "model", parts: [{ functionCall: { name: "read_file", args: { path: "src/index.ts" } } }] },
                    { role: "user", parts: [{ functionResponse: { name: "read_file", response: { content: "export const ok = true;\n".repeat(40) } } }] },
                ],
            }),
        });
        assert.equal(resp.status, 200);
        await resp.text();

        const liveSess = listSessions().find((s) => s.id === "sess-thoughts-1");
        assert.ok(liveSess, "live Google session created");
        assert.equal(liveSess!.stats.outputTokens, 200, "candidates (50) + thoughts (150) = 200");
        assert.equal(liveSess!.stats.thinkingTokens, 150, "thoughtsTokenCount plumbed into session.stats.thinkingTokens");

        const nonStreamResp = await fetch(`http://127.0.0.1:${proxyPort}/v1beta/models/gemini-4-neon-xhigh:generateContent`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "sess-thoughts-nonstream" },
            body: JSON.stringify({
                contents: [{ role: "user", parts: [{ text: "Non-streaming thoughts check" }] }],
            }),
        });
        assert.equal(nonStreamResp.status, 200);
        await nonStreamResp.text();
        const nonStreamSess = listSessions().find((s) => s.id === "sess-thoughts-nonstream");
        assert.ok(nonStreamSess, "non-stream Google session created");
        assert.equal(nonStreamSess!.stats.outputTokens, 130);
        assert.equal(nonStreamSess!.stats.thinkingTokens, 90, "non-streaming Google thoughtsTokenCount updates session.stats.thinkingTokens");

        await store.writeNow(liveSess!);
        const reloaded = store.loadSync("sess-thoughts-1", liveSess!.meta);
        assert.ok(reloaded);
        assert.equal(reloaded!.stats.thinkingTokens, 150, "thinkingTokens survives SessionStore persistence");

        const detail = await buildSessionDetail("sess-thoughts-1");
        assert.ok(detail);
        assert.ok(detail!.ttl && detail!.ttl.effectiveTtlSec >= 300);
        assert.deepEqual(detail!.thinking, { tokens: 150, outputTokens: 200, ratioPct: 75, heavy: true });
        assert.ok(detail!.contextComposition && detail!.contextComposition.totalTokens > 0);
        const bucketKeys = new Set(detail!.contextComposition!.buckets.map((b) => b.key));
        assert.ok(bucketKeys.has("user") || bucketKeys.has("fileRead") || bucketKeys.has("system"));
        assert.ok(bucketKeys.has("media"), "real Google inlineData image part lands in media bucket");

        // 3. Dashboard HTML + i18n dead-key check + VM execution
        const html = renderPage("http://127.0.0.1:8787", "0.1.218");
        assert.ok(html.includes('id="ag-health-safety"'), "renderPage renders ag-health-safety slot");
        for (const key of [
            "ov.ag_safety", "ov.ag_safety_idle", "ov.ag_safety_ok", "ov.ag_safety_warn", "ov.ag_safety_crit",
            "det.ttl_title", "det.ttl_warm", "det.ttl_expiring", "det.ttl_expired", "det.ttl_unknown", "det.ttl_sub",
            "det.thinking_title", "det.thinking_sub", "det.thinking_heavy",
            "det.ctx_comp_title", "det.ctx_comp_system", "det.ctx_comp_user", "det.ctx_comp_assistant",
            "det.ctx_comp_thinking", "det.ctx_comp_file_read", "det.ctx_comp_tool_output", "det.ctx_comp_media",
        ]) {
            assert.ok(typeof MESSAGES["zh-CN"][key] === "string" && MESSAGES["zh-CN"][key].length > 0, `i18n missing ${key}`);
            assert.ok(WEB_CLIENT.includes(`"${key}"`) || html.includes(key), `i18n key ${key} must be literally referenced`);
        }

        const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
        assert.ok(scriptMatch);
        const mockDetail = {
            ...detail!,
            ttl: { ...detail!.ttl!, source: "<script>alert(1)</script>" as never },
        };
        const mockHealth = {
            ok: true,
            storage: { totalBytes: 1024, dbBytes: 1024, walBytes: 0, activeSessions: 1, compressedRows: 1, contentRows: 1, storedBlobBytes: 100, uncompressedBytes: 1000 },
            antigravity: { snipEnabled: true, redactSecrets: true, compressAuditEnabled: true, sessionGcEnabled: true, sessionGcMaxAgeDays: 7 },
            pricing: { totalModels: 1, unpricedCount: 0, unpricedModels: [] },
            diagnostics: { warnCount: 0, errorCount: 0, activeConflicts: 0, splitBrainCount: 0 },
            safetyMonitor: {
                windowHours: 5,
                totalCalls: 12,
                precheckCalls: 10,
                heavyCalls: 2,
                heavyBurst5m: 1,
                http429Count: 1,
                maxPayloadBytes: 160_000,
                lastCallAt: Date.now(),
                lastHeavyAt: Date.now(),
                last429At: Date.now(),
                models: {},
                status: "warn",
                reasons: ["<img src=x onerror=alert(1)>"],
            },
        };
        async function runDashboardVm(hash: string) {
            class MockEl {
                private _id = "";
                get id(): string { return this._id; }
                set id(v: string) { this._id = String(v); if (this._id) byId.set(this._id, this); }
                tagName: string;
                hidden = false;
                disabled = false;
                checked = false;
                value = "";
                textContent = "";
                innerHTML = "";
                className = "";
                style: Record<string, string> = {};
                dataset: Record<string, string> = {};
                attrs = new Map<string, string>();
                children: MockEl[] = [];
                listeners = new Map<string, Array<(ev: unknown) => void>>();
                classList = {
                    add: () => {},
                    remove: () => {},
                    toggle: () => {},
                    contains: () => false,
                };
                constructor(tag = "div") { this.tagName = tag.toUpperCase(); }
                appendChild(n: MockEl) { this.children.push(n); return n; }
                setAttribute(k: string, v: unknown) { this.attrs.set(k, String(v)); }
                getAttribute(k: string) { return this.attrs.get(k) ?? null; }
                addEventListener(type: string, fn: (ev: unknown) => void) {
                    const list = this.listeners.get(type) ?? [];
                    list.push(fn);
                    this.listeners.set(type, list);
                }
                querySelector() { return null; }
                querySelectorAll() { return []; }
                closest() { return null; }
            }
            const byId = new Map<string, MockEl>();
            for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
                const el = new MockEl();
                el.id = m[1]!;
            }
            const storage = new Map<string, string>();
            const mockWin: Record<string, unknown> = {
                document: {
                    hidden: false,
                    documentElement: new MockEl("html"),
                    body: new MockEl("body"),
                    getElementById: (id: string) => byId.get(id) ?? null,
                    createElement: (tag: string) => new MockEl(tag),
                    createTextNode: (text: string) => { const e = new MockEl("#text"); e.textContent = text; return e; },
                    querySelector: () => null,
                    querySelectorAll: () => [],
                    addEventListener: () => {},
                },
                location: { hash, href: `http://127.0.0.1:8787/${hash}`, origin: "http://127.0.0.1:8787", pathname: "/" },
                navigator: { language: "zh-CN", clipboard: { writeText: async () => {} } },
                localStorage: {
                    getItem: (k: string) => storage.get(k) ?? null,
                    setItem: (k: string, v: string) => { storage.set(k, String(v)); },
                    removeItem: (k: string) => { storage.delete(k); },
                },
                addEventListener: () => {},
                history: { replaceState: () => {}, pushState: () => {} },
                matchMedia: () => ({ matches: false, addEventListener: () => {} }),
                requestAnimationFrame: (fn: () => void) => { fn(); return 1; },
                setTimeout: () => 1,
                clearTimeout: () => {},
                setInterval: () => 1,
                clearInterval: () => {},
                fetch: async (url: string) => {
                    if (url.endsWith("/dashboard-health")) {
                        return { ok: true, status: 200, json: async () => mockHealth, text: async () => JSON.stringify(mockHealth) };
                    }
                    if (url.endsWith("/detail")) {
                        return { ok: true, status: 200, json: async () => mockDetail, text: async () => JSON.stringify(mockDetail) };
                    }
                    if (url.endsWith("/overview")) {
                        const ov = { overview: { sessions: 1, live: 1, byProtocol: [], recent: [] }, alerts: [], passthrough: {} };
                        return { ok: true, status: 200, json: async () => ov, text: async () => JSON.stringify(ov) };
                    }
                    return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
                },
                URLSearchParams,
                AbortController,
                Event: class { type: string; constructor(t: string) { this.type = t; } },
                console, Date, Math, JSON, Promise, Set, Map, RegExp, Error, Object, Array, Number, String, Boolean, encodeURIComponent, decodeURIComponent,
            };
            mockWin.window = mockWin;
            mockWin.self = mockWin;
            mockWin.globalThis = mockWin;
            vm.runInNewContext(scriptMatch![1]!, mockWin, { timeout: 5000 });
            for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
            return byId;
        }

        const ovById = await runDashboardVm("#/overview");
        const safetyHtml = ovById.get("ag-health-safety")!.innerHTML;
        assert.ok(safetyHtml.includes("badge warn"), "dashboard-health renders safetyMonitor badge");
        assert.ok(!safetyHtml.includes("<img src=x"), "safetyMonitor reasons must be HTML escaped");
        assert.ok(safetyHtml.includes("&lt;img src=x"), "escaped safetyMonitor reason present");

        const detById = await runDashboardVm("#/session/sess-thoughts-1");
        const detailHtml = detById.get("session-detail-view")!.innerHTML;
        assert.ok(detailHtml.includes('id="ctx-composition"'), "session detail renders contextComposition");
        assert.ok(detailHtml.includes("思考 Token 消耗"), "session detail renders thinking card");
        assert.ok(detailHtml.includes("缓存 TTL 状态"), "session detail renders TTL card");
        assert.ok(!detailHtml.includes("<script>alert(1)</script>"), "TTL source must be HTML escaped");
    } finally {
        if (proxy) {
            proxy.closeAllConnections?.();
            await closeServer(proxy);
        }
        if (upstream) {
            upstream.closeAllConnections?.();
            await closeServer(upstream);
        }
        _resetTtlCalibrationForTest();
        _resetStoreForTest();
        store?.closeQuietly();
        rmrf(dir);
    }
});
