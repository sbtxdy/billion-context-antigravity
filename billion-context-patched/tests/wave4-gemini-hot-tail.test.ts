import assert from "node:assert/strict";
import type http from "node:http";
import { test } from "node:test";
import {
    createCore,
    defaultConfig,
    resolvePrompts,
    type Config,
} from "acp-kernel";
import type { BiliMessage, GoogleContent, GoogleRequestBody } from "acp-kernel/wire";
import {
    applyBatchPrunePass,
    createBatchPruneLedger,
    evaluateBatchCommitGate,
    replayBatchPruneCommitted,
    type BatchPruneConfig,
} from "../src/batch-prune.js";
import {
    estimateConservativeGeminiMessageTokens,
    stampPendingHotTailAnchor,
} from "../src/batch-prune-free-window.js";
import {
    computeGeminiHotTailBoundary,
    conservativeGeminiTextTokens,
    HOT_TAIL_PER_MESSAGE_FRAMING_TOKENS,
    resolveSessionPruneContext,
} from "../src/batch-prune-policy.js";
import {
    buildSessionCacheReport,
    GEMINI4_CACHE_BLOCK_TOKENS,
    handleAcpCache,
    isGemini4Model,
    noteForwardedBody,
    settleUsageReport,
} from "../src/cache-ledger.js";
import { applyCompressSettings } from "../src/compress-settings.js";
import { loadOptions, type ProxyOptions } from "../src/config.js";
import {
    _setInvariantJudgeForTest,
    activeCcrStoredRefs,
    activeSanctionedRewriteIds,
    maybeRunInvariantJudge,
    type JudgeVerdict,
} from "../src/invariant-judge.js";
import { prepareGoogle } from "../src/server/prepare-google.js";
import { _resetSessionsForTest, createSession } from "../src/session.js";

function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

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
        rawGoogleParts: [{ functionResponse: { id: callId, name: toolName, response: isError ? { error: output } : { output } } }],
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

test("Wave 4.2: computeGeminiHotTailBoundary enforces exact 2048-token block boundaries, safety margin, CJK/digit skew, and non-Gemini gating", () => {
    assert.equal(GEMINI4_CACHE_BLOCK_TOKENS, 2048);
    assert.equal(isGemini4Model("gemini-4-neon-xhigh"), true);
    assert.equal(isGemini4Model("models/gemini-4-hydrogen-medium"), true);
    assert.equal(isGemini4Model("gemini-pro-orchestrator-neon"), true);
    assert.equal(isGemini4Model("claude-opus-4-6"), false);
    assert.equal(isGemini4Model("claude-sonnet-4-5"), false);
    assert.equal(isGemini4Model("gpt-5"), false);
    assert.equal(isGemini4Model("gemini-2.5-pro"), false);
    assert.equal(isGemini4Model(undefined), false);

    // Non-Gemini model -> strictly disabled
    const claudeRes = computeGeminiHotTailBoundary({
        model: "claude-opus-4-6",
        anchorPromptTokens: 102_400 + 1800,
        messageConservativeTokens: [500, 300, 200],
    });
    assert.equal(claudeRes.eligible, false);
    assert.equal(claudeRes.reason, "non-gemini4-model");

    // Missing authoritative usage anchor -> fail closed
    const noAnchor = computeGeminiHotTailBoundary({
        model: "gemini-4-neon-xhigh",
        anchorPromptTokens: undefined,
        messageConservativeTokens: [500, 300, 200],
    });
    assert.equal(noAnchor.eligible, false);
    assert.equal(noAnchor.reason, "no-usage-anchor");

    // Exact multiple of 2048 -> zero previously-sent messages eligible
    const exactBoundary = computeGeminiHotTailBoundary({
        model: "gemini-4-neon-xhigh",
        anchorPromptTokens: 50 * 2048,
        messageConservativeTokens: [100, 100, 100],
    });
    assert.equal(exactBoundary.eligible, false);
    assert.equal(exactBoundary.unsealedTailTokens, 0);
    assert.equal(exactBoundary.usableBudgetTokens, 0);
    assert.equal(exactBoundary.hotTailStartIndex, 3);

    // Off-by-one inside default 256-token safety margin + 32 framing -> blocked
    for (const rem of [1, 255, 256, 257, 287]) {
        const near = computeGeminiHotTailBoundary({
            model: "gemini-4-neon-xhigh",
            anchorPromptTokens: 50 * 2048 + rem,
            messageConservativeTokens: [500, 500, 32],
        });
        assert.equal(near.eligible, false, `rem=${rem} must stay blocked`);
    }

    // Exact fit (256 margin + 32 framing = 288) admits ONLY index 2
    const exactFit = computeGeminiHotTailBoundary({
        model: "gemini-4-neon-xhigh",
        anchorPromptTokens: 50 * 2048 + 288,
        messageConservativeTokens: [500, 500, 32],
    });
    assert.equal(exactFit.eligible, true);
    assert.equal(exactFit.hotTailStartIndex, 2);

    // Mixed CJK + ASCII digit + emoji skew
    const digits1500 = "0123456789".repeat(150);
    assert.ok(conservativeGeminiTextTokens(digits1500) >= 1500);
    const cjk1200 = "中文汉字".repeat(300);
    assert.equal(conservativeGeminiTextTokens(cjk1200), 1800);
    assert.equal(conservativeGeminiTextTokens("abc123中文🚀"), 12);

    const skewCheck = computeGeminiHotTailBoundary({
        model: "gemini-4-hydrogen-xhigh",
        anchorPromptTokens: 50 * 2048 + 1700,
        messageConservativeTokens: [
            conservativeGeminiTextTokens(cjk1200) + 32,
            conservativeGeminiTextTokens(digits1500) + 32,
            200,
        ],
    });
    assert.equal(skewCheck.eligible, true);
    assert.equal(skewCheck.hotTailStartIndex, 2);

    // prevSentIds mismatch -> fail closed
    const mismatch = computeGeminiHotTailBoundary({
        model: "gemini-4-neon-xhigh",
        anchorPromptTokens: 50 * 2048 + 1900,
        messageConservativeTokens: [200, 200],
        messageIds: ["a", "b"],
        prevSentIds: new Set(["totally-different"]),
    });
    assert.equal(mismatch.eligible, false);
    assert.equal(mismatch.reason, "prev-ids-mismatch");

    // Exact 2048 boundary with prevSentIds protects ALL old messages while admitting never-sent new tail
    const withNewTail = computeGeminiHotTailBoundary({
        model: "gemini-4-neon-xhigh",
        anchorPromptTokens: 50 * 2048,
        messageConservativeTokens: [200, 200, 200, 200],
        messageIds: ["old1", "old2", "new1", "new2"],
        prevSentIds: new Set(["old1", "old2"]),
    });
    assert.equal(withNewTail.eligible, true);
    assert.equal(withNewTail.hotTailStartIndex, 2);

    // Exact 1:1 anchorTailMessageId fails closed when anchor tail message was replaced/dropped
    const replacedTail = computeGeminiHotTailBoundary({
        model: "gemini-4-neon-xhigh",
        anchorPromptTokens: 50 * 2048 + 1800,
        messageConservativeTokens: [200, 200, 200],
        messageIds: ["sealed_m1", "sealed_m2", "edited_tail"],
        anchorTailMessageId: "orig_1800_tok_tail",
    });
    assert.equal(replacedTail.eligible, false);
    assert.equal(replacedTail.reason, "prev-ids-mismatch");

    // Non-image inlineData (PDF/audio), fileData, fr.parts media, unknown parts fail closed (>= 2048); executableCode tokenized
    const pdfMsg: BiliMessage = {
        id: "u_pdf",
        role: "user",
        contentType: "text",
        text: "see attached",
        rawGoogleParts: [{ text: "see attached" }, { inlineData: { mimeType: "application/pdf", data: "JVBERi0=" } } as never],
    };
    assert.ok(estimateConservativeGeminiMessageTokens(pdfMsg, "see attached", 0, 1) >= 2048);
    const fileDataMsg: BiliMessage = {
        id: "u_file",
        role: "user",
        contentType: "text",
        text: "",
        rawGoogleParts: [{ fileData: { mimeType: "application/pdf", fileUri: "gs://bucket/doc.pdf" } } as never],
    };
    assert.ok(estimateConservativeGeminiMessageTokens(fileDataMsg, "", 0, 1) >= 2048);
    const frPdfMsg: BiliMessage = {
        id: "r_pdf",
        role: "tool",
        contentType: "tool-result",
        text: "ok",
        rawGoogleParts: [{ functionResponse: { id: "c1", name: "fetch", response: { ok: true }, parts: [{ inlineData: { mimeType: "audio/mpeg", data: "SUQz" } }] } } as never],
    };
    assert.ok(estimateConservativeGeminiMessageTokens(frPdfMsg, "ok", 0, 1) >= 2048);
    const execCodeMsg: BiliMessage = {
        id: "a_exec",
        role: "assistant",
        contentType: "text",
        text: "",
        rawGoogleParts: [{ executableCode: { language: "PYTHON", code: "x = " + "1".repeat(800) } } as never],
    };
    assert.ok(estimateConservativeGeminiMessageTokens(execCodeMsg, "", 0, 1) > 800);
});

test("Wave 4.2 PBT: across 200 randomized mixed CJK/ASCII/digit/emoji prompts, hotTailStartIndex never crosses a sealed 2048-token block", () => {
    const rng = mulberry32(0x4202048f);
    const alphabet = ["alpha ", "code_var ", "0123456789", "中文测试汉字", "日本語カナ", "{}[]():;\"'\n", "🚀🔥"];
    const adversarialActualTokens = (text: string): number => {
        // Adversarial upper-realistic Gemini SentencePiece simulator:
        // digits=1, punct=1, letters=0.5, CJK=1.45, emoji/non-ASCII=2.0
        let tok = 0;
        for (let i = 0; i < text.length; i++) {
            const c = text.charCodeAt(i);
            if ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3000 && c <= 0x30ff)) tok += 1.45;
            else if (c >= 0x80) tok += 2.0;
            else if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x20) tok += 0.5;
            else tok += 1.0;
        }
        return Math.ceil(tok) + 24; // realistic message framing
    };

    for (let trial = 0; trial < 200; trial++) {
        const msgCount = 4 + Math.floor(rng() * 12);
        const texts = Array.from({ length: msgCount }, () => {
            const segs = 1 + Math.floor(rng() * 35);
            let out = "";
            for (let s = 0; s < segs; s++) out += alphabet[Math.floor(rng() * alphabet.length)]!;
            return out;
        });
        const actualPerMsg = texts.map(adversarialActualTokens);
        const conservativePerMsg = texts.map((t) => conservativeGeminiTextTokens(t) + HOT_TAIL_PER_MESSAGE_FRAMING_TOKENS);
        const baseBlocks = 10 + Math.floor(rng() * 80);
        const rem = trial % 10 === 0 ? 0 : Math.floor(rng() * 2048);
        const anchor = baseBlocks * 2048 + rem;
        const sealedBoundary = Math.floor(anchor / 2048) * 2048;

        const res = computeGeminiHotTailBoundary({
            model: trial % 2 === 0 ? "gemini-4-neon-xhigh" : "gemini-4-hydrogen-medium",
            anchorPromptTokens: anchor,
            messageConservativeTokens: conservativePerMsg,
        });
        if (!res.eligible) continue;

        let actualSuffix = 0;
        for (let j = res.hotTailStartIndex; j < msgCount; j++) actualSuffix += actualPerMsg[j]!;
        assert.ok(
            anchor - actualSuffix > sealedBoundary,
            `trial=${trial}: sealed boundary ${sealedBoundary} crossed! anchor=${anchor}, actualSuffix=${actualSuffix}, start=${res.hotTailStartIndex}`,
        );
    }
});

test("Wave 4.2: applyBatchPrunePass cleans hot-tail stale read_file & failed tool input at zero penalty while leaving sealed-block candidates untouched and not triggering CADOC cooldown", () => {
    const sealedFile = "Showing lines 1-100 of 100\n" + makeText("sealed-prefix-file", 10_000);
    const hotFile = "Showing lines 1-40 of 40\n" + makeText("hot-tail-file", 680);
    const hotFailedArg = makeText("hot-fail", 750);

    const messages: BiliMessage[] = [
        makeUserMsg("u_sealed", "open project " + makeText("history-pad", 12_000)),
        makeGoogleCall("c_s1", "call_s1", "read_file", { Path: "src/sealed.ts", StartLine: 1, EndLine: 100 }),
        makeGoogleResult("r_s1", "call_s1", "read_file", sealedFile),
        makeGoogleCall("c_s2", "call_s2", "read_file", { Path: "src/sealed.ts", StartLine: 1, EndLine: 100 }),
        makeGoogleResult("r_s2", "call_s2", "read_file", sealedFile),
        makeAssistantMsg("a_mid", makeText("middle-analysis", 10_000)),
        makeGoogleCall("c_h_err", "call_he", "write_file", { Path: "src/tmp.ts", Content: hotFailedArg }),
        makeGoogleResult("r_h_err", "call_he", "write_file", "Permission denied", true),
        makeUserMsg("u_t1", "ok"),
        makeGoogleCall("c_h1", "call_h1", "read_file", { Path: "src/hot.ts", StartLine: 1, EndLine: 40 }),
        makeGoogleResult("r_h1", "call_h1", "read_file", hotFile),
        makeUserMsg("u_t2", "recheck"),
        makeGoogleCall("c_h2", "call_h2", "read_file", { Path: "src/hot.ts", StartLine: 1, EndLine: 40 }),
        makeGoogleResult("r_h2", "call_h2", "read_file", hotFile),
        makeUserMsg("u_t3", "go"),
    ];

    const cfg: Partial<BatchPruneConfig> = {
        enabled: true,
        dedupReads: true,
        purgeErrorInputs: true,
        preserveRecentMessages: 2,
        errorMinAgeTurns: 2,
        errorInputMinChars: 700,
        minSavingsTokens: 20_000,
        minCooldownTurns: 8,
        horizonTurns: 6,
        idleColdMinutes: 0,
        snipEnabled: false,
    };

    const ledger0 = createBatchPruneLedger();
    ledger0.turnCounter = 5;
    ledger0.commits = 1;
    ledger0.lastCommitTurn = 4; // active cooldown
    ledger0.lastModel = "gemini-4-neon-xhigh";

    const hotPass = applyBatchPrunePass(messages, {
        config: cfg,
        ledger: ledger0,
        currentModel: "gemini-4-neon-xhigh",
        cachedPrefixTokens: 100_000,
        hotTailAnchorTokens: 50 * 2048 + 2040,
        nowMs: 1_700_000_000_000,
    });
    assert.equal(hotPass.gateReason, "hot-tail-unsealed");
    assert.equal(hotPass.modelSwitchTriggered, false);
    assert.equal(hotPass.hotTailCommittedCount, 2);
    assert.ok(hotPass.hotTailSavingsTokens > 0);
    assert.equal(hotPass.committedNow, 2);
    assert.equal(hotPass.pendingCount, 1);
    assert.equal(hotPass.messages[2]!.text, sealedFile, "sealed-block duplicate read MUST NOT be mutated");
    assert.notEqual(hotPass.messages[6]!.text, messages[6]!.text);
    assert.match(hotPass.messages[10]!.text ?? "", /^\[acp-pruned:/);
    assert.equal(hotPass.messages[13]!.text, hotFile);
    assert.equal(hotPass.ledger.lastCommitTurn, 4, "zero-cost hot-tail cleanup must NOT advance CADOC cooldown");
    assert.equal(hotPass.ledger.hotTailSweeps, 1);
    assert.equal(hotPass.ledger.hotTailSavedTokens, hotPass.hotTailSavingsTokens);
    assert.deepEqual(replayBatchPruneCommitted(messages, hotPass.ledger).messages, hotPass.messages);

    // Non-Gemini model (Claude) must NOT trigger 2048-tok hot-tail cleanup
    const claudePass = applyBatchPrunePass(messages, {
        config: cfg,
        ledger: { ...ledger0, lastModel: "claude-opus-4-6" },
        currentModel: "claude-opus-4-6",
        cachedPrefixTokens: 100_000,
        hotTailAnchorTokens: 50 * 2048 + 2040,
        nowMs: 1_700_000_000_000,
    });
    assert.equal(claudePass.committedNow, 0);
    assert.equal(claudePass.hotTailCommittedCount, 0);
    assert.equal(claudePass.gateReason, "cooldown");

    // Opt-out toggle & exact 2048 boundary both keep history untouched
    assert.equal(
        applyBatchPrunePass(messages, {
            config: { ...cfg, hotTailZeroCostPrune: false },
            ledger: ledger0,
            currentModel: "gemini-4-neon-xhigh",
            cachedPrefixTokens: 100_000,
            hotTailAnchorTokens: 50 * 2048 + 2040,
        }).hotTailCommittedCount,
        0,
    );
    assert.equal(
        applyBatchPrunePass(messages, {
            config: cfg,
            ledger: ledger0,
            currentModel: "gemini-4-neon-xhigh",
            cachedPrefixTokens: 100_000,
            hotTailAnchorTokens: 50 * 2048,
        }).hotTailCommittedCount,
        0,
    );

    // Non-image PDF inlineData or fileData tail message blocks backward walk into earlier candidates
    const withPdfTail: BiliMessage[] = [
        ...messages.slice(0, -1),
        {
            id: "u_pdf_tail",
            role: "user",
            contentType: "text",
            text: "check pdf",
            rawGoogleParts: [
                { text: "check pdf" },
                { inlineData: { mimeType: "application/pdf", data: "JVBERi0xLjQ=" } } as never,
            ],
        },
    ];
    const pdfBlocked = applyBatchPrunePass(withPdfTail, {
        config: cfg,
        ledger: ledger0,
        currentModel: "gemini-4-neon-xhigh",
        cachedPrefixTokens: 100_000,
        hotTailAnchorTokens: 50 * 2048 + 2040,
        nowMs: 1_700_000_000_000,
    });
    assert.equal(pdfBlocked.hotTailCommittedCount, 0, "PDF inlineData tail must fail closed and block walking past it");

    // Direct gate decision check
    const gateDecision = evaluateBatchCommitGate({
        foldJustCommitted: false,
        hotTailUnsealed: true,
        pendingSavingsTokens: 200,
        cachedPrefixTokens: 300_000,
        turnsSinceLastCommit: 0,
        config: { minCooldownTurns: 8, minSavingsTokens: 12_000, horizonTurns: 6 },
    });
    assert.equal(gateDecision.allow, true);
    assert.equal(gateDecision.reason, "hot-tail-unsealed");
    assert.equal(gateDecision.rewriteCostUnits, 0);
});

test("Wave 4.2: prepareGoogle e2e cleans Gemini 4 unsealed hot tail, respects latched/loop/estimate guards, and keeps cache-ledger balanced", async () => {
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
            minSavingsTokens: 20_000,
            minCooldownTurns: 8,
            idleColdMinutes: 0,
            snipEnabled: false,
        });

        // Fail-closed guards: endedWithLoopFrames, estimate-only, intervening unk:1, missing settledHotTailAnchor, and latched/unlatched overhead
        const baseLedgerMeta = {
            lastModel: "gemini-4-neon-xhigh",
            cacheLedger: { v: 1, lastKnownModel: "gemini-4-neon-xhigh", lines: [{ seq: 1, at: 1000, input: 50 * 2048 + 1900, cached: 50 * 2048, model: "gemini-4-neon-xhigh" }] },
        };
        const baseSettledAnchor = { tailMessageId: "m_tail", trailingOverheadTokens: 0, model: "gemini-4-neon-xhigh", ledgerSeq: 1 };
        assert.equal(
            resolveSessionPruneContext({
                sessionMetadata: baseLedgerMeta,
                sessionStats: { lastInputTokens: 50 * 2048 + 1900, lastInputTokensSource: "usage", lastInputTokensModel: "gemini-4-neon-xhigh" },
                sessionTransient: { lastPreparedModel: "gemini-4-neon-xhigh", settledBody: { endedWithLoopFrames: true }, settledHotTailAnchor: baseSettledAnchor },
                bpLedger: { lastModel: "gemini-4-neon-xhigh" },
                model: "gemini-4-neon-xhigh",
                internalRebuild: false,
                tokenCountSource: "usage",
                preTurnRewriteHandled: false,
            }).hotTailAnchorTokens,
            undefined,
        );
        // Intervening unk:1 trailing line must NOT fall back to an older measured line
        assert.equal(
            resolveSessionPruneContext({
                sessionMetadata: {
                    lastModel: "gemini-4-neon-xhigh",
                    cacheLedger: {
                        v: 1,
                        lastKnownModel: "gemini-4-neon-xhigh",
                        lines: [
                            { seq: 1, at: 1000, input: 50 * 2048 + 1900, cached: 50 * 2048, model: "gemini-4-neon-xhigh" },
                            { seq: 2, at: 2000, input: 50 * 2048 + 2000, cached: 0, model: "gemini-4-neon-xhigh", unk: 1 },
                        ],
                    },
                },
                sessionStats: { lastInputTokens: 50 * 2048 + 1900, lastInputTokensSource: "usage", lastInputTokensModel: "gemini-4-neon-xhigh" },
                sessionTransient: { lastPreparedModel: "gemini-4-neon-xhigh", settledHotTailAnchor: baseSettledAnchor },
                bpLedger: { lastModel: "gemini-4-neon-xhigh" },
                model: "gemini-4-neon-xhigh",
                internalRebuild: false,
                tokenCountSource: "usage",
                preTurnRewriteHandled: false,
            }).hotTailAnchorTokens,
            undefined,
            "trailing unk:1 line must fail closed instead of reusing older measured line",
        );
        // Non-latched anchor-turn tail text (e.g. sysNotes/unlatched nudge) is preserved in settledHotTailAnchor.trailingOverheadTokens
        const pendingSlot: { pendingHotTailAnchor?: { tailMessageId: string; trailingOverheadTokens: number; model?: string } } = {};
        stampPendingHotTailAnchor(pendingSlot, {
            egressMessages: [makeUserMsg("m_tail", "ok")],
            tailTexts: [makeText("unlatched-sysnote", 1_600)],
            model: "gemini-4-neon-xhigh",
        });
        assert.ok((pendingSlot.pendingHotTailAnchor?.trailingOverheadTokens ?? 0) > 900);
        const withUnlatchedCtx = resolveSessionPruneContext({
            sessionMetadata: baseLedgerMeta,
            sessionStats: { lastInputTokens: 50 * 2048 + 1900, lastInputTokensSource: "usage", lastInputTokensModel: "gemini-4-neon-xhigh" },
            sessionTransient: {
                lastPreparedModel: "gemini-4-neon-xhigh",
                settledHotTailAnchor: { ...pendingSlot.pendingHotTailAnchor!, ledgerSeq: 1 },
            },
            bpLedger: { lastModel: "gemini-4-neon-xhigh" },
            model: "gemini-4-neon-xhigh",
            internalRebuild: false,
            tokenCountSource: "usage",
            preTurnRewriteHandled: false,
        });
        assert.ok(withUnlatchedCtx.hotTailTrailingOverheadTokens > 900, "anchor-turn non-latched tail overhead must carry into Turn 2");
        assert.equal(
            resolveSessionPruneContext({
                sessionMetadata: { lastModel: "gemini-4-neon-xhigh" },
                sessionStats: { lastInputTokens: 50 * 2048 + 1900, lastInputTokensSource: "estimate" },
                sessionTransient: { lastPreparedModel: "gemini-4-neon-xhigh", settledHotTailAnchor: baseSettledAnchor },
                bpLedger: { lastModel: "gemini-4-neon-xhigh" },
                model: "gemini-4-neon-xhigh",
                internalRebuild: false,
                tokenCountSource: "estimate",
                preTurnRewriteHandled: false,
            }).hotTailAnchorTokens,
            undefined,
        );
        const latchedMediaCtx = resolveSessionPruneContext({
            sessionMetadata: baseLedgerMeta,
            sessionStats: { lastInputTokens: 50 * 2048 + 1900, lastInputTokensSource: "usage", lastInputTokensModel: "gemini-4-neon-xhigh" },
            sessionTransient: { lastPreparedModel: "gemini-4-neon-xhigh", settledHotTailAnchor: baseSettledAnchor },
            bpLedger: { lastModel: "gemini-4-neon-xhigh" },
            model: "gemini-4-neon-xhigh",
            internalRebuild: false,
            tokenCountSource: "usage",
            preTurnRewriteHandled: false,
            latchedEntries: [{ imageBase64: "AAAA", text: "latched" }],
        });
        assert.ok(latchedMediaCtx.hotTailTrailingOverheadTokens >= 2048, "latched media tail must consume entire unsealed budget");

        const sealedFile = "Showing lines 1-100 of 100\n" + makeText("sealed-src", 9_000);
        const hotFile = "Showing lines 1-30 of 30\n" + makeText("hot-src", 700);
        const baseTurn1: GoogleContent[] = [
            { role: "user", parts: [{ text: "start " + makeText("prefix-pad", 9_000) }] },
            { role: "model", parts: [{ functionCall: { id: "cs1", name: "read_file", args: { Path: "src/sealed.ts", StartLine: 1, EndLine: 100 } } }] },
            { role: "user", parts: [{ functionResponse: { id: "cs1", name: "read_file", response: { output: sealedFile } } }] },
            { role: "model", parts: [{ functionCall: { id: "cs2", name: "read_file", args: { Path: "src/sealed.ts", StartLine: 1, EndLine: 100 } } }] },
            { role: "user", parts: [{ functionResponse: { id: "cs2", name: "read_file", response: { output: sealedFile } } }] },
            { role: "model", parts: [{ text: makeText("sealed-summary", 8_000) }] },
            { role: "user", parts: [{ text: "check hot" }] },
            { role: "model", parts: [{ functionCall: { id: "ch1", name: "read_file", args: { Path: "src/hot.ts", StartLine: 1, EndLine: 30 } } }] },
            { role: "user", parts: [{ functionResponse: { id: "ch1", name: "read_file", response: { output: hotFile } } }] },
            { role: "model", parts: [{ functionCall: { id: "ch2", name: "read_file", args: { Path: "src/hot.ts", StartLine: 1, EndLine: 30 } } }] },
            { role: "user", parts: [{ functionResponse: { id: "ch2", name: "read_file", response: { output: hotFile } } }] },
        ];
        // Turn 2 genuinely APPENDS model "ok" + user "next" after Turn 1's exact tail message (ch2 result)
        const contents: GoogleContent[] = [
            ...baseTurn1,
            { role: "model", parts: [{ text: "ok" }] },
            { role: "user", parts: [{ text: "next" }] },
        ];

        // Regression 1: replacing a 1,800-tok Turn-1 trailing message on Turn 2 MUST fail closed (never walk back into sealed block!)
        const sReplaced = createSession("wave4-hot-tail-replaced-tail");
        sReplaced.metadata.lastModel = "gemini-4-neon-xhigh";
        const repTurn1: GoogleContent[] = [
            ...baseTurn1,
            { role: "model", parts: [{ text: "ok" }] },
            { role: "user", parts: [{ text: makeText("big-1800-tok-tail", 3_600) }] },
        ];
        const prepRep1 = await prepareGoogle(
            { contents: repTurn1 },
            opts,
            createCore(),
            kernelConfig,
            resolvePrompts(),
            { toolPrompts: {}, promptSections: {}, nudgeSections: {} } as never,
            () => {},
            sReplaced,
            false,
            limit,
            "gemini-4-neon-xhigh",
            true,
            false,
            "http://127.0.0.1:19997",
            reqStub,
        );
        const repAnchor = 50 * 2048 + 1800;
        sReplaced.stats.lastInputTokens = repAnchor;
        sReplaced.stats.lastInputTokensSource = "usage";
        sReplaced.stats.lastInputTokensModel = "gemini-4-neon-xhigh";
        noteForwardedBody(sReplaced, String(prepRep1.body), repTurn1.length);
        settleUsageReport(sReplaced, { total: repAnchor, reportedCached: 50 * 2048, output: 10, protocol: "google", upstream: "http://127.0.0.1:19997" });
        // Turn 2 replaces the 1,800-tok tail with "edited" -> Turn 1's tailMessageId is absent -> MUST NOT touch ch1!
        const repTurn2: GoogleContent[] = [
            ...baseTurn1,
            { role: "model", parts: [{ text: "ok" }] },
            { role: "user", parts: [{ text: "edited" }] },
        ];
        await prepareGoogle(
            { contents: repTurn2 },
            opts,
            createCore(),
            kernelConfig,
            resolvePrompts(),
            { toolPrompts: {}, promptSections: {}, nudgeSections: {} } as never,
            () => {},
            sReplaced,
            false,
            limit,
            "gemini-4-neon-xhigh",
            true,
            false,
            "http://127.0.0.1:19997",
            reqStub,
        );
        assert.equal((sReplaced.metadata.batchPrune as { commits?: number } | undefined)?.commits ?? 0, 0, "replaced tail must fail closed without crossing sealed boundary");

        // Regression 2: intervening unk:1 settle clears settledHotTailAnchor so next turn fails closed
        const sUnk = createSession("wave4-hot-tail-unk-line");
        sUnk.metadata.lastModel = "gemini-4-neon-xhigh";
        const prepUnk1 = await prepareGoogle(
            { contents: baseTurn1 },
            opts,
            createCore(),
            kernelConfig,
            resolvePrompts(),
            { toolPrompts: {}, promptSections: {}, nudgeSections: {} } as never,
            () => {},
            sUnk,
            false,
            limit,
            "gemini-4-neon-xhigh",
            true,
            false,
            "http://127.0.0.1:19997",
            reqStub,
        );
        noteForwardedBody(sUnk, String(prepUnk1.body), baseTurn1.length);
        settleUsageReport(sUnk, { total: 50 * 2048 + 1950, reportedCached: null, output: 10, protocol: "google", upstream: "http://127.0.0.1:19997" });
        assert.equal(sUnk.transient?.settledHotTailAnchor, undefined, "unk:1 settle must clear settledHotTailAnchor");

        // Live append Turn 1 -> Turn 2 e2e: Turn 1 settles with exact tailMessageId, Turn 2 appends after it and cleans hot-tail ch1
        const s = createSession("wave4-hot-tail-e2e");
        s.metadata.lastModel = "gemini-4-neon-xhigh";
        const prep1 = await prepareGoogle(
            { contents: baseTurn1 },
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
        assert.ok(s.transient?.pendingHotTailAnchor?.tailMessageId, "Turn 1 must stamp pendingHotTailAnchor");

        const anchorTotal = 50 * 2048 + 1950;
        s.stats.lastInputTokens = anchorTotal;
        s.stats.lastInputTokensSource = "usage";
        s.stats.lastInputTokensModel = "gemini-4-neon-xhigh";
        noteForwardedBody(s, String(prep1.body), baseTurn1.length);
        settleUsageReport(s, { total: anchorTotal, reportedCached: 50 * 2048, output: 20, protocol: "google", upstream: "http://127.0.0.1:19997" });
        assert.ok(s.transient?.settledHotTailAnchor?.ledgerSeq === 1, "settle must promote settledHotTailAnchor with 1:1 ledgerSeq");

        const prep2 = await prepareGoogle(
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
        const bpMeta = s.metadata.batchPrune as { commits: number; hotTailSweeps?: number; hotTailSavedTokens?: number };
        assert.equal(bpMeta.commits, 1);
        assert.equal(bpMeta.hotTailSweeps, 1);
        assert.ok((bpMeta.hotTailSavedTokens ?? 0) > 0);
        assert.ok(logs.some((l) => l.includes("gate=hot-tail-unsealed") && l.includes("hotTail=1/") && l.includes("unsealed=1950")));

        const outContents = (prep2.parsedBody as GoogleRequestBody).contents ?? [];
        assert.ok(JSON.stringify(outContents[2]).includes("sealed-src"));
        assert.ok(JSON.stringify(outContents[8]).includes("[acp-pruned:"));

        maybeRunInvariantJudge({
            parsed: prep2.parsedBody as Record<string, unknown>,
            originalMessages: prep2.judgeBaseline ?? prep2.originalMessages,
            body: prep2.body,
            protocol: "google",
            sessionId: s.id,
            storedCcrRefs: activeCcrStoredRefs(s.contentStore),
            sanctionedRewrittenIds: new Set([
                ...(activeSanctionedRewriteIds(s.metadata) ?? []),
                ...(prep2.sanctionedRewrittenIds ?? []),
            ]),
        });
        assert.ok(verdicts.length >= 1 && verdicts.every((v) => v.ok), `judge violations: ${JSON.stringify(verdicts)}`);

        noteForwardedBody(s, String(prep2.body), contents.length);
        settleUsageReport(s, { total: anchorTotal - 150, reportedCached: 50 * 2048, output: 25, protocol: "google", upstream: "http://127.0.0.1:19997" });
        const rep = buildSessionCacheReport(s);
        assert.equal(rep.totals.balanced, true);
        assert.equal(rep.seam.suspects, 0);
        assert.equal(rep.tailGranularity.count, 1);
        assert.equal(rep.freeWindowPrune?.hotTailSweeps, 1);
        assert.match(handleAcpCache(s).text, /free-window prune: hot-tail 1x/);
    } finally {
        _setInvariantJudgeForTest(false);
        _resetSessionsForTest();
    }
});
