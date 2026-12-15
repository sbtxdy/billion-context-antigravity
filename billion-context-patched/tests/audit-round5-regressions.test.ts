import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type http from "node:http";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
    applyRetrieve,
    assignRefs,
    buildStoredPlaceholder,
    createCore,
    createInitialState,
    deactivateBlock,
    defaultConfig,
    emptyRefMap,
    isStoredPlaceholderText,
    resolvePrompts,
    type Config,
    type CoreMessage,
} from "acp-kernel";
import { type BiliMessage } from "acp-kernel/wire";
import {
    applyBatchPrunePass,
    createBatchPruneLedger,
    replayBatchPruneCommitted,
} from "../src/batch-prune.ts";
import { getCacheLedger, settleUsageReport, withCacheCapture } from "../src/cache-ledger.ts";
import { applyCompressSettings, resolveCompress } from "../src/compress-settings.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import { loadOptions, parseCompressSettings, parseRouteEntry, resolveContextLimit, type ProviderRoutes, type ProxyOptions } from "../src/config.ts";
import { resolveDecompress } from "../src/decompress-shared.ts";
import { prepareGoogle } from "../src/server/prepare-google.ts";
import {
    _resetSessionsForTest,
    createSession,
    getSession,
    type Session,
} from "../src/session.ts";
import { contentStoreOf, storeEffectiveCcr } from "../src/ccr-store.ts";
import { applyRanges, type RewriteCtx } from "../src/stream.ts";
import { _resetStoreForTest } from "../src/persist.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const FAKE_TINY_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64").toString("base64");

function makeText(tag: string, chars: number): string {
    const unit = `${tag}: payload line with diagnostics and metrics 0123456789\n`;
    return unit.repeat(Math.max(1, Math.ceil(chars / unit.length))).slice(0, chars);
}

function makeGoogleReadTurn(idx: number, chars: number, filePath = `src/mod_${idx}.ts`) {
    const callId = `rf_${idx}`;
    const body = `Showing lines 1-200 of 200\n` + makeText(`read-${idx}`, chars);
    return [
        { role: "model", parts: [{ functionCall: { id: callId, name: "read_file", args: { Path: filePath } } }] },
        { role: "user", parts: [{ functionResponse: { id: callId, name: "read_file", response: { output: body } } }] },
    ];
}

function makeGoogleExecTurn(idx: number, chars: number, cmd = `npm test -- case_${idx}`) {
    const callId = `sh_${idx}`;
    const body = makeText(`exec-${idx}`, chars);
    return [
        { role: "model", parts: [{ functionCall: { id: callId, name: "run_command", args: { CommandLine: cmd } } }] },
        { role: "user", parts: [{ functionResponse: { id: callId, name: "run_command", response: { output: body } } }] },
    ];
}

// ---------------------------------------------------------------------------
// Class A: 503 / abort retry after lossless archive under usage-grade anchor
// ---------------------------------------------------------------------------

test("AC-R5-A1: 503 retry after emergency-snip preserves usage anchor without secondary re-snip or lossy emergency-truncate", async () => {
    const limit = 100_000;
    const prompts = resolvePrompts({});
    const req = { headers: {} } as http.IncomingMessage;
    const origin = "https://daily-cloudcode-pa.googleapis.com";
    const model = "gemini-4-neon-xhigh";
    const ccrCfg = { enabled: true, minToolTokens: 50_000, excludeTools: ["read_file"] };
    const compress = {
        maxContextLimit: "40%",
        emergencyThresholdPercent: "46%",
        ccr: ccrCfg,
        batchPrune: {
            enabled: true,
            snipEnabled: true,
            idleColdMinutes: 0,
            snipTriggerRatio: 0.44,
            snipTargetRatio: 0.36,
            snipKeepRecentMessages: 4,
            protectRecentTokens: 1_000,
        },
    };
    const cfg = applyCompressSettings(defaultConfig(limit), limit, compress) as Config;
    cfg.preserveRecentTokens = 1_000;
    const opts = {
        ...loadOptions({}),
        compress,
        modelContextLimit: limit,
        kernelConfig: cfg,
    } as unknown as ProxyOptions;

    try {
        const session = getSession(`ac-r5-a1-${Date.now()}`);
        storeEffectiveCcr(session, ccrCfg);
        const core = createCore({});

        const old1 = "Showing lines 1-200 of 200\n" + makeText("old-rf-1", 40_000); // ~10K tok
        const old2 = "Showing lines 1-200 of 200\n" + makeText("old-rf-2", 40_000); // ~10K tok
        const t1 = [
            { role: "user", parts: [{ text: "start " + makeText("u0", 4_000) }] },
            { role: "model", parts: [{ functionCall: { id: "rf_old_1", name: "read_file", args: { Path: "src/old1.ts" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "rf_old_1", name: "read_file", response: { output: old1 } } }] },
            { role: "model", parts: [{ functionCall: { id: "rf_old_2", name: "read_file", args: { Path: "src/old2.ts" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "rf_old_2", name: "read_file", response: { output: old2 } } }] },
            { role: "model", parts: [{ text: "reviewed both" }] },
            { role: "user", parts: [{ text: "next" }] },
        ];
        await prepareGoogle(
            { contents: structuredClone(t1) },
            opts, core, cfg, prompts, {}, () => {}, session, false, limit, model, true, false, origin, req,
        );

        // Settled Turn 1 usage below 46% emergency truncate, then Turn 2 adds a newer
        // read_file (also snippable if retry double-counts!) pushing usage past 46%.
        session.stats.lastInputTokens = 48_000;
        session.stats.lastInputTokensSource = "usage";
        session.stats.contextTokens = 48_000;
        session.stats.contextTokensSource = "usage";

        const old3 = "Showing lines 1-200 of 200\n" + makeText("old-rf-3", 20_000); // ~5K tok
        const t2 = [
            ...t1,
            { role: "model", parts: [{ functionCall: { id: "rf_old_3", name: "read_file", args: { Path: "src/old3.ts" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "rf_old_3", name: "read_file", response: { output: old3 } } }] },
            { role: "model", parts: [{ text: "ack3" }] },
            { role: "user", parts: [{ text: "final question " + makeText("uq", 4_000) }] },
        ];

        const attempt1 = await prepareGoogle(
            { contents: structuredClone(t2) },
            opts, core, cfg, prompts, {}, () => {}, session, false, limit, model, true, false, origin, req,
        );
        const bp1 = session.metadata.batchPrune as { committed?: Record<string, { kind: string; savedTokens: number }> };
        const snipsAfterAttempt1 = Object.keys(bp1.committed ?? {}).filter((k) => bp1.committed![k]!.kind === "emergency-snip");
        assert.equal(snipsAfterAttempt1.length, 2, "attempt 1 should snip only the 2 older read_files needed to reach target");
        assert.equal(session.state.emergencyTruncateLatch, undefined, "attempt 1 avoids lossy truncate");
        assert.ok((session.transient?.unsettledArchiveSavingsByRawId?.size ?? 0) >= 2, "attempt 1 records unsettled snip savings");

        // Simulate 503 rollback: no settleUsageReport; usage baseline stays at 48_000.
        assert.equal(session.stats.lastInputTokens, 48_000);
        assert.equal(session.stats.contextTokens, 48_000);

        const logsRetry: string[] = [];
        const attempt2Retry = await prepareGoogle(
            { contents: structuredClone(t2) },
            opts, core, cfg, prompts, {}, (lvl, msg) => logsRetry.push(`[${lvl}] ${msg}`), session, false, limit, model, true, false, origin, req,
        );
        const bp2 = session.metadata.batchPrune as { committed?: Record<string, { kind: string }> };
        const snipsAfterRetry = Object.keys(bp2.committed ?? {}).filter((k) => bp2.committed![k]!.kind === "emergency-snip");
        assert.equal(snipsAfterRetry.length, 2, `retry after 503 must NOT re-snip extra files (logs=${logsRetry.join(" | ")})`);
        assert.equal(session.state.emergencyTruncateLatch, undefined, "retry after 503 must NOT trigger lossy emergency-truncate");
        const serializedRetry = typeof attempt2Retry.body === "string" ? attempt2Retry.body : JSON.stringify(attempt2Retry.body);
        assert.equal(serializedRetry.includes("[truncated for context space]"), false);

        // Verify original files remain intact in contentStore via acp_retrieve
        const store = contentStoreOf(session);
        const ref1 = session.state.messageRefs.byRaw[snipsAfterRetry[0]!]!;
        const retrieved = applyRetrieve({ store, ref: ref1 });
        assert.equal(retrieved.ok && retrieved.text, old1);
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

test("AC-R5-A2 & A3: 503 retry after auto-CCR credits unsettled CCR savings, and settleUsageReport clears unsettled tracker", async () => {
    const limit = 100_000;
    const prompts = resolvePrompts({});
    const req = { headers: {} } as http.IncomingMessage;
    const origin = "https://daily-cloudcode-pa.googleapis.com";
    const model = "gemini-4-neon-xhigh";
    const ccrOff = { enabled: false };
    const ccrOn = { enabled: true, minToolTokens: 500, excludeTools: ["read_file"] };
    const compress = {
        maxContextLimit: "40%",
        emergencyThresholdPercent: "46%",
        ccr: ccrOn,
        batchPrune: {
            enabled: true,
            snipEnabled: true,
            idleColdMinutes: 0,
            snipTriggerRatio: 0.55,
            snipTargetRatio: 0.40,
            protectRecentTokens: 1_000,
        },
    };
    const cfgOff = applyCompressSettings(defaultConfig(limit), limit, { ccr: ccrOff }) as Config;
    cfgOff.preserveRecentTokens = 1_000;
    const cfgOn = applyCompressSettings(defaultConfig(limit), limit, compress) as Config;
    cfgOn.preserveRecentTokens = 1_000;
    const optsOff = { ...loadOptions({}), compress: { ccr: ccrOff }, modelContextLimit: limit, kernelConfig: cfgOff } as unknown as ProxyOptions;
    const optsOn = { ...loadOptions({}), compress, modelContextLimit: limit, kernelConfig: cfgOn } as unknown as ProxyOptions;

    try {
        const session = getSession(`ac-r5-a2-${Date.now()}`);
        const core = createCore({});

        // Turn 1: inline run_command (~15K tok) below CCR off
        storeEffectiveCcr(session, ccrOff);
        const t1 = [
            { role: "user", parts: [{ text: "start" }] },
            ...makeGoogleExecTurn(1, 60_000),
        ];
        await prepareGoogle(
            { contents: structuredClone(t1) },
            optsOff, core, cfgOff, prompts, {}, () => {}, session, false, limit, model, true, false, origin, req,
        );
        assert.equal(Object.keys(contentStoreOf(session).byRef).length, 0);

        // Turn 1 settled at 48_000 (> 46% emergency truncate threshold); enable CCR on Turn 2
        storeEffectiveCcr(session, ccrOn);
        session.stats.lastInputTokens = 48_000;
        session.stats.lastInputTokensSource = "usage";
        session.stats.contextTokens = 48_000;
        session.stats.contextTokensSource = "usage";

        const t2 = [
            ...t1,
            { role: "model", parts: [{ text: "ok" }] },
            { role: "user", parts: [{ text: "step 2 " + makeText("u2", 24_000) }] },
            { role: "model", parts: [{ text: "ack2" }] },
            { role: "user", parts: [{ text: "step 3" }] },
        ];
        const prep1 = await prepareGoogle(
            { contents: structuredClone(t2) },
            optsOn, core, cfgOn, prompts, {}, () => {}, session, false, limit, model, true, false, origin, req,
        );
        assert.equal(Object.keys(contentStoreOf(session).byRef).length, 1, "Turn 2 auto-CCR archives prior run_command");
        assert.equal(prep1.processedMessages.filter((m) => typeof m.text === "string" && isStoredPlaceholderText(m.text)).length, 1);
        assert.equal(session.state.emergencyTruncateLatch, undefined, "CCR rescue prevents emergency-truncate on Turn 2");
        assert.ok((session.transient?.unsettledArchiveSavingsByRawId?.size ?? 0) === 1, "unsettled CCR savings recorded");

        // Turn 2 encounters 503 -> retry WITHOUT settleUsageReport!
        // prevCcrRawIds now already contains run_command's rawId, so ccrNewSavedTokens === 0;
        // unsettledArchiveSavingsByRawId must keep postSnipTokens below 46K so retry does NOT truncate.
        const logsRetry: string[] = [];
        const prepRetry = await prepareGoogle(
            { contents: structuredClone(t2) },
            optsOn, core, cfgOn, prompts, {}, (lvl, msg) => logsRetry.push(`[${lvl}] ${msg}`), session, false, limit, model, true, false, origin, req,
        );
        assert.equal(session.state.emergencyTruncateLatch, undefined, `retry after 503 must credit unsettled CCR savings and skip emergency-truncate (logs=${logsRetry.join(" | ")})`);
        const serializedRetry = typeof prepRetry.body === "string" ? prepRetry.body : JSON.stringify(prepRetry.body);
        assert.equal(serializedRetry.includes("[truncated for context space]"), false);

        // AC-R5-A3: Once real upstream usage settles, unsettledArchiveSavingsByRawId is cleared
        await withCacheCapture(session, async () => {
            settleUsageReport(session, { total: 33_500, reportedCached: 20_000, upstream: origin, model });
        });
        assert.equal(session.transient?.unsettledArchiveSavingsByRawId, undefined, "settleUsageReport must clear unsettled archive savings");
        assert.equal(session.stats.lastInputTokens, 33_500);
        assert.equal(session.stats.lastInputTokensSource, "usage");
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

test("AC-R5-A4: estimate-mode postFoldPostReplay does not double-subtract ccrNewSavedTokens, and overflow-arm skips unsettled replay deduction", async () => {
    const limit = 100_000;
    const prompts = resolvePrompts({});
    const req = { headers: {} } as http.IncomingMessage;
    const origin = "https://daily-cloudcode-pa.googleapis.com";
    const model = "gemini-4-neon-xhigh";
    const ccrCfg = { enabled: true, minToolTokens: 10_000, excludeTools: ["read_file"] };
    const compress = {
        maxContextLimit: "40%",
        emergencyThresholdPercent: "50%",
        ccr: ccrCfg,
        batchPrune: {
            enabled: true,
            snipEnabled: true,
            idleColdMinutes: 0,
            snipTriggerRatio: 0.44,
            snipTargetRatio: 0.30,
            snipKeepRecentMessages: 2,
            protectRecentTokens: 500,
        },
    };
    const cfg = applyCompressSettings(defaultConfig(limit), limit, compress) as Config;
    cfg.preserveRecentMessages = 2;
    cfg.preserveRecentTokens = 500;
    const opts = {
        ...loadOptions({}),
        compress,
        modelContextLimit: limit,
        kernelConfig: cfg,
    } as unknown as ProxyOptions;

    const ccrOff = { enabled: false };
    const cfgOff = applyCompressSettings(defaultConfig(limit), limit, { ccr: ccrOff }) as Config;
    cfgOff.preserveRecentTokens = 500;
    const optsOff = {
        ...loadOptions({}),
        compress: { ccr: ccrOff },
        modelContextLimit: limit,
        kernelConfig: cfgOff,
    } as unknown as ProxyOptions;

    try {
        const session = getSession(`ac-r5-a4-${Date.now()}`);
        storeEffectiveCcr(session, ccrOff);
        const core = createCore({});

        // Turn 1: seed knownRefsBefore cleanly with run_command inline (CCR off)
        // so it gets CCR-archived on Turn 2 when CCR turns on.
        const seedT1 = [
            { role: "user", parts: [{ text: "start" }] },
            ...makeGoogleExecTurn(1, 60_000),
        ];
        await prepareGoogle(
            { contents: structuredClone(seedT1) },
            optsOff, core, cfgOff, prompts, {}, () => {}, session, false, limit, model, true, false, origin, req,
        );
        assert.equal(Object.keys(contentStoreOf(session).byRef).length, 0, "run_command stays inline on Turn 1");
        storeEffectiveCcr(session, ccrCfg);

        // Turn 2: estimate-grade (lastInputTokensSource = "estimate", calibrated k=0.5 so adjustedTokenCount is large
        // while postFoldPostReplay ≈ 45K, and ccrNewSavedTokens ≈ 15K). If ccrNewSavedTokens were subtracted from
        // postFoldPostReplay (45K - 15K = 30K < 44K), emergency-snip would wrongly skip!
        session.stats.lastInputTokens = 90_000;
        session.stats.lastInputTokensSource = "estimate";
        session.stats.contextTokens = 90_000;
        session.stats.contextTokensSource = "estimate";
        session.stats.localInputEstimate = 90_000;
        const t2 = [
            ...structuredClone(seedT1),
            { role: "model", parts: [{ text: "ok" }] },
            ...makeGoogleReadTurn(1, 210_000), // ~52.5K tok (>=50K hardCliff) in egressMessages (outside tail!)
            { role: "model", parts: [{ text: makeText("tail-mid", 2_400) }] }, // > 500 protectRecentTokens
            { role: "user", parts: [{ text: "continue" }] },
        ];
        const logsA4: string[] = [];
        await prepareGoogle(
            { contents: structuredClone(t2) },
            opts, core, cfg, prompts, {}, (lvl, msg) => logsA4.push(`[${lvl}] ${msg}`), session, false, limit, model, true, false, origin, req,
        );
        const bp = session.metadata.batchPrune as { committed?: Record<string, { kind: string }> };
        assert.ok(
            Object.values(bp.committed ?? {}).some((e) => e.kind === "emergency-snip"),
            `estimate-mode postFoldPostReplay must NOT double-subtract ccrNewSavedTokens and skip emergency-snip (logs=${logsA4.join(" | ")})`,
        );

        // Overflow-arm check: unsettledArchiveSavingsByRawId must NOT be deducted when lastInputTokensSource === "overflow-arm"
        session.stats.lastInputTokens = 52_000;
        session.stats.lastInputTokensSource = "overflow-arm";
        session.stats.contextTokens = 52_000;
        session.stats.contextTokensSource = "usage";
        session.stats.localInputEstimate = 52_000;
        (session.transient ??= {}).unsettledArchiveSavingsByRawId = new Map([["fake_id", 20_000]]);
        // Add existing read_file rawId into unsettledArchiveSavingsByRawId to verify it's present in renderMsgs yet NOT deducted
        for (const id of Object.keys(session.state.messageRefs.byRaw)) {
            session.transient.unsettledArchiveSavingsByRawId.set(id, 20_000);
        }
        const logsOverflow: string[] = [];
        await prepareGoogle(
            { contents: structuredClone(t2) },
            opts, core, cfg, prompts, {}, (lvl, msg) => logsOverflow.push(`[${lvl}] ${msg}`), session, false, limit, model, true, false, origin, req,
        );
        // At 52K (> 50K emergencyThresholdPercent) without deducting 20K unsettled savings, emergency nudge/truncate stays armed
        assert.equal(
            logsOverflow.some((l) => l.includes("52000") || l.includes("52%")),
            true,
            `overflow-arm baseline must not deduct unsettledArchiveSavingsByRawId (${logsOverflow.join(" | ")})`,
        );
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

// ---------------------------------------------------------------------------
// Class B: Pre-processTurn replay across all 4 batch-prune families + decompress
// ---------------------------------------------------------------------------

test("AC-R5-B1: pre-processTurn replay prevents phantom pendingT1 across all 4 batch-prune strategy families while preserving originalMessages", async () => {
    const limit = 524_288;
    const prompts = resolvePrompts({});
    const req = { headers: {} } as http.IncomingMessage;
    const origin = "https://daily-cloudcode-pa.googleapis.com";
    const model = "gemini-4-neon-xhigh";
    const ccrCfg = { enabled: true, minToolTokens: 150_000, excludeTools: ["read_file"] };
    const compress = {
        modelContextLimit: limit,
        maxContextLimit: "55%",
        emergencyThresholdPercent: "75%",
        nudgeMinUsage: "42%",
        nudgeIgnoredBackoff: 2,
        nudgeGrowthTokens: 100_000,
        tierNudgeTokens: { t1: 150_000 },
        ccr: ccrCfg,
        batchPrune: {
            enabled: true,
            snipEnabled: true,
            idleColdMinutes: 0,
            dedupReads: true,
            purgeErrorInputs: true,
            errorMinAgeTurns: 0,
            shedOldMedia: true,
            keepRecentMediaTurns: 0,
            snipTriggerRatio: 0.45,
            snipTargetRatio: 0.10,
            snipKeepRecentMessages: 2,
            protectRecentTokens: 1_000,
        },
    };
    const cfg = applyCompressSettings(defaultConfig(limit), limit, compress) as Config;
    cfg.preserveRecentTokens = 1_000;
    const opts = {
        ...loadOptions({}),
        compress,
        modelContextLimit: limit,
        kernelConfig: cfg,
    } as unknown as ProxyOptions;

    try {
        const session = getSession(`ac-r5-b1-${Date.now()}`);
        storeEffectiveCcr(session, ccrCfg);
        session.state.nudge.lastPerMessageNudgeTokens = 30_000;
        // googleToCore splits {text, inlineData} into two CoreMessages: m00001 (text) and m00002 (image)
        session.incomingImageIndex = new Map([["m00002", []]]);
        session.stats.pendingFoldPrune = true;
        const core = createCore({});

        const dupBody1 = "Showing lines 1-500 of 500\n" + makeText("dup-v1", 200_000); // ~50K tok (dedup-read)
        const dupBody2 = "Showing lines 1-500 of 500\n" + makeText("dup-v2", 8_000);    // ~2K tok newer complete read
        const bigErrInput = makeText("bad-write-content", 120_000);                      // ~30K tok failed input (purge-error-input)
        const snipCmdOut = makeText("cmd-snip", 220_000);                                // ~55K tok Pass A snip
        const snipRfOut = "Showing lines 1-600 of 600\n" + makeText("rf-snip", 240_000); // ~60K tok Pass C snip (excludeTools!)

        const contents = [
            // 1. Old media user message (recoverable) -> shed-old-media
            { role: "user", parts: [{ text: "inspect screenshot" }, { inlineData: { mimeType: "image/png", data: FAKE_TINY_PNG } }] },
            { role: "model", parts: [{ text: "looked at screenshot" }] },
            // 2. Old read_file duplicated later -> dedup-read
            { role: "model", parts: [{ functionCall: { id: "c_dup1", name: "read_file", args: { Path: "src/dup.ts" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "c_dup1", name: "read_file", response: { output: dupBody1 } } }] },
            // 3. Old failed write_file -> purge-error-input
            { role: "model", parts: [{ functionCall: { id: "c_err1", name: "write_file", args: { TargetFile: "src/fail.ts", CodeContent: bigErrInput } } }] },
            { role: "user", parts: [{ functionResponse: { id: "c_err1", name: "write_file", response: { error: "Error: permission denied" } } }] },
            // 4. Old run_command -> emergency-snip Pass A
            { role: "model", parts: [{ functionCall: { id: "c_cmd1", name: "run_command", args: { CommandLine: "npm test" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "c_cmd1", name: "run_command", response: { output: snipCmdOut } } }] },
            // 5. Old unique read_file (in excludeTools!) -> emergency-snip Pass C
            { role: "model", parts: [{ functionCall: { id: "c_rf1", name: "read_file", args: { Path: "src/big_unique.ts" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "c_rf1", name: "read_file", response: { output: snipRfOut } } }] },
            // 6. Newer complete read of src/dup.ts so c_dup1 is superseded
            { role: "model", parts: [{ functionCall: { id: "c_dup2", name: "read_file", args: { Path: "src/dup.ts" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "c_dup2", name: "read_file", response: { output: dupBody2 } } }] },
            { role: "model", parts: [{ text: "tail analysis" }] },
            { role: "user", parts: [{ text: "continue" }] },
        ];

        // Turn 1 triggers batch-prune across all 4 strategy families including Pass C (excludeTools) at hardCliff (>=75%)
        session.stats.lastInputTokens = 400_000;
        session.stats.lastInputTokensSource = "usage";
        await prepareGoogle(
            { contents: structuredClone(contents) },
            opts, core, cfg, prompts, {}, () => {}, session, false, limit, model, true, false, origin, req,
        );

        const bp = session.metadata.batchPrune as { committed?: Record<string, { kind: string }> };
        const kinds = new Set(Object.values(bp.committed ?? {}).map((e) => e.kind));
        assert.ok(kinds.has("dedup-read"), `expected dedup-read in ${[...kinds].join(",")}`);
        assert.ok(kinds.has("purge-error-input"), `expected purge-error-input in ${[...kinds].join(",")}`);
        assert.ok(kinds.has("shed-old-media"), `expected shed-old-media in ${[...kinds].join(",")}`);
        assert.ok(kinds.has("emergency-snip"), `expected emergency-snip in ${[...kinds].join(",")}`);

        // Turn 2: settled usage drops to 43.9% (230K, >= 42% routine floor).
        // Without pre-processTurn replay, snipped read_file (60K) + deduped read_file (50K) +
        // purged error input (30K) + snipped cmd (55K) would inject ~195K phantom pendingT1 >= 150K
        // and fire a spurious routine nudge!
        session.stats.lastInputTokens = 230_000;
        session.stats.lastInputTokensSource = "usage";
        session.stats.contextTokens = 230_000;
        session.stats.contextTokensSource = "usage";
        session.state.nudge.lastNudgeShownTokens = 0;

        const nextContents = [
            ...structuredClone(contents),
            { role: "model", parts: [{ text: "done step" }] },
            { role: "user", parts: [{ text: "small follow-up" }] },
        ];
        const prepNext = await prepareGoogle(
            { contents: nextContents },
            opts, core, cfg, prompts, {}, () => {}, session, false, limit, model, true, false, origin, req,
        );

        assert.equal(
            prepNext.nudge?.shouldInject,
            false,
            `Turn N+1 must NOT fire spurious routine nudge from phantom raw sizes (pendingT1=${prepNext.nudge?.breakdown.pendingT1})`,
        );
        assert.ok(
            (prepNext.nudge?.breakdown.pendingT1 ?? 0) < 25_000,
            `pendingT1 must reflect replayed stubs (<25K), got ${prepNext.nudge?.breakdown.pendingT1}`,
        );
        // originalMessages remains verbatim for lossless compress/decompress coverage
        const rawRfMsg = prepNext.originalMessages.find(
            (m) => m.toolName === "read_file" && typeof m.text === "string" && m.text.includes("rf-snip"),
        );
        assert.ok(rawRfMsg, "originalMessages must keep verbatim snipped read_file payload");
        assert.equal(isStoredPlaceholderText(rawRfMsg.text ?? ""), false);
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

test("AC-R5-B2: replayBatchPruneCommitted is strictly idempotent on shed-old-media (plain image and functionResponse.parts)", () => {
    const ledger = createBatchPruneLedger();
    ledger.committed["m_user_img"] = {
        kind: "shed-old-media",
        committedAtTurn: 1,
        savedTokens: 1200,
        stubText: '[aged media removed — recoverable via decompress({ imageRef: "m00001" })]',
    };
    ledger.committed["m_tool_img"] = {
        kind: "shed-old-media",
        committedAtTurn: 1,
        savedTokens: 1200,
        stubText: '[aged media removed — recoverable via decompress({ imageRef: "m00003" })]',
    };
    ledger.committed["m_tool_result_img"] = {
        kind: "shed-old-media",
        committedAtTurn: 1,
        savedTokens: 1200,
        stubText: '[aged media removed — recoverable via decompress({ imageRef: "m00004" })]',
    };

    const msgs: BiliMessage[] = [
        {
            id: "m_user_img",
            role: "user",
            contentType: "text",
            imagePart: true,
            text: "inspect this screenshot",
            imageBase64: FAKE_TINY_PNG,
            imageMediaType: "image/png",
            rawGoogleParts: [{ text: "inspect this screenshot" }, { inlineData: { mimeType: "image/png", data: FAKE_TINY_PNG } }],
        },
        {
            id: "m_tool_img",
            role: "tool",
            contentType: "tool-result",
            toolName: "read_file",
            toolCallId: "img_call_1",
            text: "image output",
            rawGoogleParts: [
                {
                    functionResponse: {
                        id: "img_call_1",
                        name: "read_file",
                        response: { output: "image output" },
                        parts: [{ inlineData: { mimeType: "image/png", data: FAKE_TINY_PNG } }],
                    },
                },
            ],
        },
        {
            id: "m_tool_result_img",
            role: "tool",
            contentType: "tool-result",
            toolName: "take_screenshot",
            toolCallId: "img_call_2",
            text: '{"result":"ok"}',
            rawGoogleParts: [
                {
                    functionResponse: {
                        id: "img_call_2",
                        name: "take_screenshot",
                        response: { result: "ok" },
                        parts: [{ inlineData: { mimeType: "image/png", data: FAKE_TINY_PNG } }],
                    },
                },
            ],
        },
    ];

    const once = replayBatchPruneCommitted(msgs, ledger);
    const twice = replayBatchPruneCommitted(once.messages, ledger);

    assert.deepEqual(twice.messages, once.messages, "double replay of shed-old-media must be byte-identical");
    const userStubCount = (twice.messages[0]!.text ?? "").split("aged media removed").length - 1;
    assert.equal(userStubCount, 1, "user message must carry aged-media stub exactly once");
    const toolStubCount = (twice.messages[1]!.text ?? "").split("aged media removed").length - 1;
    assert.equal(toolStubCount, 1, "tool message must carry aged-media stub exactly once");
    assert.ok(
        (twice.messages[2]!.text ?? "").includes('"result":"ok"') && (twice.messages[2]!.text ?? "").includes("aged media removed"),
        "non-.output functionResponse double replay must preserve JSON response and aged-media stub",
    );
});

test("AC-R5-B3: decompress on folded (non-snipped) read_file restores verbatim text and subsequent processTurn does not CCR-stub it", () => {
    const core = createCore({});
    const cfg = applyCompressSettings(defaultConfig(200_000), 200_000, {
        ccr: { enabled: true, minToolTokens: 500, excludeTools: ["read_file"] },
    }) as Config;
    cfg.preserveRecentMessages = 2;
    cfg.preserveRecentTokens = 200;

    const rawFileText = "Showing lines 1-200 of 200\nexport const CRITICAL_INVARIANT = 42;\n" + makeText("rf-body", 6_000);
    const msgs: CoreMessage[] = [
        { id: "u1", role: "user", contentType: "text", text: "read core file" },
        { id: "c1", role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: "rf_keep", text: '{"Path":"src/core.ts"}' },
        { id: "r1", role: "tool", contentType: "tool-result", toolName: "read_file", toolCallId: "rf_keep", text: rawFileText },
        { id: "a1", role: "assistant", contentType: "text", text: "noted invariant\n" + makeText("tail-pad", 1_200) },
        { id: "u2", role: "user", contentType: "text", text: "step 2" },
        { id: "a2", role: "assistant", contentType: "text", text: "ack 2" },
        { id: "u3", role: "user", contentType: "text", text: "step 3" },
    ];

    const session = createSession(`ac-r5-b3-${Date.now()}`);
    storeEffectiveCcr(session, { enabled: true, minToolTokens: 500, excludeTools: ["read_file"] });

    // Turn 1: excludeTools keeps read_file verbatim inline (not CCR-stored)
    const t1 = core.processTurn({
        messages: msgs,
        state: session.state,
        config: cfg,
        tokenCount: 50_000,
        renderTags: "none",
        contentStore: contentStoreOf(session),
    });
    session.state = t1.state;
    const rfAfterT1 = t1.messages.find((m) => m.id === "r1");
    assert.equal(rfAfterT1?.text, rawFileText);

    // Fold m00001..m00003 via applyRanges (caches blockContents + stores covered originals in CCR)
    const ctx: RewriteCtx = {
        core,
        config: cfg,
        messages: t1.messages,
        compressMessages: msgs,
        session,
        log: () => {},
    };
    const ranges = parseCompressInput({
        content: [{ startId: "m00001", endId: "m00003", summary: "Read src/core.ts with CRITICAL_INVARIANT=42 and verified module details." }],
    });
    const folded = applyRanges(ranges, ctx);
    assert.equal(folded.outcome, "applied", folded.text);
    const blockId = session.state.blocks[0]!.blockId;

    // Decompress restores verbatim read_file text (non-snipped)
    const dec = resolveDecompress({ blockId, full: true }, ctx);
    assert.equal(dec.outcome, "success", dec.text);
    assert.ok(dec.text.includes("CRITICAL_INVARIANT = 42"), "decompress must restore verbatim read_file text");
    assert.equal(isStoredPlaceholderText(dec.text), false);

    // Deactivate the block and mark expanded (matching host decompress behavior so
    // syncBlocks does not re-activate it); even though storeCoveredOriginals populated
    // contentStore.byRef, excludeTools runs BEFORE byRef lookup so read_file stays verbatim.
    session.state = deactivateBlock(session.state, [blockId]);
    session.state = {
        ...session.state,
        blocks: session.state.blocks.map((b) => (b.blockId === blockId ? { ...b, expanded: true } : b)),
    };
    assert.ok(contentStoreOf(session).byRef["m00003"], "storeCoveredOriginals populated CCR entry for folded read_file");
    const t2 = core.processTurn({
        messages: msgs,
        state: session.state,
        config: cfg,
        tokenCount: 50_000,
        renderTags: "none",
        contentStore: contentStoreOf(session),
    });
    const rfAfterDecompress = t2.messages.find((m) => m.id === "r1");
    assert.equal(rfAfterDecompress?.text, rawFileText, "decompressed read_file must remain verbatim in live view, not turned into CCR stub");
    assert.equal(isStoredPlaceholderText(rfAfterDecompress?.text ?? ""), false);
});

// ---------------------------------------------------------------------------
// Class C: Live-wire applyRanges accounting + T2 distillation + model config
// ---------------------------------------------------------------------------

function makeApplyCtx(liveMsgs: CoreMessage[], rawMsgs?: CoreMessage[]): RewriteCtx & { logs: string[] } {
    const logs: string[] = [];
    const session = createSession(`ac-r5-c-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    const refBase = assignRefs(rawMsgs ?? liveMsgs, { existing: emptyRefMap(), nextIndex: 0 });
    session.state.messageRefs = refBase.map;
    session.stats.lastInputTokens = 120_000;
    const config = defaultConfig(524_288);
    config.preserveRecentMessages = 2;
    config.preserveRecentTokens = 200;
    return {
        core: createCore({}),
        config,
        messages: liveMsgs,
        ...(rawMsgs ? { compressMessages: rawMsgs } : {}),
        session,
        log: (m) => logs.push(m),
        logs,
    };
}

test("AC-R5-C1: applyRanges refuses net-negative fold when live view contains CCR/snipped stubs even if raw originalMessages is huge", () => {
    const rawBig = makeText("raw-tool-log", 120_000); // ~30K raw tok
    const ccrStub = buildStoredPlaceholder({
        ref: "m00002",
        kind: "shell output",
        tokens: 30_000,
        head: "line 1",
        command: "npm test",
        lines: 2000,
        retrieveToolName: "acp_retrieve",
    });

    const rawMsgs: CoreMessage[] = [
        { id: "m1", role: "user", contentType: "text", text: "run suite" },
        { id: "m2", role: "tool", contentType: "tool-result", toolName: "run_command", toolCallId: "c2", text: rawBig },
        { id: "m3", role: "assistant", contentType: "text", text: "done" },
        { id: "m4", role: "user", contentType: "text", text: "tail 1" },
        { id: "m5", role: "assistant", contentType: "text", text: "tail 2" },
        { id: "m6", role: "user", contentType: "text", text: "tail 3" },
    ];
    const liveMsgs: CoreMessage[] = [
        rawMsgs[0]!,
        { ...rawMsgs[1]!, text: ccrStub }, // ~45 tok live instead of ~30,000 raw!
        rawMsgs[2]!,
        rawMsgs[3]!,
        rawMsgs[4]!,
        rawMsgs[5]!,
    ];

    const ctx = makeApplyCtx(liveMsgs, rawMsgs);
    // Summary (~250 tok) is smaller than raw (30K) yet LARGER than live span (~55 tok)
    const bloatedSummary = "Summary exceeding live wire span: " + "detail ".repeat(140);
    const res = applyRanges(parseCompressInput({ content: [{ startId: "m00001", endId: "m00003", summary: bloatedSummary }] }), ctx);

    assert.equal(res.outcome, "refused");
    assert.equal(res.reason, "gate:no-net-shrink");
    assert.equal(ctx.session.state.blocks.length, 0, "no block may be committed when net live delta <= 0");
    assert.ok(ctx.logs.some((l) => l.includes("no net shrink")));

    // Non-empty outbound view where m2 was already hidden (drop-pair absorb / reasoning /
    // hideConsumedCompressCalls) must count m2 as 0 live wire tokens rather than falling back to rawTokById.
    const hiddenViewCtx = makeApplyCtx([rawMsgs[0]!, rawMsgs[2]!, rawMsgs[3]!, rawMsgs[4]!, rawMsgs[5]!], rawMsgs);
    hiddenViewCtx.session.state.absorbed = [{
        toolCallId: "c2",
        callMessageId: "c2_call",
        resultMessageId: "m2",
        summary: "ok",
        tokensReclaimed: 30_000,
        createdAt: 1,
    }];
    const hiddenRes = applyRanges(parseCompressInput({ content: [{ startId: "m00001", endId: "m00003", summary: bloatedSummary }] }), hiddenViewCtx);
    assert.equal(hiddenRes.outcome, "refused");
    assert.equal(hiddenRes.reason, "gate:no-net-shrink");

    // Also verify dropped reasoning message missing from outbound view counts as 0 wire tokens.
    const rawWithReasoning: CoreMessage[] = [
        rawMsgs[0]!,
        { id: "r2", role: "assistant", contentType: "reasoning", text: makeText("think", 80_000) },
        rawMsgs[2]!,
        rawMsgs[3]!,
        rawMsgs[4]!,
        rawMsgs[5]!,
    ];
    const hiddenReasoningCtx = makeApplyCtx([rawWithReasoning[0]!, rawWithReasoning[2]!, rawWithReasoning[3]!, rawWithReasoning[4]!, rawWithReasoning[5]!], rawWithReasoning);
    const hiddenReasoningRes = applyRanges(parseCompressInput({ content: [{ startId: "m00001", endId: "m00003", summary: bloatedSummary }] }), hiddenReasoningCtx);
    assert.equal(hiddenReasoningRes.outcome, "refused");
    assert.equal(hiddenReasoningRes.reason, "gate:no-net-shrink");
});

test("AC-R5-C2: valid fold with CCR/snipped items credits live wire tokens across lastInputTokens, compressCreditTokens, cache-ledger S, and shrinkRatio", () => {
    const rawBig = makeText("raw-file", 160_000); // ~40K raw tok
    const snipStub = buildStoredPlaceholder({
        ref: "m00002",
        kind: "file read",
        tokens: 40_000,
        head: "export const A = 1;",
        command: "read_file src/a.ts",
        lines: 3000,
        retrieveToolName: "acp_retrieve",
    });

    const rawMsgs: CoreMessage[] = [
        { id: "m1", role: "user", contentType: "text", text: "x".repeat(20_000) }, // 5K tok live
        { id: "m2", role: "tool", contentType: "tool-result", toolName: "read_file", toolCallId: "rf2", text: rawBig }, // ~40K raw vs ~45 tok live
        { id: "m3", role: "assistant", contentType: "text", text: "y".repeat(20_000) }, // 5K tok live
        { id: "m4", role: "user", contentType: "text", text: "z".repeat(39_800) },
        { id: "m5", role: "assistant", contentType: "text", text: "t".repeat(100) },
        { id: "m6", role: "user", contentType: "text", text: "q".repeat(100) },
    ];
    const liveMsgs: CoreMessage[] = [
        rawMsgs[0]!,
        { ...rawMsgs[1]!, text: snipStub },
        rawMsgs[2]!,
        rawMsgs[3]!,
        rawMsgs[4]!,
        rawMsgs[5]!,
    ];

    const ctx = makeApplyCtx(liveMsgs, rawMsgs);
    const liveBefore = 120_000;
    ctx.session.stats.lastInputTokens = liveBefore;

    const summary = "Compact live summary covering m1..m3 user ask, read_file handle m00002, and assistant reply.";
    const res = applyRanges(parseCompressInput({ content: [{ startId: "m00001", endId: "m00003", summary }] }), ctx);
    assert.equal(res.outcome, "applied", res.text);

    // Live span is ~10,045 tok (5K + ~45 + 5K) out of ~20,045 live view (~50% shrink),
    // NOT raw ~50,000 / ~20,045 (>100% -> false degenerate-fold)!
    const lc = ctx.session.lastCompress!;
    assert.ok(lc.tokensCompressed > 9_500 && lc.tokensCompressed < 11_000, `expected live tokensCompressed ~10K, got ${lc.tokensCompressed}`);
    assert.ok(lc.shrinkRatio > 0.45 && lc.shrinkRatio < 0.60, `expected shrinkRatio ~0.50, got ${lc.shrinkRatio}`);
    assert.equal(ctx.logs.some((l) => l.includes("[warn: degenerate-fold]")), false, "50% live fold must NOT trigger false degenerate-fold");
    assert.ok(ctx.logs.some((l) => l.includes("[acp-compress-obs]") && l.includes("raw=~")), "obs line logs raw=~ discrepancy cleanly");

    assert.equal(ctx.session.stats.compressCreditTokens, lc.tokensCompressed);
    assert.equal(ctx.session.stats.lastInputTokens, liveBefore - lc.tokensCompressed);

    const ledger = getCacheLedger(ctx.session);
    assert.equal(ledger.folds.length, 1);
    assert.equal(ledger.folds[0]!.S, lc.tokensCompressed, "cache-ledger fold S must record live savings");

    // Tag-invariance: rendered <acp> prefixes on untouched ctx.messages must NOT
    // inflate liveTokensCompressed above the untagged baseline.
    const taggedLiveMsgs: CoreMessage[] = [
        { ...rawMsgs[0]!, text: `<acp tokens="5.0K" type="text">m00001</acp>\n${rawMsgs[0]!.text}` },
        { ...rawMsgs[1]!, text: `<acp tokens="45" type="tool:read_file">m00002</acp>\n${snipStub}` },
        { ...rawMsgs[2]!, text: `<acp tokens="5.0K" type="text">m00003</acp>\n${rawMsgs[2]!.text}` },
        rawMsgs[3]!,
        rawMsgs[4]!,
        rawMsgs[5]!,
    ];
    const ctxTagged = makeApplyCtx(taggedLiveMsgs, rawMsgs);
    ctxTagged.session.stats.lastInputTokens = liveBefore;
    const resTagged = applyRanges(parseCompressInput({ content: [{ startId: "m00001", endId: "m00003", summary }] }), ctxTagged);
    assert.equal(resTagged.outcome, "applied", resTagged.text);
    assert.equal(
        ctxTagged.session.lastCompress!.tokensCompressed,
        lc.tokensCompressed,
        "rendered <acp> tags on ctx.messages must not inflate liveTokensCompressed",
    );
});

test("AC-R5-C3: T2 distillation computes liveTokensCompressed from consumed T1 block summaries rather than raw underlying messages", () => {
    const rawMsgs: CoreMessage[] = [
        { id: "m1", role: "user", contentType: "text", text: "a".repeat(80_000) },       // 20K raw
        { id: "m2", role: "assistant", contentType: "text", text: "b".repeat(80_000) },  // 20K raw
        { id: "m3", role: "user", contentType: "text", text: "c".repeat(80_000) },       // 20K raw
        { id: "m4", role: "assistant", contentType: "text", text: "d".repeat(80_000) },  // 20K raw
        { id: "m5", role: "user", contentType: "text", text: "tail-1" },
        { id: "m6", role: "assistant", contentType: "text", text: "tail-2" },
        { id: "m7", role: "user", contentType: "text", text: "tail-3" },
    ];
    const ctx = makeApplyCtx(rawMsgs, rawMsgs);

    const r1 = applyRanges(
        parseCompressInput({
            content: [
                { startId: "m00001", endId: "m00002", summary: "T1 block 1 concise summary (~15 tokens) covering m00001..m00002." },
                { startId: "m00003", endId: "m00004", summary: "T1 block 2 concise summary (~15 tokens) covering m00003..m00004." },
            ],
        }),
        ctx,
    );
    assert.equal(r1.outcome, "applied", r1.text);
    const activeT1 = ctx.session.state.blocks.filter((b) => b.active);
    assert.equal(activeT1.length, 2);

    // Update ctx.messages to post-T1 live view (summaries rendered instead of raw m1..m4)
    const t1SummariesTokens = activeT1.reduce((n, b) => n + Math.ceil(b.summary.length / 4), 0);
    ctx.messages = [
        { id: "__acp_summary_b1", role: "assistant", contentType: "text", text: `[Block b1]\n${activeT1[0]!.summary}` },
        { id: "__acp_summary_b2", role: "assistant", contentType: "text", text: `[Block b2]\n${activeT1[1]!.summary}` },
        rawMsgs[4]!,
        rawMsgs[5]!,
        rawMsgs[6]!,
    ];

    // Sub-case 1: T2 summary larger than sum of T1 summaries must be refused by #2748 even though raw m1..m4 = 80K!
    const bloatedT2 = "T2 distillation longer than both T1 summaries combined: " + "word ".repeat(80);
    const t2Refused = applyRanges(
        parseCompressInput({ content: [{ startId: activeT1[0]!.blockId, endId: activeT1[1]!.blockId, summary: bloatedT2 }] }),
        ctx,
    );
    assert.equal(t2Refused.outcome, "refused");
    assert.equal(t2Refused.reason, "gate:no-net-shrink");

    // Sub-case 2: genuinely shorter T2 summary succeeds and records liveTokensCompressed ≈ T1 summary tokens (not 80K raw!)
    const compactT2 = "Merged T1 b1+b2 key facts into one concise 20-token summary.";
    const t2Applied = applyRanges(
        parseCompressInput({ content: [{ startId: activeT1[0]!.blockId, endId: activeT1[1]!.blockId, summary: compactT2 }] }),
        ctx,
    );
    assert.equal(t2Applied.outcome, "applied", t2Applied.text);
    assert.equal(
        ctx.session.lastCompress!.tokensCompressed,
        t1SummariesTokens,
        "T2 distillation liveTokensCompressed must equal consumed T1 block summary tokens",
    );
});

test("AC-R5-C4: bili-antigravity.json resolves claude-sonnet-5-5 and variant suffixes to 840k Claude window and r=0.1 price profile", () => {
    const rawJson = JSON.parse(
        readFileSync(path.join(REPO_ROOT, "bili-antigravity.json"), "utf8"),
    ) as {
        compress?: Record<string, unknown>;
        providers?: Record<string, unknown>;
    };

    const globalCompress = parseCompressSettings(rawJson.compress);
    const routes: ProviderRoutes = {};
    for (const [k, v] of Object.entries(rawJson.providers ?? {})) {
        const entry = parseRouteEntry(v);
        if (entry) routes[k] = entry;
    }
    const upstream = "https://daily-cloudcode-pa.googleapis.com";

    for (const modelName of ["claude-sonnet-5-5", "claude-sonnet-5-5-high"]) {
        const limit = resolveContextLimit(routes, upstream, modelName);
        assert.equal(limit, 840_000, `${modelName} must resolve to 840,000 context window`);

        const merged = resolveCompress(routes, upstream, modelName, globalCompress);
        assert.equal(merged.modelContextLimit, 840_000);
        assert.equal(merged.maxContextLimit, "72%");
        assert.equal(merged.emergencyThresholdPercent, "90%");
        assert.equal(merged.nudgeMinUsage, "56%");
        assert.deepEqual(merged.priceProfile, { w: 1.25, r: 0.1, q: 5 });
        assert.equal(merged.batchPrune?.snipTriggerRatio, 0.86);
        assert.equal(merged.batchPrune?.snipTargetRatio, 0.76);

        const cfg = applyCompressSettings(defaultConfig(limit!), limit!, merged);
        assert.equal(cfg.modelContextLimit, 840_000);
        assert.equal(cfg.nudge.minRoutineUsagePct, 0.56);
    }
});
