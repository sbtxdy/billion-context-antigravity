/**
 * Pure economic & sawtooth policy helpers for batch-prune.
 *
 * Kept dependency-free so `batch-prune.ts` stays within its file-size budget
 * and both policies can be tested and simulated deterministically in isolation.
 */

import type { PriceProfile } from "acp-kernel";
import {
    computeGeminiHotTailBoundary,
    conservativeGeminiTextTokens,
    detectCrossModelSwitch,
    GEMINI4_CACHE_BLOCK_TOKENS,
    HOT_TAIL_DEFAULT_SAFETY_MARGIN_TOKENS,
    HOT_TAIL_MAX_SAFETY_MARGIN_TOKENS,
    HOT_TAIL_MIN_SAFETY_MARGIN_TOKENS,
    HOT_TAIL_PER_MESSAGE_FRAMING_TOKENS,
    isGemini4Model,
    normalizeModelCacheIdentity,
    type GeminiHotTailBoundary,
    type GeminiHotTailBoundaryInput,
    type HotTailAnchorSlot,
} from "./cache-ledger-shared.js";
export {
    computeGeminiHotTailBoundary,
    conservativeGeminiTextTokens,
    detectCrossModelSwitch,
    HOT_TAIL_DEFAULT_SAFETY_MARGIN_TOKENS,
    HOT_TAIL_MAX_SAFETY_MARGIN_TOKENS,
    HOT_TAIL_MIN_SAFETY_MARGIN_TOKENS,
    HOT_TAIL_PER_MESSAGE_FRAMING_TOKENS,
};
export type { GeminiHotTailBoundary, GeminiHotTailBoundaryInput };

const SAWTOOTH_WINDOW_MIN_TURNS = 16;

export interface BatchPruneConfig {
    enabled: boolean;
    dedupReads: boolean;
    dedupCommands: boolean;
    purgeErrorInputs: boolean;
    shedOldMedia: boolean;
    preserveRecentMessages: number;
    errorMinAgeTurns: number;
    errorInputMinChars: number;
    keepRecentMediaTurns: number;
    minSavingsTokens: number;
    horizonTurns: number;
    minCooldownTurns: number;
    /** Idle minutes after which upstream Prompt Cache is presumed cold (0 = disabled). */
    idleColdMinutes: number;
    /** Use empirical calibrated cold-cache TTL threshold when provided by host (false = static idleColdMinutes only). */
    idleColdUseCalibratedTtl?: boolean;
    /** Safety multiplier applied to calibrated cold TTL threshold (clamped to [1, 4], default 1.15). */
    idleColdTtlMultiplier?: number;
    /** Minimum tokens for an aged tool result to be archived on idle cold-cache passes. */
    idleMinToolTokens: number;
    /** Number of most recent tool results preserved verbatim during idle cold-cache folding. */
    idleKeepRecentTools: number;
    /** Enable lossless 0-LLM emergency snip when context exceeds snipTriggerRatio. */
    snipEnabled: boolean;
    /** Context ratio (0..1] that triggers emergency snip (default 0.85). */
    snipTriggerRatio: number;
    /** Target context ratio (0..1] emergency snip aims to shed down to (default 0.72). */
    snipTargetRatio: number;
    /** Trailing messages strictly protected during emergency snip (default 6). */
    snipKeepRecentMessages: number;
    /** Minimum tokens for a tool result to be archived during emergency snip (default 250). */
    snipMinToolTokens: number;
    /** Opt-in: below hardCliffRatio, defer emergency-snip for 1 turn when a compress
     *  nudge is actively being delivered so the model can compress semantically first
     *  instead of triggering back-to-back snip + compress cache rebuilds. */
    snipYieldToCompress?: boolean;
    /** Wave 4.1: exempt accumulated redundant reads and failed tool inputs/outputs
     *  from CADOC rewrite penalty when the session switches upstream model (default true). */
    modelSwitchFreePrune?: boolean;
    /** Wave 4.2: prune stale reads / failed tool inputs strictly inside Gemini 4's
     *  trailing unsealed <2048-token cache block with zero CADOC penalty (default true). */
    hotTailZeroCostPrune?: boolean;
    /** Conservative safety margin (tokens, clamped [128, 1024], default 256) kept
     *  after the last sealed 2048-token boundary so estimation skew never busts a block. */
    hotTailSafetyMarginTokens?: number;
}

const DEFAULT_BATCH_PRUNE_CONFIG: Readonly<BatchPruneConfig> = Object.freeze({
    enabled: false,
    dedupReads: true,
    dedupCommands: true,
    purgeErrorInputs: true,
    shedOldMedia: true,
    preserveRecentMessages: 8,
    errorMinAgeTurns: 4,
    errorInputMinChars: 1500,
    keepRecentMediaTurns: 3,
    minSavingsTokens: 12000,
    horizonTurns: 6,
    minCooldownTurns: 8,
    idleColdMinutes: 0,
    idleColdUseCalibratedTtl: false,
    idleColdTtlMultiplier: 1.15,
    idleMinToolTokens: 500,
    idleKeepRecentTools: 5,
    snipEnabled: false,
    snipTriggerRatio: 0.85,
    snipTargetRatio: 0.72,
    snipKeepRecentMessages: 6,
    snipMinToolTokens: 250,
    snipYieldToCompress: false,
    modelSwitchFreePrune: true,
    hotTailZeroCostPrune: true,
    hotTailSafetyMarginTokens: HOT_TAIL_DEFAULT_SAFETY_MARGIN_TOKENS,
});

const DEFAULT_BATCH_PRUNE_PRICE_PROFILE: Readonly<Required<PriceProfile>> = Object.freeze({
    w: 1,
    r: 0.1,
    q: 4,
});

const DEFAULT_GATE_COOLDOWN_TURNS = 8;
const DEFAULT_GATE_MIN_SAVINGS_TOKENS = 12000;
const DEFAULT_GATE_HORIZON_TURNS = 6;

export type BatchCommitGateReason =
    | "disabled"
    | "no-pending"
    | "fold-piggyback"
    | "model-switch"
    | "idle-cold-cache"
    | "hot-tail-unsealed"
    | "emergency-snip"
    | "awaiting-compress"
    | "cooldown"
    | "below-min-savings"
    | "cadoc-unprofitable"
    | "cadoc-profitable";

interface BatchCommitGateInput {
    foldJustCommitted: boolean;
    modelSwitch?: boolean;
    idleColdCache?: boolean;
    hotTailUnsealed?: boolean;
    pendingSavingsTokens: number;
    cachedPrefixTokens: number;
    /** Optional actual invalidated suffix tokens starting at the earliest mutated
     *  message (defaults to full `cachedPrefixTokens` when omitted). */
    affectedPrefixTokens?: number;
    turnsSinceLastCommit: number;
    config?: Partial<{ minCooldownTurns: number; minSavingsTokens: number; horizonTurns: number }>;
    priceProfile?: PriceProfile;
}

interface BatchCommitGateDecision {
    allow: boolean;
    reason: Exclude<BatchCommitGateReason, "disabled">;
    expectedSavingsUnits: number;
    rewriteCostUnits: number;
}

function finiteIntAtLeast(v: unknown, min: number, fallback: number): number {
    if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
    return Math.max(min, Math.floor(v));
}

function finiteNonNegative(v: unknown, fallback: number): number {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return fallback;
    return v;
}

function finiteRatioInUnit(v: unknown, fallback: number): number {
    return typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 1 ? v : fallback;
}

function finiteClamped(v: unknown, min: number, max: number, fallback: number): number {
    return typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
}

export function resolveBatchPruneConfig(raw?: Partial<BatchPruneConfig>): BatchPruneConfig {
    if (!raw || typeof raw !== "object") {
        return { ...DEFAULT_BATCH_PRUNE_CONFIG };
    }
    const snipTriggerRatio = finiteRatioInUnit(raw.snipTriggerRatio, DEFAULT_BATCH_PRUNE_CONFIG.snipTriggerRatio);
    const snipTargetRaw = finiteRatioInUnit(raw.snipTargetRatio, DEFAULT_BATCH_PRUNE_CONFIG.snipTargetRatio);
    return {
        enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_BATCH_PRUNE_CONFIG.enabled,
        dedupReads: typeof raw.dedupReads === "boolean" ? raw.dedupReads : DEFAULT_BATCH_PRUNE_CONFIG.dedupReads,
        dedupCommands: typeof raw.dedupCommands === "boolean" ? raw.dedupCommands : DEFAULT_BATCH_PRUNE_CONFIG.dedupCommands,
        purgeErrorInputs: typeof raw.purgeErrorInputs === "boolean" ? raw.purgeErrorInputs : DEFAULT_BATCH_PRUNE_CONFIG.purgeErrorInputs,
        shedOldMedia: typeof raw.shedOldMedia === "boolean" ? raw.shedOldMedia : DEFAULT_BATCH_PRUNE_CONFIG.shedOldMedia,
        preserveRecentMessages: finiteIntAtLeast(raw.preserveRecentMessages, 0, DEFAULT_BATCH_PRUNE_CONFIG.preserveRecentMessages),
        errorMinAgeTurns: finiteIntAtLeast(raw.errorMinAgeTurns, 0, DEFAULT_BATCH_PRUNE_CONFIG.errorMinAgeTurns),
        errorInputMinChars: finiteIntAtLeast(raw.errorInputMinChars, 1, DEFAULT_BATCH_PRUNE_CONFIG.errorInputMinChars),
        keepRecentMediaTurns: finiteIntAtLeast(raw.keepRecentMediaTurns, 0, DEFAULT_BATCH_PRUNE_CONFIG.keepRecentMediaTurns),
        minSavingsTokens: finiteIntAtLeast(raw.minSavingsTokens, 0, DEFAULT_BATCH_PRUNE_CONFIG.minSavingsTokens),
        horizonTurns: finiteIntAtLeast(raw.horizonTurns, 1, DEFAULT_BATCH_PRUNE_CONFIG.horizonTurns),
        minCooldownTurns: finiteIntAtLeast(raw.minCooldownTurns, 0, DEFAULT_BATCH_PRUNE_CONFIG.minCooldownTurns),
        idleColdMinutes: finiteNonNegative(raw.idleColdMinutes, DEFAULT_BATCH_PRUNE_CONFIG.idleColdMinutes),
        idleColdUseCalibratedTtl: typeof raw.idleColdUseCalibratedTtl === "boolean" ? raw.idleColdUseCalibratedTtl : DEFAULT_BATCH_PRUNE_CONFIG.idleColdUseCalibratedTtl,
        idleColdTtlMultiplier: finiteClamped(raw.idleColdTtlMultiplier, 1, 4, DEFAULT_BATCH_PRUNE_CONFIG.idleColdTtlMultiplier ?? 1.15),
        idleMinToolTokens: finiteIntAtLeast(raw.idleMinToolTokens, 0, DEFAULT_BATCH_PRUNE_CONFIG.idleMinToolTokens),
        idleKeepRecentTools: finiteIntAtLeast(raw.idleKeepRecentTools, 0, DEFAULT_BATCH_PRUNE_CONFIG.idleKeepRecentTools),
        snipEnabled: typeof raw.snipEnabled === "boolean" ? raw.snipEnabled : DEFAULT_BATCH_PRUNE_CONFIG.snipEnabled,
        snipTriggerRatio,
        snipTargetRatio: Math.min(snipTargetRaw, snipTriggerRatio),
        snipKeepRecentMessages: finiteIntAtLeast(raw.snipKeepRecentMessages, 0, DEFAULT_BATCH_PRUNE_CONFIG.snipKeepRecentMessages),
        snipMinToolTokens: finiteIntAtLeast(raw.snipMinToolTokens, 0, DEFAULT_BATCH_PRUNE_CONFIG.snipMinToolTokens),
        snipYieldToCompress: typeof raw.snipYieldToCompress === "boolean" ? raw.snipYieldToCompress : DEFAULT_BATCH_PRUNE_CONFIG.snipYieldToCompress,
        modelSwitchFreePrune: typeof raw.modelSwitchFreePrune === "boolean" ? raw.modelSwitchFreePrune : DEFAULT_BATCH_PRUNE_CONFIG.modelSwitchFreePrune,
        hotTailZeroCostPrune: typeof raw.hotTailZeroCostPrune === "boolean" ? raw.hotTailZeroCostPrune : DEFAULT_BATCH_PRUNE_CONFIG.hotTailZeroCostPrune,
        hotTailSafetyMarginTokens: Math.floor(
            finiteClamped(
                raw.hotTailSafetyMarginTokens,
                HOT_TAIL_MIN_SAFETY_MARGIN_TOKENS,
                HOT_TAIL_MAX_SAFETY_MARGIN_TOKENS,
                HOT_TAIL_DEFAULT_SAFETY_MARGIN_TOKENS,
            ),
        ),
    };
}

/**
 * CADOC economic breakeven & cooldown gate for batch history commits.
 * - Model-switch (`model-switch`) sweeps free with zero marginal rewrite cost.
 * - Fold piggyback (`fold-piggyback`) rides an already-committed fold boundary.
 * - Idle cold-cache (`idle-cold-cache`) sweeps when idle TTL elapsed and floor met.
 * - Gemini 4 unsealed hot-tail (`hot-tail-unsealed`) cleans trailing unsealed items at zero cost.
 * - Otherwise enforces cooldown, minimum token savings, and:
 *     `pendingSavingsTokens * r * horizonTurns > max(0, affectedPrefixTokens - pendingSavingsTokens) * w`.
 */
export function evaluateBatchCommitGate(input: BatchCommitGateInput): BatchCommitGateDecision {
    const pendingSavings = Math.max(0, Number.isFinite(input.pendingSavingsTokens) ? input.pendingSavingsTokens : 0);
    const cachedPrefix = Math.max(0, Number.isFinite(input.cachedPrefixTokens) ? input.cachedPrefixTokens : 0);
    const minCooldown = finiteIntAtLeast(input.config?.minCooldownTurns, 0, DEFAULT_GATE_COOLDOWN_TURNS);
    const minSavings = finiteIntAtLeast(input.config?.minSavingsTokens, 0, DEFAULT_GATE_MIN_SAVINGS_TOKENS);
    const horizon = finiteIntAtLeast(input.config?.horizonTurns, 1, DEFAULT_GATE_HORIZON_TURNS);

    const w = finiteNonNegative(input.priceProfile?.w, DEFAULT_BATCH_PRUNE_PRICE_PROFILE.w);
    const r = finiteNonNegative(input.priceProfile?.r, DEFAULT_BATCH_PRUNE_PRICE_PROFILE.r);

    const affectedPrefix =
        typeof input.affectedPrefixTokens === "number" && Number.isFinite(input.affectedPrefixTokens)
            ? Math.min(cachedPrefix, Math.max(0, input.affectedPrefixTokens))
            : cachedPrefix;
    const expectedSavingsUnits = pendingSavings * r * horizon;
    const rewriteCostUnits = Math.max(0, affectedPrefix - pendingSavings) * w;

    if (pendingSavings <= 0) {
        return { allow: false, reason: "no-pending", expectedSavingsUnits: 0, rewriteCostUnits };
    }

    if (input.modelSwitch === true) {
        return { allow: true, reason: "model-switch", expectedSavingsUnits, rewriteCostUnits: 0 };
    }

    if (input.foldJustCommitted) {
        return { allow: true, reason: "fold-piggyback", expectedSavingsUnits, rewriteCostUnits };
    }

    if (input.idleColdCache === true) {
        const coldMinSavings = Math.min(1000, minSavings);
        if (pendingSavings < coldMinSavings) {
            return { allow: false, reason: "below-min-savings", expectedSavingsUnits, rewriteCostUnits: 0 };
        }
        return { allow: true, reason: "idle-cold-cache", expectedSavingsUnits, rewriteCostUnits: 0 };
    }

    if (input.hotTailUnsealed === true) {
        return { allow: true, reason: "hot-tail-unsealed", expectedSavingsUnits, rewriteCostUnits: 0 };
    }

    const elapsed = Number.isFinite(input.turnsSinceLastCommit)
        ? input.turnsSinceLastCommit
        : input.turnsSinceLastCommit === Number.POSITIVE_INFINITY
          ? Number.POSITIVE_INFINITY
          : 0;
    if (elapsed < minCooldown) {
        return { allow: false, reason: "cooldown", expectedSavingsUnits, rewriteCostUnits };
    }

    if (pendingSavings < minSavings) {
        return { allow: false, reason: "below-min-savings", expectedSavingsUnits, rewriteCostUnits };
    }

    if (expectedSavingsUnits > rewriteCostUnits) {
        return { allow: true, reason: "cadoc-profitable", expectedSavingsUnits, rewriteCostUnits };
    }

    return { allow: false, reason: "cadoc-unprofitable", expectedSavingsUnits, rewriteCostUnits };
}

interface SnipSawtoothInput {
    readonly baseTargetRatio: number;
    readonly triggerRatio: number;
    readonly prevStreak: number;
    readonly turnsSinceLastSnip: number;
    readonly minCooldownTurns: number;
    readonly freeRewrite: boolean;
}

interface SnipSawtoothPlan {
    readonly nextStreak: number;
    readonly effectiveTargetRatio: number;
    readonly sawtoothDeepened: boolean;
}

/**
 * Compute the effective emergency-snip target ratio with sawtooth escalation.
 *
 * - First snip (or any snip spaced beyond the amortization window) keeps the
 *   configured `baseTargetRatio` unchanged.
 * - Repeated hot-cache snips within `max(16, 2 * minCooldownTurns)` turns mean
 *   the prior shallow cut failed to amortize its prefix rewrite cost before
 *   hitting `triggerRatio` again; since the rewrite is already sunk on this
 *   turn, deepen the target stepwise so the session gets 2x-2.5x runway.
 */
export function computeSnipSawtoothPlan(input: SnipSawtoothInput): SnipSawtoothPlan {
    const baseTarget = Math.max(0.01, Math.min(1, Number.isFinite(input.baseTargetRatio) ? input.baseTargetRatio : 0.74));
    const trigger = Math.max(baseTarget, Math.min(1, Number.isFinite(input.triggerRatio) ? input.triggerRatio : 0.88));
    if (input.freeRewrite) {
        return { nextStreak: 0, effectiveTargetRatio: baseTarget, sawtoothDeepened: false };
    }
    const windowTurns = Math.max(SAWTOOTH_WINDOW_MIN_TURNS, Math.max(0, Math.floor(input.minCooldownTurns)) * 2);
    const prevStreak = Number.isFinite(input.prevStreak) && input.prevStreak > 0 ? Math.floor(input.prevStreak) : 0;
    const inWindow = Number.isFinite(input.turnsSinceLastSnip) && input.turnsSinceLastSnip <= windowTurns;
    const nextStreak = inWindow ? Math.max(1, prevStreak) + 1 : 1;
    if (nextStreak <= 1) {
        return { nextStreak: 1, effectiveTargetRatio: baseTarget, sawtoothDeepened: false };
    }
    const baseGap = Math.max(0.10, trigger - baseTarget);
    const deepFloor = Math.min(baseTarget, Math.max(0.35, baseTarget * 0.68));
    const multiplier = nextStreak === 2 ? 1.0 : 1.5;
    const rawDeepened = Math.max(deepFloor, baseTarget - baseGap * multiplier);
    const effectiveTargetRatio = Math.min(baseTarget, Number(rawDeepened.toFixed(4)));
    return {
        nextStreak,
        effectiveTargetRatio,
        sawtoothDeepened: effectiveTargetRatio < baseTarget,
    };
}

export function decaySnipSawtoothStreak(
    prevStreak: number,
    turnsSinceLastSnip: number,
    minCooldownTurns: number,
    freeRewrite: boolean,
): number {
    if (freeRewrite || !Number.isFinite(prevStreak) || prevStreak <= 0) return 0;
    const windowTurns = Math.max(SAWTOOTH_WINDOW_MIN_TURNS, Math.max(0, Math.floor(minCooldownTurns)) * 2);
    if (!Number.isFinite(turnsSinceLastSnip) || turnsSinceLastSnip > windowTurns) return 0;
    return Math.floor(prevStreak);
}

interface SuffixPruneCandidate {
    readonly kind?: string;
    readonly messageIndex: number;
    readonly savedTokens: number;
}

interface SuffixGateDecision {
    readonly allow: boolean;
    readonly reason: string;
    readonly rewriteCostUnits?: number;
}

interface SuffixPruneInput<C extends SuffixPruneCandidate, D extends SuffixGateDecision> {
    readonly candidates: readonly C[];
    /** Price each economic suffix before bounding the affected prefix. Free rewrites retain their raw floors. */
    readonly scaleSavings?: (raw: number, media: number) => number;
    readonly messageTokens: readonly number[];
    readonly cachedPrefixTokens: number;
    readonly freeRewrite: boolean;
    readonly freeRewriteFromIndex?: number;
    readonly horizonTrial?: { turns: number; observe: boolean };
    readonly evaluateGate: (pendingSavingsTokens: number, affectedPrefixTokens: number, horizonTurns?: number) => D;
}

interface SuffixPruneSelection<C extends SuffixPruneCandidate, D extends SuffixGateDecision> {
    readonly gate: D;
    readonly selected: C[];
    readonly deferred: C[];
    readonly horizonComparison?: { baseline: number; proposed: number };
}

/**
 * Evaluate CADOC using the actual suffix invalidated starting at the earliest
 * mutated message (`firstIdx`), rather than charging the untouched stable
 * prefix `[0..firstIdx-1]` as a full rewrite.
 *
 * When a full hot-cache batch is rejected as `cadoc-unprofitable` (e.g. one
 * small early candidate poisons the prefix offset), scan suffixes from earliest
 * to latest `messageIndex` and select the highest-savings profitable tail
 * suffix while leaving early candidates untouched so the hot prefix stays intact.
 */
export function selectProfitablePruneSuffix<C extends SuffixPruneCandidate, D extends SuffixGateDecision>(
    input: SuffixPruneInput<C, D>,
): SuffixPruneSelection<C, D> {
    const { candidates, messageTokens, freeRewrite, evaluateGate } = input;
    const cachedPrefix = Math.max(0, Number.isFinite(input.cachedPrefixTokens) ? input.cachedPrefixTokens : 0);

    if (candidates.length === 0) {
        return { gate: evaluateGate(0, cachedPrefix), selected: [], deferred: [] };
    }

    if (freeRewrite) {
        if (
            typeof input.freeRewriteFromIndex === "number" &&
            Number.isFinite(input.freeRewriteFromIndex) &&
            input.freeRewriteFromIndex >= 0
        ) {
            const ordered = candidates.toSorted((a, b) => a.messageIndex - b.messageIndex);
            const floorIdx = input.freeRewriteFromIndex;
            const afterFold: C[] = [];
            const beforeFold: C[] = [];
            for (const c of ordered) {
                if (c.messageIndex >= floorIdx) afterFold.push(c);
                else beforeFold.push(c);
            }
            if (afterFold.length === 0) {
                return { gate: evaluateGate(0, cachedPrefix), selected: [], deferred: ordered };
            }
            const afterSavings = afterFold.reduce((sum, c) => sum + c.savedTokens, 0);
            const gate = evaluateGate(afterSavings, cachedPrefix);
            return gate.allow
                ? { gate, selected: afterFold, deferred: beforeFold }
                : { gate, selected: [], deferred: ordered };
        }
        const totalSavings = candidates.reduce((sum, c) => sum + c.savedTokens, 0);
        const gate = evaluateGate(totalSavings, cachedPrefix);
        return gate.allow
            ? { gate, selected: [...candidates], deferred: [] }
            : { gate, selected: [], deferred: [...candidates] };
    }

    const msgCount = messageTokens.length;
    const cumBefore = new Array<number>(msgCount + 1);
    cumBefore[0] = 0;
    for (let i = 0; i < msgCount; i++) {
        const tok = messageTokens[i] ?? 0;
        cumBefore[i + 1] = cumBefore[i]! + (Number.isFinite(tok) && tok > 0 ? tok : 0);
    }
    const totalMsgTokens = cumBefore[msgCount]!;

    const affectedPrefixFor = (firstIdx: number, subsetSavings: number): number => {
        const clampedIdx = Math.max(0, Math.min(Math.floor(firstIdx), msgCount));
        const stableTokens = cumBefore[clampedIdx] ?? 0;
        const affectedFrac =
            totalMsgTokens > 0
                ? Math.min(1, Math.max(0, (totalMsgTokens - stableTokens) / totalMsgTokens))
                : 1;
        return Math.min(cachedPrefix, Math.max(subsetSavings, Math.round(cachedPrefix * affectedFrac)));
    };

    const ordered = candidates.toSorted((a, b) => a.messageIndex - b.messageIndex);
    const suffixSavings = new Array<number>(ordered.length);
    let running = 0;
    let media = 0;
    for (let i = ordered.length - 1; i >= 0; i--) {
        const c = ordered[i]!;
        running += c.savedTokens;
        if (c.kind === "shed-old-media") media += c.savedTokens;
        suffixSavings[i] = input.scaleSavings?.(running, media) ?? running;
    }

    // Both horizons price the exact same suffixes. Neither evaluation mutates the ledger.
    const gateAt = (k: number, turns?: number) => {
        const savings = suffixSavings[k]!;
        return evaluateGate(savings, affectedPrefixFor(ordered[k]!.messageIndex, savings), turns);
    };
    const choose = (fullGate: D, turns?: number): SuffixPruneSelection<C, D> => {
        if (fullGate.allow) return { gate: fullGate, selected: ordered, deferred: [] };
        if (fullGate.reason === "cadoc-unprofitable") {
            for (let k = 1; k < ordered.length; k++) {
                if (ordered[k]!.messageIndex === ordered[k - 1]!.messageIndex) continue;
                const gate = gateAt(k, turns);
                if (gate.allow) return { gate, selected: ordered.slice(k), deferred: ordered.slice(0, k) };
                if (gate.reason === "below-min-savings") break;
            }
        }
        return { gate: fullGate, selected: [], deferred: ordered };
    };

    const fullGate = gateAt(0);
    const baseline = choose(fullGate);
    const trial = input.horizonTrial;
    if (!trial || !Number.isSafeInteger(trial.turns) || trial.turns < 1 || typeof trial.observe !== "boolean" ||
        fullGate.rewriteCostUnits === 0 ||
        (fullGate.reason !== "cadoc-profitable" && fullGate.reason !== "cadoc-unprofitable")) {
        return baseline;
    }
    const proposed = choose(gateAt(0, trial.turns), trial.turns);
    const sum = (selection: SuffixPruneSelection<C, D>) =>
        selection.selected.reduce((total, c) => total + c.savedTokens, 0);
    return {
        ...(trial.observe ? baseline : proposed),
        horizonComparison: { baseline: sum(baseline), proposed: sum(proposed) },
    };
}

/** Locate the earliest materialized fold-summary index (`acp_summary_<bid>`)
 *  for pending fold block IDs so fold-piggyback never mutates messages ahead
 *  of the fold boundary. Returns `undefined` when no pending block is found. */
export function findFoldFreeRewriteFromIndex(
    messages: readonly { id?: string }[],
    pendingFoldBlockIds?: readonly string[],
): number | undefined {
    if (!Array.isArray(pendingFoldBlockIds) || pendingFoldBlockIds.length === 0) return undefined;
    const wanted = new Set(pendingFoldBlockIds.map((bid) => `acp_summary_${bid}`));
    for (let i = 0; i < messages.length; i++) {
        const id = messages[i]?.id;
        if (typeof id === "string" && wanted.has(id)) return i;
    }
    return undefined;
}

/** Deduct static system-prompt/tool overhead from a raw cached-prefix baseline
 *  so CADOC prices only the mutable message prefix. */
export function resolveCachedPrefixForPrune(rawCachedPrefix: number, systemPromptTokens: unknown): number {
    const raw = Number.isFinite(rawCachedPrefix) && rawCachedPrefix > 0 ? rawCachedPrefix : 0;
    const sys = typeof systemPromptTokens === "number" && Number.isFinite(systemPromptTokens) && systemPromptTokens > 0
        ? systemPromptTokens
        : 0;
    return Math.max(0, raw - sys);
}

interface SessionPruneContextInput {
    readonly sessionMetadata: Record<string, unknown>;
    readonly sessionStats: {
        lastInputTokens?: number;
        lastInputTokensSource?: string;
        lastInputTokensModel?: string;
        compressCreditTokens?: number;
        pendingFoldUsage?: boolean;
    };
    readonly sessionTransient?: {
        lastPreparedModel?: string;
        settledBody?: { endedWithLoopFrames?: boolean };
        settledHotTailAnchor?: HotTailAnchorSlot;
        unsettledArchiveSavingsByRawId?: Map<string, number>;
    };
    readonly bpLedger: { lastModel?: string; lastPassAtMs?: number };
    readonly model: string | undefined;
    readonly internalRebuild: boolean;
    readonly tokenCountSource: "usage" | "estimate";
    readonly postRebuildAnchor?: boolean;
    readonly preTurnRewriteHandled: boolean;
    readonly latchedEntries?: ReadonlyArray<{ text?: string; imageBase64?: string }>;
}

interface SessionPruneContext {
    readonly currentModel?: string;
    readonly previousModel?: string;
    readonly lastLedgerAt?: number;
    readonly hotTailAnchorTokens?: number;
    readonly hotTailCachedTokens?: number;
    readonly hotTailAnchorTailId?: string;
    readonly hotTailTrailingOverheadTokens: number;
}

/** Resolve previous upstream model (for Wave 4.1) and authoritative Gemini 4
 *  prompt-token anchor (for Wave 4.2) from session metadata/ledger/transient
 *  state without false triggers from title-gen, retries, or stale anchors. */
export function resolveSessionPruneContext(input: SessionPruneContextInput): SessionPruneContext {
    const rawCurrent = input.model ?? (typeof input.sessionMetadata.lastModel === "string" ? input.sessionMetadata.lastModel : undefined);
    const currentModel = normalizeModelCacheIdentity(rawCurrent);
    const ledMeta = input.sessionMetadata.cacheLedger as
        | {
              lastKnownModel?: unknown;
              lines?: Array<{ seq?: unknown; at?: unknown; input?: unknown; cached?: unknown; model?: unknown; unk?: unknown }>;
          }
        | undefined;
    const lines = Array.isArray(ledMeta?.lines) ? ledMeta.lines : [];
    const lastLine = lines.length > 0 ? lines[lines.length - 1] : undefined;
    const lastLedgerAt =
        typeof lastLine?.at === "number" && Number.isFinite(lastLine.at) && lastLine.at > 0
            ? lastLine.at
            : undefined;
    const ledgerModel = normalizeModelCacheIdentity(
        typeof ledMeta?.lastKnownModel === "string" ? ledMeta.lastKnownModel : undefined,
    );
    const bpModel = normalizeModelCacheIdentity(input.bpLedger.lastModel);
    const statsModel = normalizeModelCacheIdentity(input.sessionStats.lastInputTokensModel);
    const transientPrev = normalizeModelCacheIdentity(input.sessionTransient?.lastPreparedModel);

    let previousModel: string | undefined;
    if (transientPrev) {
        previousModel = transientPrev;
    } else if (
        ledgerModel &&
        (!bpModel || (lastLedgerAt !== undefined && lastLedgerAt > (input.bpLedger.lastPassAtMs ?? 0)))
    ) {
        previousModel = ledgerModel;
    } else {
        previousModel = bpModel ?? ledgerModel ?? statsModel;
    }

    let currentLatchedOverhead = 0;
    if (input.latchedEntries && input.latchedEntries.length > 0) {
        for (const entry of input.latchedEntries) {
            if (typeof entry.imageBase64 === "string" && entry.imageBase64.length > 0) {
                currentLatchedOverhead += GEMINI4_CACHE_BLOCK_TOKENS;
            }
            if (typeof entry.text === "string" && entry.text.length > 0) {
                currentLatchedOverhead += conservativeGeminiTextTokens(entry.text) + HOT_TAIL_PER_MESSAGE_FRAMING_TOKENS;
            }
        }
    }

    const settledAnchor = input.sessionTransient?.settledHotTailAnchor;
    let hotTailAnchorTokens: number | undefined;
    let hotTailCachedTokens: number | undefined;
    let hotTailAnchorTailId: string | undefined;
    let hotTailTrailingOverheadTokens = currentLatchedOverhead;
    const sw = detectCrossModelSwitch(previousModel, currentModel);
    const canUseUsageAnchor =
        !input.internalRebuild &&
        !sw.switched &&
        !input.preTurnRewriteHandled &&
        !input.postRebuildAnchor &&
        input.tokenCountSource === "usage" &&
        input.sessionStats.lastInputTokensSource === "usage" &&
        (input.sessionStats.compressCreditTokens ?? 0) === 0 &&
        input.sessionStats.pendingFoldUsage !== true &&
        input.sessionTransient?.settledBody?.endedWithLoopFrames !== true &&
        (input.sessionTransient?.unsettledArchiveSavingsByRawId?.size ?? 0) === 0 &&
        isGemini4Model(currentModel) &&
        settledAnchor !== undefined &&
        typeof settledAnchor.tailMessageId === "string" &&
        settledAnchor.tailMessageId.length > 0 &&
        (!settledAnchor.model || settledAnchor.model === currentModel);

    if (canUseUsageAnchor) {
        // Strict latest-line rule: never skip back past a trailing unk:1 line,
        // and require 1:1 ledgerSeq parity with the promoted settled anchor.
        const latestMeasured =
            lastLine !== undefined &&
            lastLine.unk !== 1 &&
            typeof lastLine.input === "number" &&
            Number.isFinite(lastLine.input) &&
            lastLine.input > 0;
        if (latestMeasured) {
            const lineModel = normalizeModelCacheIdentity(typeof lastLine.model === "string" ? lastLine.model : undefined);
            const seqMatches =
                settledAnchor.ledgerSeq === undefined ||
                (typeof lastLine.seq === "number" && lastLine.seq === settledAnchor.ledgerSeq);
            if (seqMatches && (!lineModel || lineModel === currentModel)) {
                hotTailAnchorTokens = Math.floor(lastLine.input as number);
                hotTailCachedTokens =
                    typeof lastLine.cached === "number" && Number.isFinite(lastLine.cached) && lastLine.cached >= 0
                        ? Math.floor(lastLine.cached)
                        : undefined;
                hotTailAnchorTailId = settledAnchor.tailMessageId;
                hotTailTrailingOverheadTokens = Math.max(
                    currentLatchedOverhead,
                    finiteNonNegative(settledAnchor.trailingOverheadTokens, 0),
                );
            }
        }
    }

    return {
        ...(currentModel ? { currentModel } : {}),
        ...(previousModel ? { previousModel } : {}),
        ...(lastLedgerAt !== undefined ? { lastLedgerAt } : {}),
        ...(hotTailAnchorTokens !== undefined ? { hotTailAnchorTokens } : {}),
        ...(hotTailCachedTokens !== undefined ? { hotTailCachedTokens } : {}),
        ...(hotTailAnchorTailId ? { hotTailAnchorTailId } : {}),
        hotTailTrailingOverheadTokens,
    };
}

export function formatBatchPruneCommitDetail(res: {
    snipCommittedCount: number;
    snipSavingsTokens: number;
    snipSawtoothStreak?: number;
    idleColdTriggered: boolean;
    idleColdSource?: string;
    idleColdElapsedMs?: number;
    idleColdThresholdMs?: number;
    modelSwitchTriggered?: boolean;
    modelSwitchFrom?: string;
    modelSwitchTo?: string;
    hotTailCommittedCount?: number;
    hotTailSavingsTokens?: number;
    hotTailBoundary?: { unsealedTailTokens: number };
}): string {
    const parts: string[] = [];
    if (res.snipCommittedCount > 0) {
        parts.push(
            `, snip=${res.snipCommittedCount}/~${res.snipSavingsTokens} tok${(res.snipSawtoothStreak ?? 0) >= 2 ? ` streak=${res.snipSawtoothStreak}` : ""}`,
        );
    }
    if (res.idleColdTriggered && res.idleColdThresholdMs !== undefined) {
        parts.push(
            `, idle=${Math.round((res.idleColdElapsedMs ?? 0) / 60_000)}m>=${Math.round(res.idleColdThresholdMs / 60_000)}m[${res.idleColdSource ?? "static"}]`,
        );
    }
    if (res.modelSwitchTriggered && res.modelSwitchFrom && res.modelSwitchTo) {
        parts.push(`, modelSwitch=${res.modelSwitchFrom}->${res.modelSwitchTo}`);
    }
    if ((res.hotTailCommittedCount ?? 0) > 0) {
        const unsealed = res.hotTailBoundary ? ` unsealed=${res.hotTailBoundary.unsealedTailTokens}` : "";
        parts.push(`, hotTail=${res.hotTailCommittedCount}/~${res.hotTailSavingsTokens ?? 0} tok${unsealed}`);
    }
    return parts.join("");
}

interface BatchPruneRollbackSession {
    metadata: Record<string, unknown>;
    stats: { pendingFoldPrune?: boolean; pendingFoldBlockIds?: string[] };
    transient?: { lastPreparedModel?: string; unsettledArchiveSavingsByRawId?: Map<string, number>; lastBatchPruneDeferredSig?: string };
}

export interface BatchPruneRollbackSnapshot {
    readonly hadBatchPrune: boolean; readonly prevBatchPrune: unknown;
    readonly hadLastPreparedModel: boolean; readonly prevLastPreparedModel: string | undefined;
    readonly hadUnsettledArchiveSavings: boolean; readonly prevUnsettledArchiveSavings: Array<[string, number]> | undefined;
    readonly prevPendingFoldPrune: boolean | undefined; readonly prevPendingFoldBlockIds: string[] | undefined;
    readonly hadLatchedNudges: boolean; readonly prevLatchedNudges: unknown;
    recycledLatchedNudges: boolean; applied: boolean; settled: boolean;
}

const pendingTurnRollbackBySession = new WeakMap<object, BatchPruneRollbackSnapshot>();
const rollbackByPrepared = new WeakMap<object, BatchPruneRollbackSnapshot>();

/** Capture pre-pass batch-prune & model-tracking state so a failed/aborted turn restores
 *  `metadata.batchPrune` and `transient.lastPreparedModel` without touching `contentStore`. */
export function captureBatchPruneRollback(session: BatchPruneRollbackSession, internalRebuild: boolean): BatchPruneRollbackSnapshot | undefined {
    if (internalRebuild) {
        const inherited = pendingTurnRollbackBySession.get(session);
        return inherited && !inherited.applied && !inherited.settled ? inherited : undefined;
    }
    const prevUnsettled = session.transient?.unsettledArchiveSavingsByRawId;
    const snap: BatchPruneRollbackSnapshot = {
        hadBatchPrune: session.metadata.batchPrune !== undefined,
        prevBatchPrune: session.metadata.batchPrune !== undefined ? structuredClone(session.metadata.batchPrune) : undefined,
        hadLastPreparedModel: session.transient?.lastPreparedModel !== undefined,
        prevLastPreparedModel: session.transient?.lastPreparedModel,
        hadUnsettledArchiveSavings: prevUnsettled !== undefined,
        prevUnsettledArchiveSavings: prevUnsettled ? [...prevUnsettled.entries()] : undefined,
        prevPendingFoldPrune: session.stats.pendingFoldPrune,
        prevPendingFoldBlockIds: Array.isArray(session.stats.pendingFoldBlockIds) ? [...session.stats.pendingFoldBlockIds] : undefined,
        hadLatchedNudges: session.metadata.latchedNudges !== undefined,
        prevLatchedNudges: session.metadata.latchedNudges !== undefined ? structuredClone(session.metadata.latchedNudges) : undefined,
        recycledLatchedNudges: false, applied: false, settled: false,
    };
    pendingTurnRollbackBySession.set(session, snap);
    return snap;
}

export function attachBatchPruneRollback<T extends object>(prepared: T, snapshot: BatchPruneRollbackSnapshot | undefined): T {
    if (snapshot && !snapshot.applied && !snapshot.settled) rollbackByPrepared.set(prepared, snapshot);
    return prepared;
}

export function settleBatchPruneForPrepared(prepared: { session?: object } | null | undefined): void {
    if (!prepared) return;
    const snap = rollbackByPrepared.get(prepared);
    rollbackByPrepared.delete(prepared);
    if (!snap) return;
    snap.settled = true;
    if (prepared.session && pendingTurnRollbackBySession.get(prepared.session) === snap) pendingTurnRollbackBySession.delete(prepared.session);
}

export function rollbackBatchPruneSnapshot(session: BatchPruneRollbackSession, snap: BatchPruneRollbackSnapshot | undefined): boolean {
    if (!snap || snap.applied || snap.settled) return false;
    snap.applied = true;
    if (pendingTurnRollbackBySession.get(session) === snap) pendingTurnRollbackBySession.delete(session);
    const changed =
        snap.hadBatchPrune || session.metadata.batchPrune !== undefined || snap.recycledLatchedNudges || snap.prevPendingFoldPrune === true ||
        (snap.hadLastPreparedModel ? session.transient?.lastPreparedModel !== snap.prevLastPreparedModel : session.transient?.lastPreparedModel !== undefined) ||
        snap.hadUnsettledArchiveSavings || session.transient?.unsettledArchiveSavingsByRawId !== undefined;
    if (snap.hadBatchPrune) session.metadata.batchPrune = structuredClone(snap.prevBatchPrune);
    else delete session.metadata.batchPrune;
    if (snap.recycledLatchedNudges) {
        if (snap.hadLatchedNudges) session.metadata.latchedNudges = structuredClone(snap.prevLatchedNudges);
        else delete session.metadata.latchedNudges;
    }
    if (snap.hadLastPreparedModel) (session.transient ??= {}).lastPreparedModel = snap.prevLastPreparedModel;
    else if (session.transient) delete session.transient.lastPreparedModel;
    if (snap.hadUnsettledArchiveSavings) (session.transient ??= {}).unsettledArchiveSavingsByRawId = new Map(snap.prevUnsettledArchiveSavings);
    else if (session.transient) delete session.transient.unsettledArchiveSavingsByRawId;
    if (snap.prevPendingFoldPrune === true) {
        session.stats.pendingFoldPrune = true;
        if (snap.prevPendingFoldBlockIds !== undefined) session.stats.pendingFoldBlockIds = [...snap.prevPendingFoldBlockIds];
    }
    if (session.transient) delete session.transient.lastBatchPruneDeferredSig;
    return changed;
}

export function rollbackBatchPruneForPrepared(prepared: { session: BatchPruneRollbackSession } | null | undefined): boolean {
    if (!prepared?.session) return false;
    const snap = rollbackByPrepared.get(prepared);
    rollbackByPrepared.delete(prepared);
    return rollbackBatchPruneSnapshot(prepared.session, snap);
}
