import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
    applyRetrieve,
    createContentStore,
    defaultConfig,
    isStoredPlaceholderText,
    parseStoredPlaceholder,
} from "acp-kernel";
import type { BiliMessage, GooglePart } from "acp-kernel/wire";
import {
    applyBatchPrunePass,
    createBatchPruneLedger,
    evaluateBatchCommitGate,
    replayBatchPruneCommitted,
} from "../src/batch-prune.js";
import { applyLiveZoneIngestClean, createIngestCleanLedger } from "../src/ingest-clean.js";
import { parseCompressSettings, type CompressSettings } from "../src/config.js";
import { applyCompressSettings, mergeCompress } from "../src/compress-settings.js";
import { parseRetrieveSliceArgs } from "../src/store.js";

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

    // Tiny savings must NOT rewrite prefix even on idle cold-cache (protects against underestimated provider TTL)
    const coldTooSmall = evaluateBatchCommitGate({
        foldJustCommitted: false,
        idleColdCache: true,
        pendingSavingsTokens: 2000,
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

test("bili-antigravity.json parses cleanly and merges Antigravity 44%/36% snip override", () => {
    const rawJson = JSON.parse(
        readFileSync(path.resolve(import.meta.dirname, "../../bili-antigravity.json"), "utf8"),
    ) as {
        compress: Record<string, unknown>;
        providers: Record<string, { compress?: Record<string, unknown> }>;
    };

    const globalParsed = parseCompressSettings(rawJson.compress);
    assert.ok(globalParsed, "global compress settings must validate");
    assert.equal(globalParsed.ccr?.exemptErrors, true);
    assert.equal(globalParsed.ccr?.previewMode, "structured");
    assert.equal(globalParsed.ccr?.maxPreviewChars, 600);
    assert.equal(globalParsed.ccr?.maxPreviewLines, 12);
    assert.equal(globalParsed.batchPrune?.idleColdMinutes, 10);
    assert.equal(globalParsed.batchPrune?.snipEnabled, true);
    assert.equal(globalParsed.batchPrune?.snipTriggerRatio, 0.85);
    assert.equal(globalParsed.batchPrune?.snipTargetRatio, 0.72);

    const antigravityRaw = rawJson.providers["https://daily-cloudcode-pa.googleapis.com"]?.compress;
    assert.ok(antigravityRaw);
    const providerParsed = parseCompressSettings(antigravityRaw);
    assert.ok(providerParsed, "Antigravity provider compress settings must validate");

    const merged: CompressSettings = mergeCompress(globalParsed, providerParsed, undefined);
    assert.equal(merged.batchPrune?.idleColdMinutes, 0);
    assert.equal(merged.batchPrune?.snipEnabled, true);
    assert.equal(merged.batchPrune?.snipTriggerRatio, 0.44);
    assert.equal(merged.batchPrune?.snipTargetRatio, 0.36);

    const kernelCfg = applyCompressSettings(defaultConfig(1_000_000), 1_000_000, merged);
    assert.equal(kernelCfg.ccr?.exemptErrors, true);
    assert.equal(kernelCfg.ccr?.previewMode, "structured");
    assert.equal(kernelCfg.ccr?.maxPreviewChars, 600);
    assert.equal(kernelCfg.ccr?.maxPreviewLines, 12);
    assert.equal(kernelCfg.batchPrune?.idleColdMinutes, 0);
    assert.equal(kernelCfg.batchPrune?.snipTriggerRatio, 0.44);
    assert.equal(kernelCfg.batchPrune?.snipTargetRatio, 0.36);
    assert.equal(kernelCfg.ingestClean?.redactSecrets, true);
    assert.equal(kernelCfg.compressAudit?.enabled, true);
    assert.equal(kernelCfg.compressAudit?.mode, "warn");
    assert.equal(kernelCfg.compressAudit?.dateGrounding, true);
    assert.equal(kernelCfg.compressAudit?.redactSecrets, true);

    // Invalid values rejected
    assert.equal(parseCompressSettings({ ccr: { previewMode: "xml" } }), undefined);
    assert.equal(parseCompressSettings({ ccr: { unknownTypoField: true } }), undefined);
    assert.equal(parseCompressSettings({ batchPrune: { snipTriggerRatio: 1.2 } }), undefined);
    assert.equal(parseCompressSettings({ batchPrune: { snipTriggerRatio: 0.5, snipTargetRatio: 0.7 } }), undefined);
    assert.equal(parseCompressSettings({ batchPrune: { horizonTurns: 0 } }), undefined);
    assert.equal(parseCompressSettings({ batchPrune: { idleColdMinutes: -5 } }), undefined);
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
