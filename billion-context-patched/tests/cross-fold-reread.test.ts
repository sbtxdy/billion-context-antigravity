import test from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import type { CompressionBlock } from "acp-kernel";
import {
    buildCompressSystemPrompt,
    createCore,
    defaultConfig,
    defaultPrompts,
    type Config,
} from "acp-kernel";
import { withSummaryBudgetNote } from "../src/compress-tool.js";
import { applyCompressSettings, resolveCompressSurfaceDetailed } from "../src/compress-settings.js";
import { loadOptions, parseCompressSettings } from "../src/config.js";
import {
    analyzeCrossFoldRereads,
    commitCrossFoldRereadAdvisory,
    findCrossFoldRereadMatches,
    readCrossFoldRereadStats,
    REREAD_GUARD_PREFIX,
    writeCrossFoldRereadStats,
} from "../src/cross-fold-reread.js";
import { applyBatchPrunePass, createBatchPruneLedger } from "../src/batch-prune.js";
import {
    canLatchTail,
    commitLatchedTail,
    compressFoldSignature,
    MAX_LATCHED_TAILS,
    readLatchedTails,
} from "../src/nudge-latch.js";
import { createSession } from "../src/session.js";
import { prepareGoogle } from "../src/server/prepare-google.js";
import type { BiliMessage } from "acp-kernel/wire";
import type { ProxyOptions } from "../src/server.js";

function makeFileBody(tag: string, lines = 30): string {
    const out: string[] = [`Showing lines 1-${lines} of ${lines}`];
    for (let i = 1; i <= lines; i++) {
        out.push(`${i}: export const ${tag}_line_${i} = "payload_${tag}_${i}_abcdefghij";`);
    }
    return out.join("\n");
}

function makeReadPair(
    idx: number,
    filePath: string,
    body: string,
    opts?: { createdAt?: string; startLine?: number; endLine?: number; toolName?: string },
): [BiliMessage, BiliMessage] {
    const callId = `call_read_${idx}`;
    const toolName = opts?.toolName ?? "default_api:read_file";
    const args: Record<string, unknown> = { Path: filePath };
    if (opts?.startLine !== undefined) args.StartLine = opts.startLine;
    if (opts?.endLine !== undefined) args.EndLine = opts.endLine;
    const stampedBody = opts?.createdAt
        ? `Created At: ${opts.createdAt}\nCompleted At: ${opts.createdAt}\n${body}`
        : body;

    const callMsg: BiliMessage = {
        id: `msg_call_${idx}`,
        role: "assistant",
        contentType: "tool-call",
        toolName,
        toolCallId: callId,
        text: JSON.stringify(args),
        rawGoogleParts: [{ functionCall: { name: toolName, args, id: callId } }],
    };
    const resMsg: BiliMessage = {
        id: `msg_res_${idx}`,
        role: "tool",
        contentType: "tool-result",
        toolName,
        toolCallId: callId,
        text: stampedBody,
        rawGoogleParts: [{ functionResponse: { name: toolName, id: callId, response: { output: stampedBody } } }],
    };
    return [callMsg, resMsg];
}

function makeEditPair(
    idx: number,
    toolName: string,
    args: Record<string, unknown>,
): [BiliMessage, BiliMessage] {
    const callId = `call_edit_${idx}`;
    const callMsg: BiliMessage = {
        id: `msg_edit_call_${idx}`,
        role: "assistant",
        contentType: "tool-call",
        toolName,
        toolCallId: callId,
        text: JSON.stringify(args),
        rawGoogleParts: [{ functionCall: { name: toolName, args, id: callId } }],
    };
    const resMsg: BiliMessage = {
        id: `msg_edit_res_${idx}`,
        role: "tool",
        contentType: "tool-result",
        toolName,
        toolCallId: callId,
        text: "OK",
        rawGoogleParts: [{ functionResponse: { name: toolName, id: callId, response: { output: "OK" } } }],
    };
    return [callMsg, resMsg];
}

function makeActiveBlock(blockId: string, coveredIds: string[]): CompressionBlock {
    return {
        blockId,
        runId: `run_${blockId}`,
        tier: 1,
        active: true,
        summary: `Summary for ${blockId}`,
        directMessageIds: coveredIds,
        effectiveMessageIds: coveredIds,
        directBlockIds: [],
        createdAtTurn: 1,
        originalTokens: 10_000,
        summaryTokens: 300,
    } as unknown as CompressionBlock;
}

function fakeReq(): IncomingMessage {
    return {
        method: "POST",
        url: "/v1internal:streamGenerateContent?alt=sse",
        headers: { "user-agent": "antigravity/2.0" },
    } as unknown as IncomingMessage;
}

function makeGoogleTestOpts(upstreamUrl: string, modelLimit: number): { opts: ProxyOptions; kernelConfig: Config } {
    const compress = {
        ...parseCompressSettings({
            compactPrompt: true,
            batchPrune: { enabled: false },
        }),
        injectTool: true,
        injectNudge: false,
    };
    const kernelConfig = applyCompressSettings(defaultConfig(modelLimit), modelLimit, compress) as Config;
    const opts = {
        ...loadOptions({}),
        port: 0,
        host: "127.0.0.1",
        upstream: upstreamUrl,
        routes: {
            [upstreamUrl]: {
                models: { "gemini-4-neon-xhigh": { context: modelLimit, output: 65_536 } },
                compress,
            },
        },
        sessionHeader: "x-acp-session",
        modelContextLimit: modelLimit,
        kernelConfig,
        compress,
        log: false,
        logFile: "off",
        autoUpdate: false,
        autoRestartOnUpdate: false,
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    } as unknown as ProxyOptions;
    return { opts, kernelConfig };
}

test("anti-reread prompt guidance is embedded in compactPrompt surface while keeping default golden surface byte-stable", () => {
    const defBase = buildCompressSystemPrompt(defaultPrompts);
    const defWrapped = withSummaryBudgetNote(defBase);
    assert.equal(defWrapped.includes("do NOT batch re-read"), false, "default surface must stay byte-stable for storage-render goldens");

    const comp = resolveCompressSurfaceDetailed({
        compactPrompt: true,
        anchoredSummary: true,
        selfCompactRubric: true,
    });
    const compPrompt = withSummaryBudgetNote(buildCompressSystemPrompt(defaultPrompts, comp.surface.promptSections));
    assert.match(compPrompt, /do NOT batch re-read already-folded files/i);
    assert.match(compPrompt, /Audited clean:/);
});

test("analyzeCrossFoldRereads detects unmodified cross-fold re-reads despite different timestamps and masks home paths", () => {
    const f1 = "C:\\Users\\Alice\\repo\\src\\alpha.ts";
    const f2 = "C:\\Users\\Alice\\repo\\src\\beta.ts";
    const f3 = "C:\\Users\\Alice\\repo\\src\\gamma.ts";
    const b1Body = makeFileBody("alpha");
    const b2Body = makeFileBody("beta");
    const b3Body = makeFileBody("gamma");

    const [fc1, fr1] = makeReadPair(1, f1, b1Body, { createdAt: "2026-12-06T10:00:00+08:00" });
    const [fc2, fr2] = makeReadPair(2, f2, b2Body, { createdAt: "2026-12-06T10:00:01+08:00" });
    const [fc3, fr3] = makeReadPair(3, f3, b3Body, { createdAt: "2026-12-06T10:00:02+08:00" });

    // Live batch: assistant issues parallel re-reads of all 3 unchanged files with newer timestamps.
    const liveCall: BiliMessage = {
        id: "msg_live_call_batch",
        role: "assistant",
        contentType: "tool-call",
        text: "",
        rawGoogleParts: [
            { functionCall: { name: "default_api:read_file", args: { Path: f1 }, id: "live_1" } },
            { functionCall: { name: "default_api:read_file", args: { Path: f2 }, id: "live_2" } },
            { functionCall: { name: "default_api:read_file", args: { Path: f3 }, id: "live_3" } },
        ],
    };
    const mkRes = (id: string, callId: string, body: string): BiliMessage => ({
        id,
        role: "tool",
        contentType: "tool-result",
        toolName: "default_api:read_file",
        toolCallId: callId,
        text: `Created At: 2026-12-06T10:15:00+08:00\nCompleted At: 2026-12-06T10:15:00+08:00\n${body}`,
    });

    const messages: BiliMessage[] = [
        { id: "u0", role: "user", contentType: "text", text: "audit the repo" },
        fc1, fr1, fc2, fr2, fc3, fr3,
        liveCall,
        mkRes("msg_live_res_1", "live_1", b1Body),
        mkRes("msg_live_res_2", "live_2", b2Body),
        mkRes("msg_live_res_3", "live_3", b3Body),
    ];

    const block = makeActiveBlock("b1", [fc1.id, fr1.id, fc2.id, fr2.id, fc3.id, fr3.id]);
    const res = analyzeCrossFoldRereads({
        originalMessages: messages,
        blocks: [block],
        foldSig: "b1:run_b1",
    });

    assert.ok(res);
    assert.equal(res.liveHitCount, 3);
    assert.equal(res.distinctPaths.length, 3);
    assert.equal(res.hasNewHitInTrailingBatch, true);
    assert.equal(res.shouldInjectAdvisory, true);
    assert.deepEqual(res.blockIds, ["b1"]);
    assert.ok(res.advisoryText?.startsWith(REREAD_GUARD_PREFIX));
    assert.ok(res.advisoryText?.includes("src/alpha.ts"));
    assert.ok(!res.advisoryText?.includes("Alice"), "must not leak raw Windows username path in advisory");
});

test("analyzeCrossFoldRereads has zero false positives on modified files, edit invalidation, targeted slices, pagination, or <=2 files", () => {
    const fEdited = "d:/repo/src/edited.ts";
    const fExternalMod = "d:/repo/src/external.ts";
    const fSliced = "d:/repo/src/sliced.ts";
    const fPaged = "d:/repo/src/paged.ts";
    const fSame1 = "d:/repo/src/same1.ts";
    const fSame2 = "d:/repo/src/same2.ts";

    const editedBody = makeFileBody("edited");
    const extBodyBefore = makeFileBody("external_v1");
    const extBodyAfter = makeFileBody("external_v2");
    const fullSliceBody = makeFileBody("sliced", 40);
    const targetedSliceBody = "Showing lines 10-20 of 40\n" + Array.from({ length: 11 }, (_, i) => `${i + 10}: export const sliced_line_${i + 10} = "payload_sliced_${i + 10}_abcdefghij";`).join("\n");
    const page1Body = makeFileBody("paged_p1", 30);
    const page2Body = makeFileBody("paged_p2", 30);
    const same1Body = makeFileBody("same1");
    const same2Body = makeFileBody("same2");

    const [c1, r1] = makeReadPair(1, fEdited, editedBody);
    const [c2, r2] = makeReadPair(2, fExternalMod, extBodyBefore);
    const [c3, r3] = makeReadPair(3, fSliced, fullSliceBody, { startLine: 1, endLine: 40 });
    const [c4, r4] = makeReadPair(4, fPaged, page1Body, { startLine: 1, endLine: 30 });
    const [c5, r5] = makeReadPair(5, fSame1, same1Body);
    const [c6, r6] = makeReadPair(6, fSame2, same2Body);

    // Intervening multi-file agyrs_apply_edits touches fEdited -> clears prior folded read.
    const [ec, er] = makeEditPair(7, "mcp_agyrs_agyrs_apply_edits", {
        edits: [{ path: fEdited, target: "a", replacement: "b" }],
    });

    const [lc1, lr1] = makeReadPair(11, fEdited, editedBody);
    const [lc2, lr2] = makeReadPair(12, fExternalMod, extBodyAfter);
    const [lc3, lr3] = makeReadPair(13, fSliced, targetedSliceBody, { startLine: 10, endLine: 20 });
    const [lc4, lr4] = makeReadPair(14, fPaged, page2Body, { startLine: 31, endLine: 60 });
    const [lc5, lr5] = makeReadPair(15, fSame1, same1Body);
    const [lc6, lr6] = makeReadPair(16, fSame2, same2Body);

    const block = makeActiveBlock("b1", [
        c1.id, r1.id, c2.id, r2.id, c3.id, r3.id,
        c4.id, r4.id, c5.id, r5.id, c6.id, r6.id,
    ]);

    const res = analyzeCrossFoldRereads({
        originalMessages: [
            c1, r1, c2, r2, c3, r3, c4, r4, c5, r5, c6, r6,
            ec, er,
            lc1, lr1, lc2, lr2, lc3, lr3, lc4, lr4, lc5, lr5, lc6, lr6,
        ],
        blocks: [block],
        foldSig: "b1:run_b1",
    });

    assert.ok(res);
    // Only fSame1 and fSame2 match; fEdited/fExternalMod/fSliced/fPaged are all excluded.
    assert.equal(res.liveHitCount, 2);
    assert.deepEqual(res.distinctPaths.sort(), [fSame1, fSame2]);
    // Threshold is 3 distinct files -> silent (no advisory) at 2 files.
    assert.equal(res.shouldInjectAdvisory, false);
    assert.equal(res.advisoryText, undefined);
});

test("cross-fold reread cadence: retry-safe idempotency, settlement commit, escalation at +5, hard cap 2/epoch, reset on new fold", () => {
    const foldedPairs: BiliMessage[] = [];
    const coveredIds: string[] = [];
    const bodies: string[] = [];
    for (let i = 0; i < 12; i++) {
        const body = makeFileBody(`mod${i}`);
        bodies.push(body);
        const [c, r] = makeReadPair(i, `d:/repo/src/mod${i}.ts`, body);
        foldedPairs.push(c, r);
        coveredIds.push(c.id, r.id);
    }
    const block = makeActiveBlock("b1", coveredIds);
    const metadata: Record<string, unknown> = {};

    const makeBatch = (batchId: string, indices: number[]): BiliMessage[] => {
        const call: BiliMessage = {
            id: `call_${batchId}`,
            role: "assistant",
            contentType: "tool-call",
            text: "",
            rawGoogleParts: indices.map((i) => ({
                functionCall: { name: "default_api:read_file", args: { Path: `d:/repo/src/mod${i}.ts` }, id: `${batchId}_${i}` },
            })),
        };
        const results: BiliMessage[] = indices.map((i) => ({
            id: `res_${batchId}_${i}`,
            role: "tool",
            contentType: "tool-result",
            toolName: "default_api:read_file",
            toolCallId: `${batchId}_${i}`,
            text: bodies[i]!,
        }));
        return [call, ...results];
    };

    // Turn 1: 3 re-reads -> advisory #1 triggers.
    const msgs1 = [...foldedPairs, ...makeBatch("t1", [0, 1, 2])];
    const a1 = analyzeCrossFoldRereads({ originalMessages: msgs1, blocks: [block], foldSig: "b1:r1", prevStats: readCrossFoldRereadStats(metadata) });
    assert.ok(a1);
    assert.equal(a1.shouldInjectAdvisory, true);
    assert.equal(a1.newHitsDelta, 3);
    writeCrossFoldRereadStats(metadata, a1.nextStats);

    // Retry of Turn 1 BEFORE settlement: no double-counting, advisory still fires.
    const a1Retry = analyzeCrossFoldRereads({ originalMessages: msgs1, blocks: [block], foldSig: "b1:r1", prevStats: readCrossFoldRereadStats(metadata) });
    assert.ok(a1Retry);
    assert.equal(a1Retry.newHitsDelta, 0);
    assert.equal(a1Retry.nextStats.totalHits, 3);
    assert.equal(a1Retry.shouldInjectAdvisory, true);

    // Upstream settles -> advisory #1 commits.
    commitCrossFoldRereadAdvisory(metadata);
    assert.equal(readCrossFoldRereadStats(metadata)?.advisoriesSent, 1);

    // Turn 2: 2 more re-reads (total 5 distinct < 3 + 5 = 8) -> no second advisory yet.
    const msgs2 = [...msgs1, ...makeBatch("t2", [3, 4])];
    const a2 = analyzeCrossFoldRereads({ originalMessages: msgs2, blocks: [block], foldSig: "b1:r1", prevStats: readCrossFoldRereadStats(metadata) });
    assert.ok(a2);
    assert.equal(a2.newHitsDelta, 2);
    assert.equal(a2.shouldInjectAdvisory, false);
    writeCrossFoldRereadStats(metadata, a2.nextStats);

    // Turn 3: 3 more re-reads (total 8 distinct >= 3 + 5) -> escalation advisory #2 fires.
    const msgs3 = [...msgs2, ...makeBatch("t3", [5, 6, 7])];
    const a3 = analyzeCrossFoldRereads({ originalMessages: msgs3, blocks: [block], foldSig: "b1:r1", prevStats: readCrossFoldRereadStats(metadata) });
    assert.ok(a3);
    assert.equal(a3.shouldInjectAdvisory, true);
    writeCrossFoldRereadStats(metadata, a3.nextStats);
    commitCrossFoldRereadAdvisory(metadata);
    assert.equal(readCrossFoldRereadStats(metadata)?.advisoriesSent, 2);

    // Turn 4: even 4 more re-reads (total 12 distinct) -> hard-capped at 2 per fold epoch!
    const msgs4 = [...msgs3, ...makeBatch("t4", [8, 9, 10, 11])];
    const a4 = analyzeCrossFoldRereads({ originalMessages: msgs4, blocks: [block], foldSig: "b1:r1", prevStats: readCrossFoldRereadStats(metadata) });
    assert.ok(a4);
    assert.equal(a4.shouldInjectAdvisory, false);
    assert.equal(a4.nextStats.totalHits, 12);
    writeCrossFoldRereadStats(metadata, a4.nextStats);

    // Cross-epoch replay of already-counted live reads must NOT double-count when foldSig changes (Bug B).
    const aReplayNewEpoch = analyzeCrossFoldRereads({ originalMessages: msgs1, blocks: [block], foldSig: "b1:r1|b2:r2", prevStats: readCrossFoldRereadStats(metadata) });
    assert.ok(aReplayNewEpoch);
    assert.equal(aReplayNewEpoch.newHitsDelta, 0, "existing live reads must not double-count on foldSig change");
    assert.equal(aReplayNewEpoch.nextStats.totalHits, 12);
    assert.equal(aReplayNewEpoch.shouldInjectAdvisory, false);
    writeCrossFoldRereadStats(metadata, aReplayNewEpoch.nextStats);

    // Brand-new post-fold re-reads DO count and reset the per-epoch advisory budget.
    const aNewEpoch = analyzeCrossFoldRereads({ originalMessages: [...foldedPairs, ...makeBatch("t5", [0, 1, 2])], blocks: [block], foldSig: "b1:r1|b2:r2", prevStats: readCrossFoldRereadStats(metadata) });
    assert.ok(aNewEpoch);
    assert.equal(aNewEpoch.newHitsDelta, 3);
    assert.equal(aNewEpoch.shouldInjectAdvisory, true);
    assert.equal(aNewEpoch.nextStats.totalHits, 15);
    assert.equal(aNewEpoch.nextStats.advisoriesSent, 2);
});

test("prepareGoogle injects cache-safe latched reread advisory, preserves byte-identical prefix on next turn, and skips when latch cap is full", async () => {
    const modelLimit = 200_000;
    const { opts, kernelConfig } = makeGoogleTestOpts("http://127.0.0.1:19998", modelLimit);
    const core = createCore();
    const session = createSession("reread-guard-e2e");
    const logs: string[] = [];

    const b1 = makeFileBody("one");
    const b2 = makeFileBody("two");
    const b3 = makeFileBody("three");
    const b4 = makeFileBody("four_unread");

    const foldedContents: any[] = [
        { role: "user", parts: [{ text: "audit the 4 modules" }] },
        {
            role: "model",
            parts: [
                { functionCall: { name: "default_api:read_file", args: { Path: "d:/repo/src/one.ts" }, id: "f1" } },
                { functionCall: { name: "default_api:read_file", args: { Path: "d:/repo/src/two.ts" }, id: "f2" } },
                { functionCall: { name: "default_api:read_file", args: { Path: "d:/repo/src/three.ts" }, id: "f3" } },
            ],
        },
        {
            role: "user",
            parts: [
                { functionResponse: { name: "default_api:read_file", id: "f1", response: { output: b1 } } },
                { functionResponse: { name: "default_api:read_file", id: "f2", response: { output: b2 } } },
                { functionResponse: { name: "default_api:read_file", id: "f3", response: { output: b3 } } },
            ],
        },
        { role: "model", parts: [{ text: "Reviewed one.ts, two.ts, three.ts — all clean." }] },
        { role: "user", parts: [{ text: "continue with remaining files" }] },
    ];

    // Turn 1: ingest initial reads so session has real IDs.
    const pInit = await prepareGoogle(
        { contents: foldedContents, systemInstruction: { parts: [{ text: "client system" }] } },
        opts, core, kernelConfig, defaultPrompts, {},
        (_lvl, msg) => logs.push(msg), session, false, modelLimit, "gemini-4-neon-xhigh", true, false, "http://127.0.0.1:19998", fakeReq(),
    );

    // Mark the initial read call + tool results as covered by active block b1.
    const coveredIds = pInit.originalMessages
        .filter((m) => m.id !== pInit.originalMessages[0]!.id && m.id !== pInit.originalMessages[pInit.originalMessages.length - 1]!.id)
        .map((m) => m.id);
    session.state = {
        ...session.state,
        blocks: [makeActiveBlock("b1", coveredIds)],
    };

    // Turn 2: model re-reads all 3 folded files verbatim.
    const turn2Contents = [
        ...foldedContents,
        {
            role: "model",
            parts: [
                { functionCall: { name: "default_api:read_file", args: { Path: "d:/repo/src/one.ts" }, id: "r1" } },
                { functionCall: { name: "default_api:read_file", args: { Path: "d:/repo/src/two.ts" }, id: "r2" } },
                { functionCall: { name: "default_api:read_file", args: { Path: "d:/repo/src/three.ts" }, id: "r3" } },
            ],
        },
        {
            role: "user",
            parts: [
                { functionResponse: { name: "default_api:read_file", id: "r1", response: { output: `Created At: 2026-12-06T12:00:00Z\n${b1}` } } },
                { functionResponse: { name: "default_api:read_file", id: "r2", response: { output: `Created At: 2026-12-06T12:00:00Z\n${b2}` } } },
                { functionResponse: { name: "default_api:read_file", id: "r3", response: { output: `Created At: 2026-12-06T12:00:00Z\n${b3}` } } },
            ],
        },
    ];

    const p2 = await prepareGoogle(
        { contents: turn2Contents, systemInstruction: { parts: [{ text: "client system" }] } },
        opts, core, kernelConfig, defaultPrompts, {},
        (_lvl, msg) => logs.push(msg), session, false, modelLimit, "gemini-4-neon-xhigh", true, false, "http://127.0.0.1:19998", fakeReq(),
    );

    assert.equal(logs.some((l) => l.includes("kernel transform failed")), false, `unexpected kernel error: ${logs.join(" | ")}`);
    const guardLatch = p2.pendingTailLatches?.find((l) => l.text.startsWith(REREAD_GUARD_PREFIX));
    assert.ok(guardLatch, "Turn 2 must emit a latched reread-guard soft advisory");
    assert.ok(p2.sanctionedTailTexts?.includes(guardLatch.text), "advisory must be sanctioned for invariant-judge");
    assert.ok(logs.some((l) => l.includes("[reread-guard]") && l.includes("injected soft advisory")));

    // Metadata persists only compact numeric counters + foldSig (no raw paths).
    const statsJson = JSON.stringify(session.metadata.crossFoldRereads);
    assert.ok(!statsJson.includes("one.ts"), "persisted metadata must not store raw file paths");
    assert.equal(readCrossFoldRereadStats(session.metadata)?.totalHits, 3);

    // Simulate upstream turn settlement (mirrors settleGoogleTurnLatches in relay.ts).
    assert.equal(commitLatchedTail(session.metadata, guardLatch), true);
    assert.equal(commitCrossFoldRereadAdvisory(session.metadata), true);
    assert.equal(readCrossFoldRereadStats(session.metadata)?.advisoriesSent, 1);

    const turn2OutContents = (p2.parsedBody as any).contents as any[];

    // Turn 3: model heeds advisory and reads unread file four.ts -> Turn 2's prefix MUST stay byte-identical!
    const turn3Contents = [
        ...turn2Contents,
        {
            role: "model",
            parts: [{ functionCall: { name: "default_api:read_file", args: { Path: "d:/repo/src/four.ts" }, id: "r4" } }],
        },
        {
            role: "user",
            parts: [{ functionResponse: { name: "default_api:read_file", id: "r4", response: { output: b4 } } }],
        },
    ];

    const p3 = await prepareGoogle(
        { contents: turn3Contents, systemInstruction: { parts: [{ text: "client system" }] } },
        opts, core, kernelConfig, defaultPrompts, {},
        (_lvl, msg) => logs.push(msg), session, false, modelLimit, "gemini-4-neon-xhigh", true, false, "http://127.0.0.1:19998", fakeReq(),
    );

    const turn3OutContents = (p3.parsedBody as any).contents as any[];
    assert.equal(
        JSON.stringify(turn3OutContents.slice(0, turn2OutContents.length)),
        JSON.stringify(turn2OutContents),
        "Turn 3 prefix through Turn 2 must remain byte-for-byte identical via latched tail replay (zero cache break)",
    );
    assert.equal(
        p3.pendingTailLatches?.some((l) => l.text.startsWith(REREAD_GUARD_PREFIX)) ?? false,
        false,
        "Turn 3 reading an unread file must not re-inject the advisory",
    );

    // Verify canLatchTail refuses new entries once MAX_LATCHED_TAILS is reached.
    const fullMeta: Record<string, unknown> = {};
    for (let i = 0; i < MAX_LATCHED_TAILS; i++) {
        commitLatchedTail(fullMeta, { anchorId: `a_${i}`, text: `tail_${i}` }, i + 1);
    }
    assert.equal(readLatchedTails(fullMeta).length, MAX_LATCHED_TAILS);
    assert.equal(canLatchTail(fullMeta, "a_new", `${REREAD_GUARD_PREFIX} notice`), false);
    assert.equal(canLatchTail(fullMeta, "a_0", "tail_0"), true);
    assert.equal(compressFoldSignature(session.state), "b1:run_b1");
});

test("findCrossFoldRereadMatches integrates with batch-prune safely and suppresses pruned hits from reread-guard", () => {
    const f1 = "C:\\Users\\Alice\\repo\\src\\old_module.ts";
    const f2 = "C:\\Users\\Alice\\repo\\src\\recent_module.ts";
    const body1 = makeFileBody("old_mod", 40);
    const body2 = makeFileBody("recent_mod", 40);

    const [fc1, fr1] = makeReadPair(1, f1, body1, { createdAt: "2026-12-06T09:00:00+08:00" });
    const [fc2, fr2] = makeReadPair(2, f2, body2, { createdAt: "2026-12-06T09:00:01+08:00" });
    const [lc1, lr1] = makeReadPair(3, f1, body1, { createdAt: "2026-12-06T10:00:00+08:00" });
    const [lc2, lr2] = makeReadPair(4, f2, body2, { createdAt: "2026-12-06T10:05:00+08:00" });
    const tailUser: BiliMessage = { id: "u_tail", role: "user", contentType: "text", text: "keep going" };
    const tailAsst: BiliMessage = { id: "a_tail", role: "assistant", contentType: "text", text: "continuing" };

    const block = makeActiveBlock("b1", [fc1.id, fr1.id, fc2.id, fr2.id]);
    const originalMessages: BiliMessage[] = [fc1, fr1, fc2, fr2, lc1, lr1, lc2, lr2, tailUser, tailAsst];
    const egressMessages: BiliMessage[] = [lc1, lr1, lc2, lr2, tailUser, tailAsst];

    const matches = findCrossFoldRereadMatches({ originalMessages, blocks: [block] });
    assert.equal(matches.size, 2);
    assert.equal(matches.get(lr1.id)?.blockId, "b1");
    assert.ok(!matches.get(lr1.id)?.displayPath.includes("Alice"), "displayPath must redact username");

    // Warm cache below CADOC breakeven must defer pruning (0 cache bust).
    const warmDefer = applyBatchPrunePass(egressMessages, {
        config: { enabled: true, dedupReads: true, preserveRecentMessages: 4, minSavingsTokens: 200 },
        ledger: createBatchPruneLedger(),
        foldJustCommitted: false,
        cachedPrefixTokens: 200_000,
        crossFoldRereads: matches,
    });
    assert.equal(warmDefer.committedNow, 0);
    assert.equal(warmDefer.pendingCount, 1, "only lr1 outside preserveRecentMessages is pending");

    // On fold-piggyback commit, older lr1 is pruned while tail lr2 stays verbatim.
    const committed = applyBatchPrunePass(egressMessages, {
        config: { enabled: true, dedupReads: true, preserveRecentMessages: 4, minSavingsTokens: 200 },
        ledger: createBatchPruneLedger(),
        foldJustCommitted: true,
        cachedPrefixTokens: 200_000,
        crossFoldRereads: matches,
    });
    assert.equal(committed.committedNow, 1);
    assert.equal(committed.gateReason, "fold-piggyback");
    const prunedLr1 = committed.messages.find((m) => m.id === lr1.id)!;
    const keptLr2 = committed.messages.find((m) => m.id === lr2.id)!;
    assert.match(prunedLr1.text ?? "", /^\[acp-pruned: unchanged cross-fold re-read of .* already covered by folded block b1/);
    assert.ok(!(prunedLr1.text ?? "").includes("Alice"), "pruned stub must not leak username");
    assert.equal(keptLr2.text, lr2.text, "protected tail re-read must remain verbatim");

    // analyzeCrossFoldRereads suppresses committed pruned messages.
    const postPrune = analyzeCrossFoldRereads({
        originalMessages,
        blocks: [block],
        foldSig: "b1:run_b1",
        prunedMessageIds: new Set(Object.keys(committed.ledger.committed)),
    });
    assert.ok(postPrune);
    assert.equal(postPrune.liveHitCount, 1);
    assert.deepEqual(postPrune.distinctPaths, ["c:/Users/Alice/repo/src/recent_module.ts"]);
});
