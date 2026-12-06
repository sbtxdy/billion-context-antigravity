import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { createGoogleAdapter, type ParsedStreamEvent } from "../src/loop/index.ts";
import { DEGENERATE_RETRY_NUDGE } from "../src/degenerate-turn.ts";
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
    return { response: resp, traceId: "trace-degen", metadata: {} };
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

test("Google parseStream sets done.thinking=true on thinking-only, empty-thought-sig, standalone-sig, and thoughtsTokenCount STOP turns", async () => {
    {
        const events = await parseGoogle([
            cand([{ text: "Silent internal reasoning", thought: true, thoughtSignature: "sig-t1" }], "STOP"),
        ]);
        const done = events.find((e) => e.kind === "done");
        assert.ok(done && done.kind === "done");
        assert.equal(done.thinking, true);
    }
    {
        const events = await parseGoogle([
            cand([{ text: "", thought: true, thoughtSignature: "sig-empty-thought" }], "STOP"),
        ]);
        const done = events.find((e) => e.kind === "done");
        assert.ok(done && done.kind === "done");
        assert.equal(done.thinking, true);
    }
    {
        const events = await parseGoogle([
            cand([{ thoughtSignature: "sig-standalone" }], "STOP"),
        ]);
        const done = events.find((e) => e.kind === "done");
        assert.ok(done && done.kind === "done");
        assert.equal(done.thinking, true);
    }
    {
        const events = await parseGoogle([
            {
                candidates: [{ index: 0, content: { role: "model", parts: [] }, finishReason: "STOP" }],
                usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 0, thoughtsTokenCount: 64, totalTokenCount: 114 },
            },
        ]);
        const done = events.find((e) => e.kind === "done");
        assert.ok(done && done.kind === "done");
        assert.equal(done.thinking, true);
    }
});

test("Google parseStream leaves done.thinking unset on opaque outputs, non-STOP finishReasons, and genuinely empty non-thinking STOP", async () => {
    {
        const events = await parseGoogle([
            cand([
                { text: "Think before image", thought: true },
                { inlineData: { mimeType: "image/png", data: "AAAA" } },
            ], "STOP"),
        ]);
        const done = events.find((e) => e.kind === "done");
        assert.ok(done && done.kind === "done");
        assert.equal(done.thinking, undefined);
    }
    {
        const events = await parseGoogle([
            cand([{ executableCode: { language: "PYTHON", code: "print(1)" } }], "STOP"),
        ]);
        const done = events.find((e) => e.kind === "done");
        assert.ok(done && done.kind === "done");
        assert.equal(done.thinking, undefined);
    }
    for (const reason of ["SAFETY", "MAX_TOKENS", "MALFORMED_FUNCTION_CALL", "RECITATION"]) {
        const events = await parseGoogle([
            cand([{ text: "Thinking then stopped", thought: true }], reason),
        ]);
        const done = events.find((e) => e.kind === "done");
        assert.ok(done && done.kind === "done");
        assert.equal(done.thinking, undefined, `finishReason=${reason} must not trigger thinking retry`);
    }
    {
        const events = await parseGoogle([cand([], "STOP")]);
        const done = events.find((e) => e.kind === "done");
        assert.ok(done && done.kind === "done");
        assert.equal(done.thinking, undefined);
    }
});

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
                      requestId: "agent/22222222-2222-4222-8222-222222222222",
                      model: "gemini-4-argon-high",
                      userAgent: "antigravity",
                      requestType: "agent",
                      request: {
                          contents: [{ role: "user", parts: [{ text: "Proceed with step 1." }] }],
                          systemInstruction: { parts: [{ text: "Conversation ID: 22222222-2222-4222-8222-222222222222" }] },
                      },
                  }
                : {
                      contents: [{ role: "user", parts: [{ text: "Proceed with step 1." }] }],
                  };
        const resp = await fetch(`http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}${pathSuffix}`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": `degen-${lane}-${proxyPort}` },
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

for (const lane of ["google", "v1internal"] as const) {
    test(`Google HTTP E2E (${lane}): thinking-only STOP turn auto-retries once with continuation nudge`, async () => {
        const { calls, frames, status } = await runProxyScenario(lane, [
            [
                cand([{ text: "Thinking through the change", thought: true, thoughtSignature: "sig-round1" }], "STOP"),
            ],
            [
                {
                    ...cand([{ text: "Recovered answer after thinking." }], "STOP"),
                    usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 12, totalTokenCount: 132 },
                },
            ],
        ]);
        assert.equal(status, 200);
        assert.equal(calls.length, 2, "must issue one degenerate-turn retry");
        const call2Inner = lane === "v1internal" ? (calls[1]!.request as Record<string, unknown>) : calls[1]!;
        if (lane === "v1internal") {
            assert.equal(calls[1]!.project, "proj", "v1internal retry must retain outer envelope");
        }
        assert.ok(JSON.stringify(call2Inner.contents).includes(DEGENERATE_RETRY_NUDGE));

        const unwrapped = lane === "v1internal"
            ? frames.map((f) => f.response as Record<string, unknown>)
            : frames;
        const finishCount = unwrapped.filter(
            (f) => (f.candidates as Array<{ finishReason?: string }> | undefined)?.[0]?.finishReason !== undefined,
        ).length;
        assert.equal(finishCount, 1, "client must see exactly one terminal finishReason");
        const allText = unwrapped
            .flatMap((f) => (f.candidates as Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }> | undefined)?.[0]?.content?.parts ?? [])
            .filter((p) => p.thought !== true && typeof p.text === "string")
            .map((p) => p.text)
            .join("");
        assert.equal(allText, "Recovered answer after thinking.");
    });

    test(`Google HTTP E2E (${lane}): standalone-signature-only STOP turn auto-retries once`, async () => {
        const { calls, frames, status } = await runProxyScenario(lane, [
            [cand([{ thoughtSignature: "sig-only-round1" }], "STOP")],
            [cand([{ text: "Recovered after signature-only stop." }], "STOP")],
        ]);
        assert.equal(status, 200);
        assert.equal(calls.length, 2);
        const wireText = JSON.stringify(frames);
        assert.ok(wireText.includes("Recovered after signature-only stop."));
    });
}

test("Google HTTP E2E: double-degenerate stops after 2 attempts and negative controls never retry", async () => {
    {
        const { calls, frames, status } = await runProxyScenario("google", [
            [cand([{ text: "Thought 1", thought: true }], "STOP")],
            [cand([{ text: "Thought 2", thought: true }], "STOP")],
        ]);
        assert.equal(status, 200);
        assert.equal(calls.length, 2, "one-shot retry budget must prevent infinite retries");
        assert.equal(
            frames.filter((f) => (f.candidates as Array<{ finishReason?: string }> | undefined)?.[0]?.finishReason === "STOP").length,
            1,
        );
    }
    for (const negFrames of [
        [cand([{ text: "Think", thought: true }, { inlineData: { mimeType: "image/png", data: "AAAA" } }], "STOP")],
        [cand([{ text: "Think", thought: true }], "SAFETY")],
        [cand([], "STOP")],
    ]) {
        const { calls, status } = await runProxyScenario("google", [negFrames]);
        assert.equal(status, 200);
        assert.equal(calls.length, 1, `negative control must not retry: ${JSON.stringify(negFrames)}`);
    }
});

test("Google parseStream & E2E: signed ordinary text does not emit degenerate-turn warn or retry", async () => {
    const captured: Array<{ level: string; msg: string }> = [];
    setLogCapture((level, msg) => {
        captured.push({ level, msg });
    });
    try {
        const events = await parseGoogle([
            cand(
                [
                    { text: "Thinking", thought: true, thoughtSignature: "sig-t" },
                    { text: "Signed final answer", thoughtSignature: "sig-text" },
                ],
                "STOP",
            ),
        ]);
        const textOut = events
            .filter((e): e is Extract<ParsedStreamEvent, { kind: "text" }> => e.kind === "text")
            .map((e) => e.delta)
            .join("");
        assert.equal(textOut, "Signed final answer");

        const { calls, frames, status } = await runProxyScenario("google", [
            [
                cand(
                    [
                        { text: "Thinking", thought: true, thoughtSignature: "sig-t" },
                        { text: "Signed final answer", thoughtSignature: "sig-text" },
                    ],
                    "STOP",
                ),
            ],
        ]);
        assert.equal(status, 200);
        assert.equal(calls.length, 1, "signed ordinary text must not trigger degenerate retry");
        const wireText = frames
            .flatMap((f) => (f.candidates as Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }> | undefined)?.[0]?.content?.parts ?? [])
            .filter((p) => p.thought !== true && typeof p.text === "string")
            .map((p) => p.text)
            .join("");
        assert.equal(wireText, "Signed final answer");

        const degenerateWarns = captured.filter((entry) => entry.msg.includes("[degenerate-turn]"));
        assert.deepEqual(degenerateWarns, []);
    } finally {
        setLogCapture(null);
    }
});
