import assert from "node:assert/strict";
import type http from "node:http";
import { test } from "node:test";
import {
    applyRetrieve,
    createContentStore,
    createCore,
    defaultConfig,
    isStoredPlaceholderText,
    parseStoredPlaceholder,
    resolvePrompts,
    type Config,
} from "acp-kernel";
import type { BiliMessage, GoogleContent } from "acp-kernel/wire";
import {
    applyBatchPrunePass,
    createBatchPruneLedger,
    normalizeBatchPruneLedger,
    replayBatchPruneCommitted,
    type BatchPruneConfig,
} from "../src/batch-prune.js";
import {
    detectCrossModelSwitch,
    resolveSessionPruneContext,
} from "../src/batch-prune-policy.js";
import {
    buildSessionCacheReport,
    handleAcpCache,
    noteForwardedBody,
    settleUsageReport,
} from "../src/cache-ledger.js";
import { applyCompressSettings } from "../src/compress-settings.js";
import { loadOptions, parseCompressSettings, type ProxyOptions } from "../src/config.js";
import {
    _setInvariantJudgeForTest,
    activeCcrStoredRefs,
    activeSanctionedRewriteIds,
    maybeRunInvariantJudge,
    type JudgeVerdict,
} from "../src/invariant-judge.js";
import { prepareGoogle } from "../src/server/prepare-google.js";
import { _resetSessionsForTest, createSession } from "../src/session.js";

function makeText(tag: string, chars: number): string {
    const unit = `${tag}: payload line alpha beta gamma delta\n`;
    return unit.repeat(Math.max(1, Math.ceil(chars / unit.length))).slice(0, chars);
}

function makeUserMsg(id: string, text: string): BiliMessage {
    return { id, role: "user", contentType: "text", text };
}

function makeAssistantMsg(id: string, text: string): BiliMessage {
    return { id, role: "assistant", contentType: "text", text };
}

function makeGoogleCall(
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
            ...(thoughtSignature ? [{ thought: true, text: "plan", thoughtSignature }] : []),
            {
                functionCall: { id: callId, name: toolName, args },
                ...(thoughtSignature ? { thoughtSignature } : {}),
            },
        ],
    };
}

function makeGoogleResult(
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

function makeTestProxyOpts(limit: number, batchPrune: Partial<BatchPruneConfig>): {
    opts: ProxyOptions;
    kernelConfig: Config;
} {
    const compress = {
        injectTool: true,
        injectNudge: false,
        maxContextLimit: "75%",
        emergencyThresholdPercent: "92%",
        outputHeadroomMaxPct: 0,
        ccr: { enabled: true, minToolTokens: 100_000, excludeTools: ["read_file"] },
        batchPrune,
        reconcile: "off" as const,
    };
    const kernelConfig = applyCompressSettings(defaultConfig(limit), limit, compress) as Config;
    const opts = {
        ...loadOptions({}),
        upstream: "http://127.0.0.1:19997",
        compress,
        modelContextLimit: limit,
        kernelConfig,
    } as unknown as ProxyOptions;
    return { opts, kernelConfig };
}

test("Wave 4.1: detectCrossModelSwitch normalizes resource paths/case and guards against false triggers", () => {
    assert.equal(detectCrossModelSwitch(undefined, "gemini-4-neon-xhigh").switched, false);
    assert.equal(detectCrossModelSwitch("gemini-4-neon-xhigh", undefined).switched, false);
    assert.equal(detectCrossModelSwitch("", "gemini-4-neon-xhigh").switched, false);
    assert.equal(detectCrossModelSwitch("gemini-4-neon-xhigh", "   ").switched, false);
    assert.equal(detectCrossModelSwitch("gemini-4-neon-xhigh", "gemini-4-neon-xhigh").switched, false);
    assert.equal(
        detectCrossModelSwitch("models/Gemini-4-Neon-XHigh", "publishers/google/models/gemini-4-neon-xhigh").switched,
        false,
    );

    assert.deepEqual(detectCrossModelSwitch("gemini-4-neon-xhigh", "gemini-4-hydrogen-xhigh"), {
        switched: true,
        fromModel: "gemini-4-neon-xhigh",
        toModel: "gemini-4-hydrogen-xhigh",
    });
    assert.deepEqual(detectCrossModelSwitch("models/gemini-pro-orchestrator-neon", "claude-opus-4-6"), {
        switched: true,
        fromModel: "gemini-pro-orchestrator-neon",
        toModel: "claude-opus-4-6",
    });

    const parsed = parseCompressSettings({
        batchPrune: {
            enabled: true,
            modelSwitchFreePrune: false,
            hotTailZeroCostPrune: false,
            hotTailSafetyMarginTokens: 384,
        },
    });
    assert.ok(parsed);
    assert.equal(parsed.batchPrune?.modelSwitchFreePrune, false);
    assert.equal(parsed.batchPrune?.hotTailZeroCostPrune, false);
    assert.equal(parsed.batchPrune?.hotTailSafetyMarginTokens, 384);

    // Restart recovery: without transient.lastPreparedModel, resolves newer of bpLedger vs cacheLedger
    const restartCtx = resolveSessionPruneContext({
        sessionMetadata: {
            lastModel: "claude-opus-4-6",
            cacheLedger: { v: 1, lastKnownModel: "gemini-4-neon-xhigh", lines: [{ at: 2000, input: 100_000, cached: 90_000, model: "gemini-4-neon-xhigh" }] },
        },
        sessionStats: {},
        bpLedger: { lastModel: "gemini-4-hydrogen-xhigh", lastPassAtMs: 1000 },
        model: "claude-opus-4-6",
        internalRebuild: false,
        tokenCountSource: "usage",
        preTurnRewriteHandled: false,
    });
    assert.equal(restartCtx.previousModel, "gemini-4-neon-xhigh");
    assert.equal(detectCrossModelSwitch(restartCtx.previousModel, restartCtx.currentModel).switched, true);
});

test("Wave 4.1: cross-model switch sweeps redundant reads, failed inputs, and aged failed outputs with zero CADOC penalty while preserving CCR and tool-pair invariants", () => {
    const fileBody = "Showing lines 1-200 of 200\n" + makeText("src-module", 3_200);
    const hugeFailedInput = makeText("failed-write-body", 2_400);
    const hugeErrorOutput = "Error: build failed\n" + makeText("stack-trace-line", 2_400);
    const excludedErrorOutput = "Error: excluded tool fail\n" + makeText("excl-trace", 2_400);
    const recentErrorOutput = "Error: recent failure\n" + makeText("recent-trace", 2_400);

    const messages: BiliMessage[] = [
        makeUserMsg("u0", "start task"),
        makeGoogleCall("c_read1", "call_r1", "read_file", { Path: "src/app.ts", StartLine: 1, EndLine: 200 }, "sig_r1"),
        makeGoogleResult("r_read1", "call_r1", "read_file", fileBody),
        makeGoogleCall("c_err_in", "call_ei", "write_file", { Path: "src/out.ts", Content: hugeFailedInput }, "sig_ei"),
        makeGoogleResult("r_err_in", "call_ei", "write_file", "Permission denied writing src/out.ts", true),
        makeGoogleCall("c_err_out", "call_eo", "run_command", { CommandLine: "npm run build" }, "sig_eo"),
        makeGoogleResult("r_err_out", "call_eo", "run_command", hugeErrorOutput, true),
        makeGoogleCall("c_excl_err", "call_ex", "protected_diag", { target: "x" }),
        makeGoogleResult("r_excl_err", "call_ex", "protected_diag", excludedErrorOutput, true),
        makeUserMsg("u1", "turn 1"),
        makeAssistantMsg("a1", "working 1"),
        makeUserMsg("u2", "turn 2"),
        makeAssistantMsg("a2", "working 2"),
        makeUserMsg("u3", "turn 3"),
        makeAssistantMsg("a3", "working 3"),
        makeUserMsg("u4", "turn 4"),
        makeGoogleCall("c_read2", "call_r2", "read_file", { Path: "src/app.ts", StartLine: 1, EndLine: 200 }, "sig_r2"),
        makeGoogleResult("r_read2", "call_r2", "read_file", fileBody),
        makeGoogleCall("c_recent_err", "call_re", "run_command", { CommandLine: "npm test" }),
        makeGoogleResult("r_recent_err", "call_re", "run_command", recentErrorOutput, true),
        makeUserMsg("u_tail", "next"),
    ];
    const refByRawId: Record<string, string> = {};
    messages.forEach((m, i) => {
        refByRawId[m.id] = `m${String(i + 1).padStart(5, "0")}`;
    });

    const cfg: Partial<BatchPruneConfig> = {
        enabled: true,
        dedupReads: true,
        purgeErrorInputs: true,
        preserveRecentMessages: 4,
        errorMinAgeTurns: 4,
        errorInputMinChars: 1500,
        minSavingsTokens: 12_000,
        minCooldownTurns: 8,
        horizonTurns: 6,
        idleColdMinutes: 0,
        snipEnabled: false,
    };

    const ledger0 = createBatchPruneLedger();
    ledger0.commits = 1;
    ledger0.lastCommitTurn = 0; // active cooldown
    const pass1 = applyBatchPrunePass(messages, {
        config: cfg,
        ledger: ledger0,
        currentModel: "gemini-4-neon-xhigh",
        cachedPrefixTokens: 250_000,
        contentStore: createContentStore(),
        refByRawId,
        excludeTools: ["read_file"],
        protectedTools: ["protected_diag"],
        nowMs: 1_700_000_000_000,
    });
    assert.equal(pass1.modelSwitchTriggered, false);
    assert.equal(pass1.committedNow, 0);
    assert.equal(pass1.gateReason, "cooldown");
    assert.equal(pass1.ledger.lastModel, "gemini-4-neon-xhigh");

    // Pass 2 switches Neon -> Claude -> sweeps dedup-read, purge-error-input, purge-error-output in one shot
    const pass2 = applyBatchPrunePass(messages, {
        config: cfg,
        ledger: pass1.ledger,
        currentModel: "claude-opus-4-6",
        cachedPrefixTokens: 250_000,
        contentStore: pass1.contentStore,
        refByRawId,
        excludeTools: ["read_file"],
        protectedTools: ["protected_diag"],
        nowMs: 1_700_000_060_000,
    });
    assert.equal(pass2.modelSwitchTriggered, true);
    assert.equal(pass2.gateReason, "model-switch");
    assert.equal(pass2.modelSwitchFrom, "gemini-4-neon-xhigh");
    assert.equal(pass2.modelSwitchTo, "claude-opus-4-6");
    assert.equal(pass2.committedNow, 3);
    assert.equal(pass2.pendingCount, 0);
    assert.equal(pass2.contentStoreChanged, true);

    assert.match(pass2.messages[2]!.text ?? "", /^\[acp-pruned:/);
    assert.ok((pass2.messages[3]!.text ?? "").includes("src/out.ts"), "protected Path arg key preserved");
    assert.ok(isStoredPlaceholderText(pass2.messages[6]!.text ?? ""), "aged failed output archived losslessly via CCR");
    assert.equal(pass2.messages[8]!.text, excludedErrorOutput, "protectedTools error output must stay untouched");
    const errRef = parseStoredPlaceholder(pass2.messages[6]!.text ?? "")?.ref;
    assert.equal(errRef, refByRawId["r_err_out"]);
    const restored = applyRetrieve({ store: pass2.contentStore!, ref: errRef! });
    assert.equal(restored.ok, true);
    if (restored.ok) assert.equal(restored.text, hugeErrorOutput);

    // Structure, protected tail, newer read, thoughtSignature all intact
    assert.equal(pass2.messages.length, messages.length);
    assert.equal(pass2.messages[17]!.text, fileBody);
    assert.equal(pass2.messages[19]!.text, recentErrorOutput);
    for (let i = 0; i < messages.length; i++) {
        assert.equal(pass2.messages[i]!.id, messages[i]!.id);
        assert.equal(pass2.messages[i]!.role, messages[i]!.role);
        assert.equal(pass2.messages[i]!.toolCallId, messages[i]!.toolCallId);
    }
    const callParts = pass2.messages[3]!.rawGoogleParts as Array<{ thoughtSignature?: string }>;
    assert.equal(callParts[0]?.thoughtSignature, "sig_ei");

    const roundtripped = normalizeBatchPruneLedger(JSON.parse(JSON.stringify(pass2.ledger)));
    assert.equal(roundtripped.lastModel, "claude-opus-4-6");
    assert.equal(roundtripped.modelSwitchSweeps, 1);
    assert.equal(roundtripped.modelSwitchSavedTokens, pass2.committedSavingsTokens);
    assert.equal(roundtripped.lastModelSwitch?.committed, 3);

    // Lossless CCR guard: allowCcrArchive=false keeps failed output intact
    const noCcrSwitch = applyBatchPrunePass(messages, {
        config: cfg,
        ledger: pass1.ledger,
        currentModel: "claude-opus-4-6",
        cachedPrefixTokens: 250_000,
        allowCcrArchive: false,
        contentStore: createContentStore(),
        refByRawId,
        protectedTools: ["protected_diag"],
        nowMs: 1_700_000_060_000,
    });
    assert.equal(noCcrSwitch.committedNow, 2);
    assert.equal(noCcrSwitch.messages[6]!.text, hugeErrorOutput);

    // Combined foldJustCommitted + modelSwitch sweeps pre-fold candidates too (entire prefix is cold on new model)
    const foldPlusSwitch = applyBatchPrunePass(messages, {
        config: cfg,
        ledger: pass1.ledger,
        currentModel: "gemini-4-hydrogen-xhigh",
        foldJustCommitted: true,
        freeRewriteFromIndex: 10,
        cachedPrefixTokens: 250_000,
        contentStore: createContentStore(),
        refByRawId,
        protectedTools: ["protected_diag"],
        nowMs: 1_700_000_060_000,
    });
    assert.equal(foldPlusSwitch.gateReason, "model-switch");
    assert.equal(foldPlusSwitch.committedNow, 3, "model switch unlocks pre-fold indices < freeRewriteFromIndex");

    // Pass 3 stays on Claude -> byte-identical replay, no re-trigger
    const pass3 = applyBatchPrunePass(messages, {
        config: cfg,
        ledger: pass2.ledger,
        currentModel: "claude-opus-4-6",
        cachedPrefixTokens: 250_000,
        contentStore: pass2.contentStore,
        refByRawId,
        nowMs: 1_700_000_120_000,
    });
    assert.equal(pass3.modelSwitchTriggered, false);
    assert.equal(pass3.committedNow, 0);
    assert.equal(pass3.replayedCount, 3);
    assert.deepEqual(
        replayBatchPruneCommitted(messages, pass2.ledger, { refByRawId, contentStore: pass2.contentStore }).messages,
        pass2.messages,
    );

    // Opt-out toggle suppresses Wave 4.1 while still updating lastModel
    const optOut = applyBatchPrunePass(messages, {
        config: { ...cfg, modelSwitchFreePrune: false },
        ledger: pass1.ledger,
        currentModel: "claude-opus-4-6",
        cachedPrefixTokens: 250_000,
        contentStore: createContentStore(),
        refByRawId,
        nowMs: 1_700_000_060_000,
    });
    assert.equal(optOut.modelSwitchTriggered, false);
    assert.equal(optOut.committedNow, 0);
    assert.equal(optOut.ledger.lastModel, "claude-opus-4-6");
});

test("Wave 4.1: prepareGoogle e2e detects switch after metadata.lastModel overwrite, ignores title-gen, and passes invariant-judge + cache-ledger", async () => {
    _resetSessionsForTest();
    const verdicts: JudgeVerdict[] = [];
    _setInvariantJudgeForTest(true, (v) => verdicts.push(v));
    const logs: string[] = [];
    const log = (_lvl: string, msg: string) => { logs.push(msg); };
    const reqStub = { headers: {} } as unknown as http.IncomingMessage;

    try {
        const limit = 512_000;
        const { opts, kernelConfig } = makeTestProxyOpts(limit, {
            enabled: true,
            dedupReads: true,
            purgeErrorInputs: true,
            preserveRecentMessages: 2,
            errorMinAgeTurns: 2,
            errorInputMinChars: 1500,
            minSavingsTokens: 15_000,
            minCooldownTurns: 8,
            idleColdMinutes: 0,
            snipEnabled: false,
        });
        const s = createSession("wave4-model-switch-e2e");
        s.stats.lastInputTokens = 180_000;
        s.stats.lastInputTokensSource = "usage";
        s.stats.lastInputTokensModel = "gemini-4-neon-xhigh";
        s.metadata.lastModel = "gemini-4-neon-xhigh";

        const fileText = "Showing lines 1-120 of 120\n" + makeText("neon-file", 3_000);
        const contents: GoogleContent[] = [
            { role: "user", parts: [{ text: "inspect src/x.ts" }] },
            { role: "model", parts: [{ functionCall: { id: "c1", name: "read_file", args: { Path: "src/x.ts", StartLine: 1, EndLine: 120 } } }] },
            { role: "user", parts: [{ functionResponse: { id: "c1", name: "read_file", response: { output: fileText } } }] },
            { role: "model", parts: [{ functionCall: { id: "c2", name: "read_file", args: { Path: "src/x.ts", StartLine: 1, EndLine: 120 } } }] },
            { role: "user", parts: [{ functionResponse: { id: "c2", name: "read_file", response: { output: fileText } } }] },
            { role: "model", parts: [{ text: "done reading" }] },
            { role: "user", parts: [{ text: "continue on next step" }] },
        ];

        const prep1 = await prepareGoogle(
            { contents },
            opts,
            createCore(),
            kernelConfig,
            resolvePrompts(),
            { toolPrompts: {}, promptSections: {}, nudgeSections: {} } as never,
            log,
            s,
            false,
            limit,
            "gemini-4-neon-xhigh",
            true,
            false,
            "http://127.0.0.1:19997",
            reqStub,
        );
        assert.equal(s.transient?.lastPreparedModel, "gemini-4-neon-xhigh");
        assert.equal((s.metadata.batchPrune as { commits?: number } | undefined)?.commits ?? 0, 0);
        noteForwardedBody(s, String(prep1.body), contents.length);
        settleUsageReport(s, { total: 180_000, reportedCached: 170_000, output: 40, protocol: "google", upstream: "http://127.0.0.1:19997" });

        // Title-gen side request on utility model MUST NOT pollute lastPreparedModel
        await prepareGoogle(
            { contents: [{ role: "user", parts: [{ text: "title?" }] }], generationConfig: { maxOutputTokens: 64 } },
            opts,
            createCore(),
            kernelConfig,
            resolvePrompts(),
            { toolPrompts: {}, promptSections: {}, nudgeSections: {} } as never,
            log,
            s,
            false,
            limit,
            "gemini-4-flash",
            false,
            false,
            "http://127.0.0.1:19997",
            reqStub,
        );
        assert.equal(s.transient?.lastPreparedModel, "gemini-4-neon-xhigh");

        // Turn 2 on Neon -> still no switch
        await prepareGoogle(
            { contents },
            opts,
            createCore(),
            kernelConfig,
            resolvePrompts(),
            { toolPrompts: {}, promptSections: {}, nudgeSections: {} } as never,
            log,
            s,
            false,
            limit,
            "gemini-4-neon-xhigh",
            true,
            false,
            "http://127.0.0.1:19997",
            reqStub,
        );
        assert.equal((s.metadata.batchPrune as { commits?: number } | undefined)?.commits ?? 0, 0);

        // Turn 3 switches to Claude; simulate handle-pipeline overwriting metadata.lastModel BEFORE prepareGoogle
        s.metadata.lastModel = "claude-opus-4-6";
        const prepSwitch = await prepareGoogle(
            { contents },
            opts,
            createCore(),
            kernelConfig,
            resolvePrompts(),
            { toolPrompts: {}, promptSections: {}, nudgeSections: {} } as never,
            log,
            s,
            false,
            limit,
            "claude-opus-4-6",
            true,
            false,
            "http://127.0.0.1:19997",
            reqStub,
        );
        const bpMeta = s.metadata.batchPrune as { commits: number; modelSwitchSweeps?: number; lastModelSwitch?: { from: string; to: string } };
        assert.equal(bpMeta.commits, 1);
        assert.equal(bpMeta.modelSwitchSweeps, 1);
        assert.equal(bpMeta.lastModelSwitch?.from, "gemini-4-neon-xhigh");
        assert.equal(bpMeta.lastModelSwitch?.to, "claude-opus-4-6");
        assert.ok(logs.some((l) => l.includes("gate=model-switch") && l.includes("modelSwitch=gemini-4-neon-xhigh->claude-opus-4-6")));

        maybeRunInvariantJudge({
            parsed: prepSwitch.parsedBody as Record<string, unknown>,
            originalMessages: prepSwitch.judgeBaseline ?? prepSwitch.originalMessages,
            body: prepSwitch.body,
            protocol: "google",
            sessionId: s.id,
            storedCcrRefs: activeCcrStoredRefs(s.contentStore),
            sanctionedRewrittenIds: new Set([
                ...(activeSanctionedRewriteIds(s.metadata) ?? []),
                ...(prepSwitch.sanctionedRewrittenIds ?? []),
            ]),
        });
        assert.ok(verdicts.length >= 1 && verdicts.every((v) => v.ok), `judge violations: ${JSON.stringify(verdicts)}`);

        // Retry of Turn 3 before settle must NOT re-trigger
        const retryCtx = resolveSessionPruneContext({
            sessionMetadata: s.metadata,
            sessionStats: s.stats,
            sessionTransient: s.transient,
            bpLedger: normalizeBatchPruneLedger(s.metadata.batchPrune),
            model: "claude-opus-4-6",
            internalRebuild: false,
            tokenCountSource: "usage",
            preTurnRewriteHandled: false,
        });
        assert.equal(detectCrossModelSwitch(retryCtx.previousModel, retryCtx.currentModel).switched, false);

        noteForwardedBody(s, String(prepSwitch.body), contents.length);
        settleUsageReport(s, { total: 179_000, reportedCached: 0, output: 50, protocol: "google", upstream: "http://127.0.0.1:19997" });
        const rep = buildSessionCacheReport(s);
        assert.equal(rep.totals.balanced, true);
        assert.equal(rep.seam.suspects, 0);
        assert.equal(rep.modelSwitches.count, 1);
        assert.equal(rep.freeWindowPrune?.modelSwitchSweeps, 1);
        assert.match(handleAcpCache(s).text, /free-window prune: model-switch 1x/);
    } finally {
        _setInvariantJudgeForTest(false);
        _resetSessionsForTest();
    }
});
