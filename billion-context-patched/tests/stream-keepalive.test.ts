import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import { beginStreamKeepalive } from "../src/server/request-liveness.ts";
import { installV1ResponseFramer } from "../src/server/relay.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";

const KEEPALIVE_COMMENT = ": bili-keepalive\n\n";
const PREFLIGHT_COMMENT = ": bili-preflight\n\n";

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeStubRes(): {
    res: EventEmitter & {
        destroyed: boolean;
        writableEnded: boolean;
        socket: { bytesWritten: number };
        write(chunk: unknown, a?: unknown, b?: unknown): boolean;
        end(chunk?: unknown, a?: unknown, b?: unknown): unknown;
    };
    chunks: string[];
} {
    const emitter = new EventEmitter();
    const chunks: string[] = [];
    const sock = { bytesWritten: 0 };
    const res = Object.assign(emitter, {
        destroyed: false,
        writableEnded: false,
        socket: sock,
        write(chunk: unknown, a?: unknown, b?: unknown): boolean {
            const text = typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
            chunks.push(text);
            sock.bytesWritten += Buffer.byteLength(text, "utf8");
            const cb = typeof a === "function" ? (a as () => void) : typeof b === "function" ? (b as () => void) : undefined;
            if (cb) setImmediate(cb);
            return true;
        },
        end(chunk?: unknown, a?: unknown, b?: unknown) {
            if (chunk != null && typeof chunk !== "function") {
                res.write(chunk);
            }
            res.writableEnded = true;
            const cb = typeof chunk === "function" ? (chunk as () => void) : typeof a === "function" ? (a as () => void) : typeof b === "function" ? (b as () => void) : undefined;
            if (cb) setImmediate(cb);
            return res;
        },
    });
    return { res, chunks };
}

function countOccurrences(haystack: string, needle: string): number {
    let n = 0;
    let idx = 0;
    while ((idx = haystack.indexOf(needle, idx)) !== -1) {
        n += 1;
        idx += needle.length;
    }
    return n;
}

// #8300: the hold's beat lands in a response the client is already parsing as
// the Google wire. An SSE comment is a spec-level no-op everywhere else, but
// the Gemini parser has no comment concept — agy fails the whole turn on one
// ("invalid stream chunk: : bili-keepalive"), while an empty Gemini chunk is
// inert and still resets its inactivity timer.
test("#8300 Gemini hold frame is an empty chunk, never an SSE comment", async () => {
    process.env.BILI_STREAM_KEEPALIVE_MS = "60";
    const { res, chunks } = makeStubRes();
    beginStreamKeepalive(res as unknown as http.ServerResponse, "unit-google", () => {}, "google");
    try {
        await sleep(250);
        const body = chunks.join("");
        assert.ok(
            countOccurrences(body, "data: {}\n\n") >= 1,
            "no empty Gemini chunk was emitted while the socket saw no growth:\n" + body,
        );
        assert.equal(
            countOccurrences(body, KEEPALIVE_COMMENT), 0,
            "SSE comment reached the Gemini wire (agy fails the turn, #8300):\n" + body,
        );
    } finally {
        delete process.env.BILI_STREAM_KEEPALIVE_MS;
        res.emit("close");
    }
});

test("#8300 non-Gemini wires keep the SSE comment frame", async () => {
    process.env.BILI_STREAM_KEEPALIVE_MS = "60";
    for (const protocol of ["anthropic", undefined] as const) {
        const { res, chunks } = makeStubRes();
        beginStreamKeepalive(res as unknown as http.ServerResponse, `unit-${protocol ?? "default"}`, () => {}, protocol);
        try {
            await sleep(250);
            assert.ok(
                countOccurrences(chunks.join(""), KEEPALIVE_COMMENT) >= 1,
                `the comment frame was lost on wire=${String(protocol)}:\n` + chunks.join(""),
            );
        } finally {
            res.emit("close");
        }
    }
    delete process.env.BILI_STREAM_KEEPALIVE_MS;
});

test("#8300 v1internal response framer wraps Google keepalives and guards mid-frame keepalive splicing", async () => {
    process.env.BILI_STREAM_KEEPALIVE_MS = "60";
    const { res, chunks } = makeStubRes();
    const httpRes = res as unknown as http.ServerResponse;
    beginStreamKeepalive(httpRes, "unit-v1-framer", () => {}, "google");
    installV1ResponseFramer(httpRes);
    try {
        // Write a partial SSE frame (no \n\n yet) — keepalive must wait for frame boundary.
        httpRes.write('data: {"candidates":[{"content":{"parts":[{"text":"partial');
        await sleep(160);
        assert.equal(chunks.length, 0, "keepalive must not splice into an unfinished v1internal frame");

        // Complete the frame; next silent interval may emit wrapped keepalive envelope.
        httpRes.write('"}]}}]}\n\n');
        await sleep(220);
        const body = chunks.join("");
        assert.equal(countOccurrences(body, KEEPALIVE_COMMENT), 0);
        const frames = body.split("\n\n").filter((f) => f.trim().length > 0);
        assert.ok(frames.length >= 2, `expected data frame + wrapped keepalive frame, got:\n${body}`);
        const firstPayload = JSON.parse(frames[0]!.slice(5)) as { response?: { candidates?: unknown[] } };
        assert.ok(Array.isArray(firstPayload.response?.candidates));
        const keepalivePayload = JSON.parse(frames[1]!.slice(5)) as { response?: Record<string, unknown> };
        assert.deepEqual(keepalivePayload.response, {});
    } finally {
        delete process.env.BILI_STREAM_KEEPALIVE_MS;
        res.emit("close");
    }
});

async function closeServer(server: http.Server): Promise<void> {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
}

test("#8300 beginPreflightHold emits data: {\"response\":{}} on v1internal and data: {} on bare Google (never comment)", async () => {
    const prevKeepalive = process.env.BILI_STREAM_KEEPALIVE_MS;
    const prevPreflightHold = process.env.BILI_PREFLIGHT_HOLD_MS;
    process.env.BILI_STREAM_KEEPALIVE_MS = "0";
    process.env.BILI_PREFLIGHT_HOLD_MS = "20";

    const upstream = http.createServer((req, res) => {
        const parts: Buffer[] = [];
        req.on("data", (c: Buffer) => parts.push(c));
        req.on("end", async () => {
            const raw = Buffer.concat(parts).toString("utf8");
            const body = JSON.parse(raw) as Record<string, unknown>;
            const isV1 = typeof body.request === "object" && body.request !== null;
            const inner = (isV1 ? body.request : body) as { contents?: unknown[]; generationConfig?: { maxOutputTokens?: number } };
            const isPreflightSummary = /TASK: The conversation segment below/.test(raw);
            if (isPreflightSummary) {
                await sleep(120);
                const summaryResp = {
                    candidates: [{
                        index: 0,
                        content: {
                            role: "model",
                            parts: [{
                                text: "SUMMARY: the segment held deterministic filler turns across several messages; every marker is derivable and safe to fold for continued work.",
                            }],
                        },
                        finishReason: "STOP",
                    }],
                    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 25, totalTokenCount: 125 },
                };
                res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
                res.end(`data: ${JSON.stringify(isV1 ? { response: summaryResp, traceId: "t", metadata: {} } : summaryResp)}\n\n`);
                return;
            }
            const answerResp = {
                candidates: [{ index: 0, content: { role: "model", parts: [{ text: "preflight-hold-ok" }] }, finishReason: "STOP" }],
                usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5, totalTokenCount: 105 },
            };
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(`data: ${JSON.stringify(isV1 ? { response: answerResp, traceId: "t", metadata: {} } : answerResp)}\n\n`);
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
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "gemini-4-argon-high": { context: 10_000 }, "gemini-2.5-pro": { context: 10_000 } } } },
        modelContextLimit: 10_000,
        kernelConfig: defaultConfig(10_000, { preserveRecentMessages: 0, preserveRecentTokens: 0 }),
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
        const longContents = Array.from({ length: 6 }, (_, i) => ({
            role: i % 2 === 0 ? "user" : "model",
            parts: [{ text: `Turn ${i}: ` + "filler-token ".repeat(650) }],
        }));

        // 1. v1internal lane
        const v1Resp = await fetch(`http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1internal:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                project: "proj",
                requestId: "agent/11111111-1111-4111-8111-111111111111",
                model: "gemini-4-argon-high",
                userAgent: "antigravity",
                requestType: "agent",
                request: {
                    contents: longContents,
                    systemInstruction: { parts: [{ text: "Conversation ID: 11111111-1111-4111-8111-111111111111" }] },
                },
            }),
        });
        const v1Wire = await v1Resp.text();
        assert.equal(v1Resp.status, 200);
        assert.equal(v1Resp.headers.get("x-bili-preflight"), "compressing");
        assert.equal(countOccurrences(v1Wire, PREFLIGHT_COMMENT), 0, `SSE comment leaked into v1internal preflight hold:\n${v1Wire}`);
        assert.ok(v1Wire.includes('data: {"response":{}}\n\n'), `expected v1internal preflight empty envelope:\n${v1Wire}`);
        assert.ok(v1Wire.includes("preflight-hold-ok"));

        // 2. Bare Google wire
        const gResp = await fetch(`http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "preflight-hold-google" },
            body: JSON.stringify({ contents: longContents }),
        });
        const gWire = await gResp.text();
        assert.equal(gResp.status, 200);
        assert.equal(gResp.headers.get("x-bili-preflight"), "compressing");
        assert.equal(countOccurrences(gWire, PREFLIGHT_COMMENT), 0, `SSE comment leaked into bare Google preflight hold:\n${gWire}`);
        assert.ok(gWire.includes("data: {}\n\n"), `expected bare Google preflight empty chunk:\n${gWire}`);
        assert.ok(gWire.includes("preflight-hold-ok"));
    } finally {
        if (prevKeepalive === undefined) delete process.env.BILI_STREAM_KEEPALIVE_MS;
        else process.env.BILI_STREAM_KEEPALIVE_MS = prevKeepalive;
        if (prevPreflightHold === undefined) delete process.env.BILI_PREFLIGHT_HOLD_MS;
        else process.env.BILI_PREFLIGHT_HOLD_MS = prevPreflightHold;
        await closeServer(proxy);
        await closeServer(upstream);
    }
});
