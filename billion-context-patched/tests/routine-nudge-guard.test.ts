import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type http from "node:http";
import path from "node:path";
import { createCore, createInitialState, defaultConfig, defaultPrompts, validateConfig, type CoreMessage } from "acp-kernel";
import { applyCompressSettings, mergeCompress, resolveRequestConfig } from "../src/compress-settings.ts";
import { parseCompressSettings, parseRouteEntry, type CompressSettings, type ProviderRoutes } from "../src/config.ts";
import { emergencyNudgeArmed, emergencyNudgeForConfig } from "../src/server/budget.ts";
import { prepareGoogle } from "../src/server/prepare-google.ts";
import type { ProxyOptions } from "../src/server.ts";
import { createSession, type Session } from "../src/session.ts";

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

test("AC-3: bili-antigravity.json Google preset applies routine guard and keeps 40%/46% limits and 44%/36% batchPrune", () => {
    const rawJson = JSON.parse(
        readFileSync(path.resolve(import.meta.dirname, "../../bili-antigravity.json"), "utf8"),
    ) as {
        compress: Record<string, unknown>;
        providers: Record<string, { compress?: Record<string, unknown> }>;
    };

    const globalParsed = parseCompressSettings(rawJson.compress);
    const providerRaw = rawJson.providers["https://daily-cloudcode-pa.googleapis.com"]?.compress;
    assert.ok(globalParsed && providerRaw);
    const providerParsed = parseCompressSettings(providerRaw);
    assert.ok(providerParsed, "Antigravity provider compress settings must parse cleanly");

    const merged: CompressSettings = mergeCompress(globalParsed, providerParsed, undefined);
    assert.equal(merged.maxContextLimit, "40%");
    assert.equal(merged.emergencyThresholdPercent, "46%");
    assert.equal(merged.nudgeMinUsage, "35%");
    assert.equal(merged.nudgeIgnoredBackoff, 2);
    assert.equal(merged.nudgeGrowthTokens, 180_000);
    assert.equal(merged.tierNudgeTokens?.t1, 220_000);
    assert.equal(merged.batchPrune?.snipTriggerRatio, 0.44);
    assert.equal(merged.batchPrune?.snipTargetRatio, 0.36);

    const limit = 1_048_576;
    const kernelCfg = applyCompressSettings(defaultConfig(limit), limit, merged);
    assert.deepEqual(validateConfig(kernelCfg), []);
    assert.equal(kernelCfg.nudge.minRoutineUsagePct, 0.35);
    assert.equal(kernelCfg.nudge.ignoredGrowthBackoffMultiplier, 2);
    assert.equal(kernelCfg.nudge.growthFloor, 180_000);
    assert.equal(kernelCfg.nudge.tierGrowthTokens?.t1, 220_000);
    assert.equal(kernelCfg.nudge.maxContextLimitPct, 0.4);
    assert.equal(kernelCfg.nudge.emergencyThresholdPct, 0.46);

    // End-to-end Google preset trajectory: 28% held -> 36% fires once -> 39% backed off -> 40.5% OVER-LIMIT fires
    const core = createCore();
    const messages = makeHistory(24, 52_000);
    const initState = createInitialState();
    initState.nudge.lastPerMessageNudgeTokens = 30_000;

    const at28 = core.processTurn({
        messages,
        state: initState,
        config: kernelCfg,
        tokenCount: Math.round(limit * 0.28),
        tokenCountSource: "usage",
    });
    assert.equal(at28.nudge?.shouldInject, false, "28% must be held below 35% routine floor");

    const at36 = core.processTurn({
        messages,
        state: at28.state,
        config: kernelCfg,
        tokenCount: Math.round(limit * 0.36),
        tokenCountSource: "usage",
    });
    assert.equal(at36.nudge?.shouldInject, true, "36% with >=220K pending must inject gentle T1 once");
    assert.equal(at36.nudge?.tier, 1);

    // Model ignores gentle T1 at 36%: 39% stays silent (backoff floor 162K)
    const at39 = core.processTurn({
        messages,
        state: at36.state,
        config: kernelCfg,
        tokenCount: Math.round(limit * 0.39),
        tokenCountSource: "usage",
    });
    assert.equal(at39.nudge?.shouldInject, false, "39% after ignored 36% nudge must not re-fire before 40%");
    assert.equal(at39.nudge?.breakdown.growthFloor, 162_000);

    // Crossing 40% immediately fires OVER-LIMIT
    const at40 = core.processTurn({
        messages,
        state: at39.state,
        config: kernelCfg,
        tokenCount: Math.round(limit * 0.405),
        tokenCountSource: "usage",
    });
    assert.equal(at40.nudge?.shouldInject, true, "40.5% must bypass routine guard/backoff and fire OVER-LIMIT");
    assert.match(at40.nudge?.reason ?? "", /^OVER-LIMIT/);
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
