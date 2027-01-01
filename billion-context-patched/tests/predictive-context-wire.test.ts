import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { collectBlockContent, createCore, defaultConfig, defaultCountTokens } from "acp-kernel";
import { warmArchiveIndex } from "../src/archive-search-index.ts";
import { loadOptions } from "../src/config.ts";
import { recallSnapshot } from "../src/context-feedback.ts";
import { retrievalSnapshot } from "../src/retrieval-metrics.ts";
import { readLatchedTails } from "../src/nudge-latch.ts";
import { _resetStoreForTest, _setStoreForTest, SessionStore } from "../src/persist.ts";
import { _setForTest as setRegistryForTest, _resetForTest as resetRegistryForTest } from "../src/registry.ts";
import { startServer } from "../src/server.ts";
import { _resetSessionsForTest, peekSession, type BlockView } from "../src/session.ts";
import { closeServers } from "./server-close-guard.ts";

const id = "105597ea-c9c8-4452-9865-deaf96648919";
const model = "gemini-4-argon-high";
const host = "127.0.0.1";
const origin = (s: http.Server) => "http://" + host + ":" + (s.address() as { port: number }).port;
const query = "CacheLedger verification";

async function run(prefetch: boolean, requestType = "agent", recall?: boolean, continuation = false,
    scenario?: "reject" | "blocked" | "conflict" | "retryCorrection" | "search" | { foldBoundaryRecall: boolean }) {
    const boundary = typeof scenario === "object" ? scenario : undefined;
    const before = recallSnapshot();
    let atDispatch = before;
    let rejected = false;
    const streamed: string[] = [];
    let view: BlockView | undefined;
    let warmed: boolean | undefined;
    let sent = "";
    const upstream = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        sent = Buffer.concat(chunks).toString("utf8");
        atDispatch = recallSnapshot();
        if (!rejected && ((view && scenario === "reject") || (scenario === "retryCorrection" && sent.includes("Correction.")))) {
            rejected = true;
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { code: 400, message: "test rejection" } }));
            return;
        }
        if (view) {
            // Observe after dispatch but BEFORE allowing a response. The first
            // warm of an eligible, still-cold view returns true.
            await setImmediate();
            warmed = !warmArchiveIndex(view, view.text);
        }
        if (req.url?.includes(":streamGenerateContent")) {
            streamed.push(sent);
            const tool = scenario === "search"
                ? { id: "read_history", name: "search_context", args: { query: "folded-only" } }
                : { id: "recall_status", name: "acp_status", args: {} };
            const parts = streamed.length === 2
                ? [{ functionCall: tool }]
                : [{ text: streamed.length === 1 ? "partial" : "finished" }];
            const response = {
                candidates: [{ index: 0, content: { role: "model", parts }, finishReason: streamed.length === 1 ? "MAX_TOKENS" : "STOP" }],
                usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 2, totalTokenCount: 402 },
            };
            res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
            res.end("data: " + JSON.stringify({ response }) + "\n\n");
            return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ response: { candidates: [{
            index: 0, content: { role: "model", parts: [{ text: "ok" }] }, finishReason: view && scenario === "blocked" ? "SAFETY" : "STOP",
        }], usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 2 } } }));
    });
    upstream.listen(0, host);
    await once(upstream, "listening");
    const servers = [upstream];
    try {
        _setStoreForTest(new SessionStore({ enabled: false }));
        setRegistryForTest({});
        const config = defaultConfig(100_000, {
            compress: { minCompressRange: 0, minSummaryLength: 1, maxSummaryLength: 5000 },
            preserveRecentMessages: 2, preserveRecentTokens: 0,
        });
        const defaults = loadOptions({}, {});
        const proxy = await startServer({
            ...defaults, host, port: 0, upstream: origin(upstream), log: false, logFile: "off",
            advisoryCheck: false, releaseNotesCheck: false, autoUpdate: false, autoRestartOnUpdate: false,
            routes: { [origin(upstream)]: { models: { [model]: { context: 100_000 } } } },
            modelContextLimit: 100_000, kernelConfig: config,
            compress: {
                ...defaults.compress, injectTool: true, injectNudge: false,
                ...(recall !== undefined || prefetch ? { search: { ...(prefetch && { prefetch }), proactiveRecall: recall, ...boundary } } : {}),
            },
        });
        servers.push(proxy);
        if (!proxy.listening) await once(proxy, "listening");
        const contents = Array.from({ length: 12 }, (_, i) => ({
            role: i % 2 === 0 ? "user" : "model",
            parts: [{ text: i === 2 && recall !== undefined ? query + " = 37 ms" : i === 3 ? "folded-only " + "x".repeat(800) : "Turn " + i }],
        }));
        if (boundary) {
            // Keep the new question and the assistant reply before it outside the fold.
            contents.length = 9;
            contents[2]!.parts = [{ text: "Turn 2" }];
            contents[6]!.parts = [{ text: "cacheFormat = yaml" }];
            contents[8]!.parts = [{ text: "What is the latest cacheFormat?" }];
        }
        async function send(type: string, resume = false, expectedStatus = 200) {
            const stream = continuation && contents.length > 12;
            const method = stream ? "streamGenerateContent?alt=sse" : "generateContent";
            const response = await fetch(origin(proxy) + "/bili/" + origin(upstream) + "/v1internal:" + method, {
                method: "POST", signal: AbortSignal.timeout(10_000), headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    project: "test", requestId: "agent/" + id, model, userAgent: "antigravity", requestType: type,
                    request: {
                        contents, systemInstruction: { parts: [{ text: "Conversation ID: " + id }] },
                        ...(stream ? { tools: [], generationConfig: resume
                            ? { maxOutputTokens: 8192, continuationToken: "recall-test" }
                            : { maxOutputTokens: 4096 } } : {}),
                    },
                }),
            });
            const body = await response.text();
            assert.equal(response.status, expectedStatus, body);
        }
        await send("agent");
        const session = peekSession(id)!;
        const messages = session.lastMessages!;
        const summary = query + (scenario === "conflict" ? " = 55 ms" : " complete");
        const ranges = [boundary
            ? { startRef: "m00001", endRef: "m00007", summary: "cacheFormat was configured.", topic: "cacheFormat" }
            : { startRef: "m00001", endRef: "m00008", summary, topic: query }];
        session.state = createCore().applyCompression({ state: session.state, messages, config, ranges }).state;
        const block = session.state.blocks[0];
        assert.ok(block?.active);
        view = collectBlockContent(session.state, block, messages, { full: true });
        assert.ok(view.text.includes("folded-only") && view.text.length >= 128);
        session.blockContents.set(block.blockId, { one: null, full: view });
        if (!boundary) contents.push({ role: "user", parts: [{ text: recall === undefined ? query : "What was our previous " + query + "?" }] });
        if (scenario === "reject") {
            await send(requestType, false, 400);
            assert.match(sent, /Earlier user statement/);
            assert.deepEqual(recallSnapshot(), before);
        }
        await send(requestType);
        assert.equal(warmed, prefetch && requestType === "agent", "pre-response warm for " + requestType);
        const first = sent;
        assert.deepEqual(atDispatch, before, "no credit before upstream acceptance");
        if (boundary) {
            assert.doesNotMatch(first, /folded-only|cacheFormat = yaml/);
            if (!boundary.foldBoundaryRecall || !recall) {
                assert.doesNotMatch(first, /Earlier user statement/);
                return first;
            }
            const parts = JSON.parse(first).request.contents.at(-1).parts as { text?: string }[];
            const note = parts.find(p => p.text?.startsWith("Earlier user statement"))?.text;
            assert.ok(note);
            assert.deepEqual(JSON.parse(note.split("\n").at(-1)!), { key: "cacheFormat", value: "yaml" });
            assert.equal(first.match(/Earlier user statement/g)?.length, 1);
            view = undefined;
            for (const text of ["Continue", "What is the latest cacheFormat?"]) {
                contents.push({ role: "model", parts: [{ text: "ok" }] }, { role: "user", parts: [{ text }] });
                await send(requestType);
                assert.doesNotMatch(sent, /Earlier user statement|cacheFormat = yaml/);
                assert.equal(readLatchedTails(session.metadata).filter(t => t.recallStamp).length, 0);
            }
            return first;
        }
        if (scenario === "conflict") {
            assert.doesNotMatch(first, /Earlier user statement/);
            assert.deepEqual(recallSnapshot(), { ...before, conflicts: before.conflicts + 1 });
            return first;
        }
        if (scenario === "blocked") {
            assert.match(first, /Earlier user statement/);
            assert.deepEqual(recallSnapshot(), before);
            return first;
        }
        if (!recall || requestType !== "agent") assert.deepEqual(recallSnapshot(), before);
        if (recall && requestType === "agent") {
            assert.match(first, /Earlier user statement/);
            assert.match(first, /37 ms/);
            assert.doesNotMatch(first, /folded-only/);
            const parts = JSON.parse(first).request.contents.at(-1).parts as { text?: string }[];
            const text = parts.find(p => p.text?.startsWith("Earlier user statement"))?.text;
            assert.ok(text);
            const onceOnly = { ...before, injected: before.injected + 1, tokens: before.tokens + defaultCountTokens(text) };
            assert.deepEqual(recallSnapshot(), onceOnly);
            assert.ok(!session.lastMessages?.some(m => m.text?.includes("Earlier user statement")));
            view = undefined;
            if (continuation) {
                assert.equal(session.transient?.v1ContinuationReplay?.completion, "truncated");
                await send(requestType, true);
                assert.equal(streamed.length, 3, "truncation, continuation and tool follow-up");
                const prefix = JSON.parse(first).request.contents;
                for (const wire of streamed.slice(1)) {
                    assert.equal(wire.match(/Earlier user statement/g)?.length, 1, "each round carries the original fact once");
                    assert.deepEqual(JSON.parse(wire).request.contents.slice(0, prefix.length), prefix);
                }
                if (scenario === "search") {
                    assert.match(streamed[2]!, /"functionResponse".*search_context/);
                    assert.match(streamed[2]!, /original text.*folded-only/);
                } else assert.match(streamed[2]!, /"functionResponse".*acp_status/);
                assert.deepEqual(recallSnapshot(), onceOnly, "MAX_TOKENS, continuation and tool replay");
                return first;
            }
            contents.push({ role: "model", parts: [{ text: "ok" }] }, { role: "user", parts: [{ text: "continue" }] });
            await send(requestType);
            const prefix = JSON.parse(first).request.contents;
            const after = JSON.parse(sent).request.contents;
            assert.deepEqual(after.slice(0, prefix.length), prefix, "old tail stays at its original anchor");
            assert.equal(sent.match(/Earlier user statement/g)?.length, 1);
            assert.deepEqual(recallSnapshot(), onceOnly, "replay is not another injection");
            contents.push({ role: "model", parts: [{ text: "ok" }] }, { role: "user", parts: [{ text: "Correction. " + query + " = 55 ms" }] });
            if (scenario === "retryCorrection") {
                await send(requestType, false, 400);
                assert.doesNotMatch(sent, /Earlier user statement|37 ms/);
                assert.deepEqual(recallSnapshot(), onceOnly, "rejected correction is not credited yet");
            }
            await send(requestType);
            assert.doesNotMatch(sent, /Earlier user statement|37 ms/);
            assert.equal(readLatchedTails(session.metadata).filter(t => t.recallStamp).length, 0, "superseded facts release their slot");
            assert.deepEqual(recallSnapshot(), { ...onceOnly, conflicts: before.conflicts + 1 });
            if (scenario === "retryCorrection") {
                await send(requestType);
                assert.deepEqual(recallSnapshot(), { ...onceOnly, conflicts: before.conflicts + 1 }, "same correction replay");
            }
        }
        return first;
    } finally {
        await closeServers(servers, "predictive context");
        _resetSessionsForTest();
        _resetStoreForTest();
        resetRegistryForTest();
    }
}

test("only opted-in main turns prefetch during upstream wait, preserving the exact folded wire request", async () => {
    const off = await run(false);
    const on = await run(true);
    assert.match(on, /CacheLedger verification complete/);
    assert.doesNotMatch(on, /folded-only/);
    assert.equal(on, off);
    await run(true, "checkpoint");
});

test("a verified user fact is added only to the opted-in main turn and replays at its original anchor", async () => {
    const off = await run(false, "agent", false);
    assert.doesNotMatch(off, /Earlier user statement|37 ms/);
    const on = await run(false, "agent", true);
    const a = JSON.parse(off).request, b = JSON.parse(on).request;
    assert.deepEqual(a.systemInstruction, b.systemInstruction);
    assert.deepEqual(a.tools, b.tools);
    assert.deepEqual(a.contents.slice(0, -1), b.contents.slice(0, -1));
    // Checkpoints pass the original input through, including its own fact.
    const checkpoint = await run(false, "checkpoint", true);
    assert.doesNotMatch(checkpoint, /Earlier user statement/);
    assert.equal(checkpoint, await run(false, "checkpoint", false));
});

test("fold boundary recall needs both opt-ins and expires on the next user turn", async () => {
    const off = await run(false, "agent", true, false, { foldBoundaryRecall: false });
    await run(false, "agent", false, false, { foldBoundaryRecall: true });
    const on = await run(false, "agent", true, false, { foldBoundaryRecall: true });
    assert.deepEqual(JSON.parse(on).request.contents.slice(0, -1), JSON.parse(off).request.contents.slice(0, -1));
});

test("only acknowledged recall decisions affect process totals", async () => {
    for (const scenario of ["reject", "blocked", "conflict"] as const) await run(false, "agent", true, false, scenario);
});

test("a blocked prior recall counts once on acceptance after a rejected correction", async () => {
    await run(false, "agent", true, false, "retryCorrection");
});

test("truncated recall survives a continuation and its proxy tool round exactly once", async () => {
    await run(false, "agent", true, true);
});

test("both flags on: a real proxy search consumes the warmed original and counts one confirmed recall", async () => {
    const before = retrievalSnapshot(0);
    await run(true, "agent", true, true, "search");
    const after = retrievalSnapshot(0);
    assert.equal(after.prefetch.index.completed, before.prefetch.index.completed + 1);
    assert.equal(after.prefetch.index.hits, before.prefetch.index.hits + 1);
    assert.equal(after.search.count, before.search.count + 1);
    assert.equal(after.recall.injected, before.recall.injected + 1);
});
