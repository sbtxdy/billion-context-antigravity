import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { findV1Continuation, spliceV1ContinuationInner } from "../src/v1internal.ts";

// #6963: Antigravity (CloudCode) continues a MAX_TOKENS-cut turn by resending
// the SAME input plus a continuationToken. Upstream binds the token to the
// exact inner bytes it saw on the minting leg and 400s any deviation — and
// bili's stateful pipeline (nudge / status line / ACP tag re-render / output
// clamp) mutated leg 2's outbound vs leg 1's. The fix replays the cached
// minting-leg egress inner, splicing back only the client's fresh
// maxOutputTokens and the token itself. These tests pin the splice helpers
// hermetically and the replay contract through the real proxy.

const CONV_ID = "3f9c1a6e-4b2d-4e8a-9c1f-2d5e8b7a6c4d";
const MODEL = "gemini-4-argon-high";

type Call = { path: string; raw: string };

function sse(data: unknown): string {
    return `data: ${JSON.stringify(data)}\n\n`;
}

function gcr(text: string): Record<string, unknown> {
    return {
        candidates: [{ index: 0, content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5, totalTokenCount: 105 },
    };
}

function envelope(resp: Record<string, unknown>): Record<string, unknown> {
    return { response: resp, traceId: "trace-xyz", metadata: {} };
}

function contents(tag: string): { role: string; parts: { text: string }[] }[] {
    const out: { role: string; parts: { text: string }[] }[] = [];
    for (let i = 0; i < 6; i++) {
        out.push({ role: i % 2 === 0 ? "user" : "model", parts: [{ text: `${tag} Turn ${i}: ` + "marker".repeat(40) }] });
    }
    return out;
}

function systemInstruction(convId?: string): Record<string, unknown> {
    const head = "<user_information>\nCurrent Date: 2026-10-14\nOperating System: Windows 11\n";
    const tail = convId ? `\nConversation ID: ${convId}\n</user_information>` : "\n</user_information>";
    return { parts: [{ text: head + tail }] };
}

type V1Opts = {
    convId?: string;
    requestType?: string;
    model?: string;
    tools?: boolean;
    contents?: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    maxOutputTokens?: number;
    requestId?: string;
    // Where the continuation token rides: envelope meta, inner root, or
    // inner.generationConfig — camelCase or snake_case.
    token?: { location: "meta" | "inner" | "generationConfig"; value: string; snake?: boolean };
};

function v1Request(opts: V1Opts): Record<string, unknown> {
    const inner: Record<string, unknown> = {
        contents: opts.contents ?? contents("A"),
        systemInstruction: systemInstruction(opts.convId),
        generationConfig: { maxOutputTokens: opts.maxOutputTokens ?? 4096 },
        sessionId: -3750763034362895579,
    };
    if (opts.tools) inner.tools = [];
    const key = opts.token?.snake ? "continuation_token" : "continuationToken";
    if (opts.token) {
        if (opts.token.location === "inner") inner[key] = opts.token.value;
        else if (opts.token.location === "generationConfig") (inner.generationConfig as Record<string, unknown>)[key] = opts.token.value;
    }
    const env: Record<string, unknown> = {
        project: "aicode-consumers",
        requestId: opts.requestId ?? `agent/${CONV_ID}`,
        model: opts.model ?? MODEL,
        userAgent: "antigravity",
        requestType: opts.requestType ?? "agent",
        request: inner,
    };
    if (opts.token?.location === "meta") env[key] = opts.token.value;
    return env;
}

function makeUpstream(calls: Call[]): http.Server {
    return http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const path = req.url ?? "";
            calls.push({ path, raw });
            if (path.includes(":streamGenerateContent") || path.includes(":generateContent")) {
                res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
                res.write(sse(envelope(gcr("hello from cloudcode"))));
                res.end();
            } else if (path.includes(":countTokens")) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify(envelope({ totalTokens: 42 })));
            } else {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ userInfo: { uid: 1 } }));
            }
        });
    });
}

function startProxy(upstreamPort: number, extraCompress?: Record<string, unknown>, kernelOverrides?: Partial<ReturnType<typeof defaultConfig>>): Promise<http.Server> {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    return startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { [MODEL]: { context: 10_000 } } } },
        modelContextLimit: 10_000,
        kernelConfig: defaultConfig(10_000, kernelOverrides),
        compress: { injectTool: true, injectNudge: true, ...extraCompress },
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
}

async function drive(proxyPort: number, upstreamPort: number, path: string, body: unknown): Promise<{ status: number; text: string }> {
    const resp = await fetch(`http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    });
    return { status: resp.status, text: await resp.text() };
}

function ssePayloads(text: string): unknown[] {
    const out: unknown[] = [];
    for (const chunk of text.split("\n\n")) {
        const line = chunk.split("\n").find((l) => l.startsWith("data:"));
        if (!line) continue;
        const payload = line.slice(5).trim();
        if (payload === "" || payload === "[DONE]") continue;
        try { out.push(JSON.parse(payload)); } catch { /* non-JSON keepalive */ }
    }
    return out;
}

// Strip exactly the two fields the replay is allowed to splice (the token and
// the client's fresh maxOutputTokens, either spelling) so the rest of the
// inner can be compared byte-for-byte.
function normalizeInner(inner: Record<string, unknown>): Record<string, unknown> {
    const c: Record<string, unknown> = { ...inner };
    const gc = c.generationConfig;
    if (gc && typeof gc === "object" && !Array.isArray(gc)) {
        const g = { ...(gc as Record<string, unknown>) };
        delete g.maxOutputTokens;
        delete g.max_output_tokens;
        delete g.continuationToken;
        delete g.continuation_token;
        c.generationConfig = Object.keys(g).length > 0 ? g : undefined;
        if (c.generationConfig === undefined) delete c.generationConfig;
    }
    delete c.continuationToken;
    delete c.continuation_token;
    return c;
}

// ---------------------------------------------------------------------------
// Splice helpers (hermetic)
// ---------------------------------------------------------------------------

test("findV1Continuation locates the token at meta / inner / generationConfig, camelCase + snake_case", () => {
    const meta = { project: "p", continuationToken: "t-meta" };
    const inner = { contents: [], generationConfig: { continuationToken: "t-gc" } };
    const found = findV1Continuation(meta, inner);
    assert.deepEqual(found, { location: "meta", key: "continuationToken", value: "t-meta" }, "meta wins over inner");

    const atInner = findV1Continuation({}, { continuation_token: "t-inner", generationConfig: { continuationToken: "t-gc" } });
    assert.deepEqual(atInner, { location: "inner", key: "continuation_token", value: "t-inner" }, "inner root wins over generationConfig, snake_case kept");

    const atGc = findV1Continuation({}, { generationConfig: { continuation_token: "t-gc" } });
    assert.deepEqual(atGc, { location: "generationConfig", key: "continuation_token", value: "t-gc" });

    assert.equal(findV1Continuation({}, { generationConfig: {} }), undefined, "no token anywhere");
    assert.equal(findV1Continuation({}, { generationConfig: { continuationToken: "" } }), undefined, "empty string is not a token");
    assert.equal(findV1Continuation({}, { generationConfig: { continuationToken: 42 } }), undefined, "non-string is not a token");
});

test("spliceV1ContinuationInner: generationConfig location splices token + raised maxOutputTokens, rest stays byte-identical", () => {
    const cached = {
        contents: [{ role: "user", parts: [{ text: "x" }] }],
        systemInstruction: { parts: [{ text: "sys" }] },
        tools: [{ name: "compress" }],
        sessionId: -3750763034362895579,
        generationConfig: { maxOutputTokens: 4096, temperature: 0.7 },
    };
    const incoming = {
        contents: [{ role: "user", parts: [{ text: "CHANGED" }] }],
        generationConfig: { maxOutputTokens: 8192, continuationToken: "tok-1" },
    };
    const out = spliceV1ContinuationInner(cached, incoming, { location: "generationConfig", key: "continuationToken", value: "tok-1" });
    const gc = out.generationConfig as Record<string, unknown>;
    assert.equal(gc.continuationToken, "tok-1");
    assert.equal(gc.maxOutputTokens, 8192, "client's raised budget wins");
    assert.equal(gc.temperature, 0.7, "other generationConfig fields preserved");
    assert.deepEqual(out.contents, cached.contents, "contents stay byte-identical to the minting leg");
    assert.deepEqual(out.tools, cached.tools, "tools stay byte-identical to the minting leg");
    assert.equal(out.sessionId, cached.sessionId);
});

test("spliceV1ContinuationInner: inner-root location splices at the root, not into generationConfig", () => {
    const cached = { contents: [], generationConfig: { maxOutputTokens: 4096 } };
    const out = spliceV1ContinuationInner(cached, { generationConfig: { maxOutputTokens: 9999, continuationToken: "t" } }, { location: "inner", key: "continuationToken", value: "t" });
    const gc = out.generationConfig as Record<string, unknown>;
    assert.equal(out.continuationToken, "t");
    assert.equal(gc.continuationToken, undefined, "token must not leak into generationConfig");
    assert.equal(gc.maxOutputTokens, 9999);
});

test("spliceV1ContinuationInner: meta location leaves the inner untouched (relay re-wraps with the incoming meta)", () => {
    const cached = { contents: [{ role: "user", parts: [{ text: "x" }] }], generationConfig: { maxOutputTokens: 4096 } };
    const out = spliceV1ContinuationInner(cached, { generationConfig: { maxOutputTokens: 2048 } }, { location: "meta", key: "continuationToken", value: "t" });
    const gc = out.generationConfig as Record<string, unknown>;
    assert.equal(out.continuationToken, undefined);
    assert.equal(gc.continuationToken, undefined);
    assert.equal(gc.max_output_tokens, undefined);
    assert.equal(gc.maxOutputTokens, 2048, "raised budget still spliced");
    assert.deepEqual(out.contents, cached.contents);
});

test("spliceV1ContinuationInner replaces the cached output budget across spelling changes", () => {
    for (const [oldKey, newKey] of [["maxOutputTokens", "max_output_tokens"], ["max_output_tokens", "maxOutputTokens"]] as const) {
        const cached = { generationConfig: { [oldKey]: 4096, temperature: 0.7 } };
        const incoming = { generationConfig: { [newKey]: 8192, continuation_token: "fresh" } };
        const out = spliceV1ContinuationInner(cached, incoming, findV1Continuation({}, incoming)!);
        assert.deepEqual(out.generationConfig, { temperature: 0.7, ...incoming.generationConfig });
        assert.equal(cached.generationConfig[oldKey], 4096);
    }
});

test("spliceV1ContinuationInner: non-finite maxOutputTokens keeps the cached value", () => {
    const cached = { generationConfig: { maxOutputTokens: 4096 } };
    const out = spliceV1ContinuationInner(cached, { generationConfig: { maxOutputTokens: "huge", continuationToken: "t" } }, { location: "generationConfig", key: "continuationToken", value: "t" });
    assert.equal((out.generationConfig as Record<string, unknown>).maxOutputTokens, 4096, "string budget is ignored, cached value kept");
    const out2 = spliceV1ContinuationInner(cached, { generationConfig: { continuationToken: "t" } }, { location: "generationConfig", key: "continuationToken", value: "t" });
    assert.equal((out2.generationConfig as Record<string, unknown>).maxOutputTokens, 4096, "absent budget keeps the cached value");
});

// ---------------------------------------------------------------------------
// Replay contract through the real proxy
// ---------------------------------------------------------------------------

test("#6963 A: a continuation leg replays the minting leg's egress inner byte-identical", async () => {
    const calls: Call[] = [];
    const upstream = makeUpstream(calls);
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxy(upstreamPort);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    try {
        // Leg 1: the minting turn (MAX_TOKENS-cut in production; a plain turn
        // here is enough to mint the cache).
        const leg1 = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse", v1Request({ convId: CONV_ID, tools: true }));
        assert.equal(leg1.status, 200, `leg 1 must succeed, got HTTP ${leg1.status}: ${leg1.text.slice(0, 300)}`);

        // Leg 2: the client resends the SAME inbound plus the token, with a
        // raised maxOutputTokens (accumulated across legs) and a fresh
        // requestId (the envelope meta differs per leg by design).
        const leg2 = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse",
            v1Request({ convId: CONV_ID, tools: true, requestId: `agent/${CONV_ID}/2`, maxOutputTokens: 8192, token: { location: "generationConfig", value: "tok-abc" } }));
        assert.equal(leg2.status, 200, `leg 2 must succeed, got HTTP ${leg2.status}: ${leg2.text.slice(0, 300)}`);
        assert.match(leg2.text, /hello from cloudcode/);

        const env1 = JSON.parse(calls[0].raw) as Record<string, unknown>;
        const env2 = JSON.parse(calls[1].raw) as Record<string, unknown>;
        const inner1 = env1.request as Record<string, unknown>;
        const inner2 = env2.request as Record<string, unknown>;

        // The spliced fields carry leg 2's fresh values.
        const gc2 = inner2.generationConfig as Record<string, unknown>;
        assert.equal(gc2.continuationToken, "tok-abc", "token spliced back into generationConfig");
        assert.equal(gc2.maxOutputTokens, 8192, "client's raised budget reaches upstream");

        // Everything else is byte-identical to the minting leg's egress inner
        // — re-running the stateful pipeline (nudge / status line / ACP tag
        // re-render / clamp) would have mutated it and upstream 400s the leg.
        assert.deepEqual(normalizeInner(inner2), normalizeInner(inner1), "egress inner must equal the minting leg's egress inner modulo the spliced fields");

        // The envelope is re-wrapped from leg 2's OWN meta (fresh requestId),
        // not the cached leg-1 meta.
        assert.equal(env2.requestId, `agent/${CONV_ID}/2`, "egress envelope carries the incoming leg's meta");
        assert.equal(env2.project, "aicode-consumers");
    } finally {
        proxy.close(); upstream.close();
    }
});

test("interleaved v1 turns replay only the matching request, even after a failed or late reply", async () => {
    const { peekSession, memoryReport, resetSessionCompression } = await import("../src/session.ts");
    const convId = "3f9c1a6e-4b2d-4e8a-9c1f-2d5e8b7a69aa";
    const calls = new Map<string, Record<string, unknown>>();
    const arrived = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const blocked = new Map(["rejected-1", "rejected-2", "rejected-3"].map(id => [id, Promise.withResolvers<void>()]));
    const rejectAll = Promise.withResolvers<void>();
    const upstream = http.createServer(async (req, res) => {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const env = JSON.parse(raw);
        calls.set(env.requestId, env.request);
        if (env.requestId === "first") {
            arrived.resolve();
            await resume.promise;
        }
        const hold = blocked.get(env.requestId);
        if (hold) {
            hold.resolve();
            await rejectAll.promise;
        }
        if (env.requestId.startsWith("rejected")) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { code: 400, message: "invalid input" } }));
            return;
        }
        const result = envelope(gcr("interleaved answer"));
        const inner = result.response as Record<string, unknown>;
        const candidate = (inner.candidates as Array<Record<string, unknown>>)[0]!;
        if (["first", "second", "no-token"].includes(env.requestId)) candidate.finishReason = "MAX_TOKENS";
        if (env.requestId === "first") result.continuationToken = "token-first";
        if (env.requestId === "second") candidate.continuation_token = "token-second";
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sse(result));
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxy(upPort);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    const send = async (requestId: string, tag: string, token?: string, model = MODEL) => {
        const response = await drive(proxyPort, upPort, "/v1internal:streamGenerateContent?alt=sse",
            v1Request({ convId, tools: true, requestId, model, contents: contents(tag),
                ...(token ? { token: { location: "generationConfig" as const, value: token }, maxOutputTokens: 8192 } : {}) }));
        assert.equal(response.status, requestId.startsWith("rejected") ? 400 : 200);
        const inner = calls.get(requestId)!;
        assert.ok(inner);
        if (token) assert.equal((inner.generationConfig as Record<string, unknown>).continuationToken, token);
        return normalizeInner(inner);
    };
    try {
        const first = send("first", "ORIGINAL_A");
        await Promise.race([arrived.promise, first]);
        const second = await send("second", "ORIGINAL_B");
        resume.resolve();
        const original = await first;
        await send("rejected", "FAILED_C");
        assert.deepEqual(await send("continue-A", "ORIGINAL_A", "token-first"), original);
        assert.deepEqual(await send("continue-B", "ORIGINAL_B", "token-second"), second);
        assert.match(JSON.stringify(await send("unseen", "FRESH_D", "unknown")), /FRESH_D/);
        assert.match(JSON.stringify(await send("other-model", "FRESH_E", "token-first", "gemini-4-hydrogen")), /FRESH_E/);
        const unbound = await send("no-token", "NO_TOKEN_F");
        await send("other", "OTHER_G");
        assert.deepEqual(await send("continue-F", "NO_TOKEN_F", "late-token"), unbound);

        const session = peekSession(convId)!;
        const replayBytes = () => memoryReport().sessions.find(row => row.id === convId)?.replayBodyBytes;
        const outstanding = await send("first", "STILL_OUTSTANDING");
        const bytes = replayBytes();
        const failing: Promise<Record<string, unknown>>[] = [];
        for (const [requestId, hold] of blocked) {
            const done = send(requestId, requestId);
            failing.push(done);
            await Promise.race([hold.promise, done]);
        }
        rejectAll.resolve();
        await Promise.all(failing);
        assert.equal(replayBytes(), bytes, "failed concurrent sends must release only their own unconfirmed snapshots");
        assert.deepEqual(await send("rejected-retry", "placeholder", "token-first"), outstanding);
        assert.equal(replayBytes(), bytes, "a failed continuation retains its source and drops its own attempt");
        assert.deepEqual(await send("recovered", "placeholder", "token-first"), outstanding);
        resetSessionCompression(session);
        assert.equal(memoryReport().sessions.find(row => row.id === convId)?.replayBodyBytes, 0);
    } finally {
        resume.resolve();
        rejectAll.resolve();
        proxy.close(); upstream.close();
    }
});

test("#6963 B: a continuation leg without a prior egress falls back to the full pipeline", async () => {
    const calls: Call[] = [];
    const upstream = makeUpstream(calls);
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxy(upstreamPort);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    try {
        // Fresh conversation: the token arrives before any minting leg was
        // egressed (client-side restart / first leg after a bili restart).
        // The pipeline must still run — no crash, upstream gets a processed
        // body (compress tool injected).
        const leg = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse",
            v1Request({ convId: "aaaa1111-2222-3333-4444-555566667777", tools: true, token: { location: "generationConfig", value: "tok-orphan" } }));
        assert.equal(leg.status, 200, `orphan continuation leg must not crash the pipeline, got HTTP ${leg.status}: ${leg.text.slice(0, 300)}`);
        const inner = (JSON.parse(calls[0].raw) as Record<string, unknown>).request as Record<string, unknown>;
        assert.ok(Array.isArray(inner.tools) && (inner.tools as unknown[]).length >= 1, "fallback leg enters the pipeline (compress tool injected)");
        assert.equal((inner.generationConfig as Record<string, unknown>).continuationToken, "tok-orphan", "token forwarded on the fallback path");
    } finally {
        proxy.close(); upstream.close();
    }
});

test("#6963 C: countTokens egress does not clobber the continuation cache", async () => {
    const calls: Call[] = [];
    const upstream = makeUpstream(calls);
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxy(upstreamPort);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    try {
        // Leg 1 mints the cache with contents tagged "A".
        await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse", v1Request({ convId: CONV_ID, tools: true, contents: contents("A") }));
        // A countTokens side request with DIFFERENT contents ("B") must not
        // overwrite the cache — it never mints continuation tokens.
        const ct = await drive(proxyPort, upstreamPort, "/v1internal:countTokens", v1Request({ convId: CONV_ID, tools: true, contents: contents("B") }));
        assert.equal(ct.status, 200, `countTokens must succeed, got HTTP ${ct.status}: ${ct.text.slice(0, 300)}`);
        // Leg 2 continues: the replay must be leg 1's inner (contents "A"),
        // not the countTokens inner (contents "B").
        const leg2 = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse",
            v1Request({ convId: CONV_ID, tools: true, contents: contents("A"), maxOutputTokens: 8192, token: { location: "generationConfig", value: "tok-c" } }));
        assert.equal(leg2.status, 200);
        const inner2 = (JSON.parse(calls[2].raw) as Record<string, unknown>).request as Record<string, unknown>;
        const inner1 = (JSON.parse(calls[0].raw) as Record<string, unknown>).request as Record<string, unknown>;
        assert.deepEqual(inner2.contents, inner1.contents, "replay must be the minting leg's inner, not the countTokens inner");
        assert.match(JSON.stringify(inner2.contents), /A Turn 0/, "contents are the minting leg's, not the countTokens leg's");
    } finally {
        proxy.close(); upstream.close();
    }
});

test("#6963 D: a token at the inner root or the envelope meta is honored on replay", async () => {
    const calls: Call[] = [];
    const upstream = makeUpstream(calls);
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxy(upstreamPort);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    try {
        // Mint with a plain turn.
        await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse", v1Request({ convId: CONV_ID, tools: true }));
        // Leg 2a: token at the inner root.
        const leg2a = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse",
            v1Request({ convId: CONV_ID, tools: true, requestId: `agent/${CONV_ID}/2a`, token: { location: "inner", value: "tok-root" } }));
        assert.equal(leg2a.status, 200);
        const env2a = JSON.parse(calls[1].raw) as Record<string, unknown>;
        const inner2a = env2a.request as Record<string, unknown>;
        assert.equal(inner2a.continuationToken, "tok-root", "token spliced back at the inner root");
        assert.equal((inner2a.generationConfig as Record<string, unknown>).continuationToken, undefined, "token must not leak into generationConfig");
        assert.deepEqual(normalizeInner(inner2a), normalizeInner((JSON.parse(calls[0].raw) as Record<string, unknown>).request as Record<string, unknown>));

        // Leg 2b: token in the envelope meta — the inner stays token-free and
        // the relay re-wraps with leg 2b's own meta, which carries it.
        const leg2b = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse",
            v1Request({ convId: CONV_ID, tools: true, requestId: `agent/${CONV_ID}/2b`, token: { location: "meta", value: "tok-meta" } }));
        assert.equal(leg2b.status, 200);
        const env2b = JSON.parse(calls[2].raw) as Record<string, unknown>;
        const inner2b = env2b.request as Record<string, unknown>;
        assert.equal(env2b.continuationToken, "tok-meta", "envelope meta carries the incoming leg's token");
        assert.equal(inner2b.continuationToken, undefined, "inner root stays token-free");
        assert.equal((inner2b.generationConfig as Record<string, unknown>).continuationToken, undefined, "generationConfig stays token-free");
        assert.deepEqual(normalizeInner(inner2b), normalizeInner((JSON.parse(calls[0].raw) as Record<string, unknown>).request as Record<string, unknown>));
    } finally {
        proxy.close(); upstream.close();
    }
});

test("#6963 E: the replayed leg streams its response back enveloped", async () => {
    const calls: Call[] = [];
    const upstream = makeUpstream(calls);
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxy(upstreamPort);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    try {
        await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse", v1Request({ convId: CONV_ID, tools: true }));
        const leg2 = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse",
            v1Request({ convId: CONV_ID, tools: true, maxOutputTokens: 8192, token: { location: "generationConfig", value: "tok-e" } }));
        assert.equal(leg2.status, 200);
        const frames = ssePayloads(leg2.text);
        assert.ok(frames.length >= 1, `expected at least one SSE frame, got: ${leg2.text.slice(0, 300)}`);
        for (const f of frames) {
            assert.ok((f as Record<string, unknown>).response !== undefined, "client frame re-wrapped in {response}");
        }
        assert.match(leg2.text, /hello from cloudcode/);
    } finally {
        proxy.close(); upstream.close();
    }
});

test("#6963 F: continuation leg strips echoed <acp> tags while preserving thoughtSignature", async () => {
    let callCount = 0;
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            callCount++;
            res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
            if (callCount === 1) {
                res.write(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "leg1 ok" }] }, finishReason: "STOP" }] } })}\n\n`);
                res.end();
                return;
            }
            const frame = {
                response: {
                    candidates: [{
                        content: {
                            role: "model",
                            parts: [
                                { thought: true, text: "thinking <acp>m00001</acp>", thoughtSignature: "sig-keep-6963f" },
                                { text: 'Answer <acp tokens="1.2K" type="text">m00001</acp>verified!' },
                            ],
                        },
                        finishReason: "STOP",
                    }],
                },
            };
            res.write(`data: ${JSON.stringify(frame)}\n\n`);
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxy(upstreamPort);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    try {
        await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse", v1Request({ convId: CONV_ID, tools: true }));
        const leg2 = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse",
            v1Request({ convId: CONV_ID, tools: true, maxOutputTokens: 8192, token: { location: "generationConfig", value: "tok-f" } }));
        assert.equal(leg2.status, 200);
        const frames = ssePayloads(leg2.text) as Array<{ response?: { candidates?: Array<{ content?: { parts?: Array<Record<string, unknown>> } }> } }>;
        const parts = frames.flatMap((f) => f.response?.candidates?.[0]?.content?.parts ?? []);
        const thoughtPart = parts.find((p) => p.thought === true);
        assert.equal(thoughtPart?.thoughtSignature, "sig-keep-6963f", "thoughtSignature preserved verbatim");
        const visibleText = parts.filter((p) => p.thought !== true).map((p) => String(p.text ?? "")).join("");
        assert.ok(!visibleText.includes("<acp"), `echoed <acp> tag must be stripped, got: ${visibleText}`);
        assert.ok(visibleText.includes("verified!"), `visible prose preserved, got: ${visibleText}`);
    } finally {
        proxy.close(); upstream.close();
    }
});

test("#6963 JSON continuation preserves snake_case signed text and promotes the proxy call signature", async () => {
    const signed = { text: 'signed <acp tokens="5">m00002</acp> kept', thought_signature: "signed-text" };
    const parts = [
        signed,
        { text: 'unsigned <acp tokens="5">m00002</acp> stripped' },
        { functionCall: { name: "compress", args: {} }, thought_signature: "signed-call" },
        { functionCall: { name: "read_file", args: { path: "a.ts" } } },
    ];
    let round = 0;
    const upstream = http.createServer((req, res) => {
        req.resume();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(envelope(++round === 1
            ? { candidates: [{ content: { role: "model", parts: [{ text: "cut" }] }, finishReason: "MAX_TOKENS" }], continuationToken: "tok-json" }
            : { candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] })));
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxy(upstreamPort);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    try {
        const send = (opts: V1Opts) => drive(proxyPort, upstreamPort, "/v1internal:generateContent", v1Request({ convId: CONV_ID, tools: true, ...opts }));
        const first = await send({});
        assert.equal(first.status, 200);
        const token = JSON.parse(first.text).response.continuationToken;
        assert.equal(token, "tok-json");
        const second = await send({ maxOutputTokens: 8192, token: { location: "generationConfig", value: token } });
        assert.equal(second.status, 200);
        const out = JSON.parse(second.text).response.candidates[0].content.parts;
        assert.deepEqual(out[0], signed);
        assert.equal(out[1].text, "unsigned  stripped");
        assert.equal(out[2].functionCall.name, "read_file");
        assert.equal(out[2].thoughtSignature, "signed-call");
    } finally {
        proxy.close(); upstream.close();
    }
});

test("#6963 G (AC-P2): continuation leg intercepts proxy tool calls, strips continuationToken on Round 2, and preserves billing", async () => {
    const { listSessions } = await import("../src/session.ts");
    const calls: Call[] = [];
    let reqIdx = 0;
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            calls.push({ path: req.url ?? "", raw });
            reqIdx++;
            res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
            if (reqIdx === 1) {
                // Leg 1: minting leg finishes with MAX_TOKENS
                res.write(sse(envelope({
                    candidates: [{ index: 0, content: { role: "model", parts: [{ text: "partial leg 1" }] }, finishReason: "MAX_TOKENS" }],
                    usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 50, totalTokenCount: 170 },
                })));
                res.end();
                return;
            }
            if (reqIdx === 2) {
                res.end(); // Leg 2 lost its stream before its first frame.
                return;
            }
            if (reqIdx === 3) {
                // Leg 2 Round 1: model invokes proxy tool acp_status during continuation!
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: {
                            role: "model",
                            parts: [{ functionCall: { id: "call_cont_status", name: "acp_status", args: {} } }],
                        },
                        finishReason: "STOP",
                    }],
                    usageMetadata: { promptTokenCount: 130, candidatesTokenCount: 20, totalTokenCount: 150 },
                })));
                res.end();
                return;
            }
            // Leg 2 Round 2: final prose answer after receiving acp_status tool result
            res.write(sse(envelope({
                candidates: [{
                    index: 0,
                    content: { role: "model", parts: [{ text: "continuation-tool-ok" }] },
                    finishReason: "STOP",
                }],
                usageMetadata: { promptTokenCount: 180, candidatesTokenCount: 30, totalTokenCount: 210 },
            })));
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxy(upstreamPort);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    const convG = "7a1d8f40-6963-4000-8000-000000000007";
    try {
        // Leg 1
        const leg1 = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse",
            v1Request({ convId: convG, tools: true, requestId: `agent/${convG}/1` }));
        assert.equal(leg1.status, 200);

        // Leg 2 with continuationToken in generationConfig
        const leg2 = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse",
            v1Request({
                convId: convG,
                tools: true,
                maxOutputTokens: 8192,
                requestId: `agent/${convG}/2`,
                token: { location: "generationConfig", value: "tok-g-6963" },
            }));
        assert.equal(leg2.status, 200);
        assert.equal(calls.length, 4, "Leg 1 + empty Leg 2 + blind replay + tool follow-up");
        assert.deepEqual(JSON.parse(calls[2]!.raw), JSON.parse(calls[1]!.raw), "blind replay preserves the exact envelope and continuation token");
        assert.ok(!leg2.text.includes("call_cont_status"), "proxy tool call must NOT leak to client on continuation leg");
        assert.ok(leg2.text.includes("continuation-tool-ok"), "Round 2 final answer must reach client");

        // Round 2 outbound request must have continuationToken STRIPPED and carry acp_status functionResponse
        const envRound2 = JSON.parse(calls[3]!.raw) as Record<string, unknown>;
        const innerRound2 = envRound2.request as Record<string, unknown>;
        assert.equal(envRound2.continuationToken, undefined, "meta continuationToken must be stripped on Round 2");
        assert.equal(innerRound2.continuationToken, undefined, "inner continuationToken must be stripped on Round 2");
        assert.equal((innerRound2.generationConfig as Record<string, unknown>)?.continuationToken, undefined, "generationConfig continuationToken must be stripped on Round 2");
        assert.ok(JSON.stringify(innerRound2.contents).includes("acp_status"), "Round 2 must include acp_status result");

        // Session billing recorded on the real session
        const sess = listSessions().find((s) => s.id.includes(convG));
        assert.ok(sess, `expected session containing ${convG}`);
        assert.ok(sess!.stats.inputTokens >= 180, `continuation leg must record usage billing, got ${sess!.stats.inputTokens}`);
    } finally {
        proxy.close(); upstream.close();
    }
});

test("#6963 H (AC-P3): client abort mid-request does NOT arm failure shrink or drop pending retrievals", async () => {
    const { listSessions } = await import("../src/session.ts");
    const convH = "7a1d8f40-6963-4000-8000-000000000008";
    let reqCount = 0;
    const upstream = http.createServer((_req, res) => {
        reqCount++;
        if (reqCount === 1) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(sse(envelope(gcr("turn 1 ok"))));
            res.end();
            return;
        }
        // Turn 2: hold connection open long enough for client to abort before response headers
        const timer = setTimeout(() => {
            if (!res.writableEnded) {
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write(sse(envelope(gcr("late"))));
                res.end();
            }
        }, 1200);
        res.on("close", () => clearTimeout(timer));
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxy(upstreamPort, { ccr: { enabled: true } });
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    try {
        // Turn 1 creates the real session
        const t1 = await drive(
            proxyPort,
            upstreamPort,
            "/v1internal:streamGenerateContent?alt=sse",
            v1Request({ convId: convH, tools: true, requestId: `agent/${convH}/1` }),
        );
        assert.equal(t1.status, 200);
        const sess = listSessions().find((s) => s.id.includes(convH));
        assert.ok(sess, `expected real session for ${convH}`);
        assert.equal(sess!.stats.lastInputTokensSource, "usage", "Turn 1 established real usage baseline");
        const baselineTokens = sess!.stats.lastInputTokens;
        sess!.pendingRetrievals.push({
            ref: "m00001",
            injection: { id: "ret_1", role: "user", contentType: "text", text: "important retrieved payload" },
            queuedAt: Date.now(),
            tokens: 10,
            chars: 28,
            ccr: true,
        });

        const ac = new AbortController();
        setTimeout(() => ac.abort(), 80);
        await assert.rejects(
            fetch(`http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1internal:streamGenerateContent?alt=sse`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(v1Request({ convId: convH, tools: true, requestId: `agent/${convH}/2` })),
                signal: ac.signal,
            }),
        );
        // Allow server close/catch handler to settle
        await new Promise((r) => setTimeout(r, 150));

        assert.equal(sess!.stats.lastInputTokensSource, "usage", "client abort must NEVER overwrite usage baseline with failure-arm");
        assert.equal(sess!.stats.lastInputTokens, baselineTokens, "client abort must NEVER inflate lastInputTokens");
        assert.equal(sess!.pendingRetrievals.length, 1, "client abort must NOT drop pending retrievals");
    } finally {
        proxy.close(); upstream.close();
    }
});

test("#6963 I (AC-P4): v1internal overflow 400 learns unwrapped model ceiling without changing normal trigger ratio", async () => {
    const { listSessions } = await import("../src/session.ts");
    const convI = "7a1d8f40-6963-4000-8000-000000000009";
    const upstream = http.createServer((_req, res) => {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({
            error: {
                code: 400,
                message: "The input token count (12000) exceeds the maximum number of tokens allowed (10000).",
                status: "INVALID_ARGUMENT",
            },
        }));
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxy(upstreamPort);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    try {
        const res = await drive(
            proxyPort,
            upstreamPort,
            "/v1internal:streamGenerateContent?alt=sse",
            v1Request({ convId: convI, tools: true, requestId: `agent/${convI}/1` }),
        );
        assert.equal(res.status, 400);
        const sess = listSessions().find((s) => s.id.includes(convI));
        assert.ok(sess, `expected real session for ${convI}`);
        assert.equal(sess!.stats.lastInputTokensSource, "overflow-arm", "overflow 400 must arm overflow-arm");
        assert.equal(sess!.stats.overflowArmTokens, 10_000, "overflow 400 must record upstream-stated window");
        assert.equal(sess!.stats.lastInputTokensModel, MODEL, "overflow 400 must record unwrapped v1internal model");
    } finally {
        proxy.close(); upstream.close();
    }
});

test("AC-H1: v1internal continuation leg after Leg 1 in-loop compress rebuilds Leg 2 proxy-tool round from folded view", async () => {
    const convH1 = "7a1d8f40-6963-4000-8000-000000000010";
    const calls: Call[] = [];
    let reqIdx = 0;
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            calls.push({ path: req.url ?? "", raw });
            reqIdx += 1;
            res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
            if (reqIdx === 1) {
                // Leg 1 Round 1: invoke compress on m00001-m00004
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: {
                            role: "model",
                            parts: [{
                                functionCall: {
                                    id: "call_h1_cmp",
                                    name: "compress",
                                    args: {
                                        content: "m00002–m00005 Early setup\nFOLDED_SUMMARY_ANCHOR_6963_H1: Early turns covered initial project bootstrap, configuration flags, and verification checklist before recent work.",
                                    },
                                },
                                thoughtSignature: "sig-h1-cmp",
                            }],
                        },
                        finishReason: "STOP",
                    }],
                    usageMetadata: { promptTokenCount: 2400, candidatesTokenCount: 40, totalTokenCount: 2440 },
                })));
                res.end();
                return;
            }
            if (reqIdx === 2) {
                // Leg 1 Round 2 (post-fold): hits MAX_TOKENS so Antigravity issues continuation Leg 2
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: { role: "model", parts: [{ text: "partial leg 1 output after fold" }] },
                        finishReason: "MAX_TOKENS",
                    }],
                    usageMetadata: { promptTokenCount: 1100, candidatesTokenCount: 60, totalTokenCount: 1160 },
                })));
                res.end();
                return;
            }
            if (reqIdx === 3) {
                // Leg 2 Round 1 (continuation leg): model invokes proxy tool acp_status
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: {
                            role: "model",
                            parts: [{ functionCall: { id: "call_h1_status", name: "acp_status", args: {} } }],
                        },
                        finishReason: "STOP",
                    }],
                    usageMetadata: { promptTokenCount: 1150, candidatesTokenCount: 20, totalTokenCount: 1170 },
                })));
                res.end();
                return;
            }
            // Leg 2 Round 2: final prose answer after acp_status
            res.write(sse(envelope({
                candidates: [{
                    index: 0,
                    content: { role: "model", parts: [{ text: "leg2-folded-rebuilt-ok" }] },
                    finishReason: "STOP",
                }],
                usageMetadata: { promptTokenCount: 1250, candidatesTokenCount: 25, totalTokenCount: 1275 },
            })));
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxy(
        upstreamPort,
        {
            preserveRecentMessages: 2,
            preserveRecentTokens: 200,
            ccr: { enabled: false },
        },
        {
            preserveRecentMessages: 2,
            preserveRecentTokens: 200,
        },
    );
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    const earlyLine = "FOLDED_ORIGINAL_NEEDLE_6963_H1 bootstrap detail line 0123456789\n".repeat(32);
    const recentLine = "RECENT_TAIL_NEEDLE_6963_H1 active implementation work 0123456789\n".repeat(12);
    const convContents = [
        { role: "user", parts: [{ text: "Session anchor prompt: help me ship module alpha." }] },
        { role: "model", parts: [{ text: `Early A1:\n${earlyLine}` }] },
        { role: "user", parts: [{ text: `Early Q2:\n${earlyLine}` }] },
        { role: "model", parts: [{ text: `Early A2:\n${earlyLine}` }] },
        { role: "user", parts: [{ text: `Early Q3:\n${earlyLine}` }] },
        { role: "model", parts: [{ text: `Mid A3:\n${recentLine}` }] },
        { role: "user", parts: [{ text: `Recent Q4:\n${recentLine}` }] },
        { role: "model", parts: [{ text: `Recent A4:\n${recentLine}` }] },
        { role: "user", parts: [{ text: `Latest task:\n${recentLine}` }] },
    ];

    try {
        // Leg 1: Round 1 compresses m00001-m00004 -> Round 2 returns MAX_TOKENS
        const leg1 = await drive(
            proxyPort,
            upstreamPort,
            "/v1internal:streamGenerateContent?alt=sse",
            v1Request({ convId: convH1, tools: true, contents: convContents, requestId: `agent/${convH1}/1` }),
        );
        assert.equal(leg1.status, 200);
        assert.equal(calls.length, 2, "Leg 1 must execute Round 1 (compress) + Round 2 (MAX_TOKENS)");

        const leg1R2Inner = (JSON.parse(calls[1]!.raw) as Record<string, unknown>).request as Record<string, unknown>;
        const leg1R2Json = JSON.stringify(leg1R2Inner.contents);
        assert.ok(leg1R2Json.includes("[Compressed conversation section]"), "Leg 1 Round 2 must carry kernel fold summary anchor");
        assert.ok(leg1R2Json.includes("FOLDED_SUMMARY_ANCHOR_6963_H1"), "Leg 1 Round 2 must reflect folded summary");
        assert.equal(leg1R2Json.includes("FOLDED_ORIGINAL_NEEDLE_6963_H1"), false, "Leg 1 Round 2 must drop folded originals");

        // Leg 2: continuation leg with token -> Round 1 calls acp_status -> Round 2 rebuilds from folded processedMessages
        const leg2 = await drive(
            proxyPort,
            upstreamPort,
            "/v1internal:streamGenerateContent?alt=sse",
            v1Request({
                convId: convH1,
                tools: true,
                contents: convContents,
                maxOutputTokens: 8192,
                requestId: `agent/${convH1}/2`,
                token: { location: "generationConfig", value: "tok-h1-6963" },
            }),
        );
        assert.equal(leg2.status, 200);
        assert.equal(calls.length, 4, "Leg 1 (2 rounds) + Leg 2 Round 1 (acp_status) + Leg 2 Round 2 (final answer)");
        assert.ok(leg2.text.includes("leg2-folded-rebuilt-ok"), "Leg 2 Round 2 final answer must reach client");
        assert.equal(leg2.text.includes("call_h1_status"), false, "proxy tool call must not leak to client");

        const leg2R1Inner = (JSON.parse(calls[2]!.raw) as Record<string, unknown>).request as Record<string, unknown>;
        assert.deepEqual(normalizeInner(leg2R1Inner), normalizeInner(leg1R2Inner), "Leg 2 Round 1 must replay Leg 1 Round 2 inner byte-identical");

        const envLeg2R2 = JSON.parse(calls[3]!.raw) as Record<string, unknown>;
        const innerLeg2R2 = envLeg2R2.request as Record<string, unknown>;
        assert.equal(envLeg2R2.continuationToken, undefined, "meta continuationToken must be stripped on Leg 2 Round 2");
        assert.equal(innerLeg2R2.continuationToken, undefined, "inner continuationToken must be stripped on Leg 2 Round 2");
        assert.equal((innerLeg2R2.generationConfig as Record<string, unknown>)?.continuationToken, undefined, "generationConfig continuationToken must be stripped on Leg 2 Round 2");

        const leg2R2Json = JSON.stringify(innerLeg2R2.contents);
        assert.ok(leg2R2Json.includes("acp_status"), "Leg 2 Round 2 must include acp_status tool result");
        assert.ok(leg2R2Json.includes("[Compressed conversation section]"), "Leg 2 Round 2 must carry kernel fold summary anchor");
        assert.ok(leg2R2Json.includes("FOLDED_SUMMARY_ANCHOR_6963_H1"), "Leg 2 Round 2 must rebuild from folded summary view");
        assert.ok(leg2R2Json.includes("RECENT_TAIL_NEEDLE_6963_H1"), "Leg 2 Round 2 must retain live recent tail");
        assert.equal(leg2R2Json.includes("FOLDED_ORIGINAL_NEEDLE_6963_H1"), false, "Leg 2 Round 2 must NOT resurrect folded originals from stale pre-fold processedMessages");
    } finally {
        proxy.close(); upstream.close();
    }
});

test("AC-R2-5: Leg 1 overflow 400 -> overflowRefold -> MAX_TOKENS -> Leg 2 proxy-tool round rebuilds from refolded view", () => runRefoldContinuation(false));
test("a rejected overflow retry releases its own history slot and preserves an interleaved continuation", { timeout: 15_000 }, () => runRefoldContinuation(true));

async function runRefoldContinuation(rejectRetry: boolean) {
    const convRefold = rejectRetry ? "7a1d8f40-6963-4000-8000-000000000012" : "7a1d8f40-6963-4000-8000-000000000011";
    const retryStarted = Promise.withResolvers<void>(), releaseRetry = Promise.withResolvers<void>();
    const mainCalls: Call[] = [];
    let preflightSummaryCalls = 0;
    let mainIdx = 0;
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const parsed = JSON.parse(raw) as { request?: { contents?: unknown[] } };
            const isPreflightSummary = (parsed.request?.contents?.length ?? 0) === 1;
            if (isPreflightSummary) {
                preflightSummaryCalls += 1;
                res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: {
                            role: "model",
                            parts: [{ text: "REFOLDED_PREFLIGHT_SUMMARY_6963: Diagnostics completed on module beta; bulky early output folded into a concise durable block summary." }],
                        },
                        finishReason: "STOP",
                    }],
                    usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 30, totalTokenCount: 430 },
                })));
                res.end();
                return;
            }
            mainCalls.push({ path: req.url ?? "", raw });
            mainIdx += 1;
            if (mainIdx === 1) {
                // Call 1 (initial Leg 1): reject with context overflow 400 stating real window 7000 -> triggers same-request overflowRefold!
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    error: {
                        code: 400,
                        message: "The input token count (8500) exceeds the maximum number of tokens allowed (7000).",
                        status: "INVALID_ARGUMENT",
                    },
                }));
                return;
            }
            if (rejectRetry && mainIdx === 2) {
                retryStarted.resolve();
                void releaseRetry.promise.then(() => {
                    res.writeHead(400, { "content-type": "application/json" });
                    res.end(JSON.stringify({ error: { code: 400, message: "refold rejected" } }));
                });
                return;
            }
            res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
            if (rejectRetry && mainIdx === 3) {
                const truncated = gcr("other request");
                (truncated.candidates as Record<string, unknown>[])[0]!.finishReason = "MAX_TOKENS";
                res.end(sse(envelope({ ...truncated, continuationToken: "survivor" })));
                return;
            }
            if (mainIdx === 2) {
                // Call 2 (same-request overflowRefold retry): upstream accepts refolded body and cuts off at MAX_TOKENS
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: { role: "model", parts: [{ text: "partial leg 1 after overflowRefold" }] },
                        finishReason: "MAX_TOKENS",
                    }],
                    usageMetadata: { promptTokenCount: 1600, candidatesTokenCount: 40, totalTokenCount: 1640 },
                })));
                res.end();
                return;
            }
            if (mainIdx === 3) {
                // Call 3 (Leg 2 Round 1 with continuationToken): model invokes proxy tool acp_status
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: {
                            role: "model",
                            parts: [{ functionCall: { id: "call_refold_status", name: "acp_status", args: {} } }],
                        },
                        finishReason: "STOP",
                    }],
                    usageMetadata: { promptTokenCount: 1650, candidatesTokenCount: 20, totalTokenCount: 1670 },
                })));
                res.end();
                return;
            }
            // Call 4 (Leg 2 Round 2): final answer after acp_status
            res.write(sse(envelope({
                candidates: [{
                    index: 0,
                    content: { role: "model", parts: [{ text: "leg2-after-overflow-refold-ok" }] },
                    finishReason: "STOP",
                }],
                usageMetadata: { promptTokenCount: 1750, candidatesTokenCount: 25, totalTokenCount: 1775 },
            })));
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxy(
        upstreamPort,
        {
            preserveRecentMessages: 2,
            preserveRecentTokens: 200,
            ccr: { enabled: false },
        },
        {
            preserveRecentMessages: 2,
            preserveRecentTokens: 200,
        },
    );
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    // Early plain-text turns (~12K chars total, strictly before preserveRecentMessages=2)
    // so initial send under declared 10_000 fits verbatim, while overflowRefold(7000) must
    // run preflight summarization (cannot be short-circuited by tool-result truncation)
    // and replace those turns with REFOLDED_PREFLIGHT_SUMMARY_6963 in refolded.prepared.
    const earlyTextBlock = "OVERFLOW_REFOLD_DROPPED_MIDDLE_NEEDLE_6963 ".repeat(75); // ~3.2K chars per turn
    const convContents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [
        { role: "user", parts: [{ text: "Anchor prompt: diagnose module beta." }] },
        { role: "model", parts: [{ text: `Analysis part 1:\n${earlyTextBlock}` }] },
        { role: "user", parts: [{ text: `Follow-up trace 2:\n${earlyTextBlock}` }] },
        { role: "model", parts: [{ text: `Analysis part 2:\n${earlyTextBlock}` }] },
        { role: "user", parts: [{ text: `Follow-up trace 3:\n${earlyTextBlock}` }] },
        { role: "model", parts: [{ text: "Step 2 verified, checking step 3." }] },
        { role: "user", parts: [{ text: "Proceed to step 3." }] },
        { role: "model", parts: [{ text: "Step 3 verified, reviewing." }] },
        { role: "user", parts: [{ text: "Continue with the fix." }] },
    ];

    try {
        // Leg 1: initial send 400s -> same-request overflowRefold folds early range -> upstream 200 MAX_TOKENS
        const initial = drive(
            proxyPort,
            upstreamPort,
            "/v1internal:streamGenerateContent?alt=sse",
            v1Request({ convId: convRefold, tools: true, contents: convContents, requestId: `agent/${convRefold}/1` }),
        );
        if (rejectRetry) {
            await Promise.race([retryStarted.promise, initial]);
            assert.ok(preflightSummaryCalls > 0 && mainCalls.length === 2);
            const sendOther = (token?: string) => drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse",
                v1Request({ convId: convRefold, tools: true, contents: contents("SURVIVOR"),
                    ...(token ? { token: { location: "inner" as const, value: token } } : {}) }));
            assert.equal((await sendOther()).status, 200);
            releaseRetry.resolve();
            assert.equal((await initial).status, 400);
            const { peekSession } = await import("../src/session.ts");
            const transient = peekSession(convRefold)!.transient!;
            assert.equal(transient.v1ContinuationHistory?.length ?? 0, 0, "failed retry must not resurrect either rejected body");
            assert.equal(transient.v1ContinuationReplay?.completion, "truncated");
            assert.equal((await sendOther("survivor")).status, 200);
            assert.deepEqual(normalizeInner(JSON.parse(mainCalls[3]!.raw).request), normalizeInner(JSON.parse(mainCalls[2]!.raw).request));
            return;
        }
        const leg1 = await initial;
        assert.equal(leg1.status, 200, `Leg 1 must recover via same-request overflowRefold, got HTTP ${leg1.status}: ${leg1.text.slice(0, 300)}`);
        assert.ok(preflightSummaryCalls >= 1, "overflowRefold must invoke preflight summarization");
        assert.equal(mainCalls.length, 2, "Leg 1 must make initial attempt (400) + overflowRefold retry (200 MAX_TOKENS)");

        const call1Inner = (JSON.parse(mainCalls[0]!.raw) as Record<string, unknown>).request as Record<string, unknown>;
        const call2Inner = (JSON.parse(mainCalls[1]!.raw) as Record<string, unknown>).request as Record<string, unknown>;
        const call1Str = JSON.stringify(call1Inner.contents);
        const call2Str = JSON.stringify(call2Inner.contents);
        const countNeedle = (haystack: string): number => haystack.split("OVERFLOW_REFOLD_DROPPED_MIDDLE_NEEDLE_6963").length - 1;
        const call1Count = countNeedle(call1Str);
        const call2Count = countNeedle(call2Str);
        assert.ok(call1Count > 0, "initial Leg 1 carried un-folded early turns");
        assert.ok(call2Str.includes("REFOLDED_PREFLIGHT_SUMMARY_6963"), "overflowRefold retry must carry folded summary");
        assert.ok(call2Count < call1Count, `overflowRefold retry must drop folded original turns (${call2Count} < ${call1Count})`);

        // Leg 2: continuation leg with token -> Round 1 invokes acp_status -> Round 2 MUST rebuild from refolded.prepared!
        const leg2 = await drive(
            proxyPort,
            upstreamPort,
            "/v1internal:streamGenerateContent?alt=sse",
            v1Request({
                convId: convRefold,
                tools: true,
                contents: convContents,
                maxOutputTokens: 8192,
                requestId: `agent/${convRefold}/2`,
                token: { location: "generationConfig", value: "tok-refold-6963" },
            }),
        );
        assert.equal(leg2.status, 200);
        assert.equal(mainCalls.length, 4, "Leg 1 (400 + refold retry) + Leg 2 (R1 acp_status + R2 final)");
        assert.ok(leg2.text.includes("leg2-after-overflow-refold-ok"), "Leg 2 Round 2 final output must reach client");
        assert.equal(leg2.text.includes("call_refold_status"), false, "proxy tool call must not leak to client");

        const call3Inner = (JSON.parse(mainCalls[2]!.raw) as Record<string, unknown>).request as Record<string, unknown>;
        assert.deepEqual(normalizeInner(call3Inner), normalizeInner(call2Inner), "Leg 2 Round 1 must replay refolded Leg 1 inner byte-identical");

        const envCall4 = JSON.parse(mainCalls[3]!.raw) as Record<string, unknown>;
        const call4Inner = envCall4.request as Record<string, unknown>;
        assert.equal((call4Inner.generationConfig as Record<string, unknown>)?.continuationToken, undefined, "continuationToken stripped on Leg 2 Round 2");
        const call4Str = JSON.stringify(call4Inner.contents);
        const call4Count = countNeedle(call4Str);
        assert.ok(call4Str.includes("acp_status"), "Leg 2 Round 2 must include acp_status tool result");
        assert.ok(call4Str.includes("REFOLDED_PREFLIGHT_SUMMARY_6963"), "Leg 2 Round 2 must rebuild from refolded.prepared carrying folded summary");
        assert.equal(call4Count, call2Count, `Leg 2 Round 2 must preserve refolded view without resurrecting pre-refold turns (call1=${call1Count}, call2=${call2Count}, call4=${call4Count})`);
    } finally {
        releaseRetry.resolve();
        proxy.close();
        upstream.close();
    }
}

test("AC-R3-P4: three-stage continuation (Leg 1 id-less proxy tool ok -> MAX_TOKENS -> Leg 2 id-less failed compress) never drops Leg 1 frames", async () => {
    const conv3 = "7a1d8f40-6963-4000-8000-000000000033";
    const calls: Call[] = [];
    let reqIdx = 0;
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            calls.push({ path: req.url ?? "", raw: Buffer.concat(chunks).toString("utf8") });
            reqIdx += 1;
            res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
            if (reqIdx === 1) {
                // Leg 1 Round 1: id-less proxy tool acp_status succeeds -> pushes acp_loop_r1_asst_tc_noid_0 & acp_loop_r1_tool_noid_0
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: {
                            role: "model",
                            parts: [{
                                functionCall: { name: "acp_status", args: {} },
                                thoughtSignature: "sig-leg1-noid-preserved",
                            }],
                        },
                        finishReason: "STOP",
                    }],
                    usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 15, totalTokenCount: 165 },
                })));
                res.end();
                return;
            }
            if (reqIdx === 2) {
                // Leg 1 Round 2: returns MAX_TOKENS so Antigravity starts continuation Leg 2
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: { role: "model", parts: [{ text: "Leg 1 partial output..." }] },
                        finishReason: "MAX_TOKENS",
                    }],
                    usageMetadata: { promptTokenCount: 220, candidatesTokenCount: 40, totalTokenCount: 260 },
                })));
                res.end();
                return;
            }
            if (reqIdx === 3) {
                // Leg 2 Round 1: id-less proxy tool compress FAILS (bogus refs) -> triggers failedMutating drop + recovery receipt
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: {
                            role: "model",
                            parts: [{
                                functionCall: {
                                    name: "compress",
                                    args: { content: "m99998\u2013m99999 Bogus\nSummary of nonexistent refs." },
                                },
                                thoughtSignature: "sig-leg2-failed-noid",
                            }],
                        },
                        finishReason: "STOP",
                    }],
                    usageMetadata: { promptTokenCount: 230, candidatesTokenCount: 25, totalTokenCount: 255 },
                })));
                res.end();
                return;
            }
            // Leg 2 Round 2: model continues cleanly after receiving recovery receipt
            res.write(sse(envelope({
                candidates: [{
                    index: 0,
                    content: { role: "model", parts: [{ text: "leg2-recovered-with-leg1-intact" }] },
                    finishReason: "STOP",
                }],
                usageMetadata: { promptTokenCount: 260, candidatesTokenCount: 20, totalTokenCount: 280 },
            })));
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxy(upstreamPort);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    try {
        const leg1 = await drive(
            proxyPort,
            upstreamPort,
            "/v1internal:streamGenerateContent?alt=sse",
            v1Request({ convId: conv3, tools: true, requestId: `agent/${conv3}/1` }),
        );
        assert.equal(leg1.status, 200);
        assert.equal(calls.length, 2, "Leg 1 must execute Round 1 (acp_status) + Round 2 (MAX_TOKENS)");

        const leg2 = await drive(
            proxyPort,
            upstreamPort,
            "/v1internal:streamGenerateContent?alt=sse",
            v1Request({
                convId: conv3,
                tools: true,
                maxOutputTokens: 8192,
                requestId: `agent/${conv3}/2`,
                token: { location: "generationConfig", value: "tok-3stage-noid" },
            }),
        );
        assert.equal(leg2.status, 200);
        assert.equal(calls.length, 4, "Leg 1 (2 rounds) + Leg 2 (failed id-less compress + recovery retry)");
        assert.match(leg2.text, /leg2-recovered-with-leg1-intact/);

        // Inspect Leg 2 Round 2 outbound body: Leg 1's id-less acp_status call + result MUST survive intact,
        // while Leg 2's failed compress tool call MUST be stripped.
        const leg2R2Inner = (JSON.parse(calls[3]!.raw) as Record<string, unknown>).request as {
            contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
        };
        const allParts = leg2R2Inner.contents.flatMap((c) => c.parts ?? []);
        const leg1StatusCall = allParts.find(
            (p) => (p.functionCall as { name?: string } | undefined)?.name === "acp_status" && p.thoughtSignature === "sig-leg1-noid-preserved",
        );
        const leg1StatusResp = allParts.find(
            (p) => (p.functionResponse as { name?: string } | undefined)?.name === "acp_status",
        );
        assert.ok(leg1StatusCall, "Leg 1 committed id-less acp_status functionCall must NOT be dropped by Leg 2 failedMutating cleanup");
        assert.ok(leg1StatusResp, "Leg 1 committed id-less acp_status functionResponse must NOT be dropped by Leg 2 failedMutating cleanup");

        const leakedFailedCompressCall = allParts.find(
            (p) => (p.functionCall as { name?: string } | undefined)?.name === "compress" && p.thoughtSignature === "sig-leg2-failed-noid",
        );
        assert.equal(leakedFailedCompressCall, undefined, "Leg 2's own failed compress tool-call frame must still be stripped before retry");
    } finally {
        proxy.close();
        upstream.close();
    }
});

test("AC-R3-P4: pipeGoogleWithTagStrip flushes buffered trailing '<' before STOP frame without emitting text after STOP", async () => {
    let scenario = 0;
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            scenario += 1;
            res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
            if (scenario === 1) {
                // Single terminal frame carrying trailing "<" + finishReason: "STOP"
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: { role: "model", parts: [{ text: "result <" }] },
                        finishReason: "STOP",
                    }],
                })));
            } else if (scenario === 2) {
                // Cross-frame: frame 1 buffers trailing "<", frame 2 is pure STOP metadata with no text parts
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: { role: "model", parts: [{ text: "prefix <" }] },
                    }],
                })));
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        finishReason: "STOP",
                    }],
                    usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 25 },
                })));
            } else {
                // Echoed <acp> tag + trailing "<" on the STOP frame
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: { role: "model", parts: [{ text: 'clean <acp tokens="1" type="text">m00001</acp><' }] },
                        finishReason: "STOP",
                    }],
                })));
            }
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    // injectTool: false routes through pipeGoogleWithTagStrip directly
    const proxy = await startProxy(upstreamPort, { injectTool: false });
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    const assertNoTextAfterStop = (sseText: string, expectedText: string, label: string) => {
        const frames = ssePayloads(sseText) as Array<{
            response?: { candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string }> } }> };
        }>;
        let stopIndex = -1;
        let combined = "";
        for (let i = 0; i < frames.length; i++) {
            const cand = frames[i]?.response?.candidates?.[0];
            const text = (cand?.content?.parts ?? []).map((p) => p.text ?? "").join("");
            if (stopIndex >= 0) {
                assert.equal(text, "", `${label}: no text frame may follow finishReason=STOP (saw ${JSON.stringify(text)} at frame ${i})`);
            }
            combined += text;
            if (cand?.finishReason === "STOP") stopIndex = i;
        }
        assert.ok(stopIndex >= 0, `${label}: expected a STOP frame`);
        assert.equal(combined, expectedText, `${label}: visible text must preserve exact order and trailing '<'`);
    };

    try {
        const r1 = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse", v1Request({ convId: "7a1d8f40-6963-4000-8000-000000000041" }));
        assert.equal(r1.status, 200);
        assertNoTextAfterStop(r1.text, "result <", "same-frame trailing '<' + STOP");

        const r2 = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse", v1Request({ convId: "7a1d8f40-6963-4000-8000-000000000042" }));
        assert.equal(r2.status, 200);
        assertNoTextAfterStop(r2.text, "prefix <", "cross-frame buffered '<' before metadata-only STOP");

        const r3 = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse", v1Request({ convId: "7a1d8f40-6963-4000-8000-000000000043" }));
        assert.equal(r3.status, 200);
        assertNoTextAfterStop(r3.text, "clean <", "echoed <acp> stripped + trailing '<' flushed before STOP");
    } finally {
        proxy.close();
        upstream.close();
    }
});

for (const [stream, priced] of [[true, true], [false, true], [true, false], [false, false]] as const) {
    test(`overlapping v1 requests and continuation bill their own models (stream=${stream}, priced=${priced})`, { timeout: 15_000 }, async () => {
        const { billingOverrides, setBillingOverrides } = await import("../src/billing.ts");
        const { getCacheLedger } = await import("../src/cache-ledger.ts");
        const { peekSession } = await import("../src/session.ts");
        const priorPrices = billingOverrides();
        const convId = "7a1d8f40-6963-4000-8000-00000000005" + (Number(stream) + (priced ? 0 : 2));
        const other = "claude-sonnet-4-6";
        const arrived = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
        const upstream = http.createServer(async (req, res) => {
            let raw = "";
            for await (const chunk of req) raw += chunk;
            const { requestId } = JSON.parse(raw);
            if (requestId === "A") {
                arrived.resolve();
                await resume.promise;
            }
            const total = requestId === "A" ? 245_760 : requestId === "B" ? 122_880 : 131_072;
            const answer = gcr("ok");
            answer.usageMetadata = { promptTokenCount: total, candidatesTokenCount: 10, cachedContentTokenCount: total - 1024 };
            if (requestId === "A") {
                (answer.candidates as Record<string, unknown>[])[0]!.finishReason = "MAX_TOKENS";
                answer.continuationToken = "next-A";
            }
            res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" });
            res.end(stream ? sse(envelope(answer)) : JSON.stringify(envelope(answer)));
        });
        upstream.listen(0, "127.0.0.1");
        await once(upstream, "listening");
        const port = (upstream.address() as { port: number }).port;
        const proxy = await startProxy(port);
        await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;
        const path = stream ? "/v1internal:streamGenerateContent?alt=sse" : "/v1internal:generateContent";
        const send = async (requestId: string, model: string) => {
            const response = await drive(proxyPort, port, path, v1Request({
                convId, requestId, model, tools: true, contents: contents(model),
                ...(requestId === "C" ? { token: { location: "inner" as const, value: "next-A" } } : {}),
            }));
            assert.equal(response.status, 200);
        };
        try {
            setBillingOverrides({
                ...(priced ? { [MODEL]: { input: 2, cacheRead: 1, output: 5 } } : {}),
                [other]: { input: 8, cacheRead: 3, output: 15 },
            });
            const first = send("A", MODEL);
            await Promise.race([arrived.promise, first]);
            await send("B", other);
            resume.resolve();
            await first;
            const session = peekSession(convId)!;
            assert.equal(session.stats.lastInputTokensModel, MODEL);
            await send("C", MODEL);
            const ledger = getCacheLedger(session);
            assert.deepEqual(ledger.lines.map(l => [l.model, l.input]), [[other, 122_880], [MODEL, 245_760], [MODEL, 131_072]]);
            assert.equal(ledger.agg.geminiLongContext?.crossedTurns, 1);
            assert.equal(ledger.agg.geminiLongContext?.totalObservedTurns, 2);
            assert.equal(ledger.agg.switches, 1);
            const cost = session.stats.costUsd!;
            if (!priced) assert.equal(session.metadata.billingPrice, undefined);
            assert.equal(Math.round(cost.input * 1e6), 1024 * (8 + (priced ? 4 : 0)));
            assert.equal(Math.round(cost.cacheRead * 1e6), 121_856 * 3 + (priced ? 244_736 + 130_048 : 0));
            assert.equal(Math.round(cost.output * 1e6), 10 * (15 + (priced ? 10 : 0)));
        } finally {
            resume.resolve();
            setBillingOverrides(priorPrices);
            proxy.close();
            upstream.close();
        }
    });
}
