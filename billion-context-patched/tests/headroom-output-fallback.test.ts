import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { test } from "node:test";

process.env.NODE_ENV = "test";

import { assignRefs, createCore, createInitialState, defaultConfig, emptyRefMap, type Config, type CoreMessage } from "acp-kernel";
import { handleAcpStatus } from "../src/acp-status.ts";
import { loadOptions, type ProxyOptions } from "../src/config.ts";
import { closeLogger, setLogCapture } from "../src/logger.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _resetForTest as resetRegistryForTest, _setForTest as setRegistryForTest, bundledSnapshotOutputLimit, peekRegistryOutputLimit } from "../src/registry.ts";
import { startServer } from "../src/server.ts";
import { effectiveConfig, peekSession, type Session } from "../src/session.ts";

const MODEL = "gemini-2.5-pro";

function sse(data: unknown): string {
    return `data: ${JSON.stringify(data)}\n\n`;
}

function envelope(response: unknown): Record<string, unknown> {
    return { response, traceId: "trace-headroom" };
}

function gcr(text: string): Record<string, unknown> {
    return {
        candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 16, totalTokenCount: 136 },
    };
}

function v1Body(convId: string, contents: Array<{ role: string; parts: Array<{ text: string }> }>, model = MODEL): Record<string, unknown> {
    return {
        project: "aicode-consumers",
        requestId: `agent/${convId}`,
        model,
        userAgent: "antigravity",
        requestType: "agent",
        request: {
            contents,
            systemInstruction: {
                parts: [{
                    text: `<user_information>\nCurrent Date: 2026-10-14\nOperating System: Windows 11\n\nConversation ID: ${convId}\n</user_information>`,
                }],
            },
            generationConfig: {},
            tools: [],
            sessionId: -3750763034362895579,
        },
    };
}

function closeServer(s: http.Server): Promise<void> {
    if (!s.listening) return Promise.resolve();
    s.closeAllConnections?.();
    return new Promise((resolve) => s.close(() => resolve()));
}

function startTestProxy(upstreamBase: string, modelEntry: { context: number; output?: number }): Promise<http.Server> {
    _setStoreForTest(new SessionStore({ enabled: false }));
    return startServer({
        ...loadOptions({}),
        port: 0,
        host: "127.0.0.1",
        upstream: upstreamBase,
        routes: {
            [upstreamBase]: {
                compress: {
                    outputHeadroomMaxPct: 0.25,
                },
                models: {
                    [MODEL]: modelEntry,
                },
            },
        },
        modelContextLimit: 200_000,
        kernelConfig: defaultConfig(200_000),
        compress: { injectTool: true, injectNudge: true },
        sessionHeader: "x-acp-session",
        log: true,
        logFile: "off",
        debug: false,
        passthrough: false,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    } as unknown as ProxyOptions);
}

test("#8113/#8155: headroom fallback reads bundledSnapshotOutputLimit floor (immune to bloated runtime cache) and stamps bandBaseLimit", async () => {
    // Poison runtime registry cache with an output ceiling >= window (500K >= 100K):
    // peekRegistryOutputLimit sees 500_000, while bundledSnapshotOutputLimit keeps the 65_536 snapshot floor.
    setRegistryForTest({ "google/gemini-2.5-pro": { limit: { context: 100_000, output: 500_000 } } });
    assert.equal(peekRegistryOutputLimit(MODEL), 500_000);
    assert.equal(bundledSnapshotOutputLimit(MODEL), 65_536);

    const capturedLogs: Array<{ level: string; msg: string }> = [];
    setLogCapture((level, msg) => capturedLogs.push({ level, msg }));

    const upstream = http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            res.write(sse(envelope(gcr("headroom-fallback-ok"))));
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const upstreamBase = `http://127.0.0.1:${upstreamPort}`;
    const proxy = await startTestProxy(upstreamBase, { context: 100_000 });
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    const convId = "11111111-2222-4333-8444-555555555555";
    const contents = [{ role: "user", parts: [{ text: "hello from headroom test" }] }];
    try {
        const resp = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(v1Body(convId, contents)),
        });
        const text = await resp.text();
        assert.equal(resp.status, 200, `proxy failed: ${text}`);
        assert.match(text, /headroom-fallback-ok/);

        assert.ok(
            capturedLogs.some(
                (l) =>
                    l.msg.includes(`[headroom] model=${MODEL}: effective window 100000 -> 75000`) &&
                    l.msg.includes("reserved 25000 for max output 65536") &&
                    l.msg.includes("bandBaseLimit"),
            ),
            `expected headroom log with snapshot 65536 (not cached 500000), got: ${JSON.stringify(capturedLogs.filter((l) => l.msg.includes("headroom")))}`,
        );

        const sess = peekSession(convId);
        assert.ok(sess, "session recorded under v1internal conversation id");
        const cfg = effectiveConfig(sess, defaultConfig(100_000));
        assert.equal(cfg.modelContextLimit, 75_000, "reserved window preserved on modelContextLimit");
        assert.equal(cfg.bandBaseLimit, 100_000, "unreserved window stamped on bandBaseLimit (#8155)");
    } finally {
        setLogCapture(null);
        resetRegistryForTest();
        await closeServer(proxy);
        await closeServer(upstream);
        await closeLogger();
    }
});

test("#8113: configured models[*].output still outranks bundledSnapshotOutputLimit", async () => {
    setRegistryForTest({ "google/gemini-2.5-pro": { limit: { context: 100_000, output: 500_000 } } });
    const capturedLogs: Array<{ level: string; msg: string }> = [];
    setLogCapture((level, msg) => capturedLogs.push({ level, msg }));

    const upstream = http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            res.write(sse(envelope(gcr("configured-output-wins"))));
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const upstreamBase = `http://127.0.0.1:${upstreamPort}`;
    const proxy = await startTestProxy(upstreamBase, { context: 100_000, output: 4_000 });
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    const convId = "22222222-3333-4444-8555-666666666666";
    try {
        const resp = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(v1Body(convId, [{ role: "user", parts: [{ text: "configured output rank check" }] }])),
        });
        assert.equal(resp.status, 200);
        await resp.text();
        assert.ok(
            capturedLogs.some((l) => l.msg.includes("configured max output 4000")) &&
            capturedLogs.some((l) => l.msg.includes("effective window 100000 -> 96000 (reserved 4000 for max output 4000")),
            `configured output 4000 must outrank bundled snapshot, got: ${JSON.stringify(capturedLogs.filter((l) => l.msg.includes("headroom")))}`,
        );
        const sess = peekSession(convId);
        assert.ok(sess);
        const cfg = effectiveConfig(sess, defaultConfig(100_000));
        assert.equal(cfg.modelContextLimit, 96_000);
        assert.equal(cfg.bandBaseLimit, 100_000);
    } finally {
        setLogCapture(null);
        resetRegistryForTest();
        await closeServer(proxy);
        await closeServer(upstream);
        await closeLogger();
    }
});

test("#8155: acp_status PRESSURE NOTE quotes bandBaseLimit when headroom reservation lowered modelContextLimit", () => {
    const msgs: CoreMessage[] = Array.from({ length: 12 }, (_, i) => ({
        id: `raw_${i + 1}`,
        role: i % 2 === 0 ? "user" : "assistant",
        contentType: "text",
        text: "x".repeat(4_000),
    }));
    const state = createInitialState();
    state.messageRefs = assignRefs(msgs, { existing: emptyRefMap(), nextIndex: 0 }).map;
    const reservedConfig: Config = {
        ...defaultConfig(152_000),
        bandBaseLimit: 200_000,
    };
    const session = {
        id: "band-status-test",
        meta: {},
        stats: {
            requests: 0,
            tokensSaved: 0,
            inputTokens: 0,
            cachedTokens: 0,
            outputTokens: 0,
            cacheSamples: 0,
            lastInputTokens: 130_000,
            lastInputTokensSource: "usage",
            compressCreditTokens: 0,
            contextTokens: 0,
            retrieveCalls: 0,
            retrieveHits: 0,
            retrieveMisses: 0,
            storedBytes: 0,
            storeBytesSaved: 0,
            rangeRestores: 0,
        },
        metadata: { contextTokensAt: Date.now() },
        state,
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
        pendingRetrievals: [],
    } as unknown as Session;

    const out = handleAcpStatus({}, { core: createCore(), config: reservedConfig, messages: msgs, session }).text;
    assert.ok(out.includes("Nudge: idle"), `65% of 200K bandBaseLimit stays idle (got: ${out.slice(0, 400)})`);
    assert.ok(out.includes("PRESSURE NOTE: billed input sits at 65% of the 200000-token limit"), `PRESSURE NOTE must name bandBaseLimit 200000, got: ${out}`);
});

test("#8155: overflowWindow clamps bandBaseLimit alongside modelContextLimit during mid-request refold", async () => {
    setRegistryForTest({});
    const capturedLogs: Array<{ level: string; msg: string }> = [];
    setLogCapture((level, msg) => capturedLogs.push({ level, msg }));

    const upstreamCalls: Array<{ path: string; bodyLen: number }> = [];
    let primaryAttempt = 0;
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const urlPath = req.url ?? "";
            upstreamCalls.push({ path: urlPath, bodyLen: Buffer.byteLength(raw) });
            if (raw.includes("Write a tier-1 compression summary")) {
                if (urlPath.includes(":streamGenerateContent")) {
                    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
                    res.write(sse(envelope(gcr("Condensed summary of earlier turns."))));
                    res.end();
                } else {
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(JSON.stringify(envelope(gcr("Condensed summary of earlier turns."))));
                }
                return;
            }
            primaryAttempt += 1;
            if (primaryAttempt === 1) {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    error: {
                        code: 400,
                        message: "The input token count (90000) exceeds the maximum number of tokens allowed (50000).",
                        status: "INVALID_ARGUMENT",
                    },
                }));
                return;
            }
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            res.write(sse(envelope(gcr("overflow-refold-ok"))));
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const upstreamBase = `http://127.0.0.1:${upstreamPort}`;
    // Native 100_000, output 25_000 -> reserved 75_000, bandBaseLimit 100_000.
    // Payload ~52_000 tokens (20 turns * ~10_400 chars): below 75_000 preflight on attempt 1,
    // then exceeds overflowWindow=50_000 so refold clamps BOTH modelContextLimit and bandBaseLimit to 50_000.
    const proxy = await startTestProxy(upstreamBase, { context: 100_000, output: 25_000 });
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    const convId = "33333333-4444-4555-8666-777777777777";
    const contents: Array<{ role: string; parts: Array<{ text: string }> }> = [];
    for (let i = 0; i < 20; i++) {
        contents.push({
            role: i % 2 === 0 ? "user" : "model",
            parts: [{ text: `Turn ${i}: ` + "segment detail 0123456789 ".repeat(400) }],
        });
    }
    contents.push({ role: "user", parts: [{ text: "final turn question" }] });

    try {
        const resp = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(v1Body(convId, contents)),
        });
        const text = await resp.text();
        assert.equal(resp.status, 200, `refold retry should succeed, got ${resp.status}: ${text.slice(0, 300)}`);
        assert.match(text, /overflow-refold-ok/);

        const primaryCalls = upstreamCalls.filter((c) => c.path.includes(":streamGenerateContent"));
        assert.ok(primaryCalls.length >= 2, `expected overflow retry (got ${primaryCalls.length} primary calls)`);

        const nudgeLogs = capturedLogs.filter((l) => l.msg.includes(`[${convId}] nudge `));
        assert.ok(nudgeLogs.some((l) => l.msg.includes("/75000)") && l.msg.includes("nudge idle")), `attempt 1 must log idle against 100K bandBase / 75K limit: ${JSON.stringify(nudgeLogs)}`);
        assert.ok(nudgeLogs.some((l) => l.msg.includes("/50000)") && l.msg.includes("nudge INJECT")), `refold pass must clamp bandBaseLimit & modelContextLimit to 50000 and inject nudge: ${JSON.stringify(nudgeLogs)}`);
    } finally {
        setLogCapture(null);
        resetRegistryForTest();
        await closeServer(proxy);
        await closeServer(upstream);
        await closeLogger();
    }
});
