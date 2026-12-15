import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
    createCore,
    createInitialState,
    defaultConfig,
    resolvePrompts,
    storeOriginal,
    type Config,
    type CoreMessage,
} from "acp-kernel";
import { googleToCore, type GoogleRequestBody } from "acp-kernel/wire";
import {
    buildSessionCacheReport,
    getCacheLedger,
    handleAcpCache,
    noteForwardedBody,
    noteInboundMessages,
    settleUsageReport,
    withCacheCapture,
} from "../src/cache-ledger.ts";
import { applyCompressSettings } from "../src/compress-settings.ts";
import { loadOptions, type ProxyOptions } from "../src/config.ts";
import { reconcileFoldCoverage } from "../src/fold-reconcile.ts";
import {
    MAX_LOOP_ROUNDS,
    buildVisibilityMarker,
    runCompressLoop,
    type CompressLoopAdapter,
    type LoopCtx,
    type ParsedStreamEvent,
} from "../src/loop/core.ts";
import { MARKER_LINE, stripMarkerLines } from "../src/loop/tag-echo-filter.ts";
import {
    _setInvariantJudgeForTest,
    activeCcrStoredRefs,
    activeSanctionedRewriteIds,
    maybeRunInvariantJudge,
    type JudgeVerdict,
} from "../src/invariant-judge.ts";
import { _resetStoreForTest } from "../src/persist.ts";
import { prepareGoogle } from "../src/server/prepare-google.ts";
import { _resetSessionsForTest, createSession, detectUnannouncedHistoryRewrite, getSession, reapDestroyedSubstrate } from "../src/session.ts";
import { COMPRESSION_STATE_FIELDS, mergeState } from "../src/state-hydration.ts";
import { loadLegacyView, planIngest, type LegacySessionLike } from "../src/storage/ingest.ts";
import { ROW_BACKED_KSTATE_FIELDS, splitKstate } from "../src/storage/slim.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { adoptContentStore, contentStoreOf, storeEffectiveCcr } from "../src/ccr-store.ts";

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

test("remintMap round-trips via mergeState / UnifiedStore when defined and stays absent when undefined", () => {
    const clean = mergeState(createInitialState());
    assert.equal("remintMap" in clean, false, "clean state must omit remintMap key");
    assert.ok(!ROW_BACKED_KSTATE_FIELDS.includes("remintMap"), "frozen 9-field state_fields list must stay untouched");

    const withRemints = {
        ...createInitialState(),
        remintMap: {
            h_1111111111111111: "h_1111111111111111_1",
            h_2222222222222222_1: "h_2222222222222222_2",
        },
    };
    const merged = mergeState(withRemints);
    assert.deepEqual(merged.remintMap, withRemints.remintMap);

    const { column, rows } = splitKstate(COMPRESSION_STATE_FIELDS as readonly string[], merged as unknown as Record<string, unknown>);
    assert.ok("remintMap" in column, "remintMap belongs in kstate_json column");
    assert.equal("remintMap" in rows, false);

    const dir = mkdtempSync(path.join(tmpdir(), "remint-rt-"));
    const store = UnifiedStore.open(path.join(dir, "index.db"));
    try {
        const legacy: LegacySessionLike = {
            id: "sess-remint-rt",
            createdAt: 1000,
            lastSeen: 2000,
            meta: { protocol: "google" },
            stats: { requests: 1 },
            metadata: {},
            state: merged as never,
            blockContents: new Map(),
            lastMessages: [{ id: "m1", role: "user", contentType: "text", text: "hi" }],
            lastMessagesFolded: true,
        } as LegacySessionLike;
        store.ingestSession(planIngest(legacy));
        const loaded = loadLegacyView(
            {
                session: store.getSessionRow("sess-remint-rt")!,
                messages: store.getMessages("sess-remint-rt"),
                blocks: store.getBlocks("sess-remint-rt"),
                deadRefs: store.getDeadRefs("sess-remint-rt"),
                refs: store.getRefs("sess-remint-rt"),
            },
            undefined,
            store.getStateFields("sess-remint-rt"),
        );
        assert.deepEqual(loaded.state.remintMap, withRemints.remintMap);
    } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

test("reconcileFoldCoverage repair prunes stale remintMap entries for claimed ids", () => {
    const originals: CoreMessage[] = Array.from({ length: 10 }, (_, i) => ({
        id: `a${i}`,
        role: "user",
        contentType: "text",
        text: `stable context words ${i}`,
    }));
    const allIds = originals.map((m) => m.id);
    const s = createSession("fold-repair-remint-prune");
    s.state.blocks.push({
        blockId: "b1",
        runId: "r1",
        tier: 1,
        summary: "sum",
        directMessageIds: allIds,
        effectiveMessageIds: allIds,
        directBlockIds: [],
        compressedTokens: 100,
        createdAt: 1000,
        survivedCount: 0,
        generation: "young",
        active: true,
    });
    s.state.remintMap = { "a4-new": "a4-new_1" };

    reconcileFoldCoverage(s, originals, { mode: "repair", sessionId: s.id, log: () => {} });
    const churned = originals.map((m, i) => (i === 4 ? { ...m, id: "a4-new", text: "stable context  words 4\r\n" } : m));
    const outcome = reconcileFoldCoverage(s, churned, { mode: "repair", sessionId: s.id, log: () => {} });
    assert.equal(outcome.kind, "reanchored");
    assert.equal(s.state.remintMap, undefined, "claimed id must prune stale remintMap entry and delete empty map");
});

test("prepareGoogle recovers trailing user or tool-result turn dropped by fold/prune before upstream send", async () => {
    _resetSessionsForTest();
    _resetStoreForTest();
    const limit = 200_000;
    const compress = {
        injectTool: true,
        injectNudge: false,
        outputHeadroomMaxPct: 0,
        batchPrune: { enabled: false },
        ccr: { enabled: false },
        reconcile: "off" as const,
    };
    const kernelConfig = applyCompressSettings(defaultConfig(limit), limit, compress) as Config;
    const opts = {
        ...loadOptions({}),
        upstream: "http://127.0.0.1:19998",
        compress,
        modelContextLimit: limit,
        kernelConfig,
    } as unknown as ProxyOptions;
    const reqStub = { headers: {} } as unknown as http.IncomingMessage;
    const judgeVerdicts: JudgeVerdict[] = [];
    _setInvariantJudgeForTest(true, (v) => judgeVerdicts.push(v));
    try {

    // Case A: plain trailing user turn covered by an active block
    {
        const s = getSession("pg-recover-user");
        s.stats.requests = 1;
        s.stats.lastInputTokens = 500;
        s.stats.lastInputTokensSource = "usage";
        const body: GoogleRequestBody = {
            contents: [
                { role: "user", parts: [{ text: "open" }] },
                { role: "model", parts: [{ text: "ack" }] },
                { role: "user", parts: [{ text: "first question" }] },
                { role: "model", parts: [{ text: "first answer" }] },
                { role: "user", parts: [{ text: "follow-up swallowed by stale block" }] },
            ],
        };
        const coreMsgs = googleToCore(body).msgs;
        s.state.lastPassIds = coreMsgs.map((m) => m.id);
        const covered = [coreMsgs[2]!.id, coreMsgs[4]!.id];
        s.state.blocks.push({
            blockId: "b1",
            runId: "r1",
            tier: 1,
            summary: "[Compressed conversation section]\nEarlier summary",
            directMessageIds: covered,
            effectiveMessageIds: covered,
            directBlockIds: [],
            compressedTokens: 50,
            createdAt: 1000,
            survivedCount: 0,
            generation: "young",
            active: true,
        });
        const logs: string[] = [];
        const prep = await prepareGoogle(
            body,
            opts,
            createCore(),
            kernelConfig,
            resolvePrompts(),
            { toolPrompts: {}, promptSections: {}, nudgeSections: {} } as never,
            (lvl, msg) => logs.push(`${lvl}:${msg}`),
            s,
            false,
            limit,
            "gemini-4-neon-xhigh",
            true,
            false,
            "http://127.0.0.1:19998",
            reqStub,
        );
        const outContents = (prep.parsedBody as GoogleRequestBody).contents ?? [];
        maybeRunInvariantJudge({
            parsed: prep.parsedBody as Record<string, unknown>,
            originalMessages: prep.judgeBaseline ?? prep.originalMessages,
            body: prep.body,
            protocol: "google",
            sessionId: s.id,
            coveredIds: new Set(s.state.blocks.filter((b) => b.active).flatMap((b) => b.effectiveMessageIds)),
            storedCcrRefs: activeCcrStoredRefs(s.contentStore),
            sanctionedRewrittenIds: new Set([...(activeSanctionedRewriteIds(s.metadata) ?? []), ...(prep.sanctionedRewrittenIds ?? [])]),
        });
        assert.equal(outContents[outContents.length - 1]?.role, "user", "trailing user turn must be restored");
        assert.ok(
            JSON.stringify(outContents[outContents.length - 1]).includes("follow-up swallowed by stale block"),
            "restored trailing user turn carries original text",
        );
        assert.ok(logs.some((l) => l.includes("recovered trailing user turn dropped by fold/prune")), "must log warning");
    }

    // Case B: partial swallow of trailing model([thought, text, fc1, fc2]) + user([fr1, fr2])
    {
        const s = getSession("pg-recover-partial-tool");
        s.stats.requests = 1;
        s.stats.lastInputTokens = 500;
        s.stats.lastInputTokensSource = "usage";
        const body: GoogleRequestBody = {
            contents: [
                { role: "user", parts: [{ text: "open" }] },
                { role: "model", parts: [{ text: "ack" }] },
                { role: "user", parts: [{ text: "earlier topic" }] },
                { role: "model", parts: [{ text: "earlier answer" }] },
                { role: "user", parts: [{ text: "inspect files" }] },
                {
                    role: "model",
                    parts: [
                        { thought: true, thoughtSignature: "sig_keep", text: "planning" },
                        { text: "reading files" },
                        { functionCall: { id: "c1", name: "read_file", args: { Path: "a.ts" } } },
                        { functionCall: { id: "c2", name: "read_file", args: { Path: "b.ts" } } },
                    ],
                },
                {
                    role: "user",
                    parts: [
                        { functionResponse: { id: "c1", name: "read_file", response: { output: "a" } } },
                        { functionResponse: { id: "c2", name: "read_file", response: { output: "b" } } },
                    ],
                },
            ],
        };
        const coreMsgs = googleToCore(body).msgs;
        s.state.lastPassIds = coreMsgs.map((m) => m.id);
        // Anchor b1 at "earlier topic" and cover u2("inspect files") + fc2 + both tool-results
        const covered = [coreMsgs[2]!.id, coreMsgs[4]!.id, ...coreMsgs.slice(-3).map((m) => m.id)];
        s.state.blocks.push({
            blockId: "b1",
            runId: "r1",
            tier: 1,
            summary: "[Compressed conversation section]\nEarlier summary",
            directMessageIds: covered,
            effectiveMessageIds: covered,
            directBlockIds: [],
            compressedTokens: 50,
            createdAt: 1000,
            survivedCount: 0,
            generation: "young",
            active: true,
        });
        const logs: string[] = [];
        const prep = await prepareGoogle(
            body,
            opts,
            createCore(),
            kernelConfig,
            resolvePrompts(),
            { toolPrompts: {}, promptSections: {}, nudgeSections: {} } as never,
            (lvl, msg) => logs.push(`${lvl}:${msg}`),
            s,
            false,
            limit,
            "gemini-4-neon-xhigh",
            true,
            false,
            "http://127.0.0.1:19998",
            reqStub,
        );
        const outContents = (prep.parsedBody as GoogleRequestBody).contents ?? [];
        maybeRunInvariantJudge({
            parsed: prep.parsedBody as Record<string, unknown>,
            originalMessages: prep.judgeBaseline ?? prep.originalMessages,
            body: prep.body,
            protocol: "google",
            sessionId: s.id,
            coveredIds: new Set(s.state.blocks.filter((b) => b.active).flatMap((b) => b.effectiveMessageIds)),
            storedCcrRefs: activeCcrStoredRefs(s.contentStore),
            sanctionedRewrittenIds: new Set([...(activeSanctionedRewriteIds(s.metadata) ?? []), ...(prep.sanctionedRewrittenIds ?? [])]),
        });
        assert.equal(outContents[outContents.length - 1]?.role, "user");
        assert.equal(outContents[outContents.length - 2]?.role, "model");
        const lastFrIds = outContents[outContents.length - 1]!.parts.map((p) => p.functionResponse?.id).filter(Boolean);
        const prevFcIds = outContents[outContents.length - 2]!.parts.map((p) => p.functionCall?.id).filter(Boolean);
        assert.deepEqual(lastFrIds, ["c1", "c2"]);
        assert.deepEqual(prevFcIds, ["c1", "c2"], "partial swallow must restore full paired functionCall order + signature");
        assert.ok(outContents[outContents.length - 2]!.parts.some((p) => p.thoughtSignature === "sig_keep"));
        assert.ok(logs.some((l) => l.includes("recovered trailing tool-result turn dropped by fold/prune")));
    }

    // Case C: full swallow of trailing model([fc1, fc2]) + user([fr1, fr2]), leaving earlier model turn at end
    {
        const s = getSession("pg-recover-full-tool");
        s.stats.requests = 1;
        s.stats.lastInputTokens = 500;
        s.stats.lastInputTokensSource = "usage";
        const body: GoogleRequestBody = {
            contents: [
                { role: "user", parts: [{ text: "start" }] },
                { role: "model", parts: [{ text: "ack" }] },
                { role: "user", parts: [{ text: "earlier topic" }] },
                { role: "model", parts: [{ text: "earlier model turn" }] },
                { role: "user", parts: [{ text: "do read" }] },
                {
                    role: "model",
                    parts: [
                        { functionCall: { id: "c1", name: "read_file", args: { Path: "a.ts" } } },
                        { functionCall: { id: "c2", name: "read_file", args: { Path: "b.ts" } } },
                    ],
                },
                {
                    role: "user",
                    parts: [
                        { functionResponse: { id: "c1", name: "read_file", response: { output: "a" } } },
                        { functionResponse: { id: "c2", name: "read_file", response: { output: "b" } } },
                    ],
                },
            ],
        };
        const coreMsgs = googleToCore(body).msgs;
        s.state.lastPassIds = coreMsgs.map((m) => m.id);
        // Anchor b1 at "earlier topic" and cover user("do read"), model([fc1, fc2]), user([fr1, fr2]) — leaving earlier model turn at tail
        const covered = [coreMsgs[2]!.id, ...coreMsgs.slice(4).map((m) => m.id)];
        s.state.blocks.push({
            blockId: "b1",
            runId: "r1",
            tier: 1,
            summary: "[Compressed conversation section]\nEarlier summary",
            directMessageIds: covered,
            effectiveMessageIds: covered,
            directBlockIds: [],
            compressedTokens: 50,
            createdAt: 1000,
            survivedCount: 0,
            generation: "young",
            active: true,
        });
        const prep = await prepareGoogle(
            body,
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
            reqStub,
        );
        const outContents = (prep.parsedBody as GoogleRequestBody).contents ?? [];
        maybeRunInvariantJudge({
            parsed: prep.parsedBody as Record<string, unknown>,
            originalMessages: prep.judgeBaseline ?? prep.originalMessages,
            body: prep.body,
            protocol: "google",
            sessionId: s.id,
            coveredIds: new Set(s.state.blocks.filter((b) => b.active).flatMap((b) => b.effectiveMessageIds)),
            storedCcrRefs: activeCcrStoredRefs(s.contentStore),
            sanctionedRewrittenIds: new Set([...(activeSanctionedRewriteIds(s.metadata) ?? []), ...(prep.sanctionedRewrittenIds ?? [])]),
        });
        assert.equal(outContents[outContents.length - 1]?.role, "user");
        assert.equal(outContents[outContents.length - 2]?.role, "model");
        for (let i = 1; i < outContents.length; i++) {
            assert.notEqual(
                `${outContents[i - 1]!.role}:${outContents[i]!.role}`,
                "model:model",
                "must never emit consecutive model turns",
            );
        }
        const prevFcIds = outContents[outContents.length - 2]!.parts.map((p) => p.functionCall?.id).filter(Boolean);
        assert.deepEqual(prevFcIds, ["c1", "c2"]);
    }
    assert.ok(judgeVerdicts.length >= 3, `expected >=3 invariant-judge verdicts across recovery cases A/B/C, got ${judgeVerdicts.length}`);
    for (const v of judgeVerdicts) {
        assert.equal(v.ok, true, `unexpected invariant-judge violation in trailing-turn recovery: ${JSON.stringify(v.violations)}`);
    }
    } finally {
        _setInvariantJudgeForTest(false);
    }
});

test("cache-ledger suppresses false mid-history seam when ephemeral loop end merges follow-up into preLoopMsgs - 1 (51->33, 47->29)", async () => {
    for (const [preLen, loopPairs] of [
        [33, 9], // 33 + 18 = 51 -> 33 at index 32
        [29, 9], // 29 + 18 = 47 -> 29 at index 28
    ] as const) {
        const s = createSession(`seam-loop-merge-${preLen}`);
        const r1Msgs = Array.from({ length: preLen }, (_, i) => ({
            role: i % 2 === 0 ? "user" : "model",
            parts: [{ text: `prefix-${i}` }],
        }));
        const loopTail = Array.from({ length: loopPairs }, (_, k) => [
            { role: "model", parts: [{ functionCall: { id: `lp_${k}`, name: "acp_retrieve", args: { ref: `m0000${k + 1}` } } }] },
            { role: "user", parts: [{ functionResponse: { id: `lp_${k}`, name: "acp_retrieve", response: { output: "ok" } } }] },
        ]).flat();
        const r10Msgs = [...r1Msgs, ...loopTail];
        const nextTurnMsgs = [
            ...r1Msgs.slice(0, preLen - 1),
            { role: "user", parts: [{ text: `prefix-${preLen - 1}` }, { text: "continue after loop limit" }] },
        ];
        const inboundR1 = r1Msgs.map((m, i): CoreMessage => ({
            id: `in_${i}`,
            role: m.role === "model" ? "assistant" : "user",
            contentType: "text",
            text: `prefix-${i}`,
        }));
        const inboundNext = [
            ...inboundR1,
            { id: "in_ephem_marker", role: "assistant", contentType: "text", text: "[marker]" },
            { id: "in_followup", role: "user", contentType: "text", text: "continue after loop limit" },
        ] as CoreMessage[];

        await withCacheCapture(s, async () => {
            const p1 = { contents: r1Msgs };
            noteForwardedBody(s, JSON.stringify(p1), r1Msgs.length, undefined, undefined, p1);
            noteInboundMessages(s, inboundR1);
            settleUsageReport(s, { total: 250_000, reportedCached: 240_000, output: 20, protocol: "google", upstream: "http://u" });

            const p10 = { contents: r10Msgs };
            noteForwardedBody(s, JSON.stringify(p10), r10Msgs.length, undefined, undefined, p10);
            settleUsageReport(s, { total: 330_000, reportedCached: 315_000, output: 20, protocol: "google", upstream: "http://u" });
        });
        assert.equal(s.transient?.settledBody?.endedWithLoopFrames, true);
        assert.equal(s.transient?.settledBody?.preLoopMsgs, preLen);

        await withCacheCapture(s, async () => {
            const pNext = { contents: nextTurnMsgs };
            noteForwardedBody(s, JSON.stringify(pNext), nextTurnMsgs.length, undefined, undefined, pNext);
            noteInboundMessages(s, inboundNext);
            settleUsageReport(s, { total: 250_500, reportedCached: 15_000, output: 20, protocol: "google", upstream: "http://u" });
        });
        const rep = buildSessionCacheReport(s);
        assert.equal(rep.seam.suspects, 0, `${r10Msgs.length}->${preLen} trailing-user merge at ${preLen - 1} must not trigger seamSuspects`);
        assert.equal(rep.seam.ephemeralLoop.count, 1, `${r10Msgs.length}->${preLen} high-miss rollback must attribute to ephemeralLoop`);
        assert.ok(rep.seam.ephemeralLoop.missed > 0);
        assert.equal(rep.lines[rep.lines.length - 1]?.prov, "ephemeral-loop");
    }

    // Verify >64B follow-up (bodyClass="mid") attributes ephemeral-loop for BOTH high-miss (seam.ephemeralLoop) and low-miss (midExplained only)
    for (const lowMiss of [false, true] as const) {
        const preLen = 33;
        const sMid = createSession(`seam-loop-mid-${lowMiss ? "low" : "high"}`);
        const r1Msgs = Array.from({ length: preLen }, (_, i) => ({
            role: i % 2 === 0 ? "user" : "model",
            parts: [{ text: `prefix-${i}-` + "p".repeat(36) }],
        }));
        const loopTail = Array.from({ length: 4 }, (_, k) => [
            { role: "model", parts: [{ functionCall: { id: `lp_${k}`, name: "acp_retrieve", args: { ref: `m0000${k + 1}` } } }] },
            { role: "user", parts: [{ functionResponse: { id: `lp_${k}`, name: "acp_retrieve", response: { output: "ok" } } }] },
        ]).flat();
        const rMidLoop = [...r1Msgs, ...loopTail];
        const nextTurnMsgs = [
            ...r1Msgs.slice(0, preLen - 1),
            { role: "user", parts: [{ text: r1Msgs[preLen - 1]!.parts[0]!.text }, { text: "continue after loop limit with long prompt " + "z".repeat(120) }] },
        ];
        const inboundR1 = r1Msgs.map((m, i): CoreMessage => ({
            id: `in_${i}`,
            role: m.role === "model" ? "assistant" : "user",
            contentType: "text",
            text: m.parts[0]!.text,
        }));
        const inboundNext = [
            ...inboundR1,
            { id: "in_ephem_marker", role: "assistant", contentType: "text", text: "[marker]" },
            { id: "in_followup", role: "user", contentType: "text", text: "continue after loop limit with long prompt " + "z".repeat(120) },
        ] as CoreMessage[];

        await withCacheCapture(sMid, async () => {
            const p1 = { contents: r1Msgs };
            noteForwardedBody(sMid, JSON.stringify(p1), r1Msgs.length, undefined, undefined, p1);
            noteInboundMessages(sMid, inboundR1);
            settleUsageReport(sMid, { total: 250_000, reportedCached: 240_000, output: 20, protocol: "google", upstream: "http://u" });

            const pLoop = { contents: rMidLoop };
            noteForwardedBody(sMid, JSON.stringify(pLoop), rMidLoop.length, undefined, undefined, pLoop);
            settleUsageReport(sMid, { total: 280_000, reportedCached: 270_000, output: 20, protocol: "google", upstream: "http://u" });
        });
        await withCacheCapture(sMid, async () => {
            const pNext = { contents: nextTurnMsgs };
            noteForwardedBody(sMid, JSON.stringify(pNext), nextTurnMsgs.length, undefined, undefined, pNext);
            noteInboundMessages(sMid, inboundNext);
            settleUsageReport(sMid, { total: 250_500, reportedCached: lowMiss ? 230_000 : 15_000, output: 20, protocol: "google", upstream: "http://u" });
        });
        const repMid = buildSessionCacheReport(sMid);
        assert.equal(repMid.seam.suspects, 0);
        assert.equal(repMid.seam.ephemeralLoop.count, lowMiss ? 0 : 1);
        assert.equal(repMid.lines[repMid.lines.length - 1]?.prov, "ephemeral-loop");
        assert.ok(repMid.stability.mid >= 1, `expected bodyClass=mid sample for lowMiss=${lowMiss}`);
        assert.equal(repMid.stability.midExplained, repMid.stability.mid, `all mid divergences must be explained for lowMiss=${lowMiss}`);
        const cacheText = handleAcpCache(sMid).text;
        assert.ok(cacheText.includes("0 unexplained seams"), `expected 0 unexplained seams in report: ${cacheText}`);
        if (!lowMiss) {
            assert.ok(cacheText.includes("EPHEMERAL PROXY LOOP ROLLBACK"), `expected EPHEMERAL PROXY LOOP ROLLBACK section: ${cacheText}`);
        }
    }

    // Negative control: divergence at preLoopMsgs - 1 when curMsgs !== preLoopMsgs (e.g. 51->35) MUST still trip seamSuspects
    const sNeg = createSession("seam-loop-merge-neg");
    const preLen = 33;
    const r1Msgs = Array.from({ length: preLen }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "model",
        parts: [{ text: `prefix-${i}` }],
    }));
    const r10Msgs = [
        ...r1Msgs,
        { role: "model", parts: [{ functionCall: { id: "lp_0", name: "acp_retrieve", args: { ref: "m00001" } } }] },
        { role: "user", parts: [{ functionResponse: { id: "lp_0", name: "acp_retrieve", response: { output: "ok" } } }] },
    ];
    const mutated35 = [
        ...r1Msgs.slice(0, preLen - 1),
        { role: "user", parts: [{ text: "PROXY-CORRUPTED-AT-32" }] },
        { role: "model", parts: [{ text: "extra model" }] },
        { role: "user", parts: [{ text: "extra user" }] },
    ];
    const inboundR1 = r1Msgs.map((m, i): CoreMessage => ({
        id: `in_${i}`,
        role: m.role === "model" ? "assistant" : "user",
        contentType: "text",
        text: `prefix-${i}`,
    }));
    const inbound35 = [
        ...inboundR1,
        { id: "in_a", role: "assistant", contentType: "text", text: "extra model" },
        { id: "in_u", role: "user", contentType: "text", text: "extra user" },
    ] as CoreMessage[];

    await withCacheCapture(sNeg, async () => {
        const p1 = { contents: r1Msgs };
        noteForwardedBody(sNeg, JSON.stringify(p1), r1Msgs.length, undefined, undefined, p1);
        noteInboundMessages(sNeg, inboundR1);
        settleUsageReport(sNeg, { total: 250_000, reportedCached: 240_000, output: 20, protocol: "google", upstream: "http://u" });

        const p10 = { contents: r10Msgs };
        noteForwardedBody(sNeg, JSON.stringify(p10), r10Msgs.length, undefined, undefined, p10);
        settleUsageReport(sNeg, { total: 260_000, reportedCached: 250_000, output: 20, protocol: "google", upstream: "http://u" });
    });
    await withCacheCapture(sNeg, async () => {
        const p35 = { contents: mutated35 };
        noteForwardedBody(sNeg, JSON.stringify(p35), mutated35.length, undefined, undefined, p35);
        noteInboundMessages(sNeg, inbound35);
        settleUsageReport(sNeg, { total: 260_500, reportedCached: 15_000, output: 20, protocol: "google", upstream: "http://u" });
    });
    const repNeg = buildSessionCacheReport(sNeg);
    assert.equal(repNeg.seam.suspects, 1, "curMsgs !== preLoopMsgs diverging at preLoopMsgs - 1 must still flag seamSuspects");
    assert.equal(getCacheLedger(sNeg).seamEvents?.[0]?.msgIndex, preLen - 1);
});

test("runCompressLoop enforces exported-ref skip, per-ref cap (5), per-turn cap (8 hits / 4 rounds), and penultimate BUDGET WARNING on all proxy tools", async () => {
    const core = createCore();
    const limit = 500_000; // keep context well below 90% (~65%) so new guards (not pressure gate) trigger
    const cfg = defaultConfig(limit);
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(emptyStream(), { status: 200 })) as typeof fetch;

    try {
        // Part A: exported-ref short-circuit + per-ref limit (5) on small ref
        {
            const s = createSession("loop-export-and-per-ref");
            storeEffectiveCcr(s, { enabled: true, retrieveInlineTokens: 100 });
            let cs = contentStoreOf(s);
            const bigText = Array.from({ length: 80 }, (_, i) => `big-line-${i + 1}: ${"x".repeat(40)}`).join("\n");
            cs = storeOriginal(cs, {
                ref: "m00001",
                rawId: "raw_m00001",
                text: bigText,
                tokens: 1_200,
                toolName: "run_command",
                kind: "command",
                head: "big head",
            });
            const smallText = Array.from({ length: 12 }, (_, i) => `small-line-${i + 1}: item`).join("\n");
            cs = storeOriginal(cs, {
                ref: "m00002",
                rawId: "raw_m00002",
                text: smallText,
                tokens: 50,
                toolName: "read_file",
                kind: "file read",
                head: "small head",
            });
            adoptContentStore(s, cs);

            const rounds: ParsedStreamEvent[][] = [
                // Round 1: m00001 triggers export (>= 100 tok); m00002 slices 1 & 2
                [
                    { kind: "usage", inputTokens: 320_000, cachedTokens: 300_000, outputTokens: 20 },
                    { kind: "tool_call", callId: "e1", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00001" }) },
                    { kind: "tool_call", callId: "s1", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00002", lineStart: 1, lineEnd: 2 }) },
                    { kind: "tool_call", callId: "s2", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00002", lineStart: 3, lineEnd: 4 }) },
                    { kind: "done", finishReason: "tool_calls" },
                ],
                // Round 2: m00001 slice skipped because exported in Round 1; m00002 slices 3 & 4
                [
                    { kind: "usage", inputTokens: 322_000, cachedTokens: 320_000, outputTokens: 20 },
                    { kind: "tool_call", callId: "e2", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00001", lineStart: 1, lineEnd: 5 }) },
                    { kind: "tool_call", callId: "s3", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00002", lineStart: 5, lineEnd: 6 }) },
                    { kind: "tool_call", callId: "s4", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00002", lineStart: 7, lineEnd: 8 }) },
                    { kind: "done", finishReason: "tool_calls" },
                ],
                // Round 3: m00002 slice 5 (hits per-ref limit = 5)
                [
                    { kind: "usage", inputTokens: 323_000, cachedTokens: 322_000, outputTokens: 20 },
                    { kind: "tool_call", callId: "s5", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00002", lineStart: 9, lineEnd: 10 }) },
                    { kind: "done", finishReason: "tool_calls" },
                ],
                // Round 4: m00002 slice 6 -> must be PAUSED by per-ref cap (5x)
                [
                    { kind: "usage", inputTokens: 324_000, cachedTokens: 323_000, outputTokens: 20 },
                    { kind: "tool_call", callId: "s6", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00002", lineStart: 11, lineEnd: 12 }) },
                    { kind: "done", finishReason: "tool_calls" },
                ],
                // Round 5: stop
                [
                    { kind: "usage", inputTokens: 325_000, cachedTokens: 324_000, outputTokens: 20 },
                    { kind: "text", delta: "Done." },
                    { kind: "done", finishReason: "stop" },
                ],
            ];
            const { adapter, builtRequests } = makeFakeLoopAdapter(rounds);
            const logs: string[] = [];
            const ctx: LoopCtx = {
                core,
                config: cfg,
                messages: [{ id: "u1", role: "user", contentType: "text", text: "hi" }],
                session: s,
                log: (m) => logs.push(m),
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
            const r3Msgs = builtRequests[1]!.msgs;
            const e2Res = r3Msgs.find((m) => m.contentType === "tool-result" && m.toolCallId === "e2");
            assert.ok(e2Res && (e2Res.text ?? "").includes("acp_retrieve skipped: #m00001 was already exported in full"), "exported ref must skip re-retrieval in same turn");
            const r4Msgs = builtRequests[2]!.msgs;
            const s5Res = r4Msgs.find((m) => m.contentType === "tool-result" && m.toolCallId === "s5");
            assert.ok(s5Res && !(s5Res.text ?? "").includes("PAUSED"), "5th distinct slice must succeed under relaxed per-ref limit 5");
            const r5Msgs = builtRequests[3]!.msgs;
            const s6Res = r5Msgs.find((m) => m.contentType === "tool-result" && m.toolCallId === "s6");
            assert.ok(s6Res && (s6Res.text ?? "").includes("acp_retrieve PAUSED for #m00002: already retrieved 5× in this turn"), "6th distinct slice must be paused by per-ref cap (5×)");
            assert.ok(logs.some((l) => l.includes("skipped acp_retrieve for #m00001")));
            assert.ok(logs.some((l) => l.includes("paused acp_retrieve for #m00002")));
        }

        // Part B1: per-turn total hit cap (8) across batched parallel calls
        {
            const s = createSession("loop-total-hit-cap-8");
            storeEffectiveCcr(s, { enabled: true, retrieveInlineTokens: 500 });
            let cs = contentStoreOf(s);
            for (let i = 1; i <= 9; i++) {
                const ref = `m${String(i).padStart(5, "0")}`;
                cs = storeOriginal(cs, {
                    ref,
                    rawId: `raw_${ref}`,
                    text: `small-${i}\nline2`,
                    tokens: 20,
                    toolName: "read_file",
                    kind: "file read",
                    head: `head ${i}`,
                });
            }
            adoptContentStore(s, cs);

            const rounds: ParsedStreamEvent[][] = [
                [
                    { kind: "usage", inputTokens: 320_000, cachedTokens: 300_000, outputTokens: 20 },
                    ...[1, 2, 3, 4].map((i) => ({
                        kind: "tool_call" as const,
                        callId: `h${i}`,
                        name: "acp_retrieve",
                        arguments: JSON.stringify({ ref: `m0000${i}` }),
                    })),
                    { kind: "done", finishReason: "tool_calls" },
                ],
                [
                    { kind: "usage", inputTokens: 321_000, cachedTokens: 320_000, outputTokens: 20 },
                    ...[5, 6, 7, 8].map((i) => ({
                        kind: "tool_call" as const,
                        callId: `h${i}`,
                        name: "acp_retrieve",
                        arguments: JSON.stringify({ ref: `m0000${i}` }),
                    })),
                    { kind: "done", finishReason: "tool_calls" },
                ],
                [
                    { kind: "usage", inputTokens: 322_000, cachedTokens: 321_000, outputTokens: 20 },
                    { kind: "tool_call", callId: "h9", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00009" }) },
                    { kind: "done", finishReason: "tool_calls" },
                ],
                [
                    { kind: "usage", inputTokens: 323_000, cachedTokens: 322_000, outputTokens: 20 },
                    { kind: "text", delta: "Done." },
                    { kind: "done", finishReason: "stop" },
                ],
            ];
            const { adapter } = makeFakeLoopAdapter(rounds);
            const logs: string[] = [];
            const outChunks: string[] = [];
            for await (const chunk of runCompressLoop(
                emptyStream(),
                {
                    core,
                    config: cfg,
                    messages: [{ id: "u1", role: "user", contentType: "text", text: "hi" }],
                    session: s,
                    log: (m) => logs.push(m),
                    protocol: "google",
                },
                { contents: [] },
                { url: "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent", headers: {} },
                adapter,
                "sys",
            )) {
                outChunks.push(chunk.toString("utf8"));
            }
            assert.ok(
                logs.some((l) => l.includes("paused acp_retrieve (in-turn retrieve hit limit 8)")),
                "9th retrieve hit must pause under IN_TURN_MAX_RETRIEVE_HITS (8)",
            );
            assert.ok(
                outChunks.join("").includes("acp_retrieve PAUSED: reached 8 in-turn retrieval(s) (budget 8)"),
                "round 3 marker must show 8-hit pause",
            );
        }

        // Part B2: per-turn retrieve round cap (4) with parallel batch execution in Round 4
        {
            const s = createSession("loop-round-cap-4");
            storeEffectiveCcr(s, { enabled: true, retrieveInlineTokens: 500 });
            let cs = contentStoreOf(s);
            for (let i = 1; i <= 6; i++) {
                const ref = `m${String(i).padStart(5, "0")}`;
                cs = storeOriginal(cs, {
                    ref,
                    rawId: `raw_${ref}`,
                    text: `small-${i}\nline2`,
                    tokens: 20,
                    toolName: "read_file",
                    kind: "file read",
                    head: `head ${i}`,
                });
            }
            adoptContentStore(s, cs);

            const rounds: ParsedStreamEvent[][] = [
                [
                    { kind: "usage", inputTokens: 320_000, cachedTokens: 300_000, outputTokens: 20 },
                    { kind: "tool_call", callId: "r1", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00001" }) },
                    { kind: "done", finishReason: "tool_calls" },
                ],
                [
                    { kind: "usage", inputTokens: 321_000, cachedTokens: 320_000, outputTokens: 20 },
                    { kind: "tool_call", callId: "r2", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00002" }) },
                    { kind: "done", finishReason: "tool_calls" },
                ],
                [
                    { kind: "usage", inputTokens: 322_000, cachedTokens: 321_000, outputTokens: 20 },
                    { kind: "tool_call", callId: "r3", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00003" }) },
                    { kind: "done", finishReason: "tool_calls" },
                ],
                [
                    // Round 4 executes 2 parallel calls cleanly before round cap trips on Round 5
                    { kind: "usage", inputTokens: 323_000, cachedTokens: 322_000, outputTokens: 20 },
                    { kind: "tool_call", callId: "r4a", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00004" }) },
                    { kind: "tool_call", callId: "r4b", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00005" }) },
                    { kind: "done", finishReason: "tool_calls" },
                ],
                [
                    { kind: "usage", inputTokens: 324_000, cachedTokens: 323_000, outputTokens: 20 },
                    { kind: "tool_call", callId: "r5", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00006" }) },
                    { kind: "done", finishReason: "tool_calls" },
                ],
                [
                    { kind: "usage", inputTokens: 325_000, cachedTokens: 324_000, outputTokens: 20 },
                    { kind: "text", delta: "Done." },
                    { kind: "done", finishReason: "stop" },
                ],
            ];
            const { adapter, builtRequests } = makeFakeLoopAdapter(rounds);
            const logs: string[] = [];
            const outChunks: string[] = [];
            for await (const chunk of runCompressLoop(
                emptyStream(),
                {
                    core,
                    config: cfg,
                    messages: [{ id: "u1", role: "user", contentType: "text", text: "hi" }],
                    session: s,
                    log: (m) => logs.push(m),
                    protocol: "google",
                },
                { contents: [] },
                { url: "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent", headers: {} },
                adapter,
                "sys",
            )) {
                outChunks.push(chunk.toString("utf8"));
            }
            const r5InputMsgs = builtRequests[3]!.msgs;
            const r4aRes = r5InputMsgs.find((m) => m.contentType === "tool-result" && m.toolCallId === "r4a");
            const r4bRes = r5InputMsgs.find((m) => m.contentType === "tool-result" && m.toolCallId === "r4b");
            assert.ok(r4aRes && !(r4aRes.text ?? "").includes("PAUSED"), "parallel call 1 in Round 4 must execute");
            assert.ok(r4bRes && !(r4bRes.text ?? "").includes("PAUSED"), "parallel call 2 in Round 4 must share 1 retrieve round");
            assert.ok(
                logs.some((l) => l.includes("paused acp_retrieve (in-turn retrieve round limit 4)")),
                "5th retrieve round (with only 5 hits < 8) must pause under IN_TURN_MAX_RETRIEVE_ROUNDS (4)",
            );
            assert.ok(
                outChunks.join("").includes("acp_retrieve PAUSED: reached 4 in-turn retrieval round(s)"),
                "round 5 marker must show 4-round pause",
            );
        }

        // Part B3: penultimate round (MAX_LOOP_ROUNDS - 1) BUDGET WARNING fires on BOTH acp_retrieve AND non-retrieve proxy tools
        {
            const s = createSession("loop-penultimate-budget-warning-all-tools");
            storeEffectiveCcr(s, { enabled: true, retrieveInlineTokens: 500 });
            let cs = contentStoreOf(s);
            cs = storeOriginal(cs, {
                ref: "m00001",
                rawId: "raw_m00001",
                text: "small-1\nline2",
                tokens: 20,
                toolName: "read_file",
                kind: "file read",
                head: "head 1",
            });
            adoptContentStore(s, cs);

            const rounds: ParsedStreamEvent[][] = [];
            for (let r = 1; r <= MAX_LOOP_ROUNDS - 2; r++) {
                rounds.push([
                    { kind: "usage", inputTokens: 320_000 + r * 100, cachedTokens: 319_000, outputTokens: 20 },
                    { kind: "tool_call", callId: `st_${r}`, name: "acp_status", arguments: JSON.stringify({ limit: r }) },
                    { kind: "done", finishReason: "tool_calls" },
                ]);
            }
            rounds.push([
                { kind: "usage", inputTokens: 325_000, cachedTokens: 324_000, outputTokens: 20 },
                { kind: "tool_call", callId: "r9_ret", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00001" }) },
                { kind: "tool_call", callId: "r9_stat", name: "acp_status", arguments: "{}" },
                { kind: "done", finishReason: "tool_calls" },
            ]);
            rounds.push([
                { kind: "usage", inputTokens: 326_000, cachedTokens: 325_000, outputTokens: 20 },
                { kind: "text", delta: "Final answer." },
                { kind: "done", finishReason: "stop" },
            ]);

            const { adapter, builtRequests } = makeFakeLoopAdapter(rounds);
            for await (const _chunk of runCompressLoop(
                emptyStream(),
                {
                    core,
                    config: cfg,
                    messages: [{ id: "u1", role: "user", contentType: "text", text: "hi" }],
                    session: s,
                    log: () => {},
                    protocol: "google",
                },
                { contents: [] },
                { url: "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent", headers: {} },
                adapter,
                "sys",
            )) {
                // drain
            }
            const r10Built = builtRequests[MAX_LOOP_ROUNDS - 2]!.msgs;
            const r9Ret = r10Built.find((m) => m.contentType === "tool-result" && m.toolCallId === "r9_ret");
            const r9Stat = r10Built.find((m) => m.contentType === "tool-result" && m.toolCallId === "r9_stat");
            assert.ok(
                r9Ret && (r9Ret.text ?? "").includes(`acp_retrieve BUDGET WARNING: round ${MAX_LOOP_ROUNDS - 1}/${MAX_LOOP_ROUNDS}`),
                "penultimate round must append BUDGET WARNING to acp_retrieve",
            );
            assert.ok(
                r9Stat && (r9Stat.text ?? "").includes(`acp_status BUDGET WARNING: round ${MAX_LOOP_ROUNDS - 1}/${MAX_LOOP_ROUNDS}`),
                "penultimate round must also append BUDGET WARNING to non-retrieve proxy tools",
            );
        }
    } finally {
        globalThis.fetch = origFetch;
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

test("reapDestroyedSubstrate and detectUnannouncedHistoryRewrite preserve remintMap-mapped live refs", () => {
    const HASH = "h_1234567890abcdef";
    const s = createSession("reap-preserves-remint");
    s.state.blocks.push({
        blockId: "b1",
        runId: "r1",
        tier: 1,
        summary: "dead seed",
        directMessageIds: ["h_gone_1"],
        effectiveMessageIds: ["h_gone_1"],
        directBlockIds: [],
        compressedTokens: 50,
        createdAt: 1000,
        survivedCount: 0,
        generation: "young",
        active: true,
    });
    s.state.remintMap = {
        [HASH]: `${HASH}_1`,
        [`${HASH}_1`]: `${HASH}_2`,
    };
    s.state.messageRefs.byRaw = {
        "h_gone_1": "m00001",
        [HASH]: "m00002",
        [`${HASH}_1`]: "m00003",
        [`${HASH}_2`]: "m00004",
        "h_other": "m00005",
    };
    s.state.messageRefs.byRef = {
        "m00001": "h_gone_1",
        "m00002": HASH,
        "m00003": `${HASH}_1`,
        "m00004": `${HASH}_2`,
        "m00005": "h_other",
    };

    const reaped = reapDestroyedSubstrate(
        s,
        new Set(["b1"]),
        new Set([HASH, `${HASH}_1`, "h_other"]),
        () => {},
    );
    assert.deepEqual(reaped, ["b1"]);
    assert.equal(s.state.messageRefs.byRaw[`${HASH}_1`], "m00003", "reminted live id must not be pruned");
    assert.equal(s.state.messageRefs.byRaw[`${HASH}_2`], "m00004", "chained reminted live id must not be pruned");
    assert.equal(s.state.messageRefs.byRaw["h_gone_1"], undefined, "genuinely missing ref must still prune");
    assert.deepEqual(s.state.deadRefs, ["m00001"], "only genuinely absent ref becomes dead");

    // Verify detectUnannouncedHistoryRewrite recognizes pre-remint incoming IDs via remintMap.
    const knownBefore = new Set<string>(Array.from({ length: 18 }, (_, i) => `h_plain_${i}`));
    knownBefore.add(`${HASH}_1`);
    knownBefore.add(`${HASH}_2`);
    const incoming = [...Array.from({ length: 18 }, (_, i) => `h_plain_${i}`), HASH, `${HASH}_1`];
    const rewrite = detectUnannouncedHistoryRewrite(s, knownBefore, incoming);
    assert.equal(rewrite.knownIncoming, 20, "remintMap-mapped incoming ids count as known");
    assert.equal(rewrite.detected, false);
});

test("Round-1 parallel acp_retrieve / search_context bursts enforce caps + pressure guard and consolidate visibility markers", async () => {
    const core = createCore();
    const limit = 512_000;
    const cfg = defaultConfig(limit);
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(emptyStream(), { status: 200 })) as typeof fetch;

    try {
        // 1. Round-1 acp_retrieve hit cap (12 parallel calls at 60% usage -> 8 execute, 4 pause, 1 consolidated retrieve marker + 1 PAUSED marker)
        {
            const s = createSession("round1-retrieve-hit-cap-12");
            storeEffectiveCcr(s, { enabled: true, retrieveInlineTokens: 500 });
            let cs = contentStoreOf(s);
            for (let i = 1; i <= 12; i++) {
                const ref = `m${String(i).padStart(5, "0")}`;
                cs = storeOriginal(cs, {
                    ref,
                    rawId: `raw_${ref}`,
                    text: `small-${i}\nline2`,
                    tokens: 20,
                    toolName: "read_file",
                    kind: "file read",
                    head: `head ${i}`,
                });
            }
            adoptContentStore(s, cs);

            const rounds: ParsedStreamEvent[][] = [
                [
                    { kind: "usage", inputTokens: 300_000, cachedTokens: 290_000, outputTokens: 30 },
                    ...Array.from({ length: 12 }, (_, idx) => ({
                        kind: "tool_call" as const,
                        callId: `r1_h${idx + 1}`,
                        name: "acp_retrieve",
                        arguments: JSON.stringify({ ref: `m${String(idx + 1).padStart(5, "0")}` }),
                    })),
                    { kind: "done", finishReason: "tool_calls" },
                ],
                [
                    { kind: "usage", inputTokens: 301_000, cachedTokens: 300_000, outputTokens: 20 },
                    { kind: "text", delta: "Done." },
                    { kind: "done", finishReason: "stop" },
                ],
            ];
            const { adapter, builtRequests } = makeFakeLoopAdapter(rounds);
            const logs: string[] = [];
            const outChunks: string[] = [];
            for await (const chunk of runCompressLoop(
                emptyStream(),
                {
                    core,
                    config: cfg,
                    messages: [{ id: "u1", role: "user", contentType: "text", text: "hi" }],
                    session: s,
                    log: (m) => logs.push(m),
                    protocol: "google",
                },
                { contents: [] },
                { url: "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent", headers: {} },
                adapter,
                "sys",
            )) {
                outChunks.push(chunk.toString("utf8"));
            }
            const out = outChunks.join("");
            const r2Msgs = builtRequests[0]!.msgs;
            for (let i = 1; i <= 8; i++) {
                const res = r2Msgs.find((m) => m.contentType === "tool-result" && m.toolCallId === `r1_h${i}`);
                assert.ok(res && (res.text ?? "").includes(`[acp-retrieved #m${String(i).padStart(5, "0")}`), `call ${i} must execute`);
            }
            for (let i = 9; i <= 12; i++) {
                const res = r2Msgs.find((m) => m.contentType === "tool-result" && m.toolCallId === `r1_h${i}`);
                assert.ok(res && (res.text ?? "").includes("acp_retrieve PAUSED: reached 8 in-turn retrieval(s)"), `call ${i} must pause in Round 1`);
            }
            assert.equal(logs.filter((l) => l.includes("paused acp_retrieve (in-turn retrieve hit limit 8)")).length, 4);
            const markerLines = out.split("\n").filter((l) => l.startsWith("MARKER:"));
            assert.equal(markerLines.length, 2, `expected 1 consolidated retrieve marker + 1 deduplicated PAUSED marker, got: ${JSON.stringify(markerLines)}`);
            assert.match(markerLines[0]!, /^MARKER:acp_retrieve:\[acp-retrieved 8 slice\(s\): #m00001, #m00002, #m00003, #m00004 \(\+4 more\)\]$/);
            assert.match(markerLines[1]!, /^MARKER:acp_retrieve:\[acp_retrieve PAUSED: reached 8 in-turn retrieval\(s\) \(budget 8\)/);
            const builtConsolidated = buildVisibilityMarker("acp_retrieve", markerLines[0]!.slice("MARKER:acp_retrieve:".length));
            assert.match(builtConsolidated.trimStart(), MARKER_LINE, "consolidated retrieve marker must match MARKER_LINE");
            assert.equal(stripMarkerLines(builtConsolidated).trim(), "", "consolidated retrieve marker must strip cleanly on replay");
        }

        // 2. Round-1 high-context-pressure burst repro (8e7139dd: 452K/512K = 88.3%, 12 parallel ~2.6K-tok retrieves -> blocks at 90% BEFORE hitting 8-call cap)
        {
            const s = createSession("round1-high-pressure-burst");
            storeEffectiveCcr(s, { enabled: true, retrieveInlineTokens: 5_000 });
            let cs = contentStoreOf(s);
            const sliceText = Array.from({ length: 80 }, (_, ln) => `line-${ln} ` + "x".repeat(120)).join("\n"); // ~10.4K chars (~2.6K tok)
            for (let i = 1; i <= 12; i++) {
                const ref = `m${String(i).padStart(5, "0")}`;
                cs = storeOriginal(cs, {
                    ref,
                    rawId: `raw_${ref}`,
                    text: sliceText,
                    tokens: 2_600,
                    toolName: "read_file",
                    kind: "file read",
                    head: `head ${i}`,
                });
            }
            adoptContentStore(s, cs);

            const rounds: ParsedStreamEvent[][] = [
                [
                    { kind: "usage", inputTokens: 452_000, cachedTokens: 420_000, outputTokens: 40 },
                    ...Array.from({ length: 12 }, (_, idx) => ({
                        kind: "tool_call" as const,
                        callId: `hp_${idx + 1}`,
                        name: "acp_retrieve",
                        arguments: JSON.stringify({ ref: `m${String(idx + 1).padStart(5, "0")}` }),
                    })),
                    { kind: "done", finishReason: "tool_calls" },
                ],
                [
                    { kind: "usage", inputTokens: 465_000, cachedTokens: 452_000, outputTokens: 20 },
                    { kind: "text", delta: "Done." },
                    { kind: "done", finishReason: "stop" },
                ],
            ];
            const { adapter, builtRequests } = makeFakeLoopAdapter(rounds);
            const logs: string[] = [];
            const outChunks: string[] = [];
            for await (const chunk of runCompressLoop(
                emptyStream(),
                {
                    core,
                    config: cfg,
                    messages: [{ id: "u1", role: "user", contentType: "text", text: "hi" }],
                    session: s,
                    log: (m) => logs.push(m),
                    protocol: "google",
                },
                { contents: [] },
                { url: "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent", headers: {} },
                adapter,
                "sys",
            )) {
                outChunks.push(chunk.toString("utf8"));
            }
            const r2Msgs = builtRequests[0]!.msgs;
            const executed = r2Msgs.filter((m) => m.contentType === "tool-result" && (m.text ?? "").includes("[acp-retrieved #"));
            const paused = r2Msgs.filter((m) => m.contentType === "tool-result" && (m.text ?? "").includes("acp_retrieve PAUSED: context is at"));
            assert.ok(executed.length >= 2 && executed.length < 12, `expected partial execution before 90% cutoff, got executed=${executed.length}`);
            assert.equal(executed.length + paused.length, 12);
            assert.ok(logs.some((l) => l.includes("blocked acp_retrieve under high context pressure")));
            const markerLines = outChunks.join("").split("\n").filter((l) => l.startsWith("MARKER:"));
            assert.equal(markerLines.length, 2, `expected 1 consolidated retrieve marker + 1 PAUSED marker, got: ${JSON.stringify(markerLines)}`);
        }

        // 3. Round-1 search_context burst (11 distinct queries -> 8 execute, 3 pause, 1 consolidated search marker + 1 PAUSED marker)
        {
            const s = createSession("round1-search-burst-11");
            s.state = {
                ...createInitialState(),
                blocks: [
                    {
                        blockId: "b1",
                        runId: "r1",
                        tier: 1,
                        summary: "src/alpha.ts src/beta.ts src/gamma.ts auth cache ledger",
                        directMessageIds: ["d1"],
                        effectiveMessageIds: ["d1"],
                        directBlockIds: [],
                        compressedTokens: 100,
                        createdAt: 1000,
                        survivedCount: 0,
                        generation: "young",
                        active: true,
                    },
                ],
            };
            const rounds: ParsedStreamEvent[][] = [
                [
                    { kind: "usage", inputTokens: 200_000, cachedTokens: 190_000, outputTokens: 30 },
                    ...Array.from({ length: 11 }, (_, idx) => ({
                        kind: "tool_call" as const,
                        callId: `sc_${idx + 1}`,
                        name: "search_context",
                        arguments: JSON.stringify({ query: `unique_q_${idx + 1}` }),
                    })),
                    { kind: "done", finishReason: "tool_calls" },
                ],
                [
                    { kind: "usage", inputTokens: 202_000, cachedTokens: 200_000, outputTokens: 20 },
                    { kind: "text", delta: "Done." },
                    { kind: "done", finishReason: "stop" },
                ],
            ];
            const { adapter, builtRequests } = makeFakeLoopAdapter(rounds);
            const logs: string[] = [];
            const outChunks: string[] = [];
            for await (const chunk of runCompressLoop(
                emptyStream(),
                {
                    core,
                    config: cfg,
                    messages: [{ id: "u1", role: "user", contentType: "text", text: "hi" }],
                    session: s,
                    log: (m) => logs.push(m),
                    protocol: "google",
                },
                { contents: [] },
                { url: "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent", headers: {} },
                adapter,
                "sys",
            )) {
                outChunks.push(chunk.toString("utf8"));
            }
            const out = outChunks.join("");
            const r2Msgs = builtRequests[0]!.msgs;
            for (let i = 1; i <= 8; i++) {
                const res = r2Msgs.find((m) => m.contentType === "tool-result" && m.toolCallId === `sc_${i}`);
                assert.ok(res && !(res.text ?? "").includes("PAUSED"), `search ${i} must execute`);
            }
            for (let i = 9; i <= 11; i++) {
                const res = r2Msgs.find((m) => m.contentType === "tool-result" && m.toolCallId === `sc_${i}`);
                assert.ok(res && (res.text ?? "").includes("search_context PAUSED: reached 8 in-turn search(es)"), `search ${i} must pause`);
            }
            assert.equal(logs.filter((l) => l.includes("paused search_context (in-turn search hit limit 8)")).length, 3);
            const markerLines = out.split("\n").filter((l) => l.startsWith("MARKER:"));
            assert.equal(markerLines.length, 2, `expected 1 consolidated search marker + 1 PAUSED marker, got: ${JSON.stringify(markerLines)}`);
            assert.equal(markerLines[0], "MARKER:search_context:[Searched 8 queries in folded context]");
            assert.match(markerLines[1]!, /^MARKER:search_context:\[search_context PAUSED: reached 8 in-turn search\(es\) \(budget 8\)/);
            const builtSearch = buildVisibilityMarker("search_context", markerLines[0]!.slice("MARKER:search_context:".length));
            assert.match(builtSearch.trimStart(), MARKER_LINE, "consolidated search marker must match MARKER_LINE");
            assert.equal(stripMarkerLines(builtSearch).trim(), "", "consolidated search marker must strip cleanly on replay");
        }
    } finally {
        globalThis.fetch = origFetch;
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});
