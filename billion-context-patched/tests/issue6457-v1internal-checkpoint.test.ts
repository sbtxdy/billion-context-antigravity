import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { startServer, restoreOutputBudget, _resetNoOutputCeilingWarningsForTest } from "../src/server.ts";
import { decodeImageDims, pixelTileEstimate } from "../src/image-tokens.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { estimateRawBodyTokens } from "../src/preflight.ts";
import { truncateV1ContentsForBudget } from "../src/v1internal.ts";

// #6457: a CloudCode/Antigravity requestType=checkpoint background side request
// packs the FULL uncompressed local history into inner.contents. The #3129
// bypass forwarded it verbatim, so once the history exceeded the upstream window
// the forward was a guaranteed 400 ("input token count exceeds the maximum
// number of tokens") that Antigravity treated as fatal — it terminated the whole
// agent loop. These tests pin the size-gated passthrough:
//   A. a small checkpoint (fits the window) is forwarded byte-for-byte verbatim;
//   B. an over-window checkpoint is truncated to (first user instruction anchor
//      + most recent contiguous tail) and forwarded;
//   C. an unshrinkable pathological payload is blocked locally (413) instead of
//      forwarded as a guaranteed 400.
// The three unit tests pin truncateV1ContentsForBudget in isolation.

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

// N alternating user/model entries, each carrying a unique TURN-<i> marker plus
// `chars` filler chars so the token size is controllable (defaultCountTokens ≈
// chars/4 for Latin).
function bigContents(count: number, chars: number): { role: string; parts: { text: string }[] }[] {
    const out: { role: string; parts: { text: string }[] }[] = [];
    for (let i = 0; i < count; i++) {
        out.push({ role: i % 2 === 0 ? "user" : "model", parts: [{ text: `TURN-${i} ` + "x".repeat(chars) }] });
    }
    return out;
}

function systemInstruction(): Record<string, unknown> {
    const head = "<user_information>\nCurrent Date: 2026-11-14\nOperating System: Windows 11\n";
    return { parts: [{ text: head + "\n</user_information>" }] };
}

function v1Request(contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>): Record<string, unknown> {
    return {
        project: "aicode-consumers",
        requestId: `checkpoint/${CONV_ID}`,
        model: MODEL,
        userAgent: "antigravity",
        requestType: "checkpoint",
        request: {
            contents,
            systemInstruction: systemInstruction(),
            generationConfig: { maxOutputTokens: 4096 },
            sessionId: -3750763034362895579,
        },
    };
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
            } else {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify(envelope({ totalTokens: 42 })));
            }
        });
    });
}

function startProxy(upstreamPort: number): Promise<http.Server> {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    return startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { [MODEL]: { context: 10_000 } } } },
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

test("#6457 unit: truncateV1ContentsForBudget — fits → unchanged", () => {
    const contents = bigContents(6, 100); // ~150 tokens, well under the budget
    const result = truncateV1ContentsForBudget(contents, 10_000);
    assert.equal(result.truncated, false, "fits → not truncated");
    assert.equal(result.fits, true);
    assert.deepEqual(result.contents, contents, "fits → contents returned unchanged");
});

test("#6457 unit: truncateV1ContentsForBudget — over → anchor + most-recent tail, alternating, fits budget", () => {
    const contents = bigContents(30, 2000); // ~15_000 tokens
    const budget = 9_500;
    const result = truncateV1ContentsForBudget(contents, budget);
    assert.equal(result.truncated, true, "over → truncated");
    assert.equal(result.fits, true, "truncated result fits the budget");
    assert.ok(result.contents.length < 30, `truncated to ${result.contents.length} entries (from 30)`);
    assert.ok((result.contents[0].parts as { text: string }[])[0].text.startsWith("TURN-0 "), "anchor is the first user instruction");
    const last = result.contents[result.contents.length - 1];
    assert.ok((last.parts as { text: string }[])[0].text.startsWith("TURN-29 "), "most recent entry kept");
    // Role-alternation-safe at the join: no two consecutive same-role entries.
    for (let i = 1; i < result.contents.length; i++) {
        assert.notEqual(result.contents[i].role, result.contents[i - 1].role, `consecutive same-role at join (index ${i})`);
    }
    // The result fits the budget.
    const total = result.contents.reduce(
        (s, c) => s + (c.parts as { text: string }[]).reduce((p, pt) => p + Math.ceil(pt.text.length / 4), 0),
        0,
    );
    assert.ok(total <= budget, `result ${total} tokens fits budget ${budget}`);
});

test("#6457 unit: truncateV1ContentsForBudget — single giant anchor → returned alone for the caller to block", () => {
    const contents = bigContents(1, 48_000); // single user entry, ~12_000 tokens
    const budget = 9_960;
    const result = truncateV1ContentsForBudget(contents, budget);
    assert.equal(result.truncated, true, "giant anchor → truncated");
    assert.equal(result.fits, false, "giant anchor alone exceeds the budget → caller blocks");
    assert.equal(result.contents.length, 1, "the giant anchor is returned alone");
    assert.ok((result.contents[0].parts as { text: string }[])[0].text.startsWith("TURN-0 "), "the giant anchor is the returned entry");
});

test("#6457 unit: truncateV1ContentsForBudget — tail head collides with anchor role → shifted to keep alternation", () => {
    // 4 entries, each ~502 tokens: [user(0), model(1), user(2), model(3)].
    // Budget keeps the two most recent entries (2, 3) but not entry 1 — the
    // tail head (user, entry 2) then collides with the anchor's role (user,
    // entry 0); the shift must drop entry 2 to keep the join alternating.
    const contents = bigContents(4, 2000);
    const budget = 1750; // anchor 502 + tail budget 1248 → keeps 2 entries, not 3
    const result = truncateV1ContentsForBudget(contents, budget);
    assert.equal(result.truncated, true, "over → truncated");
    assert.equal(result.fits, true, "truncated result fits the budget");
    assert.equal(result.contents.length, 2, "colliding tail head shifted out (would be 3 without the shift)");
    assert.ok((result.contents[0].parts as { text: string }[])[0].text.startsWith("TURN-0 "), "anchor kept");
    assert.ok((result.contents[1].parts as { text: string }[])[0].text.startsWith("TURN-3 "), "most recent entry kept");
    assert.notEqual(result.contents[1].role, result.contents[0].role, "join is role-alternating");
});

test("#6457 A: small checkpoint fits the window → forwarded verbatim (byte-for-byte, no tool injection, enveloped response)", async () => {
    const calls: Call[] = [];
    const upstream = makeUpstream(calls);
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxy(upstreamPort);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    try {
        const contents = bigContents(6, 100);
        const { status, text } = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse", v1Request(contents));
        assert.equal(status, 200, `small checkpoint must pass through, got HTTP ${status}: ${text.slice(0, 300)}`);

        const seen = JSON.parse(calls[0].raw) as Record<string, unknown>;
        assert.equal(seen.requestType, "checkpoint", "requestType preserved");
        const inner = seen.request as Record<string, unknown>;
        assert.deepEqual(inner.contents, contents, "fits → contents forwarded byte-for-byte (verbatim)");
        assert.ok(!Array.isArray(inner.tools) || (inner.tools as unknown[]).length === 0, "bypass must NOT inject the compress tool");
        const frames = ssePayloads(text);
        assert.ok(frames.length >= 1 && (frames[0] as Record<string, unknown>).response !== undefined, "already-enveloped response streams back verbatim");
    } finally {
        proxy.close(); upstream.close();
    }
});

test("#6457 B: over-window checkpoint → truncated (requestType preserved, anchor + most-recent tail kept, fits window, no tool injection)", async () => {
    const calls: Call[] = [];
    const upstream = makeUpstream(calls);
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxy(upstreamPort);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    try {
        const contents = bigContents(30, 2000); // ~15_000 tokens > window 10_000
        const { status, text } = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse", v1Request(contents));
        assert.equal(status, 200, `over-window checkpoint must be truncated and forwarded, got HTTP ${status}: ${text.slice(0, 300)}`);

        const seen = JSON.parse(calls[0].raw) as Record<string, unknown>;
        assert.equal(seen.requestType, "checkpoint", "requestType preserved after truncation");
        const inner = seen.request as Record<string, unknown>;
        const sent = inner.contents as Array<{ role: string; parts: { text: string }[] }>;
        assert.ok(sent.length < 30, `truncated to ${sent.length} entries (from 30)`);
        assert.ok(sent[0].parts[0].text.startsWith("TURN-0 "), "anchor (first user instruction) kept");
        assert.ok(sent[sent.length - 1].parts[0].text.startsWith("TURN-29 "), "most recent entry kept");
        const estimate = estimateRawBodyTokens(inner);
        assert.ok(estimate <= 10_000, `truncated inner ${estimate} tokens fits the 10_000 window`);
        assert.ok(!Array.isArray(inner.tools) || (inner.tools as unknown[]).length === 0, "bypass must NOT inject the compress tool");
        const frames = ssePayloads(text);
        assert.ok(frames.length >= 1 && (frames[0] as Record<string, unknown>).response !== undefined, "truncated forward still streams an enveloped response");
    } finally {
        proxy.close(); upstream.close();
    }
});

test("#6457 C: pathological checkpoint (single giant message) → local 413, nothing forwarded upstream", async () => {
    const calls: Call[] = [];
    const upstream = makeUpstream(calls);
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxy(upstreamPort);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    try {
        const contents = bigContents(1, 48_000); // single user entry, ~12_000 tokens > window 10_000
        const { status, text } = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse", v1Request(contents));
        assert.equal(status, 413, `pathological checkpoint must be blocked locally, got HTTP ${status}: ${text.slice(0, 300)}`);
        assert.match(text, /v1internal_side_request_payload_too_large/, "413 carries the v1internal payload-too-large code");
        assert.equal(calls.length, 0, "nothing forwarded upstream on the 413 path");
    } finally {
        proxy.close(); upstream.close();
    }
});

test("#6457 D (AC-P4): truncateV1ContentsForBudget signs ALL surviving unsigned functionCall model turns on Gemini 3+", () => {
    const pad = "z".repeat(1200);
    const contents = [
        { role: "user", parts: [{ text: "ANCHOR: refactor everything " + pad }] },
        { role: "model", parts: [{ thought: true, text: "thinking", thoughtSignature: "REAL-SIG-1" }, { functionCall: { id: "c1", name: "read_file", args: { p: "a.ts" } } }] },
        { role: "user", parts: [{ functionResponse: { id: "c1", name: "read_file", response: { output: "dropped-1 " + pad } } }] },
        { role: "model", parts: [{ functionCall: { id: "c2", name: "read_file", args: { p: "b.ts" } } }] },
        { role: "user", parts: [{ functionResponse: { id: "c2", name: "read_file", response: { output: "dropped-2 " + pad } } }] },
        { role: "model", parts: [{ functionCall: { id: "c3", name: "edit_file", args: { p: "c.ts" } } }] },
        { role: "user", parts: [{ functionResponse: { id: "c3", name: "edit_file", response: { output: "kept-3 " + pad } } }] },
        { role: "model", parts: [{ functionCall: { id: "c4", name: "run_command", args: { cmd: "npm test" } } }] },
        { role: "user", parts: [{ functionResponse: { id: "c4", name: "run_command", response: { output: "kept-4 " + pad } } }] },
    ];
    // Budget keeps anchor + last 2 pairs (c3/kept-3 and c4/kept-4), dropping REAL-SIG-1 turn
    const geminiRes = truncateV1ContentsForBudget(contents, 1100, { model: "gemini-4-argon-high" });
    assert.equal(geminiRes.truncated, true);
    assert.equal(geminiRes.fits, true);
    const modelTurns = geminiRes.contents.filter((c) => c.role === "model");
    assert.ok(modelTurns.length >= 2, `expected >=2 surviving model turns, got ${modelTurns.length}`);
    for (const [idx, mt] of modelTurns.entries()) {
        const fcPart = (mt.parts as Array<Record<string, unknown>>).find((p) => p.functionCall !== undefined);
        assert.ok(fcPart, `model turn ${idx} must retain functionCall`);
        assert.equal(
            fcPart.thoughtSignature,
            "skip_thought_signature_validator",
            `surviving unsigned model turn ${idx} must receive Gemini bypass signature`,
        );
    }

    // Claude target on Vertex must NOT receive Gemini's thoughtSignature bypass
    const claudeRes = truncateV1ContentsForBudget(contents, 1100, { model: "claude-opus-4-6-thinking" });
    assert.equal(claudeRes.truncated, true);
    assert.equal(claudeRes.fits, true);
    const claudeModels = claudeRes.contents.filter((c) => c.role === "model");
    assert.ok(claudeModels.length >= 2, `expected >=2 surviving Claude model turns, got ${claudeModels.length}`);
    for (const mt of claudeModels) {
        const fcPart = (mt.parts as Array<Record<string, unknown>>).find((p) => p.functionCall !== undefined);
        assert.ok(fcPart, "Claude model turn must retain functionCall");
        assert.equal(fcPart.thoughtSignature, undefined, "Claude model must not be stamped with Gemini thoughtSignature");
    }
});

function makeLargeValidPngBase64(width: number, height: number, rawBytes = 48_000): string {
    const buf = Buffer.alloc(rawBytes, 0x41);
    // PNG signature + 13-byte IHDR chunk carrying real width/height
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
    buf.writeUInt32BE(13, 8);
    buf.write("IHDR", 12, "ascii");
    buf.writeUInt32BE(width, 16);
    buf.writeUInt32BE(height, 20);
    return buf.toString("base64");
}

function makeLargeValidJpegBase64(width: number, height: number, rawBytes = 48_000): string {
    const buf = Buffer.alloc(rawBytes, 0x42);
    // SOI + SOF0 carrying real height/width (offsets: marker @2, len @4, precision @6, h @7, w @9)
    buf[0] = 0xff;
    buf[1] = 0xd8;
    buf[2] = 0xff;
    buf[3] = 0xc0;
    buf.writeUInt16BE(17, 4);
    buf[6] = 8;
    buf.writeUInt16BE(height, 7);
    buf.writeUInt16BE(width, 9);
    return buf.toString("base64");
}

test("AC-R2-5: v1internal checkpoint pixel-bills PNG/JPEG screenshots verbatim and passes reGuard after over-window truncation", async () => {
    const pngB64 = makeLargeValidPngBase64(1024, 768, 48_000); // ~64K b64 chars (~16,000 bytes-tok > 11,500 guard wall, only 765 pixel-tok)
    const jpegB64 = makeLargeValidJpegBase64(1280, 720, 48_000); // ~64K b64 chars (~16,000 bytes-tok > 11,500 guard wall, only 1105 pixel-tok)
    const tailPngB64 = makeLargeValidPngBase64(1024, 768, 20_000); // ~26.7K b64 chars (~6,667 bytes-tok, 765 pixel-tok)

    assert.deepEqual(decodeImageDims(pngB64), { w: 1024, h: 768 }, "test PNG must decode real pixel dimensions");
    assert.deepEqual(decodeImageDims(jpegB64), { w: 1280, h: 720 }, "test JPEG must decode real pixel dimensions");
    assert.ok(pixelTileEstimate(1024, 768) < 2_000 && Math.ceil(pngB64.length / 4) > 12_000);
    assert.ok(pixelTileEstimate(1280, 720) < 2_000 && Math.ceil(jpegB64.length / 4) > 12_000);

    const calls: Call[] = [];
    const upstream = makeUpstream(calls);
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxy(upstreamPort);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    try {
        // Matrix 1 & 2: small text + large PNG / JPEG screenshot passes through verbatim under pixel billing (no false truncation, no false 413).
        for (const [label, mimeType, data] of [
            ["PNG", "image/png", pngB64],
            ["JPEG", "image/jpeg", jpegB64],
        ] as const) {
            const idxBefore = calls.length;
            const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [
                { role: "user", parts: [{ text: `Inspect this ${label} screenshot` }, { inlineData: { mimeType, data } }] },
                { role: "model", parts: [{ text: "Looking at it now." }] },
                { role: "user", parts: [{ text: "Summarize what you see." }] },
            ];
            const res = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse", v1Request(contents));
            assert.equal(res.status, 200, `${label} checkpoint must pass through verbatim under pixel billing, got HTTP ${res.status}: ${res.text.slice(0, 300)}`);
            assert.equal(calls.length, idxBefore + 1, `${label} checkpoint must be forwarded upstream`);
            const seen = JSON.parse(calls[idxBefore]!.raw) as Record<string, unknown>;
            const inner = seen.request as Record<string, unknown>;
            assert.deepEqual(inner.contents, contents, `${label} checkpoint under pixel window must forward byte-identical (untruncated)`);
        }

        // Matrix 3: genuinely over-window text + retained tail PNG -> truncated to anchor + tail (keeping tail PNG), reGuard passes under pixel billing.
        {
            const idxBefore = calls.length;
            const overContents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [
                ...bigContents(28, 2_000), // ~14,000 text tokens > 10,000 window
                { role: "user", parts: [{ text: "TAIL-SCREENSHOT-TURN" }, { inlineData: { mimeType: "image/png", data: tailPngB64 } }] },
            ];
            const res = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse", v1Request(overContents));
            assert.equal(res.status, 200, `over-window checkpoint with tail PNG must truncate and pass reGuard, got HTTP ${res.status}: ${res.text.slice(0, 300)}`);
            assert.equal(calls.length, idxBefore + 1);
            const inner = (JSON.parse(calls[idxBefore]!.raw) as Record<string, unknown>).request as { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> };
            assert.ok(inner.contents.length < overContents.length, `expected truncated contents, got ${inner.contents.length}`);
            const lastParts = inner.contents[inner.contents.length - 1]!.parts;
            assert.ok(lastParts.some((p) => p.text === "TAIL-SCREENSHOT-TURN"), "tail turn text preserved");
            assert.ok(lastParts.some((p) => (p.inlineData as { data?: string } | undefined)?.data === tailPngB64), "tail PNG preserved through truncation + reGuard");
        }

        // Matrix 4: over-window text + anchor carrying 48KB PNG (> bytes budget, < pixel window) -> preserves recent tail (>2 entries) under pixel billing instead of stripping to [anchor].
        {
            const idxBefore = calls.length;
            const anchorImgContents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [
                { role: "user", parts: [{ text: "ANCHOR-WITH-LARGE-PNG" }, { inlineData: { mimeType: "image/png", data: pngB64 } }] },
                ...bigContents(28, 2_000).slice(1), // ~13,500 text tokens > 10,000 window
            ];
            const res = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse", v1Request(anchorImgContents));
            assert.equal(res.status, 200, `over-window checkpoint with large anchor PNG must pass pixel-billed reGuard instead of false 413, got HTTP ${res.status}: ${res.text.slice(0, 300)}`);
            assert.equal(calls.length, idxBefore + 1);
            const inner = (JSON.parse(calls[idxBefore]!.raw) as Record<string, unknown>).request as { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> };
            assert.ok(inner.contents.length < anchorImgContents.length);
            assert.ok(inner.contents.length > 2, `Matrix 4 must retain recent tail entries alongside anchor PNG, got length=${inner.contents.length}`);
            assert.ok(inner.contents[0]!.parts.some((p) => (p.inlineData as { data?: string } | undefined)?.data === pngB64), "anchor PNG preserved");
            assert.ok(
                inner.contents[inner.contents.length - 1]!.parts.some((p) => typeof p.text === "string" && p.text.startsWith("TURN-27 ")),
                "Matrix 4 must retain most recent tail turn",
            );
        }
    } finally {
        proxy.close();
        upstream.close();
    }
});

test("AC-R2-5: restoreOutputBudget uses modelHint for model-less Google/v1internal bodies instead of colliding on '?'", () => {
    _resetNoOutputCeilingWarningsForTest();
    const logs: Array<{ level: string; msg: string }> = [];
    const sess = { id: "v1-budget-hint-sess", metadata: {} as Record<string, unknown> };

    // Google/v1internal inner payload carries no top-level `model` key.
    const starvedGoogleBody: Record<string, unknown> = {
        generationConfig: { maxOutputTokens: 128 },
        tools: [{ functionDeclarations: [{ name: "read_file" }] }],
    };
    restoreOutputBudget(starvedGoogleBody, sess, (level, msg) => logs.push({ level, msg }), undefined, false, "gemini-4-argon-high");
    assert.equal((starvedGoogleBody.generationConfig as { maxOutputTokens: number }).maxOutputTokens, 32768);
    assert.equal(
        (sess.metadata.outputBudgetDegraded as { model?: string } | undefined)?.model,
        "gemini-4-argon-high",
        "degraded marker must record real modelHint instead of '?'",
    );
    assert.ok(
        logs.some((l) => l.level === "warn" && l.msg.includes("model=gemini-4-argon-high")),
        `no-ceiling warning must name modelHint, got: ${JSON.stringify(logs)}`,
    );
    assert.ok(
        !logs.some((l) => l.msg.includes("model=?")),
        "warning must not fall back to model=? when modelHint is provided",
    );

    // Healthy turn on a DIFFERENT model does not clear gemini-4-argon-high's marker;
    // healthy turn on the SAME modelHint clears it cleanly.
    restoreOutputBudget(
        { generationConfig: { maxOutputTokens: 8192 }, tools: [{ functionDeclarations: [{ name: "read_file" }] }] },
        sess,
        () => {},
        undefined,
        false,
        "claude-opus-4-6",
    );
    assert.equal(
        (sess.metadata.outputBudgetDegraded as { model?: string } | undefined)?.model,
        "gemini-4-argon-high",
        "other modelHint must not collide and clear gemini's degraded marker",
    );
    restoreOutputBudget(
        { generationConfig: { maxOutputTokens: 8192 }, tools: [{ functionDeclarations: [{ name: "read_file" }] }] },
        sess,
        () => {},
        undefined,
        false,
        "gemini-4-argon-high",
    );
    assert.equal(sess.metadata.outputBudgetDegraded, undefined, "matching modelHint clears degraded marker on recovery");
});

test("AC-R3-P2: truncateV1ContentsForBudget pixel-bills 4.5MB screenshot anchor, fileData data URLs, and nested function_response parts", () => {
    const hugePngB64 = makeLargeValidPngBase64(1920, 1080, 4_500_000); // ~6MB b64 (~1.5M bytes-tok, only 1105 pixel-tok)
    const midPngB64 = makeLargeValidPngBase64(1024, 768, 80_000); // ~106K b64 (~26.7K bytes-tok, 765 pixel-tok)

    // 1. 4.5MB anchor PNG + over-window text under pixels/auto vs bytes/cap
    const contents45MB: Array<Record<string, unknown>> = [
        { role: "user", parts: [{ text: "ANCHOR-4.5MB-PNG" }, { inlineData: { mimeType: "image/png", data: hugePngB64 } }] },
        ...bigContents(28, 2_000).slice(1),
    ];
    const pixRes = truncateV1ContentsForBudget(contents45MB, 9_500, { model: MODEL, imageBilling: "pixels" });
    assert.equal(pixRes.truncated, true);
    assert.equal(pixRes.fits, true, "4.5MB screenshot anchor must fit under pixel billing");
    assert.ok(pixRes.contents.length > 2, `must retain recent tail alongside 4.5MB screenshot anchor, got ${pixRes.contents.length}`);
    assert.ok((pixRes.contents[pixRes.contents.length - 1]!.parts as Array<{ text?: string }>)[0]?.text?.startsWith("TURN-27 "));

    const autoRes = truncateV1ContentsForBudget(contents45MB, 9_500, { model: MODEL, imageBilling: "auto" });
    assert.equal(autoRes.fits, true, "auto imageBilling must resolve to pixels");
    assert.ok(autoRes.contents.length > 2);

    const bytesRes = truncateV1ContentsForBudget(contents45MB, 9_500, { model: MODEL, imageBilling: "bytes" });
    assert.equal(bytesRes.truncated, true);
    assert.equal(bytesRes.fits, false, "bytes billing must report fits=false for 4.5MB anchor");
    assert.equal(bytesRes.contents.length, 1);

    const cappedBytesRes = truncateV1ContentsForBudget(contents45MB, 9_500, { model: MODEL, imageBilling: "bytes", imageTokenCap: 500 });
    assert.equal(cappedBytesRes.fits, true, "imageTokenCap must cap per-image cost in bytes mode");
    assert.ok(cappedBytesRes.contents.length > 2);

    // 2. fileData data: URL under pixels billing must not double-charge base64 URI as text
    const fileDataContents: Array<Record<string, unknown>> = [
        { role: "user", parts: [{ text: "ANCHOR-DATA-URI" }, { fileData: { mimeType: "image/png", fileUri: `data:image/png;base64,${midPngB64}` } }] },
        ...bigContents(28, 2_000).slice(1),
    ];
    const fileDataPix = truncateV1ContentsForBudget(fileDataContents, 9_500, { model: MODEL, imageBilling: "pixels" });
    assert.equal(fileDataPix.fits, true, "fileData base64 data URI must use pixel cost rather than raw URI char count");
    assert.ok(fileDataPix.contents.length > 2);

    // 3. snake_case function_response + camelCase functionResponse nested image parts
    const snakeFrContents: Array<Record<string, unknown>> = [
        { role: "user", parts: [{ text: "ANCHOR-TASK" }] },
        ...bigContents(24, 2_000).slice(1),
        { role: "model", parts: [{ function_call: { id: "c_img", name: "take_screenshot", args: {} } }] },
        {
            role: "user",
            parts: [{
                function_response: {
                    id: "c_img",
                    name: "take_screenshot",
                    response: { ok: true },
                    parts: [{ inline_data: { mime_type: "image/png", data: midPngB64 } }],
                },
            }],
        },
    ];
    const snakeFrPix = truncateV1ContentsForBudget(snakeFrContents, 9_500, { model: MODEL, imageBilling: "pixels" });
    assert.equal(snakeFrPix.fits, true);
    assert.ok(snakeFrPix.contents.length > 2, "pixel-billed snake_case function_response nested image must fit in retained tail");
    const lastSnakeParts = snakeFrPix.contents[snakeFrPix.contents.length - 1]!.parts as Array<Record<string, unknown>>;
    assert.ok(lastSnakeParts.some((p) => p.function_response !== undefined), "tail snake_case function_response with nested image preserved");

    const snakeFrBytes = truncateV1ContentsForBudget(snakeFrContents, 9_500, { model: MODEL, imageBilling: "bytes" });
    const lastSnakeBytesParts = snakeFrBytes.contents[snakeFrBytes.contents.length - 1]!.parts as Array<Record<string, unknown>>;
    assert.ok(!lastSnakeBytesParts.some((p) => p.function_response !== undefined), "bytes-billed 80KB nested function_response exceeds 9500 budget and must be dropped");
});

test("AC-R3-P2: v1internal checkpoint e2e preserves tail for 4.5MB anchor PNG, nested functionResponse image, and returns local 413 when fits=false", async () => {
    const hugePngB64 = makeLargeValidPngBase64(1920, 1080, 4_500_000);
    const tailNestedPngB64 = makeLargeValidPngBase64(1024, 768, 48_000);

    const calls: Call[] = [];
    const upstream = makeUpstream(calls);
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startProxy(upstreamPort);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    // Second proxy explicitly configured with imageBilling: "bytes" to trigger fits: false on large anchor PNG.
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const bytesProxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: {
            [`http://127.0.0.1:${upstreamPort}`]: {
                imageBilling: "bytes",
                models: { [MODEL]: { context: 10_000 } },
            },
        },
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
    await once(bytesProxy, "listening");
    const bytesProxyPort = (bytesProxy.address() as { port: number }).port;

    try {
        // 1. 4.5MB anchor PNG + over-window text -> 200 with anchor + retained tail (>2)
        {
            const idxBefore = calls.length;
            const reqContents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [
                { role: "user", parts: [{ text: "ANCHOR-4.5MB-E2E" }, { inlineData: { mimeType: "image/png", data: hugePngB64 } }] },
                ...bigContents(28, 2_000).slice(1),
            ];
            const res = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse", v1Request(reqContents));
            assert.equal(res.status, 200, `4.5MB screenshot checkpoint must truncate and forward, got HTTP ${res.status}: ${res.text.slice(0, 300)}`);
            assert.equal(calls.length, idxBefore + 1);
            const inner = (JSON.parse(calls[idxBefore]!.raw) as Record<string, unknown>).request as { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> };
            assert.ok(inner.contents.length > 2, `4.5MB anchor PNG checkpoint must keep recent tail (>2), got ${inner.contents.length}`);
            assert.ok(inner.contents[0]!.parts.some((p) => (p.inlineData as { data?: string } | undefined)?.data === hugePngB64));
            assert.ok(inner.contents[inner.contents.length - 1]!.parts.some((p) => typeof p.text === "string" && p.text.startsWith("TURN-27 ")));
        }

        // 2. functionResponse nested screenshot in recent tail + over-window text -> 200 with tail preserved
        {
            const idxBefore = calls.length;
            const nestedContents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [
                ...bigContents(26, 2_000),
                { role: "model", parts: [{ functionCall: { id: "c_nested", name: "capture_screen", args: {} } }] },
                {
                    role: "user",
                    parts: [{
                        functionResponse: {
                            id: "c_nested",
                            name: "capture_screen",
                            response: { ok: true },
                            parts: [{ inlineData: { mimeType: "image/png", data: tailNestedPngB64 } }],
                        },
                    }],
                },
            ];
            const res = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse", v1Request(nestedContents));
            assert.equal(res.status, 200, `nested functionResponse image checkpoint must succeed, got HTTP ${res.status}: ${res.text.slice(0, 300)}`);
            assert.equal(calls.length, idxBefore + 1);
            const inner = (JSON.parse(calls[idxBefore]!.raw) as Record<string, unknown>).request as { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> };
            assert.ok(inner.contents.length > 2, `must retain anchor + tail pair, got ${inner.contents.length}`);
            const lastFr = inner.contents[inner.contents.length - 1]!.parts[0]?.functionResponse as { parts?: Array<{ inlineData?: { data?: string } }> } | undefined;
            assert.equal(lastFr?.parts?.[0]?.inlineData?.data, tailNestedPngB64, "nested functionResponse screenshot preserved");
        }

        // 3. fits=false (bytes-billed 48KB anchor PNG exceeding 10K window) -> MUST reject locally with 413, zero upstream forward
        {
            const idxBefore = calls.length;
            const unshrinkableBytesImg: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [
                { role: "user", parts: [{ text: "UNSHRINKABLE-BYTES-PNG" }, { inlineData: { mimeType: "image/png", data: tailNestedPngB64 } }] },
                ...bigContents(28, 2_000).slice(1),
            ];
            const res = await drive(bytesProxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse", v1Request(unshrinkableBytesImg));
            assert.equal(res.status, 413, `fits=false must return local 413, got HTTP ${res.status}: ${res.text.slice(0, 300)}`);
            assert.match(res.text, /v1internal_side_request_payload_too_large/);
            assert.equal(calls.length, idxBefore, "fits=false must NEVER forward to upstream");
        }
    } finally {
        proxy.close();
        bytesProxy.close();
        upstream.close();
    }
});

test("#6457 D: unlisted gemini-4-* checkpoint obeys provider compress.modelContextLimit (512k) instead of 1M table fallback", async () => {
    const calls: Call[] = [];
    const upstream = makeUpstream(calls);
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: {
            [`http://127.0.0.1:${upstreamPort}`]: {
                compress: { modelContextLimit: 524_288 },
                models: { [MODEL]: { context: 524_288 } },
            },
        },
        modelContextLimit: 1_048_576,
        kernelConfig: defaultConfig(1_048_576),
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
    try {
        // ~800K tokens (> 524,288 * 1.2 guard threshold, < 1,048,576 CONTEXT_LIMIT_TABLE fallback for gemini-4-pro-thinking)
        const contents = bigContents(80, 40_000);
        const body = { ...v1Request(contents), model: "gemini-4-pro-thinking" };
        const { status, text } = await drive(proxyPort, upstreamPort, "/v1internal:streamGenerateContent?alt=sse", body);
        assert.equal(status, 200, `unlisted gemini-4-pro-thinking checkpoint must truncate to 512k and forward, got ${status}: ${text.slice(0, 300)}`);
        const inner = (JSON.parse(calls[0]!.raw) as Record<string, unknown>).request as { contents: unknown[] };
        assert.ok(inner.contents.length < 80, `must truncate from 80 entries under 524,288 ceiling (got ${inner.contents.length})`);
        assert.ok(estimateRawBodyTokens(inner) <= 524_288);
    } finally {
        proxy.close();
        upstream.close();
    }
});
