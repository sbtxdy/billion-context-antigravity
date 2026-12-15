import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, test } from "node:test";
import { gunzipSync } from "node:zlib";
import { encodeGzipRequestBody } from "../src/content-encoding.js";
import { withFetchTransport } from "../src/fetch-transport.js";
import {
    _liveUpstreamTimersForTest,
    _resetFetchUtilForTest,
    fetchWithRetry,
    fetchWithTimeout,
    fetchWithTransportRetry,
    type FetchOptions,
} from "../src/fetch-util.js";
import {
    UPSTREAM_GZIP_MIN_BYTES,
    UPSTREAM_GZIP_NEGATIVE_TTL_MS,
    upstreamGzipMinBytes,
    upstreamGzipMode,
    upstreamGzipNegativeTtlMs,
} from "../src/knobs/network.js";
import { setLogCapture } from "../src/logger.js";
import {
    _resetUpstreamGzipCacheForTest,
    applyGzipRequestHeaders,
    classifyGzipRejection,
    isCrossBorderGzipEligibleHost,
    isOriginGzipUnsupported,
    markOriginGzipUnsupported,
    selectUpstreamGzipPlan,
} from "../src/upstream-gzip.js";

process.env.NODE_ENV = "test";
process.env.BILI_CONFIG_FILE = "/nonexistent/bili-wave47-gzip-config.json";

const ENV_KEYS = [
    "BILI_UPSTREAM_GZIP",
    "BILI_UPSTREAM_GZIP_MIN_BYTES",
    "BILI_UPSTREAM_GZIP_NEGATIVE_TTL_MS",
    "BILI_REPLAY_RETRY_MAX",
    "BILI_REPLAY_RETRY_BASE_MS",
] as const;

afterEach(() => {
    assert.equal(_liveUpstreamTimersForTest(), 0, "no leaked upstream watchdog timers");
    _resetFetchUtilForTest();
    _resetUpstreamGzipCacheForTest();
    setLogCapture(null);
    for (const k of ENV_KEYS) delete process.env[k];
});

function largeJsonPayload(bytesTarget = 24_000): string {
    const chunk = "你好世界 hello cross-border context compression payload line! ";
    const repeat = Math.ceil(bytesTarget / Buffer.byteLength(chunk, "utf8"));
    return JSON.stringify({
        model: "gemini-4-neon",
        request: {
            contents: [{ role: "user", parts: [{ text: chunk.repeat(repeat) }] }],
        },
    });
}

async function startTestServer(
    handler: (req: http.IncomingMessage, body: Buffer, res: http.ServerResponse) => void,
): Promise<{ url: string; origin: string; close: () => Promise<void> }> {
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => handler(req, Buffer.concat(chunks), res));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const origin = `http://127.0.0.1:${port}`;
    return {
        origin,
        url: `${origin}/v1internal:streamGenerateContent?alt=sse`,
        close: () =>
            new Promise<void>((resolve, reject) => {
                server.closeIdleConnections?.();
                server.close((err) => (err ? reject(err) : resolve()));
            }),
    };
}

test("knobs: BILI_UPSTREAM_GZIP mode, threshold, and negative TTL defaults and overrides", () => {
    assert.equal(upstreamGzipMode(), "auto");
    assert.equal(upstreamGzipMinBytes(), UPSTREAM_GZIP_MIN_BYTES);
    assert.equal(upstreamGzipNegativeTtlMs(), UPSTREAM_GZIP_NEGATIVE_TTL_MS);

    process.env.BILI_UPSTREAM_GZIP = "off";
    assert.equal(upstreamGzipMode(), "off");
    process.env.BILI_UPSTREAM_GZIP = "0";
    assert.equal(upstreamGzipMode(), "off");
    process.env.BILI_UPSTREAM_GZIP = "1";
    assert.equal(upstreamGzipMode(), "on");
    process.env.BILI_UPSTREAM_GZIP = "true";
    assert.equal(upstreamGzipMode(), "on");
    process.env.BILI_UPSTREAM_GZIP = "auto";
    assert.equal(upstreamGzipMode(), "auto");

    process.env.BILI_UPSTREAM_GZIP_MIN_BYTES = "32768";
    assert.equal(upstreamGzipMinBytes(), 32_768);
    process.env.BILI_UPSTREAM_GZIP_NEGATIVE_TTL_MS = "5000";
    assert.equal(upstreamGzipNegativeTtlMs(), 5_000);
});

test("encodeGzipRequestBody: async zlib gzip roundtrips UTF-8/CJK and honors AbortSignal", async () => {
    const payload = largeJsonPayload(20_000);
    const gz = await encodeGzipRequestBody(payload);
    assert.equal(gz[0], 0x1f);
    assert.equal(gz[1], 0x8b);
    assert.ok(gz.byteLength < Buffer.byteLength(payload, "utf8") * 0.25, "JSON compresses dramatically");
    assert.equal(gunzipSync(gz).toString("utf8"), payload);

    const ac = new AbortController();
    ac.abort(new DOMException("cancelled", "AbortError"));
    await assert.rejects(() => encodeGzipRequestBody(payload, { signal: ac.signal }), /cancelled|aborted/i);
});

test("eligibility: auto mode targets public cross-border hosts and skips loopback/private/signed/small/encoded", () => {
    assert.equal(isCrossBorderGzipEligibleHost("daily-cloudcode-pa.googleapis.com"), true);
    assert.equal(isCrossBorderGzipEligibleHost("generativelanguage.googleapis.com"), true);
    assert.equal(isCrossBorderGzipEligibleHost("api.anthropic.com"), true);
    assert.equal(isCrossBorderGzipEligibleHost("127.0.0.1"), false);
    assert.equal(isCrossBorderGzipEligibleHost("localhost"), false);
    assert.equal(isCrossBorderGzipEligibleHost("[::1]"), false);
    assert.equal(isCrossBorderGzipEligibleHost("10.0.0.5"), false);
    assert.equal(isCrossBorderGzipEligibleHost("192.168.1.10"), false);
    assert.equal(isCrossBorderGzipEligibleHost("172.16.0.1"), false);
    assert.equal(isCrossBorderGzipEligibleHost("proxy.internal"), false);
    assert.equal(isCrossBorderGzipEligibleHost("dev.local"), false);

    const big = largeJsonPayload(24_000);
    const small = JSON.stringify({ hello: "world" });
    const googleUrl = "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse";

    assert.ok(selectUpstreamGzipPlan(googleUrl, { method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body: big }));
    assert.equal(selectUpstreamGzipPlan(googleUrl, { method: "POST", headers: { "content-type": "application/json" }, body: small }), null);
    assert.equal(selectUpstreamGzipPlan(googleUrl, { method: "GET", headers: { "content-type": "application/json" }, body: big }), null);
    assert.equal(selectUpstreamGzipPlan(googleUrl, { method: "POST", headers: { "content-type": "text/plain" }, body: big }), null);
    assert.equal(selectUpstreamGzipPlan(googleUrl, { method: "POST", headers: { "content-type": "application/json", "content-encoding": "gzip" }, body: big }), null);
    assert.equal(selectUpstreamGzipPlan(googleUrl, { method: "POST", headers: { "content-type": "application/json", "x-sdk-content-sha256": "abc" }, body: big }), null);
    assert.equal(selectUpstreamGzipPlan(googleUrl, { method: "POST", headers: { "content-type": "application/json", authorization: "SDK-HMAC-SHA256 Access=k" }, body: big }), null);
    assert.equal(selectUpstreamGzipPlan("http://127.0.0.1:9999/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: big }), null);

    process.env.BILI_UPSTREAM_GZIP = "on";
    assert.ok(selectUpstreamGzipPlan("http://127.0.0.1:9999/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: big }));
    process.env.BILI_UPSTREAM_GZIP = "off";
    assert.equal(selectUpstreamGzipPlan(googleUrl, { method: "POST", headers: { "content-type": "application/json" }, body: big }), null);
});

test("applyGzipRequestHeaders replaces content-length/content-encoding without mutating caller headers", () => {
    const original = { "Content-Type": "application/json", "Content-Length": "99999", Authorization: "Bearer tok" };
    const next = applyGzipRequestHeaders(original);
    assert.equal(next["content-encoding"], "gzip");
    assert.equal(next["Content-Length"], undefined);
    assert.equal(next["content-length"], undefined);
    assert.equal(next["Content-Type"], "application/json");
    assert.equal(next.Authorization, "Bearer tok");
    assert.equal(original["Content-Length"], "99999", "caller headers object stays immutable");
});

test("auto mode compresses large Google upstream JSON body and skips loopback mock upstream", async () => {
    const payload = largeJsonPayload(24_000);
    let capturedHeaders: Record<string, string> | undefined;
    let capturedBody: Uint8Array | undefined;

    await withFetchTransport(
        async (_url: string, opts: FetchOptions) => {
            capturedHeaders = (opts.headers ?? {}) as Record<string, string>;
            capturedBody = opts.body as Uint8Array;
            return new Response('data: {"ok":true}\n\n', {
                status: 200,
                headers: { "content-type": "text/event-stream" },
            });
        },
        async () => {
            const { response, clearTimer } = await fetchWithTimeout(
                "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
                {
                    method: "POST",
                    headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) },
                    body: payload,
                },
            );
            try {
                assert.equal(response.status, 200);
                assert.equal(await response.text(), 'data: {"ok":true}\n\n');
            } finally {
                clearTimer();
            }
        },
    );

    assert.equal(capturedHeaders?.["content-encoding"], "gzip");
    assert.equal(capturedHeaders?.["content-length"], undefined);
    assert.ok(capturedBody instanceof Uint8Array);
    assert.ok(capturedBody.byteLength < Buffer.byteLength(payload, "utf8") * 0.25);
    assert.equal(gunzipSync(capturedBody).toString("utf8"), payload);

    // Loopback server in auto mode stays uncompressed (no regression on local mocks)
    let localEncoding: string | undefined;
    let localBody = "";
    const srv = await startTestServer((req, body, res) => {
        localEncoding = req.headers["content-encoding"];
        localBody = body.toString("utf8");
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
    });
    try {
        const { response, clearTimer } = await fetchWithTimeout(srv.url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: payload,
        });
        try {
            assert.equal(response.status, 200);
            await response.text();
        } finally {
            clearTimer();
        }
        assert.equal(localEncoding, undefined, "auto mode does not gzip loopback mock upstreams");
        assert.equal(localBody, payload);
    } finally {
        await srv.close();
    }
});

test("incompressible payload does not enlarge wire body", async () => {
    process.env.BILI_UPSTREAM_GZIP = "on";
    const randomBody = Buffer.concat([Buffer.from('{"blob":"'), randomBytes(20_000), Buffer.from('"}')]);
    let seenEncoding: string | undefined;
    let seenBytes = 0;
    const srv = await startTestServer((req, body, res) => {
        seenEncoding = req.headers["content-encoding"];
        seenBytes = body.byteLength;
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
    });
    try {
        const { response, clearTimer } = await fetchWithTimeout(srv.url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: randomBody,
        });
        try {
            assert.equal(response.status, 200);
            await response.text();
        } finally {
            clearTimer();
        }
        assert.equal(seenEncoding, undefined, "incompressible body must not be sent larger via gzip");
        assert.equal(seenBytes, randomBody.byteLength);
    } finally {
        await srv.close();
    }
});

for (const rejectStatus of [415, 501] as const) {
    test(`HTTP ${rejectStatus} triggers transparent uncompressed retry and caches origin negative result`, async () => {
        process.env.BILI_UPSTREAM_GZIP = "on";
        const payload = largeJsonPayload(24_000);
        const seenEncodings: Array<string | undefined> = [];
        const srv = await startTestServer((req, body, res) => {
            seenEncodings.push(req.headers["content-encoding"]);
            if (req.headers["content-encoding"] === "gzip") {
                res.writeHead(rejectStatus, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: { message: "Content-Encoding not supported" } }));
                return;
            }
            assert.equal(body.toString("utf8"), payload);
            res.writeHead(200, { "content-type": "application/json" });
            res.end('{"recovered":true}');
        });
        try {
            // Request 1: gzipped -> rejected -> transparent uncompressed retry -> 200
            const r1 = await fetchWithTimeout(srv.url, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: payload,
            });
            try {
                assert.equal(r1.response.status, 200);
                assert.equal(await r1.response.text(), '{"recovered":true}');
            } finally {
                r1.clearTimer();
            }
            assert.deepEqual(seenEncodings, ["gzip", undefined]);
            assert.equal(isOriginGzipUnsupported(srv.origin), true);

            // Request 2: negative cache skips gzip with zero retry cost
            const r2 = await fetchWithTransportRetry(srv.url, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: payload,
            });
            try {
                assert.equal(r2.response.status, 200);
                assert.equal(await r2.response.text(), '{"recovered":true}');
            } finally {
                r2.clearTimer();
            }
            assert.deepEqual(seenEncodings, ["gzip", undefined, undefined]);
        } finally {
            await srv.close();
        }
    });
}

test("HTTP 400 encoding/parse rejections fall back uncompressed and cache origin; non-encoding 400 passes through verbatim", async () => {
    process.env.BILI_UPSTREAM_GZIP = "on";
    const payload = largeJsonPayload(24_000);

    // 1. Explicit Content-Encoding 400 -> fallback + negative cache
    const seen1: Array<string | undefined> = [];
    const srv1 = await startTestServer((req, body, res) => {
        seen1.push(req.headers["content-encoding"]);
        if (req.headers["content-encoding"] === "gzip") {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "Unsupported Content-Encoding: gzip" } }));
            return;
        }
        assert.equal(body.toString("utf8"), payload);
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":1}');
    });
    try {
        const r = await fetchWithRetry(srv1.url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: payload,
        }, undefined, undefined);
        try {
            assert.equal(r.response.status, 200);
            assert.equal(await r.response.text(), '{"ok":1}');
        } finally {
            r.clearTimer();
        }
        assert.deepEqual(seen1, ["gzip", undefined]);
        assert.equal(isOriginGzipUnsupported(srv1.origin), true);
    } finally {
        await srv1.close();
    }

    // 2. Binary JSON parse error 400 -> fallback + negative cache
    const seen2: Array<string | undefined> = [];
    const srv2 = await startTestServer((req, body, res) => {
        seen2.push(req.headers["content-encoding"]);
        if (req.headers["content-encoding"] === "gzip") {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "Invalid JSON payload received. Unexpected token." } }));
            return;
        }
        assert.equal(body.toString("utf8"), payload);
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":2}');
    });
    try {
        const r = await fetchWithTimeout(srv2.url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: payload,
        });
        try {
            assert.equal(r.response.status, 200);
            assert.equal(await r.response.text(), '{"ok":2}');
        } finally {
            r.clearTimer();
        }
        assert.deepEqual(seen2, ["gzip", undefined]);
        assert.equal(isOriginGzipUnsupported(srv2.origin), true);
    } finally {
        await srv2.close();
    }

    // 3. Context-overflow / schema 400 on gzip-capable upstream -> NO retry, exact 400 body preserved, NOT negatively cached
    const overflowBody = JSON.stringify({ error: { code: 400, message: "Request exceeds context length token limit" } });
    let hits3 = 0;
    const srv3 = await startTestServer((req, body, res) => {
        hits3++;
        assert.equal(req.headers["content-encoding"], "gzip");
        assert.equal(gunzipSync(body).toString("utf8"), payload);
        res.writeHead(400, { "content-type": "application/json", "x-upstream-err": "overflow" });
        res.end(overflowBody);
    });
    try {
        const r = await fetchWithTimeout(srv3.url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: payload,
        });
        try {
            assert.equal(r.response.status, 400);
            assert.equal(r.response.headers.get("x-upstream-err"), "overflow");
            assert.equal(await r.response.text(), overflowBody);
        } finally {
            r.clearTimer();
        }
        assert.equal(hits3, 1, "context-overflow 400 must not trigger uncompressed fallback");
        assert.equal(isOriginGzipUnsupported(srv3.origin), false, "gzip-capable origin must not be negatively cached");
    } finally {
        await srv3.close();
    }

    // 4. Schema 400 ("Invalid JSON payload received. Unknown name") must NOT trigger fallback
    assert.equal(
        classifyGzipRejection(400, 'Invalid JSON payload received. Unknown name "foo" at request: Cannot find field.').shouldFallback,
        false,
    );

    // 5. Large (>64KB) 400 error body streams back completely without truncation or retry
    const bigErrBody = JSON.stringify({ error: { message: "detailed validation failure: " + "x".repeat(80_000) } });
    let hits5 = 0;
    const srv5 = await startTestServer((_req, _body, res) => {
        hits5++;
        res.writeHead(400, { "content-type": "application/json" });
        res.end(bigErrBody);
    });
    try {
        const r = await fetchWithTimeout(srv5.url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: payload,
        });
        try {
            assert.equal(r.response.status, 400);
            assert.equal(await r.response.text(), bigErrBody);
        } finally {
            r.clearTimer();
        }
        assert.equal(hits5, 1);
    } finally {
        await srv5.close();
    }
});

test("HTTP 400 genuinely broken JSON (uncompressed retry also 400) does not poison negative cache", async () => {
    process.env.BILI_UPSTREAM_GZIP = "on";
    const badJson = "{broken json " + "a".repeat(20_000);
    let hits = 0;
    const srv = await startTestServer((_req, _body, res) => {
        hits++;
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Syntax error: unexpected token in JSON" } }));
    });
    try {
        const r = await fetchWithTimeout(srv.url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: badJson,
        });
        try {
            assert.equal(r.response.status, 400);
            assert.match(await r.response.text(), /Syntax error/);
        } finally {
            r.clearTimer();
        }
        assert.equal(hits, 2);
        assert.equal(isOriginGzipUnsupported(srv.origin), false, "non-gzip 400 must not poison negative cache");
    } finally {
        await srv.close();
    }
});

test("negative cache TTL expiry allows re-probing gzip cleanly", async () => {
    process.env.BILI_UPSTREAM_GZIP = "on";
    process.env.BILI_UPSTREAM_GZIP_NEGATIVE_TTL_MS = "40";
    const payload = largeJsonPayload(20_000);
    let acceptGzip = false;
    const seen: Array<string | undefined> = [];
    const srv = await startTestServer((req, body, res) => {
        seen.push(req.headers["content-encoding"]);
        if (req.headers["content-encoding"] === "gzip") {
            if (!acceptGzip) {
                res.writeHead(415);
                res.end("unsupported");
                return;
            }
            assert.equal(gunzipSync(body).toString("utf8"), payload);
        }
        res.writeHead(200);
        res.end("ok");
    });
    try {
        const r1 = await fetchWithTimeout(srv.url, { method: "POST", headers: { "content-type": "application/json" }, body: payload });
        await r1.response.text();
        r1.clearTimer();
        assert.deepEqual(seen, ["gzip", undefined]);

        // Still inside TTL -> skipped gzip
        const r2 = await fetchWithTimeout(srv.url, { method: "POST", headers: { "content-type": "application/json" }, body: payload });
        await r2.response.text();
        r2.clearTimer();
        assert.deepEqual(seen, ["gzip", undefined, undefined]);

        // Wait past TTL -> upstream now supports gzip -> re-probe succeeds
        acceptGzip = true;
        await new Promise((r) => setTimeout(r, 60));
        assert.equal(isOriginGzipUnsupported(srv.origin), false);
        const r3 = await fetchWithTimeout(srv.url, { method: "POST", headers: { "content-type": "application/json" }, body: payload });
        assert.equal(r3.response.status, 200);
        await r3.response.text();
        r3.clearTimer();
        assert.deepEqual(seen, ["gzip", undefined, undefined, "gzip"]);
    } finally {
        await srv.close();
    }
});

test("abort during gzip fallback cancels cleanly with zero timer leaks and logs redact private hosts/secrets (Red Line #3)", async () => {
    const logs: string[] = [];
    setLogCapture((level, msg) => logs.push(`${level} ${msg}`));

    const payload = largeJsonPayload(20_000);
    const secretKey = "sk-liveSecretToken1234567890";
    const privateHost = "secret-relay.corp.example";
    const targetUrl = `https://${privateHost}/v1/chat?key=${secretKey}`;

    let calls = 0;
    await withFetchTransport(
        async (_url, opts) => {
            calls++;
            if (calls === 1) {
                assert.equal((opts.headers as Record<string, string>)["content-encoding"], "gzip");
                return new Response("unsupported encoding", { status: 415 });
            }
            return new Response('{"ok":true}', { status: 200 });
        },
        async () => {
            const r = await fetchWithTimeout(targetUrl, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${secretKey}` },
                body: payload,
            });
            try {
                assert.equal(r.response.status, 200);
                await r.response.text();
            } finally {
                r.clearTimer();
            }
        },
    );

    const joined = logs.join("\n");
    assert.ok(joined.includes("[upstream-gzip]"), "fallback emitted diagnostic log");
    assert.ok(!joined.includes(privateHost), `private host must be masked in logs: ${joined}`);
    assert.ok(!joined.includes(secretKey), `secret key/query must never appear in logs: ${joined}`);

    // Abort mid-415 prevents second send
    _resetUpstreamGzipCacheForTest();
    const ac = new AbortController();
    let abortCalls = 0;
    await withFetchTransport(
        async () => {
            abortCalls++;
            ac.abort(new DOMException("client gone", "AbortError"));
            return new Response("unsupported", { status: 415 });
        },
        async () => {
            await assert.rejects(
                () =>
                    fetchWithTimeout(
                        "https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
                        { method: "POST", headers: { "content-type": "application/json" }, body: payload },
                        undefined,
                        ac.signal,
                    ),
                /client gone|aborted/i,
            );
        },
    );
    assert.equal(abortCalls, 1, "aborted request must not launch uncompressed fallback");

    // Negative cache bounds check
    for (let i = 0; i < 300; i++) markOriginGzipUnsupported(`https://origin-${i}.example.com`, 60_000, 1000);
    assert.equal(isOriginGzipUnsupported("https://origin-299.example.com", 2000), true);
    assert.equal(isOriginGzipUnsupported("https://origin-0.example.com", 2000), false, "negative cache is bounded");
});
