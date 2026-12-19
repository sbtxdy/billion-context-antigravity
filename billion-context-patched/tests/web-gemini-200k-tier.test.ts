import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import vm from "node:vm";
import {
    GEMINI_LONG_CONTEXT_MULTIPLIER,
    GEMINI_LONG_CONTEXT_THRESHOLD_TOKENS,
    estimateGeminiLongContextObservation,
    isGeminiLongContextModel,
    setBillingOverrides,
} from "../src/billing.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import {
    _setForTest as setRegistryForTest,
    bundledSnapshotLookup,
    bundledSnapshotOutputLimit,
} from "../src/registry.ts";
import { isGemini4Model } from "../src/cache-ledger-shared.ts";
import { getCacheLedger, recordCacheSample } from "../src/cache-ledger.ts";
import { lookupContextLimit } from "../src/config/routes.ts";
import { _resetSessionsForTest, getSession } from "../src/session.ts";
import { WEB_CLIENT_WAVE48_HELPER } from "../src/web/client-wave48.ts";
import { MESSAGES, translate } from "../src/web/i18n.ts";
import { computeNativeHeadroom } from "../src/web/session-headroom-project.ts";
import { _resetDiskCacheForTest, buildSessionDetail, buildSessionList } from "../src/web/sessions-data.ts";
import { WEB_STYLES } from "../src/web/styles.ts";
import { rmrf } from "./tmp-rm.ts";

process.env.NODE_ENV = "test";

function escapeHtmlImpl(v: unknown): string {
    return String(v ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function fmtWImpl(n: unknown): string {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return "—";
    const num = Math.round(Number(n));
    const abs = Math.abs(num);
    if (abs >= 1e9) return `${(num / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `${(num / 1e6).toFixed(1)}M`;
    if (abs >= 1e4) return `${Math.round(num / 1e3)}K`;
    if (abs >= 1e3) return `${(num / 1e3).toFixed(1)}K`;
    return String(num);
}

interface Wave48HelperApi {
    listHeadroomHtml(s: unknown): string;
    detailHeadroomHtml(d: unknown): string;
}

function buildWave48Helper(
    locale: "zh-CN" | "en",
    overrides?: { fmtW?: (n: unknown) => string; t?: (k: string, vars?: Record<string, string | number>) => string },
): Wave48HelperApi {
    const factory = vm.runInNewContext(`(${WEB_CLIENT_WAVE48_HELPER})`, {
        Map,
        Set,
        Math,
        Number,
        String,
        Boolean,
        Array,
        Object,
        isFinite,
        isNaN,
    }) as (deps: Record<string, unknown>) => Wave48HelperApi;
    return factory({
        escapeHtml: escapeHtmlImpl,
        fmtW: overrides?.fmtW ?? fmtWImpl,
        t: overrides?.t ?? ((k: string, vars?: Record<string, string | number>) => translate(locale, k, vars)),
    });
}

test("Gemini 4 200K tier observation: threshold boundaries, multi-turn extra USD, mixed-model filtering, and Claude/unknown exclusion", () => {
    assert.equal(GEMINI_LONG_CONTEXT_THRESHOLD_TOKENS, 200_000);
    assert.equal(GEMINI_LONG_CONTEXT_MULTIPLIER, 2);

    // Model classifier parity: Gemini 4, Gemini Helium & orchestrator match, Claude / non-Gemini-4 / missing never match
    for (const m of [
        "gemini-4-neon-xhigh",
        "gemini-4-carbon-xhigh",
        "gemini-4-hydrogen",
        "models/gemini-4-helix",
        "gemini-helium",
        "gemini-helium-high",
        "gemini-helium-xhigh",
        "gemini-helium-tiered-xhigh",
        "models/gemini-helium-xhigh",
        "google/gemini-helium",
        "google/gemini-pro-orchestrator-neon",
        "GEMINI-4-NEON",
        "GEMINI-HELIUM-XHIGH",
    ]) {
        assert.equal(isGeminiLongContextModel(m), true, `expected Gemini 4/Helium match for ${m}`);
    }
    for (const m of [
        undefined,
        "",
        "   ",
        "claude-opus-4-6",
        "claude-sonnet-4-6",
        "vertex/claude-haiku-5-5",
        "claude-gemini-4-proxy",
        "claude-gemini-helium-proxy",
        "gemini-2.5-pro",
        "gemini-40-pro",
        "gpt-4o",
    ]) {
        assert.equal(isGeminiLongContextModel(m), false, `must not match non-Gemini-4 model ${String(m)}`);
    }

    // 1) Below 200K (<200K)
    const below = computeNativeHeadroom({ currentTokens: 150_000, model: "gemini-4-neon-xhigh" });
    assert.equal(below.tier, "512k");
    assert.deepEqual(below.longContextTier, {
        thresholdTokens: 200_000,
        multiplier: 2,
        currentOverThreshold: false,
        crossedTurns: 0,
        totalObservedTurns: 0,
        peakInputTokens: 150_000,
    });
    assert.equal("estimatedExtraUsd" in (below.longContextTier ?? {}), false);

    // 2) Exact 200,000 boundary (not crossed) vs 200,001 (crossed)
    const atBoundary = computeNativeHeadroom({
        currentTokens: 200_000,
        model: "gemini-4-carbon-xhigh",
        ledgerLines: [{ input: 200_000, cached: 150_000, model: "gemini-4-carbon-xhigh" }],
        price: { input: 2.0, cacheRead: 0.1 },
    });
    assert.deepEqual(atBoundary.longContextTier, {
        thresholdTokens: 200_000,
        multiplier: 2,
        currentOverThreshold: false,
        crossedTurns: 0,
        totalObservedTurns: 1,
        peakInputTokens: 200_000,
    });

    const justOver = computeNativeHeadroom({
        currentTokens: 200_001,
        model: "gemini-pro-orchestrator-neon",
    });
    assert.equal(justOver.longContextTier?.currentOverThreshold, true);
    assert.equal(justOver.longContextTier?.crossedTurns, 0);
    assert.equal(justOver.longContextTier?.peakInputTokens, 200_001);
    assert.equal(justOver.longContextTier?.estimatedExtraUsd, undefined);

    // 3) Multi-turn ledgerLines crossing 200K with price extra USD & mixed-model filtering
    const multi = computeNativeHeadroom({
        currentTokens: 260_000,
        model: "gemini-4-carbon-xhigh",
        contextWindow: 1_000_000,
        price: { input: 2.0, cacheRead: 0.1 },
        ledgerLines: [
            { input: 150_000, cached: 100_000, model: "gemini-4-carbon-xhigh" }, // <=200K
            { input: 200_000, cached: 150_000, model: "gemini-4-carbon-xhigh" }, // ==200K
            { input: 300_000, cached: 200_000, model: "gemini-4-carbon-xhigh" }, // >200K: 100K*2 + 200K*0.1 = 0.22
            { input: 260_000, cached: 240_000 }, // inherits Gemini model -> >200K: 20K*2 + 240K*0.1 = 0.064
            { input: 450_000, cached: 400_000, model: "claude-opus-4-6" }, // non-Gemini -> skipped
            { input: 380_000, cached: 300_000, model: "gemini-2.5-pro" }, // non-Gemini-4 -> skipped
            { input: 0, cached: 0 }, // non-positive -> skipped
            { input: Number.NaN, cached: 100 }, // non-finite -> skipped
        ],
    });
    assert.equal(multi.tier, "512k");
    assert.deepEqual(multi.longContextTier, {
        thresholdTokens: 200_000,
        multiplier: 2,
        currentOverThreshold: true,
        crossedTurns: 2,
        totalObservedTurns: 4,
        peakInputTokens: 300_000,
        estimatedExtraUsd: 0.284,
    });

    // 4) Unpriced crossed turns omit estimatedExtraUsd; cached > input clamps fresh to 0
    const unpriced = estimateGeminiLongContextObservation({
        currentTokens: 250_000,
        model: "gemini-4-hydrogen",
        ledgerLines: [{ input: 250_000, cached: 300_000 }],
    });
    assert.ok(unpriced);
    assert.equal(unpriced.crossedTurns, 1);
    assert.equal("estimatedExtraUsd" in unpriced, false);

    const clampedCached = estimateGeminiLongContextObservation({
        currentTokens: 250_000,
        model: "gemini-4-hydrogen",
        ledgerLines: [{ input: 250_000, cached: 300_000 }],
        price: { input: 2.0, cacheRead: 0.1 },
    });
    assert.equal(clampedCached?.estimatedExtraUsd, 0.025, "cached > input clamps cachedPart to input (250K * 0.1 / 1e6)");

    // 5) Claude models & missing model never emit longContextTier
    for (const input of [
        { currentTokens: 420_000, model: "claude-opus-4-6" },
        { currentTokens: 650_000, model: "claude-sonnet-4-6" },
        { currentTokens: 250_000, model: "vertex/claude-haiku-5-5" },
        { currentTokens: 250_000, contextWindow: 512_000 },
        { currentTokens: 250_000 },
    ]) {
        const hr = computeNativeHeadroom(input);
        assert.equal(hr.longContextTier, undefined);
        assert.equal("longContextTier" in hr, false);
    }
});

test("sessions-data end-to-end: buildSessionList & buildSessionDetail emit nativeHeadroom.longContextTier without altering flat costUsd ledger", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-gem200k-"));
    const prevSessionsDir = process.env.BILI_SESSIONS_DIR;
    const prevConfigFile = process.env.BILI_CONFIG_FILE;
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    process.env.BILI_SESSIONS_DIR = dir;
    process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
    process.env.BILI_STORAGE_UNIFIED = "legacy";
    setRegistryForTest({}, {
        "google/gemini-4-carbon": { input: 2.0, output: 12.0, cache_read: 0.1 },
        "anthropic/claude-opus-4-6": { input: 5.0, output: 25.0, cache_read: 0.5 },
    });
    setBillingOverrides(undefined);
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    _resetDiskCacheForTest();
    try {
        // Session 1: Gemini 4 with live-estimated flat spend (no persisted costUsd) + mixed ledger lines
        const sGemLive = getSession("gem200k-live", { protocol: "google", upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com" });
        sGemLive.metadata.lastModel = "gemini-4-carbon-xhigh";
        sGemLive.metadata.effectiveContextLimit = 512_000;
        sGemLive.stats.requests = 5;
        sGemLive.stats.contextTokens = 260_000;
        sGemLive.stats.lastUsageGradeTokens = 260_000;
        sGemLive.stats.lastInputTokensSource = "usage";
        sGemLive.stats.inputTokens = 710_000;
        sGemLive.stats.cachedTokens = 540_000;
        sGemLive.stats.outputTokens = 10_000;
        sGemLive.metadata.cacheLedger = {
            agg: { requests: 5, input: 710_000, cached: 540_000, output: 10_000 },
            lines: [
                { input: 150_000, cached: 100_000, model: "gemini-4-carbon-xhigh" },
                { input: 300_000, cached: 200_000, model: "gemini-4-carbon-xhigh" }, // extra: 100K*2 + 200K*0.1 = 0.22
                { input: 260_000, cached: 240_000 }, // extra: 20K*2 + 240K*0.1 = 0.064
                { input: 420_000, cached: 350_000, model: "claude-opus-4-6" }, // ignored
            ],
        };

        // Session 2: Gemini 4 with persisted exact costUsd ledger (must remain untouched)
        const sGemPersisted = getSession("gem200k-persisted", { protocol: "google", upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com" });
        sGemPersisted.metadata.lastModel = "gemini-4-carbon-xhigh";
        sGemPersisted.stats.requests = 3;
        sGemPersisted.stats.contextTokens = 320_000;
        sGemPersisted.stats.costUsd = { input: 0.4, cacheRead: 0.05, cacheWrite: 0, output: 0.12 };
        sGemPersisted.metadata.cacheLedger = {
            lines: [{ input: 320_000, cached: 220_000, model: "gemini-4-carbon-xhigh" }], // extra: 100K*2 + 220K*0.1 = 0.222
        };

        // Session 3: Claude 840K (must not emit longContextTier)
        const sClaude = getSession("gem200k-claude", { protocol: "google", upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com" });
        sClaude.metadata.lastModel = "claude-opus-4-6";
        sClaude.metadata.effectiveContextLimit = 840_000;
        sClaude.stats.requests = 4;
        sClaude.stats.contextTokens = 650_000;
        sClaude.metadata.cacheLedger = {
            lines: [{ input: 650_000, cached: 500_000, model: "claude-opus-4-6" }],
        };

        const list = await buildSessionList();
        const byId = new Map(list.map((row) => [row.id, row]));

        const rowLive = byId.get("gem200k-live");
        assert.ok(rowLive);
        // Flat live estimate: fresh 170K*2.0 + cached 540K*0.1 + output 10K*12.0 = 0.34 + 0.054 + 0.12 = 0.514
        assert.ok(rowLive.costUsd && Math.abs(rowLive.costUsd.total - 0.514) < 1e-12, `flat costUsd.total unchanged (got ${rowLive.costUsd?.total})`);
        assert.deepEqual(rowLive.nativeHeadroom?.longContextTier, {
            thresholdTokens: 200_000,
            multiplier: 2,
            currentOverThreshold: true,
            crossedTurns: 2,
            totalObservedTurns: 3,
            peakInputTokens: 300_000,
            estimatedExtraUsd: 0.284,
        });

        const detailLive = await buildSessionDetail("gem200k-live");
        assert.ok(detailLive);
        assert.deepEqual(detailLive.nativeHeadroom?.longContextTier, rowLive.nativeHeadroom?.longContextTier);
        assert.ok(detailLive.costUsd && Math.abs(detailLive.costUsd.total - 0.514) < 1e-12);

        const detailPersisted = await buildSessionDetail("gem200k-persisted");
        assert.ok(detailPersisted);
        assert.ok(detailPersisted.costUsd && Math.abs(detailPersisted.costUsd.total - 0.57) < 1e-12, "persisted exact flat spend stays unchanged");
        assert.equal(detailPersisted.nativeHeadroom?.longContextTier?.estimatedExtraUsd, 0.222);

        const rowClaude = byId.get("gem200k-claude");
        assert.ok(rowClaude);
        assert.equal(rowClaude.nativeHeadroom?.tier, "840k");
        assert.equal(rowClaude.nativeHeadroom?.longContextTier, undefined);
        const detailClaude = await buildSessionDetail("gem200k-claude");
        assert.equal(detailClaude?.nativeHeadroom?.longContextTier, undefined);
    } finally {
        setBillingOverrides(undefined);
        _resetSessionsForTest();
        _resetDiskCacheForTest();
        if (prevSessionsDir === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = prevSessionsDir;
        if (prevConfigFile === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevConfigFile;
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        rmrf(dir);
    }
});

test("WEB_CLIENT_WAVE48_HELPER VM rendering: 200K tick/badge/note across below, crossed+priced, over-no-ledger, Claude 840K, and XSS escaping", () => {
    const zh = buildWave48Helper("zh-CN");
    const en = buildWave48Helper("en");

    // 1) Gemini 4 below 200K (120K, 0 crossed turns)
    const hrBelow = computeNativeHeadroom({ currentTokens: 120_000, model: "gemini-4-neon-xhigh" });
    const detBelowZh = zh.detailHeadroomHtml({ nativeHeadroom: hrBelow });
    const detBelowEn = en.detailHeadroomHtml({ nativeHeadroom: hrBelow });
    assert.ok(detBelowZh.includes('class="hr-tick hr-tick-200k" style="left:39.1%"'), "detail renders 200K tick at 39.1%");
    assert.ok(!detBelowZh.includes("hr-tier-badge"), "below-200K omits >200K badge");
    assert.ok(detBelowZh.includes('<div class="hr-tier-note">'), "below-200K renders non-crossed tier note");
    assert.ok(detBelowZh.includes("80K"), "zh-CN below note shows remaining 80K before 200K");
    assert.ok(detBelowEn.includes("80K remaining before 200K 2x long-context reference line"), `unexpected en below note: ${detBelowEn}`);

    const listBelowZh = zh.listHeadroomHtml({ nativeHeadroom: hrBelow });
    assert.ok(listBelowZh.includes('<span class="hr-mini-tick-200k" style="left:39.1%"'), "list mini-track renders 200K tick");
    assert.ok(listBelowZh.includes("距 200K 2× 线余 80K"), "list tooltip appends 200K remaining note");
    assert.ok(listBelowZh.includes('<span class="hr-list-pill hr-ok">余量 392K</span>'), "existing .hr-list-pill text remains intact");

    // 2) Gemini 4 crossed >200K with multi-turn ledger + estimatedExtraUsd
    const hrCrossed = computeNativeHeadroom({
        currentTokens: 300_000,
        model: "gemini-4-carbon-xhigh",
        price: { input: 2.0, cacheRead: 0.1 },
        ledgerLines: [
            { input: 150_000, cached: 100_000, model: "gemini-4-carbon-xhigh" },
            { input: 320_000, cached: 220_000, model: "gemini-4-carbon-xhigh" }, // 100K*2 + 220K*0.1 = 0.222
            { input: 260_000, cached: 240_000, model: "gemini-4-carbon-xhigh" }, // 20K*2 + 240K*0.1 = 0.064
            { input: 180_000, cached: 160_000, model: "gemini-4-carbon-xhigh" },
        ],
    });
    const detCrossedZh = zh.detailHeadroomHtml({ nativeHeadroom: hrCrossed });
    const detCrossedEn = en.detailHeadroomHtml({ nativeHeadroom: hrCrossed });
    assert.ok(detCrossedZh.includes('class="hr-tick hr-tick-200k" style="left:39.1%"'));
    assert.ok(detCrossedZh.includes('<span class="hr-badge hr-tier-badge">&gt;200K 2× 档</span>'), "zh-CN renders >200K 2× badge");
    assert.ok(detCrossedEn.includes('<span class="hr-badge hr-tier-badge">&gt;200K 2x tier</span>'), "en renders >200K 2x badge");
    assert.ok(detCrossedZh.includes('<div class="hr-tier-note is-crossed">'), "crossed state adds is-crossed class");
    assert.ok(detCrossedZh.includes("2/4") && detCrossedZh.includes("320K") && detCrossedZh.includes("+$0.2860"));
    assert.ok(detCrossedEn.includes("2/4 turns over line, peak 320K, est. 2x surcharge +$0.2860"));

    const listCrossedZh = zh.listHeadroomHtml({ nativeHeadroom: hrCrossed });
    const listCrossedEn = en.listHeadroomHtml({ nativeHeadroom: hrCrossed });
    assert.ok(listCrossedZh.includes('<span class="hr-mini-tick-200k" style="left:39.1%"'));
    assert.ok(listCrossedZh.includes("跨线 2/4 轮") && listCrossedZh.includes("+$0.2860"));
    assert.ok(listCrossedEn.includes("2/4 turns over, est. +$0.2860"));
    assert.ok(listCrossedZh.includes('<span class="hr-list-pill hr-ok">余量 212K</span>'));

    // 3) Gemini 4 over 200K without ledger lines (currentOverThreshold === true, crossedTurns === 0)
    const hrOverNoLedger = computeNativeHeadroom({ currentTokens: 250_000, model: "gemini-4-neon" });
    const detOverZh = zh.detailHeadroomHtml({ nativeHeadroom: hrOverNoLedger });
    const listOverEn = en.listHeadroomHtml({ nativeHeadroom: hrOverNoLedger });
    assert.ok(detOverZh.includes("hr-tier-badge") && detOverZh.includes("超出 50K"));
    assert.ok(listOverEn.includes("Over 200K 2x line (+50K)"));

    // 4) Claude 840K: zero 200K tick, badge, or note
    const hrClaude = computeNativeHeadroom({ currentTokens: 650_000, model: "claude-opus-4-6" });
    const detClaude = zh.detailHeadroomHtml({ nativeHeadroom: hrClaude });
    const listClaude = zh.listHeadroomHtml({ nativeHeadroom: hrClaude });
    assert.ok(!detClaude.includes("hr-tick-200k") && !detClaude.includes("hr-tier-badge") && !detClaude.includes("hr-tier-note"));
    assert.ok(!listClaude.includes("hr-mini-tick-200k") && !listClaude.includes("200K"));

    // 5) XSS escaping for crafted payloads / translator outputs
    const xssPayload = `<img src=x onerror=alert(1)>"'&<script>evil()</script>`;
    const xssHelper = buildWave48Helper("en", {
        fmtW: () => xssPayload,
    });
    const xssDetail = xssHelper.detailHeadroomHtml({
        nativeHeadroom: {
            ...hrCrossed,
            longContextTier: {
                thresholdTokens: `${xssPayload}` as unknown as number,
                multiplier: `${xssPayload}` as unknown as number,
                currentOverThreshold: true,
                crossedTurns: 2,
                totalObservedTurns: 4,
                peakInputTokens: 320_000,
                estimatedExtraUsd: 0.286,
            },
        },
    });
    const xssList = xssHelper.listHeadroomHtml({ nativeHeadroom: hrCrossed });
    for (const html of [xssDetail, xssList]) {
        assert.ok(!html.includes("<img src=x"), "HTML output must never contain unescaped <img>");
        assert.ok(!html.includes("<script>evil()"), "HTML output must never contain unescaped <script>");
        assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"), "crafted payload must be HTML-escaped");
    }
    // Malformed threshold/multiplier strings safely fall back to numeric defaults so style="left:..." cannot be injected
    assert.ok(xssDetail.includes('style="left:39.1%"'), "crafted threshold falls back to safe numeric 39.1%");
});

test("i18n & CSS parity for Gemini 4 200K tier observation keys and styles", () => {
    const tierKeys = [
        "det.headroom_200k_tick",
        "det.headroom_200k_badge",
        "det.headroom_200k_crossed_priced",
        "det.headroom_200k_crossed",
        "det.headroom_200k_over",
        "det.headroom_200k_below",
        "ses.headroom_200k_tip_crossed_priced",
        "ses.headroom_200k_tip_crossed",
        "ses.headroom_200k_tip_over",
        "ses.headroom_200k_tip_below",
    ];
    const varsOf = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const key of tierKeys) {
        const zhVal = MESSAGES["zh-CN"][key];
        const enVal = translate("en", key);
        const enUsVal = translate("en-US", key);
        assert.ok(typeof zhVal === "string" && zhVal.length > 0, `zh-CN missing ${key}`);
        assert.ok(typeof enVal === "string" && enVal.length > 0 && enVal !== key, `en missing ${key}`);
        assert.equal(enUsVal, enVal, `en-US matches en for ${key}`);
        assert.notEqual(enVal, zhVal, `en translation for ${key} must differ from zh-CN`);
        assert.deepEqual(varsOf(enVal), varsOf(zhVal), `placeholder mismatch for ${key}`);
    }

    const w48CssIdx = WEB_STYLES.indexOf("/* Wave 4.8:");
    assert.ok(w48CssIdx > 0);
    const w48Css = WEB_STYLES.slice(w48CssIdx);
    assert.ok(!/#(?:fff|ffffff|000|000000)\b/i.test(w48Css), "Wave 4.8 CSS must stay theme-var only");
    for (const sel of [".hr-tick-200k", ".hr-mini-tick-200k", ".hr-tier-badge", ".hr-tier-note"]) {
        assert.ok(w48Css.includes(sel), `WEB_STYLES defines ${sel}`);
    }
    assert.match(w48Css, /\.hr-mini-track\s*\{[^}]*position:\s*relative/, ".hr-mini-track must be position: relative for 200K mini tick");
});

test("Gemini Helium parity: 200K tier observation, 2048 cache-block classifier, offline snapshot limits, and built-in fallback window", () => {
    for (const m of ["gemini-helium", "gemini-helium-high", "gemini-helium-xhigh", "gemini-helium-tiered-xhigh"]) {
        assert.equal(isGemini4Model(m), true, `${m} must match 2048-token implicit cache classifier`);
        assert.equal(bundledSnapshotLookup(m, "daily-cloudcode-pa.googleapis.com"), 512_000, `${m} offline snapshot context`);
        assert.equal(bundledSnapshotOutputLimit(m, "daily-cloudcode-pa.googleapis.com"), 262_144, `${m} offline snapshot output`);
        assert.equal(lookupContextLimit(m), 1_048_576, `${m} built-in context fallback`);
    }
    const heliumHeadroom = computeNativeHeadroom({
        currentTokens: 277_080,
        model: "gemini-helium-tiered-xhigh",
        ledgerLines: [
            { input: 150_000, cached: 120_000, model: "gemini-helium-tiered-xhigh" },
            { input: 277_080, cached: 240_000, model: "gemini-helium-tiered-xhigh" },
        ],
        price: { input: 1.5, cacheRead: 0.075 },
    });
    assert.equal(heliumHeadroom.tier, "512k");
    assert.equal(heliumHeadroom.longContextTier?.currentOverThreshold, true);
    assert.equal(heliumHeadroom.longContextTier?.crossedTurns, 1);
    assert.equal(heliumHeadroom.longContextTier?.totalObservedTurns, 2);
    assert.equal(heliumHeadroom.longContextTier?.peakInputTokens, 277_080);
    // extra = ((37_080 * 1.5) + (240_000 * 0.075)) / 1e6 = (55620 + 18000) / 1e6 = 0.07362 -> 0.0736
    assert.equal(heliumHeadroom.longContextTier?.estimatedExtraUsd, 0.0736);
});

test("cold SQLite sessions preserve 200K tier observation (new agg, legacy cold-blob backfill, upgrade seed, and rounded contextTokens)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-gem200k-cold-"));
    const prevSessionsDir = process.env.BILI_SESSIONS_DIR;
    const prevConfigFile = process.env.BILI_CONFIG_FILE;
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    process.env.BILI_SESSIONS_DIR = dir;
    process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
    process.env.BILI_STORAGE_UNIFIED = "full";
    setRegistryForTest({}, {
        "google/gemini-4-neon": { input: 2.0, output: 12.0, cache_read: 0.1 },
    });
    setBillingOverrides(undefined);
    _resetSessionsForTest();
    _resetDiskCacheForTest();
    let storeA: SessionStore | null = null;
    let storeB: SessionStore | null = null;
    let storeC: SessionStore | null = null;
    try {
        storeA = new SessionStore({ dir, debounceMs: 0, enabled: true });
        _setStoreForTest(storeA);

        // 1) New session populated via recordCacheSample (maintains agg.geminiLongContext incrementally)
        const sNew = getSession("gem200k-cold-new", { protocol: "google", upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com" });
        sNew.metadata.lastModel = "gemini-4-neon-xhigh";
        sNew.metadata.effectiveContextLimit = 512_000;
        const T0 = Date.parse("2026-12-19T12:00:00Z");
        recordCacheSample(sNew, { at: T0 + 1_000, input: 150_000, cached: 100_000, output: 500, protocol: "google", upstream: "https://daily-cloudcode-pa.googleapis.com" });
        recordCacheSample(sNew, { at: T0 + 2_000, input: 300_000, cached: 200_000, output: 500, protocol: "google", upstream: "https://daily-cloudcode-pa.googleapis.com" });
        recordCacheSample(sNew, { at: T0 + 3_000, input: 260_000, cached: 240_000, output: 500, protocol: "google", upstream: "https://daily-cloudcode-pa.googleapis.com" });
        sNew.stats.requests = 3;
        sNew.stats.contextTokens = 260_000;
        sNew.stats.lastUsageGradeTokens = 260_000;
        sNew.stats.lastInputTokensSource = "usage";

        // 2) Legacy pre-patch session (lines exist, agg.geminiLongContext absent) + upgrade continuity check
        const sLegacy = getSession("gem200k-cold-legacy", { protocol: "google", upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com" });
        sLegacy.metadata.lastModel = "gemini-4-neon-xhigh";
        sLegacy.metadata.effectiveContextLimit = 512_000;
        recordCacheSample(sLegacy, { at: T0 + 1_000, input: 180_000, cached: 120_000, output: 300, protocol: "google", upstream: "https://daily-cloudcode-pa.googleapis.com" });
        recordCacheSample(sLegacy, { at: T0 + 2_000, input: 320_000, cached: 220_000, output: 300, protocol: "google", upstream: "https://daily-cloudcode-pa.googleapis.com" });
        // Simulate pre-patch persisted ledger lacking agg.geminiLongContext, then one post-upgrade turn:
        delete getCacheLedger(sLegacy).agg.geminiLongContext;
        recordCacheSample(sLegacy, { at: T0 + 3_000, input: 250_000, cached: 200_000, output: 300, protocol: "google", upstream: "https://daily-cloudcode-pa.googleapis.com" });
        assert.equal(getCacheLedger(sLegacy).agg.geminiLongContext?.totalObservedTurns, 3, "upgrade turn must seed from pre-existing lines");
        assert.equal(getCacheLedger(sLegacy).agg.geminiLongContext?.crossedTurns, 2);
        assert.equal(getCacheLedger(sLegacy).agg.geminiLongContext?.peakInputTokens, 320_000);
        sLegacy.stats.requests = 3;
        sLegacy.stats.contextTokens = 250_000.3749; // legacy unrounded float in stats_json
        sLegacy.stats.lastUsageGradeTokens = 250_000;
        sLegacy.stats.lastInputTokensSource = "usage";

        await storeA.writeNow(sNew);
        await storeA.writeNow(sLegacy);
        storeA.closeQuietly();
        storeA = null;

        // Verify cold-blob split and strip agg.geminiLongContext on sLegacy directly in SQLite to simulate a pre-patch cold DB row
        const db = new DatabaseSync(path.join(dir, "index.db"));
        try {
            const blobCount = db.prepare(
                "SELECT COUNT(*) AS n FROM session_cold_blobs WHERE blob_key = 'cacheLedger.lines' AND session_id IN ('gem200k-cold-new', 'gem200k-cold-legacy')",
            ).get() as { n: number };
            assert.equal(blobCount.n, 2, "both sessions must store cacheLedger.lines in session_cold_blobs");
            db.prepare(
                "UPDATE sessions SET metadata_json = json_remove(metadata_json, '$.cacheLedger.agg.geminiLongContext') WHERE session_id = 'gem200k-cold-legacy'",
            ).run();
        } finally {
            db.close();
        }

        // Evict all live sessions so buildSessionList reads strictly cold SQLite rows
        _resetSessionsForTest();
        _resetDiskCacheForTest();
        storeB = new SessionStore({ dir, debounceMs: 0, enabled: true });
        _setStoreForTest(storeB);

        const list = await buildSessionList();
        const rowNew = list.find((r) => r.id === "gem200k-cold-new");
        const rowLegacy = list.find((r) => r.id === "gem200k-cold-legacy");
        assert.ok(rowNew && rowNew.live === false, "new session row must be cold");
        assert.ok(rowLegacy && rowLegacy.live === false, "legacy session row must be cold");
        assert.deepEqual(rowNew.nativeHeadroom?.longContextTier, {
            thresholdTokens: 200_000,
            multiplier: 2,
            currentOverThreshold: true,
            crossedTurns: 2,
            totalObservedTurns: 3,
            peakInputTokens: 300_000,
            estimatedExtraUsd: 0.284,
        });
        // Legacy cold row: crossed turns are (320K, 220K cached => 100K*2 + 220K*0.1 = 0.222) + (250K, 200K cached => 50K*2 + 200K*0.1 = 0.12) = 0.342
        assert.deepEqual(rowLegacy.nativeHeadroom?.longContextTier, {
            thresholdTokens: 200_000,
            multiplier: 2,
            currentOverThreshold: true,
            crossedTurns: 2,
            totalObservedTurns: 3,
            peakInputTokens: 320_000,
            estimatedExtraUsd: 0.342,
        });
        assert.equal(rowLegacy.contextTokens, 250_000, "cold summary rounds legacy float contextTokens to integer");

        // Detail matches list row for both cold sessions
        const detNew = await buildSessionDetail("gem200k-cold-new");
        const detLegacy = await buildSessionDetail("gem200k-cold-legacy");
        assert.deepEqual(detNew?.nativeHeadroom?.longContextTier, rowNew.nativeHeadroom?.longContextTier);
        assert.deepEqual(detLegacy?.nativeHeadroom?.longContextTier, rowLegacy.nativeHeadroom?.longContextTier);

        storeB.closeQuietly();
        storeB = null;
        storeC = new SessionStore({ enabled: false });
        _setStoreForTest(storeC);
    } finally {
        storeA?.closeQuietly();
        storeB?.closeQuietly();
        storeC?.closeQuietly();
        setBillingOverrides(undefined);
        _resetSessionsForTest();
        _setStoreForTest(new SessionStore({ enabled: false }));
        _resetDiskCacheForTest();
        if (prevSessionsDir === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = prevSessionsDir;
        if (prevConfigFile === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevConfigFile;
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        rmrf(dir);
    }
});
