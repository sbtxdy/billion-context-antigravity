import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createCore, defaultConfig, defaultPrompts, type CoreMessage } from "acp-kernel";
import {
    currentContextObservation,
    noteOutboundContextEstimates,
    restoreOutboundContextEstimatesOnAbort,
    settleUsageReport,
    snapshotOutboundContextEstimates,
    withCacheCapture,
} from "../src/cache-ledger.ts";
import { auditCompressedBlock } from "../src/compress-audit.ts";
import { loadOptions } from "../src/config.ts";
import { createGoogleAdapter, runCompressLoop } from "../src/loop/index.ts";
import { startServer } from "../src/server.ts";
import { effectiveTokenCount } from "../src/server/token-estimate.ts";
import { prepareGoogle } from "../src/server/prepare-google.ts";
import { createSession, getSession, usageAnchorCycleStale, type Session } from "../src/session.ts";
import { rmrf } from "./tmp-rm.ts";

const SHUTDOWN_FIXTURE = fileURLToPath(new URL("./fixtures/ac-s4-shutdown-order.mts", import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function sseStreamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
    const enc = new TextEncoder();
    return new ReadableStream<Uint8Array>({
        start(controller) {
            for (const c of chunks) controller.enqueue(enc.encode(c));
            controller.close();
        },
    });
}

function makeLargeRawHistory(count: number, charsPerMsg = 6_000): CoreMessage[] {
    const out: CoreMessage[] = [];
    for (let i = 0; i < count; i++) {
        out.push({
            id: `m${i}`,
            role: i % 2 === 0 ? "user" : "assistant",
            contentType: "text",
            text: `msg-${i} ` + "x".repeat(charsPerMsg),
        });
    }
    return out;
}

test("AC-F1: in-loop Round 2 compress refreshes outbound estimate so post-fold turn never triggers false reportClipped", async () => {
    const cfg = defaultConfig(1_048_576);
    const core = createCore({});
    const session = createSession("ac-f1-round2-refresh");
    session.metadata.lastModel = "gemini-4-neon";

    // Simulate Round 1 sending a large ~1.24M-char pre-fold history before compress runs.
    noteOutboundContextEstimates(session, {
        upperBound: 1_237_136,
        scaledText: 430_000,
        imageTokens: 0,
        calibrated: false,
    });

    // Upstream Round 2 server returns folded usage=40_160 and finishes with text.
    const upstream = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const frame = {
            candidates: [{
                content: { role: "model", parts: [{ text: "done after fold" }] },
                finishReason: "STOP",
            }],
            usageMetadata: { promptTokenCount: 40_160, candidatesTokenCount: 12, cachedContentTokenCount: 25_000 },
        };
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
        res.end();
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const port = (upstream.address() as { port: number }).port;

    try {
        const rawHistory = makeLargeRawHistory(210, 6_000); // ~1.26M chars
        // Register message refs so compress can fold a valid range.
        const initTurn = core.processTurn({ messages: rawHistory, state: session.state, config: cfg, tokenCount: 430_000 });
        session.state = initTurn.state;
        const startRef = session.state.messageRefs.byRaw[rawHistory[2]!.id]!;
        const midRef = session.state.messageRefs.byRaw[rawHistory[120]!.id]!;

        // Round 1 stream emits a compress functionCall + Round 1 usage (434_000).
        const r1Frame = {
            candidates: [{
                content: {
                    role: "model",
                    parts: [{
                        functionCall: {
                            name: "compress",
                            args: { content: `${startRef}–${midRef} Folded range\nFolded summary covering earlier history with key details and decisions.` },
                        },
                    }],
                },
                finishReason: "STOP",
            }],
            usageMetadata: { promptTokenCount: 434_000, candidatesTokenCount: 80, cachedContentTokenCount: 400_000 },
        };
        const r1Stream = sseStreamFromChunks([`data: ${JSON.stringify(r1Frame)}\n\n`]);
        const foldedTail: CoreMessage[] = [
            { id: "summary-1", role: "user", contentType: "text", text: "Folded summary covering earlier history." },
            ...rawHistory.slice(195),
        ];

        const requestBody = {
            contents: [{ role: "user", parts: [{ text: "continue" }] }],
        };

        await withCacheCapture(session, async () => {
            const loop = runCompressLoop(
                r1Stream,
                {
                    core,
                    config: cfg,
                    messages: [...rawHistory],
                    compressMessages: rawHistory,
                    session,
                    log: () => {},
                    upstreamOrigin: `http://127.0.0.1:${port}`,
                    protocol: "google",
                    textProtocol: false,
                    debug: false,
                    refreshFolded: async (currentView) => [...foldedTail, ...currentView.slice(-2)],
                    visibilityMarkers: false,
                },
                requestBody,
                {
                    url: `http://127.0.0.1:${port}/v1internal:streamGenerateContent`,
                    headers: { "content-type": "application/json" },
                    model: "gemini-4-neon",
                },
                createGoogleAdapter(requestBody, undefined, undefined, "gemini-4-neon"),
                "",
            );
            for await (const _chunk of loop) {
                // drain
            }
        });

        // Round 2 refreshed localInputEstimate down to the folded payload (~90K), NOT 1.24M.
        assert.ok(
            (session.stats.localInputEstimate ?? 0) > 0 && (session.stats.localInputEstimate ?? 0) < 250_000,
            `expected Round 2 localInputEstimate to reflect folded payload, got ${session.stats.localInputEstimate}`,
        );
        assert.equal(session.stats.lastInputTokens, 40_160);
        assert.equal(session.stats.lastUsagePayloadUpper, session.stats.localInputEstimate);

        // Next turn resends the full 1.26M raw history before processTurn folds it again.
        // Pre-fix: reportClipped fired (1.24M >= 40_160 * 16) and spiked meter to 1_237_136 (118%).
        // Post-fix: usage anchor 40_160 stays authoritative.
        const verdict = effectiveTokenCount(session, rawHistory, 0);
        assert.equal(verdict.source, "usage", `expected authoritative usage anchor after Round 2 fold, got ${JSON.stringify(verdict)}`);
        assert.equal(verdict.tokens, 40_160);
    } finally {
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }

    // Sub-case (review P1-1): Round 2 retries before any usage settles, then client aborts mid-retry.
    // The second fetchUpstream must NOT overwrite the Round-1 "usage" snapshot with "estimate".
    const sRetry = createSession("ac-f1-round2-retry-abort");
    sRetry.metadata.lastModel = "gemini-4-neon";
    const retryAbort = new AbortController();
    let r2Calls = 0;
    const retryUpstream = http.createServer((_req, res) => {
        r2Calls++;
        if (r2Calls === 1) {
            // First Round 2 attempt invokes acp_status without usageMetadata (triggers Round 3 fetchUpstream)
            res.writeHead(200, { "content-type": "text/event-stream" });
            const statusFrame = {
                candidates: [{
                    content: { role: "model", parts: [{ functionCall: { name: "acp_status", args: {} } }] },
                    finishReason: "STOP",
                }],
            };
            res.write(`data: ${JSON.stringify(statusFrame)}\n\n`);
            res.end();
        } else {
            // Second Round 2 attempt hangs until client aborts
            res.writeHead(200, { "content-type": "text/event-stream" });
            const partial = { candidates: [{ content: { role: "model", parts: [{ text: "wait..." }] } }] };
            res.write(`data: ${JSON.stringify(partial)}\n\n`);
            const t = setTimeout(() => res.end(), 10_000);
            t.unref?.();
            res.on("close", () => clearTimeout(t));
            setTimeout(() => retryAbort.abort(), 40).unref?.();
        }
    });
    retryUpstream.listen(0, "127.0.0.1");
    await once(retryUpstream, "listening");
    const retryPort = (retryUpstream.address() as { port: number }).port;
    try {
        const rawMsgs = makeLargeRawHistory(120, 4_000);
        const turn = core.processTurn({ messages: rawMsgs, state: sRetry.state, config: cfg, tokenCount: 180_000 });
        sRetry.state = turn.state;
        const rStart = sRetry.state.messageRefs.byRaw[rawMsgs[2]!.id]!;
        const rEnd = sRetry.state.messageRefs.byRaw[rawMsgs[65]!.id]!;
        const r1 = {
            candidates: [{
                content: {
                    role: "model",
                    parts: [{
                        functionCall: {
                            name: "compress",
                            args: { content: `${rStart}–${rEnd} Retry fold\nFolded summary covering earlier messages with concrete findings, decisions, and state transitions.` },
                        },
                    }],
                },
                finishReason: "STOP",
            }],
            usageMetadata: { promptTokenCount: 180_000, candidatesTokenCount: 40, cachedContentTokenCount: 150_000 },
        };
        const reqBody = { contents: [{ role: "user", parts: [{ text: "go" }] }] };
        await withCacheCapture(sRetry, async () => {
            const loop = runCompressLoop(
                sseStreamFromChunks([`data: ${JSON.stringify(r1)}\n\n`]),
                {
                    core,
                    config: cfg,
                    messages: [...rawMsgs],
                    compressMessages: rawMsgs,
                    session: sRetry,
                    log: () => {},
                    upstreamOrigin: `http://127.0.0.1:${retryPort}`,
                    protocol: "google",
                    textProtocol: false,
                    debug: false,
                    refreshFolded: async (v) => [...rawMsgs.slice(20), ...v.slice(-2)],
                    visibilityMarkers: false,
                },
                reqBody,
                {
                    url: `http://127.0.0.1:${retryPort}/v1internal:streamGenerateContent`,
                    headers: { "content-type": "application/json" },
                    model: "gemini-4-neon",
                },
                createGoogleAdapter(reqBody, undefined, undefined, "gemini-4-neon"),
                "",
                retryAbort.signal,
            );
            try {
                for await (const _chunk of loop) { /* drain until abort */ }
            } catch {
                // expected AbortError
            }
        });
        assert.ok(r2Calls >= 2, `expected >=2 Round-2 fetchUpstream calls before abort, got ${r2Calls}`);
        assert.equal(sRetry.stats.contextTokensSource, "usage", "abort after Round-2 retry must still restore Round-1 usage snapshot");
        assert.equal(currentContextObservation(sRetry)?.source, "usage");
        assert.equal(currentContextObservation(sRetry)?.tokens, 180_000);
        assert.equal(usageAnchorCycleStale(sRetry.stats), false);
    } finally {
        await new Promise<void>((resolve) => retryUpstream.close(() => resolve()));
    }
});

test("AC-F2: client mid-stream abort preserves prior usage anchor and estimate-grade snip uses post-fold size", async () => {
    // Part A: unit invariants of snapshot/restore on abort vs never-reporting upstream (#4383).
    const sUsage = createSession("ac-f2-unit-usage");
    settleUsageReport(sUsage, { total: 200_000, reportedCached: 180_000, protocol: "google", upstream: "https://daily-cloudcode-pa.googleapis.com" });
    assert.equal(usageAnchorCycleStale(sUsage.stats), false);
    const snap = snapshotOutboundContextEstimates(sUsage);
    noteOutboundContextEstimates(sUsage, { upperBound: 554_096, scaledText: 205_000, imageTokens: 0, calibrated: false });
    assert.equal(usageAnchorCycleStale(sUsage.stats), true);
    assert.equal(restoreOutboundContextEstimatesOnAbort(sUsage, snap), true);
    assert.equal(usageAnchorCycleStale(sUsage.stats), false, "client abort must restore usage freshness");
    assert.equal(sUsage.stats.contextTokens, 200_000);

    // Never-reporting upstream (pre-send source was already "estimate") must NOT be restored to "usage".
    const sNoReport = createSession("ac-f2-unit-noreport");
    noteOutboundContextEstimates(sNoReport, { upperBound: 120_000, scaledText: 60_000, imageTokens: 0, calibrated: false });
    const snapNoReport = snapshotOutboundContextEstimates(sNoReport);
    noteOutboundContextEstimates(sNoReport, { upperBound: 240_000, scaledText: 110_000, imageTokens: 0, calibrated: false });
    assert.equal(restoreOutboundContextEstimatesOnAbort(sNoReport, snapNoReport), false);
    assert.equal(sNoReport.stats.contextTokensSource, "estimate");

    // Part B: live proxy HTTP mid-stream client disconnect preserves usage anchor end-to-end.
    let turnNum = 0;
    const releaseCallbacks: Array<() => void> = [];
    const upstream = http.createServer((req, res) => {
        turnNum++;
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            if (turnNum === 1) {
                const f = {
                    candidates: [{ content: { role: "model", parts: [{ text: "ok-1" }] }, finishReason: "STOP" }],
                    usageMetadata: { promptTokenCount: 200_000, candidatesTokenCount: 5, cachedContentTokenCount: 150_000 },
                };
                res.write(`data: ${JSON.stringify(f)}\n\n`);
                res.end();
            } else {
                const f = {
                    candidates: [{ content: { role: "model", parts: [{ text: "partial..." }] } }],
                };
                res.write(`data: ${JSON.stringify(f)}\n\n`);
                // Hold open until client disconnects (res close, not req close which fires after body end).
                const timer = setTimeout(() => res.end(), 10_000);
                timer.unref?.();
                releaseCallbacks.push(() => { clearTimeout(timer); res.end(); });
                res.on("close", () => { clearTimeout(timer); });
            }
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upPort = (upstream.address() as { port: number }).port;

    const opts = {
        ...loadOptions({}),
        port: 0,
        host: "127.0.0.1",
        upstream: `http://127.0.0.1:${upPort}`,
        modelContextLimit: 1_048_576,
        kernelConfig: defaultConfig(1_048_576),
        log: false,
        logFile: "off",
        autoUpdate: false,
        autoRestartOnUpdate: false,
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    };
    const proxy = await startServer(opts);
    const sid = "ac-f2-midstream-abort-e2e";

    try {
        if (!proxy.listening) await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;
        const payload = JSON.stringify({
            contents: [
                { role: "user", parts: [{ text: "seed context " + "a".repeat(20_000) }] },
                { role: "model", parts: [{ text: "ack" }] },
                { role: "user", parts: [{ text: "next question" }] },
            ],
        });

        // Turn 1 succeeds and establishes usage anchor = 200_000.
        const r1 = await fetch(`http://127.0.0.1:${proxyPort}/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": sid },
            body: payload,
        });
        assert.equal(r1.status, 200);
        await r1.text();
        const sess = getSession(sid) as Session | undefined;
        assert.ok(sess, "session created");
        assert.equal(sess.stats.lastInputTokens, 200_000);
        assert.equal(usageAnchorCycleStale(sess.stats), false);
        const prior = currentContextObservation(sess);
        assert.equal(prior?.source, "usage");

        // Turn 2 disconnects mid-stream right after first SSE bytes arrive.
        await new Promise<void>((resolve, reject) => {
            const req = http.request({
                hostname: "127.0.0.1",
                port: proxyPort,
                method: "POST",
                path: "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
                headers: { "content-type": "application/json", "x-acp-session": sid },
            }, (res) => {
                res.once("data", () => {
                    req.destroy();
                    resolve();
                });
            });
            req.on("error", () => resolve());
            req.end(payload);
            setTimeout(() => reject(new Error("timed out waiting for partial stream chunk")), 5_000).unref?.();
        });
        // Wait briefly for server res.on("close") handler to fire.
        await new Promise((r) => setTimeout(r, 150));

        assert.equal(usageAnchorCycleStale(sess.stats), false, "mid-stream client disconnect must not poison usageAnchorCycleStale");
        assert.equal(sess.stats.contextTokensSource, "usage");
        assert.deepEqual(currentContextObservation(sess), prior, "save must see the original measurement including its generation");
        const nextVerdict = effectiveTokenCount(sess, makeLargeRawHistory(5, 2_000), 0);
        assert.equal(nextVerdict.source, "usage");
        assert.equal(nextVerdict.tokens, 200_000);
    } finally {
        for (const fn of releaseCallbacks) fn();
        proxy.closeAllConnections?.();
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }

    // Part C: prepareGoogle under estimate-grade high char-upper bound (~554K = 53%) on a genuinely
    // small (~12K token) payload must NOT trigger emergency-snip (watermark 44%).
    const core = createCore({});
    const sLow = createSession("ac-f2-low-water-snip");
    sLow.stats.localInputEstimate = 554_096; // inflated 53% char upper bound
    sLow.stats.contextTokens = 554_096;
    sLow.stats.contextTokensSource = "estimate";
    const bpOpts = {
        ...loadOptions({}),
        modelContextLimit: 1_048_576,
        kernelConfig: defaultConfig(1_048_576),
        compress: {
            injectTool: true,
            injectNudge: true,
            ccr: { enabled: true },
            batchPrune: {
                enabled: true,
                emergencySnip: true,
                snipTriggerRatio: 0.44,
                snipTargetRatio: 0.36,
                snipMinToolTokens: 100,
                snipProtectTailMessages: 2,
                idleColdMinutes: 0,
            },
        },
        log: false,
        logFile: "off",
    };
    const bigToolOutput = "ok line ".repeat(600); // ~1200 tok, archivable if snip falsely fires
    const lowBody = JSON.stringify({
        contents: [
            { role: "user", parts: [{ text: "read a file" }] },
            { role: "model", parts: [{ functionCall: { id: "c1", name: "read_file", args: { path: "src/a.ts" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "c1", name: "read_file", response: { output: bigToolOutput } } }] },
            { role: "model", parts: [{ text: "done" }] },
            { role: "user", parts: [{ text: "follow up 1" }] },
            { role: "model", parts: [{ text: "reply 1" }] },
            { role: "user", parts: [{ text: "follow up 2" }] },
        ],
    });
    const fakeReq = {
        url: "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
        method: "POST",
        headers: { "x-acp-session": sLow.id },
    } as unknown as http.IncomingMessage;
    const prep = await prepareGoogle(
        JSON.parse(lowBody),
        bpOpts,
        core,
        defaultConfig(1_048_576),
        defaultPrompts,
        { available: ["compress"], surface: "tool" } as never,
        () => {},
        sLow,
        false,
        1_048_576,
        "gemini-4-neon",
        true,
        false,
        "https://daily-cloudcode-pa.googleapis.com",
        fakeReq,
    );
    assert.ok(prep && !prep.sidePassthrough, "prepared main Google turn");
    const ledger = prep.session.metadata.batchPrune as { commits?: number; lastSnipTurn?: number } | undefined;
    assert.equal(ledger?.lastSnipTurn, undefined, "estimate-grade char bound on ~2% real payload must NOT trigger emergency-snip");
    assert.equal(ledger?.commits ?? 0, 0);
});

test("AC-F3: graceful shutdown closes idle keep-alive sockets promptly and rejects new keep-alive requests with 503 + Connection: close", { timeout: 30_000 }, async () => {
    const startFixture = async () => {
        const root = path.join(tmpdir(), `bili-acf3-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`);
        const cfgDir = path.join(root, "cfg");
        const dataDir = path.join(root, "data");
        const stateDir = path.join(root, "state");
        const cacheDir = path.join(root, "cache");
        const sessionsDir = path.join(root, "sessions");
        for (const d of [cfgDir, dataDir, stateDir, cacheDir, sessionsDir]) mkdirSync(d, { recursive: true });
        const env: NodeJS.ProcessEnv = {
            ...process.env,
            BILI_STATE_DIR: stateDir,
            BILI_SESSIONS_DIR: sessionsDir,
            BILI_STORAGE_UNIFIED: "sqlite",
            XDG_CONFIG_HOME: cfgDir,
            XDG_DATA_HOME: dataDir,
            XDG_STATE_HOME: stateDir,
            XDG_CACHE_HOME: cacheDir,
        };
        delete env.BILI_PARENT_PID;
        delete env.BILLION_CONTEXT_PROXY;
        const child = spawn(process.execPath, ["--import", "tsx", SHUTDOWN_FIXTURE], { env, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        child.stdout!.on("data", (c) => { stdout += String(c); });
        child.stderr!.on("data", (c) => { stderr += String(c); });
        let exitCode: number | null = null;
        let exited = false;
        child.on("exit", (code) => { exitCode = code; exited = true; });
        const deadline = Date.now() + 15_000;
        let port = 0;
        while (!port && Date.now() < deadline) {
            const m = /^READY (\d+)$/m.exec(stdout);
            if (m) port = Number(m[1]);
            else await new Promise((r) => setTimeout(r, 80));
        }
        assert.ok(port > 0, `fixture READY (stderr: ${stderr.slice(-400)})`);
        return { root, child, port, getExited: () => exited, getExitCode: () => exitCode, getStderr: () => stderr };
    };

    // Case 1: Idle HTTP keep-alive socket must be closed immediately on shutdown and proxy exits code 0 in < 4s.
    const f1 = await startFixture();
    const idleAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 60_000, maxSockets: 2 });
    try {
        let healthStatus = 0;
        const bootDeadline = Date.now() + 5_000;
        while (Date.now() < bootDeadline) {
            healthStatus = await new Promise<number>((resolve, reject) => {
                const req = http.get({ hostname: "127.0.0.1", port: f1.port, path: "/__bili/health", agent: idleAgent }, (res) => {
                    res.resume();
                    res.on("end", () => resolve(res.statusCode ?? 0));
                });
                req.on("error", reject);
            });
            if (healthStatus === 200) break;
            await new Promise((r) => setTimeout(r, 50));
        }
        assert.equal(healthStatus, 200);

        const t0 = Date.now();
        const shutRes = await new Promise<{ status: number; connHeader: string | undefined }>((resolve, reject) => {
            const req = http.request({
                hostname: "127.0.0.1",
                port: f1.port,
                method: "POST",
                path: "/__bili/shutdown",
                headers: { connection: "keep-alive" },
            }, (res) => {
                res.resume();
                res.on("end", () => resolve({ status: res.statusCode ?? 0, connHeader: res.headers.connection }));
            });
            req.on("error", reject);
            req.end();
        });
        assert.equal(shutRes.status, 202);
        assert.equal(shutRes.connHeader?.toLowerCase(), "close", "POST /__bili/shutdown must send Connection: close");

        const exitDeadline = Date.now() + 5_000;
        while (!f1.getExited() && Date.now() < exitDeadline) await new Promise((r) => setTimeout(r, 80));
        const elapsed = Date.now() - t0;
        assert.equal(f1.getExited(), true, `proxy with idle keep-alive socket must exit promptly (stderr: ${f1.getStderr().slice(-400)})`);
        assert.equal(f1.getExitCode(), 0);
        assert.ok(elapsed < 4_000, `expected fast idle keep-alive drain (<4s), took ${elapsed}ms`);
    } finally {
        idleAgent.destroy();
        if (!f1.getExited() && f1.child.pid) {
            f1.child.kill("SIGKILL");
            await once(f1.child, "exit").catch(() => {});
        }
        try { rmrf(f1.root); } catch {}
    }

    // Case 2: New HTTP request arriving on an existing socket after shutdown starts gets 503 + Connection: close.
    const f2 = await startFixture();
    let held: net.Socket | null = null;
    try {
        held = new net.Socket();
        held.connect(f2.port, "127.0.0.1");
        await once(held, "connect");

        const shutRes = await fetch(`http://127.0.0.1:${f2.port}/__bili/shutdown`, { method: "POST" });
        assert.equal(shutRes.status, 202);
        await shutRes.text();

        // Send a brand-new HTTP request over the already-open socket after shuttingDown=true.
        const rawResp = await new Promise<string>((resolve, reject) => {
            let buf = "";
            held!.on("data", (c) => {
                buf += c.toString("utf8");
                if (buf.includes("server_shutting_down")) resolve(buf);
            });
            held!.on("error", reject);
            held!.write(`GET /__bili/health HTTP/1.1\r\nHost: 127.0.0.1:${f2.port}\r\nConnection: keep-alive\r\n\r\n`);
            setTimeout(() => reject(new Error(`expected 503 response, got: ${buf}`)), 3_000).unref?.();
        });
        assert.match(rawResp, /^HTTP\/1\.1 503 /m, "post-shutdown request must be rejected with 503");
        assert.match(rawResp, /^connection:\s*close/im, "503 rejection must carry Connection: close");
        assert.match(rawResp, /server_shutting_down/, "503 body names server_shutting_down");

        // Socket should close cleanly and server should exit 0 once that socket finishes.
        const exitDeadline = Date.now() + 5_000;
        while (!f2.getExited() && Date.now() < exitDeadline) await new Promise((r) => setTimeout(r, 80));
        assert.equal(f2.getExited(), true, "proxy exits cleanly after 503 closes the last socket");
        assert.equal(f2.getExitCode(), 0);
    } finally {
        held?.destroy();
        if (!f2.getExited() && f2.child.pid) {
            f2.child.kill("SIGKILL");
            await once(f2.child, "exit").catch(() => {});
        }
        try { rmrf(f2.root); } catch {}
    }
});

test("AC-F4: stop-bili-proxy.ps1 uses monotonic wall-clock Stopwatch for GracefulTimeoutMs", () => {
    const stopPs1 = readFileSync(path.join(REPO_ROOT, "stop-bili-proxy.ps1"), "utf8");
    assert.match(stopPs1, /\[System\.Diagnostics\.Stopwatch\]::StartNew\(\)/, "stop-bili-proxy.ps1 uses wall-clock Stopwatch");
    assert.match(stopPs1, /\$GracefulTimeoutMs\s*=\s*25000/, "default GracefulTimeoutMs is 25000ms (covers 10s drain + first extension)");
    assert.doesNotMatch(stopPs1, /\$waitSteps\s*=/, "step-count loop multiplied by WMI latency is removed");
});

test("AC-F5: compress-audit expands brace-grouped summary paths, rejects ellipsis phantoms, and stays O(N) without missing true omissions", () => {
    const msgs: CoreMessage[] = [
        {
            id: "1",
            role: "tool",
            contentType: "tool-result",
            text: [
                "specs/code/workspace-engine.md",
                "specs/code/apply-edits.md",
                "specs/code/mcp-cli-verify.md",
                "src/audit/query.rs",
                "src/audit/redaction.rs",
                "src/audit/storage.rs",
                "缓存 TTL 为 `...\\ndocs/REPO_MAP.md\\n  54: ok`",
                "\\\\\\\\agyrs-edits\\\\\\\\src\\\\\\\\parse\\\\\\\\validation.rs",
            ].join("\n") + "\n" + "detail ".repeat(1_000),
        },
        {
            id: "2",
            role: "assistant",
            contentType: "text",
            text: [
                "Checked specs/code/mcp-cli-verify.md, src/audit/query.rs, src/audit/redaction.rs, src/audit/storage.rs",
                "and \\\\\\\\agyrs-edits\\\\\\\\src\\\\\\\\parse\\\\\\\\validation.rs.",
            ].join("\n"),
        },
    ];

    // Summary using compact shell-style brace grouping must match every file cleanly.
    const braceSummary = [
        "Session Intent: audited specs & audit crate.",
        "Files Touched:",
        "- `specs/code/{workspace-engine,apply-edits,mcp-cli-verify}.md` verified.",
        "- `src/audit/{query,redaction,storage}.rs` reviewed.",
        "- `src/parse/validation.rs` and `docs/REPO_MAP.md` validated.",
    ].join("\n");

    const okReport = auditCompressedBlock("b1", braceSummary, msgs, {
        config: { enabled: true, mode: "warn", minSourceTokens: 100 },
        sourceTokens: 5_000,
    });
    assert.equal(okReport.findings.filter((f) => f.code === "missing_paths").length, 0, `unexpected findings: ${JSON.stringify(okReport.findings)}`);
    assert.equal(okReport.metrics.retainedPaths, okReport.metrics.sourcePaths);

    // Ensure ellipsis phantom `.../ndocs/REPO_MAP.md` is NEVER reported as a missing path even on a sparse summary.
    const sparseSummary = "Session Intent: completed a generic review of several internal components without naming specific files.";
    const missReport = auditCompressedBlock("b2", sparseSummary, msgs, {
        config: { enabled: true, mode: "warn", minSourceTokens: 100 },
        sourceTokens: 5_000,
    });
    const missFinding = missReport.findings.find((f) => f.code === "missing_paths");
    assert.ok(missFinding, "genuinely sparse summary omitting real paths MUST still trigger missing_paths");
    assert.ok(
        !(missFinding.details ?? []).some((p) => p.includes(".../")),
        `ellipsis phantom must never appear in details: ${JSON.stringify(missFinding.details)}`,
    );

    // Adversarial non-matching long brace inputs (including 100K unclosed `{` + distant `}`)
    // must complete strictly linearly in < 30ms.
    const adversarial = "a".repeat(25_000) + "{not,a,path}".repeat(200) + "src/audit/{query,redaction,storage}.rs";
    const t0 = performance.now();
    const advReport = auditCompressedBlock("b3", adversarial, msgs, {
        config: { enabled: true, mode: "warn", minSourceTokens: 100 },
        sourceTokens: 5_000,
    });
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 100, `adversarial brace scan must stay strictly linear (<100ms), took ${elapsedMs.toFixed(1)}ms`);
    assert.ok(advReport.metrics.retainedPaths >= 3);

    const openFlood = "{".repeat(100_000) + "}";
    const tFlood = performance.now();
    auditCompressedBlock("b4", openFlood, msgs, {
        config: { enabled: true, mode: "warn", minSourceTokens: 100 },
        sourceTokens: 5_000,
    });
    const floodMs = performance.now() - tFlood;
    assert.ok(floodMs < 30, `100K unclosed '{' + '}' must stay O(N) (<30ms), took ${floodMs.toFixed(1)}ms`);

    // Review P1-2: Windows dot-relative paths (`..\tests\app.ts`, `.\node\app.ts`, `src\..\tests\app.ts`)
    // must NOT be mangled into `ests/app.ts` or `ode/app.ts`.
    const relMsgs: CoreMessage[] = [
        {
            id: "r1",
            role: "tool",
            contentType: "tool-result",
            text: "..\\tests\\app.ts\n.\\node\\app.ts\nsrc\\..\\tests\\helper.ts\n" + "x".repeat(4_000),
        },
        {
            id: "r2",
            role: "assistant",
            contentType: "text",
            text: "Updated ..\\tests\\app.ts and .\\node\\app.ts and src\\..\\tests\\helper.ts.",
        },
    ];
    const relSummary = "Updated tests/app.ts, node/app.ts, and tests/helper.ts after refactoring.";
    const relReport = auditCompressedBlock("b5", relSummary, relMsgs, {
        config: { enabled: true, mode: "warn", minSourceTokens: 100 },
        sourceTokens: 5_000,
    });
    assert.equal(
        relReport.findings.filter((f) => f.code === "missing_paths").length,
        0,
        `Windows dot-relative paths must not be truncated: ${JSON.stringify(relReport.findings)}`,
    );
});
