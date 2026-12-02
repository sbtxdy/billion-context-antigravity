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
