import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { createGoogleAdapter, type ParsedStreamEvent } from "../src/loop/index.ts";
import { DEGENERATE_RETRY_NUDGE, TAG_ECHO_RETRY_NUDGE } from "../src/degenerate-turn.ts";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { setLogCapture } from "../src/logger.ts";

function sse(obj: Record<string, unknown>): string {
    return `data: ${JSON.stringify(obj)}\n\n`;
}

function cand(parts: Array<Record<string, unknown>>, finishReason?: string): Record<string, unknown> {
    return {
        candidates: [{ index: 0, content: { role: "model", parts }, ...(finishReason ? { finishReason } : {}) }],
    };
}

function envelope(resp: Record<string, unknown>): Record<string, unknown> {
    return { response: resp, traceId: "trace-tag-echo", metadata: {} };
}

async function parseGoogle(frames: Array<Record<string, unknown>>): Promise<ParsedStreamEvent[]> {
    const adapter = createGoogleAdapter({}, undefined, undefined, "gemini-4-argon-high");
    const wire = frames.map(sse).join("");
    const out: ParsedStreamEvent[] = [];
    for await (const ev of adapter.parseStream(new Response(wire).body!, 1)) {
        out.push(ev);
    }
    return out;
}

async function closeServer(server: http.Server): Promise<void> {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function runProxyScenario(
    lane: "google" | "v1internal",
    handlers: Array<Record<string, unknown>[]>,
): Promise<{ calls: Array<Record<string, unknown>>; frames: Array<Record<string, unknown>>; status: number }> {
    const calls: Array<Record<string, unknown>> = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            calls.push(JSON.parse(raw) as Record<string, unknown>);
            const idx = Math.min(calls.length - 1, handlers.length - 1);
            const payload = handlers[idx]!;
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(payload.map((f) => sse(lane === "v1internal" ? envelope(f) : f)).join(""));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: {},
        modelContextLimit: 100_000,
        kernelConfig: defaultConfig(100_000),
        compress: { injectTool: true, injectNudge: false },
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

    try {
        const pathSuffix =
            lane === "v1internal"
                ? "/v1internal:streamGenerateContent?alt=sse"
                : "/v1beta/models/gemini-4-argon-high:streamGenerateContent?alt=sse";
        const body =
            lane === "v1internal"
                ? {
                      project: "proj",
                      requestId: "agent/33333333-3333-4333-8333-333333333333",
                      model: "gemini-4-argon-high",
                      userAgent: "antigravity",
                      requestType: "agent",
                      request: {
                          contents: [{ role: "user", parts: [{ text: "Continue step 1." }] }],
                          systemInstruction: { parts: [{ text: "Conversation ID: 33333333-3333-4333-8333-333333333333" }] },
                      },
                  }
                : {
                      contents: [{ role: "user", parts: [{ text: "Continue step 1." }] }],
                  };
        const resp = await fetch(`http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}${pathSuffix}`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": `tag-echo-${lane}-${proxyPort}` },
            body: JSON.stringify(body),
        });
        const text = await resp.text();
        const frames = text
            .split("\n\n")
            .map((chunk) => chunk.split("\n").find((l) => l.startsWith("data:")))
            .filter((l): l is string => l !== undefined)
            .map((l) => JSON.parse(l.slice(5)) as Record<string, unknown>);
        return { calls, frames, status: resp.status };
    } finally {
        await closeServer(proxy);
        await closeServer(upstream);
    }
}

test("adapter-google emits echoDroppedAll=true on pure <acp> tag echo regardless of thinking, and omits it when visible text or opaque output survives", async () => {
    {
        const events = await parseGoogle([
            cand([{ text: '<acp tokens="12" type="text">m00001</acp>' }], "STOP"),
        ]);
        const done = events.find((e) => e.kind === "done");
        assert.ok(done && done.kind === "done");
        assert.equal(done.echoDroppedAll, true);
        assert.equal(done.thinking, undefined);
    }
    {
        const events = await parseGoogle([
            cand([
                { text: "Internal reasoning", thought: true, thoughtSignature: "sig-t1" },
                { text: '<acp tokens="12" type="text">m00001</acp>   \n' },
            ], "STOP"),
        ]);
        const done = events.find((e) => e.kind === "done");
        assert.ok(done && done.kind === "done");
        assert.equal(done.echoDroppedAll, true);
        assert.equal(done.thinking, true);
    }
    {
        const events = await parseGoogle([
            cand([{ text: '<acp tokens="12" type="text">m00001</acp>Visible answer.' }], "STOP"),
        ]);
        const done = events.find((e) => e.kind === "done");
        assert.ok(done && done.kind === "done");
        assert.equal(done.echoDroppedAll, undefined);
    }
    {
        const events = await parseGoogle([cand([], "STOP")]);
        const done = events.find((e) => e.kind === "done");
        assert.ok(done && done.kind === "done");
        assert.equal(done.echoDroppedAll, undefined);
    }
    {
        const events = await parseGoogle([
            cand([
                { text: '<acp tokens="12" type="text">m00001</acp>' },
                { inlineData: { mimeType: "image/png", data: "AAAA" } },
            ], "STOP"),
        ]);
        const done = events.find((e) => e.kind === "done");
        assert.ok(done && done.kind === "done");
        assert.equal(done.echoDroppedAll, undefined);
    }
});

test("loop/core injects TAG_ECHO_RETRY_NUDGE and retries up to 2 times on pure <acp> tag echo even without thinking", async () => {
    const captured: Array<{ level: string; msg: string }> = [];
    setLogCapture((level, msg) => {
        captured.push({ level, msg });
    });
    try {
        for (const lane of ["google", "v1internal"] as const) {
            captured.length = 0;
            const { calls, frames, status } = await runProxyScenario(lane, [
                [cand([{ text: '<acp tokens="12" type="text">m00001</acp>' }], "STOP")],
                [cand([{ text: '<acp tokens="18" type="text">m00002</acp>' }], "STOP")],
                [
                    {
                        ...cand([{ text: "Recovered after two tag-echo retries." }], "STOP"),
                        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 15, totalTokenCount: 135 },
                    },
                ],
            ]);
            assert.equal(status, 200);
            assert.equal(calls.length, 3, `${lane}: pure tag-echo must allow up to 2 retries`);
            for (const retryCall of [calls[1]!, calls[2]!]) {
                const inner = lane === "v1internal" ? (retryCall.request as Record<string, unknown>) : retryCall;
                const serialized = JSON.stringify(inner.contents);
                assert.ok(serialized.includes(TAG_ECHO_RETRY_NUDGE), `${lane}: retry must inject TAG_ECHO_RETRY_NUDGE`);
                assert.equal(serialized.includes(DEGENERATE_RETRY_NUDGE), false, `${lane}: tag-echo retry should use targeted nudge`);
            }

            const unwrapped = lane === "v1internal"
                ? frames.map((f) => f.response as Record<string, unknown>)
                : frames;
            const finishCount = unwrapped.filter(
                (f) => (f.candidates as Array<{ finishReason?: string }> | undefined)?.[0]?.finishReason !== undefined,
            ).length;
            assert.equal(finishCount, 1, `${lane}: client must receive exactly one terminal finishReason`);
            const allText = unwrapped
                .flatMap((f) => (f.candidates as Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }> | undefined)?.[0]?.content?.parts ?? [])
                .filter((p) => p.thought !== true && typeof p.text === "string")
                .map((p) => p.text)
                .join("");
            assert.equal(allText, "Recovered after two tag-echo retries.");

            const retryWarns = captured.filter((e) => e.level === "warn" && e.msg.includes("tag-echo-stripped"));
            assert.equal(retryWarns.length, 2, `${lane}: expected 2 tag-echo-stripped retry warn logs`);
            const doubleDegenerate = captured.filter((e) => e.msg.includes("DOUBLE-degenerate"));
            assert.deepEqual(doubleDegenerate, [], `${lane}: must not emit DOUBLE-degenerate before exhausting retries`);
        }

        // Exhausting all 2 retries stops after 3 attempts and emits DOUBLE-degenerate once.
        captured.length = 0;
        const exhausted = await runProxyScenario("google", [
            [cand([{ text: '<acp tokens="12" type="text">m00001</acp>' }], "STOP")],
            [cand([{ text: '<acp tokens="12" type="text">m00002</acp>' }], "STOP")],
            [cand([{ text: '<acp tokens="12" type="text">m00003</acp>' }], "STOP")],
        ]);
        assert.equal(exhausted.status, 200);
        assert.equal(exhausted.calls.length, 3, "must stop after 2 retries (3 total attempts)");
        const doubleWarns = captured.filter((e) => e.msg.includes("DOUBLE-degenerate"));
        assert.equal(doubleWarns.length, 1, "exhausted tag-echo retries must log DOUBLE-degenerate once");
    } finally {
        setLogCapture(null);
    }
});
