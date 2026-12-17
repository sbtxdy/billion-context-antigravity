import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createContentStore, isStoredPlaceholderText } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import {
    applyBatchPrunePass,
    createBatchPruneLedger,
    evaluateBatchCommitGate,
} from "../src/batch-prune.js";
import {
    findFoldFreeRewriteFromIndex,
    resolveCachedPrefixForPrune,
    selectProfitablePruneSuffix,
} from "../src/batch-prune-policy.js";
import {
    clearNudgeIdleSuppression,
    evaluateSelfHealRound,
    nudgeSuppressed,
} from "../src/session-self-heal.js";
import { resolveModelEntryOnRoute } from "../src/config/routes.js";
import { _resetSessionsForTest, createSession } from "../src/session.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function makeText(tag: string, chars: number): string {
    const unit = `${tag}: deterministic payload line 0123456789abcdef\n`;
    return unit.repeat(Math.max(1, Math.ceil(chars / unit.length))).slice(0, chars);
}

function makeUserMsg(id: string, text: string): BiliMessage {
    return { id, role: "user", contentType: "text", text };
}

function makeGoogleCall(id: string, callId: string, toolName: string, args: Record<string, unknown>): BiliMessage {
    return {
        id,
        role: "assistant",
        contentType: "tool-call",
        toolName,
        toolCallId: callId,
        text: JSON.stringify(args),
        rawGoogleParts: [{ functionCall: { id: callId, name: toolName, args } }],
    };
}

function makeGoogleResult(id: string, callId: string, toolName: string, output: string, isError = false): BiliMessage {
    return {
        id,
        role: "tool",
        contentType: "tool-result",
        toolName,
        toolCallId: callId,
        toolIsError: isError || undefined,
        text: output,
        rawGoogleParts: [
            {
                functionResponse: {
                    id: callId,
                    name: toolName,
                    response: isError ? { error: output } : { output },
                },
            },
        ],
    };
}

test("fold-piggyback protects hot prefix ahead of freeRewriteFromIndex and defers pre-fold candidates", () => {
    const candidates = [
        { messageIndex: 1, savedTokens: 6_000, label: "before-fold" },
        { messageIndex: 6, savedTokens: 4_000, label: "after-fold" },
    ];
    const messageTokens = [1000, 7000, 1000, 1000, 500, 1000, 5000, 1000];
    const evalGate = (subSavings: number, affectedPrefix: number) =>
        evaluateBatchCommitGate({
            foldJustCommitted: true,
            pendingSavingsTokens: subSavings,
            cachedPrefixTokens: 100_000,
            affectedPrefixTokens: affectedPrefix,
            turnsSinceLastCommit: 0,
            config: { minCooldownTurns: 8, minSavingsTokens: 8_000, horizonTurns: 6 },
        });

    const split = selectProfitablePruneSuffix({
        candidates,
        messageTokens,
        cachedPrefixTokens: 100_000,
        freeRewrite: true,
        freeRewriteFromIndex: 4,
        evaluateGate: evalGate,
    });
    assert.equal(split.gate.allow, true);
    assert.equal(split.gate.reason, "fold-piggyback");
    assert.deepEqual(split.selected.map((c) => c.label), ["after-fold"]);
    assert.deepEqual(split.deferred.map((c) => c.label), ["before-fold"]);

    // When every candidate sits ahead of freeRewriteFromIndex, fold-piggyback must NOT fire
    const allBefore = selectProfitablePruneSuffix({
        candidates: [{ messageIndex: 1, savedTokens: 6_000, label: "before-fold" }],
        messageTokens,
        cachedPrefixTokens: 100_000,
        freeRewrite: true,
        freeRewriteFromIndex: 4,
        evaluateGate: evalGate,
    });
    assert.equal(allBefore.gate.allow, false);
    assert.equal(allBefore.gate.reason, "no-pending");
    assert.equal(allBefore.selected.length, 0);
    assert.equal(allBefore.deferred.length, 1);

    // End-to-end applyBatchPrunePass with materialized acp_summary_b2 boundary
    const fileA = "Showing lines 1-200 of 200\n" + makeText("file-a-content", 8_000);
    const fileB = "Showing lines 1-200 of 200\n" + makeText("file-b-content", 8_000);
    const msgs: BiliMessage[] = [
        makeUserMsg("u0", "start"),
        makeGoogleCall("c_pre1", "call_pre1", "read_file", { Path: "src/a.ts", StartLine: 1, EndLine: 200 }),
        makeGoogleResult("r_pre1", "call_pre1", "read_file", fileA),
        makeGoogleCall("c_pre2", "call_pre2", "read_file", { Path: "src/a.ts", StartLine: 1, EndLine: 200 }),
        makeGoogleResult("r_pre2", "call_pre2", "read_file", fileA),
        { id: "acp_summary_b2", role: "user", contentType: "text", text: "[Compressed summary b2]" },
        makeGoogleCall("c_post1", "call_post1", "read_file", { Path: "src/b.ts", StartLine: 1, EndLine: 200 }),
        makeGoogleResult("r_post1", "call_post1", "read_file", fileB),
        makeGoogleCall("c_post2", "call_post2", "read_file", { Path: "src/b.ts", StartLine: 1, EndLine: 200 }),
        makeGoogleResult("r_post2", "call_post2", "read_file", fileB),
        { id: "a_tail1", role: "assistant", contentType: "text", text: "analyzed b" },
        makeUserMsg("u_tail1", "continue 1"),
        { id: "a_tail2", role: "assistant", contentType: "text", text: "continuing" },
        makeUserMsg("u_tail2", makeText("tail-pad", 2_400)),
    ];
    const foldIdx = findFoldFreeRewriteFromIndex(msgs, ["b2"]);
    assert.equal(foldIdx, 5);
    assert.equal(findFoldFreeRewriteFromIndex(msgs, ["missing"]), undefined);
    assert.equal(findFoldFreeRewriteFromIndex(msgs, []), undefined);

    const res = applyBatchPrunePass(msgs, {
        config: { enabled: true, dedupReads: true, minSavingsTokens: 8_000, snipEnabled: false, idleColdMinutes: 0, preserveRecentMessages: 2 },
        ledger: createBatchPruneLedger(),
        foldJustCommitted: true,
        freeRewriteFromIndex: foldIdx,
        cachedPrefixTokens: 200_000,
    });
    assert.equal(res.gateReason, "fold-piggyback");
    assert.equal(res.committedNow, 1);
    assert.ok((res.firstMutatedIndex ?? -1) >= foldIdx!);
    assert.equal(res.messages.find((m) => m.id === "r_pre1")?.text, fileA, "pre-fold duplicate read must stay untouched");
    assert.notEqual(res.messages.find((m) => m.id === "r_post1")?.text, fileB, "post-fold duplicate read must piggyback");
});

test("selectProfitablePruneSuffix breaks early when suffix hits below-min-savings", () => {
    const calls: number[] = [];
    const candidates = [
        { messageIndex: 1, savedTokens: 6_000 },
        { messageIndex: 2, savedTokens: 3_000 },
        { messageIndex: 3, savedTokens: 1_000 },
        { messageIndex: 4, savedTokens: 500 },
    ];
    const res = selectProfitablePruneSuffix({
        candidates,
        messageTokens: [50_000, 6_000, 3_000, 1_000, 500, 1_000],
        cachedPrefixTokens: 200_000,
        freeRewrite: false,
        evaluateGate: (subSavings, affectedPrefix) => {
            calls.push(subSavings);
            return evaluateBatchCommitGate({
                foldJustCommitted: false,
                pendingSavingsTokens: subSavings,
                cachedPrefixTokens: 200_000,
                affectedPrefixTokens: affectedPrefix,
                turnsSinceLastCommit: 20,
                config: { minCooldownTurns: 8, minSavingsTokens: 8_000, horizonTurns: 6 },
            });
        },
    });
    assert.equal(res.gate.allow, false);
    assert.equal(res.gate.reason, "cadoc-unprofitable");
    // Full suffix (10_500 -> cadoc-unprofitable), then k=1 (4_500 -> below-min-savings -> break; never evaluates 1_500 or 500)
    assert.deepEqual(calls, [10_500, 4_500]);
});

test("idleColdCache uses Math.min(1000, minSavings) floor and preserves sawtooth streak when nothing commits", () => {
    const cfg = { minCooldownTurns: 8, minSavingsTokens: 8_000, horizonTurns: 6 };
    const tooSmall = evaluateBatchCommitGate({
        foldJustCommitted: false,
        idleColdCache: true,
        pendingSavingsTokens: 999,
        cachedPrefixTokens: 200_000,
        turnsSinceLastCommit: 1,
        config: cfg,
    });
    assert.equal(tooSmall.allow, false);
    assert.equal(tooSmall.reason, "below-min-savings");

    const atFloor = evaluateBatchCommitGate({
        foldJustCommitted: false,
        idleColdCache: true,
        pendingSavingsTokens: 1_000,
        cachedPrefixTokens: 200_000,
        turnsSinceLastCommit: 1,
        config: cfg,
    });
    assert.equal(atFloor.allow, true);
    assert.equal(atFloor.reason, "idle-cold-cache");
    assert.equal(atFloor.rewriteCostUnits, 0);

    // Lower configured minSavingsTokens (< 1000) still wins via Math.min(1000, minSavings)
    const lowerCfg = evaluateBatchCommitGate({
        foldJustCommitted: false,
        idleColdCache: true,
        pendingSavingsTokens: 500,
        cachedPrefixTokens: 200_000,
        turnsSinceLastCommit: 1,
        config: { minCooldownTurns: 8, minSavingsTokens: 500, horizonTurns: 6 },
    });
    assert.equal(lowerCfg.allow, true);
    assert.equal(lowerCfg.reason, "idle-cold-cache");

    // Idle cold-cache with zero committed candidates must NOT prematurely wipe recentSnipStreak
    const t0 = 1_700_000_000_000;
    const ledger = createBatchPruneLedger();
    ledger.turnCounter = 10;
    ledger.lastSnipTurn = 9;
    ledger.recentSnipStreak = 2;
    ledger.lastPassAtMs = t0;
    const noCommitRes = applyBatchPrunePass([makeUserMsg("u1", "hi"), makeUserMsg("u2", "there")], {
        config: { enabled: true, idleColdMinutes: 10, snipEnabled: false },
        ledger,
        nowMs: t0 + 15 * 60_000,
    });
    assert.equal(noCommitRes.committedNow, 0);
    assert.equal(noCommitRes.ledger.recentSnipStreak, 2, "uncommitted idle pass must not clear sawtooth streak");

    // Committed fold clears recentSnipStreak
    const foldResetRes = applyBatchPrunePass([makeUserMsg("u1", "hi"), makeUserMsg("u2", "there")], {
        config: { enabled: true, idleColdMinutes: 0, snipEnabled: false },
        ledger,
        foldJustCommitted: true,
        nowMs: t0 + 60_000,
    });
    assert.equal(foldResetRes.ledger.recentSnipStreak, undefined, "fold commit must clear sawtooth streak");
});

test("snipExcludeToolsOnlyAtHardCliff keeps excludeTools intact at 89% and allows them at >=92% hard cliff", () => {
    const bashOut = makeText("bash-out", 12_000);
    const readOut = makeText("read-file-out", 24_000);
    const messages: BiliMessage[] = [
        makeUserMsg("u0", "start"),
        makeGoogleCall("c_bash", "call_bash", "bash", { command: "npm run lint" }),
        makeGoogleResult("r_bash", "call_bash", "bash", bashOut),
        makeGoogleCall("c_read", "call_read", "read_file", { Path: "src/app.ts" }),
        makeGoogleResult("r_read", "call_read", "read_file", readOut),
        makeUserMsg("u_recent1", "recent 1"),
        makeUserMsg("u_recent2", "recent 2"),
    ];
    const refByRawId: Record<string, string> = {
        u0: "m00001",
        c_bash: "m00002",
        r_bash: "m00003",
        c_read: "m00004",
        r_read: "m00005",
        u_recent1: "m00006",
        u_recent2: "m00007",
    };
    const baseOpts = {
        config: {
            enabled: true,
            dedupReads: false,
            dedupCommands: false,
            purgeErrorInputs: false,
            shedOldMedia: false,
            idleColdMinutes: 0,
            minSavingsTokens: 1_000,
            snipEnabled: true,
            snipTriggerRatio: 0.89,
            snipTargetRatio: 0.78,
            snipKeepRecentMessages: 2,
            snipMinToolTokens: 250,
        },
        ledger: createBatchPruneLedger(),
        cachedPrefixTokens: 40_000,
        modelContextLimit: 100_000,
        currentTokensReflectsReplay: true,
        hardCliffRatio: 0.92,
        refByRawId,
        allowCcrArchive: true,
        excludeTools: ["read_file"],
    };

    // At 89% (< 92% hardCliff): passA (bash) is snipped, passC (read_file) stays untouched
    const at89 = applyBatchPrunePass(messages, {
        ...baseOpts,
        contentStore: createContentStore(),
        currentTokens: 89_000,
        snipExcludeToolsOnlyAtHardCliff: true,
    });
    assert.equal(at89.gateReason, "emergency-snip");
    assert.equal(at89.snipCommittedCount, 1);
    assert.equal(at89.snipSoftExcludedCount, 0);
    assert.ok(isStoredPlaceholderText(at89.messages.find((m) => m.id === "r_bash")?.text ?? ""));
    assert.equal(at89.messages.find((m) => m.id === "r_read")?.text, readOut, "excludeTools must stay inline below hardCliff");

    // At 92% (>= 92% hardCliff): passC (read_file) is unlocked to reach targetRatio
    const at92 = applyBatchPrunePass(messages, {
        ...baseOpts,
        contentStore: createContentStore(),
        currentTokens: 92_000,
        snipExcludeToolsOnlyAtHardCliff: true,
    });
    assert.equal(at92.gateReason, "emergency-snip");
    assert.equal(at92.snipCommittedCount, 2);
    assert.equal(at92.snipSoftExcludedCount, 1);
    assert.ok(isStoredPlaceholderText(at92.messages.find((m) => m.id === "r_read")?.text ?? ""));

    // Default (snipExcludeToolsOnlyAtHardCliff omitted/false) retains legacy behavior at 89%
    const legacyAt89 = applyBatchPrunePass(messages, {
        ...baseOpts,
        contentStore: createContentStore(),
        currentTokens: 89_000,
    });
    assert.equal(legacyAt89.snipCommittedCount, 2);
    assert.equal(legacyAt89.snipSoftExcludedCount, 1);
});

test("savingsScale prevents over-deep emergency snipping on high-density (>1x) token budgets", () => {
    const messages: BiliMessage[] = [makeUserMsg("u0", "start")];
    const refByRawId: Record<string, string> = { u0: "m00001" };
    let refSeq = 2;
    for (let i = 1; i <= 5; i++) {
        const callId = `call_${i}`;
        const cId = `c_${i}`;
        const rId = `r_${i}`;
        messages.push(makeGoogleCall(cId, callId, "bash", { command: `step-${i}` }));
        messages.push(makeGoogleResult(rId, callId, "bash", makeText(`cjk-dense-${i}`, 16_000)));
        refByRawId[cId] = `m${String(refSeq++).padStart(5, "0")}`;
        refByRawId[rId] = `m${String(refSeq++).padStart(5, "0")}`;
    }
    messages.push(makeUserMsg("u_tail1", "tail 1"), makeUserMsg("u_tail2", "tail 2"));
    refByRawId["u_tail1"] = `m${String(refSeq++).padStart(5, "0")}`;
    refByRawId["u_tail2"] = `m${String(refSeq++).padStart(5, "0")}`;

    const shared = {
        config: {
            enabled: true,
            dedupReads: false,
            dedupCommands: false,
            purgeErrorInputs: false,
            shedOldMedia: false,
            idleColdMinutes: 0,
            minSavingsTokens: 1_000,
            snipEnabled: true,
            snipTriggerRatio: 0.89,
            snipTargetRatio: 0.78,
            snipKeepRecentMessages: 2,
            snipMinToolTokens: 250,
        },
        ledger: createBatchPruneLedger(),
        cachedPrefixTokens: 50_000,
        modelContextLimit: 100_000,
        currentTokens: 90_000,
        currentTokensReflectsReplay: true,
        refByRawId,
        allowCcrArchive: true,
    };

    const unscaled = applyBatchPrunePass(messages, {
        ...shared,
        contentStore: createContentStore(),
        savingsScale: 1,
    });
    const scaled2x = applyBatchPrunePass(messages, {
        ...shared,
        contentStore: createContentStore(),
        savingsScale: 2,
    });
    assert.equal(unscaled.gateReason, "emergency-snip");
    assert.equal(scaled2x.gateReason, "emergency-snip");
    // Need to shed 12,000 tokens; each item saves ~3,850 raw -> unscaled needs 4 items, 2x scale needs only 2 items
    assert.ok(
        scaled2x.snipCommittedCount < unscaled.snipCommittedCount,
        `expected 2x savingsScale (${scaled2x.snipCommittedCount}) to snip fewer items than 1x (${unscaled.snipCommittedCount})`,
    );
    assert.equal(scaled2x.snipCommittedCount, 2);
});

test("clearNudgeIdleSuppression clears metadata.selfHeal, resets WeakMap idleStreak, and ignores plugin-lane-gone", () => {
    _resetSessionsForTest();
    try {
        const s = createSession("wave1-self-heal-idle");
        const logs: string[] = [];
        const log = (_lvl: "info" | "warn", msg: string) => { logs.push(msg); };

        // 5 consecutive idle nudged rounds arm nudge-idle / suppress-nudge
        for (let i = 0; i < 5; i++) {
            evaluateSelfHealRound(s, {
                pluginHeaderPresent: false,
                biliToolsDeclared: false,
                nudgeActive: true,
                biliToolUses: 0,
                degradeAvailable: true,
            }, log);
        }
        assert.equal(nudgeSuppressed(s), true);
        assert.deepEqual((s.metadata.selfHeal as { detected: string; action: string }).detected, "nudge-idle");

        // Clearing removes metadata.selfHeal and resets idleStreak to 0
        assert.equal(clearNudgeIdleSuppression(s), true);
        assert.equal(nudgeSuppressed(s), false);
        assert.equal(s.metadata.selfHeal, undefined);
        assert.equal(clearNudgeIdleSuppression(s), false, "second clear must return false");

        // 4 more idle rounds must NOT re-arm (proves WeakMap idleStreak reset to 0)
        for (let i = 0; i < 4; i++) {
            evaluateSelfHealRound(s, {
                pluginHeaderPresent: false,
                biliToolsDeclared: false,
                nudgeActive: true,
                biliToolUses: 0,
                degradeAvailable: true,
            }, log);
        }
        assert.equal(nudgeSuppressed(s), false);

        // 5th idle round re-arms cleanly
        evaluateSelfHealRound(s, {
            pluginHeaderPresent: false,
            biliToolsDeclared: false,
            nudgeActive: true,
            biliToolUses: 0,
            degradeAvailable: true,
        }, log);
        assert.equal(nudgeSuppressed(s), true);

        // Never touches plugin-lane-gone suppress-nudge remedies
        const zombie = createSession("wave1-self-heal-zombie");
        zombie.metadata.pluginAgent = "claude-code";
        for (let i = 0; i < 5; i++) {
            evaluateSelfHealRound(zombie, {
                pluginHeaderPresent: false,
                biliToolsDeclared: false,
                nudgeActive: true,
                biliToolUses: 0,
                degradeAvailable: false,
            }, log);
        }
        assert.equal(nudgeSuppressed(zombie), true);
        assert.equal((zombie.metadata.selfHeal as { detected: string }).detected, "plugin-lane-gone");
        assert.equal(clearNudgeIdleSuppression(zombie), false, "must never clear plugin-lane-gone");
        assert.equal(nudgeSuppressed(zombie), true);
    } finally {
        _resetSessionsForTest();
    }
});

test("resolveCachedPrefixForPrune deducts static systemPromptTokens safely and bili-antigravity.json matches Wave 1A targets", () => {
    assert.equal(resolveCachedPrefixForPrune(200_000, 35_000), 165_000);
    assert.equal(resolveCachedPrefixForPrune(20_000, 35_000), 0);
    assert.equal(resolveCachedPrefixForPrune(200_000, undefined), 200_000);

    const cfg = JSON.parse(readFileSync(path.join(REPO_ROOT, "bili-antigravity.json"), "utf8")) as {
        compress: {
            ccr: { minToolTokens: number; excludeTools: string[] };
            batchPrune: { idleColdMinutes: number; snipTriggerRatio: number; snipTargetRatio: number };
        };
        providers: Record<string, {
            compress: {
                outputHeadroomMaxPct: number;
                emergencyThresholdPercent: string;
                nudgeMinUsage: string;
                nudgeGrowthTokens: number;
                tierNudgeTokens: { t1: number };
                protectedLatestTools: string[];
                batchPrune: { idleColdMinutes?: number; snipTriggerRatio: number; snipTargetRatio: number };
            };
            models: Record<string, { compress?: Record<string, unknown> }>;
        }>;
    };

    assert.equal(cfg.compress.ccr.minToolTokens, 10_000);
    for (const tool of [
        "mcp_agyrs_agyrs_apply_edits",
        "update_steps",
        "update_focus",
        "manage_task",
        "ask_question",
        "mcp_win-explorer_explorer_ask_card",
    ]) {
        assert.ok(cfg.compress.ccr.excludeTools.includes(tool), `ccr.excludeTools missing ${tool}`);
    }
    assert.equal(cfg.compress.batchPrune.snipTriggerRatio, 0.89);
    assert.equal(cfg.compress.batchPrune.snipTargetRatio, 0.78);

    const ag = cfg.providers["https://daily-cloudcode-pa.googleapis.com"]!;
    assert.equal(ag.compress.outputHeadroomMaxPct, undefined);
    assert.equal(ag.compress.emergencyThresholdPercent, "92%");
    assert.equal(ag.compress.nudgeMinUsage, "54%");
    assert.equal(ag.compress.nudgeGrowthTokens, 110_000);
    assert.equal(ag.compress.tierNudgeTokens.t1, 140_000);
    assert.equal(ag.compress.batchPrune.idleColdMinutes, 30, "provider batchPrune sets 30m Gemini idleColdMinutes fallback");
    assert.equal(ag.compress.batchPrune.snipTriggerRatio, 0.89);
    assert.equal(ag.compress.batchPrune.snipTargetRatio, 0.78);

    const agRoute = ag as unknown as Parameters<typeof resolveModelEntryOnRoute>[0];
    for (const name of ["gemini-4-hydrogen", "gemini-4-hydrogen-high", "gemini-4-hydrogen-medium"]) {
        const resolved = resolveModelEntryOnRoute(agRoute, name).entry as { compress?: Record<string, unknown> } | undefined;
        assert.equal(resolved?.compress?.nudgeMinUsage, "60%", `${name} nudgeMinUsage`);
    }

    for (const name of ["claude-opus-5-5-high", "claude-sonnet-5-5", "claude-haiku-5-5"]) {
        const resolved = resolveModelEntryOnRoute(agRoute, name).entry as {
            compress?: {
                emergencyThresholdPercent?: string;
                nudgeGrowthTokens?: number;
                tierNudgeTokens?: { t1: number };
                batchPrune?: { idleColdMinutes?: number; snipTriggerRatio: number; snipTargetRatio: number };
            };
        } | undefined;
        assert.equal(resolved?.compress?.emergencyThresholdPercent, "90%", `${name} emergencyThresholdPercent`);
        assert.equal(resolved?.compress?.nudgeGrowthTokens, 130_000, `${name} nudgeGrowthTokens`);
        assert.deepEqual(resolved?.compress?.tierNudgeTokens, { t1: 180_000 }, `${name} tierNudgeTokens`);
        assert.deepEqual(resolved?.compress?.batchPrune, { idleColdMinutes: 10, snipTriggerRatio: 0.86, snipTargetRatio: 0.76 }, `${name} batchPrune`);
    }
});
