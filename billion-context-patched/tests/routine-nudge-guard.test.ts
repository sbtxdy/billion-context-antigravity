import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type http from "node:http";
import path from "node:path";
import { applyRetrieve, createCore, createInitialState, defaultConfig, defaultPrompts, isStoredPlaceholderText, validateConfig, type CoreMessage } from "acp-kernel";
import { applyCompressSettings, mergeCompress, resolveRequestConfig } from "../src/compress-settings.ts";
import { loadOptions, parseCompressSettings, parseRouteEntry, resolveModelEntryOnRoute, type CompressSettings, type ProviderRoutes } from "../src/config.ts";
import { emergencyNudgeArmed, emergencyNudgeForConfig } from "../src/server/budget.ts";
import { prepareGoogle } from "../src/server/prepare-google.ts";
import { type ProxyOptions } from "../src/server.ts";
import { diagNudge } from "../src/server/token-estimate.ts";
import { _resetSessionsForTest, createSession, getSession, type Session } from "../src/session.ts";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import { contentStoreOf, storeEffectiveCcr } from "../src/ccr-store.ts";
import { CALIBRATION_PROVENANCE_TEXT_ONLY } from "../src/util.ts";

function makeHistory(count: number, charsEach: number): CoreMessage[] {
    const out: CoreMessage[] = [];
    for (let i = 0; i < count; i++) {
        out.push({
            id: `m-${i + 1}`,
            role: i % 2 === 0 ? "user" : "assistant",
            contentType: "text",
            text: `turn-${i + 1} ` + "x".repeat(charsEach),
        });
    }
    return out;
}

test("AC-3: parseCompressSettings validates nudgeMinUsage and nudgeIgnoredBackoff and rejects invalid values", () => {
    assert.deepEqual(parseCompressSettings({ nudgeMinUsage: "35%", nudgeIgnoredBackoff: 2 }), {
        nudgeMinUsage: "35%",
        nudgeIgnoredBackoff: 2,
    });
    assert.deepEqual(parseCompressSettings({ nudgeMinUsage: 0.35, nudgeIgnoredBackoff: 1.5 }), {
        nudgeMinUsage: 0.35,
        nudgeIgnoredBackoff: 1.5,
    });
    // Explicit disable values 0 / "0%" and 1 must be accepted
    assert.deepEqual(parseCompressSettings({ nudgeMinUsage: 0, nudgeIgnoredBackoff: 1 }), {
        nudgeMinUsage: 0,
        nudgeIgnoredBackoff: 1,
    });
    assert.deepEqual(parseCompressSettings({ nudgeMinUsage: "0%" }), { nudgeMinUsage: "0%" });
    assert.deepEqual(parseCompressSettings({ nudgeMinUsage: "100%" }), { nudgeMinUsage: "100%" });

    // Invalid nudgeMinUsage values rejected
    for (const bad of [-0.1, 1.01, Number.NaN, "150%", "-5%", "35", true, null]) {
        assert.equal(parseCompressSettings({ nudgeMinUsage: bad }), undefined, `should reject nudgeMinUsage=${String(bad)}`);
    }
    // Invalid nudgeIgnoredBackoff values rejected
    for (const bad of [0, 0.5, -2, Number.NaN, Number.POSITIVE_INFINITY, "2", false, null]) {
        assert.equal(parseCompressSettings({ nudgeIgnoredBackoff: bad }), undefined, `should reject nudgeIgnoredBackoff=${String(bad)}`);
    }
});

test("AC-3: mergeCompress and applyCompressSettings enforce deepest-wins and explicit 0/0%/1 disable", () => {
    const mergedOverride = mergeCompress(
        { nudgeMinUsage: "30%", nudgeIgnoredBackoff: 3 },
        { nudgeMinUsage: "35%", nudgeIgnoredBackoff: 2 },
        { nudgeMinUsage: "0%", nudgeIgnoredBackoff: 1 },
    );
    assert.equal(mergedOverride.nudgeMinUsage, "0%");
    assert.equal(mergedOverride.nudgeIgnoredBackoff, 1);

    const appliedDisabled = applyCompressSettings(defaultConfig(1_000_000), 1_000_000, mergedOverride);
    assert.equal(appliedDisabled.nudge.minRoutineUsagePct, 0);
    assert.equal(appliedDisabled.nudge.ignoredGrowthBackoffMultiplier, 1);
    assert.deepEqual(validateConfig(appliedDisabled), []);

    const mergedNumericZero = mergeCompress(
        { nudgeMinUsage: 0.35, nudgeIgnoredBackoff: 2 },
        undefined,
        { nudgeMinUsage: 0 },
    );
    assert.equal(mergedNumericZero.nudgeMinUsage, 0);
    assert.equal(mergedNumericZero.nudgeIgnoredBackoff, 2);

    const appliedNumericZero = applyCompressSettings(defaultConfig(1_000_000), 1_000_000, mergedNumericZero);
    assert.equal(appliedNumericZero.nudge.minRoutineUsagePct, 0);
    assert.equal(appliedNumericZero.nudge.ignoredGrowthBackoffMultiplier, 2);
    assert.deepEqual(validateConfig(appliedNumericZero), []);
});

test("AC-3: bili-antigravity.json Google preset applies 512k Gemini and 840k Claude routine guards and batchPrune thresholds", () => {
    const rawJson = JSON.parse(
        readFileSync(path.resolve(import.meta.dirname, "../../bili-antigravity.json"), "utf8"),
    ) as {
        compress: Record<string, unknown>;
        providers: Record<string, { compress?: Record<string, unknown>; models?: Record<string, { context?: number; compress?: Record<string, unknown> }> }>;
    };

    const globalParsed = parseCompressSettings(rawJson.compress);
    const providerEntry = rawJson.providers["https://daily-cloudcode-pa.googleapis.com"];
    const providerRaw = providerEntry?.compress;
    assert.ok(globalParsed && providerRaw);
    const providerParsed = parseCompressSettings(providerRaw);
    assert.ok(providerParsed, "Antigravity provider compress settings must parse cleanly");

    const merged: CompressSettings = mergeCompress(globalParsed, providerParsed, undefined);
    assert.equal(merged.modelContextLimit, 512_000);
    assert.equal(merged.maxContextLimit, "78%");
    assert.equal(merged.emergencyThresholdPercent, "92%");
    assert.equal(merged.nudgeMinUsage, "54%");
    assert.equal(merged.nudgeIgnoredBackoff, 2);
    assert.equal(merged.nudgeGrowthTokens, 110_000);
    assert.equal(merged.tierNudgeTokens?.t1, 140_000);
    assert.equal(merged.batchPrune?.snipTriggerRatio, 0.89);
    assert.equal(merged.batchPrune?.snipTargetRatio, 0.78);

    const limit = 512_000;
    const kernelCfg = applyCompressSettings(defaultConfig(limit), limit, merged);
    assert.deepEqual(validateConfig(kernelCfg), []);
    assert.equal(kernelCfg.modelContextLimit, 512_000);
    assert.equal(kernelCfg.nudge.minRoutineUsagePct, 0.54);
    assert.equal(kernelCfg.nudge.ignoredGrowthBackoffMultiplier, 2);
    assert.equal(kernelCfg.nudge.growthFloor, 110_000);
    assert.equal(kernelCfg.nudge.tierGrowthTokens?.t1, 140_000);
    assert.equal(kernelCfg.nudge.maxContextLimitPct, 0.78);
    assert.equal(kernelCfg.nudge.emergencyThresholdPct, 0.92);

    // Claude 840k model-level override merges cleanly via Wave 3A glob inheritance while inheriting provider guardrails
    const parsedRoute = parseRouteEntry(providerEntry);
    assert.ok(parsedRoute, "Antigravity provider route must parse cleanly");
    const claudeResolved = resolveModelEntryOnRoute(parsedRoute, "claude-opus-5-5-high");
    assert.equal(claudeResolved.declaredName, "claude-*");
    assert.equal(claudeResolved.viaNormalization, true);
    assert.equal(claudeResolved.entry?.context, 840_000);
    assert.equal(claudeResolved.entry?.output, 128_000);
    const claudeModelParsed = claudeResolved.entry?.compress;
    assert.ok(claudeModelParsed);
    const claudeMerged = mergeCompress(globalParsed, providerParsed, claudeModelParsed);
    const claudeCfg = applyCompressSettings(defaultConfig(840_000), 840_000, claudeMerged);
    assert.deepEqual(validateConfig(claudeCfg), []);
    assert.equal(claudeCfg.modelContextLimit, 840_000);
    assert.equal(claudeCfg.nudge.minRoutineUsagePct, 0.56);
    assert.equal(claudeCfg.nudge.ignoredGrowthBackoffMultiplier, 2);
    assert.equal(claudeCfg.nudge.growthFloor, 130_000);
    assert.equal(claudeCfg.nudge.tierGrowthTokens?.t1, 180_000);
    assert.equal(claudeCfg.nudge.maxContextLimitPct, 0.72);
    assert.equal(claudeCfg.nudge.emergencyThresholdPct, 0.90);
    assert.equal(claudeCfg.batchPrune?.idleColdMinutes, 10);
    assert.equal(claudeCfg.batchPrune?.snipTriggerRatio, 0.86);
    assert.equal(claudeCfg.batchPrune?.snipTargetRatio, 0.76);

    // Layered glob overrides: claude-sonnet-* inherits claude-* 840k compress block + overrides output to 64k;
    // gemini-4-hydrogen* inherits gemini-4-* 512k/262k + sets nudgeMinUsage="60%".
    const sonnetResolved = resolveModelEntryOnRoute(parsedRoute, "claude-sonnet-4-6-thinking");
    assert.equal(sonnetResolved.declaredName, "claude-sonnet-*");
    assert.equal(sonnetResolved.viaNormalization, true);
    assert.equal(sonnetResolved.entry?.context, 840_000);
    assert.equal(sonnetResolved.entry?.output, 64_000);
    assert.equal(sonnetResolved.entry?.compress?.modelContextLimit, 840_000);

    const hydrogenResolved = resolveModelEntryOnRoute(parsedRoute, "gemini-4-hydrogen-tiered-xhigh");
    assert.equal(hydrogenResolved.declaredName, "gemini-4-hydrogen*");
    assert.equal(hydrogenResolved.viaNormalization, true);
    assert.equal(hydrogenResolved.entry?.context, 512_000);
    assert.equal(hydrogenResolved.entry?.output, 262_144);
    assert.equal(hydrogenResolved.entry?.compress?.nudgeMinUsage, "60%");

    // End-to-end Google 512k preset trajectory: 50% held -> 56% fires once -> 61% backed off (floor 99K) -> 79% OVER-LIMIT fires
    const core = createCore();
    const messages = makeHistory(24, 54_000); // ~270K+ pending (>140K t1 bar)
    const initState = createInitialState();
    initState.nudge.lastPerMessageNudgeTokens = 30_000;

    const at50 = core.processTurn({
        messages,
        state: initState,
        config: kernelCfg,
        tokenCount: Math.round(limit * 0.50),
        tokenCountSource: "usage",
    });
    assert.equal(at50.nudge?.shouldInject, false, "50% must be held below 54% routine floor");

    const at56 = core.processTurn({
        messages,
        state: at50.state,
        config: kernelCfg,
        tokenCount: Math.round(limit * 0.56),
        tokenCountSource: "usage",
    });
    assert.equal(at56.nudge?.shouldInject, true, "56% with >=140K pending must inject gentle T1 once");
    assert.equal(at56.nudge?.tier, 1);

    // Model ignores gentle T1 at 56% (286.7K): 61% (312.3K, +25.6K < backoff floor 99K) stays silent
    const at61 = core.processTurn({
        messages,
        state: at56.state,
        config: kernelCfg,
        tokenCount: Math.round(limit * 0.61),
        tokenCountSource: "usage",
    });
    assert.equal(at61.nudge?.shouldInject, false, "61% after ignored 56% nudge must not re-fire before 78%");
    assert.equal(at61.nudge?.breakdown.growthFloor, 99_000);

    // Crossing 78% immediately fires OVER-LIMIT
    const at79 = core.processTurn({
        messages,
        state: at61.state,
        config: kernelCfg,
        tokenCount: Math.round(limit * 0.79),
        tokenCountSource: "usage",
    });
    assert.equal(at79.nudge?.shouldInject, true, "79% must bypass routine guard/backoff and fire OVER-LIMIT");
    assert.match(at79.nudge?.reason ?? "", /^OVER-LIMIT/);
});

test("Review P1-1: emergencyNudge and emergencyNudgeArmed respect routineUsageHeld and ignoredBackoff below maxContextLimitPct", () => {
    const core = createCore();
    const messages = makeHistory(24, 52_000);
    const limit = 1_000_000;

    // Case A: maxContextLimitPct=0.75 (escalation=0.70), minRoutineUsagePct=0.72, usage=0.71
    // Kernel holds routine nudge below 72%; host emergency escalation must NOT bypass it.
    const cfgHeld = applyCompressSettings(defaultConfig(limit), limit, {
        maxContextLimit: "75%",
        emergencyThresholdPercent: "95%",
        nudgeMinUsage: "72%",
        nudgeGrowthTokens: 180_000,
        tierNudgeTokens: { t1: 220_000 },
    });
    const initA = createInitialState();
    initA.nudge.lastPerMessageNudgeTokens = 30_000;
    const turnHeld = core.processTurn({
        messages,
        state: initA,
        config: cfgHeld,
        tokenCount: 710_000,
        tokenCountSource: "usage",
    });
    assert.equal(turnHeld.nudge?.shouldInject, false);
    assert.equal(turnHeld.nudge?.breakdown.routineUsageHeld, 1);

    const sessA = createSession(`p1-1-held-${Date.now()}`);
    assert.equal(emergencyNudgeForConfig(turnHeld.nudge, cfgHeld), false);
    assert.equal(
        emergencyNudgeArmed(sessA, turnHeld.nudge, cfgHeld.compress.minCompressRange, 710_000, cfgHeld.nudge.growthFloor, cfgHeld.nudge.maxContextLimitPct),
        false,
    );

    // Case B: maxContextLimitPct=0.75 (escalation=0.70), minRoutineUsagePct=0.60, backoff=2
    // Turn 1 fires at 66% -> ignored -> Turn 2 at 71% (+50K < backed-off 162K) must NOT arm INJECT-ESC.
    const cfgBackoff = applyCompressSettings(defaultConfig(limit), limit, {
        maxContextLimit: "75%",
        emergencyThresholdPercent: "95%",
        nudgeMinUsage: "60%",
        nudgeIgnoredBackoff: 2,
        nudgeGrowthTokens: 180_000,
        tierNudgeTokens: { t1: 220_000 },
    });
    const initB = createInitialState();
    initB.nudge.lastPerMessageNudgeTokens = 30_000;
    const t1 = core.processTurn({
        messages,
        state: initB,
        config: cfgBackoff,
        tokenCount: 660_000,
        tokenCountSource: "usage",
    });
    assert.equal(t1.nudge?.shouldInject, true);

    const t2 = core.processTurn({
        messages,
        state: t1.state,
        config: cfgBackoff,
        tokenCount: 710_000,
        tokenCountSource: "usage",
    });
    assert.equal(t2.nudge?.shouldInject, false);
    assert.equal(t2.nudge?.breakdown.ignoredBackoff, 2);

    const sessB = createSession(`p1-1-backoff-${Date.now()}`);
    assert.equal(emergencyNudgeForConfig(t2.nudge, cfgBackoff), false);
    assert.equal(
        emergencyNudgeArmed(sessB, t2.nudge, cfgBackoff.compress.minCompressRange, 710_000, cfgBackoff.nudge.growthFloor, cfgBackoff.nudge.maxContextLimitPct),
        false,
    );
});

test("Review P1-2: parseRouteEntry rejects invalid provider/model compress and resolveRequestConfig cascades cleanly", () => {
    assert.throws(
        () => parseRouteEntry({ compress: { nudgeMinUsage: "150%" } }),
        /invalid compress settings/,
    );
    assert.throws(
        () => parseRouteEntry({ compress: { nudgeIgnoredBackoff: 0.5 } }),
        /invalid compress settings/,
    );
    assert.throws(
        () => parseRouteEntry({ models: { "m-bad": { compress: { nudgeMinUsage: -0.1 } } } }),
        /invalid compress settings on model "m-bad"/,
    );
    assert.throws(
        () => parseRouteEntry({ models: { "m-bad2": { compress: { nudgeIgnoredBackoff: 0 } } } }),
        /invalid compress settings on model "m-bad2"/,
    );

    const route = parseRouteEntry({
        compress: { nudgeMinUsage: "35%", nudgeIgnoredBackoff: 2 },
        models: {
            "m-disable": { compress: { nudgeMinUsage: "0%", nudgeIgnoredBackoff: 1 } },
        },
    });
    assert.ok(route);
    const routes: ProviderRoutes = { "https://example.test": route };

    const providerResolved = resolveRequestConfig(
        defaultConfig(1_000_000),
        routes,
        "https://example.test/v1",
        "m-default",
        1_000_000,
        { nudgeMinUsage: "30%", nudgeIgnoredBackoff: 3 },
    );
    assert.equal(providerResolved.nudge.minRoutineUsagePct, 0.35);
    assert.equal(providerResolved.nudge.ignoredGrowthBackoffMultiplier, 2);

    const modelDisabled = resolveRequestConfig(
        defaultConfig(1_000_000),
        routes,
        "https://example.test/v1",
        "m-disable",
        1_000_000,
        { nudgeMinUsage: "30%", nudgeIgnoredBackoff: 3 },
    );
    assert.equal(modelDisabled.nudge.minRoutineUsagePct, 0);
    assert.equal(modelDisabled.nudge.ignoredGrowthBackoffMultiplier, 1);
    assert.deepEqual(validateConfig(modelDisabled), []);
});

test("Review P1-3: prepareGoogle rolls back lastNudgeShownTokens when host suppresses nudge delivery", async () => {
    const core = createCore();
    const limit = 1_000_000;
    const cfg = applyCompressSettings(defaultConfig(limit), limit, {
        maxContextLimit: "40%",
        emergencyThresholdPercent: "46%",
        nudgeMinUsage: "35%",
        nudgeIgnoredBackoff: 2,
        nudgeGrowthTokens: 180_000,
        tierNudgeTokens: { t1: 220_000 },
    });
    const session: Session = createSession(`p1-3-suppressed-${Date.now()}`);
    session.state.nudge.lastPerMessageNudgeTokens = 30_000;
    session.stats.lastInputTokens = 360_000;
    session.stats.lastInputTokensSource = "usage";

    const contents = makeHistory(24, 52_000).map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.text ?? "" }],
    }));

    const opts = {
        port: 0,
        host: "127.0.0.1",
        upstream: "https://daily-cloudcode-pa.googleapis.com",
        routes: {},
        compress: { injectTool: true, injectNudge: false },
    } as unknown as ProxyOptions;
    const req = { headers: {} } as http.IncomingMessage;

    const prepared = await prepareGoogle(
        { contents },
        opts,
        core,
        cfg,
        defaultPrompts,
        {},
        () => {},
        session,
        false,
        limit,
        "gemini-4-neon-xhigh",
        true,
        false,
        "https://daily-cloudcode-pa.googleapis.com",
        req,
    );

    assert.equal(prepared.nudge?.shouldInject, true, "kernel armed the nudge");
    assert.equal(prepared.nudgeOutcome, undefined, "host suppressed injection because injectNudge=false");
    assert.equal(
        session.state.nudge.lastNudgeShownTokens,
        0,
        "suppressed nudge must roll back lastNudgeShownTokens so ignoredGrowthBackoffMultiplier does not falsely arm",
    );
});

test("AC-22: prepareGoogle replays 1f3cf632 read_file burst on 512k window with calibrated delta projection, pendingT1 scaling, lossless read_file snip before truncate, and zero double-count after fold/rebase", async () => {
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    try {
        const core = createCore();
        const limit = 524_288;
        const ccrCfg = {
            enabled: true,
            minToolTokens: 4_000,
            exemptErrors: true,
            excludeTools: ["read_file"],
        };
        const cfg = applyCompressSettings(defaultConfig(limit), limit, {
            maxContextLimit: "55%",
            emergencyThresholdPercent: "75%",
            nudgeMinUsage: "42%",
            nudgeIgnoredBackoff: 2,
            nudgeGrowthTokens: 100_000,
            tierNudgeTokens: { t1: 150_000 },
            ccr: ccrCfg,
            batchPrune: {
                enabled: true,
                dedupReads: false,
                purgeErrorInputs: false,
                shedOldMedia: false,
                idleColdMinutes: 0,
                snipEnabled: true,
                snipTriggerRatio: 0.66,
                snipTargetRatio: 0.48,
                snipKeepRecentMessages: 2,
                snipMinToolTokens: 250,
                minSavingsTokens: 8_000,
                minCooldownTurns: 8,
            },
        });
        const origin = "https://daily-cloudcode-pa.googleapis.com";
        const model = "gemini-4-neon-xhigh";
        const opts = {
            ...loadOptions({}),
            port: 0,
            host: "127.0.0.1",
            upstream: origin,
            routes: {},
            compress: { injectTool: true, injectNudge: true, ccr: ccrCfg },
        } as unknown as ProxyOptions;
        const req = { headers: {} } as http.IncomingMessage;

        const makeReadTurn = (idx: number, chars: number) => [
            { role: "model", parts: [{ functionCall: { id: `rf_${idx}`, name: "read_file", args: { Path: `src/f${idx}.ts` } } }] },
            { role: "user", parts: [{ functionResponse: { id: `rf_${idx}`, name: "read_file", response: { output: `file-${idx}\n` + "a".repeat(chars) } } }] },
        ];

        // 1. 1f3cf632 burst: Turn 1 usage=200K (<42%), Turn 2 arrives with ~62K raw new read_file output -> k=1.44 projects ~89K delta -> ~289K (>=55%) fires OVER-LIMIT same turn!
        {
            const s1 = getSession(`ac22-burst-${Date.now()}`);
            storeEffectiveCcr(s1, ccrCfg);
            s1.state.nudge.lastPerMessageNudgeTokens = 30_000;
            const turn1Contents = [
                { role: "user", parts: [{ text: "Audit UI motion files" }] },
                ...makeReadTurn(1, 200_000),
                ...makeReadTurn(2, 200_000),
                ...makeReadTurn(3, 120_000),
                { role: "model", parts: [{ text: "Read initial batch." }] },
                { role: "user", parts: [{ text: "Continue." }] },
            ];
            await prepareGoogle(
                { contents: structuredClone(turn1Contents) },
                opts, core, cfg, defaultPrompts, {}, () => {}, s1, false, limit, model, true, false, origin, req,
            );
            s1.stats.lastInputTokens = 200_000;
            s1.stats.lastInputTokensSource = "usage";
            s1.stats.calibratedEstimate = 1.44;
            s1.stats.calibratedEstimateProvenance = CALIBRATION_PROVENANCE_TEXT_ONLY;
            s1.stats.calibratedEstimateModel = model;
            s1.stats.calibratedEstimateOrigin = origin;

            const turn2Contents = [
                ...turn1Contents,
                ...makeReadTurn(4, 125_000),
                ...makeReadTurn(5, 125_000),
            ];
            const p2 = await prepareGoogle(
                { contents: turn2Contents },
                opts, core, cfg, defaultPrompts, {}, () => {}, s1, false, limit, model, true, false, origin, req,
            );
            assert.equal(s1.stats.contextTokens, 200_000, "session.stats.contextTokens must preserve settled usage anchor for 503 rollback parity");
            assert.equal(s1.stats.lastInputTokens, 200_000, "billed lastInputTokens must stay untouched");
            assert.ok((p2.nudge?.breakdown.projectedInboundDelta ?? 0) > 80_000, "inbound delta projection must measure calibrated new read_file burst");
            assert.ok((p2.nudge?.contextUsage ?? 0) > 0.55, "effective contextUsage must cross 55% in the same turn");
            assert.equal(p2.nudge?.shouldInject, true, "same-turn burst must inject without 1-turn lag");
            assert.match(p2.nudge?.reason ?? "", /^OVER-LIMIT/);
        }

        // 2. 3be8ca2a calibration: raw pendingT1 ~120K (<150K) with k=1.44 (~173K >= 150K) fires T1 while preserving raw lastT1FirePending
        {
            const s2 = getSession(`ac22-scale-${Date.now()}`);
            storeEffectiveCcr(s2, ccrCfg);
            s2.state.nudge.lastPerMessageNudgeTokens = 30_000;
            const hist = [
                { role: "user", parts: [{ text: "start" }] },
                ...makeReadTurn(1, 160_000),
                ...makeReadTurn(2, 160_000),
                ...makeReadTurn(3, 160_000),
                { role: "model", parts: [{ text: "tail model" }] },
                { role: "user", parts: [{ text: "tail user" }] },
            ];
            await prepareGoogle(
                { contents: structuredClone(hist) },
                opts, core, cfg, defaultPrompts, {}, () => {}, s2, false, limit, model, true, false, origin, req,
            );
            s2.state.nudge.lastPerMessageNudgeTokens = 30_000;
            s2.state.nudge.lastNudgeShownTokens = 0;
            s2.stats.lastInputTokens = 230_000;
            s2.stats.lastInputTokensSource = "usage";
            s2.stats.calibratedEstimate = 1.44;
            s2.stats.calibratedEstimateProvenance = CALIBRATION_PROVENANCE_TEXT_ONLY;
            s2.stats.calibratedEstimateModel = model;
            s2.stats.calibratedEstimateOrigin = origin;

            const pScale = await prepareGoogle(
                { contents: structuredClone(hist) },
                opts, core, cfg, defaultPrompts, {}, () => {}, s2, false, limit, model, true, false, origin, req,
            );
            assert.equal(pScale.nudge?.shouldInject, true, "calibrated pendingT1 >= 150K must trigger T1");
            assert.equal(pScale.nudge?.tier, 1);
            assert.ok((pScale.nudge?.breakdown.pendingT1 ?? 0) < 150_000, "raw pendingT1 remains unscaled");
            assert.equal(s2.state.nudge.lastT1FirePending, pScale.nudge?.breakdown.pendingT1);
        }

        // 3. Pure read_file high-water (>=66%, burst across 75%) triggers lossless emergency-snip BEFORE lossy emergency-truncate
        {
            const s3 = getSession(`ac22-snip-${Date.now()}`);
            storeEffectiveCcr(s3, ccrCfg);
            s3.state.nudge.lastPerMessageNudgeTokens = 30_000;
            const old1 = "old1\n" + "b".repeat(240_000); // ~60K tok
            const old2 = "old2\n" + "c".repeat(240_000); // ~60K tok
            const t1 = [
                { role: "user", parts: [{ text: "start" }] },
                { role: "model", parts: [{ functionCall: { id: "rf_1", name: "read_file", args: { Path: "src/old1.ts" } } }] },
                { role: "user", parts: [{ functionResponse: { id: "rf_1", name: "read_file", response: { output: old1 } } }] },
                { role: "model", parts: [{ functionCall: { id: "rf_2", name: "read_file", args: { Path: "src/old2.ts" } } }] },
                { role: "user", parts: [{ functionResponse: { id: "rf_2", name: "read_file", response: { output: old2 } } }] },
                { role: "model", parts: [{ text: "analysis" }] },
                { role: "user", parts: [{ text: "next" }] },
            ];
            await prepareGoogle(
                { contents: structuredClone(t1) },
                opts, core, cfg, defaultPrompts, {}, () => {}, s3, false, limit, model, true, false, origin, req,
            );
            s3.stats.lastInputTokens = 355_000; // 67.7% >= 66%
            s3.stats.lastInputTokensSource = "usage";
            s3.stats.calibratedEstimate = 1.44;
            s3.stats.calibratedEstimateProvenance = CALIBRATION_PROVENANCE_TEXT_ONLY;
            s3.stats.calibratedEstimateModel = model;
            s3.stats.calibratedEstimateOrigin = origin;

            // Burst +45K crosses 75% (393K) -> lossless snip sheds old1+old2 (~120K) down to ~280K (<75%), avoiding lossy truncate!
            const t2 = [
                ...t1,
                ...makeReadTurn(3, 125_000),
            ];
            const pSnip = await prepareGoogle(
                { contents: t2 },
                opts, core, cfg, defaultPrompts, {}, () => {}, s3, false, limit, model, true, false, origin, req,
            );
            const bp = s3.metadata.batchPrune as { committed?: Record<string, { kind: string }> };
            const snipEntries = Object.entries(bp.committed ?? {}).filter(([, v]) => v.kind === "emergency-snip");
            assert.equal(snipEntries.length, 2, "both old read_file results must be losslessly snipped into CCR");
            assert.equal(s3.state.emergencyTruncateLatch, undefined, "lossless snip must keep emergency-truncate from clipping");
            assert.equal(
                pSnip.processedMessages.filter((m) => typeof m.text === "string" && isStoredPlaceholderText(m.text)).length,
                2,
            );
            const store = contentStoreOf(s3);
            const ref1 = s3.state.messageRefs.byRaw[snipEntries[0]![0]]!;
            const ret1 = applyRetrieve({ store, ref: ref1 });
            assert.equal(ret1.ok && ret1.text, old1);
        }

        // 3b. Cooldown active during [75%, 92%) burst with ~40K archivable (< 15% of 360K = 54K):
        //     without hardCliffRatio=0.75 cooldown would block snip and fall into emergency-truncate; aligned hardCliffRatio rescues losslessly!
        {
            const s3b = getSession(`ac22-snip-cooldown-${Date.now()}`);
            storeEffectiveCcr(s3b, ccrCfg);
            s3b.state.nudge.lastPerMessageNudgeTokens = 30_000;
            const oldCool = "old-cool\n" + "b".repeat(160_000); // ~40K tok < 15% of 360K (54K)
            const t1 = [
                { role: "user", parts: [{ text: "start" }] },
                { role: "model", parts: [{ functionCall: { id: "rf_1", name: "read_file", args: { Path: "src/cool.ts" } } }] },
                { role: "user", parts: [{ functionResponse: { id: "rf_1", name: "read_file", response: { output: oldCool } } }] },
                { role: "model", parts: [{ text: "analysis" }] },
                { role: "user", parts: [{ text: "next" }] },
            ];
            await prepareGoogle(
                { contents: structuredClone(t1) },
                opts, core, cfg, defaultPrompts, {}, () => {}, s3b, false, limit, model, true, false, origin, req,
            );
            s3b.metadata.batchPrune = {
                turnCounter: 4,
                lastCommitTurn: 4,
                lastSnipTurn: 4,
                commits: 1,
                totalSavedTokens: 50_000,
                committed: {},
            };
            s3b.stats.lastInputTokens = 360_000;
            s3b.stats.lastInputTokensSource = "usage";
            s3b.stats.calibratedEstimate = 1.44;
            s3b.stats.calibratedEstimateProvenance = CALIBRATION_PROVENANCE_TEXT_ONLY;
            s3b.stats.calibratedEstimateModel = model;
            s3b.stats.calibratedEstimateOrigin = origin;

            const pCool = await prepareGoogle(
                { contents: [...t1, ...makeReadTurn(3, 125_000)] },
                opts, core, cfg, defaultPrompts, {}, () => {}, s3b, false, limit, model, true, false, origin, req,
            );
            const bpCool = s3b.metadata.batchPrune as { committed?: Record<string, { kind: string }> };
            assert.equal(Object.values(bpCool.committed ?? {}).filter((v) => v.kind === "emergency-snip").length, 1, "hardCliffRatio=0.75 must override snip cooldown when savings < 15%");
            assert.equal(s3b.state.emergencyTruncateLatch, undefined, "lossless snip during cooldown prevents lossy truncate at 76%");
            assert.equal(pCool.processedMessages.filter((m) => typeof m.text === "string" && isStoredPlaceholderText(m.text)).length, 1);
        }

        // 4. Independent guardrails: compressCreditTokens > 0, pendingFoldUsage, mismatched model, mismatched origin
        {
            const t1 = [
                { role: "user", parts: [{ text: "start" }] },
                ...makeReadTurn(1, 240_000),
                ...makeReadTurn(2, 240_000),
                ...makeReadTurn(3, 160_000),
                { role: "model", parts: [{ text: "ok" }] },
                { role: "user", parts: [{ text: "next" }] },
            ];
            const setupGuardSession = async (tag: string, patchStats: (s: Session) => void) => {
                const s = getSession(`ac22-guard-${tag}-${Date.now()}`);
                storeEffectiveCcr(s, ccrCfg);
                s.state.nudge.lastPerMessageNudgeTokens = 30_000;
                await prepareGoogle(
                    { contents: structuredClone(t1) },
                    opts, core, cfg, defaultPrompts, {}, () => {}, s, false, limit, model, true, false, origin, req,
                );
                s.state.nudge.lastPerMessageNudgeTokens = 30_000;
                s.state.nudge.lastNudgeShownTokens = 0;
                s.stats.lastInputTokens = 230_000;
                s.stats.lastInputTokensSource = "usage";
                s.stats.calibratedEstimate = 1.44;
                s.stats.calibratedEstimateProvenance = CALIBRATION_PROVENANCE_TEXT_ONLY;
                s.stats.calibratedEstimateModel = model;
                s.stats.calibratedEstimateOrigin = origin;
                patchStats(s);
                return prepareGoogle(
                    { contents: [...t1, ...makeReadTurn(4, 120_000)] },
                    opts, core, cfg, defaultPrompts, {}, () => {}, s, false, limit, model, true, false, origin, req,
                );
            };

            const pCredit = await setupGuardSession("credit", (s) => { s.stats.compressCreditTokens = 50_000; });
            assert.equal(pCredit.nudge?.breakdown.projectedInboundDelta, undefined, "compressCreditTokens > 0 alone must disable inbound delta projection");

            const pFold = await setupGuardSession("fold", (s) => { s.stats.pendingFoldUsage = true; });
            assert.equal(pFold.nudge?.breakdown.projectedInboundDelta, undefined, "pendingFoldUsage alone must disable inbound delta projection");

            const pBadModel = await setupGuardSession("model", (s) => { s.stats.calibratedEstimateModel = "claude-opus-4-6"; });
            assert.equal(pBadModel.nudge?.breakdown.pendingTokenScale, undefined, "mismatched calibratedEstimateModel alone must disable pendingTokenScale");

            const pBadOrigin = await setupGuardSession("origin", (s) => { s.stats.calibratedEstimateOrigin = "https://other.googleapis.com"; });
            assert.equal(pBadOrigin.nudge?.breakdown.pendingTokenScale, undefined, "mismatched calibratedEstimateOrigin alone must disable pendingTokenScale");
        }
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

test("diagNudge prints configured tier1Threshold and pendingT1Calibrated when present", () => {
    const lineCustom = diagNudge(
        {
            nudge: {
                shouldInject: false,
                reason: "max compressible 163339 < threshold 240000",
                contextUsage: 0.65,
                tier: null,
                breakdown: {
                    growth: 295_833,
                    growthFloor: 81_000,
                    growthReference: 39_395,
                    nudgeGrowthTokens: 180_000,
                    tier1Threshold: 240_000,
                    pendingT1: 163_339,
                },
            },
        },
        "sess-diag-1",
        342_787,
        524_288,
        "gemini-4-neon-xhigh",
        false,
    );
    assert.ok(lineCustom.includes("interval=180000"), `expected interval=180000, got: ${lineCustom}`);
    assert.ok(lineCustom.includes("pendingT1=163339/240000"), `expected pendingT1=163339/240000, got: ${lineCustom}`);

    const lineCal = diagNudge(
        {
            nudge: {
                shouldInject: true,
                reason: "T1 mass ready",
                contextUsage: 0.62,
                tier: 1,
                breakdown: {
                    growth: 208_373,
                    growthFloor: 81_000,
                    growthReference: 118_243,
                    nudgeGrowthTokens: 180_000,
                    tier1Threshold: 240_000,
                    pendingT1: 225_461,
                    pendingT1Calibrated: 315_645,
                },
            },
        },
        "sess-diag-2",
        326_616,
        524_288,
        "gemini-4-neon-xhigh",
        true,
    );
    assert.ok(lineCal.includes("pendingT1=225461(cal 315645)/240000"), `expected calibrated pendingT1, got: ${lineCal}`);

    const lineDefault = diagNudge(
        {
            nudge: {
                shouldInject: false,
                reason: "idle",
                contextUsage: 0.5,
                tier: null,
                breakdown: {
                    growth: 50_000,
                    growthFloor: 81_000,
                    growthReference: 200_000,
                    nudgeGrowthTokens: 180_000,
                    pendingT1: 100_000,
                },
            },
        },
        "sess-diag-3",
        262_144,
        524_288,
        "gemini-4-neon-xhigh",
        false,
    );
    assert.ok(lineDefault.includes("pendingT1=100000/180000"), `expected fallback to interval=180000, got: ${lineDefault}`);

    // End-to-end kernel breakdown populates tier1Threshold when tierNudgeTokens.t1 != nudgeGrowthTokens
    const core = createCore();
    const cfg = applyCompressSettings(defaultConfig(524_288), 524_288, {
        nudgeMinUsage: "62%",
        nudgeGrowthTokens: 180_000,
        tierNudgeTokens: { t1: 240_000 },
    });
    const state = createInitialState();
    state.nudge.lastPerMessageNudgeTokens = 40_000;
    const turn = core.processTurn({
        state,
        messages: makeHistory(24, 24_000),
        tokenCount: 340_000,
        config: cfg,
    });
    assert.equal(turn.nudge?.breakdown.nudgeGrowthTokens, 180_000);
    assert.equal(turn.nudge?.breakdown.tier1Threshold, 240_000);
    const rendered = diagNudge(turn, "sess-diag-e2e", 340_000, 524_288, "gemini-4-neon-xhigh", false);
    assert.ok(rendered.includes("interval=180000"), `expected interval=180000, got: ${rendered}`);
    assert.ok(rendered.includes("/240000"), `expected /240000 denominator, got: ${rendered}`);
});
