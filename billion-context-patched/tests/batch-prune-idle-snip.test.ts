import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
    applyRetrieve,
    buildStoredPlaceholder,
    createContentStore,
    createCore,
    defaultConfig,
    isStoredPlaceholderText,
    parseStoredPlaceholder,
    resolvePrompts,
    type Config,
} from "acp-kernel";
import { coreToGoogle, googleToCore, type BiliMessage, type GooglePart } from "acp-kernel/wire";
import {
    applyBatchPrunePass,
    createBatchPruneLedger,
    evaluateBatchCommitGate,
    replayBatchPruneCommitted,
} from "../src/batch-prune.js";
import { resolveModelEntryOnRoute } from "../src/config/routes.js";
import { base64ImageCost } from "../src/image-tokens.js";
import { applyLiveZoneIngestClean, createIngestCleanLedger } from "../src/ingest-clean.js";
import { loadOptions, parseCompressSettings, type CompressSettings } from "../src/config.js";
import { applyCompressSettings, mergeCompress } from "../src/compress-settings.js";
import { contentStoreOf, parseRetrieveSliceArgs, storeEffectiveCcr } from "../src/ccr-store.js";
import { effectiveTokenCountDetailed } from "../src/server/token-estimate.js";
import { prepareGoogle } from "../src/server/prepare-google.js";
import { stabilizeGoogleStrippedMediaToolResults } from "../src/server/google-media-stabilize.js";
import { reconcileFoldCoverage } from "../src/fold-reconcile.js";
import { _resetSessionsForTest, acquireInFlight, createSession, getSession, markDirty, releaseInFlight, resetSessionCompression, setPostRebuildAnchor } from "../src/session.js";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.js";
import { applyRanges } from "../src/stream.js";
import { parseCompressInput } from "../src/compress-tool.js";
import {
    getCacheLedger,
    noteForwardedBody,
    settleUsageReport,
} from "../src/cache-ledger.js";
import {
    _resetTtlCalibrationForTest,
    getConfirmedColdThresholdMs,
    getObservedWarmFloorMs,
    getTtlStatus,
    recordTtlObservation,
} from "../src/ttl-calibration.js";

const countTokens = (text: string) => Math.ceil(text.length / 4);

function makeText(tag: string, chars: number): string {
    const unit = `${tag}: payload line with details and metrics 0123456789\n`;
    return unit.repeat(Math.max(1, Math.ceil(chars / unit.length))).slice(0, chars);
}

function makeGoogleToolResult(
    id: string,
    callId: string,
    toolName: string,
    output: string,
    isError = false,
): BiliMessage {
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

function makeGoogleAssistantCall(
    id: string,
    callId: string,
    toolName: string,
    args: Record<string, unknown>,
    thoughtSignature?: string,
): BiliMessage {
    return {
        id,
        role: "assistant",
        contentType: "tool-call",
        toolName,
        toolCallId: callId,
        text: JSON.stringify(args),
        rawGoogleParts: [
            ...(thoughtSignature
                ? [{ thought: true, text: "thinking...", thoughtSignature }]
                : []),
            {
                functionCall: {
                    id: callId,
                    name: toolName,
                    args,
                },
                ...(thoughtSignature ? { thoughtSignature } : {}),
            },
        ],
    };
}

function makeUserMsg(id: string, text: string): BiliMessage {
    return { id, role: "user", contentType: "text", text };
}

test("evaluateBatchCommitGate enforces minSavingsTokens on idle-cold-cache and bypasses cooldown/CADOC once met", () => {
    const hot = evaluateBatchCommitGate({
        foldJustCommitted: false,
        idleColdCache: false,
        pendingSavingsTokens: 12_000,
        cachedPrefixTokens: 80_000,
        turnsSinceLastCommit: 1,
        config: { minCooldownTurns: 8, minSavingsTokens: 12_000, horizonTurns: 6 },
    });
    assert.equal(hot.allow, false);
    assert.equal(hot.reason, "cooldown");

    // Tiny savings (< min(1000, minSavings)) must NOT rewrite prefix even on idle cold-cache
    const coldTooSmall = evaluateBatchCommitGate({
        foldJustCommitted: false,
        idleColdCache: true,
        pendingSavingsTokens: 500,
        cachedPrefixTokens: 80_000,
        turnsSinceLastCommit: 1,
        config: { minCooldownTurns: 8, minSavingsTokens: 12_000, horizonTurns: 6 },
    });
    assert.equal(coldTooSmall.allow, false);
    assert.equal(coldTooSmall.reason, "below-min-savings");

    // Once savings meet minSavingsTokens, idle-cold-cache bypasses cooldown and CADOC breakeven
    const coldEnough = evaluateBatchCommitGate({
        foldJustCommitted: false,
        idleColdCache: true,
        pendingSavingsTokens: 12_000,
        cachedPrefixTokens: 200_000,
        turnsSinceLastCommit: 1,
        config: { minCooldownTurns: 8, minSavingsTokens: 12_000, horizonTurns: 6 },
    });
    assert.equal(coldEnough.allow, true);
    assert.equal(coldEnough.reason, "idle-cold-cache");
    assert.equal(coldEnough.rewriteCostUnits, 0);
});

test("idle cold-cache pass archives old tool results losslessly and replays byte-stably", () => {
    const t0 = 1_700_000_000_000;
    const oldOutput = makeText("old-shell-output", 4000);
    const errOutput = "TypeError: failed build\n" + makeText("err-trace", 4000);
    const recentOutput = makeText("recent-shell-output", 4000);

    const messages: BiliMessage[] = [
        makeUserMsg("u1", "start"),
        makeGoogleAssistantCall("c1", "call1", "bash", { command: "npm run lint" }),
        makeGoogleToolResult("r1", "call1", "bash", oldOutput),
        makeUserMsg("u2", "next"),
        makeGoogleAssistantCall("c2", "call2", "bash", { command: "npm test" }),
        makeGoogleToolResult("r2", "call2", "bash", errOutput, true),
        makeUserMsg("u3", "recent"),
        makeGoogleAssistantCall("c3", "call3", "bash", { command: "git status" }),
        makeGoogleToolResult("r3", "call3", "bash", recentOutput),
    ];

    const refByRawId: Record<string, string> = {
        r1: "m00003",
        r2: "m00006",
        r3: "m00009",
    };

    const config = {
        enabled: true,
        preserveRecentMessages: 2,
        idleColdMinutes: 10,
        idleMinToolTokens: 500,
        idleKeepRecentTools: 1,
        minSavingsTokens: 500, // meets savings floor while still bypassing CADOC breakeven & cooldown
        minCooldownTurns: 10,
    };

    // Pass 1 at t0: no prior lastPassAtMs -> hot cache, records lastPassAtMs, no idle fold
    const pass1 = applyBatchPrunePass(messages, {
        config,
        ledger: createBatchPruneLedger(),
        nowMs: t0,
        contentStore: createContentStore(),
        refByRawId,
        countTokens,
    });
    assert.equal(pass1.committedNow, 0);
    assert.equal(pass1.idleColdTriggered, false);
    assert.equal(pass1.ledger.lastPassAtMs, t0);
    assert.equal(pass1.messages[2]!.text, oldOutput);

    // Pass 2 at t0 + 5 min (< 10 min): still hot, no commit
    const pass2 = applyBatchPrunePass(messages, {
        config,
        ledger: pass1.ledger,
        nowMs: t0 + 5 * 60_000,
        contentStore: pass1.contentStore,
        refByRawId,
        countTokens,
    });
    assert.equal(pass2.committedNow, 0);
    assert.equal(pass2.idleColdTriggered, false);

    // Pass 2b at t0 + 16 min with a high minSavingsTokens floor: blocked (never gamble cache for tiny savings)
    const blockedSmall = applyBatchPrunePass(messages, {
        config: { ...config, minSavingsTokens: 50_000 },
        ledger: pass2.ledger,
        nowMs: t0 + 16 * 60_000,
        contentStore: pass2.contentStore,
        refByRawId,
        countTokens,
    });
    assert.equal(blockedSmall.committedNow, 0);
    assert.equal(blockedSmall.gateReason, "below-min-savings");
    assert.equal(blockedSmall.idleColdTriggered, false);

    // Pass 3 at t0 + 16 min (11 min idle >= 10 min) with minSavingsTokens met: idle cold-cache fires!
    const pass3 = applyBatchPrunePass(messages, {
        config,
        ledger: pass2.ledger,
        nowMs: t0 + 16 * 60_000,
        contentStore: pass2.contentStore,
        refByRawId,
        countTokens,
    });
    assert.equal(pass3.gateReason, "idle-cold-cache");
    assert.equal(pass3.idleColdTriggered, true);
    assert.equal(pass3.committedNow, 1);
    assert.equal(pass3.contentStoreChanged, true);

    // r1 was folded into a valid structured CCR placeholder; r2 (error) and r3 (recent) untouched
    const foldedText = pass3.messages[2]!.text!;
    assert.ok(isStoredPlaceholderText(foldedText));
    assert.equal(parseStoredPlaceholder(foldedText)?.ref, "m00003");
    assert.equal(pass3.messages[5]!.text, errOutput);
    assert.equal(pass3.messages[8]!.text, recentOutput);

    // Google wire functionResponse.response.output matches placeholder
    const fr = (pass3.messages[2]!.rawGoogleParts?.[0] as GooglePart | undefined)?.functionResponse;
    assert.equal((fr?.response as Record<string, unknown>)?.output, foldedText);

    // Original is 100% recoverable via applyRetrieve (full and sliced)
    const retrieved = applyRetrieve({
        store: pass3.contentStore!,
        ref: "m00003",
    });
    assert.equal(retrieved.ok, true);
    if (retrieved.ok) {
        assert.equal(retrieved.text, oldOutput);
    }

    // Pass 4 at +1 min: deterministic replay, byte-identical, no new commit
    const pass4 = applyBatchPrunePass(messages, {
        config,
        ledger: pass3.ledger,
        nowMs: t0 + 17 * 60_000,
        contentStore: pass3.contentStore,
        refByRawId,
        countTokens,
    });
    assert.equal(pass4.committedNow, 0);
    assert.equal(pass4.replayedCount, 1);
    assert.equal(pass4.messages[2]!.text, foldedText);
});

test("emergency snip triggers at 60%, stops at 48%, archives losslessly, preserves thoughts/calls/tail", () => {
    const t0 = 1_700_000_000_000;
    const out1 = makeText("tool-1", 12_000); // ~3000 tok
    const out2 = makeText("tool-2", 12_000); // ~3000 tok
    const out3 = makeText("tool-3", 12_000); // ~3000 tok
    const errOut = "FAIL tests/x.ts\n" + makeText("tool-err", 12_000); // ~3000 tok
    const tailOut = makeText("tool-tail", 12_000); // protected tail

    const messages: BiliMessage[] = [
        makeUserMsg("u1", "do task"),
        makeGoogleAssistantCall("c1", "id1", "bash", { command: "cmd1" }, "sig-thought-1"),
        makeGoogleToolResult("r1", "id1", "bash", out1),
        makeGoogleAssistantCall("c2", "id2", "bash", { command: "cmd2" }, "sig-thought-2"),
        makeGoogleToolResult("r2", "id2", "bash", out2),
        makeGoogleAssistantCall("c3", "id3", "bash", { command: "cmd3" }),
        makeGoogleToolResult("r3", "id3", "bash", errOut, true),
        makeGoogleAssistantCall("c4", "id4", "bash", { command: "cmd4" }),
        makeGoogleToolResult("r4", "id4", "bash", out3),
        makeUserMsg("u_tail", "keep going"),
        makeGoogleAssistantCall("c_tail", "id_tail", "bash", { command: "tail" }),
        makeGoogleToolResult("r_tail", "id_tail", "bash", tailOut),
    ];

    const refByRawId: Record<string, string> = {
        r1: "m00003",
        r2: "m00005",
        r3: "m00007",
        r4: "m00009",
        r_tail: "m00012",
    };

    const config = {
        enabled: true,
        snipEnabled: true,
        snipTriggerRatio: 0.6,
        snipTargetRatio: 0.48,
        snipKeepRecentMessages: 3, // protects u_tail, c_tail, r_tail
        snipMinToolTokens: 250,
    };

    // Below trigger (55% < 60%): no snip
    const below = applyBatchPrunePass(messages, {
        config,
        ledger: createBatchPruneLedger(),
        nowMs: t0,
        contentStore: createContentStore(),
        refByRawId,
        modelContextLimit: 50_000,
        currentTokens: 27_500, // 55%
        countTokens,
    });
    assert.equal(below.snipCommittedCount, 0);
    assert.equal(below.committedNow, 0);

    // Above trigger (64% = 32,000 >= 30,000; target = 48% = 24,000 -> needs ~8,000 tok saved)
    // Pass A has r1 (~3000), r2 (~3000), r4 (~3000) -> 3 non-error results suffice; r3 (error) stays verbatim!
    const snipped = applyBatchPrunePass(messages, {
        config,
        ledger: createBatchPruneLedger(),
        nowMs: t0,
        contentStore: createContentStore(),
        refByRawId,
        modelContextLimit: 50_000,
        currentTokens: 32_000,
        countTokens,
    });

    assert.equal(snipped.gateReason, "emergency-snip");
    assert.equal(snipped.snipCommittedCount, 3);
    assert.equal(snipped.contentStoreChanged, true);

    // Pass A archived r1, r2, r4; Pass B error r3 stayed verbatim because target was already met
    assert.ok(isStoredPlaceholderText(snipped.messages[2]!.text!));
    assert.ok(isStoredPlaceholderText(snipped.messages[4]!.text!));
    assert.equal(snipped.messages[6]!.text, errOut);
    assert.ok(isStoredPlaceholderText(snipped.messages[8]!.text!));

    // User messages, thoughtSignature, functionCall, and protected tail are strictly intact
    const c1Part0 = snipped.messages[1]!.rawGoogleParts?.[0] as GooglePart | undefined;
    const c1Part1 = snipped.messages[1]!.rawGoogleParts?.[1] as GooglePart | undefined;
    assert.equal(snipped.messages[0]!.text, "do task");
    assert.equal(c1Part0?.thought, true);
    assert.equal(c1Part0?.thoughtSignature, "sig-thought-1");
    assert.equal(c1Part1?.functionCall?.name, "bash");
    assert.equal(snipped.messages[9]!.text, "keep going");
    assert.equal(snipped.messages[11]!.text, tailOut);

    // All archived payloads are losslessly retrievable
    for (const [ref, expected] of [
        ["m00003", out1],
        ["m00005", out2],
        ["m00009", out3],
    ] as const) {
        const hit = applyRetrieve({ store: snipped.contentStore!, ref });
        assert.equal(hit.ok, true);
        if (hit.ok) assert.equal(hit.text, expected);
    }
});

test("bili-antigravity.json parses cleanly and merges Antigravity 89%/78% Gemini and 86%/76% Claude snip overrides", () => {
    const rawJson = JSON.parse(
        readFileSync(path.resolve(import.meta.dirname, "../../bili-antigravity.json"), "utf8"),
    ) as {
        compress: Record<string, unknown>;
        providers: Record<string, { compress?: Record<string, unknown>; models?: Record<string, { context?: number; compress?: Record<string, unknown> }> }>;
    };

    const globalParsed = parseCompressSettings(rawJson.compress);
    assert.ok(globalParsed, "global compress settings must validate");
    assert.equal(globalParsed.ccr?.minToolTokens, 10_000);
    assert.equal(globalParsed.ccr?.exemptErrors, true);
    assert.equal(globalParsed.ccr?.previewMode, "structured");
    assert.equal(globalParsed.ccr?.maxPreviewChars, 600);
    assert.equal(globalParsed.ccr?.maxPreviewLines, 12);
    assert.equal(globalParsed.batchPrune?.idleColdMinutes, 10);
    assert.equal(globalParsed.batchPrune?.snipEnabled, true);
    assert.equal(globalParsed.batchPrune?.snipTriggerRatio, 0.89);
    assert.equal(globalParsed.batchPrune?.snipTargetRatio, 0.78);

    const antigravity = rawJson.providers["https://daily-cloudcode-pa.googleapis.com"];
    const antigravityRaw = antigravity?.compress;
    assert.ok(antigravityRaw);
    const providerParsed = parseCompressSettings(antigravityRaw);
    assert.ok(providerParsed, "Antigravity provider compress settings must validate");

    const merged: CompressSettings = mergeCompress(globalParsed, providerParsed, undefined);
    assert.equal(merged.modelContextLimit, 512_000);
    const expectedProtectedLatestTools = [
        "update_steps",
        "manage_task",
        "manage_subagents",
        "exit_plan_mode",
        "enter_plan_mode",
        "update_focus",
        "invoke_subagent",
        "send_message",
        "ask_question",
        "mcp_win-explorer_explorer_ask_card",
        "mcp_win-explorer_explorer_show_files_inline",
        "notify_user",
    ];
    assert.deepEqual(merged.protectedLatestTools, expectedProtectedLatestTools);
    assert.equal(merged.batchPrune?.idleColdMinutes, 30);
    assert.equal(merged.batchPrune?.idleColdUseCalibratedTtl, true);
    assert.equal(merged.batchPrune?.idleColdTtlMultiplier, 1.4);
    assert.equal(merged.batchPrune?.snipEnabled, true);
    assert.equal(merged.batchPrune?.snipTriggerRatio, 0.89);
    assert.equal(merged.batchPrune?.snipTargetRatio, 0.78);

    const kernelCfg = applyCompressSettings(defaultConfig(512_000), 512_000, merged);
    assert.deepEqual(kernelCfg.protectedLatestTools, expectedProtectedLatestTools);
    assert.equal(kernelCfg.ccr?.minToolTokens, 10_000);
    assert.equal(kernelCfg.ccr?.exemptErrors, true);
    assert.equal(kernelCfg.ccr?.previewMode, "structured");
    assert.equal(kernelCfg.ccr?.maxPreviewChars, 600);
    assert.equal(kernelCfg.ccr?.maxPreviewLines, 12);
    assert.equal(kernelCfg.batchPrune?.idleColdMinutes, 30);
    assert.equal(kernelCfg.batchPrune?.idleColdUseCalibratedTtl, true);
    assert.equal(kernelCfg.batchPrune?.idleColdTtlMultiplier, 1.4);
    assert.equal(kernelCfg.batchPrune?.snipTriggerRatio, 0.89);
    assert.equal(kernelCfg.batchPrune?.snipTargetRatio, 0.78);
    assert.equal(kernelCfg.ingestClean?.redactSecrets, true);
    assert.equal(kernelCfg.compressAudit?.enabled, true);
    assert.equal(kernelCfg.compressAudit?.mode, "warn");
    assert.equal(kernelCfg.compressAudit?.dateGrounding, true);
    assert.equal(kernelCfg.compressAudit?.redactSecrets, true);

    const claudeModelRaw = (resolveModelEntryOnRoute(antigravity as Parameters<typeof resolveModelEntryOnRoute>[0], "claude-opus-5-5-high").entry as { compress?: unknown } | undefined)?.compress;
    assert.ok(claudeModelRaw);
    const claudeModelParsed = parseCompressSettings(claudeModelRaw);
    assert.ok(claudeModelParsed);
    const claudeMerged = mergeCompress(globalParsed, providerParsed, claudeModelParsed);
    assert.equal(claudeMerged.modelContextLimit, 840_000);
    assert.equal(claudeMerged.batchPrune?.idleColdMinutes, 10);
    assert.equal(claudeMerged.batchPrune?.idleColdUseCalibratedTtl, true);
    assert.equal(claudeMerged.batchPrune?.idleColdTtlMultiplier, 1.4);
    assert.equal(claudeMerged.batchPrune?.snipTriggerRatio, 0.86);
    assert.equal(claudeMerged.batchPrune?.snipTargetRatio, 0.76);

    // Invalid values rejected
    assert.equal(parseCompressSettings({ ccr: { previewMode: "xml" } }), undefined);
    assert.equal(parseCompressSettings({ ccr: { unknownTypoField: true } }), undefined);
    assert.equal(parseCompressSettings({ batchPrune: { snipTriggerRatio: 1.2 } }), undefined);
    assert.equal(parseCompressSettings({ batchPrune: { snipTriggerRatio: 0.5, snipTargetRatio: 0.7 } }), undefined);
    assert.equal(parseCompressSettings({ batchPrune: { horizonTurns: 0 } }), undefined);
    assert.equal(parseCompressSettings({ batchPrune: { idleColdMinutes: -5 } }), undefined);
    assert.equal(parseCompressSettings({ batchPrune: { idleColdUseCalibratedTtl: "yes" } }), undefined);
    assert.equal(parseCompressSettings({ batchPrune: { idleColdTtlMultiplier: 0.9 } }), undefined);
    assert.equal(parseCompressSettings({ batchPrune: { idleColdTtlMultiplier: 4.5 } }), undefined);
});

test("P0/P1 guards: ingestClean preserves CCR placeholders, replay deducts snip baseline, ACP tools & allowCcrArchive gated", () => {
    const t0 = 1_700_000_000_000;
    const rawHuge = makeText("huge-payload", 12_000);
    const acpRetrieveOut = makeText("retrieved-data", 4000);
    const regularOut = makeText("regular-out", 12_000);

    // 1. ingestClean must never overwrite a CCR stored placeholder via rawGoogleParts
    const ccrPlaceholder =
        '📦 [acp-stored #m00002 · shell output · 5,000 tok] `npm test`\n   → acp_retrieve("m00002") returns the full text';
    const placeholderMsg: BiliMessage = {
        ...makeGoogleToolResult("r_ccr", "call_ccr", "bash", rawHuge),
        text: ccrPlaceholder,
    };
    const cleaned = applyLiveZoneIngestClean([placeholderMsg], {
        config: { enabled: true },
        ledger: createIngestCleanLedger(),
    });
    assert.equal(cleaned.cleanedCount, 0);
    assert.equal(cleaned.messages[0]!.text, ccrPlaceholder);

    // 2. allowCcrArchive=false prevents emitting unretrievable placeholders during idle/snip
    const msgs: BiliMessage[] = [
        makeUserMsg("u1", "start"),
        makeGoogleAssistantCall("c1", "id1", "acp_retrieve", { ref: "m00002" }),
        makeGoogleToolResult("r_acp", "id1", "acp_retrieve", acpRetrieveOut),
        makeGoogleAssistantCall("c2", "id2", "bash", { command: "run" }),
        makeGoogleToolResult("r_ok", "id2", "bash", regularOut),
        makeUserMsg("u_tail", "tail"),
    ];
    const refs = { r_acp: "m00003", r_ok: "m00005" };

    const unarmed = applyBatchPrunePass(msgs, {
        config: {
            enabled: true,
            snipEnabled: true,
            snipTriggerRatio: 0.5,
            snipTargetRatio: 0.3,
            snipKeepRecentMessages: 1,
            snipMinToolTokens: 200,
        },
        ledger: createBatchPruneLedger(),
        nowMs: t0,
        contentStore: createContentStore(),
        allowCcrArchive: false,
        refByRawId: refs,
        modelContextLimit: 10_000,
        currentTokens: 7000,
        countTokens,
    });
    assert.equal(unarmed.snipCommittedCount, 0);
    assert.equal(unarmed.messages[4]!.text, regularOut);

    // 3. When armed, acp_retrieve result is excluded from emergency-snip, regularOut is snipped;
    //    on retry with un-deducted estimate baseline (currentTokensReflectsReplay=false), replay savings
    //    are deducted so emergency-snip does NOT double-fire.
    const armed = applyBatchPrunePass(msgs, {
        config: {
            enabled: true,
            snipEnabled: true,
            snipTriggerRatio: 0.5,
            snipTargetRatio: 0.3,
            snipKeepRecentMessages: 1,
            snipMinToolTokens: 200,
        },
        ledger: createBatchPruneLedger(),
        nowMs: t0,
        contentStore: createContentStore(),
        allowCcrArchive: true,
        refByRawId: refs,
        modelContextLimit: 10_000,
        currentTokens: 6000,
        currentTokensReflectsReplay: false,
        countTokens,
    });
    assert.equal(armed.snipCommittedCount, 1);
    assert.equal(armed.messages[2]!.text, acpRetrieveOut); // acp_retrieve excluded!
    assert.ok(isStoredPlaceholderText(armed.messages[4]!.text!)); // regularOut snipped!

    // Retry with same raw pre-prune estimate (6000): after deducting replayed ~2900 tok -> ~3100 < 5000 trigger!
    const retry = applyBatchPrunePass(msgs, {
        config: {
            enabled: true,
            snipEnabled: true,
            snipTriggerRatio: 0.5,
            snipTargetRatio: 0.3,
            snipKeepRecentMessages: 1,
            snipMinToolTokens: 200,
        },
        ledger: armed.ledger,
        nowMs: t0 + 10_000,
        contentStore: armed.contentStore,
        allowCcrArchive: true,
        refByRawId: refs,
        modelContextLimit: 10_000,
        currentTokens: 6000,
        currentTokensReflectsReplay: false,
        countTokens,
    });
    assert.equal(retry.snipCommittedCount, 0);
    assert.equal(retry.replayedCount, 1);
    assert.ok(retry.replayedSavingsTokens > 2000);

    // 4. replayBatchPruneCommitted reconciles re-stamped ref when contentStore moved m00005 -> m00008
    const restampedStore = {
        version: 1 as const,
        byHash: { ...armed.contentStore!.byHash },
        byRef: { m00008: { ...armed.contentStore!.byRef["m00005"]! } },
    };
    const replayed = replayBatchPruneCommitted(msgs, armed.ledger, {
        refByRawId: { r_ok: "m00008" },
        contentStore: restampedStore,
    });
    assert.equal(replayed.replayedCount, 1);
    assert.equal(parseStoredPlaceholder(replayed.messages[4]!.text!)?.ref, "m00008");
});

test("parseRetrieveSliceArgs extracts valid numeric/string slice arguments safely", () => {
    assert.deepEqual(
        parseRetrieveSliceArgs({ ref: "m00001", lineStart: 10, lineEnd: 40, pattern: "ERR", maxLines: 50 }),
        { lineStart: 10, lineEnd: 40, pattern: "ERR", maxLines: 50 },
    );
    assert.deepEqual(
        parseRetrieveSliceArgs({ ref: "m00001", lineStart: "bad", pattern: "" }),
        {},
    );
});

test("AC-H1 dedupReads matrix: ByteOffset paging never supersedes prior chunks; range subsumption & path norm hold", () => {
    const t0 = 1_700_000_000_000;
    const chunk0 = makeText("chunk-byte-0", 8000);
    const chunk1 = makeText("chunk-byte-46080", 8000);
    const chunk2 = makeText("chunk-byte-92160", 8000);
    const narrowRead = makeText("narrow-lines", 8000);
    const wideRead = makeText("wide-lines", 8000);
    const disjointRead = makeText("disjoint-lines", 8000);

    const messages: BiliMessage[] = [
        makeUserMsg("u0", "read large file in byte chunks"),
        makeGoogleAssistantCall("c_b0", "call_b0", "read_file", { Path: "D:\\repo\\src\\store.ts", StartLine: 1, EndLine: 800 }),
        makeGoogleToolResult("r_b0", "call_b0", "read_file", chunk0),
        makeGoogleAssistantCall("c_b1", "call_b1", "read_file", { Path: "D:\\repo\\src\\store.ts", StartLine: 1, EndLine: 800, ByteOffset: 46080 }),
        makeGoogleToolResult("r_b1", "call_b1", "read_file", chunk1),
        makeGoogleAssistantCall("c_b2", "call_b2", "read_file", { Path: "D:\\repo\\src\\store.ts", StartLine: 1, EndLine: 800, byte_offset: 92160 }),
        makeGoogleToolResult("r_b2", "call_b2", "read_file", chunk2),
        // Line-range subsumption (same default ByteOffset=0, Windows slash/drive-letter normalization)
        makeGoogleAssistantCall("c_narrow", "call_narrow", "read_file", { Path: "D:\\repo\\src\\utils.ts", StartLine: 10, EndLine: 50 }),
        makeGoogleToolResult("r_narrow", "call_narrow", "read_file", narrowRead),
        makeGoogleAssistantCall("c_disjoint", "call_disjoint", "read_file", { Path: "d:/repo/src/utils.ts", StartLine: 100, EndLine: 150 }),
        makeGoogleToolResult("r_disjoint", "call_disjoint", "read_file", disjointRead),
        makeGoogleAssistantCall("c_wide", "call_wide", "read_file", { Path: "d:/repo/src/utils.ts", StartLine: 1, EndLine: 80 }),
        makeGoogleToolResult("r_wide", "call_wide", "read_file", wideRead),
        makeUserMsg("u_tail", "analyze"),
    ];

    const res = applyBatchPrunePass(messages, {
        config: {
            enabled: true,
            dedupReads: true,
            purgeErrorInputs: false,
            shedOldMedia: false,
            preserveRecentMessages: 1,
            minSavingsTokens: 100,
        },
        ledger: createBatchPruneLedger(),
        foldJustCommitted: true,
        nowMs: t0,
        countTokens,
    });

    // All three byte-offset chunks of store.ts MUST survive verbatim
    assert.equal(res.messages[2]!.text, chunk0, "ByteOffset=0 chunk must NOT be overwritten by ByteOffset=46080");
    assert.equal(res.messages[4]!.text, chunk1, "ByteOffset=46080 chunk must NOT be overwritten by byte_offset=92160");
    assert.equal(res.messages[6]!.text, chunk2, "byte_offset=92160 chunk must stay intact");
    // utils.ts L10-L50 IS subsumed by L1-L80 (same default ByteOffset), while L100-L150 is disjoint and preserved
    assert.ok(res.messages[8]!.text!.includes("[acp-pruned: superseded read"), "narrow read subsumed by wider read must be pruned");
    assert.equal(res.messages[10]!.text, disjointRead, "disjoint line range must stay intact");
    assert.equal(res.messages[12]!.text, wideRead, "superseding wider read must stay intact");
});

test("AC-H1 purgeErrorInputs matrix: 0-failed logs & Error identifiers never falsely purged; real failed write inputs purged after minAgeTurns", () => {
    const t0 = 1_700_000_000_000;
    const bigContent = "export const payload = '" + "x".repeat(4000) + "';\n";
    const messages: BiliMessage[] = [
        makeUserMsg("u1", "run tests and edit"),
        // 1. Successful write whose result mentions Error class name (must NOT be treated as error)
        makeGoogleAssistantCall("c_ok_edit", "call_ok_edit", "edit_file", { Path: "src/errors.ts", Replacement: bigContent }),
        makeGoogleToolResult("r_ok_edit", "call_ok_edit", "edit_file", "Updated AuthError and ValidationError successfully."),
        // 2. Successful test run mentioning "0 failed" and "Error handling tests" (must NOT be treated as error)
        makeGoogleAssistantCall("c_ok_test", "call_ok_test", "run_command", { CommandLine: "npm test -- " + "a".repeat(3000) }),
        makeGoogleToolResult("r_ok_test", "call_ok_test", "run_command", "tests 42\npass 42\n0 failed\nAll Error recovery suites passed."),
        // 3. Genuine failed edit_file (no match found) -> old enough to purge large args
        makeGoogleAssistantCall("c_bad_edit", "call_bad_edit", "edit_file", { Path: "src/app.ts", Target: bigContent, Replacement: bigContent }),
        makeGoogleToolResult("r_bad_edit", "call_bad_edit", "edit_file", "Error: target not found in src/app.ts"),
        // 4. Genuine toolIsError=true write_file -> old enough to purge
        makeGoogleAssistantCall("c_bad_write", "call_bad_write", "write_file", { Path: "src/out.ts", Content: bigContent }),
        makeGoogleToolResult("r_bad_write", "call_bad_write", "write_file", "EACCES: permission denied", true),
        // Add turns so calls above exceed errorMinAgeTurns=2
        makeUserMsg("u2", "turn 2"),
        makeUserMsg("u3", "turn 3"),
        // 5. Recent failed edit_file within errorMinAgeTurns -> MUST NOT be purged yet
        makeGoogleAssistantCall("c_recent_bad", "call_recent_bad", "edit_file", { Path: "src/recent.ts", Target: bigContent, Replacement: bigContent }),
        makeGoogleToolResult("r_recent_bad", "call_recent_bad", "edit_file", "target not found", true),
        makeUserMsg("u4", "current turn"),
    ];

    const res = applyBatchPrunePass(messages, {
        config: {
            enabled: true,
            dedupReads: false,
            purgeErrorInputs: true,
            shedOldMedia: false,
            errorInputMinChars: 500,
            errorMinAgeTurns: 2,
            preserveRecentMessages: 1,
            minSavingsTokens: 100,
        },
        ledger: createBatchPruneLedger(),
        foldJustCommitted: true,
        nowMs: t0,
        countTokens,
    });

    assert.ok(res.messages[1]!.text!.includes("export const payload"), "successful edit mentioning Error class must keep input args");
    assert.ok(res.messages[3]!.text!.includes("npm test --"), "0-failed test run must keep command args");
    assert.ok(res.messages[5]!.text!.includes("[acp-pruned: oversized input field"), "old failed edit_file args must be purged");
    assert.ok(res.messages[7]!.text!.includes("[acp-pruned: oversized input field"), "old toolIsError write_file args must be purged");
    assert.ok(res.messages[11]!.text!.includes("export const payload"), "recent failed edit within errorMinAgeTurns must stay intact");
});

test("AC-H1 shedOldMedia matrix: unrecoverable images are strictly protected; recoverable old images shed cleanly", () => {
    const t0 = 1_700_000_000_000;
    const bigB64 = "A".repeat(20_000);
    const makeImgMsg = (id: string): BiliMessage => ({
        id,
        role: "user",
        contentType: "text",
        text: "[image]",
        imageBase64: bigB64,
        imageMediaType: "image/png",
        rawGoogleParts: [{ inlineData: { mimeType: "image/png", data: bigB64 } }],
    });

    const messages: BiliMessage[] = [
        makeUserMsg("u1", "turn 1"),
        makeImgMsg("img_unrecoverable"),
        makeUserMsg("u2", "turn 2"),
        makeImgMsg("img_recoverable"),
        makeUserMsg("u3", "turn 3"),
        makeUserMsg("u4", "turn 4"),
        makeUserMsg("u5", "turn 5"),
        makeImgMsg("img_recent"),
        makeUserMsg("u6", "turn 6"),
    ];

    const res = applyBatchPrunePass(messages, {
        config: {
            enabled: true,
            dedupReads: false,
            purgeErrorInputs: false,
            shedOldMedia: true,
            keepRecentMediaTurns: 2,
            preserveRecentMessages: 1,
            minSavingsTokens: 100,
        },
        ledger: createBatchPruneLedger(),
        foldJustCommitted: true,
        nowMs: t0,
        // Only img_recoverable and img_recent have canonical restore refs; img_unrecoverable does NOT.
        refByRawId: { img_recoverable: "m00004", img_recent: "m00008" },
        recoverableRefs: new Set(["m00004", "m00008"]),
        countTokens,
    });

    // Unrecoverable old image MUST NOT be shed (hard redline)
    assert.equal(res.messages[1]!.imageBase64, bigB64, "unrecoverable image must NEVER be shed");
    // Recoverable old image IS shed
    assert.equal(res.messages[3]!.imageBase64, undefined, "recoverable old image must shed inline bytes");
    assert.ok(res.messages[3]!.text!.includes("[acp-pruned: aged image"), "shed image must carry recovery marker");
    assert.ok(res.messages[3]!.text!.includes("m00004"), "shed image marker must cite canonical ref");
    // Recent recoverable image stays intact
    assert.equal(res.messages[7]!.imageBase64, bigB64, "recent image within keepRecentMediaTurns must stay intact");
});

test("AC-C2: anchoredSummary and selfCompactRubric config parsing, 3-level merge, and prompt injection switches", async () => {
    const { resolveCompressPrompts } = await import("../src/compress-settings.js");

    assert.equal(parseCompressSettings({ anchoredSummary: "yes" }), undefined);
    assert.equal(parseCompressSettings({ selfCompactRubric: 1 }), undefined);

    const g = parseCompressSettings({ anchoredSummary: true, selfCompactRubric: false })!;
    const p = parseCompressSettings({ selfCompactRubric: true })!;
    const m = parseCompressSettings({ anchoredSummary: false })!;
    const merged = mergeCompress(g, p, m);
    assert.equal(merged.anchoredSummary, false);
    assert.equal(merged.selfCompactRubric, true);

    const pNone = resolveCompressPrompts({
        anchoredSummary: false,
        selfCompactRubric: false,
    });
    assert.ok(!pNone.howToCompressRules.includes("ANCHORED SUMMARY STRUCTURE"));
    assert.ok(!pNone.tier2DistillRules.includes("ANCHORED SUMMARY STRUCTURE"));
    assert.ok(!pNone.compressPhilosophy.includes("Self-Compact Trigger Rubric"));

    const pAnchored = resolveCompressPrompts({
        anchoredSummary: true,
        selfCompactRubric: false,
    });
    assert.ok(pAnchored.howToCompressRules.includes("ANCHORED SUMMARY STRUCTURE"));
    assert.ok(pAnchored.tier2DistillRules.includes("ANCHORED SUMMARY STRUCTURE"));
    assert.ok(!pAnchored.compressPhilosophy.includes("Self-Compact Trigger Rubric"));

    const pBoth = resolveCompressPrompts({
        anchoredSummary: true,
        selfCompactRubric: true,
    });
    assert.ok(pBoth.howToCompressRules.includes("ANCHORED SUMMARY STRUCTURE"));
    assert.ok(pBoth.compressPhilosophy.includes("Self-Compact Trigger Rubric"));
});

test("AC-H3: shed-old-media strips aged screenshot from CCR-stored functionResponse without resurrecting raw text", () => {
    const t0 = 1_700_000_000_000;
    const raw20k = "RAW_UNARCHIVED_TOOL_PAYLOAD_SENTINEL_" + "z".repeat(24_000);
    const bigB64 = "B".repeat(20_000);
    const placeholder = buildStoredPlaceholder({
        ref: "m00003",
        kind: "tool output",
        tokens: 6000,
        head: "screenshot command summary",
        lines: 120,
        preview: "   │ summary line",
        retrieveToolName: "acp_retrieve",
    });
    assert.equal(isStoredPlaceholderText(placeholder), true);

    for (const inlineKey of ["inlineData", "inline_data"] as const) {
        const imgPart = inlineKey === "inlineData"
            ? { inlineData: { mimeType: "image/png", data: bigB64 } }
            : { inline_data: { mime_type: "image/png", data: bigB64 } };
        const buildMsgs = (): BiliMessage[] => [
            makeUserMsg("u1", "take screenshot"),
            makeGoogleAssistantCall("c1", "call_shot", "browser_shot", { url: "http://local" }),
            {
                id: "r_ccr_media",
                role: "tool",
                contentType: "tool-result",
                toolName: "browser_shot",
                toolCallId: "call_shot",
                text: placeholder,
                rawGoogleParts: [
                    {
                        functionResponse: {
                            id: "call_shot",
                            name: "browser_shot",
                            response: { output: raw20k },
                            parts: [imgPart] as unknown as Array<{ inlineData?: { mimeType: string; data: string } }>,
                        },
                    },
                ],
            },
            makeUserMsg("u2", "turn 2"),
            makeUserMsg("u3", "turn 3"),
            makeUserMsg("u4", "turn 4"),
            makeUserMsg("u5", "turn 5"),
        ];

        const first = applyBatchPrunePass(buildMsgs(), {
            config: {
                enabled: true,
                dedupReads: false,
                purgeErrorInputs: false,
                shedOldMedia: true,
                keepRecentMediaTurns: 2,
                preserveRecentMessages: 1,
                minSavingsTokens: 100,
            },
            ledger: createBatchPruneLedger(),
            foldJustCommitted: true,
            nowMs: t0,
            refByRawId: { r_ccr_media: "m00003" },
            recoverableRefs: new Set(["m00003"]),
            countTokens,
        });

        const outTool = first.messages[2]!;
        assert.equal(first.committedNow, 1, `${inlineKey}: should commit shed-old-media`);
        assert.ok(outTool.text!.includes("[acp-stored #m00003"), `${inlineKey}: must preserve CCR placeholder`);
        assert.ok(outTool.text!.includes("[acp-pruned: aged image"), `${inlineKey}: must include aged-media stub`);
        assert.ok(!outTool.text!.includes("RAW_UNARCHIVED_TOOL_PAYLOAD_SENTINEL_"), `${inlineKey}: must NEVER resurrect raw fr.response text`);
        const wireJson = JSON.stringify(coreToGoogle(first.messages));
        assert.ok(!wireJson.includes("RAW_UNARCHIVED_TOOL_PAYLOAD_SENTINEL_"), `${inlineKey}: wire output must NEVER contain resurrected raw text`);
        assert.ok(!wireJson.includes(bigB64), `${inlineKey}: wire output must strip aged screenshot bytes`);

        // Turn N+1 deterministic replay from raw client resend + CCR placeholder must stay byte-identical
        const replay = applyBatchPrunePass(buildMsgs(), {
            config: {
                enabled: true,
                dedupReads: false,
                purgeErrorInputs: false,
                shedOldMedia: true,
                keepRecentMediaTurns: 2,
                preserveRecentMessages: 1,
                minSavingsTokens: 100,
            },
            ledger: first.ledger,
            foldJustCommitted: false,
            nowMs: t0 + 1000,
            refByRawId: { r_ccr_media: "m00003" },
            recoverableRefs: new Set(["m00003"]),
            countTokens,
        });
        assert.equal(replay.replayedCount, 1);
        assert.equal(replay.messages[2]!.text, outTool.text, `${inlineKey}: replay must stay byte-identical`);
        assert.equal(JSON.stringify(coreToGoogle(replay.messages)), wireJson, `${inlineKey}: replayed wire output must stay byte-identical`);
    }
});

test("AC-H3: pendingFoldPrune is single-use and failed Round 2 cannot trigger phantom fold-piggyback on next turn", async () => {
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    try {
        const core = createCore();
        const prompts = resolvePrompts(undefined);
        const baseOpts = loadOptions({});
        const fakeReq = { headers: {} } as unknown as import("node:http").IncomingMessage;
        const cfg = applyCompressSettings(defaultConfig(200_000), 200_000, {
            ccr: { enabled: false },
            batchPrune: {
                enabled: true,
                dedupReads: true,
                purgeErrorInputs: false,
                shedOldMedia: false,
                preserveRecentMessages: 1,
                // High minSavingsTokens + cooldown so ONLY fold-piggyback can commit this small dedup-read
                minSavingsTokens: 50_000,
                minCooldownTurns: 10,
            },
        }) as Config;
        cfg.compress.minCompressRange = 50;
        cfg.preserveRecentMessages = 2;
        cfg.preserveRecentTokens = 200;

        // Part A: verify applyRanges arms BOTH pendingFoldUsage and pendingFoldPrune, and prepareGoogle consumes pendingFoldPrune once.
        const s1 = getSession("ac-h3-fold-prune-single-use");
        const dupContent = "line of source code ".repeat(60); // ~1200 chars -> ~300 tok (< 50k minSavingsTokens)
        const baseContents = [
            { role: "user", parts: [{ text: "session opening goal" }] },
            { role: "model", parts: [{ text: "opening reply" }] },
            { role: "user", parts: [{ text: "early turn " + "detail ".repeat(240) }] },
            { role: "model", parts: [{ text: "early reply " + "answer ".repeat(240) }] },
            { role: "model", parts: [{ functionCall: { id: "c_r1", name: "read_file", args: { Path: "src/foo.ts" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "c_r1", name: "read_file", response: { output: dupContent } } }] },
            { role: "model", parts: [{ functionCall: { id: "c_r2", name: "read_file", args: { Path: "src/foo.ts" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "c_r2", name: "read_file", response: { output: dupContent } } }] },
            { role: "model", parts: [{ text: "middle reply" }] },
            { role: "user", parts: [{ text: "latest" }] },
        ];
        const prepInit = await prepareGoogle(
            { contents: structuredClone(baseContents) },
            baseOpts,
            core,
            cfg,
            prompts,
            {},
            () => {},
            s1,
            false,
            200_000,
            "gemini-4-argon-high",
            true,
            false,
            "http://127.0.0.1:9999",
            fakeReq,
        );
        const bp0 = s1.metadata.batchPrune as { commits?: number };
        assert.equal(bp0?.commits ?? 0, 0, "without fold, small dedup-read stays deferred");

        // Commit a fold via applyRanges -> both pendingFoldUsage & pendingFoldPrune must be armed
        const r0 = s1.state.messageRefs.byRaw[prepInit.processedMessages[2]!.id]!;
        const r1 = s1.state.messageRefs.byRaw[prepInit.processedMessages[3]!.id]!;
        const foldRes = applyRanges(
            parseCompressInput({ content: [{ startId: r0, endId: r1, summary: "Early discussion summary covering initial setup details and baseline context.", topic: "Early" }] }),
            { core, config: cfg, messages: prepInit.processedMessages, compressMessages: prepInit.originalMessages, session: s1, log: () => {} },
        );
        assert.equal(foldRes.outcome, "applied");
        assert.equal(foldRes.blocksCreated, 1, `expected real fold block: ${foldRes.text}`);
        assert.equal(s1.stats.pendingFoldUsage, true);
        assert.equal(s1.stats.pendingFoldPrune, true);

        // Next prepareGoogle consumes pendingFoldPrune ONCE and commits the pending dedup-read
        await prepareGoogle(
            { contents: structuredClone(baseContents) },
            baseOpts,
            core,
            cfg,
            prompts,
            {},
            () => {},
            s1,
            false,
            200_000,
            "gemini-4-argon-high",
            true,
            false,
            "http://127.0.0.1:9999",
            fakeReq,
        );
        assert.equal(s1.stats.pendingFoldPrune, false, "pendingFoldPrune must be cleared after single use");
        assert.equal((s1.metadata.batchPrune as { commits?: number })?.commits, 1, "fold-piggyback committed once");

        // Next turn WITHOUT a new fold (even if pendingFoldUsage is still true) must NOT fire phantom fold-piggyback
        assert.equal(s1.stats.pendingFoldUsage, true, "simulating unsettled usage from failed Round 2");
        const turn3Contents = [
            ...structuredClone(baseContents),
            { role: "model", parts: [{ functionCall: { id: "c_b1", name: "read_file", args: { Path: "src/bar.ts" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "c_b1", name: "read_file", response: { output: dupContent } } }] },
            { role: "model", parts: [{ functionCall: { id: "c_b2", name: "read_file", args: { Path: "src/bar.ts" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "c_b2", name: "read_file", response: { output: dupContent } } }] },
            { role: "user", parts: [{ text: "turn 3" }] },
        ];
        await prepareGoogle(
            { contents: turn3Contents },
            baseOpts,
            core,
            cfg,
            prompts,
            {},
            () => {},
            s1,
            false,
            200_000,
            "gemini-4-argon-high",
            true,
            false,
            "http://127.0.0.1:9999",
            fakeReq,
        );
        assert.equal((s1.metadata.batchPrune as { commits?: number })?.commits, 1, "stale pendingFoldUsage with pendingFoldPrune=false must NOT trigger phantom fold-piggyback");
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

test("AC-H3: internalRebuild suppresses batchPrune.turnCounter increment", async () => {
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    try {
        const core = createCore();
        const prompts = resolvePrompts(undefined);
        const baseOpts = loadOptions({});
        const fakeReq = { headers: {} } as unknown as import("node:http").IncomingMessage;
        const cfg = applyCompressSettings(defaultConfig(200_000), 200_000, {
            ccr: { enabled: false },
            batchPrune: { enabled: true },
        }) as Config;
        const session = getSession("ac-h3-internal-rebuild-turn-counter");
        const body = { contents: [{ role: "user", parts: [{ text: "hello" }] }] };

        await prepareGoogle(structuredClone(body), baseOpts, core, cfg, prompts, {}, () => {}, session, false, 200_000, "gemini-4-argon-high", true, false, "http://127.0.0.1:9999", fakeReq);
        assert.equal((session.metadata.batchPrune as { turnCounter: number }).turnCounter, 1, "normal turn increments turnCounter to 1");

        await prepareGoogle(structuredClone(body), baseOpts, core, cfg, prompts, {}, () => {}, session, false, 200_000, "gemini-4-argon-high", true, false, "http://127.0.0.1:9999", fakeReq, true);
        assert.equal((session.metadata.batchPrune as { turnCounter: number }).turnCounter, 1, "internalRebuild=true must NOT advance turnCounter");

        await prepareGoogle(structuredClone(body), baseOpts, core, cfg, prompts, {}, () => {}, session, false, 200_000, "gemini-4-argon-high", true, false, "http://127.0.0.1:9999", fakeReq);
        assert.equal((session.metadata.batchPrune as { turnCounter: number }).turnCounter, 2, "next normal turn increments turnCounter to 2");
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

test("AC-H3: postRebuildAnchor sets currentTokensReflectsReplay=true without double-subtracting", async () => {
    // Part A: unit proof on applyBatchPrunePass
    const t0 = 1_700_000_000_000;
    const bigTool = makeText("log", 28_000); // ~7000 tok
    const messages: BiliMessage[] = [
        makeUserMsg("u1", "start"),
        makeGoogleToolResult("r_already_pruned", "call_old", "read_file", makeText("old", 1000)),
        makeGoogleAssistantCall("c_big", "call_big", "bash", { cmd: "run" }),
        makeGoogleToolResult("r_big", "call_big", "bash", bigTool),
        makeUserMsg("u2", "tail 1"),
        makeUserMsg("u3", "tail 2"),
    ];
    const seededLedger = {
        ...createBatchPruneLedger(),
        turnCounter: 5,
        committed: {
            r_already_pruned: {
                kind: "dedup-read" as const,
                stubText: "[acp-pruned: superseded read]",
                savedTokens: 15_000,
                committedAtTurn: 1,
            },
        },
    };
    const commonOpts = {
        config: {
            enabled: true,
            dedupReads: false,
            purgeErrorInputs: false,
            shedOldMedia: false,
            snipEnabled: true,
            snipTriggerRatio: 0.8,
            snipTargetRatio: 0.6,
            snipKeepRecentMessages: 2,
            snipMinToolTokens: 250,
            minSavingsTokens: 1000,
            minCooldownTurns: 0,
        },
        ledger: seededLedger,
        nowMs: t0,
        contentStore: createContentStore(),
        allowCcrArchive: true,
        refByRawId: { r_already_pruned: "m00002", r_big: "m00004" },
        modelContextLimit: 100_000,
        currentTokens: 82_000, // already post-replay (>= 80k trigger, but 82k - 15k = 67k < 80k if double-subtracted!)
        cachedPrefixTokens: 82_000,
        countTokens,
    };

    const doubleSub = applyBatchPrunePass(messages, { ...commonOpts, currentTokensReflectsReplay: false });
    assert.equal(doubleSub.snipCommittedCount, 0, "currentTokensReflectsReplay=false deducts 15k replay savings to 67k (<80k)");

    const accurate = applyBatchPrunePass(messages, { ...commonOpts, currentTokensReflectsReplay: true });
    assert.equal(accurate.snipCommittedCount, 1, "currentTokensReflectsReplay=true must NOT double-subtract replay savings and triggers snip at 82k");

    // Part B: prepareGoogle integration with postRebuildAnchor
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    try {
        const core = createCore();
        const prompts = resolvePrompts(undefined);
        const baseOpts = loadOptions({});
        const fakeReq = { headers: {} } as unknown as import("node:http").IncomingMessage;
        const ccrCfg = { enabled: true, minToolTokens: 50_000 };
        const cfg = applyCompressSettings(defaultConfig(100_000), 100_000, {
            ccr: ccrCfg,
            batchPrune: {
                enabled: true,
                dedupReads: false,
                purgeErrorInputs: false,
                shedOldMedia: false,
                snipEnabled: true,
                snipTriggerRatio: 0.8,
                snipTargetRatio: 0.6,
                snipKeepRecentMessages: 2,
                snipMinToolTokens: 250,
                minSavingsTokens: 1000,
                minCooldownTurns: 0,
            },
        }) as Config;
        const session = getSession("ac-h3-post-rebuild-anchor");
        storeEffectiveCcr(session, ccrCfg);
        const body = {
            contents: [
                { role: "user", parts: [{ text: "start" }] },
                { role: "model", parts: [{ functionCall: { id: "c_old", name: "read_file", args: { Path: "a.ts" } } }] },
                { role: "user", parts: [{ functionResponse: { id: "c_old", name: "read_file", response: { output: "old read content ".repeat(100) } } }] },
                { role: "model", parts: [{ functionCall: { id: "c_big", name: "bash", args: { cmd: "run" } } }] },
                { role: "user", parts: [{ functionResponse: { id: "c_big", name: "bash", response: { output: bigTool } } }] },
                { role: "model", parts: [{ text: "mid" }] },
                { role: "user", parts: [{ text: "tail" }] },
            ],
        };
        // Prime refs first, then seed a pre-existing committed prune entry (15k saved) + postRebuildAnchor (82k)
        const prime = await prepareGoogle(structuredClone(body), baseOpts, core, applyCompressSettings(defaultConfig(100_000), 100_000, { ccr: ccrCfg }) as Config, prompts, {}, () => {}, session, false, 100_000, "gemini-4-argon-high", true, false, "http://127.0.0.1:9999", fakeReq);
        const oldToolId = prime.processedMessages.find((m) => m.role === "tool" && m.toolName === "read_file")!.id;
        session.metadata.batchPrune = {
            ...createBatchPruneLedger(),
            turnCounter: 5,
            committed: {
                [oldToolId]: {
                    kind: "dedup-read",
                    stubText: "[acp-pruned: superseded read]",
                    savedTokens: 15_000,
                    committedAtTurn: 1,
                },
            },
        };
        setPostRebuildAnchor(session, 82_000);

        const prep = await prepareGoogle(structuredClone(body), baseOpts, core, cfg, prompts, {}, () => {}, session, false, 100_000, "gemini-4-argon-high", true, false, "http://127.0.0.1:9999", fakeReq);
        const bpAfter = prep.session.metadata.batchPrune as { lastSnipTurn?: number; committed?: Record<string, { kind: string }> };
        assert.ok(bpAfter.lastSnipTurn !== undefined, "postRebuildAnchor must set currentTokensReflectsReplay=true so emergency-snip fires at 82k without double-subtracting 15k");
        assert.ok(Object.values(bpAfter.committed ?? {}).some((e) => e.kind === "emergency-snip"));
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

test("AC-H3: resetSessionCompression clears stale batchPrune ledger", () => {
    const session = createSession("ac-h3-reset-clears-bp");
    session.metadata.batchPrune = {
        ...createBatchPruneLedger(),
        turnCounter: 12,
        commits: 3,
        committed: {
            old_msg: {
                kind: "emergency-snip",
                stubText: "[acp-stored #m00003]",
                savedTokens: 4000,
                committedAtTurn: 10,
            },
        },
    };
    session.stats.pendingFoldPrune = true;

    resetSessionCompression(session);

    assert.equal(session.metadata.batchPrune, undefined, "resetSessionCompression must delete stale batchPrune ledger");
    assert.equal(session.stats.pendingFoldPrune, undefined, "resetSessionCompression must clear pendingFoldPrune");
});

function makePngBase64(width: number, height: number, totalBytes = 400 * 1024): string {
    const buf = Buffer.alloc(Math.max(32, totalBytes));
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
    buf.writeUInt32BE(13, 8);
    buf.write("IHDR", 12, "ascii");
    buf.writeUInt32BE(width, 16);
    buf.writeUInt32BE(height, 20);
    return buf.toString("base64");
}

test("AC-R2-4 shedOldMedia pixel estimation: 400KB 1920x1080 PNG never inflates savedTokens, never breaks hot 100K cache via cadoc-profitable, and never poisons prefix estimate", async () => {
    const t0 = 1_700_000_000_000;
    const pngB64 = makePngBase64(1920, 1080, 400 * 1024);
    assert.ok(pngB64.length > 500_000, "test fixture must be a ~400KB PNG (~546K base64 chars)");
    assert.ok(base64ImageCost(pngB64, "pixels") <= 2805, "1920x1080 pixel tile cost must be <= 2805");

    const imgMsg: BiliMessage = {
        id: "img_real_png",
        role: "user",
        contentType: "text",
        text: "[image]",
        imageBase64: pngB64,
        imageMediaType: "image/png",
        rawGoogleParts: [{ inlineData: { mimeType: "image/png", data: pngB64 } }],
    };
    const messages: BiliMessage[] = [
        makeUserMsg("u1", "inspect screenshot"),
        imgMsg,
        makeUserMsg("u2", "turn 2"),
        makeUserMsg("u3", "turn 3"),
        makeUserMsg("u4", "turn 4"),
        makeUserMsg("u5", "turn 5"),
    ];

    // Part A: defaultEstimateImageTokens AND explicit pixel base64ImageCost under 100K hot cache
    for (const [label, estimator] of [
        ["default pixel estimator", undefined],
        ["explicit base64ImageCost(pixels)", (info: { base64: string }) => base64ImageCost(info.base64, "pixels")],
    ] as const) {
        const res = applyBatchPrunePass(messages, {
            config: {
                enabled: true,
                dedupReads: false,
                purgeErrorInputs: false,
                shedOldMedia: true,
                keepRecentMediaTurns: 2,
                preserveRecentMessages: 1,
                minSavingsTokens: 100, // low floor so CADOC breakeven itself decides
                minCooldownTurns: 0,
                horizonTurns: 6,
            },
            ledger: createBatchPruneLedger(),
            foldJustCommitted: false,
            cachedPrefixTokens: 100_000,
            nowMs: t0,
            refByRawId: { img_real_png: "m00002" },
            recoverableRefs: new Set(["m00002"]),
            countTokens,
            ...(estimator ? { estimateImageTokens: estimator } : {}),
        });
        assert.equal(res.committedNow, 0, `${label}: single aged PNG must NOT break 100K hot cache`);
        assert.equal(res.gateReason, "cadoc-unprofitable", `${label}: must reject via cadoc-unprofitable, not cadoc-profitable`);
        assert.equal(res.pendingCount, 1, `${label}: candidate still tracked as pending`);
        assert.ok(res.pendingSavingsTokens > 0 && res.pendingSavingsTokens <= 2805, `${label}: savedTokens (${res.pendingSavingsTokens}) must be pixel-bounded <= 2805`);
        assert.equal(res.messages[1]!.imageBase64, pngB64, `${label}: hot-cache image stays intact`);
    }

    // Part B: fallback estimatePrefixTokens (when cachedPrefixTokens & currentTokens omitted) must NOT poison emergency-snip watermark
    const noPoison = applyBatchPrunePass(
        [
            makeUserMsg("u1", "start"),
            imgMsg,
            makeGoogleAssistantCall("c1", "id1", "bash", { cmd: "echo ok" }),
            makeGoogleToolResult("r1", "id1", "bash", makeText("small-out", 2400)),
            makeUserMsg("u2", "turn 2"),
            makeUserMsg("u3", "turn 3"),
            makeUserMsg("u4", "turn 4"),
            makeUserMsg("u5", "turn 5"),
        ],
        {
            config: {
                enabled: true,
                dedupReads: false,
                purgeErrorInputs: false,
                shedOldMedia: true,
                keepRecentMediaTurns: 2,
                preserveRecentMessages: 1,
                minSavingsTokens: 8000,
                snipEnabled: true,
                snipTriggerRatio: 0.44,
                snipTargetRatio: 0.36,
                snipKeepRecentMessages: 1,
                snipMinToolTokens: 200,
            },
            ledger: createBatchPruneLedger(),
            foldJustCommitted: false,
            nowMs: t0,
            contentStore: createContentStore(),
            refByRawId: { img_real_png: "m00002", r1: "m00004" },
            recoverableRefs: new Set(["m00002"]),
            modelContextLimit: 100_000, // 44% trigger = 44K; old b64/4 (~136K) would poison baselineTokens and falsely fire snip
            countTokens,
        },
    );
    assert.equal(noPoison.snipCommittedCount, 0, "pixel image estimate must NOT poison fallback baselineTokens into false emergency-snip");
    assert.equal(noPoison.committedNow, 0, "must stay deferred below minSavingsTokens");

    // Part C: prepareGoogle wires pixel base64ImageCost into applyBatchPrunePass
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    try {
        const core = createCore();
        const prompts = resolvePrompts(undefined);
        const baseOpts = loadOptions({});
        const fakeReq = { headers: {} } as unknown as import("node:http").IncomingMessage;
        const cfg = applyCompressSettings(defaultConfig(200_000), 200_000, {
            ccr: { enabled: false },
            batchPrune: {
                enabled: true,
                dedupReads: false,
                purgeErrorInputs: false,
                shedOldMedia: true,
                keepRecentMediaTurns: 2,
                preserveRecentMessages: 1,
                minSavingsTokens: 100,
                minCooldownTurns: 0,
            },
        }) as Config;
        const session = getSession("ac-r2-4-prepare-google-pixel-shed");
        const body = {
            contents: [
                { role: "user", parts: [{ text: "screenshot" }, { inlineData: { mimeType: "image/png", data: pngB64 } }] },
                { role: "model", parts: [{ text: "ack 1" }] },
                { role: "user", parts: [{ text: "turn 2" }] },
                { role: "model", parts: [{ text: "ack 2" }] },
                { role: "user", parts: [{ text: "turn 3" }] },
                { role: "model", parts: [{ text: "ack 3" }] },
                { role: "user", parts: [{ text: "turn 4" }] },
                { role: "model", parts: [{ text: "ack 4" }] },
                { role: "user", parts: [{ text: "turn 5" }] },
            ],
        };
        // Prime refs first, then mark screenshot recoverable under a hot 100K usage cache
        const prime = await prepareGoogle(structuredClone(body), baseOpts, core, applyCompressSettings(defaultConfig(200_000), 200_000, { ccr: { enabled: false } }) as Config, prompts, {}, () => {}, session, false, 200_000, "gemini-4-argon-high", true, false, "https://daily-cloudcode-pa.googleapis.com", fakeReq);
        const imgMsgInSession = prime.originalMessages.find((m) => (m as BiliMessage).imageBase64 !== undefined)!;
        assert.ok(imgMsgInSession, "googleToCore must extract image message");
        const imgRef = session.state.messageRefs.byRaw[imgMsgInSession.id]!;
        assert.ok(imgRef, "image message must have a canonical ref");
        session.incomingImageIndex = new Map([[imgRef, [{ mediaType: "image/png", bytes: 400 * 1024, width: 1920, height: 1080, path: "fake.png" }]]]);
        session.stats.lastInputTokens = 100_000;
        session.stats.lastInputTokensSource = "usage";

        await prepareGoogle(structuredClone(body), baseOpts, core, cfg, prompts, {}, () => {}, session, false, 200_000, "gemini-4-argon-high", true, false, "https://daily-cloudcode-pa.googleapis.com", fakeReq);
        const bpMeta = session.metadata.batchPrune as { commits?: number; committed?: Record<string, unknown> } | undefined;
        assert.equal(bpMeta?.commits ?? 0, 0, "prepareGoogle must pass pixel estimateImageTokens so hot 100K cache does not falsely shed 400KB PNG");
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

test("AC-R2-4 dedupReads truncation guard: unbounded truncated read never deletes earlier L500-L800 slice, same unbounded reads dedup, and ingestClean(redactSecrets)+dedup-read composes safely", () => {
    const t0 = 1_700_000_000_000;
    const slice500To800 = "Showing lines 500-800 of 1200\n" + makeText("high-lines-500-800", 4000);
    const truncatedUnbounded = "Showing lines 1-420 of 1200\n" + makeText("truncated-1-420", 4000);
    const byteTruncatedUnbounded =
        "Partial read (lines 1-794 of 794). Showing bytes 0-46080 of 56043 in this line range, truncated at the 46080-byte limit. To read the rest of this line range, call this tool again with the same StartLine and EndLine and ByteOffset=46080.\n" +
        makeText("byte-truncated-part", 4000);
    const opaqueUnbounded = makeText("no-header-unbounded", 4000);
    const completeSmall = "Showing lines 1-80 of 80\n" + makeText("complete-small-file", 4000);
    const narrowSmall = "Showing lines 10-50 of 80\n" + makeText("narrow-small-file", 4000);
    const wholeRead1 = makeText("whole-v1", 4000);
    const wholeRead2 = makeText("whole-v2", 4000);

    const messages: BiliMessage[] = [
        makeUserMsg("u0", "inspect files"),
        // 1. High-line slice L500-L800 followed by unbounded read truncated at line 420 -> MUST KEEP L500-L800
        makeGoogleAssistantCall("c_hi1", "call_hi1", "read_file", { Path: "D:\\repo\\src\\big.ts", StartLine: 500, EndLine: 800 }),
        makeGoogleToolResult("r_hi1", "call_hi1", "read_file", slice500To800),
        makeGoogleAssistantCall("c_trunc1", "call_trunc1", "read_file", { Path: "D:\\repo\\src\\big.ts" }),
        makeGoogleToolResult("r_trunc1", "call_trunc1", "read_file", truncatedUnbounded),
        // 2. High-line slice L500-L800 followed by byte-truncated Partial read -> MUST KEEP L500-L800
        makeGoogleAssistantCall("c_hi2", "call_hi2", "read_file", { Path: "D:\\repo\\src\\bytecap.ts", StartLine: 500, EndLine: 800 }),
        makeGoogleToolResult("r_hi2", "call_hi2", "read_file", slice500To800),
        makeGoogleAssistantCall("c_trunc2", "call_trunc2", "read_file", { Path: "D:\\repo\\src\\bytecap.ts" }),
        makeGoogleToolResult("r_trunc2", "call_trunc2", "read_file", byteTruncatedUnbounded),
        // 3. High-line slice L500-L800 followed by headerless unbounded read (unproven coverage) -> MUST KEEP L500-L800
        makeGoogleAssistantCall("c_hi3", "call_hi3", "read_file", { Path: "D:\\repo\\src\\opaque.ts", StartLine: 500, EndLine: 800 }),
        makeGoogleToolResult("r_hi3", "call_hi3", "read_file", slice500To800),
        makeGoogleAssistantCall("c_trunc3", "call_trunc3", "read_file", { Path: "D:\\repo\\src\\opaque.ts" }),
        makeGoogleToolResult("r_trunc3", "call_trunc3", "read_file", opaqueUnbounded),
        // 4. Narrow L10-L50 followed by untruncated complete unbounded read (Showing lines 1-80 of 80) -> PRUNES L10-L50
        makeGoogleAssistantCall("c_sm1", "call_sm1", "read_file", { Path: "D:\\repo\\src\\small.ts", StartLine: 10, EndLine: 50 }),
        makeGoogleToolResult("r_sm1", "call_sm1", "read_file", narrowSmall),
        makeGoogleAssistantCall("c_sm2", "call_sm2", "read_file", { Path: "D:\\repo\\src\\small.ts" }),
        makeGoogleToolResult("r_sm2", "call_sm2", "read_file", completeSmall),
        // 5. Same unbounded default reads at same ByteOffset -> older unbounded read IS superseded
        makeGoogleAssistantCall("c_w1", "call_w1", "read_file", { Path: "D:\\repo\\src\\whole.ts" }),
        makeGoogleToolResult("r_w1", "call_w1", "read_file", wholeRead1),
        makeGoogleAssistantCall("c_w2", "call_w2", "read_file", { Path: "D:\\repo\\src\\whole.ts" }),
        makeGoogleToolResult("r_w2", "call_w2", "read_file", wholeRead2),
        makeUserMsg("u_tail", "done"),
    ];

    const res = applyBatchPrunePass(messages, {
        config: {
            enabled: true,
            dedupReads: true,
            purgeErrorInputs: false,
            shedOldMedia: false,
            preserveRecentMessages: 1,
            minSavingsTokens: 100,
        },
        ledger: createBatchPruneLedger(),
        foldJustCommitted: true,
        nowMs: t0,
        countTokens,
    });

    assert.equal(res.messages[2]!.text, slice500To800, "Showing lines 1-420 of 1200 must NEVER supersede earlier L500-L800 read");
    assert.equal(res.messages[6]!.text, slice500To800, "Partial byte-truncated read must NEVER supersede earlier L500-L800 read");
    assert.equal(res.messages[10]!.text, slice500To800, "headerless unbounded read must NEVER supersede earlier L500-L800 read");
    assert.ok(res.messages[14]!.text!.includes("[acp-pruned: superseded read"), "untruncated complete unbounded read (1-80 of 80) supersedes L10-L50");
    assert.equal(res.messages[16]!.text, completeSmall);
    assert.ok(res.messages[18]!.text!.includes("[acp-pruned: superseded read"), "same unbounded default read supersedes earlier unbounded default read");
    assert.equal(res.messages[20]!.text, wholeRead2);

    // 6. Composition: ingestClean(redactSecrets) followed by dedup-read + Turn 2 deterministic replay
    const fakeAws = "AKIA" + "IOSFODNN7EXAMPLE";
    const envRaw = `AWS_ACCESS_KEY_ID=${fakeAws}\n` + makeText("env-setting", 1200);
    const buildEnvMsgs = (): BiliMessage[] => [
        makeUserMsg("u_env", "check env twice"),
        makeGoogleAssistantCall("c_env1", "call_env1", "read_file", { Path: ".env" }),
        makeGoogleToolResult("r_env1", "call_env1", "read_file", envRaw),
        makeGoogleAssistantCall("c_env2", "call_env2", "read_file", { Path: ".env" }),
        makeGoogleToolResult("r_env2", "call_env2", "read_file", envRaw),
        makeUserMsg("u_env_tail", "summarize"),
    ];

    const ic1 = applyLiveZoneIngestClean(buildEnvMsgs(), {
        config: { enabled: true, redactSecrets: true },
        ledger: createIngestCleanLedger(),
    });
    assert.equal(ic1.cleanedCount, 2);
    assert.equal(ic1.redactedCount, 2);
    const bp1 = applyBatchPrunePass(ic1.messages, {
        config: { enabled: true, dedupReads: true, purgeErrorInputs: false, shedOldMedia: false, preserveRecentMessages: 1, minSavingsTokens: 100 },
        ledger: createBatchPruneLedger(),
        foldJustCommitted: true,
        nowMs: t0,
        countTokens,
    });
    assert.ok(bp1.messages[2]!.text!.includes("[acp-pruned: superseded read"), "first .env read superseded by second");
    assert.ok(!JSON.stringify(bp1.messages).includes("IOSFODNN7EXAMPLE"), "composed ingestClean + dedup-read must leak zero raw secrets");
    assert.ok(bp1.messages[4]!.text!.includes("[REDACTED:aws_access_key:…MPLE]"), "surviving second .env read keeps redaction marker");

    // Turn 2 replay from raw client resend stays byte-identical with zero secret leakage
    const ic2 = applyLiveZoneIngestClean(buildEnvMsgs(), {
        config: { enabled: true, redactSecrets: true },
        ledger: ic1.ledger,
    });
    const bp2 = applyBatchPrunePass(ic2.messages, {
        config: { enabled: true, dedupReads: true, purgeErrorInputs: false, shedOldMedia: false, preserveRecentMessages: 1, minSavingsTokens: 100 },
        ledger: bp1.ledger,
        foldJustCommitted: false,
        nowMs: t0 + 1000,
        countTokens,
    });
    assert.equal(bp2.replayedCount, 1);
    assert.equal(JSON.stringify(coreToGoogle(bp2.messages)), JSON.stringify(coreToGoogle(bp1.messages)), "Turn 2 replay after ingestClean + dedup-read must be byte-identical");
});

test("AC-R2-5 prepareGoogle nudgeSuppressed suppresses routine nudges while exempting OVER-LIMIT and EMERGENCY pressure nudges", async () => {
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    try {
        const core = createCore();
        const prompts = resolvePrompts(undefined);
        const rawOpts = loadOptions({});
        const baseOpts = { ...rawOpts, compress: { ...rawOpts.compress, injectTool: true, injectNudge: true } };
        const fakeReq = { headers: {} } as unknown as import("node:http").IncomingMessage;
        const limit = 1_000_000;
        const cfg = applyCompressSettings(defaultConfig(limit), limit, {
            maxContextLimit: "40%",
            emergencyThresholdPercent: "46%",
            nudgeMinUsage: "35%",
            nudgeGrowthTokens: 1000,
            tierNudgeTokens: { t1: 1000 },
            ccr: { enabled: false },
        }) as Config;
        cfg.compress.minCompressRange = 50;
        cfg.preserveRecentMessages = 2;
        cfg.preserveRecentTokens = 200;

        const contents = Array.from({ length: 16 }, (_, i) => ({
            role: i % 2 === 0 ? "user" : "model",
            parts: [{ text: `turn ${i} ` + "payload ".repeat(600) }],
        }));

        const runAtUsage = async (sid: string, usageTokens: number) => {
            const session = createSession(sid);
            session.metadata.selfHeal = { detected: "nudge-idle", action: "suppress-nudge", since: Date.now() };
            session.state.nudge.lastPerMessageNudgeTokens = 10_000;
            session.stats.lastInputTokens = usageTokens;
            session.stats.lastInputTokensSource = "usage";
            const prep = await prepareGoogle(
                { contents: structuredClone(contents) },
                baseOpts,
                core,
                cfg,
                prompts,
                {},
                () => {},
                session,
                false,
                limit,
                "gemini-4-neon-xhigh",
                true,
                false,
                "https://daily-cloudcode-pa.googleapis.com",
                fakeReq,
            );
            return { session, prep };
        };

        // 37% (< 40% maxContextLimitPct): routine nudge MUST remain suppressed by self-heal
        const routine = await runAtUsage("ac-r2-5-routine-suppressed", 370_000);
        assert.equal(routine.prep.nudge?.shouldInject, true, "kernel armed routine nudge at 37%");
        assert.equal(routine.prep.nudge?.breakdown.overLimit, 0);
        assert.equal(routine.prep.nudgeOutcome, undefined, "nudgeSuppressed must suppress routine nudge below maxContextLimitPct");
        assert.equal(routine.session.state.nudge.lastNudgeShownTokens, 0, "suppressed routine nudge must roll back lastNudgeShownTokens");

        // 42% (>= 40% maxContextLimitPct): OVER-LIMIT pressure nudge MUST bypass nudgeSuppressed
        const overLimit = await runAtUsage("ac-r2-5-overlimit-exempt", 420_000);
        assert.equal(overLimit.prep.nudge?.shouldInject, true, "kernel armed OVER-LIMIT nudge at 42%");
        assert.equal(overLimit.prep.nudge?.breakdown.overLimit, 1);
        assert.equal(overLimit.prep.nudgeOutcome, "injected", "nudgeSuppressed must NEVER block OVER-LIMIT pressure nudge");

        // 48% (>= 46% emergencyThresholdPct): EMERGENCY pressure nudge MUST bypass nudgeSuppressed
        const emergency = await runAtUsage("ac-r2-5-emergency-exempt", 480_000);
        assert.equal(emergency.prep.nudge?.shouldInject, true, "kernel armed EMERGENCY nudge at 48%");
        assert.equal(emergency.prep.nudge?.breakdown.emergencyOverride, 1);
        assert.equal(emergency.prep.nudgeOutcome, "injected", "nudgeSuppressed must NEVER block EMERGENCY pressure nudge");
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

test("AC-R2-6 prepareGoogle pure SQLite writerOff + ingestClean keeps delta ingests on folded sessions without premature markDirty before snapshotMessages", async () => {
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    const prevPersist = process.env.BILI_PERSIST;
    const dir = mkdtempSync(path.join(tmpdir(), "bili-r2-6-sqlite-delta-"));
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_STORAGE_JSON_WRITER = "off";
    process.env.BILI_PERSIST = "1";

    _resetSessionsForTest();
    const store = new SessionStore({ dir, debounceMs: 1, enabled: true });
    _setStoreForTest(store);
    try {
        const shadow = (store as unknown as { shadow?: { stats: { ingests: number; deltaIngests: number } } }).shadow;
        assert.ok(shadow, "unified full store must have an active SQLite shadow engine");

        const core = createCore();
        const prompts = resolvePrompts(undefined);
        const baseOpts = loadOptions({});
        const fakeReq = { headers: {} } as unknown as import("node:http").IncomingMessage;
        const cfg = applyCompressSettings(defaultConfig(200_000), 200_000, {
            ccr: { enabled: false },
            ingestClean: { enabled: true, redactSecrets: true },
        }) as Config;
        cfg.compress.minCompressRange = 50;
        cfg.preserveRecentMessages = 2;
        cfg.preserveRecentTokens = 200;

        const session = getSession("ac-r2-6-sqlite-folded-delta");
        const contents: Array<{ role: string; parts: Array<{ text: string }> }> = [
            { role: "user", parts: [{ text: "opening goal" }] },
            { role: "model", parts: [{ text: "opening reply" }] },
            { role: "user", parts: [{ text: "early details " + "alpha ".repeat(240) }] },
            { role: "model", parts: [{ text: "early analysis " + "beta ".repeat(240) }] },
            { role: "user", parts: [{ text: "middle step " + "gamma ".repeat(120) }] },
            { role: "model", parts: [{ text: "middle reply " + "delta ".repeat(120) }] },
            { role: "user", parts: [{ text: "current turn 1" }] },
        ];

        // Turn 1: prime session & persist to SQLite (mirrors handle.ts acquireInFlight/releaseInFlight lifecycle)
        acquireInFlight(session);
        const p1 = await prepareGoogle(
            { contents: structuredClone(contents) },
            baseOpts,
            core,
            cfg,
            prompts,
            {},
            () => {},
            session,
            false,
            200_000,
            "gemini-4-argon-high",
            true,
            false,
            "https://daily-cloudcode-pa.googleapis.com",
            fakeReq,
        );
        releaseInFlight(session);

        // Fold early turns so foldResidentTail produces a short folded lastMessages after Turn 2
        const rStart = session.state.messageRefs.byRaw[p1.processedMessages[2]!.id]!;
        const rEnd = session.state.messageRefs.byRaw[p1.processedMessages[3]!.id]!;
        const foldRes = applyRanges(
            parseCompressInput({
                content: [{ startId: rStart, endId: rEnd, summary: "Condensed early details and initial analysis baseline.", topic: "Early" }],
            }),
            { core, config: cfg, messages: p1.processedMessages, compressMessages: p1.originalMessages, session, log: () => {} },
        );
        assert.equal(foldRes.outcome, "applied");
        assert.equal(foldRes.blocksCreated, 1);

        // Turn 2: persist folded state while inFlight>0, then releaseInFlight + settle triggers foldResidentTail -> lastMessagesFolded=true
        contents.push(
            { role: "model", parts: [{ text: "reply 1" }] },
            { role: "user", parts: [{ text: "turn 2 question" }] },
        );
        acquireInFlight(session);
        await prepareGoogle(
            { contents: structuredClone(contents) },
            baseOpts,
            core,
            cfg,
            prompts,
            {},
            () => {},
            session,
            false,
            200_000,
            "gemini-4-argon-high",
            true,
            false,
            "https://daily-cloudcode-pa.googleapis.com",
            fakeReq,
        );
        releaseInFlight(session);
        markDirty(session);
        await new Promise<void>((r) => setImmediate(r));
        assert.equal(session.lastMessagesFolded, true, "post-turn resident tail should be folded in idle state");

        // Turn 3 & Turn 4: every SQLite ingest during prepareGoogle MUST hit delta fast path (0 path=full fallbacks)
        for (const turnNum of [3, 4]) {
            contents.push(
                { role: "model", parts: [{ text: `reply ${turnNum - 1}` }] },
                { role: "user", parts: [{ text: `turn ${turnNum} follow-up` }] },
            );
            const ingestsBefore = shadow.stats.ingests;
            const deltasBefore = shadow.stats.deltaIngests;
            acquireInFlight(session);
            await prepareGoogle(
                { contents: structuredClone(contents) },
                baseOpts,
                core,
                cfg,
                prompts,
                {},
                () => {},
                session,
                false,
                200_000,
                "gemini-4-argon-high",
                true,
                false,
                "https://daily-cloudcode-pa.googleapis.com",
                fakeReq,
            );
            const ingestsDuring: number = shadow.stats.ingests - ingestsBefore;
            const deltasDuring: number = shadow.stats.deltaIngests - deltasBefore;
            assert.ok(ingestsDuring > 0, `Turn ${turnNum}: prepareGoogle must persist to SQLite`);
            assert.equal(
                deltasDuring,
                ingestsDuring,
                `Turn ${turnNum}: every SQLite ingest during prepareGoogle with ingestClean must hit delta fast path (got ${deltasDuring}/${ingestsDuring}, implying path=full fallback)`,
            );
            releaseInFlight(session);
            markDirty(session);
            await new Promise<void>((r) => setImmediate(r));
            assert.equal(session.lastMessagesFolded, true, `Turn ${turnNum}: post-turn idle tail re-folds cleanly`);
        }
    } finally {
        store.cancelAll();
        store.closeQuietly();
        _resetSessionsForTest();
        _resetStoreForTest();
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevWriter;
        if (prevPersist === undefined) delete process.env.BILI_PERSIST;
        else process.env.BILI_PERSIST = prevPersist;
        try {
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        } catch {
            /* best-effort cleanup on Windows */
        }
    }
});

test("AC-R3-H1: dedupReads truncation-first matrix and CCR stored-placeholder redline", () => {
    const t0 = 1_700_000_000_000;
    const fullBody = "Showing lines 1-1200 of 1200\n" + makeText("complete-file-1200-lines", 4_000);
    const fullFrom100 = "Showing lines 100-1200 of 1200\n" + makeText("complete-from-100", 4_000);
    const fullNoHeader = makeText("complete-no-header", 4_000);

    // 1. Parameterized same-start open-ended (no EndLine) matrix:
    //    older complete read vs newer truncated/partial/complete variants
    const matrix: Array<{
        name: string;
        path: string;
        startLine?: number;
        olderText: string;
        newerText: string;
        expectSuperseded: boolean;
    }> = [
        {
            name: "Partial read + byte limit header",
            path: "src/m_partial.ts",
            olderText: fullBody,
            newerText:
                "Partial read (lines 1-794 of 794). Showing bytes 0-46080 of 56043 in this line range, truncated at the 46080-byte limit. To read the rest of this line range, call this tool again with the same StartLine and EndLine and ByteOffset=46080.\n" +
                makeText("partial-read-body", 4_000),
            expectSuperseded: false,
        },
        {
            name: "Showing bytes ... truncated without Partial read prefix",
            path: "src/m_bytes.ts",
            olderText: fullBody,
            newerText: "Showing bytes 0-46080 of 56043, truncated\n" + makeText("bytes-truncated-body", 4_000),
            expectSuperseded: false,
        },
        {
            name: "Showing lines 1-420 of 1200 (silent line cap, no Partial/truncated wording)",
            path: "src/m_linescap.ts",
            olderText: fullBody,
            newerText: "Showing lines 1-420 of 1200\n" + makeText("lines-1-420-body", 4_000),
            expectSuperseded: false,
        },
        {
            name: "JSON-wrapped truncated: true flag",
            path: "src/m_json_trunc.ts",
            olderText: fullBody,
            newerText: JSON.stringify({ truncated: true, output: makeText("json-trunc-body", 4_000) }),
            expectSuperseded: false,
        },
        {
            name: "Same non-zero StartLine=100 without EndLine, newer truncated at line 500 of 1200",
            path: "src/m_start100_trunc.ts",
            startLine: 100,
            olderText: fullFrom100,
            newerText: "Showing lines 100-500 of 1200\n" + makeText("start100-trunc-body", 4_000),
            expectSuperseded: false,
        },
        {
            name: "Same non-zero StartLine=100 without EndLine, newer complete 100-1200 of 1200",
            path: "src/m_start100_full.ts",
            startLine: 100,
            olderText: fullFrom100,
            newerText: "Showing lines 100-1200 of 1200\n" + makeText("start100-full-v2", 4_000),
            expectSuperseded: true,
        },
        {
            name: "Same open-ended read, newer complete 1-80 of 80",
            path: "src/m_complete_hdr.ts",
            olderText: "Showing lines 1-80 of 80\n" + makeText("small-v1", 4_000),
            newerText: "Showing lines 1-80 of 80\n" + makeText("small-v2", 4_000),
            expectSuperseded: true,
        },
        {
            name: "Same open-ended read, newer untruncated headerless full content",
            path: "src/m_complete_plain.ts",
            olderText: fullNoHeader,
            newerText: makeText("complete-no-header-v2", 4_000),
            expectSuperseded: true,
        },
    ];

    const msgs: BiliMessage[] = [makeUserMsg("u0", "run dedupReads truncation-first matrix")];
    const olderMsgIndices: Array<{ name: string; idx: number; olderText: string; expectSuperseded: boolean }> = [];
    for (let i = 0; i < matrix.length; i++) {
        const tc = matrix[i]!;
        const args = tc.startLine !== undefined ? { Path: tc.path, StartLine: tc.startLine } : { Path: tc.path };
        msgs.push(makeGoogleAssistantCall(`c_old_${i}`, `call_old_${i}`, "read_file", args));
        const olderIdx = msgs.length;
        msgs.push(makeGoogleToolResult(`r_old_${i}`, `call_old_${i}`, "read_file", tc.olderText));
        msgs.push(makeGoogleAssistantCall(`c_new_${i}`, `call_new_${i}`, "read_file", args));
        msgs.push(makeGoogleToolResult(`r_new_${i}`, `call_new_${i}`, "read_file", tc.newerText));
        olderMsgIndices.push({ name: tc.name, idx: olderIdx, olderText: tc.olderText, expectSuperseded: tc.expectSuperseded });
    }

    // 2. CCR [acp-stored #mNNNNN] placeholder redline matrix:
    //    (a) older verbatim read vs newer CCR placeholder -> older MUST NOT be superseded
    //    (b) older CCR placeholder vs newer verbatim read -> older CCR handle MUST NOT be overwritten
    //    (c) both CCR placeholders -> neither modified
    const ccrPlaceholderNew = buildStoredPlaceholder({
        ref: "m00041",
        kind: "file read",
        tokens: 4_500,
        head: "export function alpha() {}",
        command: "read_file src/ccr_newer.ts",
        lines: 1200,
        preview: "preview snippet of ccr_newer.ts",
        retrieveToolName: "acp_retrieve",
    });
    const ccrPlaceholderOld = buildStoredPlaceholder({
        ref: "m00042",
        kind: "file read",
        tokens: 4_500,
        head: "export function beta() {}",
        command: "read_file src/ccr_older.ts",
        lines: 1200,
        preview: "preview snippet of ccr_older.ts",
        retrieveToolName: "acp_retrieve",
    });
    const ccrPlaceholderBoth1 = buildStoredPlaceholder({
        ref: "m00043",
        kind: "file read",
        tokens: 4_500,
        head: "export function gamma1() {}",
        lines: 900,
        retrieveToolName: "acp_retrieve",
    });
    const ccrPlaceholderBoth2 = buildStoredPlaceholder({
        ref: "m00044",
        kind: "file read",
        tokens: 4_500,
        head: "export function gamma2() {}",
        lines: 900,
        retrieveToolName: "acp_retrieve",
    });
    assert.equal(isStoredPlaceholderText(ccrPlaceholderNew), true);
    assert.equal(isStoredPlaceholderText(ccrPlaceholderOld), true);

    // (a) older full read vs newer CCR placeholder
    msgs.push(makeGoogleAssistantCall("c_ccr_a1", "call_ccr_a1", "read_file", { Path: "src/ccr_newer.ts" }));
    const ccrAOlderIdx = msgs.length;
    msgs.push(makeGoogleToolResult("r_ccr_a1", "call_ccr_a1", "read_file", fullBody));
    msgs.push(makeGoogleAssistantCall("c_ccr_a2", "call_ccr_a2", "read_file", { Path: "src/ccr_newer.ts" }));
    const ccrANewerIdx = msgs.length;
    msgs.push(makeGoogleToolResult("r_ccr_a2", "call_ccr_a2", "read_file", ccrPlaceholderNew));

    // (b) older CCR placeholder vs newer full read
    msgs.push(makeGoogleAssistantCall("c_ccr_b1", "call_ccr_b1", "read_file", { Path: "src/ccr_older.ts" }));
    const ccrBOlderIdx = msgs.length;
    msgs.push(makeGoogleToolResult("r_ccr_b1", "call_ccr_b1", "read_file", ccrPlaceholderOld));
    msgs.push(makeGoogleAssistantCall("c_ccr_b2", "call_ccr_b2", "read_file", { Path: "src/ccr_older.ts" }));
    const ccrBNewerIdx = msgs.length;
    msgs.push(makeGoogleToolResult("r_ccr_b2", "call_ccr_b2", "read_file", fullBody));

    // (c) both CCR placeholders
    msgs.push(makeGoogleAssistantCall("c_ccr_c1", "call_ccr_c1", "read_file", { Path: "src/ccr_both.ts" }));
    const ccrCOlderIdx = msgs.length;
    msgs.push(makeGoogleToolResult("r_ccr_c1", "call_ccr_c1", "read_file", ccrPlaceholderBoth1));
    msgs.push(makeGoogleAssistantCall("c_ccr_c2", "call_ccr_c2", "read_file", { Path: "src/ccr_both.ts" }));
    const ccrCNewerIdx = msgs.length;
    msgs.push(makeGoogleToolResult("r_ccr_c2", "call_ccr_c2", "read_file", ccrPlaceholderBoth2));

    msgs.push(makeUserMsg("u_tail", "done"));

    const res = applyBatchPrunePass(msgs, {
        config: {
            enabled: true,
            dedupReads: true,
            purgeErrorInputs: false,
            shedOldMedia: false,
            preserveRecentMessages: 1,
            minSavingsTokens: 100,
        },
        ledger: createBatchPruneLedger(),
        foldJustCommitted: true,
        nowMs: t0,
        countTokens,
    });

    for (const check of olderMsgIndices) {
        const outText = res.messages[check.idx]!.text ?? "";
        if (check.expectSuperseded) {
            assert.ok(
                outText.includes("[acp-pruned: superseded read"),
                `${check.name}: expected older read to be superseded, got: ${outText.slice(0, 120)}`,
            );
        } else {
            assert.equal(
                outText,
                check.olderText,
                `${check.name}: truncated/partial newer read must NEVER supersede older complete read`,
            );
        }
    }

    assert.equal(res.messages[ccrAOlderIdx]!.text, fullBody, "CCR placeholder as newer read must NEVER supersede older verbatim read");
    assert.equal(res.messages[ccrANewerIdx]!.text, ccrPlaceholderNew, "CCR placeholder as newer read must remain untouched");
    assert.equal(res.messages[ccrBOlderIdx]!.text, ccrPlaceholderOld, "CCR placeholder as older read must NEVER be overwritten (preserves #m00042 retrieve handle)");
    assert.equal(res.messages[ccrBNewerIdx]!.text, fullBody, "newer verbatim read after CCR placeholder must remain untouched");
    assert.equal(res.messages[ccrCOlderIdx]!.text, ccrPlaceholderBoth1, "paired CCR placeholders must keep older handle untouched");
    assert.equal(res.messages[ccrCNewerIdx]!.text, ccrPlaceholderBoth2, "paired CCR placeholders must keep newer handle untouched");
});

test("AC-R3-H3: estimate-grade emergency-snip avoids double-subtracting replayedSavingsTokens across staleSmallAnchorFallback and localInputEstimate while preserving post-fold AC-F2 guard", async () => {
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    try {
        const core = createCore();
        const prompts = resolvePrompts(undefined);
        const baseOpts = loadOptions({});
        const fakeReq = { headers: {} } as unknown as import("node:http").IncomingMessage;
        const ccrCfg = { enabled: true, minToolTokens: 50_000 };
        const snipCfg = applyCompressSettings(defaultConfig(100_000), 100_000, {
            ccr: ccrCfg,
            batchPrune: {
                enabled: true,
                dedupReads: false,
                purgeErrorInputs: false,
                shedOldMedia: false,
                snipEnabled: true,
                snipTriggerRatio: 0.44,
                snipTargetRatio: 0.36,
                snipKeepRecentMessages: 2,
                snipMinToolTokens: 250,
                minSavingsTokens: 1_000,
                minCooldownTurns: 0,
                idleColdMinutes: 0,
            },
        }) as Config;
        const primeCfg = applyCompressSettings(defaultConfig(100_000), 100_000, { ccr: ccrCfg }) as Config;

        // Build a ~60K-tok pre-replay payload (~45K post-replay after a 15K committed dedup-read stub):
        // - r_old: ~20K tok (seeded into batchPrune.committed with savedTokens=15_000)
        // - r_big: ~10K tok (archivable emergency-snip target; shedding brings 45K -> ~35K <= 36K target)
        // - m_live + u_live: ~30K tok live history
        const oldReadText = makeText("old-pruned-read", 80_000);
        const bigBashText = makeText("archivable-bash-log", 40_000);
        const buildBody = (liveCharsEach = 60_000) => ({
            contents: [
                { role: "user", parts: [{ text: "start investigation" }] },
                { role: "model", parts: [{ functionCall: { id: "c_old", name: "read_file", args: { Path: "src/old.ts" } } }] },
                { role: "user", parts: [{ functionResponse: { id: "c_old", name: "read_file", response: { output: oldReadText } } }] },
                { role: "model", parts: [{ functionCall: { id: "c_big", name: "bash", args: { cmd: "npm run diag" } } }] },
                { role: "user", parts: [{ functionResponse: { id: "c_big", name: "bash", response: { output: bigBashText } } }] },
                { role: "model", parts: [{ text: makeText("live-analysis", liveCharsEach) }] },
                { role: "user", parts: [{ text: makeText("live-followup", liveCharsEach) }] },
                { role: "model", parts: [{ text: "short tail reply" }] },
                { role: "user", parts: [{ text: "short tail ask" }] },
            ],
        });

        const primeSessionWithCommittedPrune = async (sid: string, liveCharsEach = 60_000) => {
            const session = getSession(sid);
            storeEffectiveCcr(session, ccrCfg);
            const body = buildBody(liveCharsEach);
            const prime = await prepareGoogle(
                structuredClone(body),
                baseOpts,
                core,
                primeCfg,
                prompts,
                {},
                () => {},
                session,
                false,
                100_000,
                "gemini-4-argon-high",
                true,
                false,
                "https://daily-cloudcode-pa.googleapis.com",
                fakeReq,
            );
            const oldToolId = prime.processedMessages.find((m) => m.role === "tool" && m.toolName === "read_file")!.id;
            session.metadata.batchPrune = {
                ...createBatchPruneLedger(),
                turnCounter: 5,
                committed: {
                    [oldToolId]: {
                        kind: "dedup-read",
                        stubText: "[acp-pruned: superseded read]",
                        savedTokens: 15_000,
                        committedAtTurn: 1,
                    },
                },
            };
            return { session, body, oldToolId, prime };
        };

        // Case 1: staleSmallAnchorFallback (503/drop fallback) returns 45K (already post-replay >= 44% trigger).
        // Double-subtracting 15K replayedSavingsTokens would drop it to 30K (< 44%) and silence emergency-snip!
        {
            const { session, body, prime } = await primeSessionWithCommittedPrune("ac-r3-h3-stale-small");
            session.stats.lastInputTokens = 4_000;
            session.stats.lastInputTokensSource = "estimate";
            session.stats.lastUsageGradeTokens = 4_000;
            session.stats.contextTokensSource = "estimate";
            session.stats.contextEstimateTokens = 45_000;
            session.stats.localInputEstimate = 0;

            const verdict = effectiveTokenCountDetailed(session, prime.originalMessages, 0);
            assert.equal(verdict.source, "estimate");
            assert.equal(verdict.tokens, 45_000);
            assert.equal(verdict.reflectsReplay, true, "staleSmallAnchorFallback must mark reflectsReplay=true");

            const prep = await prepareGoogle(
                structuredClone(body),
                baseOpts,
                core,
                snipCfg,
                prompts,
                {},
                () => {},
                session,
                false,
                100_000,
                "gemini-4-argon-high",
                true,
                false,
                "https://daily-cloudcode-pa.googleapis.com",
                fakeReq,
            );
            const bpAfter = prep.session.metadata.batchPrune as { lastSnipTurn?: number; committed?: Record<string, { kind: string }> };
            assert.ok(bpAfter.lastSnipTurn !== undefined, "staleSmallAnchorFallback at 45% must trigger emergency-snip without double-subtracting 15K");
            assert.ok(Object.values(bpAfter.committed ?? {}).some((e) => e.kind === "emergency-snip"));
            assert.ok(Object.keys(contentStoreOf(prep.session)?.byRef ?? {}).length >= 1, "snipped tool output must be archived losslessly in contentStore");
        }

        // Case 2: localInputEstimate <= raw (503/drop sets anchorStale=true) returns 45K (post-replay outbound estimate).
        {
            const { session, body, prime } = await primeSessionWithCommittedPrune("ac-r3-h3-local-estimate");
            session.stats.lastInputTokens = 38_000;
            session.stats.lastInputTokensSource = "usage";
            session.stats.contextTokensSource = "estimate";
            session.stats.localInputEstimate = 45_000;

            const verdict = effectiveTokenCountDetailed(session, prime.originalMessages, 0);
            assert.equal(verdict.source, "estimate");
            assert.equal(verdict.tokens, 45_000);
            assert.equal(verdict.reflectsReplay, true, "localInputEstimate <= raw must mark reflectsReplay=true");

            const prep = await prepareGoogle(
                structuredClone(body),
                baseOpts,
                core,
                snipCfg,
                prompts,
                {},
                () => {},
                session,
                false,
                100_000,
                "gemini-4-argon-high",
                true,
                false,
                "https://daily-cloudcode-pa.googleapis.com",
                fakeReq,
            );
            const bpAfter = prep.session.metadata.batchPrune as { lastSnipTurn?: number; committed?: Record<string, { kind: string }> };
            assert.ok(bpAfter.lastSnipTurn !== undefined, "localInputEstimate at 45% must trigger emergency-snip without double-subtracting 15K");
            assert.ok(Object.values(bpAfter.committed ?? {}).some((e) => e.kind === "emergency-snip"));
        }

        // Case 3: Post-fold AC-F2 guard — stale pre-fold localInputEstimate (52K) when folded egress is ~30K pre-replay (~15K post-replay < 44K):
        // postFoldPreReplay < tokenCount MUST take precedence and prevent false emergency-snip!
        {
            const { session, body, prime } = await primeSessionWithCommittedPrune("ac-r3-h3-postfold-guard");
            const byRaw = session.state.messageRefs.byRaw;
            const liveMsgs = prime.originalMessages;
            const foldStartRef = byRaw[liveMsgs[5]!.id]!;
            const foldEndRef = byRaw[liveMsgs[6]!.id]!;
            const foldRes = applyRanges(
                parseCompressInput({
                    content: [{
                        startId: foldStartRef,
                        endId: foldEndRef,
                        topic: "Folded live analysis",
                        summary: "Summarized earlier analysis and follow-up cleanly.",
                    }],
                }),
                {
                    core,
                    config: primeCfg,
                    messages: prime.processedMessages,
                    compressMessages: liveMsgs,
                    session,
                    log: () => {},
                },
            );
            assert.equal(foldRes.outcome, "applied", `setup fold must succeed: ${foldRes.text}`);
            // Keep stale pre-fold localInputEstimate=52_000 (with compressCreditTokens=0 so effectiveTokenCount falls through to estimate=52_000)
            session.stats.compressCreditTokens = 0;
            session.stats.lastInputTokens = 50_000;
            session.stats.lastInputTokensSource = "usage";
            session.stats.contextTokensSource = "estimate";
            session.stats.localInputEstimate = 52_000;

            const prep = await prepareGoogle(
                structuredClone(body),
                baseOpts,
                core,
                snipCfg,
                prompts,
                {},
                () => {},
                session,
                false,
                100_000,
                "gemini-4-argon-high",
                true,
                false,
                "https://daily-cloudcode-pa.googleapis.com",
                fakeReq,
            );
            const bpAfter = prep.session.metadata.batchPrune as { lastSnipTurn?: number; committed?: Record<string, { kind: string }> };
            assert.equal(bpAfter.lastSnipTurn, undefined, "post-fold egress (~30K pre-replay / ~15K post-replay) < 52K stale estimate must NOT falsely trigger emergency-snip");
            assert.equal(Object.values(bpAfter.committed ?? {}).some((e) => e.kind === "emergency-snip"), false);
        }

        // Case 4: Unreplayed inbound upper bound (anonymousPrefixAffinity -> reflectsReplay=false) on ~50K pre-replay payload:
        // subtracting 15K replayedSavingsTokens ONCE brings it to ~35K (< 44K), so emergency-snip must NOT falsely fire.
        {
            const { session, body, prime } = await primeSessionWithCommittedPrune("ac-r3-h3-anon-unreplayed", 40_000);
            session.metadata.anonymousPrefixAffinity = true;
            session.stats.lastInputTokens = 0;
            delete session.stats.lastInputTokensSource;
            delete session.stats.lastUsageGradeTokens;
            session.stats.localInputEstimate = 0;

            const verdict = effectiveTokenCountDetailed(session, prime.originalMessages, 0);
            assert.equal(verdict.source, "estimate");
            assert.equal(verdict.reflectsReplay, false, "anonymousPrefixAffinity raw bound must mark reflectsReplay=false");

            const prep = await prepareGoogle(
                structuredClone(body),
                baseOpts,
                core,
                snipCfg,
                prompts,
                {},
                () => {},
                session,
                false,
                100_000,
                "gemini-4-argon-high",
                true,
                false,
                "https://daily-cloudcode-pa.googleapis.com",
                fakeReq,
            );
            const bpAfter = prep.session.metadata.batchPrune as { lastSnipTurn?: number; committed?: Record<string, { kind: string }> };
            assert.equal(bpAfter.lastSnipTurn, undefined, "unreplayed raw upper bound (~50K) minus 15K replay savings (~35K < 44K) must NOT falsely trigger emergency-snip");
        }
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

test("AC-15: emergency-snip prioritizes non-excluded tools then losslessly archives old excludeTools (read_file) to CCR before lossy truncate, while hard-excluding ACP/retrieve tools and keeping idle-tool-fold strict", () => {
    const t0 = 1_700_000_000_000;
    const bigBash = makeText("big-bash", 440_000); // ~110K tok
    const oldRead1 = makeText("read-file-1", 200_000); // ~50K tok
    const oldRead2 = makeText("read-file-2", 200_000); // ~50K tok
    const acpRetrieveOut = makeText("retrieved-data", 40_000); // ~10K tok
    const compressOut = makeText("compress-receipt", 40_000); // ~10K tok
    const recentRead = makeText("recent-read", 80_000);

    const cfg = {
        enabled: true,
        dedupReads: false,
        purgeErrorInputs: false,
        shedOldMedia: false,
        idleColdMinutes: 5,
        idleMinToolTokens: 500,
        idleKeepRecentTools: 1,
        minSavingsTokens: 8_000,
        minCooldownTurns: 8,
        snipEnabled: true,
        snipTriggerRatio: 0.66,
        snipTargetRatio: 0.48,
        snipKeepRecentMessages: 2,
        snipMinToolTokens: 250,
    };

    // 1. Priority: when non-excluded bash suffices to hit targetTokens, old read_file stays untouched
    const mixedMsgs: BiliMessage[] = [
        makeUserMsg("u1", "start"),
        makeGoogleAssistantCall("c_rf", "id_rf", "read_file", { Path: "src/a.ts" }),
        makeGoogleToolResult("r_rf", "id_rf", "read_file", oldRead1),
        makeGoogleAssistantCall("c_sh", "id_sh", "bash", { cmd: "npm test" }),
        makeGoogleToolResult("r_sh", "id_sh", "bash", bigBash),
        makeUserMsg("u_tail", "next"),
        makeGoogleToolResult("r_tail", "id_tail", "read_file", recentRead),
    ];
    const belowTrigger = applyBatchPrunePass(mixedMsgs, {
        config: cfg,
        ledger: createBatchPruneLedger(),
        nowMs: t0,
        contentStore: createContentStore(),
        allowCcrArchive: true,
        excludeTools: ["read_file"],
        refByRawId: { r_rf: "m00003", r_sh: "m00005", r_tail: "m00007" },
        modelContextLimit: 524_288,
        currentTokens: 280_000,
        cachedPrefixTokens: 280_000,
        countTokens,
    });
    assert.equal(belowTrigger.snipCommittedCount, 0, "280K is below 66% trigger");

    const prioFired = applyBatchPrunePass(mixedMsgs, {
        config: cfg,
        ledger: createBatchPruneLedger(),
        nowMs: t0,
        contentStore: createContentStore(),
        allowCcrArchive: true,
        excludeTools: ["read_file"],
        refByRawId: { r_rf: "m00003", r_sh: "m00005", r_tail: "m00007" },
        modelContextLimit: 524_288,
        currentTokens: 355_000, // 67.7% >= 66%; target ~251,658; passA bash (~110K) satisfies target alone
        cachedPrefixTokens: 355_000,
        countTokens,
    });
    assert.equal(prioFired.snipCommittedCount, 1);
    assert.equal(prioFired.gateReason, "emergency-snip");
    assert.equal(prioFired.messages[2]!.text, oldRead1, "passA bash must satisfy target before falling back to passC read_file");
    assert.ok(isStoredPlaceholderText(prioFired.messages[4]!.text!));

    // 2. Fallback & 4-bucket order + hard exclusions:
    //    passA (non-excl non-err) -> passB (non-excl err) -> passC (soft-excl non-err) -> passD (soft-excl err),
    //    while ACP tools, BLOCK_OP_TOOL_NAMES (delete_block), and custom retrieveToolName are always hard-excluded.
    const errBash = makeText("err-bash", 120_000); // ~30K tok
    const errRead = makeText("err-read", 120_000); // ~30K tok
    const blockOpOut = makeText("block-op-out", 40_000); // ~10K tok
    const customRetOut = makeText("custom-ret-out", 40_000); // ~10K tok
    const pureReadMsgs: BiliMessage[] = [
        makeUserMsg("u1", "start"),
        makeGoogleAssistantCall("c_ret", "id_ret", "custom_fetch", { ref: "m00001" }),
        makeGoogleToolResult("r_ret", "id_ret", "custom_fetch", customRetOut),
        makeGoogleAssistantCall("c_cmp", "id_cmp", "compress", { content: "x" }),
        makeGoogleToolResult("r_cmp", "id_cmp", "compress", compressOut),
        makeGoogleAssistantCall("c_blk", "id_blk", "acp_retire", { blockId: "b1" }),
        makeGoogleToolResult("r_blk", "id_blk", "acp_retire", blockOpOut),
        makeGoogleAssistantCall("c_rf1", "id_rf1", "read_file", { Path: "src/one.ts" }),
        makeGoogleToolResult("r_rf1", "id_rf1", "read_file", oldRead1),
        makeGoogleAssistantCall("c_rf2", "id_rf2", "read_file", { Path: "src/two.ts" }),
        makeGoogleToolResult("r_rf2", "id_rf2", "read_file", oldRead2),
        makeUserMsg("u_tail", "tail"),
        makeGoogleToolResult("r_tail", "id_tail", "read_file", recentRead),
    ];
    const refsMap = { r_ret: "m00003", r_cmp: "m00005", r_blk: "m00007", r_rf1: "m00009", r_rf2: "m00011", r_tail: "m00013" };
    const snipRes = applyBatchPrunePass(pureReadMsgs, {
        config: cfg,
        ledger: createBatchPruneLedger(),
        nowMs: t0,
        contentStore: createContentStore(),
        retrieveToolName: "custom_fetch",
        allowCcrArchive: true,
        excludeTools: ["read_file"],
        refByRawId: refsMap,
        modelContextLimit: 524_288,
        currentTokens: 350_000, // 66.8% >= 66%; both read_file (~50K each) shed down to ~250K <= 251.6K
        cachedPrefixTokens: 350_000,
        countTokens,
    });
    assert.equal(snipRes.snipCommittedCount, 2);
    assert.equal(snipRes.gateReason, "emergency-snip");
    assert.equal(snipRes.messages[2]!.text, customRetOut, "custom retrieveToolName is hard-excluded");
    assert.equal(snipRes.messages[4]!.text, compressOut, "compress is hard-excluded");
    assert.equal(snipRes.messages[6]!.text, blockOpOut, "BLOCK_OP_TOOL_NAMES (acp_retire) is hard-excluded");
    assert.ok(isStoredPlaceholderText(snipRes.messages[8]!.text!), "old read_file #1 snipped to CCR placeholder");
    assert.ok(isStoredPlaceholderText(snipRes.messages[10]!.text!), "old read_file #2 snipped to CCR placeholder");
    assert.equal(snipRes.messages[12]!.text, recentRead, "recent tail stays protected");

    const rec1 = applyRetrieve({ store: snipRes.contentStore!, ref: "m00009" });
    const rec2 = applyRetrieve({ store: snipRes.contentStore!, ref: "m00011" });
    assert.equal(rec1.ok && rec1.text, oldRead1, "old read_file #1 must recover byte-exact from CCR");
    assert.equal(rec2.ok && rec2.text, oldRead2, "old read_file #2 must recover byte-exact from CCR");

    const replayed = replayBatchPruneCommitted(pureReadMsgs, snipRes.ledger, {
        refByRawId: refsMap,
        contentStore: snipRes.contentStore,
    });
    assert.deepEqual(
        replayed.messages.map((m) => m.text),
        snipRes.messages.map((m) => m.text),
        "replay after read_file emergency-snip must be byte-identical",
    );

    // 2b. Verify strict 4-bucket priority passA -> passB -> passC -> passD under partial target drain
    const fourBucketMsgs: BiliMessage[] = [
        makeUserMsg("u1", "start"),
        makeGoogleAssistantCall("c_rf_err", "id_rf_err", "read_file", { Path: "src/missing.ts" }),
        makeGoogleToolResult("r_rf_err", "id_rf_err", "read_file", errRead, true), // passD (~30K)
        makeGoogleAssistantCall("c_rf_ok", "id_rf_ok", "read_file", { Path: "src/ok.ts" }),
        makeGoogleToolResult("r_rf_ok", "id_rf_ok", "read_file", oldRead1), // passC (~50K)
        makeGoogleAssistantCall("c_sh_err", "id_sh_err", "bash", { cmd: "fail" }),
        makeGoogleToolResult("r_sh_err", "id_sh_err", "bash", errBash, true), // passB (~30K)
        makeGoogleAssistantCall("c_sh_ok", "id_sh_ok", "bash", { cmd: "ok" }),
        makeGoogleToolResult("r_sh_ok", "id_sh_ok", "bash", bigBash.slice(0, 120_000)), // passA (~30K)
        makeUserMsg("u_tail", "tail"),
        makeGoogleToolResult("r_tail", "id_tail", "read_file", recentRead),
    ];
    // currentTokens = 350_000, target ~251,658 -> need ~98.3K: drains passA (30K) + passB (30K) + passC (50K) = 110K, leaving passD (errRead) intact!
    const fourBucketRes = applyBatchPrunePass(fourBucketMsgs, {
        config: cfg,
        ledger: createBatchPruneLedger(),
        nowMs: t0,
        contentStore: createContentStore(),
        allowCcrArchive: true,
        excludeTools: ["read_file"],
        refByRawId: { r_rf_err: "m00003", r_rf_ok: "m00005", r_sh_err: "m00007", r_sh_ok: "m00009", r_tail: "m00011" },
        modelContextLimit: 524_288,
        currentTokens: 350_000,
        cachedPrefixTokens: 350_000,
        countTokens,
    });
    assert.equal(fourBucketRes.snipCommittedCount, 3);
    assert.equal(fourBucketRes.messages[2]!.text, errRead, "passD (soft-excl error) stays untouched when passA+B+C already hit target");
    assert.ok(isStoredPlaceholderText(fourBucketRes.messages[4]!.text!), "passC snipped third");
    assert.ok(isStoredPlaceholderText(fourBucketRes.messages[6]!.text!), "passB snipped second");
    assert.ok(isStoredPlaceholderText(fourBucketRes.messages[8]!.text!), "passA snipped first");

    // 2c. hardCliffRatio overrides 0.92 default during cooldown at 76% usage when planned savings < 15% cooldownBreakSavings
    const cooldownMsgs: BiliMessage[] = [
        makeUserMsg("u1", "start"),
        makeGoogleAssistantCall("c_rf_cool", "id_rf_cool", "read_file", { Path: "src/cool.ts" }),
        makeGoogleToolResult("r_rf_cool", "id_rf_cool", "read_file", makeText("cool-read", 160_000)), // ~40K tok < 15% of 398K (~59.8K)
        makeUserMsg("u_tail", "tail"),
        makeGoogleToolResult("r_tail", "id_tail", "read_file", recentRead),
    ];
    const cooldownRefs = { r_rf_cool: "m00003", r_tail: "m00005" };
    const cooldownLedger = { ...createBatchPruneLedger(), turnCounter: 3, lastSnipTurn: 2 };
    const cooldownBlocked = applyBatchPrunePass(cooldownMsgs, {
        config: cfg,
        ledger: cooldownLedger,
        nowMs: t0,
        contentStore: createContentStore(),
        allowCcrArchive: true,
        excludeTools: ["read_file"],
        refByRawId: cooldownRefs,
        modelContextLimit: 524_288,
        currentTokens: Math.round(524_288 * 0.76),
        cachedPrefixTokens: Math.round(524_288 * 0.76),
        countTokens,
    });
    assert.equal(cooldownBlocked.snipCommittedCount, 0, "default 0.92 hardCliff keeps cooldown at 76% when savings < 15%");
    assert.equal(cooldownBlocked.gateReason, "cooldown");

    const cliffAligned = applyBatchPrunePass(cooldownMsgs, {
        config: cfg,
        ledger: cooldownLedger,
        nowMs: t0,
        contentStore: createContentStore(),
        allowCcrArchive: true,
        excludeTools: ["read_file"],
        refByRawId: cooldownRefs,
        modelContextLimit: 524_288,
        currentTokens: Math.round(524_288 * 0.76),
        cachedPrefixTokens: Math.round(524_288 * 0.76),
        hardCliffRatio: 0.75,
        countTokens,
    });
    assert.equal(cliffAligned.snipCommittedCount, 1, "hardCliffRatio=0.75 bypasses cooldown before lossy truncate");
    assert.equal(cliffAligned.gateReason, "emergency-snip");

    // 3. idle-tool-fold below snip threshold continues to respect excludeTools strictly
    const idleLedger = createBatchPruneLedger();
    idleLedger.lastPassAtMs = t0;
    const idleRes = applyBatchPrunePass(pureReadMsgs, {
        config: cfg,
        ledger: idleLedger,
        nowMs: t0 + 10 * 60_000,
        contentStore: createContentStore(),
        retrieveToolName: "custom_fetch",
        allowCcrArchive: true,
        excludeTools: ["read_file"],
        refByRawId: refsMap,
        modelContextLimit: 524_288,
        currentTokens: 150_000,
        cachedPrefixTokens: 150_000,
        countTokens,
    });
    assert.equal(idleRes.committedNow, 0, "idle-tool-fold must still skip excludeTools (read_file)");
    assert.equal(idleRes.messages[8]!.text, oldRead1);
});

test("getConfirmedColdThresholdMs enforces minimum samples, isolates model families, resists fluke evictions, and caps overnight outliers", () => {
    _resetTtlCalibrationForTest();
    try {
        const origin = "https://daily-cloudcode-pa.googleapis.com";
        const neon = "gemini-4-neon-xhigh";
        const hydrogen = "gemini-4-hydrogen-xhigh";
        const noisyModel = "gemini-4-argon-xhigh";
        const overnightModel = "gemini-4-carbon-xhigh";
        const min = 60_000;
        let ts = 1_700_000_000_000;

        // 1. Uncalibrated -> null
        assert.equal(getConfirmedColdThresholdMs(origin, neon), null);

        // Fewer than 3 warm or fewer than 2 cold above warmP90 -> null
        recordTtlObservation({ upstream: origin, model: neon, gapMs: 5 * min, outcome: "warm", ts: ts += 1000 });
        recordTtlObservation({ upstream: origin, model: neon, gapMs: 15 * min, outcome: "warm", ts: ts += 1000 });
        recordTtlObservation({ upstream: origin, model: neon, gapMs: 35 * min, outcome: "cold", ts: ts += 1000 });
        recordTtlObservation({ upstream: origin, model: neon, gapMs: 38 * min, outcome: "cold", ts: ts += 1000 });
        assert.equal(getConfirmedColdThresholdMs(origin, neon), null, "<3 warm hits must return null");

        recordTtlObservation({ upstream: origin, model: neon, gapMs: 25 * min, outcome: "warm", ts: ts += 1000 });
        recordTtlObservation({ upstream: origin, model: neon, gapMs: 28 * min, outcome: "warm", ts: ts += 1000 });
        const neonThresh = getConfirmedColdThresholdMs(origin, neon);
        assert.ok(neonThresh, "Neon calibrated with 4 warm + 2 clean cold");
        assert.equal(neonThresh.coldAnchorMs, 35 * min);
        assert.equal(neonThresh.warmBoundMs, 28 * min);
        assert.equal(neonThresh.thresholdMs, Math.round(35 * min * 1.15)); // 40.25m

        // 2. Same origin, shorter-TTL model family (Hydrogen ~5m) stays completely isolated
        for (const g of [1 * min, 2 * min, 4 * min]) {
            recordTtlObservation({ upstream: origin, model: hydrogen, gapMs: g, outcome: "warm", ts: ts += 1000 });
        }
        for (const g of [6 * min, 7 * min]) {
            recordTtlObservation({ upstream: origin, model: hydrogen, gapMs: g, outcome: "cold", ts: ts += 1000 });
        }
        const hydroThresh = getConfirmedColdThresholdMs(origin, hydrogen);
        assert.ok(hydroThresh);
        assert.equal(hydroThresh.coldAnchorMs, 6 * min);
        assert.equal(hydroThresh.thresholdMs, Math.round(6 * min * 1.15)); // 6.9m
        assert.equal(getConfirmedColdThresholdMs(origin, neon)?.thresholdMs, Math.round(35 * min * 1.15));

        // 3. Single fluke early eviction inside warm window (e.g. 4m) does not collapse Neon threshold
        recordTtlObservation({ upstream: origin, model: neon, gapMs: 29 * min, outcome: "warm", ts: ts += 1000 });
        recordTtlObservation({ upstream: origin, model: neon, gapMs: 4 * min, outcome: "cold", ts: ts += 1000 });
        const neonAfterFluke = getConfirmedColdThresholdMs(origin, neon);
        assert.ok(neonAfterFluke, "one fluke eviction out of 3 cold samples still clears >=50% guard");
        assert.equal(neonAfterFluke.coldAnchorMs, 35 * min);
        assert.equal(neonAfterFluke.thresholdMs, Math.round(35 * min * 1.15));

        // 4. Noisy non-TTL relay (>=50% cold misses inside warmP90) -> null
        for (const g of [5 * min, 15 * min, 25 * min]) {
            recordTtlObservation({ upstream: origin, model: noisyModel, gapMs: g, outcome: "warm", ts: ts += 1000 });
        }
        for (const g of [2 * min, 4 * min, 6 * min, 35 * min, 38 * min]) {
            recordTtlObservation({ upstream: origin, model: noisyModel, gapMs: g, outcome: "cold", ts: ts += 1000 });
        }
        assert.equal(getConfirmedColdThresholdMs(origin, noisyModel), null, "noisy relay dominated by mid-window misses must return null");

        // 5. Overnight-only cold misses (8h / 10h) with warmBoundMs=25m cap coldAnchorMs at 60m (69m @ 1.15x),
        //    and an actual warm hit >60m (75m) raises the floor strictly above warmBoundMs (75m + 1ms)
        for (const g of [10 * min, 20 * min, 25 * min]) {
            recordTtlObservation({ upstream: origin, model: overnightModel, gapMs: g, outcome: "warm", ts: ts += 1000 });
        }
        for (const g of [480 * min, 600 * min]) {
            recordTtlObservation({ upstream: origin, model: overnightModel, gapMs: g, outcome: "cold", ts: ts += 1000 });
        }
        const overnightCapped = getConfirmedColdThresholdMs(origin, overnightModel);
        assert.ok(overnightCapped);
        assert.equal(overnightCapped.coldAnchorMs, 60 * min);
        assert.equal(overnightCapped.thresholdMs, Math.round(60 * min * 1.15)); // 69m

        recordTtlObservation({ upstream: origin, model: overnightModel, gapMs: 75 * min, outcome: "warm", ts: ts += 1000 });
        const overnightWarmRaised = getConfirmedColdThresholdMs(origin, overnightModel);
        assert.ok(overnightWarmRaised);
        assert.equal(overnightWarmRaised.warmBoundMs, 75 * min);
        assert.equal(overnightWarmRaised.coldAnchorMs, 75 * min + 1);
        assert.ok(overnightWarmRaised.coldAnchorMs > overnightWarmRaised.warmBoundMs);
        assert.equal(overnightWarmRaised.thresholdMs, Math.round((75 * min + 1) * 1.15)); // ~86.25m
    } finally {
        _resetTtlCalibrationForTest();
    }
});

test("ttl-calibration preserves long-gap warm envelope under active short-gap traffic and rejects mid-window cold noise below warmMaxMs", () => {
    _resetTtlCalibrationForTest();
    try {
        const origin = "https://daily-cloudcode-pa.googleapis.com";
        const model = "gemini-4-neon-xhigh";
        const min = 60_000;
        let ts = 1_700_000_000_000;

        // 2 proven long-gap warm hits (16.6m, 27.3m) + 4 early mid-window cold misses (1m..7.48m)
        recordTtlObservation({ upstream: origin, model, gapMs: Math.round(16.6 * min), outcome: "warm", ts: ts += 1000 });
        recordTtlObservation({ upstream: origin, model, gapMs: Math.round(27.3 * min), outcome: "warm", ts: ts += 1000 });
        for (const g of [1 * min, Math.round(1.25 * min), Math.round(3.53 * min), Math.round(7.48 * min)]) {
            recordTtlObservation({ upstream: origin, model, gapMs: g, outcome: "cold", ts: ts += 1000 });
        }

        // Flood 60 active short-gap warm turns (0.5m..2m)
        for (let i = 0; i < 60; i++) {
            recordTtlObservation({ upstream: origin, model, gapMs: 30_000 + (i % 90) * 1_000, outcome: "warm", ts: ts += 1000 });
        }

        const st = getTtlStatus(origin, model);
        assert.equal(st.warmSamples, 32, "warm quota remains bounded at 32");
        assert.ok(
            st.lowerBoundSec !== null && st.lowerBoundSec >= Math.round(16.6 * 60),
            `long-gap warm lower bound must survive short-gap flood, got ${st.lowerBoundSec}s`,
        );
        assert.equal(
            getConfirmedColdThresholdMs(origin, model),
            null,
            "mid-window cold misses below proven warmMaxMs (27.3m) must never collapse calibrated threshold to ~9m",
        );

        // Once >=50% of cold misses genuinely exceed warmMaxMs (5 of 9), calibration unlocks safely
        for (const g of [35 * min, 38 * min, 40 * min, 42 * min, 45 * min]) {
            recordTtlObservation({ upstream: origin, model, gapMs: g, outcome: "cold", ts: ts += 1000 });
        }
        const cal = getConfirmedColdThresholdMs(origin, model);
        assert.ok(cal, "clean cold misses past warmMaxMs should calibrate safely");
        assert.equal(cal.warmBoundMs, Math.round(27.3 * min));
        assert.equal(cal.coldAnchorMs, 35 * min);
        assert.ok(cal.thresholdMs >= Math.round(35 * min * 1.15), `expected threshold >= 40.25m, got ${cal.thresholdMs}ms`);
    } finally {
        _resetTtlCalibrationForTest();
    }
});

test("ttl-calibration drops samples older than 7 days relative to newest bucket observation", () => {
    _resetTtlCalibrationForTest();
    try {
        const origin = "https://daily-cloudcode-pa.googleapis.com";
        const model = "gemini-4-neon-xhigh";
        const min = 60_000;
        const day = 24 * 60 * min;
        const t0 = 1_700_000_000_000;

        recordTtlObservation({ upstream: origin, model, gapMs: 5 * min, outcome: "cold", ts: t0 });
        recordTtlObservation({ upstream: origin, model, gapMs: 6 * min, outcome: "cold", ts: t0 + 1000 });

        let ts = t0 + 8 * day;
        for (const g of [1 * min, 2 * min, 3 * min]) {
            recordTtlObservation({ upstream: origin, model, gapMs: g, outcome: "warm", ts: ts += 1000 });
        }

        const st = getTtlStatus(origin, model);
        assert.equal(st.coldSamples, 0, "cold samples >7d older than newest observation must decay out");
        assert.equal(getConfirmedColdThresholdMs(origin, model), null);
    } finally {
        _resetTtlCalibrationForTest();
    }
});

test("getConfirmedColdThresholdMs anchors at p20, caps <25m warm buckets at 25m, preserves coldAnchorMs > warmBoundMs for >=25m warm, and resists isolated warm outliers from 4 samples", () => {
    _resetTtlCalibrationForTest();
    try {
        const origin = "https://daily-cloudcode-pa.googleapis.com";
        const min = 60_000;
        let ts = 1_700_050_000_000;

        // 1. Two cold samples [12m, 65m] anchor at 12m (p20 min) instead of 60m*1.15=69m
        const p20Model = "gemini-4-p20-anchor-xhigh";
        for (const g of [2 * min, 4 * min, 6 * min]) {
            recordTtlObservation({ upstream: origin, model: p20Model, gapMs: g, outcome: "warm", ts: (ts += 1000) });
        }
        for (const g of [12 * min, 65 * min]) {
            recordTtlObservation({ upstream: origin, model: p20Model, gapMs: g, outcome: "cold", ts: (ts += 1000) });
        }
        const p20Thresh = getConfirmedColdThresholdMs(origin, p20Model);
        assert.ok(p20Thresh);
        assert.equal(p20Thresh.warmBoundMs, 6 * min);
        assert.equal(p20Thresh.coldAnchorMs, 12 * min);
        assert.equal(p20Thresh.thresholdMs, Math.round(12 * min * 1.15));

        // 2. All cold samples > 25m ([40m, 55m]) with warmBoundMs = 5m cap at 25m * 1.15
        const cap25Model = "gemini-4-cap25-xhigh";
        for (const g of [1 * min, 3 * min, 5 * min]) {
            recordTtlObservation({ upstream: origin, model: cap25Model, gapMs: g, outcome: "warm", ts: (ts += 1000) });
        }
        for (const g of [40 * min, 55 * min]) {
            recordTtlObservation({ upstream: origin, model: cap25Model, gapMs: g, outcome: "cold", ts: (ts += 1000) });
        }
        const cap25Thresh = getConfirmedColdThresholdMs(origin, cap25Model);
        assert.ok(cap25Thresh);
        assert.equal(cap25Thresh.warmBoundMs, 5 * min);
        assert.equal(cap25Thresh.coldAnchorMs, 25 * min);
        assert.equal(cap25Thresh.thresholdMs, Math.round(25 * min * 1.15));

        // 3. warmBoundMs = 30m (>= 25m) with cold = [40m, 50m] preserves coldAnchorMs > warmBoundMs
        const longWarmModel = "gemini-4-warm30-xhigh";
        for (const g of [10 * min, 20 * min, 30 * min]) {
            recordTtlObservation({ upstream: origin, model: longWarmModel, gapMs: g, outcome: "warm", ts: (ts += 1000) });
        }
        for (const g of [40 * min, 50 * min]) {
            recordTtlObservation({ upstream: origin, model: longWarmModel, gapMs: g, outcome: "cold", ts: (ts += 1000) });
        }
        const longWarmThresh = getConfirmedColdThresholdMs(origin, longWarmModel);
        assert.ok(longWarmThresh);
        assert.equal(longWarmThresh.warmBoundMs, 30 * min);
        assert.equal(longWarmThresh.coldAnchorMs, 40 * min);
        assert.ok(longWarmThresh.coldAnchorMs > longWarmThresh.warmBoundMs);
        assert.equal(longWarmThresh.thresholdMs, Math.round(40 * min * 1.15));

        // 4. Isolated warm outlier with 4 warm samples (>= 3x secondMax) does not blind bucket
        const outlier4Model = "gemini-4-outlier4-xhigh";
        for (const g of [1 * min, 2 * min, 4 * min, 20 * min]) {
            recordTtlObservation({ upstream: origin, model: outlier4Model, gapMs: g, outcome: "warm", ts: (ts += 1000) });
        }
        for (const g of [6 * min, 8 * min]) {
            recordTtlObservation({ upstream: origin, model: outlier4Model, gapMs: g, outcome: "cold", ts: (ts += 1000) });
        }
        const outlier4Thresh = getConfirmedColdThresholdMs(origin, outlier4Model);
        assert.ok(outlier4Thresh, "single >=3x warm outlier in 4-sample bucket must be rejected");
        assert.equal(outlier4Thresh.warmBoundMs, 4 * min);
        assert.equal(outlier4Thresh.coldAnchorMs, 6 * min);
        assert.equal(outlier4Thresh.thresholdMs, Math.round(6 * min * 1.15));

        // 4b. Sub-3x warm step in 4-sample bucket stays conservatively uncalibrated
        const nonOutlier4Model = "gemini-4-nonoutlier4-xhigh";
        for (const g of [1 * min, 2 * min, 4 * min, 10 * min]) {
            recordTtlObservation({ upstream: origin, model: nonOutlier4Model, gapMs: g, outcome: "warm", ts: (ts += 1000) });
        }
        for (const g of [6 * min, 8 * min]) {
            recordTtlObservation({ upstream: origin, model: nonOutlier4Model, gapMs: g, outcome: "cold", ts: (ts += 1000) });
        }
        assert.equal(getConfirmedColdThresholdMs(origin, nonOutlier4Model), null);
    } finally {
        _resetTtlCalibrationForTest();
    }
});

test("observeTtlOutcome records prefix-retained warm hits under diluted hitPct and skips <180s side evictions and >45m sleep cold misses", () => {
    _resetTtlCalibrationForTest();
    _resetSessionsForTest();
    const realNow = Date.now;
    let nowMs = 1_700_300_000_000;
    Date.now = () => nowMs;
    try {
        const upstream = "https://daily-cloudcode-pa.googleapis.com";
        const model = "gemini-4-observe-criteria-xhigh";
        const s = createSession("ttl-observe-criteria");
        s.metadata.lastModel = model;
        const trailingTail = {
            systemInstruction: { parts: [{ text: makeText("sys-observe-ttl", 300) }] },
            generationConfig: { temperature: 0.2, maxOutputTokens: 8192 },
        };
        const contents: Array<{ role: string; parts: Array<{ text: string }> }> = [
            { role: "user", parts: [{ text: makeText("obs-p1", 4000) }] },
        ];
        const snap = () => JSON.stringify({ ...trailingTail, contents });

        // Turn 1: baseline
        noteForwardedBody(s, snap(), contents.length);
        settleUsageReport(s, { total: 40_000, reportedCached: 38_000, output: 100, protocol: "google", upstream, model });

        // Turn 2 (+2m): huge appended input dilutes hitPct to 45% (<75%), but cached/prev.input = 36k/40k = 90% (>=85%) -> warm
        nowMs += 120_000;
        contents.push(
            { role: "model", parts: [{ text: "ok-1" }] },
            { role: "user", parts: [{ text: makeText("big-tool-append", 8000) }] },
        );
        noteForwardedBody(s, snap(), contents.length);
        settleUsageReport(s, { total: 80_000, reportedCached: 36_000, output: 100, protocol: "google", upstream, model });

        const led = getCacheLedger(s);
        assert.ok((led.lines[1]?.hitPct ?? 100) < 75, "turn 2 hitPct should be diluted below 75%");
        let st = getTtlStatus(upstream, model);
        assert.equal(st.warmSamples, 1, "prefix-retained >=85% hit must record warm even when diluted hitPct < 75%");
        assert.equal(st.lowerBoundSec, 120);
        assert.equal(st.coldSamples, 0);

        // Turn 3 (+90s < 180s): short-idle prov='side' eviction must NOT pollute cold samples
        nowMs += 90_000;
        contents.push(
            { role: "model", parts: [{ text: "ok-2" }] },
            { role: "user", parts: [{ text: "short side eviction turn" }] },
        );
        noteForwardedBody(s, snap(), contents.length);
        settleUsageReport(s, { total: 85_000, reportedCached: 0, output: 100, protocol: "google", upstream, model });
        assert.equal(led.lines[2]?.prov, "side");
        st = getTtlStatus(upstream, model);
        assert.equal(st.coldSamples, 0, "<180s prov='side' eviction must be skipped");

        // Turn 4b (+5m, partial prefix hit 48%): prov='side' with >20% hit is NOT full TTL expiry
        nowMs += 5 * 60_000;
        contents.push(
            { role: "model", parts: [{ text: "ok-2b" }] },
            { role: "user", parts: [{ text: "partial hit eviction turn" }] },
        );
        noteForwardedBody(s, snap(), contents.length);
        settleUsageReport(s, { total: 90_000, reportedCached: 43_200, output: 100, protocol: "google", upstream, model });
        assert.equal(led.lines[3]?.prov, "side");
        st = getTtlStatus(upstream, model);
        assert.equal(st.coldSamples, 0, "partial hit (48% > 20%) prov='side' must NOT pollute cold samples");

        // Turn 4c (+90s < 180s, unattributed bs='tail' cold miss with >512KiB payload where prov is undefined):
        // must NOT bypass MIN_SIDE_COLD_GAP_MS
        const sBig = createSession("ttl-observe-unattrib-short");
        sBig.metadata.lastModel = model;
        const bigBody1 = JSON.stringify({
            contents: [{ role: "user", parts: [{ text: makeText("big-p1", 600_000) }] }],
            ...trailingTail,
        });
        const bigBody2 = JSON.stringify({
            contents: [
                { role: "user", parts: [{ text: makeText("big-p1", 600_000) }] },
                { role: "model", parts: [{ text: "ok" }] },
                { role: "user", parts: [{ text: "short-gap unattributed miss" }] },
            ],
            ...trailingTail,
        });
        noteForwardedBody(sBig, bigBody1, 1);
        settleUsageReport(sBig, { total: 150_000, reportedCached: 145_000, output: 100, protocol: "google", upstream, model });
        nowMs += 90_000;
        noteForwardedBody(sBig, bigBody2, 3);
        settleUsageReport(sBig, { total: 152_000, reportedCached: 0, output: 100, protocol: "google", upstream, model });
        st = getTtlStatus(upstream, model);
        assert.equal(st.coldSamples, 0, "<180s unattributed bs='tail' cold miss must NOT bypass MIN_SIDE_COLD_GAP_MS");

        // Turn 4 (+50m > 45m): long sleep/lunch cold miss must NOT pollute cold samples
        nowMs += 50 * 60_000;
        contents.push(
            { role: "model", parts: [{ text: "ok-3" }] },
            { role: "user", parts: [{ text: "after 50m sleep" }] },
        );
        noteForwardedBody(s, snap(), contents.length);
        settleUsageReport(s, { total: 90_000, reportedCached: 0, output: 100, protocol: "google", upstream, model });
        assert.equal(led.lines[4]?.prov, "ttl");
        st = getTtlStatus(upstream, model);
        assert.equal(st.coldSamples, 0, ">45m sleep cold miss must be skipped");

        // Turn 5 (+4m, >=180s and <=45m): genuine cold miss records cleanly
        nowMs += 240_000;
        contents.push(
            { role: "model", parts: [{ text: "ok-4" }] },
            { role: "user", parts: [{ text: "genuine 4m cold miss" }] },
        );
        noteForwardedBody(s, snap(), contents.length);
        settleUsageReport(s, { total: 95_000, reportedCached: 0, output: 100, protocol: "google", upstream, model });
        assert.equal(led.lines[5]?.prov, "side");
        st = getTtlStatus(upstream, model);
        assert.equal(st.coldSamples, 1, ">=180s and <=45m cold miss must record");
        assert.equal(st.upperBoundSec, 240);
    } finally {
        Date.now = realNow;
        _resetSessionsForTest();
        _resetTtlCalibrationForTest();
    }
});

test("observeTtlOutcome skips system/tools seam misses even when bs='tail' and gap >= 180s", () => {
    _resetTtlCalibrationForTest();
    _resetSessionsForTest();
    const realNow = Date.now;
    let nowMs = 1_700_350_000_000;
    Date.now = () => nowMs;
    try {
        const upstream = "https://daily-cloudcode-pa.googleapis.com";
        const model = "gemini-4-seam-ttl-guard-xhigh";
        const s = createSession("ttl-observe-seam-guard");
        s.metadata.lastModel = model;

        const baseSys = { parts: [{ text: makeText("sys-seam-ttl", 300) }] };
        const toolsV1 = [{ functionDeclarations: [{ name: "tool_alpha", description: "v1" }] }];
        const toolsV2 = [{ functionDeclarations: [{ name: "tool_alpha", description: "v2-changed" }] }];
        const contents: Array<{ role: string; parts: Array<{ text: string }> }> = [
            { role: "user", parts: [{ text: makeText("seam-ttl-p1", 4000) }] },
        ];
        // Mirror Google v1internal wire layout: contents serialized BEFORE systemInstruction/tools.
        const makeEnv = (tools: typeof toolsV1) => ({
            project: "p",
            model,
            request: {
                contents: contents.map((m) => ({ ...m })),
                systemInstruction: baseSys,
                tools,
            },
        });

        // Turn 1: warm baseline
        const env1 = makeEnv(toolsV1);
        noteForwardedBody(s, JSON.stringify(env1), contents.length, undefined, undefined, env1);
        settleUsageReport(s, { total: 110_000, reportedCached: 107_000, output: 100, protocol: "google", upstream, model });

        // Turn 2 (+210s >= 180s): host modifies trailing `tools` while `contents` prefix is intact.
        // Produces bs="tail" AND seam=1 (sysToolsChanged) with hitPct=0%. Must NOT record a cold TTL sample.
        nowMs += 210_000;
        contents.push(
            { role: "model", parts: [{ text: "ok-1" }] },
            { role: "user", parts: [{ text: "after host tool change" }] },
        );
        const env2 = makeEnv(toolsV2);
        noteForwardedBody(s, JSON.stringify(env2), contents.length, undefined, undefined, env2);
        settleUsageReport(s, { total: 114_000, reportedCached: 0, output: 100, protocol: "google", upstream, model });

        const led = getCacheLedger(s);
        assert.equal(led.lines[1]?.bs, "tail", "trailing tools divergence after contents classifies as bs='tail'");
        assert.equal(led.lines[1]?.seam, 1, "system/tools change must mark seam=1");
        assert.equal(led.seamEvents?.[0]?.sysToolsChanged, true, "seam event must record sysToolsChanged");
        let st = getTtlStatus(upstream, model);
        assert.equal(st.coldSamples, 0, "seam=1 system/tools cache break must NOT pollute TTL cold samples");

        // Turn 3 (+240s, tools unchanged): genuine provider-side cold miss still records normally.
        nowMs += 240_000;
        contents.push(
            { role: "model", parts: [{ text: "ok-2" }] },
            { role: "user", parts: [{ text: "genuine cold miss after stable tools" }] },
        );
        const env3 = makeEnv(toolsV2);
        noteForwardedBody(s, JSON.stringify(env3), contents.length, undefined, undefined, env3);
        settleUsageReport(s, { total: 118_000, reportedCached: 0, output: 100, protocol: "google", upstream, model });

        assert.equal(led.lines[2]?.seam, undefined, "stable tools cold miss is not a seam");
        st = getTtlStatus(upstream, model);
        assert.equal(st.coldSamples, 1, "genuine stable-tools cold miss >=180s must still record");
        assert.equal(st.upperBoundSec, 240);
    } finally {
        Date.now = realNow;
        _resetSessionsForTest();
        _resetTtlCalibrationForTest();
    }
});

test("getObservedWarmFloorMs guards static idleColdMinutes when calibrated cold threshold is unavailable", () => {
    _resetTtlCalibrationForTest();
    try {
        const origin = "https://daily-cloudcode-pa.googleapis.com";
        const model = "gemini-4-warm-floor-xhigh";
        const min = 60_000;
        let ts = 1_700_400_000_000;

        // Fewer than 3 warm samples -> null
        recordTtlObservation({ upstream: origin, model, gapMs: 10 * min, outcome: "warm", ts: (ts += 1000) });
        recordTtlObservation({ upstream: origin, model, gapMs: 24 * min, outcome: "warm", ts: (ts += 1000) });
        assert.equal(getObservedWarmFloorMs(origin, model), null);

        // 3+ warm samples (up to 24m) with noisy cold misses -> confirmedCold is null, warm floor is 24m
        recordTtlObservation({ upstream: origin, model, gapMs: 15 * min, outcome: "warm", ts: (ts += 1000) });
        for (const g of [4 * min, 6 * min, 8 * min]) {
            recordTtlObservation({ upstream: origin, model, gapMs: g, outcome: "cold", ts: (ts += 1000) });
        }
        assert.equal(getConfirmedColdThresholdMs(origin, model), null);
        const floorMs = getObservedWarmFloorMs(origin, model);
        assert.equal(floorMs, 24 * min);

        // Isolated extreme warm outlier (>=3x secondMax) is rejected
        const outlierModel = "gemini-4-warm-floor-outlier-xhigh";
        for (const g of [2 * min, 4 * min, 5 * min, 30 * min]) {
            recordTtlObservation({ upstream: origin, model: outlierModel, gapMs: g, outcome: "warm", ts: (ts += 1000) });
        }
        assert.equal(getObservedWarmFloorMs(origin, outlierModel), 5 * min);

        // applyBatchPrunePass with static idleColdMinutes=10 + observedWarmFloorMs=24m:
        // blocked at 18m (< 24m * 1.15 = 27.6m), fires at 30m with idleColdSource='warm-floor'
        const t0 = 1_700_450_000_000;
        const messages: BiliMessage[] = [
            makeUserMsg("wf-u1", "start"),
            makeGoogleAssistantCall("wf-c1", "call1", "bash", { cmd: "cat big.log" }),
            makeGoogleToolResult("wf-r1", "call1", "bash", makeText("warm-floor-tool", 4_000)),
            makeUserMsg("wf-u2", "follow up"),
            makeGoogleAssistantCall("wf-c2", "call2", "bash", { cmd: "git status" }),
            makeGoogleToolResult("wf-r2", "call2", "bash", makeText("warm-floor-recent", 800)),
        ];
        const refByRawId = { "wf-r1": "m00003", "wf-r2": "m00006" };
        const baseCfg = {
            enabled: true,
            dedupReads: false,
            dedupCommands: false,
            purgeErrorInputs: false,
            shedOldMedia: false,
            snipEnabled: false,
            preserveRecentMessages: 2,
            idleColdMinutes: 10,
            idleColdUseCalibratedTtl: true,
            idleColdTtlMultiplier: 1.15,
            idleMinToolTokens: 500,
            idleKeepRecentTools: 1,
            minSavingsTokens: 500,
            minCooldownTurns: 10,
        };
        const seed = applyBatchPrunePass(messages, {
            config: baseCfg,
            ledger: createBatchPruneLedger(),
            contentStore: createContentStore(),
            refByRawId,
            countTokens,
            nowMs: t0,
        });
        const at18m = applyBatchPrunePass(messages, {
            config: baseCfg,
            ledger: seed.ledger,
            contentStore: seed.contentStore,
            refByRawId,
            countTokens,
            nowMs: t0 + 18 * min,
            observedWarmFloorMs: floorMs!,
        });
        assert.equal(at18m.idleColdTriggered, false, "18m idle must NOT fire when observedWarmFloorMs=24m");
        assert.equal(at18m.committedNow, 0);

        const at30m = applyBatchPrunePass(messages, {
            config: baseCfg,
            ledger: seed.ledger,
            contentStore: seed.contentStore,
            refByRawId,
            countTokens,
            nowMs: t0 + 30 * min,
            observedWarmFloorMs: floorMs!,
        });
        assert.equal(at30m.idleColdTriggered, true, "30m idle past 24m*1.15 must fire");
        assert.equal(at30m.idleColdSource, "warm-floor");
        assert.equal(at30m.idleColdThresholdMs, Math.round(24 * min * 1.15));
    } finally {
        _resetTtlCalibrationForTest();
    }
});

test("applyBatchPrunePass honors calibratedIdleColdMs, lastUpstreamAtMs freshness, and static-minutes fallback precedence", () => {
    const t0 = 1_700_000_000_000;
    const min = 60_000;
    const oldOut = makeText("old-calibrated-tool", 4_000);
    const recentOut = makeText("recent-calibrated-tool", 800);
    const messages: BiliMessage[] = [
        makeUserMsg("u1", "start"),
        makeGoogleAssistantCall("c1", "call1", "bash", { cmd: "cat big.log" }),
        makeGoogleToolResult("r1", "call1", "bash", oldOut),
        makeUserMsg("u2", "next"),
        makeGoogleAssistantCall("c2", "call2", "bash", { cmd: "git status" }),
        makeGoogleToolResult("r2", "call2", "bash", recentOut),
    ];
    const refByRawId = { r1: "m00003", r2: "m00006" };
    const calibratedThresholdMs = Math.round(38 * min * 1.15); // 43.7m

    const baseCfg = {
        enabled: true,
        dedupReads: false,
        dedupCommands: false,
        purgeErrorInputs: false,
        shedOldMedia: false,
        snipEnabled: false,
        preserveRecentMessages: 2,
        idleColdMinutes: 0,
        idleColdUseCalibratedTtl: true,
        idleColdTtlMultiplier: 1.15,
        idleMinToolTokens: 500,
        idleKeepRecentTools: 1,
        minSavingsTokens: 500,
        minCooldownTurns: 10,
    };

    // 1. Uncalibrated (calibratedIdleColdMs undefined) with idleColdMinutes=0 never fires even after 2h
    const prime = applyBatchPrunePass(messages, {
        config: baseCfg,
        ledger: createBatchPruneLedger(),
        nowMs: t0,
        contentStore: createContentStore(),
        refByRawId,
        countTokens,
    });
    const afterTwoHoursUncalibrated = applyBatchPrunePass(messages, {
        config: baseCfg,
        ledger: prime.ledger,
        nowMs: t0 + 120 * min,
        contentStore: prime.contentStore,
        refByRawId,
        countTokens,
    });
    assert.equal(afterTwoHoursUncalibrated.committedNow, 0);
    assert.equal(afterTwoHoursUncalibrated.idleColdTriggered, false);
    assert.equal(afterTwoHoursUncalibrated.idleColdSource, undefined);

    // 2. Calibrated threshold stays off below 43.7m and respects minSavingsTokens
    const belowCalibrated = applyBatchPrunePass(messages, {
        config: baseCfg,
        ledger: prime.ledger,
        nowMs: t0 + 40 * min,
        calibratedIdleColdMs: calibratedThresholdMs,
        contentStore: prime.contentStore,
        refByRawId,
        countTokens,
    });
    assert.equal(belowCalibrated.committedNow, 0);
    assert.equal(belowCalibrated.idleColdTriggered, false);

    // 3. lastUpstreamAtMs newer than ledger.lastPassAtMs prevents false idle trigger
    const guardedByUpstream = applyBatchPrunePass(messages, {
        config: baseCfg,
        ledger: { ...prime.ledger, lastPassAtMs: t0 },
        nowMs: t0 + 45 * min,
        lastUpstreamAtMs: t0 + 40 * min,
        calibratedIdleColdMs: calibratedThresholdMs,
        contentStore: prime.contentStore,
        refByRawId,
        countTokens,
    });
    assert.equal(guardedByUpstream.committedNow, 0);
    assert.equal(guardedByUpstream.idleColdTriggered, false);

    // 4. Calibrated threshold overrides static idleColdMinutes=10 (blocked at 15m, fires at 45m)
    const staticOverridden = applyBatchPrunePass(messages, {
        config: { ...baseCfg, idleColdMinutes: 10 },
        ledger: { ...prime.ledger, lastPassAtMs: t0 },
        nowMs: t0 + 15 * min,
        calibratedIdleColdMs: calibratedThresholdMs,
        contentStore: prime.contentStore,
        refByRawId,
        countTokens,
    });
    assert.equal(staticOverridden.committedNow, 0);
    assert.equal(staticOverridden.idleColdTriggered, false);

    // 5. Fallback to static idleColdMinutes=10 when calibratedIdleColdMs is omitted
    const staticFallback = applyBatchPrunePass(messages, {
        config: { ...baseCfg, idleColdMinutes: 10 },
        ledger: { ...prime.ledger, lastPassAtMs: t0 },
        nowMs: t0 + 15 * min,
        contentStore: prime.contentStore,
        refByRawId,
        countTokens,
    });
    assert.equal(staticFallback.gateReason, "idle-cold-cache");
    assert.equal(staticFallback.idleColdTriggered, true);
    assert.equal(staticFallback.idleColdSource, "static-minutes");
    assert.equal(staticFallback.idleColdThresholdMs, 10 * min);
    assert.equal(staticFallback.idleColdElapsedMs, 15 * min);

    // 6. Calibrated idle-cold-cache fires at >= 43.7m and archives losslessly to CCR
    const blockedSmall = applyBatchPrunePass(messages, {
        config: { ...baseCfg, minSavingsTokens: 50_000 },
        ledger: { ...prime.ledger, lastPassAtMs: t0 },
        nowMs: t0 + 45 * min,
        calibratedIdleColdMs: calibratedThresholdMs,
        contentStore: prime.contentStore,
        refByRawId,
        countTokens,
    });
    assert.equal(blockedSmall.committedNow, 0);
    assert.equal(blockedSmall.gateReason, "below-min-savings");
    assert.equal(blockedSmall.idleColdTriggered, false);

    const calibratedFired = applyBatchPrunePass(messages, {
        config: baseCfg,
        ledger: { ...prime.ledger, lastPassAtMs: t0 },
        nowMs: t0 + 45 * min,
        lastUpstreamAtMs: t0,
        calibratedIdleColdMs: calibratedThresholdMs,
        contentStore: prime.contentStore,
        refByRawId,
        countTokens,
    });
    assert.equal(calibratedFired.gateReason, "idle-cold-cache");
    assert.equal(calibratedFired.idleColdTriggered, true);
    assert.equal(calibratedFired.idleColdSource, "calibrated-ttl");
    assert.equal(calibratedFired.idleColdThresholdMs, calibratedThresholdMs);
    assert.equal(calibratedFired.idleColdElapsedMs, 45 * min);
    assert.equal(calibratedFired.committedNow, 1);
    assert.ok(isStoredPlaceholderText(calibratedFired.messages[2]!.text!));
    const ret = applyRetrieve({ store: calibratedFired.contentStore!, ref: "m00003" });
    assert.equal(ret.ok && ret.text, oldOut);
});

test("prepareGoogle wires calibrated TTL idle-cold-cache end-to-end while guarding uncalibrated sessions and internalRebuild turns", async () => {
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    _resetTtlCalibrationForTest();
    try {
        const origin = "https://daily-cloudcode-pa.googleapis.com";
        const model = "gemini-4-neon-xhigh";
        const core = createCore();
        const prompts = resolvePrompts(undefined);
        const baseOpts = loadOptions({});
        const fakeReq = { headers: {} } as unknown as import("node:http").IncomingMessage;
        const ccrCfg = { enabled: true, minToolTokens: 50_000 };
        const bpCfg = applyCompressSettings(defaultConfig(524_288), 524_288, {
            ccr: ccrCfg,
            batchPrune: {
                enabled: true,
                dedupReads: false,
                dedupCommands: false,
                purgeErrorInputs: false,
                shedOldMedia: false,
                snipEnabled: false,
                preserveRecentMessages: 2,
                idleColdMinutes: 0,
                idleColdUseCalibratedTtl: true,
                idleColdTtlMultiplier: 1.15,
                idleMinToolTokens: 250,
                idleKeepRecentTools: 1,
                minSavingsTokens: 500,
                minCooldownTurns: 10,
            },
        }) as Config;

        const oldBashOut = makeText("old-e2e-bash", 12_000);
        const recentBashOut = makeText("recent-e2e-bash", 1_600);
        const makeBody = () => ({
            contents: [
                { role: "user", parts: [{ text: "investigate logs" }] },
                { role: "model", parts: [{ functionCall: { id: "c_old", name: "bash", args: { cmd: "cat app.log" } } }] },
                { role: "user", parts: [{ functionResponse: { id: "c_old", name: "bash", response: { output: oldBashOut } } }] },
                { role: "model", parts: [{ functionCall: { id: "c_new", name: "bash", args: { cmd: "git status" } } }] },
                { role: "user", parts: [{ functionResponse: { id: "c_new", name: "bash", response: { output: recentBashOut } } }] },
                { role: "user", parts: [{ text: "back after break" }] },
            ],
        });

        // 1. Uncalibrated bucket: 2h idle does NOT trigger idle-cold-cache
        const uncalSession = getSession("ttl-e2e-uncalibrated");
        storeEffectiveCcr(uncalSession, ccrCfg);
        uncalSession.metadata.batchPrune = {
            ...createBatchPruneLedger(),
            lastPassAtMs: Date.now() - 120 * 60_000,
        };
        const uncalPrep = await prepareGoogle(
            makeBody(),
            baseOpts,
            core,
            bpCfg,
            prompts,
            {},
            () => {},
            uncalSession,
            false,
            524_288,
            model,
            true,
            false,
            origin,
            fakeReq,
        );
        const uncalBp = uncalPrep.session.metadata.batchPrune as { committed?: Record<string, { kind: string }> };
        assert.equal(Object.keys(uncalBp.committed ?? {}).length, 0, "uncalibrated bucket must not trigger idle-cold-cache");

        // Calibrate Neon bucket (~38m cold -> ~43.7m threshold)
        const min = 60_000;
        let sampleTs = Date.now() - 200 * min;
        for (const g of [5 * min, 15 * min, 25 * min, 28 * min]) {
            recordTtlObservation({ upstream: origin, model, gapMs: g, outcome: "warm", ts: sampleTs += 1000 });
        }
        for (const g of [35 * min, 38 * min]) {
            recordTtlObservation({ upstream: origin, model, gapMs: g, outcome: "cold", ts: sampleTs += 1000 });
        }

        // 2. internalRebuild=true must NEVER trigger idle-cold-cache even when calibrated & idle >= threshold
        const rebuildSession = getSession("ttl-e2e-internal-rebuild");
        storeEffectiveCcr(rebuildSession, ccrCfg);
        rebuildSession.metadata.batchPrune = {
            ...createBatchPruneLedger(),
            lastPassAtMs: Date.now() - 60 * min,
        };
        const rebuildPrep = await prepareGoogle(
            makeBody(),
            baseOpts,
            core,
            bpCfg,
            prompts,
            {},
            () => {},
            rebuildSession,
            false,
            524_288,
            model,
            true,
            false,
            origin,
            fakeReq,
            true,
        );
        const rebuildBp = rebuildPrep.session.metadata.batchPrune as { committed?: Record<string, { kind: string }> };
        assert.equal(Object.keys(rebuildBp.committed ?? {}).length, 0, "internalRebuild must never trigger idle-cold-cache");

        // 3. Normal turn after calibrated threshold fires idle-tool-fold & logs calibrated-ttl
        const calSession = getSession("ttl-e2e-calibrated");
        storeEffectiveCcr(calSession, ccrCfg);
        const idleStart = Date.now() - 60 * min;
        calSession.metadata.batchPrune = {
            ...createBatchPruneLedger(),
            lastPassAtMs: idleStart,
        };
        calSession.metadata.cacheLedger = { lines: [{ at: idleStart }] };
        const infoLogs: string[] = [];
        const calPrep = await prepareGoogle(
            makeBody(),
            baseOpts,
            core,
            bpCfg,
            prompts,
            {},
            (level, msg) => {
                if (level === "info") infoLogs.push(msg);
            },
            calSession,
            false,
            524_288,
            model,
            true,
            false,
            origin,
            fakeReq,
        );
        const calBp = calPrep.session.metadata.batchPrune as { committed?: Record<string, { kind: string }> };
        const committedEntries = Object.values(calBp.committed ?? {});
        assert.equal(committedEntries.length, 1);
        assert.equal(committedEntries[0]?.kind, "idle-tool-fold");
        const storeRefs = Object.keys(contentStoreOf(calPrep.session)?.byRef ?? {});
        assert.equal(storeRefs.length, 1);
        const recovered = applyRetrieve({ store: contentStoreOf(calPrep.session)!, ref: storeRefs[0]! });
        assert.equal(recovered.ok && recovered.text, oldBashOut);
        assert.ok(
            infoLogs.some((m) => m.includes("gate=idle-cold-cache") && m.includes("calibrated-ttl")),
            `expected calibrated-ttl idle log, got: ${infoLogs.join(" | ")}`,
        );
    } finally {
        _resetTtlCalibrationForTest();
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

test("ttl-calibration stratifies high-gap cold bands so short-gap cold noise bursts cannot flush out long-gap TTL evidence", () => {
    _resetTtlCalibrationForTest();
    try {
        const origin = "https://daily-cloudcode-pa.googleapis.com";
        const model = "gemini-4-hydrogen-xhigh";
        const min = 60_000;
        let ts = 1_700_000_000_000;

        // 4 proven warm gaps up to 4m.
        for (const g of [1 * min, 2 * min, 3 * min, 4 * min]) {
            recordTtlObservation({ upstream: origin, model, gapMs: g, outcome: "warm", ts: (ts += 1_000) });
        }
        // 8 proven high-gap cold misses across >=15m and >=30m strata.
        for (const g of [16 * min, 18 * min, 20 * min, 22 * min, 31 * min, 33 * min, 35 * min, 38 * min]) {
            recordTtlObservation({ upstream: origin, model, gapMs: g, outcome: "cold", ts: (ts += 1_000) });
        }
        // Flood 35 short-gap cold noise misses (1.5m < 4m) past the 32-sample cold quota.
        for (let i = 0; i < 35; i++) {
            recordTtlObservation({ upstream: origin, model, gapMs: 90_000, outcome: "cold", ts: (ts += 1_000) });
        }

        const midStatus = getTtlStatus(origin, model);
        assert.equal(midStatus.coldSamples, 32, "cold sample quota must remain capped at 32");
        assert.equal(getConfirmedColdThresholdMs(origin, model), null, "while short-gap noise dominates (>50%), noisy guard stays null");

        // Adding 8 newer high-gap cold samples (6m..9.5m) unlocks calibration ONLY because the 8 older >=15m/>=30m cold samples survived stratification (8 + 8 = 16/32 >= 50%).
        for (let i = 0; i < 8; i++) {
            recordTtlObservation({ upstream: origin, model, gapMs: (6 + i * 0.5) * min, outcome: "cold", ts: (ts += 1_000) });
        }
        const postStatus = getTtlStatus(origin, model);
        assert.equal(postStatus.coldSamples, 32);
        const cal = getConfirmedColdThresholdMs(origin, model);
        assert.ok(cal, "preserved >=15m/>=30m cold strata + 8 newer >5m cold samples must clear 50% guard and calibrate");
        assert.equal(cal.warmBoundMs, 4 * min);
        assert.equal(cal.coldSamples, 16, "all 8 preserved high-gap + 8 newer >5m cold samples must survive stratification");
        assert.equal(cal.coldAnchorMs, 7.5 * min, `expected p20 anchor 7.5m from 16 clean cold samples, got ${cal.coldAnchorMs}ms`);
    } finally {
        _resetTtlCalibrationForTest();
    }
});

test("batch-prune respects protectedLatestTools and protectedTools across idle-tool-fold and emergency-snip", async () => {
    const min = 60_000;
    const rawGoogleFrResult = (id: string, callId: string, toolName: string, text: string): BiliMessage => ({
        id,
        role: "tool",
        contentType: "tool-result",
        text,
        rawGoogleParts: [{ functionResponse: { id: callId, name: toolName, response: { output: text } } }] as GooglePart[],
    });

    // 1. idle-tool-fold & emergency-snip protect latest exit_plan_mode, enter_plan_mode, and update_steps
    //    (even when paired tool-calls are absent or toolName lives only in rawGoogleParts) while archiving older ones.
    const msgs: BiliMessage[] = [
        { id: "u0", role: "user", contentType: "text", text: "Start plan workflow" },
        rawGoogleFrResult("old_exit", "c_exit_1", "exit_plan_mode", `Plan mode is off.\n${makeText("old-plan-1", 4000)}`),
        rawGoogleFrResult("old_enter", "c_enter_1", "enter_plan_mode", `Plan mode is on.\n${makeText("old-enter-1", 4000)}`),
        makeGoogleToolResult("old_steps", "c_steps_1", "update_steps", makeText("old-steps-1", 4000)),
        rawGoogleFrResult("new_exit", "c_exit_2", "exit_plan_mode", `Plan mode is off.\n${makeText("active-plan-2", 4000)}`),
        rawGoogleFrResult("new_enter", "c_enter_2", "enter_plan_mode", `Plan mode is on.\n${makeText("active-enter-2", 4000)}`),
        makeGoogleToolResult("new_steps", "c_steps_2", "update_steps", makeText("active-steps-2", 4000)),
        makeGoogleToolResult("pinned_all", "c_pin_1", "pinned_tool", makeText("pinned-1", 4000)),
        makeGoogleToolResult("pinned_all_2", "c_pin_2", "pinned_tool", makeText("pinned-2", 4000)),
        // Trailing recent messages to keep the protected ones outside idleKeepRecentTools / snipKeepRecentMessages
        ...Array.from({ length: 8 }, (_, k) =>
            makeGoogleToolResult(`recent_${k}`, `c_rec_${k}`, "bash", `ok ${k}`),
        ),
    ];
    const refByRawId: Record<string, string> = {};
    msgs.forEach((m, idx) => {
        refByRawId[m.id] = `m${String(idx + 1).padStart(5, "0")}`;
    });

    const idleRes = applyBatchPrunePass(msgs, {
        config: {
            enabled: true,
            idleColdMinutes: 10,
            idleMinToolTokens: 500,
            idleKeepRecentTools: 4,
            minSavingsTokens: 100,
        },
        ledger: { ...createBatchPruneLedger(), lastPassAtMs: 1_000_000 },
        nowMs: 1_000_000 + 20 * min,
        contentStore: createContentStore(),
        refByRawId,
        protectedTools: ["pinned_tool"],
        protectedLatestTools: ["update_steps", "exit_plan_mode", "enter_plan_mode"],
        countTokens,
    });
    assert.ok(idleRes.ledger.committed["old_exit"], "older exit_plan_mode result may archive");
    assert.ok(idleRes.ledger.committed["old_enter"], "older enter_plan_mode result may archive");
    assert.ok(idleRes.ledger.committed["old_steps"], "older update_steps result may archive");
    assert.equal(idleRes.ledger.committed["new_exit"], undefined, "latest exit_plan_mode must be protected from idle-tool-fold");
    assert.equal(idleRes.ledger.committed["new_enter"], undefined, "latest enter_plan_mode must be protected from idle-tool-fold");
    assert.equal(idleRes.ledger.committed["new_steps"], undefined, "latest update_steps must be protected from idle-tool-fold");
    assert.equal(idleRes.ledger.committed["pinned_all"], undefined, "protectedTools older result must stay protected");
    assert.equal(idleRes.ledger.committed["pinned_all_2"], undefined, "protectedTools newer result must stay protected");

    const snipRes = applyBatchPrunePass(msgs, {
        config: {
            enabled: true,
            snipEnabled: true,
            snipTriggerRatio: 0.88,
            snipTargetRatio: 0.4,
            snipKeepRecentMessages: 4,
            snipMinToolTokens: 250,
            minSavingsTokens: 100,
        },
        ledger: createBatchPruneLedger(),
        modelContextLimit: 10_000,
        currentTokens: 9_500,
        currentTokensReflectsReplay: true,
        contentStore: createContentStore(),
        refByRawId,
        protectedTools: ["pinned_tool"],
        protectedLatestTools: ["update_steps", "exit_plan_mode", "enter_plan_mode"],
        countTokens,
    });
    assert.ok(snipRes.ledger.committed["old_exit"], "emergency-snip may archive superseded exit_plan_mode");
    assert.ok(snipRes.ledger.committed["old_enter"], "emergency-snip may archive superseded enter_plan_mode");
    assert.ok(snipRes.ledger.committed["old_steps"], "emergency-snip may archive superseded update_steps");
    assert.equal(snipRes.ledger.committed["new_exit"], undefined, "latest exit_plan_mode must be protected from emergency-snip");
    assert.equal(snipRes.ledger.committed["new_enter"], undefined, "latest enter_plan_mode must be protected from emergency-snip");
    assert.equal(snipRes.ledger.committed["new_steps"], undefined, "latest update_steps must be protected from emergency-snip");
    assert.equal(snipRes.ledger.committed["pinned_all"], undefined, "protectedTools must survive emergency-snip");
    assert.equal(snipRes.ledger.committed["pinned_all_2"], undefined, "protectedTools must survive emergency-snip");

    // 2. End-to-end prepareGoogle forwards config.protectedLatestTools into batch-prune
    _resetSessionsForTest();
    _resetStoreForTest();
    try {
        const core = createCore({});
        const ccrCfg = { enabled: true, minToolTokens: 50_000, exemptErrors: true };
        const cfg = applyCompressSettings(defaultConfig(512_000), 512_000, {
            protectedLatestTools: ["exit_plan_mode"],
            ccr: ccrCfg,
            batchPrune: {
                enabled: true,
                preserveRecentMessages: 2,
                idleColdMinutes: 5,
                idleMinToolTokens: 200,
                idleKeepRecentTools: 2,
                snipEnabled: false,
                minSavingsTokens: 100,
            },
        });
        const prompts = resolvePrompts();
        const opts = loadOptions({});
        const session = createSession("e2e-protected-latest-bp");
        storeEffectiveCcr(session, ccrCfg);
        const past = Date.now() - 20 * min;
        session.metadata.batchPrune = { ...createBatchPruneLedger(), lastPassAtMs: past };
        const fakeReq = { headers: {} } as Parameters<typeof prepareGoogle>[14];

        const oldPlanText = `Plan mode is off.\n${makeText("plan-v1", 4_000)}`;
        const newPlanText = `Plan mode is off.\n${makeText("plan-v2", 4_000)}`;
        const e2eMsgs: BiliMessage[] = [
            { id: "eu0", role: "user", contentType: "text", text: "Plan and execute" },
            { id: "etc1", role: "assistant", contentType: "tool-call", toolName: "exit_plan_mode", toolCallId: "call_e1", text: '{"plan":"v1"}' },
            makeGoogleToolResult("etr1", "call_e1", "exit_plan_mode", oldPlanText),
            { id: "etc2", role: "assistant", contentType: "tool-call", toolName: "exit_plan_mode", toolCallId: "call_e2", text: '{"plan":"v2"}' },
            makeGoogleToolResult("etr2", "call_e2", "exit_plan_mode", newPlanText),
            { id: "eu1", role: "user", contentType: "text", text: "Proceed with step 1" },
            { id: "etc3", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "call_b1", text: "echo 1" },
            makeGoogleToolResult("etr3", "call_b1", "bash", "1"),
            { id: "etc4", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "call_b2", text: "echo 2" },
            makeGoogleToolResult("etr4", "call_b2", "bash", "2"),
        ];
        const prep = await prepareGoogle(
            { contents: coreToGoogle(e2eMsgs) },
            opts,
            core,
            cfg,
            prompts,
            {},
            () => {},
            session,
            false,
            512_000,
            "gemini-4-neon-xhigh",
            true,
            false,
            "https://daily-cloudcode-pa.googleapis.com",
            fakeReq,
        );
        const committed = ((prep.session.metadata.batchPrune as { committed?: Record<string, unknown> } | undefined)?.committed) ?? {};
        assert.equal(Object.keys(committed).length, 1, `expected only older exit_plan_mode archived, got ${JSON.stringify(Object.keys(committed))}`);
        const escapeJson = (s: string) => JSON.stringify(s).slice(1, -1);
        assert.ok(prep.body.includes("[acp-stored"), "archived older exit_plan_mode must emit CCR placeholder in outbound body");
        assert.ok(prep.body.includes(escapeJson(newPlanText)), "latest exit_plan_mode full payload must remain intact in outbound body");
        assert.ok(!prep.body.includes(escapeJson(oldPlanText)), "older superseded exit_plan_mode full payload must be archived in outbound body");
        const refs = Object.keys(contentStoreOf(prep.session)?.byRef ?? {});
        assert.equal(refs.length, 1);
        const restored = applyRetrieve({ store: contentStoreOf(prep.session)!, ref: refs[0]! });
        assert.equal(restored.ok && restored.text, oldPlanText);
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

test("yieldCliffRatio decouples one-shot compress yield from hardCliffRatio and snipSoftExcludedCount tracks excludeTools snips", () => {
    const contentStore = createContentStore();
    const baseCfg = {
        enabled: true,
        snipEnabled: true,
        snipTriggerRatio: 0.88,
        snipTargetRatio: 0.74,
        snipKeepRecentMessages: 2,
        snipMinToolTokens: 200,
        snipYieldToCompress: true,
        minSavingsTokens: 1_000,
    };

    // 1. Non-excluded tool (bash) at 90.5% with hardCliffRatio=0.90, yieldCliffRatio=0.92:
    //    - deferSnipForPendingCompress=true yields ("awaiting-compress")
    //    - deferSnipForPendingCompress=false lets hardCliffRatio=0.90 fire even during cooldown
    //    - snipSoftExcludedCount stays 0 when only non-excluded tools are snipped
    const bashMsgs: BiliMessage[] = [
        { id: "u0", role: "user", contentType: "text", text: "run" },
        { id: "tc0", role: "assistant", contentType: "tool-call", toolName: "run_command", toolCallId: "cb0", text: "{}" },
        makeGoogleToolResult("tr0", "cb0", "run_command", makeText("bashlog", 20_000)),
        { id: "a0", role: "assistant", contentType: "text", text: "ok" },
        { id: "u1", role: "user", contentType: "text", text: "next" },
    ];
    const yielded = applyBatchPrunePass(bashMsgs, {
        config: baseCfg,
        ledger: { ...createBatchPruneLedger(), turnCounter: 5, lastSnipTurn: 5 },
        contentStore,
        refByRawId: { tr0: "m00003" },
        excludeTools: ["read_file"],
        modelContextLimit: 100_000,
        currentTokens: 90_500,
        currentTokensReflectsReplay: true,
        cachedPrefixTokens: 90_500,
        hardCliffRatio: 0.90,
        yieldCliffRatio: 0.92,
        deferSnipForPendingCompress: true,
        countTokens,
    });
    assert.equal(yielded.snipCommittedCount, 0, "yieldCliffRatio=0.92 allows compress yield at 90.5% despite hardCliffRatio=0.90");
    assert.equal(yielded.gateReason, "awaiting-compress");
    assert.equal(yielded.snipSoftExcludedCount, 0);

    const noYieldHardCliff = applyBatchPrunePass(bashMsgs, {
        config: baseCfg,
        ledger: { ...createBatchPruneLedger(), turnCounter: 5, lastSnipTurn: 5 },
        contentStore,
        refByRawId: { tr0: "m00003" },
        excludeTools: ["read_file"],
        modelContextLimit: 100_000,
        currentTokens: 90_500,
        currentTokensReflectsReplay: true,
        cachedPrefixTokens: 90_500,
        hardCliffRatio: 0.90,
        yieldCliffRatio: 0.92,
        deferSnipForPendingCompress: false,
        countTokens,
    });
    assert.equal(noYieldHardCliff.snipCommittedCount, 1, "without pending compress yield, hardCliffRatio=0.90 bypasses cooldown");
    assert.equal(noYieldHardCliff.gateReason, "emergency-snip");
    assert.equal(noYieldHardCliff.snipSoftExcludedCount, 0, "non-excluded tool must keep snipSoftExcludedCount=0");

    // 2. Above yieldCliffRatio (92.5% >= 0.92), snip fires even when deferSnipForPendingCompress=true;
    //    and when excludeTools (read_file) is snipped, snipSoftExcludedCount counts those items.
    const readMsgs: BiliMessage[] = [
        { id: "ru0", role: "user", contentType: "text", text: "read" },
        { id: "rtc0", role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: "cr0", text: "{}" },
        makeGoogleToolResult("rtr0", "cr0", "read_file", makeText("read1", 20_000)),
        { id: "rtc1", role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: "cr1", text: "{}" },
        makeGoogleToolResult("rtr1", "cr1", "read_file", makeText("read2", 20_000)),
        { id: "ra0", role: "assistant", contentType: "text", text: "ok" },
        { id: "ru1", role: "user", contentType: "text", text: "next" },
    ];
    const aboveYield = applyBatchPrunePass(readMsgs, {
        config: baseCfg,
        ledger: createBatchPruneLedger(),
        contentStore,
        refByRawId: { rtr0: "m00003", rtr1: "m00005" },
        excludeTools: ["read_file"],
        modelContextLimit: 100_000,
        currentTokens: 92_500,
        currentTokensReflectsReplay: true,
        cachedPrefixTokens: 92_500,
        hardCliffRatio: 0.90,
        yieldCliffRatio: 0.92,
        deferSnipForPendingCompress: true,
        countTokens,
    });
    assert.equal(aboveYield.gateReason, "emergency-snip");
    assert.equal(aboveYield.snipCommittedCount, 2);
    assert.equal(aboveYield.snipSoftExcludedCount, 2, "must report exact count of snipped excludeTools items");
});

test("emergency-snip suppresses stale pre-snip nudge on first non-excluded relief, but keeps nudge when excludeTools archived, sawtooth streak >= 2, or relief is insufficient", async () => {
    const buildHistory = (readBytes: number, toolName: string): BiliMessage[] => {
        const msgs: BiliMessage[] = [{ id: "u0", role: "user", contentType: "text", text: "audit files" }];
        for (let i = 0; i < 3; i++) {
            msgs.push(
                { id: `ou_${i}`, role: "user", contentType: "text", text: makeText(`old_user_${i}`, 12_000) },
                { id: `oa_${i}`, role: "assistant", contentType: "text", text: makeText(`old_asst_${i}`, 12_000) },
            );
        }
        const count = 3;
        const perRead = Math.floor(readBytes / count);
        for (let i = 0; i < count; i++) {
            msgs.push(
                { id: `tc_${i}`, role: "assistant", contentType: "tool-call", toolName, toolCallId: `cr_${i}`, text: JSON.stringify({ path: `/src/f${i}.ts` }) },
                makeGoogleToolResult(`tr_${i}`, `cr_${i}`, toolName, makeText(`file${i}`, perRead)),
            );
        }
        for (let i = 0; i < 4; i++) {
            msgs.push(
                { id: `ru_${i}`, role: "user", contentType: "text", text: `follow-up ${i}` },
                { id: `ra_${i}`, role: "assistant", contentType: "text", text: `reply ${i}` },
            );
        }
        return msgs;
    };

    const runScenario = async (optsIn: {
        sid: string;
        usageTokens: number;
        readBytes: number;
        toolName?: string;
        priorLedger?: ReturnType<typeof createBatchPruneLedger>;
    }) => {
        _resetSessionsForTest();
        _resetStoreForTest();
        try {
            const core = createCore({});
            const ccrCfg = { enabled: true, minToolTokens: 80_000, excludeTools: ["read_file"], exemptErrors: true };
            const cfg = applyCompressSettings(defaultConfig(100_000), 100_000, {
                maxContextLimit: "78%",
                emergencyThresholdPercent: "90%",
                nudgeMinUsage: "62%",
                nudgeGrowthTokens: 20_000,
                ccr: ccrCfg,
                batchPrune: {
                    enabled: true,
                    snipEnabled: true,
                    snipTriggerRatio: 0.88,
                    snipTargetRatio: 0.65,
                    snipKeepRecentMessages: 4,
                    snipMinToolTokens: 200,
                    snipYieldToCompress: true,
                    minSavingsTokens: 1_000,
                },
            });
            const prompts = resolvePrompts();
            const opts = loadOptions({});
            const session = createSession(optsIn.sid);
            storeEffectiveCcr(session, ccrCfg);
            if (optsIn.priorLedger) session.metadata.batchPrune = optsIn.priorLedger;
            session.stats.lastInputTokens = optsIn.usageTokens;
            session.stats.lastInputTokensSource = "usage";
            session.metadata.pressureNudgeGate = {
                at: Date.now() - 10_000,
                tokens: 90_000,
                reductionKey: `${session.state.nextBlockId}:0`,
                level: "over-limit",
                snipYieldGranted: true,
            };
            const logs: string[] = [];
            const fakeReq = { headers: {} } as Parameters<typeof prepareGoogle>[14];
            const prep = await prepareGoogle(
                { contents: coreToGoogle(buildHistory(optsIn.readBytes, optsIn.toolName ?? "run_command")) },
                opts,
                core,
                cfg,
                prompts,
                {},
                (_lvl, msg) => logs.push(msg),
                session,
                false,
                100_000,
                "gemini-4-hydrogen-tiered-xhigh",
                true,
                false,
                "https://daily-cloudcode-pa.googleapis.com",
                fakeReq,
            );
            return { prep, logs };
        } finally {
            _resetSessionsForTest();
            _resetStoreForTest();
        }
    };

    // 1a. First emergency-snip archives ordinary non-excluded tools (run_command) and relieves 94% -> ~70% (< 78%):
    //     must suppress stale pre-snip nudge AND clear stale pressureNudgeGate (with rollback saved).
    const relieved = await runScenario({ sid: "snip-relieved-normal", usageTokens: 94_000, readBytes: 100_000, toolName: "run_command" });
    assert.ok(relieved.prep.body.includes("[acp-stored"), "emergency-snip must archive run_command payloads");
    assert.equal(relieved.prep.nudgeOutcome, "gated", "stale pre-snip nudge must be suppressed when first non-excluded snip relieves context < maxContextLimitPct");
    assert.equal(relieved.prep.pendingNudgeLatch, undefined, "suppressed pre-snip nudge must not latch");
    assert.equal(relieved.prep.session.metadata.pressureNudgeGate, undefined, "stale pre-snip pressureNudgeGate must clear so next cycle arms cleanly");
    assert.equal(relieved.prep.pressureNudgeGateRollback?.existed, true, "pressureNudgeGate rollback snapshot must be preserved");
    assert.ok(
        relieved.logs.some((l) => l.includes("skipping stale pre-snip nudge")),
        `expected suppression log, got:\n${relieved.logs.join("\n")}`,
    );

    // 1b. HardCliff emergency-snip forced to archive excludeTools (read_file, softExcluded > 0):
    //     must KEEP compress nudge so the model folds cleanly instead of triggering an acp_retrieve storm.
    const softExcluded = await runScenario({ sid: "snip-relieved-soft-excl", usageTokens: 94_000, readBytes: 100_000, toolName: "read_file" });
    assert.ok(softExcluded.prep.body.includes("[acp-stored"), "emergency-snip must archive read_file payloads at hard cliff");
    assert.equal(softExcluded.prep.nudgeOutcome, "injected", "compress nudge must be kept when emergency-snip archived excludeTools items");
    assert.ok(
        softExcluded.logs.some((l) => l.includes("excludeTools item(s)") && l.includes("keeping compress nudge")),
        `expected softExcluded keep log, got:\n${softExcluded.logs.join("\n")}`,
    );

    // 2. Repeated emergency-snip (sawtooth streak >= 2) keeps compress nudge even when non-excluded relief < 78%.
    const sawtooth = await runScenario({
        sid: "snip-sawtooth-keep",
        usageTokens: 94_000,
        readBytes: 100_000,
        toolName: "run_command",
        priorLedger: { ...createBatchPruneLedger(), turnCounter: 5, lastSnipTurn: 3, recentSnipStreak: 1 },
    });
    assert.ok(sawtooth.prep.body.includes("[acp-stored"), "sawtooth emergency-snip must still archive");
    assert.equal(sawtooth.prep.nudgeOutcome, "injected", "sawtooth streak >= 2 must keep compress nudge to break repeated snipping");
    assert.ok(
        sawtooth.logs.some((l) => l.includes("sawtooth streak=2") && l.includes("keeping compress nudge")),
        `expected sawtooth keep log, got:\n${sawtooth.logs.join("\n")}`,
    );

    // 3. First emergency-snip with insufficient relief (post-snip still >= 78%) keeps compress nudge.
    const partial = await runScenario({ sid: "snip-partial-keep", usageTokens: 96_000, readBytes: 24_000, toolName: "run_command" });
    assert.ok(partial.prep.body.includes("[acp-stored"), "partial emergency-snip must still archive");
    assert.equal(partial.prep.nudgeOutcome, "injected", "when post-snip remains >= maxContextLimitPct, compress nudge must still be injected");
});

test("shed-old-media preserves leading <acp> render tag so commit turn and replay turns serialize byte-identically on Google wire", () => {
    const core = createCore({ countTokens });
    const cfg: Config = defaultConfig(512_000);
    const t0 = 1_797_838_865_000;
    const bigB64 = "A".repeat(24_000);
    const bpCfg = {
        enabled: true,
        dedupReads: false,
        purgeErrorInputs: false,
        shedOldMedia: true,
        keepRecentMediaTurns: 2,
        preserveRecentMessages: 1,
        minSavingsTokens: 100,
    };

    const mkHistory = (extraUserText?: string): BiliMessage[] => {
        const msgs: BiliMessage[] = [
            makeUserMsg("u1", "turn 1 system context"),
            // 1. Pure-image user message with rawGoogleParts (exact 045d337c m00040 shape)
            {
                id: "img_pure_google",
                role: "user",
                contentType: "text",
                text: "[image]",
                imagePart: true,
                imageBase64: bigB64,
                imageMediaType: "image/jpeg",
                rawGoogleParts: [{ inlineData: { mimeType: "image/jpeg", data: bigB64 } }],
            },
            // 2. Mixed text + image user message with rawGoogleParts
            {
                id: "img_mixed_google",
                role: "user",
                contentType: "text",
                text: "look at this screenshot",
                imageBase64: bigB64,
                imageMediaType: "image/png",
                rawGoogleParts: [
                    { text: "look at this screenshot" },
                    { inlineData: { mimeType: "image/png", data: bigB64 } },
                ],
            },
            // 3. Pure-image message without rawGoogleParts (non-Google / rebased shape)
            {
                id: "img_no_raw",
                role: "user",
                contentType: "text",
                text: "[image]",
                imageBase64: bigB64,
                imageMediaType: "image/png",
            },
            makeUserMsg("u2", "turn 2"),
            makeUserMsg("u3", "turn 3"),
            makeUserMsg("u4", "turn 4"),
            makeUserMsg("u5", "turn 5"),
        ];
        if (extraUserText) msgs.push(makeUserMsg("u6", extraUserText));
        return msgs;
    };

    // Warm turn before shed: assigns refs and freezes tokenSnapshot for the image messages
    const initState = createSession("shed-old-media-tag-parity").state;
    _resetSessionsForTest();
    const warmTurn = core.processTurn({
        messages: mkHistory(),
        state: initState,
        config: cfg,
        tokenCount: 10_000,
        renderTags: "text-only",
    });
    let state = warmTurn.state;
    const refByRaw = state.messageRefs.byRaw;
    const recoverableRefs = new Set([
        refByRaw["img_pure_google"]!,
        refByRaw["img_mixed_google"]!,
        refByRaw["img_no_raw"]!,
    ]);

    // Commit turn (#45): core.processTurn runs BEFORE applyBatchPrunePass commits shed-old-media
    const commitProc = core.processTurn({
        messages: mkHistory(),
        state,
        config: cfg,
        tokenCount: 10_000,
        renderTags: "text-only",
    });
    state = commitProc.state;
    const commitBp = applyBatchPrunePass(commitProc.messages as BiliMessage[], {
        config: bpCfg,
        ledger: createBatchPruneLedger(),
        foldJustCommitted: true,
        nowMs: t0,
        refByRawId: state.messageRefs.byRaw,
        recoverableRefs,
        countTokens,
    });
    assert.equal(commitBp.committedNow, 3, "all three aged recoverable images should commit");
    const commitWire = coreToGoogle(commitBp.messages);

    // Replay turn (#46): prepare-google pre-replays BEFORE core.processTurn, then runs applyBatchPrunePass
    const replayInput = mkHistory("next user message");
    const preReplay = replayBatchPruneCommitted(replayInput, commitBp.ledger, {
        refByRawId: state.messageRefs.byRaw,
    });
    assert.equal(preReplay.replayedCount, 3);
    const replayProc = core.processTurn({
        messages: preReplay.messages,
        state,
        config: cfg,
        tokenCount: 10_500,
        renderTags: "text-only",
    });
    state = replayProc.state;
    const replayBp = applyBatchPrunePass(replayProc.messages as BiliMessage[], {
        config: bpCfg,
        ledger: commitBp.ledger,
        foldJustCommitted: false,
        nowMs: t0 + 6_000,
        refByRawId: state.messageRefs.byRaw,
        recoverableRefs,
        countTokens,
    });
    const replayWire = coreToGoogle(replayBp.messages.slice(0, commitBp.messages.length));

    // Prefix messages through commitBp.messages.length MUST match byte-for-byte on both message and wire level
    for (const idx of [1, 2, 3]) {
        assert.equal(
            commitBp.messages[idx]!.text,
            replayBp.messages[idx]!.text,
            `shed-old-media message[${idx}] text must match between commit turn and replay turn`,
        );
        assert.match(commitBp.messages[idx]!.text!, /^<acp\b[^>]*>m\d+<\/acp>\n/, `commit message[${idx}] keeps <acp> tag`);
        assert.ok(!commitBp.messages[idx]!.text!.includes("[image]"), `commit message[${idx}] must not leak [image] marker`);
    }
    assert.equal(
        JSON.stringify(commitWire),
        JSON.stringify(replayWire),
        "Google wire contents must stay byte-identical between shed-old-media commit turn and subsequent replay turn",
    );
});

test("multimodal functionResponse.parts content-addressed ids prevent shed-old-media mis-replay and fold drift when host evicts earlier images", () => {
    const core = createCore({ countTokens });
    const cfg: Config = defaultConfig(512_000);
    const t0 = 1_797_920_000_000;
    const bpCfg = {
        enabled: true,
        dedupReads: false,
        purgeErrorInputs: false,
        shedOldMedia: true,
        keepRecentMediaTurns: 2,
        preserveRecentMessages: 1,
        minSavingsTokens: 100,
    };

    const imgA = "A".repeat(24_000);
    const imgB = "B".repeat(24_000);
    const imgC = "C".repeat(24_000);
    const imgNew = "N".repeat(24_000);
    const constOutput = "Showing binary file of type image/png";

    const readPair = (callId: string, pathArg: string, imgData: string | null) => [
        { role: "model", parts: [{ functionCall: { id: callId, name: "read_file", args: { Path: pathArg } } }] },
        {
            role: "user",
            parts: [
                {
                    functionResponse: imgData !== null
                        ? {
                              id: callId,
                              name: "read_file",
                              response: { output: constOutput },
                              parts: [{ inlineData: { mimeType: "image/png", data: imgData } }],
                          }
                        : {
                              id: callId,
                              name: "read_file",
                              response: { output: "[image evicted by client]" },
                          },
                },
            ],
        },
    ];

    const turn1Contents = [
        { role: "user", parts: [{ text: "inspect screenshots" }] },
        ...readPair("c1", "img1.png", imgA),
        ...readPair("c2", "img2.png", imgB),
        ...readPair("c3", "img3.png", imgC),
        { role: "model", parts: [{ text: "reviewed 1" }] },
        { role: "user", parts: [{ text: "turn 2" }] },
        { role: "model", parts: [{ text: "ok 2" }] },
        { role: "user", parts: [{ text: "turn 3" }] },
        { role: "model", parts: [{ text: "ok 3" }] },
        { role: "user", parts: [{ text: "turn 4" }] },
    ];

    const turn1Msgs = googleToCore({ contents: turn1Contents }).msgs;
    const t1Results = turn1Msgs.filter((m) => m.contentType === "tool-result");
    assert.equal(t1Results.length, 3);
    assert.equal(new Set(t1Results.map((m) => m.id)).size, 3, "distinct read_file images must have distinct bare ids");
    for (const r of t1Results) assert.match(r.id, /^h_[0-9a-f]{16}$/, "no positional _N collision suffix");

    const idA = t1Results[0]!.id;
    const idB = t1Results[1]!.id;
    const idC = t1Results[2]!.id;

    // Warm turn registers refs; commit turn sheds imgA & imgB & imgC at fold boundary
    const initState = createSession("fr-media-fp-repro").state;
    _resetSessionsForTest();
    let state = core.processTurn({
        messages: turn1Msgs,
        state: initState,
        config: cfg,
        tokenCount: 10_000,
        renderTags: "text-only",
    }).state;
    const refA = state.messageRefs.byRaw[idA]!;
    const refB = state.messageRefs.byRaw[idB]!;
    const refC = state.messageRefs.byRaw[idC]!;
    assert.ok(refA && refB && refC);

    const commitProc = core.processTurn({
        messages: turn1Msgs,
        state,
        config: cfg,
        tokenCount: 10_000,
        renderTags: "text-only",
    });
    state = commitProc.state;
    const commitBp = applyBatchPrunePass(commitProc.messages as BiliMessage[], {
        config: bpCfg,
        ledger: createBatchPruneLedger(),
        foldJustCommitted: true,
        nowMs: t0,
        refByRawId: state.messageRefs.byRaw,
        recoverableRefs: new Set([refA, refB, refC]),
        countTokens,
    });
    assert.equal(commitBp.committedNow, 3);
    assert.ok(commitBp.ledger.committed[idA] && commitBp.ledger.committed[idB] && commitBp.ledger.committed[idC]);

    // Later turn (61cea4d3 + bab9e677 repro): host evicts imgA & imgB from raw history,
    // keeps imgC, and appends a brand-new read_file image imgNew with the SAME constant output text.
    const turn2Contents = [
        { role: "user", parts: [{ text: "inspect screenshots" }] },
        ...readPair("c1", "img1.png", null),
        ...readPair("c2", "img2.png", null),
        ...readPair("c3", "img3.png", imgC),
        { role: "model", parts: [{ text: "reviewed 1" }] },
        { role: "user", parts: [{ text: "turn 2" }] },
        { role: "model", parts: [{ text: "ok 2" }] },
        { role: "user", parts: [{ text: "turn 3" }] },
        { role: "model", parts: [{ text: "ok 3" }] },
        { role: "user", parts: [{ text: "turn 4" }] },
        ...readPair("c4", "img_new.png", imgNew),
    ];

    const turn2Msgs = googleToCore({ contents: turn2Contents }).msgs;
    const t2Results = turn2Msgs.filter((m) => m.contentType === "tool-result");
    assert.equal(t2Results.length, 4);
    assert.equal(t2Results[2]!.id, idC, "surviving imgC keeps its exact id (no shift onto imgA/imgB)");
    const idNew = t2Results[3]!.id;
    assert.notEqual(idNew, idA, "brand-new imgNew must never inherit evicted imgA id");
    assert.notEqual(idNew, idB, "brand-new imgNew must never inherit evicted imgB id");
    assert.notEqual(idNew, idC, "brand-new imgNew must never collide with imgC id");

    const preReplay = replayBatchPruneCommitted(turn2Msgs, commitBp.ledger, {
        refByRawId: state.messageRefs.byRaw,
    });
    assert.equal(preReplay.replayedCount, 1, "only surviving imgC replays its shed-old-media stub");
    const replayProc = core.processTurn({
        messages: preReplay.messages,
        state,
        config: cfg,
        tokenCount: 11_000,
        renderTags: "text-only",
    });
    const replayBp = applyBatchPrunePass(replayProc.messages as BiliMessage[], {
        config: bpCfg,
        ledger: commitBp.ledger,
        foldJustCommitted: false,
        nowMs: t0 + 6_000,
        refByRawId: replayProc.state.messageRefs.byRaw,
        recoverableRefs: new Set([refA, refB, refC]),
        countTokens,
    });

    const outC = replayBp.messages.find((m) => m.id === idC)!;
    const outNew = replayBp.messages.find((m) => m.id === idNew)!;
    assert.ok(outC.text!.includes("[acp-pruned: aged image"), "surviving imgC keeps its aged-media stub");
    assert.ok(outC.text!.includes(`imageRef: "${refC}"`), "surviving imgC keeps its own refC (not refA)");
    assert.ok(!outNew.text!.includes("[acp-pruned:"), "brand-new imgNew must NOT be wiped by old shed-old-media entries");
    const wireNewJson = JSON.stringify(coreToGoogle([outNew]));
    assert.ok(wireNewJson.includes(imgNew), "brand-new imgNew inlineData bytes must survive intact on outbound wire");
});

test("stabilizeGoogleStrippedMediaToolResults prevents fold drift and preserves shed-old-media stubs when host strips fr.parts with unchanged text", () => {
    const core = createCore({ countTokens });
    const cfg: Config = defaultConfig(512_000);
    const constOutput = "Showing binary file of type image/png (MediaResolution=high)";
    const imgA = "A".repeat(24_000);
    const imgB = "B".repeat(24_000);
    const imgC = "C".repeat(24_000);
    const imgNew = "N".repeat(24_000);

    const readPair = (callId: string, pathArg: string, mode: { kind: "img"; data: string } | { kind: "stripped" } | { kind: "evicted-text" }) => [
        { role: "model", parts: [{ functionCall: { id: callId, name: "read_file", args: { Path: pathArg } } }] },
        {
            role: "user",
            parts: [
                {
                    functionResponse: mode.kind === "img"
                        ? {
                              id: callId,
                              name: "read_file",
                              response: { output: constOutput },
                              parts: [{ inlineData: { mimeType: "image/png", data: mode.data } }],
                          }
                        : mode.kind === "stripped"
                            ? {
                                  id: callId,
                                  name: "read_file",
                                  response: { output: constOutput },
                              }
                            : {
                                  id: callId,
                                  name: "read_file",
                                  response: { output: "[image evicted by client]" },
                              },
                },
            ],
        },
    ];

    const session = createSession("fr-stripped-media-stabilize");
    const turn1Raw = googleToCore({
        contents: [
            { role: "user", parts: [{ text: "inspect screenshots" }] },
            ...readPair("call_1", "img1.png", { kind: "img", data: imgA }),
            ...readPair("call_2", "img2.png", { kind: "img", data: imgB }),
            ...readPair("call_3", "img3.png", { kind: "img", data: imgC }),
            { role: "model", parts: [{ text: "reviewed" }] },
            { role: "user", parts: [{ text: "continue" }] },
        ],
    }).msgs;

    const stab1 = stabilizeGoogleStrippedMediaToolResults(session, turn1Raw);
    assert.equal(stab1.stabilized, 0);
    assert.equal(stab1.dirty, true, "first sighting of media tool-results records toolCallId -> id");
    const t1Results = stab1.messages.filter((m) => m.contentType === "tool-result");
    const [idA, idB, idC] = t1Results.map((m) => m.id) as [string, string, string];
    assert.equal(new Set([idA, idB, idC]).size, 3);

    // Fold messages covering call_1 and call_2 into b1 and seed foldAnchors via reconcileFoldCoverage.
    const t1Proc = core.processTurn({
        messages: stab1.messages,
        state: session.state,
        config: cfg,
        tokenCount: 10_000,
        renderTags: "text-only",
    });
    session.state = t1Proc.state;
    const coveredIds = stab1.messages.slice(0, 5).map((m) => m.id); // user + call_1 pair + call_2 pair
    assert.ok(coveredIds.includes(idA) && coveredIds.includes(idB));
    session.state.blocks.push({
        blockId: "b1",
        tier: 1,
        active: true,
        summary: "folded images 1-2",
        directMessageIds: coveredIds,
        effectiveMessageIds: coveredIds,
        createdAt: Date.now(),
        startRef: session.state.messageRefs.byRaw[coveredIds[0]!],
        endRef: session.state.messageRefs.byRaw[coveredIds[coveredIds.length - 1]!],
    } as never);
    const seedOutcome = reconcileFoldCoverage(session, stab1.messages, { mode: "repair", sessionId: session.id, log: () => {} });
    assert.equal(seedOutcome.kind, "noop");

    // Turn 2: Antigravity host strips fr.parts from call_1 and call_2 while keeping toolCallId & identical text,
    // keeps call_3 intact, and appends brand-new call_4 (imgNew).
    const turn2Raw = googleToCore({
        contents: [
            { role: "user", parts: [{ text: "inspect screenshots" }] },
            ...readPair("call_1", "img1.png", { kind: "stripped" }),
            ...readPair("call_2", "img2.png", { kind: "stripped" }),
            ...readPair("call_3", "img3.png", { kind: "img", data: imgC }),
            { role: "model", parts: [{ text: "reviewed" }] },
            { role: "user", parts: [{ text: "continue" }] },
            ...readPair("call_4", "img4.png", { kind: "img", data: imgNew }),
        ],
    }).msgs;

    // Raw googleToCore without stabilization would re-mint call_1 and call_2.
    const rawT2Results = turn2Raw.filter((m) => m.contentType === "tool-result");
    assert.notEqual(rawT2Results[0]!.id, idA);
    assert.notEqual(rawT2Results[1]!.id, idB);

    // Session stabilization restores exact idA & idB, keeps idC, and gives imgNew a distinct id.
    const stab2 = stabilizeGoogleStrippedMediaToolResults(session, turn2Raw);
    assert.equal(stab2.stabilized, 2);
    const s2Results = stab2.messages.filter((m) => m.contentType === "tool-result");
    assert.equal(s2Results[0]!.id, idA, "stripped call_1 keeps original idA");
    assert.equal(s2Results[1]!.id, idB, "stripped call_2 keeps original idB");
    assert.equal(s2Results[2]!.id, idC, "intact call_3 keeps original idC");
    assert.ok(![idA, idB, idC].includes(s2Results[3]!.id), "new imgNew keeps distinct content-addressed id");

    // Zero fold drift: reconcileFoldCoverage stays clean resend (0 reanchored, 0 unmatched).
    const rec2 = reconcileFoldCoverage(session, stab2.messages, { mode: "repair", sessionId: session.id, log: () => {} });
    assert.equal(rec2.kind, "resend", "stabilized stripped media must produce zero fold-reconcile drift");
    assert.equal(rec2.unmatched, 0);

    // Pre-upgrade fallback: clearing mediaToolResultIds still recovers via persisted foldAnchors.
    delete session.metadata.mediaToolResultIds;
    const stabFallback = stabilizeGoogleStrippedMediaToolResults(session, turn2Raw);
    assert.equal(stabFallback.stabilized, 2, "pre-upgrade folded blocks recover via foldAnchors fallback");
    const fbResults = stabFallback.messages.filter((m) => m.contentType === "tool-result");
    assert.equal(fbResults[0]!.id, idA);
    assert.equal(fbResults[1]!.id, idB);

    // Genuine text rewrite (e.g. "[image evicted by client]") must NOT reuse the old id.
    const turn3Raw = googleToCore({
        contents: [
            { role: "user", parts: [{ text: "inspect screenshots" }] },
            ...readPair("call_1", "img1.png", { kind: "evicted-text" }),
            ...readPair("call_3", "img3.png", { kind: "img", data: imgC }),
        ],
    }).msgs;
    const stab3 = stabilizeGoogleStrippedMediaToolResults(session, turn3Raw);
    assert.equal(stab3.stabilized, 0, "rewritten output text must not reuse media-bearing id");
    const s3Results = stab3.messages.filter((m) => m.contentType === "tool-result");
    assert.notEqual(s3Results[0]!.id, idA);
    assert.equal(s3Results[1]!.id, idC);
});
