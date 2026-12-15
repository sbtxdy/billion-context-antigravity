/**
 * Pure economic & sawtooth policy helpers for batch-prune.
 *
 * Kept dependency-free so `batch-prune.ts` stays within its file-size budget
 * and both policies can be tested and simulated deterministically in isolation.
 */

import type { PriceProfile } from "acp-kernel";

const SAWTOOTH_WINDOW_MIN_TURNS = 16;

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
    | "idle-cold-cache"
    | "emergency-snip"
    | "awaiting-compress"
    | "cooldown"
    | "below-min-savings"
    | "cadoc-unprofitable"
    | "cadoc-profitable";

interface BatchCommitGateInput {
    foldJustCommitted: boolean;
    idleColdCache?: boolean;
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

/**
 * CADOC economic breakeven & cooldown gate for batch history commits.
 * - Piggybacks immediately (`fold-piggyback`) when a compress fold just committed.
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
    readonly messageIndex: number;
    readonly savedTokens: number;
}

interface SuffixGateDecision {
    readonly allow: boolean;
    readonly reason: string;
}

interface SuffixPruneInput<C extends SuffixPruneCandidate, D extends SuffixGateDecision> {
    readonly candidates: readonly C[];
    readonly messageTokens: readonly number[];
    readonly cachedPrefixTokens: number;
    readonly freeRewrite: boolean;
    readonly freeRewriteFromIndex?: number;
    readonly evaluateGate: (pendingSavingsTokens: number, affectedPrefixTokens: number) => D;
}

interface SuffixPruneSelection<C extends SuffixPruneCandidate, D extends SuffixGateDecision> {
    readonly gate: D;
    readonly selected: C[];
    readonly deferred: C[];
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
            const ordered = candidates
                .map((c, idx) => ({ c, idx }))
                .sort((a, b) => (a.c.messageIndex !== b.c.messageIndex ? a.c.messageIndex - b.c.messageIndex : a.idx - b.idx))
                .map((x) => x.c);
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

    const ordered = candidates
        .map((c, idx) => ({ c, idx }))
        .sort((a, b) => (a.c.messageIndex !== b.c.messageIndex ? a.c.messageIndex - b.c.messageIndex : a.idx - b.idx))
        .map((x) => x.c);

    const suffixSavings = new Array<number>(ordered.length);
    let running = 0;
    for (let i = ordered.length - 1; i >= 0; i--) {
        running += ordered[i]!.savedTokens;
        suffixSavings[i] = running;
    }

    const fullSavings = suffixSavings[0]!;
    const fullAffected = affectedPrefixFor(ordered[0]!.messageIndex, fullSavings);
    const fullGate = evaluateGate(fullSavings, fullAffected);
    if (fullGate.allow) {
        return { gate: fullGate, selected: ordered, deferred: [] };
    }
    if (fullGate.reason !== "cadoc-unprofitable") {
        return { gate: fullGate, selected: [], deferred: ordered };
    }

    for (let k = 1; k < ordered.length; k++) {
        if (ordered[k]!.messageIndex === ordered[k - 1]!.messageIndex) continue;
        const subSavings = suffixSavings[k]!;
        const subAffected = affectedPrefixFor(ordered[k]!.messageIndex, subSavings);
        const subGate = evaluateGate(subSavings, subAffected);
        if (subGate.allow) {
            return {
                gate: subGate,
                selected: ordered.slice(k),
                deferred: ordered.slice(0, k),
            };
        }
        if (subGate.reason === "below-min-savings") {
            break;
        }
    }

    return { gate: fullGate, selected: [], deferred: ordered };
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
