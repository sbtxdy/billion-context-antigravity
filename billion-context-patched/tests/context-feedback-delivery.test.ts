import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { test, type TestContext } from "node:test";
import { gunzipSync } from "node:zlib";
import { applyRetrieve, defaultCountTokens } from "acp-kernel";
import type { GoogleContent, GooglePart } from "acp-kernel/wire";
import { loadOptions } from "../src/config.ts";
import { confirmIngress, contextFeedbackSummary, projectedIngress, recallSnapshot } from "../src/context-feedback.ts";
import { _resetStoreForTest, _setStoreForTest, SessionStore } from "../src/persist.ts";
import { _resetForTest as resetRegistry, _setForTest as setRegistry } from "../src/registry.ts";
import { startServer } from "../src/server.ts";
import { _resetSessionsForTest, closeSessionStorage, getSession } from "../src/session.ts";
import { closeServers } from "./server-close-guard.ts";

const model = "gemini-4-neon";
const realCall = { functionCall: { id: "probe", name: "read_file", args: { path: "example.ts" } }, thoughtSignature: "sig_probe" };
const evidence = "expected-line-from-archive";
const slice = { lineStart: 3, lineEnd: 3 };
const history: GoogleContent[] = [
    { role: "user", parts: [{ text: "Check the command result." }] },
    { role: "model", parts: [{ functionCall: { name: "run_command", id: "cmd", args: { CommandLine: "example" } }, thoughtSignature: "sig_cmd" }] },
    { role: "user", parts: [{ functionResponse: { name: "run_command", id: "cmd", response: {
        output: "begin\n" + "padding ".repeat(300) + "\n" + evidence + "\n" + "end ".repeat(300),
    } } }] },
];

type Reply = "retrieve" | "mixed" | "text" | "real" | "reject" | "cut" | "malformed" | "capped" | "empty" | "no-content" | "done" | "blocked" | "thought";

// Drive the real relay, including the proxy's internal Round 2 POST.
async function fixture(t: TestContext, ...replies: Reply[]) {
    setRegistry({});
    t.after(resetRegistry);
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    const id = randomUUID();
    const feedback = () => contextFeedbackSummary(getSession(id).metadata);
    const requests: { body: string; reads?: number; returned?: number }[] = [];
    const upstream = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        const body = (req.headers["content-encoding"] === "gzip" ? gunzipSync(bytes) : bytes).toString("utf8");
        const before = feedback();
        requests.push({ body, reads: before?.effectiveReads, returned: before?.layers.ccr.returned });
        const reply = replies.shift();
        if (reply === "empty" || reply === "no-content") {
            res.writeHead(reply === "empty" ? 200 : 204, { "content-length": "0" });
            res.end();
            return;
        }
        if (reply === "reject" || !reply) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { code: 400, message: "test rejection" } }));
            return;
        }
        const parts: GooglePart[] = [];
        if (reply === "retrieve" || reply === "mixed") {
            const ref = /acp-stored #(m\d+)/.exec(body)?.[1];
            parts.push({ functionCall: { id: "lookup", name: "acp_retrieve", args: { ref, ...slice } }, thoughtSignature: "sig_lookup" });
        }
        if (reply === "real" || reply === "mixed") parts.push(realCall);
        if (reply === "thought") parts.push({ text: "synthetic thought", thought: true, thoughtSignature: "sig_thought" });
        if (reply === "text" || reply === "cut" || reply === "capped") parts.push({ text: "visible model reply" });
        const finishReason = reply === "cut" ? undefined : reply === "malformed" ? "MALFORMED_FUNCTION_CALL" :
            reply === "blocked" ? "SAFETY" : reply === "capped" ? "MAX_TOKENS" : "STOP";
        const response = {
            candidates: [{ content: { role: "model", parts }, finishReason }],
            usageMetadata: { promptTokenCount: 1600, candidatesTokenCount: 14, cachedContentTokenCount: 900 },
        };
        if (req.url?.includes(":generateContent")) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ response }));
            return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (reply === "done") return void res.end("data: [DONE]\n\n");
        res.end(`data: ${JSON.stringify({ response })}\n\n`);
    });
    const servers = [upstream];
    t.after(async () => {
        await closeServers(servers, "feedback delivery");
        await closeSessionStorage();
        _resetStoreForTest();
        _resetSessionsForTest();
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    const opts = loadOptions({});
    const proxy = await startServer({
        ...opts, host: "127.0.0.1", port: 0, upstream: origin,
        log: false, logFile: "off", autoUpdate: false, advisoryCheck: false, releaseNotesCheck: false,
        routes: { [origin]: { models: { [model]: { context: 512000, output: 65536 } } } },
        compress: { ...opts.compress, injectTool: true, injectNudge: false, ccr: { enabled: true, minToolTokens: 100 } },
    });
    servers.push(proxy);
    if (!proxy.listening) await once(proxy, "listening");
    const port = (proxy.address() as { port: number }).port;
    const send = async (contents = history, expectedStatus = 200, passthrough?: "sse" | "json") => {
        const method = passthrough === "json" ? "generateContent" : "streamGenerateContent?alt=sse";
        const result = await fetch(`http://127.0.0.1:${port}/bili/${origin}/v1internal:${method}`, {
            method: "POST", headers: { "content-type": "application/json", "user-agent": "antigravity/2.0",
                ...(passthrough && { "x-bili-zed-lane": "1" }) },
            body: JSON.stringify({
                project: "test-project", requestId: `agent/${id}`, model, userAgent: "antigravity", requestType: "agent",
                request: {
                    contents,
                    systemInstruction: { parts: [{ text: `<user_information>\nConversation ID: ${id}\n</user_information>` }] },
                    tools: [{ functionDeclarations: [{ name: "read_file", description: "Read", parameters: { type: "OBJECT", properties: {} } }] }],
                },
            }),
        });
        const wire = await result.text();
        assert.equal(result.status, expectedStatus, wire);
        return wire;
    };
    const receiptTokens = () => {
        const store = getSession(id).contentStore!;
        const ref = /acp-stored #(m\d+)/.exec(requests[0]!.body)?.[1];
        assert.ok(ref);
        const receipt = applyRetrieve({ store, ref, ...slice });
        assert.ok(receipt.ok);
        assert.equal(receipt.text.trim(), `L3: ${evidence}`);
        return defaultCountTokens(receipt.toolResultText);
    };
    return { send, requests, feedback, receiptTokens };
}

test("accepted recall samples settle once on repeated attempts, without creating archive feedback", () => {
    const metadata = {};
    const before = recallSnapshot();
    const receipt = projectedIngress(metadata, undefined, [], { tokens: 31, conflict: true, origin: "fixture", original: [] });
    assert.ok(receipt);
    assert.deepEqual(recallSnapshot(), before);
    assert.equal(confirmIngress(metadata, receipt), false, "nothing to persist");
    assert.equal(confirmIngress(metadata, receipt), false, "replacement attempt");
    assert.deepEqual(recallSnapshot(), {
        injected: before.injected + 1, conflicts: before.conflicts + 1, tokens: before.tokens + 31,
    });
    assert.deepEqual(metadata, {});
    const copy = recallSnapshot();
    copy.tokens = -1;
    assert.equal(recallSnapshot().tokens, before.tokens + 31);
});

test("only the same original input and origin share a pending conflict across a rebuild", () => {
    const metadata = {};
    const before = recallSnapshot();
    const msg = (id: string) => ({ id, role: "user" as const, contentType: "text" as const, text: "fixture" });
    const input = { origin: "fixture", original: [msg("correction")] };
    const detect = () => projectedIngress(metadata, undefined, [], { ...input, conflict: true });
    detect();
    assert.equal(projectedIngress(metadata, undefined, [], { ...input, origin: "different" }), undefined);
    detect();
    assert.equal(projectedIngress(metadata, undefined, [], { ...input, original: [msg("other")] }), undefined);
    const first = detect();
    const rebuilt = projectedIngress(metadata, undefined, [msg("refold")], input);
    assert.ok(rebuilt);
    assert.equal(confirmIngress(metadata, rebuilt), false);
    assert.equal(confirmIngress(metadata, first), false);
    assert.equal(projectedIngress(metadata, undefined, [], input), undefined);
    assert.deepEqual(recallSnapshot(), { ...before, conflicts: before.conflicts + 1 });
    assert.deepEqual(metadata, {});
});

for (const reply of ["text", "real", "reject", "cut", "malformed", "capped"] as const) {
    test(`Google CCR feedback waits for completion of Round 2 (${reply})`, async t => {
        const { send, requests, feedback, receiptTokens } = await fixture(t, "retrieve", reply);
        const wire = await send();
        assert.equal(requests.length, 2, wire);
        assert.ok(!requests[0]!.body.includes(evidence));
        assert.ok(requests[1]!.body.includes(evidence));
        assert.equal(requests[1]!.reads, 0);
        assert.equal(requests[1]!.returned, 0);
        const success = reply === "text" || reply === "real" || reply === "capped";
        if (reply === "capped") assert.match(wire, /MAX_TOKENS/);
        if (reply === "real") assert.match(wire, /read_file/);
        if (reply === "text") assert.match(wire, /visible model reply/);
        if (reply === "reject") assert.match(wire, /400/);
        if (reply === "cut") assert.match(wire, /truncated/);
        if (reply === "malformed") assert.match(wire, /MALFORMED_FUNCTION_CALL/);
        assert.equal(feedback()?.effectiveReads, success ? 1 : 0);
        assert.deepEqual(feedback()?.tools, [{ kind: "shell", archived: 1, reused: success ? 1 : 0 }]);
        assert.equal(feedback()?.layers.ccr.returned, success ? receiptTokens() : 0);
    });
}

for (const retry of ["blocked", "text"] as const) {
    test("an accepted thought-only result confirms a prior CCR return exactly once before a " + retry + " retry", async t => {
        const { send, feedback, requests, receiptTokens } = await fixture(t, "retrieve", "thought", retry);
        const wire = await send();
        assert.equal(requests.length, 3, wire);
        assert.ok(requests[1]!.body.includes(evidence));
        assert.equal(feedback()?.layers.ccr.returned, receiptTokens());
        assert.equal(feedback()?.effectiveReads, 1);
        assert.deepEqual(feedback()?.retry, { attempts: 1, input: 1600, inputSamples: 1, output: 14, outputSamples: 1 });
    });
}

test("a completed first projection survives a later automatic retry with a blocked terminal", async t => {
    const { send, feedback, requests } = await fixture(t, "thought", "blocked");
    const wire = await send();
    assert.equal(requests.length, 2, wire);
    assert.deepEqual(feedback()?.tools, [{ kind: "shell", archived: 1, reused: 0 }]);
});

test("bodyless 2xx and rejected requests leave CCR sources unconfirmed until an accepted retry", async t => {
    // A zero-length 200 triggers a single in-loop empty-stream retry.
    const { send, feedback, requests } = await fixture(t, "no-content", "empty", "reject", "reject", "text", "text");
    for (const status of [204, 200, 400]) {
        await send(history, status);
        if (status === 200) assert.equal(requests.length, 3);
        assert.deepEqual(feedback()?.tools, []);
        assert.equal(feedback()?.layers.ccr.saved, 0);
    }
    await send();
    const confirmed = feedback()!;
    assert.deepEqual(confirmed.tools, [{ kind: "shell", archived: 1, reused: 0 }]);
    assert.ok(confirmed.layers.ccr.saved > 0);
    await send();
    assert.deepEqual(feedback(), confirmed);
});

for (const stream of [true, false]) {
    test("non-injected " + (stream ? "SSE" : "JSON") + " needs an explicit Google terminal for archive feedback", async t => {
        const rejected: Reply[] = stream ? ["done", "blocked"] : ["cut", "blocked"];
        const { send, feedback, requests } = await fixture(t, ...rejected, stream ? "capped" : "text");
        const lane = stream ? "sse" : "json";
        for (const kind of rejected) {
            const wire = await send(history, 200, lane);
            assert.match(requests.at(-1)!.body, /acp-stored/);
            if (kind === "done") assert.match(wire, /\[DONE\]/);
            if (kind === "blocked") assert.match(wire, /SAFETY/);
            assert.deepEqual(feedback()?.tools, [], kind);
            assert.equal(feedback()?.layers.ccr.saved, 0);
        }
        assert.match(await send(history, 200, lane), stream ? /MAX_TOKENS/ : /STOP/);
        assert.deepEqual(feedback()?.tools, [{ kind: "shell", archived: 1, reused: 0 }]);
    });
}

test("mixed real and CCR calls roll back on interrupted delivery and charge exactly one replay", async t => {
    const { send, requests, feedback, receiptTokens } = await fixture(t, "mixed", "cut", "text", "text");
    assert.match(await send(), /read_file/);
    assert.equal(requests.length, 1);
    assert.equal(feedback()?.effectiveReads, 0);
    const follow: GoogleContent[] = [
        ...history,
        { role: "model", parts: [realCall] },
        { role: "user", parts: [{ functionResponse: { id: "probe", name: "read_file", response: { output: "short" } } }] },
    ];
    assert.match(await send(follow), /truncated/);
    assert.ok(requests[1]!.body.includes(evidence));
    assert.equal(feedback()?.effectiveReads, 0);
    assert.equal(feedback()?.layers.ccr.returned, 0);
    assert.match(await send(follow), /visible model reply/);
    assert.ok(requests[2]!.body.includes(evidence));
    const delivered = feedback()!;
    assert.equal(delivered.effectiveReads, 1);
    assert.equal(delivered.layers.ccr.returned, receiptTokens());
    await send([...follow, { role: "model", parts: [{ text: "visible model reply" }] }, { role: "user", parts: [{ text: "Continue" }] }]);
    assert.equal(requests.length, 4);
    // The settled Google tail can replay for prefix stability. It must not
    // re-queue the delivery or count those bytes again.
    assert.equal(requests[3]!.body.split(evidence).length - 1, 1);
    assert.deepEqual(feedback(), delivered);
});
