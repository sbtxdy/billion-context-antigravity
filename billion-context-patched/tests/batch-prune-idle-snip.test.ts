import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
import { coreToGoogle, type BiliMessage, type GooglePart } from "acp-kernel/wire";
import {
    applyBatchPrunePass,
    createBatchPruneLedger,
    evaluateBatchCommitGate,
    replayBatchPruneCommitted,
} from "../src/batch-prune.js";
import { applyLiveZoneIngestClean, createIngestCleanLedger } from "../src/ingest-clean.js";
import { loadOptions, parseCompressSettings, type CompressSettings } from "../src/config.js";
import { applyCompressSettings, mergeCompress } from "../src/compress-settings.js";
import { parseRetrieveSliceArgs, storeEffectiveCcr } from "../src/store.js";
import { prepareGoogle } from "../src/server/prepare-google.js";
import { _resetSessionsForTest, createSession, getSession, resetSessionCompression, setPostRebuildAnchor } from "../src/session.js";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.js";
import { applyRanges } from "../src/stream.js";
import { parseCompressInput } from "../src/compress-tool.js";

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

        await prepareGoogle(structuredClone(body), baseOpts, core, cfg, prompts, {}, () => {}, session, false, 200_000, "gemini-4-argon-high", true, false, "http://127.0.0.1:9999", fakeReq, undefined, true);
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
