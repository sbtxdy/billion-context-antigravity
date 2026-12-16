import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig, defaultCountTokens } from "acp-kernel";
import { estimateRawBodyBreakdown, estimateRawBodyTokens } from "../src/preflight.ts";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import { _resetSessionsForTest } from "../src/session.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";

test("raw-body meters exclude Google thoughtSignature/thought_signature and cryptographic signatures", () => {
    const sig = "S".repeat(4_800_000);
    const body = {
        project: "sig-test-project",
        model: "gemini-4-neon-xhigh",
        request: {
            contents: [
                { role: "user", parts: [{ text: "start" }] },
                {
                    role: "model",
                    parts: [
                        { thought: true, text: "gem", thoughtSignature: sig },
                        { text: "ok", thought_signature: sig },
                        { text: "done", signature: sig },
                    ],
                },
            ],
        },
    };
    const tok = estimateRawBodyTokens(body);
    const bd = estimateRawBodyBreakdown(body);
    assert.equal(bd.total, tok);
    assert.ok(tok < 1000, `opaque signature blobs must not inflate token count (got ${tok})`);
    assert.ok(
        tok >= defaultCountTokens("gem") + defaultCountTokens("ok") + defaultCountTokens("done"),
        "visible text tokens remain counted",
    );
    // Encrypted reasoning payloads still carry real token mass and must remain metered.
    const encryptedTok = estimateRawBodyTokens({
        request: { contents: [{ role: "model", parts: [{ encrypted_content: "Q".repeat(70_000) }] }] },
    });
    assert.ok(encryptedTok > 10_000, `encrypted_content must remain metered (got ${encryptedTok})`);
});

test("e2e: Google v1internal signed thinking payloads under window are not 413'd by egress window fuse", async () => {
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const upstream = http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
            res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
            res.end(
                `data: ${JSON.stringify({
                    response: {
                        candidates: [
                            {
                                content: { role: "model", parts: [{ text: "SIGNED_OK" }] },
                                finishReason: "STOP",
                            },
                        ],
                        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 2, totalTokenCount: 102 },
                    },
                })}\n\n`,
            );
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: {
            [`http://127.0.0.1:${upstreamPort}`]: {
                models: { "gemini-4-neon-xhigh": { context: 300_000 } },
            },
        } as ProxyOptions["routes"],
        modelContextLimit: 300_000,
        kernelConfig: defaultConfig(300_000, {
            preserveRecentMessages: 2,
            preserveRecentTokens: 2000,
            compress: { minCompressRange: 1000, maxSummaryLength: 20000, minSummaryLength: 50 },
        }),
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
        promptCache: { routing: "auto" },
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    try {
        const signedThoughtParts = Array.from({ length: 120 }, (_, i) => ({
            thought: true,
            text: `step ${i}`,
            thoughtSignature: "A".repeat(40_000),
        }));
        const res = await fetch(
            `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1internal:streamGenerateContent?alt=sse`,
            {
                method: "POST",
                headers: { "content-type": "application/json", "x-acp-session": "sig-fuse-google-test" },
                body: JSON.stringify({
                    project: "sig-fuse-project",
                    model: "gemini-4-neon-xhigh",
                    request: {
                        systemInstruction: {
                            parts: [{ text: "Conversation ID: e2e-sig-fuse-0001\nYou are a helpful assistant." }],
                        },
                        contents: [
                            { role: "user", parts: [{ text: "start" }] },
                            { role: "model", parts: [...signedThoughtParts, { text: "ready" }] },
                            { role: "user", parts: [{ text: "continue" }] },
                        ],
                    },
                }),
            },
        );
        const bodyText = await res.text();
        assert.equal(res.status, 200, `expected 200 from upstream, got ${res.status}: ${bodyText.slice(0, 300)}`);
        assert.ok(bodyText.includes("SIGNED_OK"), "expected SSE response from mock v1internal upstream");
    } finally {
        proxy.close();
        proxy.closeAllConnections?.();
        upstream.close();
        upstream.closeAllConnections?.();
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});
