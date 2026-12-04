import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { defaultConfig, validateConfig } from "../src/config.js";
import { createInitialState } from "../src/state.js";
import type { Config, CoreMessage, TurnState } from "../src/types.js";

function makeHistory(count: number, charsEach: number): CoreMessage[] {
  const out: CoreMessage[] = [];
  for (let i = 0; i < count; i++) {
    out.push({
      id: `msg-${i + 1}`,
      role: i % 2 === 0 ? "user" : "assistant",
      contentType: "text",
      text: `turn-${i + 1} ` + "x".repeat(charsEach),
    });
  }
  return out;
}

function makeConfig(nudgeOverrides: Partial<Config["nudge"]> = {}): Config {
  return defaultConfig(1_000_000, {
    preserveRecentMessages: 2,
    preserveRecentTokens: 1_000,
    compress: {
      minCompressRange: 1_000,
      maxSummaryLength: 20_000,
      minSummaryLength: 50,
    },
    nudge: {
      ...defaultConfig(1_000_000).nudge,
      maxContextLimitPct: 0.4,
      minContextLimitPct: 0.4,
      emergencyThresholdPct: 0.46,
      growthFloor: 180_000,
      growthCap: 180_000,
      minGrowthFloor: 20_000,
      minGrowthRatio: 0.45,
      tierGrowthTokens: { t1: 220_000 },
      ...nudgeOverrides,
    },
  });
}

function seedBaseline(state: TurnState, baseline: number): TurnState {
  return {
    ...state,
    nudge: {
      ...state.nudge,
      lastPerMessageNudgeTokens: baseline,
    },
  };
}

test("AC-1: minRoutineUsagePct suppresses routine T1 below threshold and fires at/above threshold", () => {
  const core = createCore();
  // 20 messages * ~64K chars ≈ 320K tokens pending (well above 220K t1 threshold)
  const messages = makeHistory(20, 64_000);

  // Unset minRoutineUsagePct: legacy behavior injects at 28%
  const legacyCfg = makeConfig();
  const legacyRes = core.processTurn({
    messages,
    state: seedBaseline(createInitialState(), 30_000),
    config: legacyCfg,
    tokenCount: 280_000,
    tokenCountSource: "usage",
  });
  assert.equal(legacyRes.nudge?.shouldInject, true);
  assert.equal(legacyRes.nudge?.tier, 1);

  // Explicit 0 keeps legacy behavior
  const zeroCfg = makeConfig({ minRoutineUsagePct: 0 });
  const zeroRes = core.processTurn({
    messages,
    state: seedBaseline(createInitialState(), 30_000),
    config: zeroCfg,
    tokenCount: 280_000,
    tokenCountSource: "usage",
  });
  assert.equal(zeroRes.nudge?.shouldInject, true);

  // Configured 35% holds routine T1 at 28% and 34.9%, then fires at 35%
  const guardedCfg = makeConfig({ minRoutineUsagePct: 0.35 });
  const held28 = core.processTurn({
    messages,
    state: seedBaseline(createInitialState(), 30_000),
    config: guardedCfg,
    tokenCount: 280_000,
    tokenCountSource: "usage",
  });
  assert.equal(held28.nudge?.shouldInject, false);
  assert.match(held28.nudge?.reason ?? "", /minRoutineUsagePct 35% \(routine nudge held\)/);

  const held34 = core.processTurn({
    messages,
    state: held28.state,
    config: guardedCfg,
    tokenCount: 346_000,
    tokenCountSource: "usage",
  });
  assert.equal(held34.nudge?.shouldInject, false);
  assert.equal(held34.nudge?.breakdown.routineUsageHeld, 1);
  assert.match(
    held34.nudge?.reason ?? "",
    /usage 34\.6% < minRoutineUsagePct 35\.0% \(routine nudge held\)/,
  );
  assert.equal(held34.state.nudge.lastNudgeShownTokens, 0);

  const fired35 = core.processTurn({
    messages,
    state: held34.state,
    config: guardedCfg,
    tokenCount: 350_000,
    tokenCountSource: "usage",
  });
  assert.equal(fired35.nudge?.shouldInject, true);
  assert.equal(fired35.nudge?.breakdown.routineUsageHeld, 0);
  assert.equal(fired35.nudge?.tier, 1);
});

test("AC-1: minRoutineUsagePct holds first-sight and backlog-drain below threshold, never blocks OVER-LIMIT/EMERGENCY", () => {
  const core = createCore();
  const messages = makeHistory(20, 64_000);

  // Even when minContextLimitPct is lower (0.20) so first-sight and backlog-drain
  // would otherwise arm at 30%, minRoutineUsagePct = 0.35 holds them below 35%.
  const cfg = makeConfig({
    minContextLimitPct: 0.2,
    minRoutineUsagePct: 0.35,
  });

  // First-sight (no baseline, no shown stamp) at 30%
  const firstSightHeld = core.processTurn({
    messages,
    state: createInitialState(),
    config: cfg,
    tokenCount: 300_000,
    tokenCountSource: "usage",
  });
  assert.equal(firstSightHeld.nudge?.shouldInject, false);
  assert.match(firstSightHeld.nudge?.reason ?? "", /routine nudge held/);

  // Backlog-drain (absorbCount >= 2, large absorbedDebt, huge pending) at 30%
  const drainState: TurnState = {
    ...createInitialState(),
    nudge: {
      ...createInitialState().nudge,
      lastPerMessageNudgeTokens: 290_000,
      absorbedDebt: 200_000,
      absorbCount: 3,
    },
  };
  const drainHeld = core.processTurn({
    messages,
    state: drainState,
    config: cfg,
    tokenCount: 300_000,
    tokenCountSource: "usage",
  });
  assert.equal(drainHeld.nudge?.shouldInject, false);

  // Even when minRoutineUsagePct exceeds maxContextLimitPct (e.g. 0.50 > 0.40),
  // OVER-LIMIT (40%) and EMERGENCY (46%) are never blocked.
  const highFloorCfg = makeConfig({ minRoutineUsagePct: 0.5 });
  const overLimit = core.processTurn({
    messages,
    state: seedBaseline(createInitialState(), 390_000),
    config: highFloorCfg,
    tokenCount: 400_000,
    tokenCountSource: "usage",
  });
  assert.equal(overLimit.nudge?.shouldInject, true);
  assert.match(overLimit.nudge?.reason ?? "", /^OVER-LIMIT/);

  const emergency = core.processTurn({
    messages,
    state: seedBaseline(createInitialState(), 450_000),
    config: highFloorCfg,
    tokenCount: 460_000,
    tokenCountSource: "usage",
  });
  assert.equal(emergency.nudge?.shouldInject, true);
  assert.match(emergency.nudge?.reason ?? "", /^EMERGENCY/);
});

test("AC-2: ignoredGrowthBackoffMultiplier doubles routine growthFloor while pending, resets after applyCompression, and never blocks pressure band", () => {
  const core = createCore();
  const messages = makeHistory(20, 64_000);
  // growthFloor = 0.45 * 180_000 = 81_000; with 2x backoff = 162_000.
  const cfg = makeConfig({
    maxContextLimitPct: 0.6,
    minContextLimitPct: 0.4,
    emergencyThresholdPct: 0.7,
    minRoutineUsagePct: 0.35,
    ignoredGrowthBackoffMultiplier: 2,
  });

  // 1) Initial routine T1 fires at 35%
  const t1 = core.processTurn({
    messages,
    state: seedBaseline(createInitialState(), 30_000),
    config: cfg,
    tokenCount: 350_000,
    tokenCountSource: "usage",
  });
  assert.equal(t1.nudge?.shouldInject, true);
  assert.equal(t1.state.nudge.lastNudgeShownTokens, 350_000);
  assert.equal(t1.nudge?.breakdown.growthFloor, 81_000);

  // 2) Model ignores nudge: +90K growth (> base 81K, < backed-off 162K) stays idle
  const t2 = core.processTurn({
    messages,
    state: t1.state,
    config: cfg,
    tokenCount: 440_000,
    tokenCountSource: "usage",
  });
  assert.equal(t2.nudge?.shouldInject, false);
  assert.equal(t2.nudge?.breakdown.growthFloor, 162_000);
  assert.match(t2.nudge?.reason ?? "", /floor 162000 \(backoff 2x\)/);

  // 3) Once growth reaches 162K (350K + 162K = 512K), routine nudge re-fires
  const t3 = core.processTurn({
    messages,
    state: t2.state,
    config: cfg,
    tokenCount: 512_000,
    tokenCountSource: "usage",
  });
  assert.equal(t3.nudge?.shouldInject, true);

  // 4) Pressure band (OVER-LIMIT at 60%) bypasses backoff even with tiny growth (+5K)
  const overLimit = core.processTurn({
    messages,
    state: t3.state,
    config: cfg,
    tokenCount: 600_000,
    tokenCountSource: "usage",
  });
  assert.equal(overLimit.nudge?.shouldInject, true);
  assert.match(overLimit.nudge?.reason ?? "", /^OVER-LIMIT/);

  // 5) After applyCompression clears lastNudgeShownTokens, growthFloor resets to base 81K
  const refs = Object.values(t3.state.messageRefs.byRaw);
  assert.ok(refs.length >= 6);
  const comp = core.applyCompression({
    ranges: [
      {
        startRef: refs[0]!,
        endRef: refs[3]!,
        summary: "Summary of initial turns with sufficient detail to satisfy minimum summary length requirement.",
        topic: "init",
      },
    ],
    messages,
    state: t3.state,
    config: cfg,
  });
  assert.equal(comp.result.blocksCreated, 1);
  assert.equal(comp.state.nudge.lastNudgeShownTokens, 0);

  const afterCompBase = core.processTurn({
    messages,
    state: seedBaseline(comp.state, 300_000),
    config: cfg,
    tokenCount: 381_000,
    tokenCountSource: "usage",
  });
  assert.equal(afterCompBase.nudge?.breakdown.growthFloor, 81_000);
  assert.equal(afterCompBase.nudge?.shouldInject, true);
});

test("AC-2: ignoredGrowthBackoffMultiplier applies to T2 cadence while pending", () => {
  const core = createCore();
  const messages = makeHistory(10, 4_000); // small raw pending so T1 does not qualify
  const cfg = defaultConfig(1_000_000, {
    tiers: { enabled: true, tier2Trigger: 2, tier3Trigger: 10 },
    preserveRecentMessages: 1,
    preserveRecentTokens: 100,
    compress: {
      minCompressRange: 100,
      maxSummaryLength: 20_000,
      minSummaryLength: 20,
    },
    nudge: {
      ...defaultConfig(1_000_000).nudge,
      maxContextLimitPct: 0.6,
      minContextLimitPct: 0.4,
      emergencyThresholdPct: 0.7,
      growthFloor: 100_000,
      growthCap: 100_000,
      minGrowthFloor: 20_000,
      minGrowthRatio: 0.45, // base floor = 45_000; 2x backoff = 90_000
      minRoutineUsagePct: 0.3,
      ignoredGrowthBackoffMultiplier: 2,
    },
  });

  // Seed refs and create two real active T1 blocks via applyCompression so T2 count trigger (tier2Trigger = 2) arms.
  const seeded = core.processTurn({
    messages,
    state: createInitialState(),
    config: cfg,
    tokenCount: 50_000,
    tokenCountSource: "usage",
  });
  const refs = Object.values(seeded.state.messageRefs.byRaw);
  const c1 = core.applyCompression({
    ranges: [
      {
        startRef: refs[0]!,
        endRef: refs[1]!,
        summary: "First compressed block summary with enough text for T1.",
        topic: "b1",
      },
    ],
    messages,
    state: seeded.state,
    config: cfg,
  });
  assert.equal(c1.result.blocksCreated, 1);
  const c2 = core.applyCompression({
    ranges: [
      {
        startRef: refs[2]!,
        endRef: refs[3]!,
        summary: "Second compressed block summary with enough text for T1.",
        topic: "b2",
      },
    ],
    messages,
    state: c1.state,
    config: cfg,
  });
  assert.equal(c2.result.blocksCreated, 1);

  // Suppose T2 was shown at 350K and ignored (lastNudgeShownTokens = 350K, lastShownByTier[2] = 350K).
  const pendingState: TurnState = {
    ...c2.state,
    nudge: {
      ...c2.state.nudge,
      lastPerMessageNudgeTokens: 300_000,
      lastNudgeShownTokens: 350_000,
      lastShownByTier: { 2: 350_000 },
    },
  };

  // Below minRoutineUsagePct (25% < 30%), T2 count trigger is also held
  const heldLowUsage = core.processTurn({
    messages,
    state: {
      ...c2.state,
      nudge: {
        ...c2.state.nudge,
        lastPerMessageNudgeTokens: 50_000,
      },
    },
    config: cfg,
    tokenCount: 250_000,
    tokenCountSource: "usage",
  });
  assert.equal(heldLowUsage.nudge?.shouldInject, false);
  assert.equal(heldLowUsage.nudge?.breakdown.routineUsageHeld, 1);

  // +50K (> base 45K, < backed-off 90K) stays blocked
  const held = core.processTurn({
    messages,
    state: pendingState,
    config: cfg,
    tokenCount: 400_000,
    tokenCountSource: "usage",
  });
  assert.equal(held.nudge?.shouldInject, false);
  assert.equal(held.nudge?.breakdown.growthFloor, 90_000);
  assert.equal(held.nudge?.breakdown.ignoredBackoff, 2);

  // Explicit ignoredGrowthBackoffMultiplier: 1 control keeps base floor 45K
  const controlCfg = {
    ...cfg,
    nudge: { ...cfg.nudge, ignoredGrowthBackoffMultiplier: 1 },
  };
  const controlFired = core.processTurn({
    messages,
    state: pendingState,
    config: controlCfg,
    tokenCount: 400_000,
    tokenCountSource: "usage",
  });
  assert.equal(controlFired.nudge?.shouldInject, true);
  assert.equal(controlFired.nudge?.breakdown.growthFloor, 45_000);
  assert.equal(controlFired.nudge?.breakdown.ignoredBackoff, 1);

  // +95K (>= backed-off 90K) fires T2
  const fired = core.processTurn({
    messages,
    state: pendingState,
    config: cfg,
    tokenCount: 445_000,
    tokenCountSource: "usage",
  });
  assert.equal(fired.nudge?.shouldInject, true);
  assert.equal(fired.nudge?.tier, 2);
});

test("AC-3: validateConfig accepts valid routine guard fields and rejects invalid values", () => {
  assert.deepEqual(
    validateConfig(
      makeConfig({ minRoutineUsagePct: 0, ignoredGrowthBackoffMultiplier: 1 }),
    ),
    [],
  );
  assert.deepEqual(
    validateConfig(
      makeConfig({ minRoutineUsagePct: 0.35, ignoredGrowthBackoffMultiplier: 2 }),
    ),
    [],
  );
  assert.deepEqual(
    validateConfig(
      makeConfig({ minRoutineUsagePct: 1, ignoredGrowthBackoffMultiplier: 3.5 }),
    ),
    [],
  );

  assert.ok(
    validateConfig(makeConfig({ minRoutineUsagePct: -0.01 })).some((e) =>
      e.includes("minRoutineUsagePct"),
    ),
  );
  assert.ok(
    validateConfig(makeConfig({ minRoutineUsagePct: 1.01 })).some((e) =>
      e.includes("minRoutineUsagePct"),
    ),
  );
  assert.ok(
    validateConfig(makeConfig({ minRoutineUsagePct: Number.NaN })).some((e) =>
      e.includes("minRoutineUsagePct"),
    ),
  );
  assert.ok(
    validateConfig(makeConfig({ ignoredGrowthBackoffMultiplier: 0.99 })).some(
      (e) => e.includes("ignoredGrowthBackoffMultiplier"),
    ),
  );
  assert.ok(
    validateConfig(
      makeConfig({ ignoredGrowthBackoffMultiplier: Number.POSITIVE_INFINITY }),
    ).some((e) => e.includes("ignoredGrowthBackoffMultiplier")),
  );
});

test("AC-18: pendingTokenScale calibrates tier threshold checks without mutating raw pendingT1, lastT1FirePending, or <acp> tags", () => {
  const core = createCore();
  // 20 messages * 24,000 chars ≈ 120K raw tokens compressible (< 150K t1 threshold)
  const messages = makeHistory(20, 24_000);
  const cfg = defaultConfig(524_288, {
    preserveRecentMessages: 2,
    preserveRecentTokens: 1_000,
    compress: {
      minCompressRange: 1_000,
      maxSummaryLength: 20_000,
      minSummaryLength: 50,
    },
    nudge: {
      ...defaultConfig(524_288).nudge,
      maxContextLimitPct: 0.55,
      minContextLimitPct: 0.55,
      emergencyThresholdPct: 0.75,
      growthFloor: 100_000,
      growthCap: 100_000,
      minGrowthFloor: 20_000,
      minGrowthRatio: 0.45,
      minRoutineUsagePct: 0.42,
      ignoredGrowthBackoffMultiplier: 2,
      tierGrowthTokens: { t1: 150_000 },
    },
  });

  // Unscaled: ~120K raw pendingT1 < 150K -> stays idle at 45.8% usage
  const unscaled = core.processTurn({
    messages,
    state: seedBaseline(createInitialState(), 30_000),
    config: cfg,
    tokenCount: 240_000,
    tokenCountSource: "usage",
    renderTags: "text-only",
  });
  assert.equal(unscaled.nudge?.shouldInject, false);
  const rawPending = unscaled.nudge?.breakdown.pendingT1 ?? 0;
  assert.ok(rawPending > 100_000 && rawPending < 150_000, `raw pendingT1=${rawPending}`);

  // Scaled by 1.44: calibrated ~173K >= 150K -> fires T1, while raw pendingT1, lastT1FirePending, and <acp> tags remain untouched
  const scaled = core.processTurn({
    messages,
    state: seedBaseline(createInitialState(), 30_000),
    config: cfg,
    tokenCount: 240_000,
    tokenCountSource: "usage",
    renderTags: "text-only",
    pendingTokenScale: 1.44,
  });
  assert.equal(scaled.nudge?.shouldInject, true);
  assert.equal(scaled.nudge?.tier, 1);
  assert.equal(scaled.nudge?.breakdown.pendingT1, rawPending);
  assert.equal(scaled.state.nudge.lastT1FirePending, rawPending);
  assert.equal(scaled.nudge?.breakdown.pendingTokenScale, 1.44);
  assert.equal(scaled.nudge?.breakdown.pendingT1Calibrated, Math.round(rawPending * 1.44));
  assert.deepEqual(
    scaled.messages.map((m) => m.text),
    unscaled.messages.map((m) => m.text),
    "pendingTokenScale must never alter rendered <acp> tags",
  );

  // Clamping & invalid fallback checks: 10 -> 2.5, 0.1 -> 0.5, NaN -> 1
  const clampedHi = core.processTurn({
    messages,
    state: seedBaseline(createInitialState(), 30_000),
    config: cfg,
    tokenCount: 240_000,
    tokenCountSource: "usage",
    pendingTokenScale: 10,
  });
  assert.equal(clampedHi.nudge?.breakdown.pendingTokenScale, 2.5);

  const clampedLo = core.processTurn({
    messages,
    state: seedBaseline(createInitialState(), 30_000),
    config: cfg,
    tokenCount: 240_000,
    tokenCountSource: "usage",
    pendingTokenScale: 0.1,
  });
  assert.equal(clampedLo.nudge?.breakdown.pendingTokenScale, 0.5);
  assert.equal(clampedLo.nudge?.shouldInject, false);

  const invalidScale = core.processTurn({
    messages,
    state: seedBaseline(createInitialState(), 30_000),
    config: cfg,
    tokenCount: 240_000,
    tokenCountSource: "usage",
    pendingTokenScale: Number.NaN,
  });
  assert.equal(invalidScale.nudge?.breakdown.pendingTokenScale, undefined);
});

test("AC-18: inboundDeltaProjection adds post-CCR calibrated new-message delta, skips CCR-archived arrivals, and stays inert without knownIds overlap", () => {
  const core = createCore();
  const cfg = defaultConfig(524_288, {
    preserveRecentMessages: 2,
    preserveRecentTokens: 500,
    compress: {
      minCompressRange: 1_000,
      maxSummaryLength: 20_000,
      minSummaryLength: 50,
    },
    ccr: {
      enabled: true,
      minToolTokens: 4_000,
      excludeTools: ["read_file"],
    },
    nudge: {
      ...defaultConfig(524_288).nudge,
      maxContextLimitPct: 0.55,
      minContextLimitPct: 0.55,
      emergencyThresholdPct: 0.75,
      growthFloor: 100_000,
      growthCap: 100_000,
      minGrowthFloor: 20_000,
      minGrowthRatio: 0.45,
      minRoutineUsagePct: 0.42,
      ignoredGrowthBackoffMultiplier: 2,
      tierGrowthTokens: { t1: 150_000 },
    },
  });

  // Turn 1 baseline: 120K pending across older messages -> usage 210K (< 42%)
  const t1Msgs: CoreMessage[] = makeHistory(16, 24_000);
  const t1 = core.processTurn({
    messages: t1Msgs,
    state: seedBaseline(createInitialState(), 30_000),
    config: cfg,
    tokenCount: 210_000,
    tokenCountSource: "usage",
    renderTags: "text-only",
  });
  assert.equal(t1.nudge?.shouldInject, false);
  const knownIds = new Set(Object.keys(t1.state.messageRefs.byRaw));

  // Turn 2 burst:
  // - Two new read_file outputs (excluded from CCR, ~30K raw tokens each = ~60K raw * 1.44 = ~86.4K) -> 210K + ~86.4K ≈ 296.4K (>= 55% = 288,358 -> OVER-LIMIT!)
  // - One huge run_command output (120K chars = 30K raw) that ccrStoreNode archives down to ~40 tok placeholder
  // - Two synthetic messages (acp_tail_1, retrieved_1) that must NOT inflate delta
  const hugeBash = "line\n".repeat(24_000);
  const t2Msgs: CoreMessage[] = [
    ...t1Msgs,
    { id: "call_rf1", role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: "rf1", text: "{}" },
    { id: "res_rf1", role: "tool", contentType: "tool-result", toolName: "read_file", toolCallId: "rf1", text: "f1 ".repeat(40_000) },
    { id: "call_rf2", role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: "rf2", text: "{}" },
    { id: "res_rf2", role: "tool", contentType: "tool-result", toolName: "read_file", toolCallId: "rf2", text: "f2 ".repeat(40_000) },
    { id: "call_sh", role: "assistant", contentType: "tool-call", toolName: "run_command", toolCallId: "sh1", text: "{}" },
    { id: "res_sh", role: "tool", contentType: "tool-result", toolName: "run_command", toolCallId: "sh1", text: hugeBash },
    { id: "acp_tail_1", role: "user", contentType: "text", text: "X".repeat(40_000) },
    { id: "retrieved_1", role: "user", contentType: "text", text: "Y".repeat(40_000) },
  ];

  const t2 = core.processTurn({
    messages: t2Msgs,
    state: t1.state,
    config: cfg,
    contentStore: t1.contentStore,
    tokenCount: 210_000,
    tokenCountSource: "usage",
    renderTags: "text-only",
    pendingTokenScale: 1.44,
    inboundDeltaProjection: { knownIds, scale: 1.44 },
  });
  assert.ok(t2.projectedInboundDelta && t2.projectedInboundDelta > 80_000 && t2.projectedInboundDelta < 105_000,
    `delta (${t2.projectedInboundDelta}) must include read_file burst (~86K) and exclude pre-CCR run_command (~43K) and synthetic IDs`);
  assert.equal(t2.effectiveTokenCount, 210_000 + t2.projectedInboundDelta!);
  assert.equal(t2.nudge?.shouldInject, true, "same-turn burst must immediately cross 55% and inject OVER-LIMIT");
  assert.match(t2.nudge?.reason ?? "", /^OVER-LIMIT/);

  // No overlap between knownIds and messages (e.g., total history replacement): projection stays inert
  const replaced = core.processTurn({
    messages: makeHistory(4, 24_000),
    state: createInitialState(),
    config: cfg,
    tokenCount: 210_000,
    tokenCountSource: "usage",
    inboundDeltaProjection: { knownIds: new Set(["never-seen-id"]), scale: 1.44 },
  });
  assert.equal(replaced.effectiveTokenCount, undefined);
  assert.equal(replaced.projectedInboundDelta, undefined);
});
