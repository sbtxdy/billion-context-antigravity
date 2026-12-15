import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
    createCore,
    defaultConfig,
    resolvePrompts,
    type Config,
    type CoreMessage,
} from "acp-kernel";
import {
    getCacheLedger,
    noteEmergencyTruncateCommit,
    settleUsageReport,
    withCacheCapture,
} from "../src/cache-ledger.ts";
import { auditCompressedBlock } from "../src/compress-audit.ts";
import { applyCompressSettings } from "../src/compress-settings.ts";
import { loadOptions, parseCompressSettings, type ProxyOptions } from "../src/config.ts";
import { createGoogleAdapter, runCompressLoop } from "../src/loop/index.ts";
import { startServer } from "../src/server.ts";
import { diagTagSummary, effectiveTokenCount } from "../src/server/token-estimate.ts";
import { prepareGoogle } from "../src/server/prepare-google.ts";
import {
    findContestedWriters,
    peerStillContests,
} from "../src/served-markers.ts";
import {
    createSession,
    getSession,
    resetSessionCompression,
    usageAnchorCycleStale,
    type Session,
} from "../src/session.ts";
import { contentStoreOf, storeEffectiveCcr } from "../src/ccr-store.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { rmrf } from "./tmp-rm.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function makeLargeText(tag: string, chars: number): string {
    const unit = `${tag}: payload line with details and metrics 0123456789\n`;
    return unit.repeat(Math.max(1, Math.ceil(chars / unit.length))).slice(0, chars);
}

test("AC-R4-1a: upstream 503 transient error rolls back pre-send estimate so retry keeps usage anchor and skips false emergency-truncate", async () => {
    let callCount = 0;
    const seenBodies: string[] = [];
    const upstream = http.createServer((req, res) => {
        callCount++;
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            seenBodies.push(Buffer.concat(chunks).toString("utf8"));
            if (callCount === 1) {
                res.writeHead(200, { "content-type": "text/event-stream" });
                const frame = {
                    response: {
                        candidates: [{ content: { role: "model", parts: [{ text: "ok-turn-1" }] }, finishReason: "STOP" }],
                        usageMetadata: { promptTokenCount: 180_000, candidatesTokenCount: 16, cachedContentTokenCount: 150_000 },
                    },
                };
                res.write(`data: ${JSON.stringify(frame)}\n\n`);
                res.end();
                return;
            }
            if (callCount === 2) {
                res.writeHead(503, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    error: {
                        code: 503,
                        message: "No capacity available for model gemini-4-neon-xhigh on the server",
                        status: "UNAVAILABLE",
                    },
                }));
                return;
            }
            res.writeHead(200, { "content-type": "text/event-stream" });
            const frame = {
                response: {
                    candidates: [{ content: { role: "model", parts: [{ text: "ok-turn-3-retry" }] }, finishReason: "STOP" }],
                    usageMetadata: { promptTokenCount: 185_000, candidatesTokenCount: 16, cachedContentTokenCount: 150_000 },
                },
            };
            res.write(`data: ${JSON.stringify(frame)}\n\n`);
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upPort = (upstream.address() as { port: number }).port;

    const compress = {
        ...parseCompressSettings({
            maxContextLimit: "40%",
            emergencyThresholdPercent: "46%",
            outputHeadroomMaxPct: 0,
        }),
        injectTool: true,
        injectNudge: true,
    };
    const opts = {
        ...loadOptions({}),
        port: 0,
        host: "127.0.0.1",
        upstream: `http://127.0.0.1:${upPort}`,
        routes: {
            [`http://127.0.0.1:${upPort}`]: {
                models: { "gemini-4-neon-xhigh": { context: 1_048_576, output: 262_144 } },
                compress,
            },
        },
        sessionHeader: "x-acp-session",
        modelContextLimit: 1_048_576,
        kernelConfig: applyCompressSettings(defaultConfig(1_048_576), 1_048_576, compress) as Config,
        compress,
        log: false,
        logFile: "off",
        autoUpdate: false,
        autoRestartOnUpdate: false,
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    } as unknown as ProxyOptions;
    const proxy = await startServer(opts);
    const sid = "ac-r4-1a-503-rollback";

    try {
        if (!proxy.listening) await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;
        const v1Url = `http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`;
        // Large history whose uncalibrated upper-bound estimate exceeds 46% (482K),
        // while real upstream usage is 180K (17%).
        const hugeUserText = makeLargeText("big-context", 650_000);
        const makeBody = (tail: string) => JSON.stringify({
            project: "test-proj",
            model: "gemini-4-neon-xhigh",
            request: {
                sessionId: sid,
                tools: [{ functionDeclarations: [{ name: "read_file", description: "Read a file" }] }],
                contents: [
                    { role: "user", parts: [{ text: hugeUserText }] },
                    { role: "model", parts: [{ text: "ack" }] },
                    { role: "user", parts: [{ text: tail }] },
                ],
            },
        });

        // Turn 1: establishes authoritative usage = 180K (17%).
        const r1 = await fetch(v1Url, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": sid },
            body: makeBody("turn 1 question"),
        });
        assert.equal(r1.status, 200);
        const r1Body = await r1.text();
        const sess = getSession(sid) as Session | undefined;
        assert.ok(sess, "session created");
        assert.equal(
            sess.stats.lastInputTokens,
            180_000,
            `expected 180000 after Turn 1 (stats=${JSON.stringify(sess.stats)}, r1=${r1Body.slice(0, 200)})`,
        );
        assert.equal(usageAnchorCycleStale(sess.stats), false);

        // Turn 2: upstream returns transient capacity 503.
        const r2 = await fetch(v1Url, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": sid },
            body: makeBody("turn 2 retryable question"),
        });
        assert.equal(r2.status, 503);
        await r2.text();

        // Must roll back pre-send estimate immediately — never stuck in "estimate".
        assert.equal(
            usageAnchorCycleStale(sess.stats),
            false,
            `503 must roll back pre-send estimate (got source=${sess.stats.contextTokensSource}, last=${sess.stats.lastInputTokensSource})`,
        );
        assert.equal(sess.stats.contextTokensSource, "usage");
        assert.equal(sess.stats.contextTokens, 180_000);

        // Turn 3: retry succeeds without triggering false emergency-truncate.
        const r3 = await fetch(v1Url, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": sid },
            body: makeBody("turn 2 retryable question"),
        });
        assert.equal(r3.status, 200);
        await r3.text();

        assert.equal(callCount, 3);
        assert.equal(
            seenBodies[2]!.includes("[truncated for context space]"),
            false,
            "Turn 3 retry must NOT fire lossy emergency-truncate after a transient 503",
        );
        assert.equal(sess.state.emergencyTruncateLatch, undefined);
    } finally {
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
});

test("AC-R4-1b: v1internal defaults to zero output headroom (no 25% shrink) and bili-antigravity.json relies on that default", async () => {
    // 1. Verify repository preset omits redundant outputHeadroomMaxPct (v1internal skips 25% shrink by default).
    const presetRaw = readFileSync(path.join(REPO_ROOT, "bili-antigravity.json"), "utf8");
    const preset = JSON.parse(presetRaw) as {
        providers?: Record<string, { compress?: { outputHeadroomMaxPct?: number } }>;
    };
    assert.equal(
        preset.providers?.["https://daily-cloudcode-pa.googleapis.com"]?.compress?.outputHeadroomMaxPct,
        undefined,
        "bili-antigravity.json should omit redundant outputHeadroomMaxPct and rely on v1internal zero-headroom default",
    );

    // 2. Live v1internal request WITHOUT explicit outputHeadroomMaxPct must keep full 1,048,576 window
    //    even when the provider declares output: 262144 for gemini-4-neon-xhigh.
    const upstream = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const frame = {
            response: {
                candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
                usageMetadata: { promptTokenCount: 392_930, candidatesTokenCount: 10, cachedContentTokenCount: 300_000 },
            },
        };
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
        res.end();
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upPort = (upstream.address() as { port: number }).port;

    const opts = {
        ...loadOptions({}),
        port: 0,
        host: "127.0.0.1",
        upstream: `http://127.0.0.1:${upPort}`,
        routes: {
            [`http://127.0.0.1:${upPort}`]: {
                models: { "gemini-4-neon-xhigh": { context: 1_048_576, output: 262_144 } },
            },
        },
        sessionHeader: "x-acp-session",
        modelContextLimit: 1_048_576,
        kernelConfig: defaultConfig(1_048_576),
        log: false,
        logFile: "off",
        autoUpdate: false,
        autoRestartOnUpdate: false,
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    } as unknown as ProxyOptions;
    const proxy = await startServer(opts);
    const sid = "ac-r4-1b-v1internal-no-headroom";

    try {
        if (!proxy.listening) await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;
        const r = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": sid },
            body: JSON.stringify({
                project: "test-proj",
                model: "gemini-4-neon-xhigh",
                request: {
                    sessionId: sid,
                    contents: [{ role: "user", parts: [{ text: "hello v1internal" }] }],
                },
            }),
        });
        assert.equal(r.status, 200);
        await r.text();
        const sess = getSession(sid) as Session | undefined;
        assert.ok(sess, "session created");
        const reservedLimit = sess.metadata.reservedContextLimit ?? 0;
        assert.equal(
            reservedLimit,
            1_048_576,
            `v1internal must preserve full 1,048,576 declared window instead of shrinking 25% to 786,432 (got ${reservedLimit})`,
        );
    } finally {
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
});

test("AC-R4-1c: in-loop Round 2 upstream 503 rolls back pre-send estimate snapshot to Round 1 usage anchor", async () => {
    const cfg = defaultConfig(1_048_576);
    const core = createCore({});
    const session = createSession("ac-r4-1c-loop-503");
    session.metadata.lastModel = "gemini-4-neon-xhigh";

    const upstream = http.createServer((_req, res) => {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: 503, message: "capacity exhausted", status: "UNAVAILABLE" } }));
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const port = (upstream.address() as { port: number }).port;

    try {
        const msgs: CoreMessage[] = [
            { id: "m0", role: "user", contentType: "text", text: makeLargeText("seed", 40_000) },
            { id: "m1", role: "assistant", contentType: "text", text: "ack" },
        ];
        const t = core.processTurn({ messages: msgs, state: session.state, config: cfg, tokenCount: 150_000 });
        session.state = t.state;

        const r1Frame = {
            candidates: [{
                content: { role: "model", parts: [{ functionCall: { id: "c1", name: "acp_status", args: {} } }] },
                finishReason: "STOP",
            }],
            usageMetadata: { promptTokenCount: 150_000, candidatesTokenCount: 20, cachedContentTokenCount: 120_000 },
        };
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(enc.encode(`data: ${JSON.stringify(r1Frame)}\n\n`));
                controller.close();
            },
        });
        const reqBody = { contents: [{ role: "user", parts: [{ text: "check status" }] }] };
        await withCacheCapture(session, async () => {
            const loop = runCompressLoop(
                stream,
                {
                    core,
                    config: cfg,
                    messages: [...msgs],
                    compressMessages: msgs,
                    session,
                    log: () => {},
                    upstreamOrigin: `http://127.0.0.1:${port}`,
                    protocol: "google",
                    textProtocol: false,
                    debug: false,
                    visibilityMarkers: false,
                },
                reqBody,
                { url: `http://127.0.0.1:${port}/v1beta/models/gemini-4-neon-xhigh:streamGenerateContent?alt=sse`, headers: {} },
                createGoogleAdapter(reqBody, undefined, undefined, "gemini-4-neon-xhigh"),
                "sys",
            );
            for await (const _chunk of loop) { /* drain */ }
        });

        assert.equal(usageAnchorCycleStale(session.stats), false, "Round 2 upstream 503 must roll back pre-send estimate");
        assert.equal(session.stats.contextTokensSource, "usage");
        assert.equal(session.stats.contextTokens, 150_000);
        const verdict = effectiveTokenCount(session, msgs, 0);
        assert.equal(verdict.source, "usage");
        assert.equal(verdict.tokens, 150_000);
    } finally {
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }

    // Sub-case (reviewer P2): Round 2 returns 200 SSE that truncates before completion (!sawDone)
    // with no usageMetadata -> must also roll back pre-send estimate to Round 1 usage anchor.
    const sessTrunc = createSession("ac-r4-1c-loop-truncated");
    sessTrunc.metadata.lastModel = "gemini-4-neon-xhigh";
    const truncUpstream = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const partial = { candidates: [{ content: { role: "model", parts: [{ text: "halfway..." }] } }] };
        res.write(`data: ${JSON.stringify(partial)}\n\n`);
        res.end(); // no finishReason / no usage -> !sawDone
    });
    truncUpstream.listen(0, "127.0.0.1");
    await once(truncUpstream, "listening");
    const truncPort = (truncUpstream.address() as { port: number }).port;
    try {
        const msgs: CoreMessage[] = [
            { id: "t0", role: "user", contentType: "text", text: makeLargeText("seed-trunc", 40_000) },
            { id: "t1", role: "assistant", contentType: "text", text: "ack" },
        ];
        const t = core.processTurn({ messages: msgs, state: sessTrunc.state, config: cfg, tokenCount: 160_000 });
        sessTrunc.state = t.state;
        const r1Frame = {
            candidates: [{
                content: { role: "model", parts: [{ functionCall: { id: "c2", name: "acp_status", args: {} } }] },
                finishReason: "STOP",
            }],
            usageMetadata: { promptTokenCount: 160_000, candidatesTokenCount: 20, cachedContentTokenCount: 130_000 },
        };
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(enc.encode(`data: ${JSON.stringify(r1Frame)}\n\n`));
                controller.close();
            },
        });
        const reqBody = { contents: [{ role: "user", parts: [{ text: "check status" }] }] };
        await withCacheCapture(sessTrunc, async () => {
            const loop = runCompressLoop(
                stream,
                {
                    core,
                    config: cfg,
                    messages: [...msgs],
                    compressMessages: msgs,
                    session: sessTrunc,
                    log: () => {},
                    upstreamOrigin: `http://127.0.0.1:${truncPort}`,
                    protocol: "google",
                    textProtocol: false,
                    debug: false,
                    visibilityMarkers: false,
                },
                reqBody,
                { url: `http://127.0.0.1:${truncPort}/v1beta/models/gemini-4-neon-xhigh:streamGenerateContent?alt=sse`, headers: {} },
                createGoogleAdapter(reqBody, undefined, undefined, "gemini-4-neon-xhigh"),
                "sys",
            );
            for await (const _chunk of loop) { /* drain */ }
        });
        assert.equal(usageAnchorCycleStale(sessTrunc.stats), false, "Round 2 !sawDone truncation must roll back pre-send estimate");
        assert.equal(sessTrunc.stats.contextTokensSource, "usage");
        assert.equal(sessTrunc.stats.contextTokens, 160_000);
    } finally {
        await new Promise<void>((resolve) => truncUpstream.close(() => resolve()));
    }
});

test("AC-R4-2: prepareGoogle runs lossless batch-prune emergency-snip (and new CCR) BEFORE lossy emergency-truncate, and attributes fallback clips in cache-ledger", async () => {
    const limit = 100_000;
    const prompts = resolvePrompts({});
    const fakeReq = { headers: {} } as unknown as http.IncomingMessage;

    // Scenario A1: real usage is 48% (>= 46% emergency truncate threshold), with older
    // tool outputs BELOW auto-CCR inline threshold (so processTurn leaves them inline)
    // that lossless batch-prune emergency-snip archives to bring post-snip below 46% -> ZERO lossy truncation!
    const ccrHighInline = { enabled: true, minToolTokens: 50_000 };
    const compressA1 = {
        maxContextLimit: "40%",
        emergencyThresholdPercent: "46%",
        ccr: ccrHighInline,
        batchPrune: {
            enabled: true,
            snipEnabled: true,
            idleColdMinutes: 0,
            snipTriggerRatio: 0.44,
            snipTargetRatio: 0.36,
            snipKeepRecentMessages: 4,
            protectRecentTokens: 1_000,
        },
    };
    const kcfgA1 = applyCompressSettings(defaultConfig(limit), limit, compressA1) as Config;
    kcfgA1.preserveRecentTokens = 1_000;
    const optsA1 = {
        ...loadOptions({}),
        compress: compressA1,
        modelContextLimit: limit,
        kernelConfig: kcfgA1,
    } as unknown as ProxyOptions;

    const sessionA1 = createSession("ac-r4-2-snip-first");
    storeEffectiveCcr(sessionA1, ccrHighInline);
    sessionA1.stats.lastInputTokens = 48_000;
    sessionA1.stats.lastInputTokensSource = "usage";
    sessionA1.stats.contextTokens = 48_000;
    sessionA1.stats.contextTokensSource = "usage";

    const mediumToolOut = makeLargeText("tool-log", 40_000); // ~10K tokens, below 50K auto-CCR, eligible for emergency-snip
    const bodyA1 = {
        contents: [
            { role: "user", parts: [{ text: "start task " + makeLargeText("u0", 6_000) }] },
            { role: "model", parts: [{ functionCall: { id: "call-1", name: "read_file", args: { path: "big1.log" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "call-1", name: "read_file", response: { output: mediumToolOut } } }] },
            { role: "model", parts: [{ functionCall: { id: "call-2", name: "read_file", args: { path: "big2.log" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "call-2", name: "read_file", response: { output: mediumToolOut } } }] },
            { role: "model", parts: [{ text: "analyzed both logs" }] },
            { role: "user", parts: [{ text: "also check this " + makeLargeText("u-big", 30_000) }] },
            { role: "model", parts: [{ text: "ack" }] },
            { role: "user", parts: [{ text: "continue" }] },
        ],
    };

    const logsA1: string[] = [];
    const prepA1 = await prepareGoogle(
        structuredClone(bodyA1),
        optsA1,
        createCore({}),
        kcfgA1,
        prompts,
        {},
        (lvl, msg) => logsA1.push(`[${lvl}] ${msg}`),
        sessionA1,
        false,
        limit,
        "gemini-4-neon-xhigh",
        true,
        false,
        "https://daily-cloudcode-pa.googleapis.com",
        fakeReq,
    );

    const serializedA1 = typeof prepA1.body === "string" ? prepA1.body : JSON.stringify(prepA1.body);
    const bpLedgerA1 = sessionA1.metadata.batchPrune as { committed?: Record<string, { kind: string }> } | undefined;
    assert.ok(
        Object.values(bpLedgerA1?.committed ?? {}).some((e) => e.kind === "emergency-snip"),
        `lossless batch-prune emergency-snip must commit first at 48% usage (ledger=${JSON.stringify(bpLedgerA1)}, logs=${logsA1.join(" | ")})`,
    );
    assert.equal(
        serializedA1.includes("[truncated for context space]"),
        false,
        "lossy emergency-truncate must NOT fire when lossless emergency-snip brings post-snip tokens below 46%",
    );
    assert.equal(sessionA1.state.emergencyTruncateLatch, undefined);

    // Scenario A2: a PRIOR-TURN tool output (present in knownRefsBefore) that newly ages
    // out of the protected tail and gets CCR-offloaded on Turn 2 reduces postSnipTokens so
    // lossy emergency-truncate does not fire when CCR already rescued the turn.
    const ccrLowInline = { enabled: true, minToolTokens: 500 };
    const compressA2 = {
        ...compressA1,
        ccr: ccrLowInline,
    };
    const kcfgA2 = applyCompressSettings(defaultConfig(limit), limit, compressA2) as Config;
    kcfgA2.preserveRecentTokens = 1_000;
    const optsA2 = {
        ...loadOptions({}),
        compress: compressA2,
        modelContextLimit: limit,
        kernelConfig: kcfgA2,
    } as unknown as ProxyOptions;

    const sessionA2 = createSession("ac-r4-2-ccr-rescue");
    // Turn 1: seed history with one prior-turn large tool output sent inline (before CCR
    // archives it) so its message id is registered in knownRefsBefore and billed in Turn 1 usage.
    const priorBigToolOut = makeLargeText("prior-tool-log", 60_000); // ~15K tokens
    const bodyA2Turn1 = {
        contents: [
            { role: "user", parts: [{ text: "start task " + makeLargeText("u0", 6_000) }] },
            { role: "model", parts: [{ functionCall: { id: "call-prior", name: "read_file", args: { path: "prior.log" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "call-prior", name: "read_file", response: { output: priorBigToolOut } } }] },
        ],
    };
    const kcfgA2Prime = applyCompressSettings(defaultConfig(limit), limit, { ccr: { enabled: false } }) as Config;
    storeEffectiveCcr(sessionA2, { enabled: false });
    await prepareGoogle(
        structuredClone(bodyA2Turn1),
        { ...optsA2, compress: { ccr: { enabled: false } } } as unknown as ProxyOptions,
        createCore({}),
        kcfgA2Prime,
        prompts,
        {},
        () => {},
        sessionA2,
        false,
        limit,
        "gemini-4-neon-xhigh",
        true,
        false,
        "https://daily-cloudcode-pa.googleapis.com",
        fakeReq,
    );
    assert.equal(
        Object.keys(contentStoreOf(sessionA2).byRef).length,
        0,
        "Turn 1 tool output stays inline before Turn 2 archives it into CCR",
    );
    storeEffectiveCcr(sessionA2, ccrLowInline);
    // Simulate Turn 1 usage settling at 48% (including that inline prior-turn tool result).
    sessionA2.stats.lastInputTokens = 48_000;
    sessionA2.stats.lastInputTokensSource = "usage";
    sessionA2.stats.contextTokens = 48_000;
    sessionA2.stats.contextTokensSource = "usage";

    // Turn 2: subsequent turns push call-prior past the protected zone; CCR archives it losslessly (~15K saved -> 33K < 46%).
    const bodyA2Turn2 = {
        contents: [
            ...bodyA2Turn1.contents,
            { role: "model", parts: [{ text: "analyzed prior.log" }] },
            { role: "user", parts: [{ text: "also check this " + makeLargeText("u-big", 30_000) }] },
            { role: "model", parts: [{ text: "ack" }] },
            { role: "user", parts: [{ text: "continue" }] },
        ],
    };
    const prepA2 = await prepareGoogle(
        structuredClone(bodyA2Turn2),
        optsA2,
        createCore({}),
        kcfgA2,
        prompts,
        {},
        () => {},
        sessionA2,
        false,
        limit,
        "gemini-4-neon-xhigh",
        true,
        false,
        "https://daily-cloudcode-pa.googleapis.com",
        fakeReq,
    );
    const serializedA2 = typeof prepA2.body === "string" ? prepA2.body : JSON.stringify(prepA2.body);
    assert.ok(serializedA2.includes("acp-stored"), "auto-CCR archived the prior-turn oversized tool outputs losslessly");
    assert.equal(
        serializedA2.includes("[truncated for context space]"),
        false,
        "lossy emergency-truncate must NOT fire after same-turn CCR of prior-turn tool outputs rescued usage below 46%",
    );
    assert.equal(sessionA2.state.emergencyTruncateLatch, undefined);

    // Scenario A3 (reviewer P1): a NEWLY ARRIVED tool output on Turn 2 (absent from prior-turn
    // usage / knownRefsBefore) must NOT be subtracted from the prior-turn 48% usage baseline —
    // otherwise postSnipTokens would drop falsely and skip fallback truncation on an already-high turn.
    const sessionA3 = createSession("ac-r4-2-new-ccr-no-false-deduct");
    storeEffectiveCcr(sessionA3, ccrLowInline);
    const bodyA3Turn1 = {
        contents: [
            { role: "user", parts: [{ text: "start task " + makeLargeText("u0-a3", 30_000) }] },
            { role: "model", parts: [{ text: "ack 1" }] },
        ],
    };
    await prepareGoogle(
        structuredClone(bodyA3Turn1),
        optsA2,
        createCore({}),
        kcfgA2,
        prompts,
        {},
        () => {},
        sessionA3,
        false,
        limit,
        "gemini-4-neon-xhigh",
        true,
        false,
        "https://daily-cloudcode-pa.googleapis.com",
        fakeReq,
    );
    sessionA3.stats.lastInputTokens = 48_000;
    sessionA3.stats.lastInputTokensSource = "usage";
    sessionA3.stats.contextTokens = 48_000;
    sessionA3.stats.contextTokensSource = "usage";

    // Turn 2 adds a brand-new large tool result (pushed outside protected tail by follow-up turns)
    // that CCR immediately offloads; prior-turn baseline 48K did NOT include it, so postSnip stays 48K >= 46%.
    const bodyA3Turn2 = {
        contents: [
            ...bodyA3Turn1.contents,
            { role: "model", parts: [{ functionCall: { id: "new-call-1", name: "bash", args: { cmd: "dump" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "new-call-1", name: "bash", response: { output: makeLargeText("brand-new", 80_000) } } }] },
            { role: "model", parts: [{ text: "ack 2" }] },
            { role: "user", parts: [{ text: "continue 2" }] },
            { role: "model", parts: [{ text: "ack 3" }] },
            { role: "user", parts: [{ text: "continue 3" }] },
        ],
    };
    const prepA3 = await prepareGoogle(
        structuredClone(bodyA3Turn2),
        optsA2,
        createCore({}),
        kcfgA2,
        prompts,
        {},
        () => {},
        sessionA3,
        false,
        limit,
        "gemini-4-neon-xhigh",
        true,
        false,
        "https://daily-cloudcode-pa.googleapis.com",
        fakeReq,
    );
    const serializedA3 = typeof prepA3.body === "string" ? prepA3.body : JSON.stringify(prepA3.body);
    assert.ok(
        serializedA3.includes("[truncated for context space]"),
        "brand-new Turn 2 CCR offload must NOT be subtracted from prior-turn 48K usage baseline",
    );

    // Scenario B: cache-ledger attributes a genuine emergency-truncate seam to `emergency-truncate`
    // (never `uncaused`), and resetSessionCompression clears metadata.emergencyTruncate.
    const sessionB = createSession("ac-r4-2-ledger-attribution");
    settleUsageReport(sessionB, {
        total: 100_000,
        reportedCached: 90_000,
        output: 100,
        protocol: "google",
        upstream: "https://daily-cloudcode-pa.googleapis.com",
    });
    noteEmergencyTruncateCommit(sessionB, 2, Date.now() + 1);
    settleUsageReport(sessionB, {
        total: 95_000,
        reportedCached: 20_000,
        output: 100,
        protocol: "google",
        upstream: "https://daily-cloudcode-pa.googleapis.com",
    });
    const ledB = getCacheLedger(sessionB);
    const sample2 = ledB.lines[ledB.lines.length - 1];
    assert.ok(sample2, "second cache sample recorded");
    assert.equal(sample2.prov, "emergency-truncate", `seam must attribute to emergency-truncate, got ${sample2.prov}`);
    assert.equal(ledB.agg.emergencyTruncateSeams, 1, "agg records emergencyTruncateSeams=1");
    assert.equal(ledB.agg.seamSuspects, 0, "emergency-truncate must not inflate unexplained seamSuspects");
    assert.ok(sessionB.metadata.emergencyTruncate, "metadata.emergencyTruncate recorded");

    resetSessionCompression(sessionB);
    assert.equal(sessionB.metadata.emergencyTruncate, undefined, "resetSessionCompression clears emergencyTruncate counter");
});

test("AC-R4-3: same-origin dead-PID predecessor suppresses false [split-brain] while different-origin dead-PID & live-PID still alert", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-r4-split-"));
    try {
        const now = Date.now();
        const deadPid = 999_999_991;
        const sid = "sess-handover";

        // Case 1: Same-origin dead predecessor (force-killed before writing stoppedAt), file mtime fresh (<30s).
        writeFileSync(
            path.join(dir, "old-same-origin.json"),
            JSON.stringify({
                v: 1,
                instanceId: "old-same-origin",
                pid: deadPid,
                origin: "http://127.0.0.1:8787",
                version: "0.1.218",
                startedAt: now - 60_000,
                updatedAt: now - 5_000,
                servedAt: { [sid]: now - 5_000 },
            }),
        );

        const sameOriginContests = findContestedWriters(dir, "new-inst", sid, now, "http://127.0.0.1:8787");
        assert.equal(sameOriginContests.length, 0, "same-origin dead-PID predecessor must not trigger false split-brain");
        assert.equal(
            peerStillContests(dir, "new-inst", "old-same-origin", sid, now, "http://127.0.0.1:8787"),
            false,
            "peerStillContests agrees same-origin dead-PID no longer contests",
        );

        // Case 2: Different-origin dead peer within 30s freshness grace MUST still contest.
        writeFileSync(
            path.join(dir, "other-port-dead.json"),
            JSON.stringify({
                v: 1,
                instanceId: "other-port-dead",
                pid: deadPid,
                origin: "http://127.0.0.1:18802",
                version: "0.1.218",
                startedAt: now - 60_000,
                updatedAt: now - 5_000,
                servedAt: { [sid]: now - 5_000 },
            }),
        );
        const diffOriginContests = findContestedWriters(dir, "new-inst", sid, now, "http://127.0.0.1:8787");
        assert.equal(diffOriginContests.length, 1, "different-origin dead peer inside 30s freshness grace must still contest");
        assert.equal(diffOriginContests[0]!.instanceId, "other-port-dead");
        assert.equal(
            peerStillContests(dir, "new-inst", "other-port-dead", sid, now, "http://127.0.0.1:8787"),
            true,
        );

        // Case 3: Same-origin LIVE peer (using our own live pid with current startedAt) MUST still contest.
        writeFileSync(
            path.join(dir, "live-twin.json"),
            JSON.stringify({
                v: 1,
                instanceId: "live-twin",
                pid: process.pid,
                origin: "http://127.0.0.1:8787",
                version: "0.1.218",
                startedAt: now,
                updatedAt: now - 1_000,
                servedAt: { [sid]: now - 1_000 },
            }),
        );
        const liveContests = findContestedWriters(dir, "new-inst", sid, now, "http://127.0.0.1:8787");
        assert.ok(liveContests.some((p) => p.instanceId === "live-twin"), "live peer on same origin must still trigger split-brain");
    } finally {
        rmrf(dir);
    }
});

test("AC-R4-4: compactStorage and compactStorageAsync delete discontinued eg_debug rows in batches while keeping table schema & session data intact", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-r4-egdebug-"));
    mkdirSync(dir, { recursive: true });
    const dbPath = path.join(dir, "index.db");
    const store = UnifiedStore.open(dbPath);
    try {
        // 1. Fresh DB without eg_debug table works cleanly.
        const emptyRes = store.compactStorage({ vacuum: "none" });
        assert.equal(emptyRes.egDebugDeleted, 0);

        // 2. Seed a real session + legacy eg_debug table matching production DDL.
        const msgContent = JSON.stringify({ id: "u1", role: "user", contentType: "text", text: "important message" });
        store.ingestSession({
            session: {
                sessionId: "sess-keep",
                createdAt: 1000,
                updatedAt: 2000,
                nextBlockId: 1,
                nextRunId: 1,
                metaJson: "{}",
                statsJson: JSON.stringify({ requests: 1 }),
                metadataJson: JSON.stringify({ title: "keep me" }),
                kstateJson: JSON.stringify({ blocks: [] }),
                tailJson: "{}",
                ccrJson: null,
                orphansJson: null,
            },
            messages: [
                {
                    seq: 0,
                    msgId: "u1",
                    ref: "m00001",
                    refNum: 1,
                    role: "user",
                    kind: "text",
                    content: msgContent,
                },
            ],
            blocks: [],
            deadRefs: [],
            refs: [],
            ccrEntries: [],
            orphansJson: null,
        });

        const seedEgDebug = (count: number, createTable = false) => {
            const raw = new DatabaseSync(dbPath);
            try {
                if (createTable) {
                    raw.exec(`
                        CREATE TABLE eg_debug (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            session_id TEXT NOT NULL,
                            ts INTEGER NOT NULL,
                            url TEXT,
                            status INTEGER,
                            inc_headers TEXT,
                            out_headers TEXT,
                            resp_headers TEXT,
                            ids TEXT
                        );
                    `);
                }
                const insert = raw.prepare(
                    "INSERT INTO eg_debug (session_id, ts, url, status, inc_headers, out_headers, resp_headers, ids) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                );
                const bigBlob = "x".repeat(512);
                raw.exec("BEGIN");
                for (let i = 0; i < count; i++) {
                    insert.run("sess-old", 1000 + i, "https://example.invalid", 200, bigBlob, bigBlob, bigBlob, "id");
                }
                raw.exec("COMMIT");
            } finally {
                raw.close();
            }
        };

        seedEgDebug(1200, true);

        // Async compact with small batchSize forces multiple event-loop-yielding batches.
        const asyncRes = await store.compactStorageAsync({ batchSize: 50, vacuum: "full" });
        assert.equal(asyncRes.egDebugDeleted, 1200, "all 1200 legacy eg_debug rows deleted across batches");
        assert.equal(asyncRes.vacuumed, "full", "eg_debug deletion triggers requested VACUUM");

        const checkDb = new DatabaseSync(dbPath, { readOnly: true });
        try {
            const remaining = checkDb.prepare("SELECT COUNT(*) AS n FROM eg_debug").get() as { n: number };
            assert.equal(remaining.n, 0, "eg_debug table is empty after compact");

            const tableStillExists = checkDb
                .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='eg_debug'")
                .get() as { name?: string } | undefined;
            assert.equal(tableStillExists?.name, "eg_debug", "eg_debug schema must be preserved (no DROP TABLE)");
        } finally {
            checkDb.close();
        }

        // Sync compact also works cleanly on another seeded batch.
        seedEgDebug(300, false);
        const syncRes = store.compactStorage({ batchSize: 20, vacuum: "incremental" });
        assert.equal(syncRes.egDebugDeleted, 300);
        assert.equal(syncRes.vacuumed, "incremental");

        // Legacy discontinued egress_usage table is also reclaimed in batches without dropping schema.
        const seedEgressUsage = (rows: number, createTable: boolean) => {
            const raw = new DatabaseSync(dbPath);
            try {
                if (createTable) {
                    raw.exec(`
                        CREATE TABLE IF NOT EXISTS egress_usage (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            session_id TEXT NOT NULL,
                            ts INTEGER NOT NULL,
                            payload TEXT NOT NULL
                        )
                    `);
                }
                const ins = raw.prepare("INSERT INTO egress_usage (session_id, ts, payload) VALUES (?, ?, ?)");
                raw.exec("BEGIN");
                for (let i = 0; i < rows; i++) {
                    ins.run("sess-keep", 1_700_000_000_000 + i, `{"tokens":${i}}`);
                }
                raw.exec("COMMIT");
            } finally {
                raw.close();
            }
        };
        seedEgressUsage(650, true);
        const euAsync = await store.compactStorageAsync({ batchSize: 50, vacuum: "full" });
        assert.equal(euAsync.egressUsageDeleted, 650, "all 650 legacy egress_usage rows deleted across batches");
        assert.equal(euAsync.vacuumed, "full", "egress_usage deletion triggers requested VACUUM");
        seedEgressUsage(120, false);
        const euSync = store.compactStorage({ batchSize: 20, vacuum: "incremental" });
        assert.equal(euSync.egressUsageDeleted, 120);
        const euCheck = new DatabaseSync(dbPath, { readOnly: true });
        try {
            const rem = euCheck.prepare("SELECT COUNT(*) AS n FROM egress_usage").get() as { n: number };
            assert.equal(rem.n, 0, "egress_usage table is empty after compact");
            const tbl = euCheck
                .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='egress_usage'")
                .get() as { name?: string } | undefined;
            assert.equal(tbl?.name, "egress_usage", "egress_usage schema must be preserved (no DROP TABLE)");
        } finally {
            euCheck.close();
        }

        // Verify live session data is 100% untouched.
        const loadedMsgs = store.messageContentByMsgIds("sess-keep", ["u1"]);
        assert.equal(loadedMsgs.length, 1, "live session message preserved intact");
        assert.equal(loadedMsgs[0]!.content, msgContent);
    } finally {
        store.close();
        rmrf(dir);
    }
});

test("AC-R4-5: compress-audit excludes ../ relative import specifiers and prefers more recent paths on score ties", () => {
    const padding = "context details and verification logs ".repeat(80); // >= minSourceTokens (500 tok)
    const msgs: CoreMessage[] = [
        {
            id: "1",
            role: "tool",
            contentType: "tool-result",
            text: [
                'import { x } from "../paths.mjs";',
                'import { y } from "../../src/config.ts";',
                'import { z } from "../src/server.ts";',
                "aaa/early-file-1.ts",
                "aaa/early-file-2.ts",
                "aaa/early-file-3.ts",
                "aaa/early-file-4.ts",
                "aaa/early-file-5.ts",
                "aaa/early-file-6.ts",
                "aaa/early-file-7.ts",
                "aaa/early-file-8.ts",
                padding,
            ].join("\n"),
        },
        {
            id: "2",
            role: "assistant",
            contentType: "text",
            text: 'Checked imports "../paths.mjs" and "../src/config.ts", then edited src/server/relay.ts and src/served-markers.ts.',
        },
    ];

    // Summary names the concrete edited repo files, never mentioning `../paths.mjs` etc.
    const report = auditCompressedBlock(
        "b-rel",
        "Edited src/server/relay.ts and src/served-markers.ts to fix retry rollback and handover checks.",
        msgs,
        { config: { enabled: true } },
    );
    const missing = report.findings.find((f) => f.code === "missing_paths");
    const details = missing?.details ?? [];
    assert.ok(details.length > 0, "expected aaa/* missing paths to be reported while excluding ../ relative imports");
    for (const d of details) {
        assert.ok(!d.includes("../"), `relative import specifier must never appear in missing_paths (got ${d})`);
    }

    // Because src/server/relay.ts & src/served-markers.ts appeared later (msgIdx=1) than the 8
    // early `aaa/*` paths (msgIdx=0) with the same score=2, they must rank into Top-8 and NOT
    // be crowded out by lexicographically earlier `aaa/*` paths.
    const reportOmittedRecent = auditCompressedBlock(
        "b-tie",
        "Summarized work without mentioning concrete files.",
        msgs,
        { config: { enabled: true } },
    );
    const omittedDetails = reportOmittedRecent.findings.find((f) => f.code === "missing_paths")?.details ?? [];
    assert.ok(
        omittedDetails.includes("src/server/relay.ts") && omittedDetails.includes("src/served-markers.ts"),
        `more recent tied paths must outrank earlier lexicographic ties (got ${JSON.stringify(omittedDetails)})`,
    );
});

test("AC-R4-6: diagTagSummary only counts real leading <acp ...>mNNNNN</acp> proxy tags, ignoring literal text inside tool results", () => {
    const msgs: CoreMessage[] = [
        {
            id: "u1",
            role: "user",
            contentType: "text",
            text: '<acp tokens="1.2K" type="text">m00001</acp>\nPlease inspect bili.log',
        },
        {
            id: "u2",
            role: "user",
            contentType: "text",
            text: '[image]<acp tokens="800" type="image">m00002</acp>',
        },
        {
            id: "t1",
            role: "tool",
            contentType: "tool-result",
            toolName: "read_file",
            text: 'Line 120: proxy logged <acp tokens="2.1K" type="tool:bash">m00175</acp> inside audit output',
        },
        {
            id: "t2",
            role: "tool",
            contentType: "tool-result",
            toolName: "read_file",
            text: '   <acp tokens="bad">not-a-ref</acp>\nstill just source code',
        },
        {
            id: "a1",
            role: "assistant",
            contentType: "text",
            text: 'Remember never to echo <acp tokens="1K" type="text">m00001</acp> verbatim.',
        },
    ];

    const summary = diagTagSummary(msgs, "sess-tag", "text-only");
    assert.match(summary, /2 text tagged, 0 tool tagged/, `expected 2 text tagged and 0 tool tagged, got: ${summary}`);

    // Genuine proxy-tagged tool-result at start of text IS still counted.
    const taggedTool: CoreMessage[] = [
        {
            id: "t-real",
            role: "tool",
            contentType: "tool-result",
            toolName: "read_file",
            text: '<acp tokens="3.4K" type="tool:read_file">m00009</acp>\nfile contents',
        },
    ];
    assert.match(diagTagSummary(taggedTool, "sess-tag-2", "all"), /0 text tagged, 1 tool tagged/);
});
