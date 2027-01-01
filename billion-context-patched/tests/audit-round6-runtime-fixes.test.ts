import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import type http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
    assignRefs,
    createCore,
    defaultConfig,
    emptyRefMap,
    resolvePrompts,
    storeOriginal,
    type Config,
    type CoreMessage,
} from "acp-kernel";
import { coreToGoogle, type BiliMessage } from "acp-kernel/wire";
import {
    _resetAffinityPersistForTest,
    flushPrefixAffinity,
    forgetAffinitySessions,
    hydratePrefixAffinity,
} from "../src/affinity-persist.ts";
import {
    applyBatchPrunePass,
    createBatchPruneLedger,
} from "../src/batch-prune.ts";
import {
    currentContextObservation,
    getCacheLedger,
    noteForwardedBody,
    settleUsageReport,
} from "../src/cache-ledger.ts";
import { applyCompressSettings } from "../src/compress-settings.ts";
import { parseCompressInput, withMarkerIntegrityNote } from "../src/compress-tool.ts";
import { loadOptions, parseCompressSettings, type ProxyOptions } from "../src/config.ts";
import { _setInvariantJudgeForTest, type JudgeVerdict } from "../src/invariant-judge.ts";
import {
    runCompressLoop,
    type CompressLoopAdapter,
    type LoopCtx,
    type ParsedStreamEvent,
} from "../src/loop/core.ts";
import { isNudgeEchoText } from "../src/marker/anchors.ts";
import { _resetStoreForTest } from "../src/persist.ts";
import { PrefixAffinityResolver, prefixAffinity } from "../src/prefix-affinity.ts";
import { prepareGoogle } from "../src/server/prepare-google.ts";
import { _resetSessionsForTest, createSession, getSession } from "../src/session.ts";
import { adoptContentStore, contentStoreOf, storeEffectiveCcr } from "../src/ccr-store.ts";
import { applyRanges, type RewriteCtx } from "../src/stream.ts";
import {
    _resetTtlCalibrationForTest,
    getTtlStatus,
    recordTtlObservation,
} from "../src/ttl-calibration.ts";
import { rmrf } from "./tmp-rm.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function makeText(tag: string, chars: number): string {
    const unit = `${tag}: payload line with diagnostics and metrics 0123456789\n`;
    return unit.repeat(Math.max(1, Math.ceil(chars / unit.length))).slice(0, chars);
}

function emptyStream(): ReadableStream<Uint8Array> {
    return new ReadableStream({ start(c) { c.close(); } });
}

function makeFakeLoopAdapter(rounds: ParsedStreamEvent[][]): {
    adapter: CompressLoopAdapter;
    builtRequests: Array<{ roundIdx: number; msgs: CoreMessage[] }>;
} {
    let parseIdx = 0;
    const builtRequests: Array<{ roundIdx: number; msgs: CoreMessage[] }> = [];
    const adapter: CompressLoopAdapter = {
        buildRequest(coreMessages, _systemPrompt, requestBody) {
            builtRequests.push({ roundIdx: builtRequests.length + 1, msgs: coreMessages.map((m) => ({ ...m })) });
            return { ...requestBody, _round: builtRequests.length };
        },
        async *parseStream(_upstream, _round) {
            const events = rounds[parseIdx++] ?? [];
            for (const ev of events) yield ev;
        },
        emitText: (delta) => Buffer.from(`TEXT:${delta}\n`),
        emitToolCall: (call) => Buffer.from(`TC:${call.name}:${call.callId}\n`),
        emitMarker: (toolName, result) => Buffer.from(`MARKER:${toolName}:${result}\n`),
        emitCompletion: () => Buffer.from("DONE\n"),
        emitError: (msg) => Buffer.from(`ERR:${msg}\n`),
    };
    return { adapter, builtRequests };
}

test("Fix 1: deferInLoopFoldRefresh keeps warm pre-fold prefix on Round 2 and preserves cache-ledger fold attribution until next client turn", async () => {
    const parsedCfg = parseCompressSettings({ deferInLoopFoldRefresh: true });
    assert.equal(parsedCfg?.deferInLoopFoldRefresh, true);
    assert.equal(parseCompressSettings({ deferInLoopFoldRefresh: "yes" as unknown as boolean }), undefined);

    const cfgPath = path.join(REPO_ROOT, "bili-antigravity.json");
    const repoCfg = JSON.parse(readFileSync(cfgPath, "utf8")) as {
        compress: { batchPrune: Record<string, unknown> };
        providers: Record<string, { compress: Record<string, unknown> }>;
    };
    const googleCompress = repoCfg.providers["https://daily-cloudcode-pa.googleapis.com"]?.compress;
    assert.equal(googleCompress?.deferInLoopFoldRefresh, true);
    assert.equal(repoCfg.compress.batchPrune.snipYieldToCompress, true);
    assert.equal(repoCfg.compress.batchPrune.snipKeepRecentMessages, 14);

    const core = createCore();
    const limit = 524_288;
    const cfg = defaultConfig(limit);
    const session = createSession("fix1-defer-fold-refresh");
    const baseMsgs: CoreMessage[] = [];
    for (let i = 1; i <= 12; i++) {
        baseMsgs.push({
            id: `msg_${i}`,
            role: i % 2 === 1 ? "user" : "assistant",
            contentType: "text",
            text: makeText(`turn-${i}`, 2_400),
        });
    }
    const assigned = assignRefs(baseMsgs, { existing: emptyRefMap(), nextIndex: 1 });
    session.state.messageRefs = assigned.map;
    session.stats.lastInputTokens = 210_000;
    session.stats.lastInputTokensSource = "usage";

    const rounds: ParsedStreamEvent[][] = [
        [
            { kind: "usage", inputTokens: 210_000, cachedTokens: 205_000, outputTokens: 200 },
            {
                kind: "tool_call",
                callId: "c1",
                name: "compress",
                arguments: JSON.stringify({
                    content: "m00001–m00006 Early exploration\nSummary of early exploration turns with exact paths src/loop/core.ts:1926 and metrics.",
                }),
            },
            { kind: "done", finishReason: "tool_calls" },
        ],
        [
            // Round 2 runs with pre-fold warm view (99% cache hit)
            { kind: "usage", inputTokens: 212_000, cachedTokens: 210_000, outputTokens: 120 },
            { kind: "text", delta: "Proceeding with implementation." },
            { kind: "done", finishReason: "stop" },
        ],
    ];
    const { adapter, builtRequests } = makeFakeLoopAdapter(rounds);

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(emptyStream(), { status: 200 })) as typeof fetch;
    let refreshCalls = 0;
    const logs: string[] = [];
    try {
        const ctx: LoopCtx = {
            core,
            config: cfg,
            messages: baseMsgs,
            compressMessages: baseMsgs,
            session,
            log: (m) => logs.push(m),
            protocol: "google",
            upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com",
            deferInLoopFoldRefresh: true,
            refreshFolded: async (cur) => {
                refreshCalls += 1;
                return cur.slice(-3);
            },
        };
        const outChunks: string[] = [];
        for await (const chunk of runCompressLoop(
            emptyStream(),
            ctx,
            { contents: [] },
            { url: "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent", headers: {} },
            adapter,
            "sys",
        )) {
            outChunks.push(chunk.toString("utf8"));
        }

        assert.equal(refreshCalls, 0, "deferInLoopFoldRefresh must skip Round-2 refreshFolded when pre-fold has safe headroom");
        assert.equal(builtRequests.length, 1, "Round 2 request must be built");
        assert.ok(
            builtRequests[0]!.msgs.some((m) => m.id === "msg_1"),
            "Round 2 must retain pre-fold warm prefix messages",
        );
        assert.equal(session.stats.pendingFoldPrune, true, "pendingFoldPrune must survive for the next client turn");
        assert.equal(session.stats.pendingFoldUsage, true, "pendingFoldUsage must NOT be consumed by pre-fold Round 2");
        assert.ok(session.stats.compressCreditTokens > 0, "compressCreditTokens must remain armed until fold materializes");
        assert.ok(logs.some((l) => l.includes("deferring fold materialization to next turn")), "must log deferral reason");

        // Verify cache-ledger fold stayed unretired across Round 2's warm hit (0 requestsAfter, hPct still null)
        // AND persistentBaseline restore preserved the netted post-fold lastInputTokens!
        assert.equal(
            session.stats.lastInputTokens,
            210_000 - session.stats.compressCreditTokens,
            "persistentBaseline restore must deduct deferred compressCreditTokens instead of overwriting back to pre-fold baseline",
        );
        assert.equal(currentContextObservation(session)?.tokens, session.stats.lastInputTokens);
        assert.equal(currentContextObservation(session)?.source, "estimate", "the deferred credit adjusts a real usage report");
        const led = getCacheLedger(session);
        assert.equal(led.folds.length, 1, "fold must be recorded in cache-ledger");
        assert.equal(led.folds[0]!.retired, undefined, "Round 2 pre-fold warm hit must NOT prematurely retire pending fold");
        assert.equal(led.folds[0]!.requestsAfter, 0, "Round 2 pre-fold warm hit must NOT accrue requestsAfter for unmaterialized fold");
        assert.equal(led.folds[0]!.hPct, null, "Round 2 pre-fold warm hit must NOT stamp hPct on unmaterialized fold");

        settleUsageReport(session, {
            total: 120_000,
            reportedCached: 18_400,
            output: 100,
            protocol: "google",
            upstream: "https://daily-cloudcode-pa.googleapis.com",
        });
        const materializedLine = led.lines[led.lines.length - 1]!;
        assert.equal(materializedLine.foldSeq, led.folds[0]!.seq, "next client turn must claim the deferred fold cleanly");
        assert.equal(led.agg.seamSuspects, 0, "materialized deferred fold must NOT trigger false cache-seam");
    } finally {
        globalThis.fetch = origFetch;
    }

    // Safety guard: when pre-fold is near window (>=92% or <32K headroom), MUST refresh immediately!
    const nearFullSession = createSession("fix1-near-full-must-refresh");
    nearFullSession.state.messageRefs = assigned.map;
    nearFullSession.stats.lastInputTokens = 498_000;
    nearFullSession.stats.lastInputTokensSource = "usage";
    const roundsFull: ParsedStreamEvent[][] = [
        [
            { kind: "usage", inputTokens: 498_000, cachedTokens: 490_000, outputTokens: 150 },
            {
                kind: "tool_call",
                callId: "c2",
                name: "compress",
                arguments: JSON.stringify({
                    content: "m00001–m00006 Near-window fold\nSummary of early turns with exact paths src/loop/core.ts:1926.",
                }),
            },
            { kind: "done", finishReason: "tool_calls" },
        ],
        [
            { kind: "usage", inputTokens: 200_000, cachedTokens: 18_400, outputTokens: 100 },
            { kind: "text", delta: "Done." },
            { kind: "done", finishReason: "stop" },
        ],
    ];
    const { adapter: adapterFull } = makeFakeLoopAdapter(roundsFull);
    globalThis.fetch = (async () => new Response(emptyStream(), { status: 200 })) as typeof fetch;
    let nearFullRefreshCalls = 0;
    try {
        const ctxFull: LoopCtx = {
            core,
            config: cfg,
            messages: baseMsgs,
            compressMessages: baseMsgs,
            session: nearFullSession,
            log: () => {},
            protocol: "google",
            deferInLoopFoldRefresh: true,
            refreshFolded: async (cur) => {
                nearFullRefreshCalls += 1;
                return cur.slice(-3);
            },
        };
        for await (const _chunk of runCompressLoop(
            emptyStream(),
            ctxFull,
            { contents: [] },
            { url: "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent", headers: {} },
            adapterFull,
            "sys",
        )) {
            // drain
        }
        assert.equal(nearFullRefreshCalls, 1, "near-window pre-fold (>=92%) must refresh immediately to avoid overflow");
    } finally {
        globalThis.fetch = origFetch;
    }

    // Two-step acp_status (Round 1) -> compress (Round 2) -> final reply (Round 3):
    // must still defer fold materialization to the next client turn instead of paying
    // a double full cache miss (Round 3 ephemeral wire + next client turn Round 1).
    const r2Session = createSession("fix1-defer-round2-after-acp-status");
    r2Session.state.messageRefs = assigned.map;
    r2Session.stats.lastInputTokens = 210_000;
    r2Session.stats.lastInputTokensSource = "usage";
    const roundsAfterStatus: ParsedStreamEvent[][] = [
        [
            { kind: "usage", inputTokens: 210_000, cachedTokens: 205_000, outputTokens: 80 },
            { kind: "tool_call", callId: "st1", name: "acp_status", arguments: "{}" },
            { kind: "done", finishReason: "tool_calls" },
        ],
        [
            { kind: "usage", inputTokens: 214_000, cachedTokens: 210_000, outputTokens: 200 },
            {
                kind: "tool_call",
                callId: "c_r2",
                name: "compress",
                arguments: JSON.stringify({
                    content: "m00001–m00006 Early exploration\nSummary of early exploration turns with exact paths src/loop/core.ts:1970.",
                }),
            },
            { kind: "done", finishReason: "tool_calls" },
        ],
        [
            { kind: "usage", inputTokens: 216_000, cachedTokens: 214_000, outputTokens: 120 },
            { kind: "text", delta: "Proceeding after two-step compress." },
            { kind: "done", finishReason: "stop" },
        ],
    ];
    const { adapter: adapterR2, builtRequests: builtR2 } = makeFakeLoopAdapter(roundsAfterStatus);
    globalThis.fetch = (async () => new Response(emptyStream(), { status: 200 })) as typeof fetch;
    let r2RefreshCalls = 0;
    const r2Logs: string[] = [];
    try {
        const ctxR2: LoopCtx = {
            core,
            config: cfg,
            messages: baseMsgs,
            compressMessages: baseMsgs,
            session: r2Session,
            log: (m) => r2Logs.push(m),
            protocol: "google",
            upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com",
            deferInLoopFoldRefresh: true,
            refreshFolded: async (cur) => {
                r2RefreshCalls += 1;
                return cur.slice(-3);
            },
        };
        for await (const _chunk of runCompressLoop(
            emptyStream(),
            ctxR2,
            { contents: [] },
            { url: "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent", headers: {} },
            adapterR2,
            "sys",
        )) {
            // drain
        }
        assert.equal(r2RefreshCalls, 0, "Round-2 compress after Round-1 acp_status must defer fold refresh when headroom is safe");
        assert.equal(builtR2.length, 2, "Round 2 and Round 3 requests must both be built");
        assert.ok(builtR2[1]!.msgs.some((m) => m.id === "msg_1"), "Round 3 must retain warm pre-fold prefix messages");
        assert.equal(r2Session.stats.pendingFoldUsage, true, "pendingFoldUsage must survive Round 3 until next client turn");
        assert.equal(r2Session.stats.pendingFoldPrune, true, "pendingFoldPrune must survive Round 3 until next client turn");
        assert.ok(r2Logs.some((l) => l.includes("round 2: deferring fold materialization to next turn")), "must log Round-2 deferral");
        const ledR2 = getCacheLedger(r2Session);
        assert.equal(ledR2.folds.length, 1);
        assert.equal(ledR2.folds[0]!.retired, undefined, "Round 3 warm hit must NOT prematurely retire deferred Round-2 fold");
        assert.equal(ledR2.folds[0]!.requestsAfter, 0);
        assert.equal(ledR2.folds[0]!.hPct, null);
    } finally {
        globalThis.fetch = origFetch;
    }

    // Safety guard on Round 2+: if Round 2 usage itself crosses >=92% (even though Round 1 was <92%),
    // latestRoundInputTokens must prevent deferral and refresh immediately.
    const r2FullSession = createSession("fix1-round2-near-full-must-refresh");
    r2FullSession.state.messageRefs = assigned.map;
    r2FullSession.stats.lastInputTokens = 450_000;
    r2FullSession.stats.lastInputTokensSource = "usage";
    const roundsR2Full: ParsedStreamEvent[][] = [
        [
            { kind: "usage", inputTokens: 450_000, cachedTokens: 445_000, outputTokens: 80 },
            { kind: "tool_call", callId: "st2", name: "acp_status", arguments: "{}" },
            { kind: "done", finishReason: "tool_calls" },
        ],
        [
            { kind: "usage", inputTokens: 495_000, cachedTokens: 450_000, outputTokens: 150 },
            {
                kind: "tool_call",
                callId: "c_r2_full",
                name: "compress",
                arguments: JSON.stringify({
                    content: "m00001–m00006 Near-full Round 2\nSummary of early turns with exact paths src/loop/core.ts:1970 for headroom guard.",
                }),
            },
            { kind: "done", finishReason: "tool_calls" },
        ],
        [
            { kind: "usage", inputTokens: 200_000, cachedTokens: 18_400, outputTokens: 100 },
            { kind: "text", delta: "Done." },
            { kind: "done", finishReason: "stop" },
        ],
    ];
    const { adapter: adapterR2Full } = makeFakeLoopAdapter(roundsR2Full);
    globalThis.fetch = (async () => new Response(emptyStream(), { status: 200 })) as typeof fetch;
    let r2FullRefreshCalls = 0;
    try {
        const ctxR2Full: LoopCtx = {
            core,
            config: cfg,
            messages: baseMsgs,
            compressMessages: baseMsgs,
            session: r2FullSession,
            log: () => {},
            protocol: "google",
            deferInLoopFoldRefresh: true,
            refreshFolded: async (cur) => {
                r2FullRefreshCalls += 1;
                return cur.slice(-3);
            },
        };
        for await (const _chunk of runCompressLoop(
            emptyStream(),
            ctxR2Full,
            { contents: [] },
            { url: "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent", headers: {} },
            adapterR2Full,
            "sys",
        )) {
            // drain
        }
        assert.equal(r2FullRefreshCalls, 1, "Round-2 usage >=92% must refresh immediately using latestRoundInputTokens");
    } finally {
        globalThis.fetch = origFetch;
    }

    // Safety guard for previously deferred fold: if Round 1 deferred compress, and Round 2
    // pushes usage >=92% (e.g. large retrieval/status), forceDeferredFoldMaterialize must
    // materialize the deferred fold before Round 3.
    const r1DeferR2FullSession = createSession("fix1-r1-defer-r2-full-force-materialize");
    r1DeferR2FullSession.state.messageRefs = assigned.map;
    r1DeferR2FullSession.stats.lastInputTokens = 210_000;
    r1DeferR2FullSession.stats.lastInputTokensSource = "usage";
    const roundsDeferThenFull: ParsedStreamEvent[][] = [
        [
            { kind: "usage", inputTokens: 210_000, cachedTokens: 205_000, outputTokens: 120 },
            {
                kind: "tool_call",
                callId: "c_r1_def",
                name: "compress",
                arguments: JSON.stringify({
                    content: "m00001–m00006 Early turns\nSummary of early turns with exact paths src/loop/core.ts:1970 before retrieval spike.",
                }),
            },
            { kind: "done", finishReason: "tool_calls" },
        ],
        [
            { kind: "usage", inputTokens: 496_000, cachedTokens: 210_000, outputTokens: 80 },
            { kind: "tool_call", callId: "st3", name: "acp_status", arguments: "{}" },
            { kind: "done", finishReason: "tool_calls" },
        ],
        [
            { kind: "usage", inputTokens: 200_000, cachedTokens: 18_400, outputTokens: 100 },
            { kind: "text", delta: "Done after forced materialization." },
            { kind: "done", finishReason: "stop" },
        ],
    ];
    const { adapter: adapterDeferFull } = makeFakeLoopAdapter(roundsDeferThenFull);
    globalThis.fetch = (async () => new Response(emptyStream(), { status: 200 })) as typeof fetch;
    let forceMatCalls = 0;
    try {
        const ctxForce: LoopCtx = {
            core,
            config: cfg,
            messages: baseMsgs,
            compressMessages: baseMsgs,
            session: r1DeferR2FullSession,
            log: () => {},
            protocol: "google",
            deferInLoopFoldRefresh: true,
            refreshFolded: async (cur) => {
                forceMatCalls += 1;
                return cur.slice(-3);
            },
        };
        for await (const _chunk of runCompressLoop(
            emptyStream(),
            ctxForce,
            { contents: [] },
            { url: "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent", headers: {} },
            adapterDeferFull,
            "sys",
        )) {
            // drain
        }
        assert.equal(forceMatCalls, 1, "previously deferred fold must materialize when a later loop round crosses >=92%");
    } finally {
        globalThis.fetch = origFetch;
    }
});

test("Fix 2: prefix-affinity strips dead tailFrags on identified chains and GC forgetAffinitySessions prevents resurrection", async () => {
    const resolver = new PrefixAffinityResolver();
    const fakeFragA = "a".repeat(64);
    const fakeFragB = "b".repeat(64);
    const itemHash = "c".repeat(64);
    const tailHash = "d".repeat(64);

    resolver.note("id-sess-1", 10, tailHash, [itemHash], true, undefined, undefined, undefined, [fakeFragA, fakeFragB]);
    resolver.note("anon-sess-1", 10, tailHash, [itemHash], false, undefined, undefined, undefined, [fakeFragA, fakeFragB]);
    const snap = resolver.exportSnapshot();
    const idSnap = snap.find((e) => e.sessionId === "id-sess-1");
    const anonSnap = snap.find((e) => e.sessionId === "anon-sess-1");
    assert.ok(idSnap, "identified entry present");
    assert.equal(idSnap!.tailFrags, undefined, "identified entry must drop dead tailFrags");
    assert.deepEqual(anonSnap?.tailFrags, [fakeFragA, fakeFragB], "anonymous entry must keep tailFrags");

    // Legacy snapshot carrying tailFrags on identified entry is stripped on import
    const legacy = new PrefixAffinityResolver();
    legacy.importSnapshot([
        { sessionId: "legacy-id", hv: 2, depth: 8, tailHash, itemHashes: [itemHash], lastSeen: Date.now(), identified: true, tailFrags: [fakeFragA] },
    ]);
    assert.equal(legacy.exportSnapshot()[0]!.tailFrags, undefined, "importSnapshot must strip legacy identified tailFrags");
    assert.equal(legacy.forgetSessions(["legacy-id", "missing-id"]), 1);
    assert.equal(legacy.exportSnapshot().length, 0);

    // End-to-end persistence: forgetAffinitySessions prevents mergeWithDisk from resurrecting deleted sessions
    const tmpDir = mkdtempSync(path.join(tmpdir(), "bili-fix2-aff-"));
    const prevStateDir = process.env.BILI_STATE_DIR;
    process.env.BILI_STATE_DIR = tmpDir;
    const clearAffinity = () => {
        for (const id of prefixAffinity.trackedSessionIds()) prefixAffinity.forget(id);
    };
    _resetAffinityPersistForTest();
    clearAffinity();
    try {
        prefixAffinity.note("keep-me", 5, tailHash, [itemHash], true);
        prefixAffinity.note("gc-purged", 5, tailHash, [itemHash], true);
        await flushPrefixAffinity();

        assert.equal(forgetAffinitySessions(["gc-purged"]), 1);
        await flushPrefixAffinity();

        clearAffinity();
        hydratePrefixAffinity();
        const remainingIds = prefixAffinity.trackedSessionIds();
        assert.deepEqual(remainingIds, ["keep-me"], "GC-forgotten session must not be resurrected from disk on merge");
    } finally {
        _resetAffinityPersistForTest();
        clearAffinity();
        if (prevStateDir === undefined) delete process.env.BILI_STATE_DIR;
        else process.env.BILI_STATE_DIR = prevStateDir;
        rmrf(tmpDir);
    }
});

test("Fix 3 & 4: emergency-snip yields to pending compress below hardCliff, bounds/GCs committed stubs, and loop pauses high-pressure retrieve storms", async () => {
    // Part A: snipYieldToCompress + liveRawIds GC + MAX_COMMITTED_ENTRIES cap
    const messages: BiliMessage[] = [
        { id: "u1", role: "user", contentType: "text", text: "analyze workspace" },
        { id: "tc1", role: "assistant", contentType: "tool-call", toolName: "run_command", toolCallId: "call_1", text: JSON.stringify({ CommandLine: "cat big.log" }) },
        { id: "tr1", role: "tool", contentType: "tool-result", toolName: "run_command", toolCallId: "call_1", text: makeText("biglog", 40_000) },
        { id: "a1", role: "assistant", contentType: "text", text: "checked" },
        { id: "u2", role: "user", contentType: "text", text: "continue" },
    ];
    const refByRawId: Record<string, string> = { tr1: "m00003" };
    const contentStore = { version: 1 as const, byHash: {}, byRef: {} };
    const baseCfg = {
        enabled: true,
        snipEnabled: true,
        snipTriggerRatio: 0.90,
        snipTargetRatio: 0.74,
        snipKeepRecentMessages: 2,
        snipMinToolTokens: 250,
        snipYieldToCompress: true,
        minSavingsTokens: 2_000,
    };

    // At 90.5% (< 92% hardCliff) with active compress nudge -> yields!
    const yielded = applyBatchPrunePass(messages, {
        config: baseCfg,
        ledger: createBatchPruneLedger(),
        contentStore,
        refByRawId,
        modelContextLimit: 100_000,
        currentTokens: 90_500,
        currentTokensReflectsReplay: true,
        cachedPrefixTokens: 90_500,
        deferSnipForPendingCompress: true,
    });
    assert.equal(yielded.snipCommittedCount, 0, "snip must yield below hardCliff when compress nudge is pending");
    assert.equal(yielded.gateReason, "awaiting-compress");

    // At 93% (>= 92% hardCliff) -> MUST still fire even when nudge is pending!
    const hardCliffFired = applyBatchPrunePass(messages, {
        config: baseCfg,
        ledger: createBatchPruneLedger(),
        contentStore,
        refByRawId,
        modelContextLimit: 100_000,
        currentTokens: 93_000,
        currentTokensReflectsReplay: true,
        cachedPrefixTokens: 93_000,
        deferSnipForPendingCompress: true,
    });
    assert.equal(hardCliffFired.snipCommittedCount, 1, "snip must fire at hardCliff even with pending compress nudge");
    assert.equal(hardCliffFired.gateReason, "emergency-snip");

    // Stale committed stubs absent from liveRawIds (>= 4 turns old) are GC'd, and >500 cap enforced even when committedNow===0
    const bloatedLedger = createBatchPruneLedger();
    bloatedLedger.turnCounter = 20;
    bloatedLedger.committed["stale_absent_msg"] = {
        kind: "emergency-snip",
        stubText: "[old stub]",
        savedTokens: 5_000,
        committedAtTurn: 5,
    };
    bloatedLedger.committed["tr1"] = {
        kind: "emergency-snip",
        stubText: "[live stub]",
        savedTokens: 5_000,
        committedAtTurn: 5,
    };
    for (let i = 0; i < 520; i++) {
        bloatedLedger.committed[`extra_${i}`] = {
            kind: "emergency-snip",
            stubText: "[extra]",
            savedTokens: 100,
            committedAtTurn: 19,
        };
    }
    const liveIds = new Set<string>(["u1", "tc1", "tr1", "a1", "u2", "k6", "k7", "k8", ...Array.from({ length: 520 }, (_, i) => `extra_${i}`)]);
    const pruned = applyBatchPrunePass(messages, {
        config: { ...baseCfg, snipEnabled: false },
        ledger: bloatedLedger,
        liveRawIds: liveIds,
    });
    assert.equal(pruned.ledger.committed["stale_absent_msg"], undefined, "absent stub >=4 turns old must be GC'd");
    assert.ok(Object.keys(pruned.ledger.committed).length <= 500, "committed entries must be capped at <= 500");

    // Part B: in-loop high-pressure acp_retrieve soft gate pauses 3rd retrieve round >= 90%
    const core = createCore();
    const limit = 100_000;
    const cfg = defaultConfig(limit);
    const loopSession = createSession("fix3-retrieve-pressure");
    storeEffectiveCcr(loopSession, { enabled: true });
    let cs = contentStoreOf(loopSession);
    for (const ref of ["m00001", "m00002", "m00003"]) {
        const text = makeText(ref, 4_000);
        cs = storeOriginal(cs, {
            ref,
            rawId: `raw_${ref}`,
            text,
            tokens: Math.ceil(text.length / 4),
            toolName: "run_command",
            kind: "command",
            head: `head ${ref}`,
        });
    }
    adoptContentStore(loopSession, cs);
    const loopRounds: ParsedStreamEvent[][] = [
        [
            { kind: "usage", inputTokens: 86_000, cachedTokens: 84_000, outputTokens: 50 },
            { kind: "tool_call", callId: "r1", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00001", lineStart: 1, lineEnd: 10 }) },
            { kind: "tool_call", callId: "r2", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00002", lineStart: 1, lineEnd: 10 }) },
            { kind: "done", finishReason: "tool_calls" },
        ],
        [
            { kind: "usage", inputTokens: 92_000, cachedTokens: 86_000, outputTokens: 50 },
            { kind: "tool_call", callId: "r3", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00003", lineStart: 1, lineEnd: 10 }) },
            { kind: "done", finishReason: "tool_calls" },
        ],
        [
            { kind: "usage", inputTokens: 92_500, cachedTokens: 91_000, outputTokens: 50 },
            { kind: "text", delta: "Stopping retrieve loop." },
            { kind: "done", finishReason: "stop" },
        ],
    ];
    const { adapter, builtRequests } = makeFakeLoopAdapter(loopRounds);
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(emptyStream(), { status: 200 })) as typeof fetch;
    const loopLogs: string[] = [];
    try {
        const ctx: LoopCtx = {
            core,
            config: cfg,
            messages: [{ id: "u1", role: "user", contentType: "text", text: "hi" }],
            session: loopSession,
            log: (m) => loopLogs.push(m),
            protocol: "google",
        };
        for await (const _chunk of runCompressLoop(
            emptyStream(),
            ctx,
            { contents: [] },
            { url: "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent", headers: {} },
            adapter,
            "sys",
        )) {
            // drain
        }
        assert.ok(loopLogs.some((l) => l.includes("blocked acp_retrieve under high context pressure")), "must log high-pressure retrieve pause");
        const round3Msgs = builtRequests[1]?.msgs ?? [];
        const pausedRes = round3Msgs.find((m) => m.contentType === "tool-result" && (m.text ?? "").includes("acp_retrieve PAUSED"));
        assert.ok(pausedRes, "round 3 must carry PAUSED tool result instead of inflating context further");
    } finally {
        globalThis.fetch = origFetch;
    }
});

test("Fix 5: ttl-calibration preserves cold upper-bound samples under heavy warm traffic and observes bs='tail' cold misses", () => {
    _resetTtlCalibrationForTest();
    try {
        const upstream = "https://daily-cloudcode-pa.googleapis.com";
        const model = "gemini-4-neon-xhigh";
        let ts = 1_700_000_000_000;
        // Record 3 cold misses around 600s, then flood 60 warm hits around 120s
        for (let i = 0; i < 3; i++) {
            assert.equal(recordTtlObservation({ upstream, model, gapMs: 600_000 + i * 10_000, outcome: "cold", ts: (ts += 1_000) }), true);
        }
        for (let i = 0; i < 60; i++) {
            assert.equal(recordTtlObservation({ upstream, model, gapMs: 120_000 + i * 1_000, outcome: "warm", ts: (ts += 1_000) }), true);
        }
        const st = getTtlStatus(upstream, model);
        assert.equal(st.coldSamples, 3, "high-frequency warm hits must NOT evict cold upper-bound samples");
        assert.equal(st.warmSamples, 32, "warm quota must be independently bounded at 32");
        assert.equal(st.source, "calibrated", "retained cold samples must keep TTL status calibrated");
        assert.ok(st.upperBoundSec !== null && st.upperBoundSec >= 600, "upper bound must survive warm flood");

        // Now verify observeTtlOutcome feeds bs='tail' unattributed cold misses into ttl-calibration
        _resetTtlCalibrationForTest();
        const s = createSession("fix5-tail-ttl");
        s.metadata.lastModel = "gemini-4-hydrogen-xhigh";
        const trailingTail = {
            systemInstruction: { parts: [{ text: makeText("sys-tail", 300) }] },
            generationConfig: { temperature: 0.2, maxOutputTokens: 8192 },
        };
        const body1 = JSON.stringify({
            contents: [{ role: "user", parts: [{ text: makeText("p1", 4000) }] }],
            ...trailingTail,
        });
        const body2 = JSON.stringify({
            contents: [
                { role: "user", parts: [{ text: makeText("p1", 4000) }] },
                { role: "model", parts: [{ text: "ok" }] },
                { role: "user", parts: [{ text: "next question" }] },
            ],
            ...trailingTail,
        });
        const realNow = Date.now;
        let nowMs = 1_700_100_000_000;
        Date.now = () => nowMs;
        try {
            noteForwardedBody(s, body1, 1);
            settleUsageReport(s, { total: 50_000, reportedCached: 48_000, output: 100, protocol: "google", upstream, model: "gemini-4-hydrogen-xhigh" });
            nowMs += 420_000; // 7m gap -> cache expired on growing tail turn (bs='tail')
            noteForwardedBody(s, body2, 3);
            settleUsageReport(s, { total: 52_000, reportedCached: 5_000, output: 100, protocol: "google", upstream, model: "gemini-4-hydrogen-xhigh" });
        } finally {
            Date.now = realNow;
        }
        const led = getCacheLedger(s);
        assert.equal(led.lines[1]!.bs, "tail", "growing Google turn must classify as bs='tail'");
        const hStatus = getTtlStatus(upstream, "gemini-4-hydrogen-xhigh");
        assert.equal(hStatus.coldSamples, 1, "unattributed bs='tail' cold miss >=60s must feed ttl-calibration");
    } finally {
        _resetTtlCalibrationForTest();
    }
});

test("observeTtlOutcome uses true send-time idle gap (sentAt - prev.at) so slow streaming turns never record false cold TTL samples", () => {
    _resetTtlCalibrationForTest();
    const upstream = "https://daily-cloudcode-pa.googleapis.com";
    const model = "gemini-4-hydrogen-xhigh";
    const s = createSession("fix-true-idle-gap-ttl");
    s.metadata.lastModel = model;
    const trailingTail = {
        systemInstruction: { parts: [{ text: makeText("sys-tail-idle", 300) }] },
        generationConfig: { temperature: 0.2, maxOutputTokens: 8192 },
    };
    const body1 = JSON.stringify({
        ...trailingTail,
        contents: [{ role: "user", parts: [{ text: makeText("p1-idle", 4000) }] }],
    });
    const body2 = JSON.stringify({
        ...trailingTail,
        contents: [
            { role: "user", parts: [{ text: makeText("p1-idle", 4000) }] },
            { role: "model", parts: [{ text: "ok-1" }] },
            { role: "user", parts: [{ text: "slow thinking turn" }] },
        ],
    });
    const body3 = JSON.stringify({
        ...trailingTail,
        contents: [
            { role: "user", parts: [{ text: makeText("p1-idle", 4000) }] },
            { role: "model", parts: [{ text: "ok-1" }] },
            { role: "user", parts: [{ text: "slow thinking turn" }] },
            { role: "model", parts: [{ text: "ok-2" }] },
            { role: "user", parts: [{ text: "after true 7m idle" }] },
        ],
    });
    const realNow = Date.now;
    let nowMs = 1_700_200_000_000;
    Date.now = () => nowMs;
    try {
        noteForwardedBody(s, body1, 1);
        settleUsageReport(s, { total: 50_000, reportedCached: 48_000, output: 100, protocol: "google", upstream, model });

        // Sent 140ms after turn 1 settled, then streamed for 11m (>10m default TTL) with >=2050 delta and 0 cached tokens
        nowMs += 140;
        noteForwardedBody(s, body2, 3);
        nowMs += 660_000;
        settleUsageReport(s, { total: 55_000, reportedCached: 0, output: 200, protocol: "google", upstream, model });

        const led = getCacheLedger(s);
        assert.equal(led.lines[1]?.prov, "side", "0.14s-idle slow stream miss must classify as side, not ttl");
        assert.equal(getTtlStatus(upstream, model).coldSamples, 0, "slow stream duration must not register as a cold TTL sample");

        // True 7m idle before sending turn 3 + 15s streaming duration -> records exact 420s gap (not 435s)
        nowMs += 420_000;
        noteForwardedBody(s, body3, 5);
        nowMs += 15_000;
        settleUsageReport(s, { total: 60_000, reportedCached: 0, output: 100, protocol: "google", upstream, model });

        const st = getTtlStatus(upstream, model);
        assert.equal(st.coldSamples, 1, "genuine 7m-idle miss must record 1 cold sample");
        assert.equal(st.upperBoundSec, 420, "recorded cold gap must equal send-time idle gap (420s), excluding 15s stream duration");
    } finally {
        Date.now = realNow;
        _resetTtlCalibrationForTest();
    }
});

test("Fix 6: compact marker-integrity anchor satisfies isNudgeEchoText and slim Google nudge; compress-audit logs cleanly without stray ']'", async () => {
    const compactSilent = withMarkerIntegrityNote("Nudge body", true, true);
    const compactNoSilent = withMarkerIntegrityNote("Nudge body", false, true);
    const fullSilent = withMarkerIntegrityNote("Nudge body", true, false);
    assert.ok(compactSilent.includes("[ACP marker integrity:"), "compact anchor must preserve marker-integrity prefix");
    assert.ok(compactSilent.length < fullSilent.length - 400, "compact anchor must save >400 chars over full note");
    assert.equal(isNudgeEchoText(compactSilent), true, "isNudgeEchoText must detect compact silent anchor");
    assert.equal(isNudgeEchoText(compactNoSilent), true, "isNudgeEchoText must detect compact non-silent anchor");

    // Verify prepareGoogle uses compact anchor when standing systemInstruction carries full rule
    _resetSessionsForTest();
    _resetStoreForTest();
    const limit = 20_000;
    const compress = {
        injectTool: true,
        injectNudge: true,
        outputHeadroomMaxPct: 0,
        maxContextLimit: "50%",
        emergencyThresholdPercent: "85%",
        nudgeMinUsage: "10%",
        nudgeGrowthTokens: 200,
        tierNudgeTokens: { t1: 200 },
        batchPrune: { enabled: false },
        ccr: { enabled: false },
    };
    const kernelConfig = applyCompressSettings(defaultConfig(limit), limit, compress) as Config;
    const opts = {
        ...loadOptions({}),
        upstream: "http://127.0.0.1:19998",
        compress,
        modelContextLimit: limit,
        kernelConfig,
    } as unknown as ProxyOptions;
    const s = getSession("fix6-compact-nudge-google");
    s.stats.requests = 1;
    s.stats.lastInputTokens = 12_000;
    s.stats.lastInputTokensSource = "usage";
    s.state.nudge.lastPerMessageNudgeTokens = 1_000;
    const contents: Array<{ role: string; parts: Array<{ text: string }> }> = [];
    for (let i = 0; i < 14; i++) {
        contents.push({ role: "user", parts: [{ text: makeText(`u-${i}`, 3_000) }] });
        contents.push({ role: "model", parts: [{ text: makeText(`a-${i}`, 3_000) }] });
    }
    contents.push({ role: "user", parts: [{ text: "next" }] });
    const prep = await prepareGoogle(
        { contents, systemInstruction: { parts: [{ text: "base sys" }] } },
        opts,
        createCore(),
        kernelConfig,
        resolvePrompts(),
        { toolPrompts: {}, promptSections: {}, nudgeSections: {} } as never,
        () => {},
        s,
        false,
        limit,
        "gemini-4-neon-xhigh",
        true,
        false,
        "http://127.0.0.1:19998",
        { headers: {} } as unknown as http.IncomingMessage,
    );
    const nudgeText = prep.pendingNudgeLatch?.text ?? "";
    assert.ok(nudgeText.includes("[ACP marker integrity:"), "slim Google nudge keeps echo anchor");
    assert.ok(!nudgeText.includes("CONFIRMATION MARKERS emitted by the bili proxy"), "slim Google nudge must not duplicate full standing marker paragraph");
    assert.equal(isNudgeEchoText(nudgeText), true, "slim Google nudge must match isNudgeEchoText");

    // Verify [compress-audit] log line is emitted cleanly on its own line without trailing ']'
    const core = createCore();
    const auditSession = createSession("fix6-audit-log-bracket");
    const msgs: CoreMessage[] = [
        { id: "m1", role: "user", contentType: "text", text: "Inspect src/server/handle.ts:814 and src/prefix-affinity.ts:946 for write amplification." },
        { id: "m2", role: "assistant", contentType: "text", text: makeText("detail-a", 3_000) },
        { id: "m3", role: "user", contentType: "text", text: "Check src/cache-ledger.ts:1574 and src/ttl-calibration.ts:22 as well." },
        { id: "m4", role: "assistant", contentType: "text", text: makeText("detail-b", 3_000) },
    ];
    for (let i = 5; i <= 14; i++) {
        msgs.push({
            id: `m${i}`,
            role: i % 2 === 1 ? "user" : "assistant",
            contentType: "text",
            text: `Recent turn ${i} keeping earlier range outside preserveRecentMessages.`,
        });
    }
    const auditCfg = applyCompressSettings(defaultConfig(200_000), 200_000, {
        ccr: { enabled: false },
        preserveRecentMessages: 2,
        preserveRecentTokens: 100,
        compressAudit: { enabled: true, mode: "warn", dateGrounding: true, redactSecrets: true, minSourceTokens: 100 },
    }) as Config;
    const auditTurn = core.processTurn({
        messages: msgs,
        state: auditSession.state,
        config: auditCfg,
        tokenCount: 15_000,
        renderTags: "text-only",
    });
    auditSession.state = auditTurn.state;
    const logs: string[] = [];
    const ctx: RewriteCtx = {
        core,
        config: auditCfg,
        messages: auditTurn.messages,
        session: auditSession,
        log: (m) => logs.push(m),
    };
    const parsed = parseCompressInput(
        JSON.stringify({ content: "m00001–m00004 Brief\nReviewed the files and planned follow-up fixes for the cache path." }),
        "audit_c1",
    );
    const res = applyRanges(parsed, ctx);
    assert.equal(res.outcome, "applied", `expected applied compress, got ${res.outcome}: ${res.text}`);
    const auditLine = logs.find((l) => l.startsWith("[compress-audit]"));
    assert.ok(auditLine, `expected standalone [compress-audit] log line, got: ${logs.join(" | ")}`);
    assert.ok(!auditLine!.endsWith("]"), `standalone [compress-audit] log line must not carry stray ']': ${auditLine}`);
    assert.equal(
        logs.some((l) => l.includes("\n[compress-audit]")),
        false,
        "[compress-audit] must not be embedded inside [acp-proxy: ...]",
    );
});

test("Fix 1 regression: deferInLoopFoldRefresh with assistant text before compress passes loop invariant-judge without carrier-drift", async () => {
    const core = createCore();
    const limit = 512_000;
    const cfg = defaultConfig(limit);
    const session = createSession("fix1-defer-fold-loop-judge");
    const baseMsgs: CoreMessage[] = [];
    for (let i = 1; i <= 10; i++) {
        baseMsgs.push({
            id: `msg_${i}`,
            role: i % 2 === 1 ? "user" : "assistant",
            contentType: "text",
            text: makeText(`turn-${i}`, 2_000),
        });
    }
    const assigned = assignRefs(baseMsgs, { existing: emptyRefMap(), nextIndex: 1 });
    session.state.messageRefs = assigned.map;
    session.stats.lastInputTokens = 260_000;
    session.stats.lastInputTokensSource = "usage";

    const r1Wire = { contents: coreToGoogle(baseMsgs) };
    noteForwardedBody(session, JSON.stringify(r1Wire), r1Wire.contents.length);

    const rounds: ParsedStreamEvent[][] = [
        [
            { kind: "usage", inputTokens: 260_000, cachedTokens: 255_000, outputTokens: 180 },
            { kind: "text", delta: "文件见上方卡片。" },
            {
                kind: "tool_call",
                callId: "cmp_r1",
                name: "compress",
                arguments: JSON.stringify({
                    content: "m00001–m00006 Early turns\nSummarized early turns with exact path src/invariant-judge.ts:886.",
                }),
            },
            { kind: "done", finishReason: "tool_calls" },
        ],
        [
            { kind: "usage", inputTokens: 262_000, cachedTokens: 260_000, outputTokens: 80 },
            { kind: "text", delta: "继续执行下一步。" },
            { kind: "done", finishReason: "stop" },
        ],
    ];
    let parseIdx = 0;
    const adapter: CompressLoopAdapter = {
        buildRequest(coreMessages, _systemPrompt, requestBody) {
            return { ...requestBody, contents: coreToGoogle(coreMessages) };
        },
        async *parseStream(_upstream, _round) {
            for (const ev of rounds[parseIdx++] ?? []) yield ev;
        },
        emitText: (delta) => Buffer.from(`TEXT:${delta}\n`),
        emitToolCall: (call) => Buffer.from(`TC:${call.name}:${call.callId}\n`),
        emitMarker: (toolName, result) => Buffer.from(`MARKER:${toolName}:${result}\n`),
        emitCompletion: () => Buffer.from("DONE\n"),
        emitError: (msg) => Buffer.from(`ERR:${msg}\n`),
    };

    const verdicts: JudgeVerdict[] = [];
    _setInvariantJudgeForTest(true, (v) => verdicts.push(v));
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(emptyStream(), { status: 200 })) as typeof fetch;
    try {
        const ctx: LoopCtx = {
            core,
            config: cfg,
            messages: baseMsgs,
            compressMessages: baseMsgs,
            session,
            log: () => {},
            protocol: "google",
            upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com",
            deferInLoopFoldRefresh: true,
            refreshFolded: async (cur) => cur.slice(-3),
        };
        for await (const _chunk of runCompressLoop(
            emptyStream(),
            ctx,
            r1Wire,
            { url: "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent", headers: {} },
            adapter,
            "sys",
        )) {
            // drain
        }

        assert.equal(verdicts.length, 1, "Round 2 loop continuity check must fire once");
        assert.equal(verdicts[0]!.lane, "loop");
        assert.equal(
            verdicts[0]!.ok,
            true,
            `deferred in-loop compress after assistant text must not report carrier-drift: ${JSON.stringify(verdicts[0]!.violations)}`,
        );
        assert.equal(verdicts[0]!.folded, false, "deferred loop round must be evaluated under I1 growth continuity");
    } finally {
        _setInvariantJudgeForTest(false);
        globalThis.fetch = origFetch;
    }
});
