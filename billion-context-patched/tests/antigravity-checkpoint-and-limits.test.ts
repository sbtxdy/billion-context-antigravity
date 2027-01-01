import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
    assignRefs,
    coveredMessageIds,
    createCore,
    createInitialState,
    defaultConfig,
    emptyRefMap,
    refForRaw,
    type CoreMessage,
} from "acp-kernel";
import { coreToGoogle, GOOGLE_SIGNATURE_BYPASS, googleToCore, type BiliMessage, type GooglePart, type GoogleRequestBody } from "acp-kernel/wire";
import { resolveRequestConfig } from "../src/compress-settings.ts";
import { parseCompressSettings, parseRouteEntry, resolveModelEntryOnRoute, type ModelEntry, type ProviderRoutes, type ProxyOptions } from "../src/config.ts";
import {
    runCompressLoop,
    type CompressLoopAdapter,
    type LoopCtx,
    type ParsedStreamEvent,
} from "../src/loop/core.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { startServer } from "../src/server.ts";
import { compactCommittedCompressLoopRecords } from "../src/server/relay-google-wire.ts";
import {
    V1_CHECKPOINT_WITNESS_TTL_MS,
    _resetSessionsForTest,
    clearV1CheckpointWitness,
    createSession,
    evaluateV1CheckpointWitnessPreTurn,
    getSession,
    readV1CheckpointWitness,
    recordV1CheckpointWitness,
    snapshotMessages,
} from "../src/session.ts";
import { extractV1CheckpointConvId } from "../src/v1internal.ts";

process.env.NODE_ENV = "test";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const AG_ORIGIN = "https://daily-cloudcode-pa.googleapis.com";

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

test("P0 config: bili-antigravity.json calibrates Gemini 4 to 512000, keeps Claude at 840000, and enables protectedLatestTools", () => {
    const raw = JSON.parse(readFileSync(path.join(REPO_ROOT, "bili-antigravity.json"), "utf8")) as {
        providers: Record<string, {
            compress?: Record<string, unknown>;
            models?: Record<string, { context?: number; output?: number; compress?: Record<string, unknown> }>;
        }>;
    };
    const ag = raw.providers[AG_ORIGIN];
    assert.ok(ag, "Antigravity provider block must exist");
    assert.equal(ag.compress?.modelContextLimit, 512_000);
    assert.deepEqual(ag.compress?.protectedLatestTools, [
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
    ]);

    const parsedAg = parseRouteEntry(ag);
    assert.ok(parsedAg, "Antigravity route entry parses");
    const geminiSamples = [
        "gemini-4-neon-xhigh",
        "gemini-4-neon",
        "gemini-pro-orchestrator-neon",
        "gemini-4-carbon-xhigh",
        "gemini-4-argon-high",
        "gemini-4-helix-xhigh",
        "gemini-4-hydrogen",
        "gemini-4-hydrogen-xhigh",
        "gemini-4-hydrogen-tiered-high",
        "gemini-4-hydrogen-sonar",
    ];
    const claudeSamples = [
        "claude-opus-5-5-high",
        "claude-opus-5-5",
        "claude-opus-4-6",
        "claude-sonnet-4-6",
        "claude-sonnet-5-5",
        "claude-haiku-5-5",
        "claude-fable-5-2",
    ];
    for (const m of geminiSamples) {
        const entry: ModelEntry | undefined = resolveModelEntryOnRoute(parsedAg, m).entry;
        assert.equal(entry?.context, 512_000, `${m} must resolve to decimal 512000 ceiling`);
    }
    assert.equal(resolveModelEntryOnRoute(parsedAg, "gemini-4-hydrogen").entry?.compress?.nudgeMinUsage, "60%");
    assert.equal(resolveModelEntryOnRoute(parsedAg, "gemini-4-hydrogen-xhigh").entry?.compress?.nudgeMinUsage, "60%");
    for (const m of claudeSamples) {
        const entry: ModelEntry | undefined = resolveModelEntryOnRoute(parsedAg, m).entry;
        assert.equal(entry?.context, 840_000, `${m} must resolve to 840000`);
    }
});

test("P0 headroom guard: deferInLoopFoldRefresh defers at 390K & 450K (<92% projected) and refreshes at 472K or large Round-1 delta (>=92% projected) on 512000 window", async () => {
    const core = createCore();
    const limit = 512_000;
    const cfg = defaultConfig(limit);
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

    const runCase = async (
        sessionId: string,
        preFoldTokens: number,
        compressArgsContent: string,
        reasoningText?: string,
    ): Promise<{ refreshCalls: number; builtRequests: Array<{ roundIdx: number; msgs: CoreMessage[] }>; finalLastInputTokens: number }> => {
        const sess = createSession(sessionId);
        sess.state.messageRefs = { byRaw: { ...assigned.map.byRaw }, byRef: { ...assigned.map.byRef } };
        sess.stats.lastInputTokens = preFoldTokens;
        sess.stats.lastInputTokensSource = "usage";

        const origFetch = globalThis.fetch;
        globalThis.fetch = (async () => new Response(emptyStream(), { status: 200 })) as typeof fetch;
        let refreshCalls = 0;
        try {
            const round1Events: ParsedStreamEvent[] = [
                { kind: "usage", inputTokens: preFoldTokens, cachedTokens: preFoldTokens - 10_000, outputTokens: 120 },
                ...(reasoningText ? [{ kind: "reasoning" as const, delta: reasoningText }] : []),
                {
                    kind: "tool_call",
                    callId: `c_${sessionId}`,
                    name: "compress",
                    arguments: JSON.stringify({ content: compressArgsContent }),
                },
                { kind: "done", finishReason: "tool_calls" },
            ];
            const rounds: ParsedStreamEvent[][] = [
                round1Events,
                [
                    { kind: "usage", inputTokens: refreshCalls > 0 ? 190_000 : preFoldTokens + 2_000, cachedTokens: 12_000, outputTokens: 80 },
                    { kind: "text", delta: "Done." },
                    { kind: "done", finishReason: "stop" },
                ],
            ];
            const { adapter, builtRequests } = makeFakeLoopAdapter(rounds);
            const ctx: LoopCtx = {
                core,
                config: cfg,
                messages: baseMsgs,
                compressMessages: baseMsgs,
                session: sess,
                log: () => {},
                protocol: "google",
                upstreamOrigin: AG_ORIGIN,
                deferInLoopFoldRefresh: true,
                refreshFolded: async (cur) => {
                    refreshCalls += 1;
                    // Also adjust Round-2 mock usage to reflect post-fold settlement
                    rounds[1]![0] = { kind: "usage", inputTokens: 190_000, cachedTokens: 12_000, outputTokens: 80 };
                    return cur.slice(-3);
                },
            };
            for await (const _chunk of runCompressLoop(
                emptyStream(),
                ctx,
                { contents: [] },
                { url: `${AG_ORIGIN}/v1internal:streamGenerateContent`, headers: {} },
                adapter,
                "sys",
            )) {
                // drain
            }
            return { refreshCalls, builtRequests, finalLastInputTokens: sess.stats.lastInputTokens };
        } finally {
            globalThis.fetch = origFetch;
        }
    };

    const smallSummary = "m00001–m00006 Early exploration\nSummary with exact path src/loop/core.ts:2060 and metrics.";

    // 1. 390K / 512K = 76.2% -> defers refresh
    const res390 = await runCase("p0-defer-390k", 390_000, smallSummary);
    assert.equal(res390.refreshCalls, 0, "390K (<92% of 512K) must defer Round-2 fold refresh");

    // 2. 450K / 512K = 87.9% + small compress call (~450.1K < 471K) -> defers cleanly instead of causing double miss
    const res450 = await runCase("p0-defer-450k", 450_000, smallSummary);
    assert.equal(res450.refreshCalls, 0, "450K with small Round-1 delta (<92% projected & >32K headroom) must defer Round-2 fold refresh");

    // 3. 472K / 512K = 92.2% (>=92%) -> refreshes immediately
    const res472 = await runCase("p0-refresh-472k", 472_000, smallSummary);
    assert.equal(res472.refreshCalls, 1, "472K (>=92% of 512K) must refresh immediately in Round 2");
    assert.equal(res472.builtRequests.length, 1);
    assert.equal(res472.builtRequests[0]!.msgs.length, 3, "Round 2 must send refreshed post-fold view");
    assert.equal(res472.finalLastInputTokens, 190_000, "Round 2 settles post-fold lower token count");

    // 4. 458K + huge Round-1 reasoning (~16K tok) => projected ~474K (>=92% of 512K) -> refreshes immediately!
    const hugeReasoning = makeText("round1-thinking-burst", 64_000);
    const resProjected = await runCase("p0-refresh-projected-458k", 458_000, smallSummary, hugeReasoning);
    assert.equal(resProjected.refreshCalls, 1, "458K + ~16K Round-1 loop frames (>=92% projected) must refresh immediately");
});

test("P1 unit: extractV1CheckpointConvId, recordV1CheckpointWitness, TTL expiry, and clearV1CheckpointWitness", () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    _resetSessionsForTest();
    try {
        const uuid1 = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
        const uuid2 = "11111111-2222-4333-8444-555555555555";
        assert.equal(
            extractV1CheckpointConvId(
                { requestId: `checkpoint/${uuid2}` },
                { systemInstruction: { parts: [{ text: `<user_information>\nConversation ID: ${uuid1}\n</user_information>` }] } },
            ),
            uuid1,
            "systemInstruction Conversation ID wins over requestId",
        );
        assert.equal(
            extractV1CheckpointConvId({ requestId: `checkpoint/${uuid2}` }, { systemInstruction: { parts: [{ text: "plain" }] } }),
            uuid2,
            "falls back to UUID inside meta.requestId",
        );
        assert.equal(extractV1CheckpointConvId({ requestId: "checkpoint/not-a-uuid" }, {}), undefined);

        // Unseen session -> no-op, never conjures a phantom session
        assert.equal(recordV1CheckpointWitness(uuid1, { model: "gemini-4-neon" }), false);

        // Empty session (0 refs, 0 active blocks) -> no-op
        const emptySess = getSession(uuid1, { protocol: "google", upstreamOrigin: AG_ORIGIN });
        assert.equal(recordV1CheckpointWitness(uuid1, { model: "gemini-4-neon" }), false);
        assert.equal(readV1CheckpointWitness(emptySess), undefined);

        // Active session with refs -> records witness, expires after TTL, and supports explicit clear
        const t0 = 1_700_000_000_000;
        const assigned = assignRefs(
            [
                { id: "r1", role: "user", contentType: "text", text: "hello" },
                { id: "r2", role: "assistant", contentType: "text", text: "world" },
            ],
            { existing: emptyRefMap(), nextIndex: 1 },
        );
        emptySess.state.messageRefs = assigned.map;
        assert.equal(recordV1CheckpointWitness(uuid1, { model: "gemini-4-neon", now: t0 }), true);
        const w = readV1CheckpointWitness(emptySess);
        assert.ok(w);
        assert.equal(w.knownRefsAtCheckpoint, 2);
        assert.equal(w.activeBlocksAtCheckpoint, 0);
        assert.equal(w.nonShrinkTurns, 0);

        const expired = evaluateV1CheckpointWitnessPreTurn(
            emptySess,
            new Set(["r1", "r2"]),
            ["new1"],
            null,
            t0 + V1_CHECKPOINT_WITNESS_TTL_MS + 1,
        );
        assert.equal(expired.action, "expired");
        assert.equal(readV1CheckpointWitness(emptySess), undefined, "expired witness cleared");

        assert.equal(recordV1CheckpointWitness(uuid1, { model: "gemini-4-neon", now: t0 }), true);
        clearV1CheckpointWitness(emptySess);
        assert.equal(readV1CheckpointWitness(emptySess), undefined, "clearV1CheckpointWitness removes witness");
    } finally {
        _resetSessionsForTest();
    }
});

test("P1 e2e: Antigravity checkpoint 2xx records witness and forces pre-turn rebase on 2-message replacement; 500/413/non-landing do not", async () => {
    const CONV_REBASE = "3f9c1a6e-4b2d-4e8a-9c1f-2d5e8b7a6c4d";
    const CONV_NOLAND = "4a8b2c7d-5e3f-4a9b-8c2d-3e6f9a8b7c5e";
    const MODEL = "gemini-4-argon-high";

    let checkpointStatus = 200;
    const upstreamCalls: Array<{ path: string; raw: string }> = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const reqPath = req.url ?? "";
            upstreamCalls.push({ path: reqPath, raw });
            const parsed = JSON.parse(raw) as { requestType?: string };
            if (parsed.requestType === "checkpoint" && checkpointStatus !== 200) {
                res.writeHead(checkpointStatus, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: { code: checkpointStatus, message: "upstream checkpoint failed" } }));
                return;
            }
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            res.write(`data: ${JSON.stringify({
                response: {
                    candidates: [{ index: 0, content: { role: "model", parts: [{ text: "ok from upstream" }] }, finishReason: "STOP" }],
                    usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 10, totalTokenCount: 130 },
                },
                traceId: "trace-test",
                metadata: {},
            })}\n\n`);
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const upstreamOrigin = `http://127.0.0.1:${upstreamPort}`;

    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [upstreamOrigin]: { models: { [MODEL]: { context: 10_000 } } } },
        modelContextLimit: 10_000,
        kernelConfig: defaultConfig(10_000),
        compress: { injectTool: true, injectNudge: true },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    } as unknown as ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    const drive = async (body: unknown): Promise<{ status: number; text: string }> => {
        const resp = await fetch(`http://127.0.0.1:${proxyPort}/bili/${upstreamOrigin}/v1internal:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
        });
        return { status: resp.status, text: await resp.text() };
    };

    const seedSessionWithFold = (convId: string, objective?: string) => {
        const contents: Array<{ role: string; parts: Array<{ text: string }> }> = [];
        for (let i = 0; i < 6; i++) {
            contents.push({
                role: i % 2 === 0 ? "user" : "model",
                // A folded copy of the same resume request causes pre-rebase ID stabilization.
                parts: [{ text: objective && i === 0 ? objective : objective && i === 2
                    ? "<USER_REQUEST>继续</USER_REQUEST>" : `SEED-${i} ` + makeText(`seed-${i}`, objective && i < 4 ? 2700 : 1600) }],
            });
        }
        const sys = { parts: [{ text: `<user_information>\nConversation ID: ${convId}\n</user_information>` }] };
        const { msgs } = googleToCore({ contents, systemInstruction: sys } as GoogleRequestBody);
        const sess = getSession(convId, { protocol: "google", upstreamOrigin });
        sess.stats.requests = 3;
        const core = createCore();
        const cfg = { ...defaultConfig(10_000), preserveRecentMessages: 1, preserveRecentTokens: 100 };
        const turn = core.processTurn({ messages: msgs, state: sess.state, config: cfg, tokenCount: 4_000, renderTags: "text-only" });
        sess.state = turn.state;
        const applied = core.applyCompression({
            ranges: [{ startRef: "m00001", endRef: "m00004", summary: "Early seed turns covering src/v1internal.ts:96 and metrics." }],
            state: sess.state,
            config: cfg,
            messages: turn.messages,
        });
        assert.equal(applied.result.errors.length, 0, `seed compression errors: ${applied.result.errors.join("; ")}`);
        sess.state = applied.state;
        snapshotMessages(sess, msgs);
        return { sess, contents, sys };
    };

    try {
        // Case A: checkpoint witness + 2-message post-checkpoint replacement -> clean pre-turn rebase
        const s1 = seedSessionWithFold(CONV_REBASE);
        assert.equal(s1.sess.state.blocks.filter((b) => b.active).length, 1);

        // A1. Upstream HTTP 500 on checkpoint -> must NOT record witness
        checkpointStatus = 500;
        const cp500 = await drive({
            project: "aicode-consumers",
            requestId: `checkpoint/${CONV_REBASE}`,
            model: MODEL,
            requestType: "checkpoint",
            request: { contents: [{ role: "user", parts: [{ text: "checkpoint probe" }] }] },
        });
        assert.equal(cp500.status, 500);
        assert.equal(readV1CheckpointWitness(s1.sess), undefined, "HTTP 500 checkpoint must not record witness");

        // A2. Local 413 on giant unshrinkable checkpoint -> must NOT record witness
        checkpointStatus = 200;
        const cp413 = await drive({
            project: "aicode-consumers",
            requestId: `checkpoint/${CONV_REBASE}`,
            model: MODEL,
            requestType: "checkpoint",
            request: { contents: [{ role: "user", parts: [{ text: "GIANT " + "x".repeat(48_000) }] }] },
        });
        assert.equal(cp413.status, 413);
        assert.equal(readV1CheckpointWitness(s1.sess), undefined, "local 413 checkpoint must not record witness");

        // A3. Upstream HTTP 200 checkpoint (using requestId UUID fallback without systemInstruction Conversation ID) -> records witness
        const cp200 = await drive({
            project: "aicode-consumers",
            requestId: `checkpoint/${CONV_REBASE}`,
            model: MODEL,
            requestType: "checkpoint",
            request: { contents: [{ role: "user", parts: [{ text: "small checkpoint ok" }] }] },
        });
        assert.equal(cp200.status, 200);
        const w1 = readV1CheckpointWitness(s1.sess);
        assert.ok(w1, "HTTP 200 checkpoint must record witness");
        assert.equal(w1.knownRefsAtCheckpoint, 6);
        assert.equal(w1.activeBlocksAtCheckpoint, 1);

        // A4. Next agent turn sends only 2 brand-new messages (knownIncoming === 0, incomingTotal === 2)
        // which detectPreTurnHistoryRewrite alone misses (<3 msgs & 0 known overlap)
        const agentAfterCp = await drive({
            project: "aicode-consumers",
            requestId: `agent/${CONV_REBASE}`,
            model: MODEL,
            requestType: "agent",
            request: {
                systemInstruction: s1.sys,
                contents: [
                    { role: "model", parts: [{ text: "Native checkpoint summary of prior conversation." }] },
                    { role: "user", parts: [{ text: "Continue the task now." }] },
                ],
                generationConfig: { maxOutputTokens: 4096 },
            },
        });
        assert.equal(agentAfterCp.status, 200, agentAfterCp.text.slice(0, 300));
        assert.equal(s1.sess.state.blocks.length, 0, "old active block cleared by pre-turn rebase");
        const archive = s1.sess.metadata.preCompactionArchive as Record<string, unknown> | undefined;
        assert.ok(archive && archive.b1 !== undefined, "b1 moved to preCompactionArchive");
        assert.equal(readV1CheckpointWitness(s1.sess), undefined, "witness cleared after rebase");
        const bnd = s1.sess.metadata.nativeCompactionBoundary as { pendingRebase?: boolean; rebasedAt?: number } | undefined;
        assert.equal(bnd?.pendingRebase, false, "nativeCompactionBoundary marked rebased");
        assert.equal(typeof bnd?.rebasedAt, "number");
        const conflicts = s1.sess.metadata.conflictEvents as Array<{ kind: string }> | undefined;
        assert.ok(conflicts?.some((c) => c.kind === "native-compaction"), "conflict ledger records native-compaction");
        assert.ok(!conflicts?.some((c) => c.kind === "unannounced-rewrite"), "must NOT misclassify as unannounced-rewrite");
        // Ref floor pinned above m00006 so newly allocated refs are >= m00007
        const newRefs = Object.keys(s1.sess.state.messageRefs.byRef);
        assert.ok(newRefs.every((r) => Number(r.slice(1)) >= 7), `ref floor pinned above m00006, got: ${newRefs.join(",")}`);
        assert.ok((s1.sess.state.deadRefs?.length ?? 0) >= 6, "dropped refs tombstoned into deadRefs");

        // Case B: speculative / non-landing checkpoint -> full history replay preserves blocks & clears witness after 2 turns
        const s2 = seedSessionWithFold(CONV_NOLAND);
        const cpB = await drive({
            project: "aicode-consumers",
            requestId: `checkpoint/${CONV_NOLAND}`,
            model: MODEL,
            requestType: "checkpoint",
            request: { contents: [{ role: "user", parts: [{ text: "speculative checkpoint" }] }] },
        });
        assert.equal(cpB.status, 200);
        assert.ok(readV1CheckpointWitness(s2.sess));

        const replayTurn1 = await drive({
            project: "aicode-consumers",
            requestId: `agent/${CONV_NOLAND}-1`,
            model: MODEL,
            requestType: "agent",
            request: {
                systemInstruction: s2.sys,
                contents: [
                    ...s2.contents,
                    { role: "user", parts: [{ text: "Follow-up without compaction landing." }] },
                ],
                generationConfig: { maxOutputTokens: 4096 },
            },
        });
        assert.equal(replayTurn1.status, 200);
        assert.equal(s2.sess.state.blocks.filter((b) => b.active).length, 1, "active block must survive non-landing turn 1");
        assert.equal(readV1CheckpointWitness(s2.sess)?.nonShrinkTurns, 1);

        const replayTurn2 = await drive({
            project: "aicode-consumers",
            requestId: `agent/${CONV_NOLAND}-2`,
            model: MODEL,
            requestType: "agent",
            request: {
                systemInstruction: s2.sys,
                contents: [
                    ...s2.contents,
                    { role: "user", parts: [{ text: "Follow-up turn 2 without compaction landing." }] },
                ],
                generationConfig: { maxOutputTokens: 4096 },
            },
        });
        assert.equal(replayTurn2.status, 200);
        assert.equal(s2.sess.state.blocks.filter((b) => b.active).length, 1, "active block must survive non-landing turn 2");
        assert.equal(readV1CheckpointWitness(s2.sess), undefined, "witness cleared after 2 non-shrinking turns");
        assert.equal(s2.sess.metadata.conflictEvents, undefined, "no false conflict recorded on non-landing checkpoint");
        assert.doesNotMatch(upstreamCalls.at(-1)!.raw, /Prior checkpoint history/);

        // A verified open user objective survives only as a bounded historical
        // note in the new user turn, never as a tool, system rule or old ref.
        const id = "548a2ad7-9a71-44bf-afe8-d1aed691de07";
        const goal = "修复缓存统计的归档重复计数";
        const s3 = seedSessionWithFold(id, goal);
        s3.sess.state.blocks[0]!.summary = "Open objectives: " + goal + " (m00001)\nDecisions: never-copy-this (b1)";
        const cpC = await drive({ project: "test", requestId: "checkpoint/" + id, model: MODEL, requestType: "checkpoint",
            request: { contents: [{ role: "user", parts: [{ text: "checkpoint" }] }] } });
        assert.equal(cpC.status, 200);
        assert.equal(readV1CheckpointWitness(s3.sess)?.sameOrigin, true);
        const resume = { project: "test", requestId: "agent/" + id, model: MODEL, requestType: "agent", request: {
            systemInstruction: s3.sys,
            contents: [{ role: "model", parts: [{ text: "Prior conversation compacted." }] },
                { role: "user", parts: [{ text: "<USER_REQUEST>继续</USER_REQUEST>" }] }],
            generationConfig: { maxOutputTokens: 4096 },
        } };
        for (let i = 0; i < 2; ++i) {
            assert.equal((await drive(resume)).status, 200);
            const raw = upstreamCalls.at(-1)!.raw;
            const request = JSON.parse(raw).request;
            assert.equal(raw.split(goal).length - 1, 1);
            assert.doesNotMatch(JSON.stringify(request.systemInstruction), /Prior checkpoint history|重复计数/);
            const turn = request.contents.at(-1);
            assert.equal(turn.role, "user");
            assert.match(JSON.stringify(turn), /Prior checkpoint history only/);
            assert.doesNotMatch(raw, /never-copy-this/);
            // The fixed tool instructions have their own m00001 example.
            assert.doesNotMatch(JSON.stringify(request.contents), /m0000[1-6]\b/);
            assert.equal(s3.sess.state.blocks.length, 0);
            assert.equal(readV1CheckpointWitness(s3.sess), undefined);
        }
    } finally {
        proxy.close();
        upstream.close();
        _resetSessionsForTest();
    }
});

test("P2 protectedLatestTools: bili-antigravity.json protects latest update_steps pair while allowing older update_steps to fold", () => {
    const raw = JSON.parse(readFileSync(path.join(REPO_ROOT, "bili-antigravity.json"), "utf8")) as {
        compress?: Record<string, unknown>;
        providers: ProviderRoutes;
    };
    const globalCompress = parseCompressSettings(raw.compress);
    const resolved = resolveRequestConfig(
        defaultConfig(512_000),
        raw.providers,
        AG_ORIGIN,
        "gemini-4-neon-xhigh",
        512_000,
        globalCompress,
    );
    assert.deepEqual(resolved.protectedLatestTools, [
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
    ]);

    const cfg = { ...resolved, preserveRecentMessages: 0, preserveRecentTokens: 0 };
    const msgs: CoreMessage[] = [
        { id: "u0", role: "user", contentType: "text", text: "Start multi-step migration" },
        { id: "tc1", role: "assistant", contentType: "tool-call", toolName: "update_steps", toolCallId: "step-1", text: "{\"steps\":[{\"title\":\"Step 1\",\"status\":\"in_progress\"}]}" },
        { id: "tr1", role: "tool", contentType: "tool-result", toolName: "update_steps", toolCallId: "step-1", text: "OK" },
        { id: "a1", role: "assistant", contentType: "text", text: makeText("step1-work", 5500) },
        { id: "tc2", role: "assistant", contentType: "tool-call", toolName: "update_steps", toolCallId: "step-2", text: "{\"steps\":[{\"title\":\"Step 1\",\"status\":\"done\"},{\"title\":\"Step 2\",\"status\":\"in_progress\"}]}" },
        { id: "tr2", role: "tool", contentType: "tool-result", toolName: "update_steps", toolCallId: "step-2", text: "OK" },
        { id: "u1", role: "user", contentType: "text", text: "Continue to step 2" },
    ];

    const core = createCore();
    const turn = core.processTurn({ messages: msgs, state: createInitialState(), config: cfg, tokenCount: 20_000, renderTags: "text-only" });
    assert.equal(refForRaw(turn.state.messageRefs, "tc2"), "BLOCKED", "latest update_steps call must be BLOCKED");
    assert.equal(refForRaw(turn.state.messageRefs, "tr2"), "BLOCKED", "latest update_steps result must be BLOCKED");

    const endRef = refForRaw(turn.state.messageRefs, "a1");
    assert.ok(endRef && /^m\d+$/.test(endRef), `older assistant ref must resolve, got ${endRef}`);
    const applied = core.applyCompression({
        ranges: [{ startRef: "m00001", endRef, summary: "Older step-1 checklist, migration notes, and verified progress summary with path src/session.ts:1." }],
        state: turn.state,
        config: cfg,
        messages: turn.messages,
    });
    assert.equal(applied.result.errors.length, 0, `unexpected errors: ${applied.result.errors.join("; ")}`);
    const covered = coveredMessageIds(applied.state);
    assert.ok(covered.has("tc1") && covered.has("tr1"), "superseded update_steps pair must fold normally");
    assert.ok(!covered.has("tc2") && !covered.has("tr2"), "latest update_steps pair must remain uncovered");
});

test("P0 refreshFolded compaction unit: shrinks pure committed compress rounds on Gemini and skips Claude, mixed, and failed rounds", () => {
    const hugeSummary = makeText("summary-detail", 10_000);
    const hugeThought = makeText("round1-thought", 12_000);
    const pureRecords: BiliMessage[] = [
        {
            id: "acp_loop_r1_reasoning",
            role: "assistant",
            contentType: "reasoning",
            text: hugeThought,
            reasoningContent: hugeThought,
            googleThoughtSignature: "real_thought_sig_1",
            rawGoogleParts: [{ text: hugeThought, thought: true, thoughtSignature: "real_thought_sig_1" }],
        },
        {
            id: "acp_loop_r1_asst_sig",
            role: "assistant",
            contentType: "text",
            text: "",
            googleThoughtSignature: "standalone_sig_1",
            rawGoogleParts: [{ thoughtSignature: "standalone_sig_1" }],
        },
        {
            id: "acp_loop_r1_asst",
            role: "assistant",
            contentType: "text",
            text: "Compressing now.",
            googleThoughtSignature: "stale_text_sig",
            rawGoogleParts: [{ text: "Compressing now.", thoughtSignature: "stale_text_sig" }],
        },
        {
            id: "acp_loop_r1_asst_tc_c1",
            role: "assistant",
            contentType: "tool-call",
            toolName: "compress",
            toolCallId: "c1",
            text: JSON.stringify({ content: `m00003–m00020 Early\n${hugeSummary}` }),
            googleThoughtSignature: "real_call_sig_1",
        },
        {
            id: "acp_loop_r1_tool_c1",
            role: "tool",
            contentType: "tool-result",
            toolName: "compress",
            toolCallId: "c1",
            text: "[Compressed m00003–m00020 → 1 block(s), ~240000 tokens saved.]",
        },
    ];

    // 1. Gemini 4 pure committed compress round -> drops reasoning/sig, stubs args, strips stale sig, coreToGoogle attaches bypass
    const geminiRes = compactCommittedCompressLoopRecords(pureRecords, { model: "gemini-4-hydrogen-tiered-xhigh" });
    assert.equal(geminiRes.compactedCalls, 1);
    assert.equal(geminiRes.droppedReasoning, 2);
    assert.equal(geminiRes.records.length, 3, "surviving asst prose + stubbed tool-call + real tool-result");
    const wireContents = coreToGoogle(geminiRes.records, { model: "gemini-4-hydrogen-tiered-xhigh" });
    const wireJson = JSON.stringify(wireContents);
    assert.ok(!wireJson.includes("round1-thought"), "Round-1 thought text must be dropped");
    assert.ok(!wireJson.includes("summary-detail"), "Duplicate 10KB summary in compress args must be stubbed");
    assert.ok(!wireJson.includes("real_call_sig_1") && !wireJson.includes("stale_text_sig"), "stale real signatures must be stripped");
    assert.ok(wireJson.includes(GOOGLE_SIGNATURE_BYPASS), "coreToGoogle must attach skip_thought_signature_validator");
    assert.ok(wireJson.includes("[Compressed m00003–m00020"), "tool-result receipt must remain intact");
    assert.ok(Buffer.byteLength(wireJson, "utf8") < 1_000, `compacted ephemeral wire must stay tiny, got ${Buffer.byteLength(wireJson, "utf8")}B`);

    // 2. Claude-family model over Google v1internal -> untouched
    const claudeRes = compactCommittedCompressLoopRecords(pureRecords, { model: "claude-opus-5-5-high" });
    assert.equal(claudeRes.compactedCalls, 0);
    assert.equal(claudeRes.droppedReasoning, 0);
    assert.equal(claudeRes.records.length, pureRecords.length);

    // 3. Mixed round (compress + decompress in parallel) -> untouched
    const mixedRecords: BiliMessage[] = [
        ...pureRecords.slice(0, 4),
        {
            id: "acp_loop_r1_asst_tc_d1",
            role: "assistant",
            contentType: "tool-call",
            toolName: "decompress",
            toolCallId: "d1",
            text: JSON.stringify({ blockId: "b1" }),
        },
        pureRecords[4]!,
        {
            id: "acp_loop_r1_tool_d1",
            role: "tool",
            contentType: "tool-result",
            toolName: "decompress",
            toolCallId: "d1",
            text: "[Restored b1]",
        },
    ];
    const mixedRes = compactCommittedCompressLoopRecords(mixedRecords, { model: "gemini-4-hydrogen-tiered-xhigh" });
    assert.equal(mixedRes.compactedCalls, 0);
    assert.equal(mixedRes.droppedReasoning, 0);
    assert.equal(mixedRes.records.length, mixedRecords.length);

    // 4. Failed/refused compress -> untouched
    const failedRecords: BiliMessage[] = pureRecords.map((m) =>
        m.id === "acp_loop_r1_tool_c1" ? { ...m, text: "[Compression refused: range too small]" } : m,
    );
    const failedRes = compactCommittedCompressLoopRecords(failedRecords, { model: "gemini-4-hydrogen-tiered-xhigh" });
    assert.equal(failedRes.compactedCalls, 0);
    assert.equal(failedRes.droppedReasoning, 0);

    // 5. Id-less Gemini functionCall/functionResponse pair matched by synthetic suffix -> compacted cleanly
    const idlessRecords: BiliMessage[] = [
        {
            id: "acp_loop_r1_reasoning",
            role: "assistant",
            contentType: "reasoning",
            text: hugeThought,
            rawGoogleParts: [{ text: hugeThought, thought: true }],
        },
        {
            id: "acp_loop_r1_asst_tc_noid_0",
            role: "assistant",
            contentType: "tool-call",
            toolName: "compress",
            toolCallId: "",
            text: JSON.stringify({ content: `m00003–m00010\n${hugeSummary}` }),
            googleThoughtSignature: "idless_sig",
        },
        {
            id: "acp_loop_r1_tool_noid_0",
            role: "tool",
            contentType: "tool-result",
            toolName: "compress",
            toolCallId: "",
            text: "[Compressed m00003–m00010 → 1 block(s), ~100000 tokens saved.]",
        },
    ];
    const idlessRes = compactCommittedCompressLoopRecords(idlessRecords, { model: "gemini-4-neon-xhigh" });
    assert.equal(idlessRes.compactedCalls, 1);
    assert.equal(idlessRes.droppedReasoning, 1);
    assert.equal(idlessRes.records.length, 2);
});

test("P0 refreshFolded E2E: Round 2 compacts ephemeral compress tail (<2048 tok) with bypass signature and stays byte-identical to Turn 2 prefix", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    _resetSessionsForTest();
    setRegistryForTest({});

    const CONV_ID = "55555555-6666-4777-8888-999999999995";
    const MODEL = "gemini-4-hydrogen-tiered-xhigh";
    const hugeThought = "EPHEMERAL_THOUGHT_NOISE_999 " + makeText("thought-draft", 12_000);
    const hugeSummary = "MATERIALIZED_FOLD_SUMMARY_777 " + makeText("summary-facts", 9_000);
    const upstreamBodies: Array<Record<string, unknown>> = [];
    let callNum = 0;

    const sseFrame = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c as Buffer));
        req.on("end", () => {
            upstreamBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
            callNum += 1;
            res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
            if (callNum === 1) {
                // Turn 1 Round 1: emits large signed thought + 9KB compress call -> triggers immediate refreshFolded
                res.end(
                    sseFrame({
                        response: {
                            candidates: [{
                                content: {
                                    role: "model",
                                    parts: [
                                        { text: hugeThought, thought: true, thoughtSignature: "real_crypto_thought_sig" },
                                        {
                                            functionCall: {
                                                id: "cmp_e2e_1",
                                                name: "compress",
                                                args: { content: `m00003–m00008 Exploration\n${hugeSummary}` },
                                            },
                                            thoughtSignature: "real_crypto_call_sig",
                                        },
                                    ],
                                },
                                finishReason: "STOP",
                            }],
                            usageMetadata: { promptTokenCount: 480_000, cachedContentTokenCount: 470_000, candidatesTokenCount: 3_500 },
                        },
                    }),
                );
            } else if (callNum === 2) {
                // Turn 1 Round 2: after refreshFolded
                res.end(
                    sseFrame({
                        response: {
                            candidates: [{
                                content: { role: "model", parts: [{ text: "Fold completed; continuing work." }] },
                                finishReason: "STOP",
                            }],
                            usageMetadata: { promptTokenCount: 120_000, cachedContentTokenCount: 0, candidatesTokenCount: 30 },
                        },
                    }),
                );
            } else {
                // Turn 2 Round 1: next client turn
                res.end(
                    sseFrame({
                        response: {
                            candidates: [{
                                content: { role: "model", parts: [{ text: "Turn 2 reply." }] },
                                finishReason: "STOP",
                            }],
                            usageMetadata: { promptTokenCount: 122_000, cachedContentTokenCount: 119_000, candidatesTokenCount: 20 },
                        },
                    }),
                );
            }
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upPort = (upstream.address() as { port: number }).port;
    const upstreamOrigin = `http://127.0.0.1:${upPort}`;

    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [upstreamOrigin]: { models: { [MODEL]: { context: 512_000 } } } },
        modelContextLimit: 512_000,
        kernelConfig: { ...defaultConfig(512_000), preserveRecentMessages: 2, preserveRecentTokens: 100 },
        compress: { injectTool: true, injectNudge: false, deferInLoopFoldRefresh: false },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    } as unknown as ProxyOptions);
    if (!proxy.listening) await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    const baseContents: Array<{ role: string; parts: GooglePart[] }> = [
        { role: "user", parts: [{ text: "Main user goal: audit cache hits." }] },
        { role: "user", parts: [{ text: "<SYSTEM_MESSAGE>Workspace snapshot.</SYSTEM_MESSAGE>" }] },
    ];
    for (let i = 0; i < 4; i++) {
        baseContents.push({ role: "model", parts: [{ text: makeText(`explore-a-${i}`, 6_000) }] });
        baseContents.push({ role: "user", parts: [{ text: makeText(`explore-u-${i}`, 6_000) }] });
    }
    baseContents.push({ role: "model", parts: [{ text: "Recent assistant message kept live." }] });
    baseContents.push({ role: "user", parts: [{ text: "Recent user message kept live." }] });

    const sys = { parts: [{ text: `<user_information>\nConversation ID: ${CONV_ID}\n</user_information>` }] };
    const postTurn = async (reqId: string, contents: Array<{ role: string; parts: GooglePart[] }>) => {
        const resp = await fetch(`http://127.0.0.1:${proxyPort}/bili/${upstreamOrigin}/v1internal:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                project: "aicode-consumers",
                requestId: reqId,
                model: MODEL,
                requestType: "agent",
                request: {
                    systemInstruction: sys,
                    contents,
                    generationConfig: { maxOutputTokens: 4096 },
                },
            }),
        });
        assert.equal(resp.status, 200);
        await resp.text();
    };

    try {
        await postTurn("req-t1", baseContents);
        assert.equal(upstreamBodies.length, 2, "Turn 1 must execute Round 1 + refreshFolded Round 2");

        const r2Req = upstreamBodies[1]!.request as {
            systemInstruction?: unknown;
            tools?: unknown;
            contents: Array<{ role?: string; parts?: GooglePart[] }>;
        };
        const r2Json = JSON.stringify(r2Req.contents);
        assert.ok(r2Json.includes("MATERIALIZED_FOLD_SUMMARY_777"), "Round 2 must contain materialized fold summary block");
        assert.ok(!r2Json.includes("EPHEMERAL_THOUGHT_NOISE_999"), "Round 2 must drop ephemeral Round-1 thought text");
        assert.ok(!r2Json.includes("real_crypto_call_sig") && !r2Json.includes("real_crypto_thought_sig"), "Round 2 must strip stale real signatures from compacted compress turn");

        const tailModel = r2Req.contents[r2Req.contents.length - 2]!;
        const tailUser = r2Req.contents[r2Req.contents.length - 1]!;
        assert.equal(tailModel.role, "model");
        assert.equal(tailUser.role, "user");
        const fcPart = (tailModel.parts ?? []).find((p) => p.functionCall !== undefined);
        assert.ok(fcPart, "Round 2 tail must retain stubbed compress functionCall");
        assert.equal(fcPart!.thoughtSignature, GOOGLE_SIGNATURE_BYPASS, "stubbed compress functionCall must carry skip_thought_signature_validator");
        const tailBytes = Buffer.byteLength(JSON.stringify([tailModel, tailUser]), "utf8");
        assert.ok(tailBytes < 2_000, `Round 2 ephemeral tail must stay well under 2048-token page cliff, got ${tailBytes} bytes`);

        // Turn 2: client resends original history + Round 2's reply + next user prompt
        await postTurn("req-t2", [
            ...baseContents,
            { role: "model", parts: [{ text: "Fold completed; continuing work." }] },
            { role: "user", parts: [{ text: "Proceed with the next step." }] },
        ]);
        assert.equal(upstreamBodies.length, 3);
        const t2Req = upstreamBodies[2]!.request as {
            systemInstruction?: unknown;
            tools?: unknown;
            contents: Array<{ role?: string; parts?: GooglePart[] }>;
        };
        assert.equal(JSON.stringify(r2Req.systemInstruction), JSON.stringify(t2Req.systemInstruction), "systemInstruction must match Round 2 byte-for-byte");
        assert.equal(JSON.stringify(r2Req.tools), JSON.stringify(t2Req.tools), "tools must match Round 2 byte-for-byte");
        const preLoopCount = r2Req.contents.length - 2;
        assert.ok(preLoopCount >= 3, "folded prefix before ephemeral loop tail must be non-empty");
        for (let i = 0; i < preLoopCount; i++) {
            assert.equal(
                JSON.stringify(r2Req.contents[i]),
                JSON.stringify(t2Req.contents[i]),
                `contents[${i}] must remain byte-identical between refreshFolded Round 2 and Turn 2`,
            );
        }
    } finally {
        proxy.close();
        upstream.close();
        _resetSessionsForTest();
    }
});
