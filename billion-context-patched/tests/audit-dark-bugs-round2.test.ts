import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { createInitialState, defaultConfig, type CompressionState, type CoreMessage } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import {
    SessionStore,
    _resetStoreForTest,
    _setStoreForTest,
    relPathFor,
} from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import {
    _resetSessionsForTest,
    _sessionsSizeForTest,
    getSession,
    markDirty,
    peekSession,
    snapshotMessages,
    withSessionLock,
    type Session,
} from "../src/session.ts";
import { gcSessionFiles } from "../src/session-gc.ts";
import { executeReadOriginalImage } from "../src/image-rescale.ts";
import { startServer } from "../src/server.ts";
import { stripKernelSummaries } from "../src/server/token-estimate.ts";
import { pipeThrough } from "../src/server/stream-io.ts";
import { createGoogleAdapter, type ParsedStreamEvent } from "../src/loop/index.ts";
import { handleConfigPut } from "../src/web/api.ts";
import type { ProxyOptions } from "../src/config.ts";
import { rmrf } from "./tmp-rm.ts";

function makeBaseOpts(port: number): ProxyOptions {
    return {
        port,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1:1",
        routes: {},
        proxy: "",
        proxyMode: "direct",
        proxySource: "direct",
        modelContextLimit: 400_000,
        kernelConfig: defaultConfig(400_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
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
    };
}

function adminReq(
    port: number,
    method: string,
    reqPath: string,
    body?: unknown,
): Promise<{ status: number; body: string; json: Record<string, unknown> }> {
    const { promise, resolve, reject } = Promise.withResolvers<{ status: number; body: string; json: Record<string, unknown> }>();
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
        {
            host: "127.0.0.1",
            port,
            method,
            path: reqPath,
            headers: {
                host: `127.0.0.1:${port}`,
                ...(payload !== undefined ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) } : {}),
            },
        },
        (res) => {
            let text = "";
            res.on("data", (c: Buffer) => { text += c.toString("utf8"); });
            res.on("end", () => {
                let parsed: Record<string, unknown> = {};
                try { parsed = JSON.parse(text) as Record<string, unknown>; } catch { /* leave empty */ }
                resolve({ status: res.statusCode ?? 0, body: text, json: parsed });
            });
        },
    );
    req.once("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
    return promise;
}

// ---------------------------------------------------------------------------
// S1: pure-sqlite (writerOff) must propagate shadow.record failure and block eviction
// ---------------------------------------------------------------------------

test("S1: writerOff scheduleSave, writeNow, flushSync fail safely when shadow.record returns false and protect evictOldest", async () => {
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_STORAGE_JSON_WRITER = "off";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-r2-s1-"));
    try {
        _resetSessionsForTest(1);
        const store = new SessionStore({ dir, debounceMs: 15, enabled: true });
        _setStoreForTest(store);
        const anyStore = store as unknown as {
            shadow: { record: (...args: unknown[]) => boolean };
            lastSaveLanded: Map<string, boolean>;
            durableRevision: Map<string, number>;
        };

        const s = getSession("s-s1-a", { protocol: "google", upstreamOrigin: "http://127.0.0.1:8199" });
        snapshotMessages(s, [{ id: "m1", role: "user", contentType: "text", text: "important message" } as CoreMessage]);
        s.revisionEpoch = 5;
        markDirty(s);
        s.lastSeen = 1;

        const origRecord = anyStore.shadow.record.bind(anyStore.shadow);
        anyStore.shadow.record = () => false;

        // 1. writeNow must reject cleanly and set lastSaveLanded = false without noteDurable
        await assert.rejects(() => store.writeNow(s), /unified shadow\.record failed/);
        assert.equal(anyStore.lastSaveLanded.get(s.id), false, "writeNow must record lastSaveLanded=false");
        assert.equal(anyStore.durableRevision.get(s.id), undefined, "writeNow failure must not mark revision durable");

        // 2. scheduleSave must also record lastSaveLanded = false when shadow.record fails
        store.scheduleSave(s);
        await new Promise((r) => setTimeout(r, 60));
        assert.equal(anyStore.lastSaveLanded.get(s.id), false, "scheduleSave must record lastSaveLanded=false");
        assert.equal(anyStore.durableRevision.get(s.id), undefined, "scheduleSave failure must not mark revision durable");

        // 3. flushSync returns false and evictOldest refuses to delete s when a second session enters (MAX_SESSIONS=1)
        const syncOk = store.flushSync(s);
        assert.equal(syncOk, false, "flushSync must return false when shadow.record fails in writerOff mode");
        assert.equal(anyStore.lastSaveLanded.get(s.id), false);

        assert.throws(
            () => getSession("s-s1-b", { protocol: "google", upstreamOrigin: "http://127.0.0.1:8199" }),
            /failed saves prevent safe eviction/,
            "makeResidentRoom must refuse admission rather than evicting s-s1-a whose save failed",
        );
        assert.ok(peekSession("s-s1-a") !== undefined, "evictOldest must NOT evict session whose flushSync returned false");
        assert.equal(_sessionsSizeForTest(), 1);

        // 4. Restore shadow.record and confirm shadow (dual-write) keeps JSON fallback working if shadow.record fails
        anyStore.shadow.record = origRecord;
        assert.equal(store.flushSync(s), true, "flushSync succeeds once shadow.record recovers");

        process.env.BILI_STORAGE_JSON_WRITER = "on";
        const dualStore = new SessionStore({ dir, debounceMs: 15, enabled: true });
        _setStoreForTest(dualStore);
        (dualStore as unknown as { shadow: { record: () => boolean } }).shadow.record = () => false;
        s.revisionEpoch = 6;
        markDirty(s);
        assert.equal(dualStore.flushSync(s), true, "dual-write mode still lands JSON durability when shadow.record returns false");
        dualStore.cancelAll();
        dualStore.closeQuietly();

        store.cancelAll();
        store.closeQuietly();
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
        rmrf(dir);
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevWriter;
    }
});

// ---------------------------------------------------------------------------
// S2: GC Loop 1 cross-checks SQLite state before deleting sessions in writerOff mode
// ---------------------------------------------------------------------------

test("S2: GC Loop 1 preserves live/compressed SQLite session despite stale aged legacy .json in writerOff mode", async () => {
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_STORAGE_JSON_WRITER = "off";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-r2-s2-"));
    try {
        _resetSessionsForTest();
        const store = new SessionStore({ dir, debounceMs: 60_000, enabled: true });
        _setStoreForTest(store);
        const now = Date.now();
        const oldMs = now - 30 * 86_400_000;

        // Live session in SQLite WITH a compressed block
        const liveState = createInitialState();
        liveState.blocks.push({
            blockId: "b1",
            runId: "r1",
            tier: 1,
            active: true,
            topic: "active",
            summary: "live compressed block",
            directMessageIds: ["m1"],
            effectiveMessageIds: ["m1"],
            directBlockIds: [],
            compressedTokens: 500,
            generation: "young",
            survivedCount: 1,
            createdAt: now,
        });
        const liveSession = getSession("s-live-sqlite", { protocol: "google", upstreamOrigin: "https://example.test" });
        liveSession.state = liveState;
        snapshotMessages(liveSession, [{ id: "m1", role: "user", contentType: "text", text: "live payload" } as CoreMessage]);
        assert.equal(store.flushSync(liveSession), true);

        // Stale legacy .json file on disk (30 days old, 0 blocks) matching the same session
        const staleFile = path.join(dir, relPathFor("s-live-sqlite", "google", "https://example.test"));
        fs.mkdirSync(path.dirname(staleFile), { recursive: true });
        fs.writeFileSync(staleFile, JSON.stringify({
            version: 2,
            id: "s-live-sqlite",
            savedAt: oldMs,
            state: createInitialState(),
            stats: {},
            metadata: {},
            messages: [],
        }));
        fs.utimesSync(staleFile, new Date(oldMs), new Date(oldMs));

        // Expired blockless session in SQLite (30 days old) with no active resident state
        const expiredSession = getSession("s-expired-sqlite", { protocol: "google", upstreamOrigin: "https://example.test" });
        snapshotMessages(expiredSession, [{ id: "m9", role: "user", contentType: "text", text: "old payload" } as CoreMessage]);
        assert.equal(store.flushSync(expiredSession), true);
        const shadowDb = (store as unknown as { shadow: { sync: { db: { prepare: (s: string) => { run: (...a: unknown[]) => void } } } } }).shadow.sync.db;
        shadowDb.prepare("UPDATE sessions SET updated_at = ? WHERE session_id = ?").run(oldMs, "s-expired-sqlite");

        // Evict both from memory so resident check does not mask Loop 1/Loop 3
        _resetSessionsForTest();

        const gcRes = await gcSessionFiles({ dir, store, now, forceEnabled: true, maxAgeDays: 7 });
        assert.equal(fs.existsSync(staleFile), false, "stale legacy .json copy should be pruned in writerOff mode");
        assert.equal(gcRes.removed, 1, "one expired SQLite session collected (s-expired-sqlite)");
        assert.ok(gcRes.kept >= 1, "live compressed SQLite session kept after stale .json prune");
        const gcLookup = store as unknown as { unifiedGetGcCandidate: (id: string) => unknown };
        assert.ok(gcLookup.unifiedGetGcCandidate("s-live-sqlite") !== null, "live compressed SQLite session must NOT be deleted by stale legacy .json");
        assert.equal(gcLookup.unifiedGetGcCandidate("s-expired-sqlite"), null, "genuinely expired blockless SQLite session must still be collected");

        store.cancelAll();
        store.closeQuietly();
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
        rmrf(dir);
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevWriter;
    }
});

// ---------------------------------------------------------------------------
// S3: maybeRestampToLedger migrates incomingImageIndex & executeReadOriginalImage redirects
// ---------------------------------------------------------------------------

test("S3: maybeRestampToLedger remaps incomingImageIndex and executeReadOriginalImage follows restampSuperseded", async () => {
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_STORAGE_JSON_WRITER = "off";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-r2-s3-"));
    try {
        _resetSessionsForTest();
        const store = new SessionStore({ dir, debounceMs: 60_000, enabled: true });
        _setStoreForTest(store);

        const imgPath = path.join(dir, "orig.png");
        const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1]);
        fs.writeFileSync(imgPath, pngBytes);

        const session = getSession("s-s3-img", { protocol: "google", upstreamOrigin: "https://example.test" });
        // Populate misaligned ref m00001 -> raw_1, while raw_1 sits at seq=4 in SQLite (new ref m00005)
        session.state = {
            ...createInitialState(),
            messageRefs: { byRaw: { raw_1: "m00001" }, byRef: { m00001: "raw_1" } },
        };
        session.incomingImageIndex = new Map([
            ["m00001", [{ mediaType: "image/png", bytes: pngBytes.length, width: 10, height: 10, path: imgPath }]],
        ]);

        const anyStore = store as unknown as {
            unifiedSeqByRaw: (sid: string) => Map<string, number> | null;
            maybeRestampToLedger: (s: Session) => void;
        };
        anyStore.unifiedSeqByRaw = () => new Map([["raw_1", 4]]);

        anyStore.maybeRestampToLedger(session);
        assert.equal(session.state.messageRefs.byRaw.raw_1, "m00005");
        assert.equal(session.incomingImageIndex?.has("m00001"), false, "old ref removed from incomingImageIndex");
        assert.ok(session.incomingImageIndex?.get("m00005")?.length === 1, "image index migrated to m00005");
        assert.equal(session.restampSuperseded?.get("m00001"), "raw_1");

        // Now ask executeReadOriginalImage for the superseded ref m00001
        const res = await executeReadOriginalImage({ ref: "m00001" }, session, () => {});
        assert.equal(res.outcome, "success", `expected redirect hit, got: ${res.text}`);
        assert.ok(res.text.includes("[Note: #m00001 -> #m00005 after ledger alignment]"), "redirect note surfaced");
        assert.equal(res.image?.base64, pngBytes.toString("base64"));

        store.cancelAll();
        store.closeQuietly();
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
        rmrf(dir);
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevWriter;
    }
});

// ---------------------------------------------------------------------------
// K1-host: stripKernelSummaries keeps acp_summary_bN when compressCallId is a retired stub
// ---------------------------------------------------------------------------

test("K1-host: stripKernelSummaries preserves acp_summary_bN when compressCallId stub was retired", () => {
    const state = createInitialState();
    state.blocks.push(
        {
            blockId: "b1",
            runId: "r1",
            tier: 1,
            active: true,
            compressCallId: "cmp_old",
            topic: "old",
            summary: "summary b1",
            directMessageIds: ["m1"],
            effectiveMessageIds: ["m1"],
            directBlockIds: [],
            compressedTokens: 200,
            generation: "young",
            survivedCount: 0,
            createdAt: 1,
        },
        {
            blockId: "b2",
            runId: "r2",
            tier: 1,
            active: true,
            compressCallId: "cmp_live",
            topic: "live",
            summary: "summary b2",
            directMessageIds: ["m2"],
            effectiveMessageIds: ["m2"],
            directBlockIds: [],
            compressedTokens: 200,
            generation: "young",
            survivedCount: 0,
            createdAt: 2,
        },
    );
    const messages: BiliMessage[] = [
        { id: "acp_summary_b1", role: "system", contentType: "text", text: "anchor b1" },
        { id: "acp_summary_b2", role: "system", contentType: "text", text: "anchor b2" },
        {
            id: "c_old",
            role: "assistant",
            contentType: "tool-call",
            toolName: "compress",
            toolCallId: "cmp_old",
            text: JSON.stringify({ content: "[stale compress call for b1 — summary carried in acp_summary_b1]" }),
        },
        {
            id: "c_live",
            role: "assistant",
            contentType: "tool-call",
            toolName: "compress",
            toolCallId: "cmp_live",
            text: JSON.stringify({ content: "m00003–m00004 live\nsummary b2" }),
        },
    ];
    const out = stripKernelSummaries(messages, state as CompressionState);
    const ids = new Set(out.map((m) => m.id));
    assert.equal(ids.has("acp_summary_b1"), true, "retired compress stub must NOT strip acp_summary_b1");
    assert.equal(ids.has("acp_summary_b2"), false, "live compress call carrier strips redundant acp_summary_b2");
});

// ---------------------------------------------------------------------------
// N1: pipeThrough aborts res cleanly on error & pipeGoogleWithTagStrip non-stream >1MiB + stream error
// ---------------------------------------------------------------------------

test("N1a: pipeThrough destroys ServerResponse instead of clean res.end() when upstream stream errors", async () => {
    let endCalled = false;
    let destroyCalled = false;
    const fakeRes = {
        writableEnded: false,
        destroyed: false,
        write: () => true,
        once: () => {},
        removeListener: () => {},
        end: () => { endCalled = true; },
        destroy: () => { destroyCalled = true; },
    };
    const failingStream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(new Uint8Array([100, 97, 116, 97]));
            controller.error(new Error("upstream reset mid-stream"));
        },
    });
    await assert.rejects(() => pipeThrough(failingStream, fakeRes as unknown as http.ServerResponse), /upstream reset mid-stream/);
    assert.equal(endCalled, false, "pipeThrough must NOT call clean res.end() on stream error");
    assert.equal(destroyCalled, true, "pipeThrough must call res.destroy() on stream error");
});

test("N1b: non-rewriter pipeGoogleWithTagStrip handles >1.2MiB non-stream JSON and fails loudly on stream abort", async () => {
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    let server: http.Server | undefined;
    let upstream: http.Server | undefined;
    try {
        const bigText = "X".repeat(1_250_000);
        let mode: "big-json" | "broken-sse" | "broken-non-stream" = "big-json";
        let brokenNonStreamHits = 0;
        upstream = http.createServer((_req, res) => {
            if (mode === "big-json") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    candidates: [{ index: 0, finishReason: "STOP", content: { role: "model", parts: [{ text: bigText }] } }],
                }));
                return;
            }
            if (mode === "broken-non-stream") {
                brokenNonStreamHits++;
                res.writeHead(200, { "content-type": "application/json" });
                res.flushHeaders();
                res.write('{"partial":');
                setTimeout(() => res.socket?.destroy(new Error("abrupt non-stream drop")), 25);
                return;
            }
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(`data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: "model", parts: [{ text: "half" }] } }] })}\n\n`);
            // Force abrupt TCP reset mid-stream
            res.socket?.destroy(new Error("abrupt mid-stream drop"));
        });
        await new Promise<void>((r) => upstream!.listen(0, "127.0.0.1", r));
        const upPort = (upstream.address() as { port: number }).port;

        const opts = makeBaseOpts(0);
        opts.upstream = `http://127.0.0.1:${upPort}`;
        opts.compress = { injectTool: false, injectNudge: false };
        server = await startServer(opts);
        if (!server.listening) await once(server, "listening");
        const port = (server.address() as { port: number }).port;

        // 1. Non-stream > 1.2 MiB response must not be truncated at 1 MiB
        const payload = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] });
        const bigResp = await new Promise<{ status: number; text: string }>((resolve, reject) => {
            const req = http.request({
                host: "127.0.0.1",
                port,
                method: "POST",
                path: "/v1beta/models/gemini-4-argon:generateContent",
                headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)), "x-acp-session": "s-n1-big" },
            }, (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (c: Buffer) => chunks.push(c));
                res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
            });
            req.on("error", reject);
            req.end(payload);
        });
        assert.equal(bigResp.status, 200);
        const parsedBig = JSON.parse(bigResp.text) as { candidates: Array<{ content: { parts: Array<{ text: string }> } }> };
        assert.equal(parsedBig.candidates[0]!.content.parts[0]!.text.length, 1_250_000, ">1MiB non-stream Google JSON must NOT be truncated");

        // 2. Broken SSE stream must emit error or terminate abnormally (not clean EOF without error)
        mode = "broken-sse";
        const sseResult = await new Promise<{ complete: boolean; body: string; errored: boolean }>((resolve) => {
            let body = "";
            let errored = false;
            const req = http.request({
                host: "127.0.0.1",
                port,
                method: "POST",
                path: "/v1beta/models/gemini-4-argon:streamGenerateContent?alt=sse",
                headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)), "x-acp-session": "s-n1-sse" },
            }, (res) => {
                res.on("data", (c: Buffer) => { body += c.toString("utf8"); });
                res.on("error", () => { errored = true; resolve({ complete: res.complete, body, errored }); });
                res.on("close", () => resolve({ complete: res.complete, body, errored }));
                res.on("end", () => resolve({ complete: res.complete, body, errored }));
            });
            req.on("error", () => resolve({ complete: false, body, errored: true }));
            req.end(payload);
        });
        const surfacedStreamError = sseResult.body.includes('"error"') || !sseResult.complete || sseResult.errored;
        assert.equal(surfacedStreamError, true, "broken non-rewriter SSE must surface an error event or abnormal close rather than fake clean EOF");

        // 3. Broken non-stream JSON response must destroy connection rather than emitting clean empty HTTP 200 EOF
        mode = "broken-non-stream";
        const nonStreamBroken = await new Promise<{ complete: boolean; errored: boolean }>((resolve) => {
            let errored = false;
            const req = http.request({
                host: "127.0.0.1",
                port,
                method: "POST",
                path: "/v1beta/models/gemini-4-argon:generateContent",
                headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)), "x-acp-session": "s-n1-nonstream-drop" },
            }, (res) => {
                res.resume();
                res.on("error", () => { errored = true; resolve({ complete: res.complete, errored }); });
                res.on("close", () => resolve({ complete: res.complete, errored }));
                res.on("end", () => resolve({ complete: res.complete, errored }));
            });
            req.on("error", () => resolve({ complete: false, errored: true }));
            req.end(payload);
        });
        assert.equal(brokenNonStreamHits, 1, "broken non-stream failed inside pipeGoogleWithTagStrip on first upstream response without retry 502");
        assert.equal(!nonStreamBroken.complete && nonStreamBroken.errored, true, "aborted non-stream Google response must drop/error rather than return fake clean 200 EOF");
    } finally {
        if (server) {
            server.closeAllConnections?.();
            await new Promise<void>((r) => server!.close(() => r()));
        }
        if (upstream) {
            upstream.closeAllConnections?.();
            await new Promise<void>((r) => upstream!.close(() => r()));
        }
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

// ---------------------------------------------------------------------------
// N2: Side requests leave session.metadata untouched & queued-abort skips preflight
// ---------------------------------------------------------------------------

test("N2: side requests do not overwrite main session.metadata and lock-queued client disconnect skips preflightRuns", async () => {
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    let server: http.Server | undefined;
    let upstream: http.Server | undefined;
    try {
        let releaseHold: (() => void) | undefined;
        let holdArrived: (() => void) | undefined;
        const holdPromise = new Promise<void>((r) => { releaseHold = r; });
        const arrivedPromise = new Promise<void>((r) => { holdArrived = r; });
        let trackPreflightProbes = false;
        let abortUpstreamHits = 0;
        let holdPreflight = false;
        let releasePreflightHold: (() => void) | undefined;
        let preflightArrived: (() => void) | undefined;
        const preflightHoldPromise = new Promise<void>((r) => { releasePreflightHold = r; });
        const preflightArrivedPromise = new Promise<void>((r) => { preflightArrived = r; });

        upstream = http.createServer((req, res) => {
            if (req.headers["x-test-hold"] === "1") {
                holdArrived?.();
                void holdPromise.then(() => {
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(JSON.stringify({ candidates: [{ index: 0, finishReason: "STOP", content: { role: "model", parts: [{ text: "main ok" }] } }] }));
                });
                return;
            }
            if (trackPreflightProbes) {
                abortUpstreamHits++;
            }
            if (holdPreflight) {
                preflightArrived?.();
                void preflightHoldPromise.then(() => {
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(JSON.stringify({ candidates: [{ index: 0, finishReason: "STOP", content: { role: "model", parts: [{ text: "summary ok" }] } }] }));
                });
                return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ candidates: [{ index: 0, finishReason: "STOP", content: { role: "model", parts: [{ text: "side ok" }] } }] }));
        });
        await new Promise<void>((r) => upstream!.listen(0, "127.0.0.1", r));
        const upPort = (upstream.address() as { port: number }).port;

        const opts = makeBaseOpts(0);
        opts.upstream = `http://127.0.0.1:${upPort}`;
        opts.modelContextLimit = 10_000;
        opts.kernelConfig = defaultConfig(10_000);
        opts.compress = {
            injectTool: true,
            injectNudge: true,
            ccr: { enabled: true },
            search: { planAware: true },
        };
        opts.routes = {
            [`http://127.0.0.1:${upPort}`]: {
                models: { "gemini-4-argon": { context: 10_000 } },
            },
            [`http://127.0.0.1:${upPort}/side`]: {
                models: { "gemini-4-neon": { context: 64_000 } },
                compress: {
                    ccr: { enabled: false },
                    search: { planAware: false },
                },
            },
        };
        server = await startServer(opts);
        if (!server.listening) await once(server, "listening");
        const port = (server.address() as { port: number }).port;

        const mainBody = JSON.stringify({
            tools: [{ functionDeclarations: [{ name: "bash", parameters: { type: "object" } }] }],
            contents: [{ role: "user", parts: [{ text: "main turn " + "A".repeat(2000) }] }],
        });
        const mainReq = new Promise<number>((resolve, reject) => {
            const req = http.request({
                host: "127.0.0.1",
                port,
                method: "POST",
                path: "/v1beta/models/gemini-4-argon:generateContent",
                headers: {
                    "content-type": "application/json",
                    "content-length": String(Buffer.byteLength(mainBody)),
                    "x-acp-session": "s-n2-main",
                    "x-test-hold": "1",
                },
            }, (res) => {
                res.resume();
                res.on("end", () => resolve(res.statusCode ?? 0));
            });
            req.on("error", reject);
            req.end(mainBody);
        });
        await arrivedPromise;
        const mainSess = peekSession("s-n2-main")!;
        assert.ok(mainSess, "main session created");
        const snap = {
            limit: mainSess.metadata.effectiveContextLimit,
            model: mainSess.metadata.lastModel,
            ccr: structuredClone(mainSess.metadata.effectiveCcr),
            imageRescale: mainSess.metadata.effectiveImageRescale,
            searchPlanAware: mainSess.metadata.searchPlanAware,
            rawInputTokens: mainSess.metadata.rawInputTokens,
            activePack: mainSess.meta.activePack,
        };
        assert.equal(snap.searchPlanAware, true);
        assert.ok(snap.ccr && typeof snap.ccr === "object" && (snap.ccr as { enabled?: boolean }).enabled === true);
        assert.ok(typeof snap.rawInputTokens === "number" && snap.rawInputTokens > 100);

        // 1. Send side request (toolless + maxOutputTokens <= SIDE_REQUEST_MAX_TOKENS) targeting a different route & model
        const sideBody = JSON.stringify({
            contents: [{ role: "user", parts: [{ text: "title" }] }],
            generationConfig: { maxOutputTokens: 64 },
        });
        const sideStatus = await new Promise<number>((resolve, reject) => {
            const req = http.request({
                host: "127.0.0.1",
                port,
                method: "POST",
                path: `/bili/http://127.0.0.1:${upPort}/side/v1beta/models/gemini-4-neon:generateContent`,
                headers: {
                    "content-type": "application/json",
                    "content-length": String(Buffer.byteLength(sideBody)),
                    "x-acp-session": "s-n2-main",
                },
            }, (res) => {
                res.resume();
                res.on("end", () => resolve(res.statusCode ?? 0));
            });
            req.on("error", reject);
            req.end(sideBody);
        });
        assert.equal(sideStatus, 200);
        assert.equal(mainSess.metadata.effectiveContextLimit, snap.limit, "side request must not mutate effectiveContextLimit");
        assert.equal(mainSess.metadata.lastModel, snap.model, "side request must not mutate lastModel");
        assert.deepEqual(mainSess.metadata.effectiveCcr, snap.ccr, "side request must not mutate effectiveCcr");
        assert.equal(mainSess.metadata.effectiveImageRescale, snap.imageRescale, "side request must not mutate effectiveImageRescale");
        assert.equal(mainSess.metadata.searchPlanAware, snap.searchPlanAware, "side request must not mutate searchPlanAware");
        assert.equal(mainSess.metadata.rawInputTokens, snap.rawInputTokens, "side request must not mutate rawInputTokens");
        assert.equal(mainSess.meta.activePack, snap.activePack, "side request must not mutate activePack");

        releaseHold?.();
        assert.equal(await mainReq, 200);

        // 2. Warm up s-n2-abort, hold withSessionLock, send COMPLETE oversizedBody so it queues behind the lock
        //    (past readBody), destroy socket while queued, release lock, and verify preflightRuns stayed 0.
        const warmupBody = JSON.stringify({
            tools: [{ functionDeclarations: [{ name: "bash", parameters: { type: "object" } }] }],
            contents: [{ role: "user", parts: [{ text: "warmup" }] }],
        });
        const warmStatus = await new Promise<number>((resolve, reject) => {
            const req = http.request({
                host: "127.0.0.1",
                port,
                method: "POST",
                path: "/v1beta/models/gemini-4-argon:generateContent",
                headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(warmupBody)), "x-acp-session": "s-n2-abort" },
            }, (res) => {
                res.resume();
                res.on("end", () => resolve(res.statusCode ?? 0));
            });
            req.on("error", reject);
            req.end(warmupBody);
        });
        assert.equal(warmStatus, 200);
        const abortSess = peekSession("s-n2-abort")!;
        assert.ok(abortSess);
        assert.equal(abortSess.stats.preflightRuns ?? 0, 0);

        const foldableTurns: Array<{ role: string; parts: Array<{ text: string }> }> = [];
        for (let i = 0; i < 8; i++) {
            foldableTurns.push({ role: "user", parts: [{ text: `turn ${i}: ` + "W".repeat(6000) }] });
            foldableTurns.push({ role: "model", parts: [{ text: `reply ${i}: ` + "M".repeat(6000) }] });
        }
        foldableTurns.push({ role: "user", parts: [{ text: "summarize" }] });
        const oversizedBody = JSON.stringify({
            tools: [{ functionDeclarations: [{ name: "bash", parameters: { type: "object" } }] }],
            contents: foldableTurns,
        });
        let releaseSessionLock!: () => void;
        let lockHeld!: () => void;
        const lockWait = new Promise<void>((r) => { releaseSessionLock = r; });
        const lockAcquired = new Promise<void>((r) => { lockHeld = r; });
        const lockHolder = withSessionLock(abortSess, async () => {
            lockHeld();
            await lockWait;
        });
        await lockAcquired;

        trackPreflightProbes = true;
        const reqAbort = http.request({
            host: "127.0.0.1",
            port,
            method: "POST",
            path: "/v1beta/models/gemini-4-argon:generateContent",
            headers: {
                "content-type": "application/json",
                "content-length": String(Buffer.byteLength(oversizedBody)),
                "x-acp-session": "s-n2-abort",
            },
        });
        reqAbort.on("error", () => {});
        const reqAbortDone = new Promise<void>((resolve) => { reqAbort.on("close", () => resolve()); });
        reqAbort.end(oversizedBody);
        // Wait for complete HTTP body to pass readBody and queue on withSessionLock, then drop client socket
        await new Promise((r) => setTimeout(r, 60));
        reqAbort.destroy();
        await reqAbortDone;
        await new Promise((r) => setTimeout(r, 30));
        releaseSessionLock();
        await lockHolder;
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(abortSess.stats.preflightRuns ?? 0, 0, "lock-queued aborted request must skip preflightCompressIfNeeded");
        assert.equal(abortSess.stats.requests, 1, "lock-queued aborted request must not increment requests via forward");
        assert.equal(abortUpstreamHits, 0, "lock-queued aborted request must not hit upstream");

        // Control check: disconnecting AFTER preflight starts (during summarization upstream call) DOES spend preflightRuns >= 1
        holdPreflight = true;
        const reqControl = http.request({
            host: "127.0.0.1",
            port,
            method: "POST",
            path: "/v1beta/models/gemini-4-argon:generateContent",
            headers: {
                "content-type": "application/json",
                "content-length": String(Buffer.byteLength(oversizedBody)),
                "x-acp-session": "s-n2-abort",
            },
        });
        reqControl.on("error", () => {});
        const reqControlClosed = new Promise<void>((resolve) => { reqControl.on("close", () => resolve()); });
        reqControl.end(oversizedBody);
        await preflightArrivedPromise;
        reqControl.destroy();
        await reqControlClosed;
        releasePreflightHold?.();
        const deadline = Date.now() + 2000;
        while ((abortSess.stats.preflightRuns ?? 0) === 0 && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 20));
        }
        assert.ok(abortUpstreamHits >= 1, "control multi-turn oversized payload enters preflight upstream summarization");
        assert.ok((abortSess.stats.preflightRuns ?? 0) >= 1, "control disconnect during active preflight increments preflightRuns");
    } finally {
        if (server) {
            server.closeAllConnections?.();
            await new Promise<void>((r) => server!.close(() => r()));
        }
        if (upstream) {
            upstream.closeAllConnections?.();
            await new Promise<void>((r) => upstream!.close(() => r()));
        }
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

// ---------------------------------------------------------------------------
// N3: adapter-google preserves tail order when chunk ends with held filter bytes + functionCall
// ---------------------------------------------------------------------------

test("N3: adapter-google preserves prose ordering when buffered functionCall chunk ends with held tagFilter tail", async () => {
    const adapter = createGoogleAdapter({ contents: [] }, "gemini-4-argon");
    // Chunk 1 emits prose ending with "<a" (held by tagFilter as partial <acp> tag candidate) PLUS a functionCall + STOP.
    // Flushing filter/bleed before settling rawCallChunks without attaching tailText to the chunk used to emit "<a" AFTER or BEFORE out of order.
    const ssePayload = [
        `data: ${JSON.stringify({
            candidates: [{
                index: 0,
                content: { role: "model", parts: [{ text: "Prefix-" }] },
            }],
        })}\n\n`,
        `data: ${JSON.stringify({
            candidates: [{
                index: 0,
                finishReason: "STOP",
                content: {
                    role: "model",
                    parts: [
                        { text: "End<a" },
                        { functionCall: { name: "bash", args: { cmd: "pwd" } }, thoughtSignature: "sig-keep" },
                    ],
                },
            }],
        })}\n\n`,
    ].join("");

    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(Buffer.from(ssePayload, "utf8"));
            controller.close();
        },
    });

    const events: ParsedStreamEvent[] = [];
    for await (const ev of adapter.parseStream(stream, 0)) {
        events.push(ev);
    }

    let wireText = "";
    for (const ev of events) {
        if (ev.kind === "text" && !ev.rawHandled) {
            wireText += ev.delta;
        } else if (ev.kind === "text" && ev.rawHandled && ev.raw) {
            wireText += ev.delta;
        } else if (ev.kind === "meta" && ev.chunk) {
            const line = ev.chunk.toString("utf8").replace(/^data:\s*/, "").trim();
            if (line) {
                const obj = JSON.parse(line) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string; functionCall?: unknown; thoughtSignature?: string }> } }> };
                for (const p of obj.candidates?.[0]?.content?.parts ?? []) {
                    if (typeof p.text === "string") wireText += p.text;
                }
            }
        }
    }
    assert.equal(wireText, "Prefix-End<a", `expected exact character ordering 'Prefix-End<a', got '${wireText}'`);
    const metaFcEvent = events.find((e) => e.kind === "meta" && e.chunk.toString("utf8").includes("functionCall"));
    assert.ok(metaFcEvent && metaFcEvent.kind === "meta");
    assert.ok(metaFcEvent.chunk.toString("utf8").includes("sig-keep"), "thoughtSignature preserved");
});

// ---------------------------------------------------------------------------
// W1: Web config rollback/validation, reload 400, GC 409 concurrency guard, client.ts contracts
// ---------------------------------------------------------------------------

test("W1a: PUT /__bili/config validates providers:null & bad port and rolls back disk file if onChanged throws", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-r2-w1a-"));
    const cfgPath = path.join(dir, "billion-context.json");
    const original = JSON.stringify({ providers: { "https://good.example": { api: "google" } }, port: 8787 }, null, 2);
    fs.writeFileSync(cfgPath, original, "utf8");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = cfgPath;
    try {
        const sendPut = async (body: unknown, onChanged?: () => void) => {
            const req = new Readable({ read() {} });
            req.push(Buffer.from(JSON.stringify(body)));
            req.push(null);
            let status = 0;
            let text = "";
            const res = {
                writeHead(s: number) { status = s; return this; },
                end(b?: string | Buffer) { text = typeof b === "string" ? b : String(b ?? ""); },
            };
            await handleConfigPut(req as unknown as IncomingMessage, res as unknown as ServerResponse, onChanged, 8787);
            return { status, json: JSON.parse(text) as Record<string, unknown> };
        };

        const rNull = await sendPut({ file: JSON.stringify({ providers: null }) });
        assert.equal(rNull.status, 400);

        const rPort = await sendPut({ file: JSON.stringify({ port: 70000 }) });
        assert.equal(rPort.status, 400);

        const rRollback = await sendPut(
            { file: JSON.stringify({ providers: { "https://broken.example": { api: "openai" } }, port: 8787 }) },
            () => { throw new Error("broken named provider ref"); },
        );
        assert.equal(rRollback.status, 400);
        assert.deepEqual(JSON.parse(fs.readFileSync(cfgPath, "utf8")), JSON.parse(original), "disk config must roll back to original on onChanged failure");

        const rBadNamedRecipe = await sendPut({ providers: { "bad-named": { api: "unknown-api-kind" } } });
        assert.equal(rBadNamedRecipe.status, 400);

        const rStructRollback = await sendPut(
            { upstreamProxyMode: "auto", upstreamProxy: null },
            () => { throw new Error("dormant invalid proxy on reload"); },
        );
        assert.equal(rStructRollback.status, 400);
        assert.deepEqual(JSON.parse(fs.readFileSync(cfgPath, "utf8")), JSON.parse(original), "structured PUT must also roll back disk config on onChanged failure");
    } finally {
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        rmrf(dir);
    }
});

test("W1b: POST /__bili/config/reload returns 400 on broken config & POST /__bili/storage/gc rejects concurrent safe GC with 409", async () => {
    _resetSessionsForTest();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-r2-w1b-"));
    const cfgPath = path.join(dir, "billion-context.json");
    const sessDir = path.join(dir, "sessions");
    fs.mkdirSync(sessDir, { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify({ upstreamProxy: "ftp://invalid-scheme" }), "utf8");

    const prevCfg = process.env.BILI_CONFIG_FILE;
    const prevSessDir = process.env.BILI_SESSIONS_DIR;
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    process.env.BILI_CONFIG_FILE = cfgPath;
    process.env.BILI_SESSIONS_DIR = sessDir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    let server: http.Server | undefined;
    try {
        const store = new SessionStore({ dir: sessDir, debounceMs: 60_000, enabled: true });
        _setStoreForTest(store);
        // Create one session file and hook store.readRawFile so the first GC pauses deterministically
        const dummyJson = path.join(sessDir, "dummy.json");
        fs.writeFileSync(dummyJson, "{}", "utf8");
        let releaseGc!: () => void;
        let gcEntered!: () => void;
        const gcWait = new Promise<void>((r) => { releaseGc = r; });
        const gcEnteredWait = new Promise<void>((r) => { gcEntered = r; });
        const origReadRaw = store.readRawFile.bind(store);
        store.readRawFile = async (f: string) => {
            gcEntered();
            await gcWait;
            return origReadRaw(f);
        };

        const liveOptions = makeBaseOpts(0);
        server = await startServer(liveOptions);
        if (!server.listening) await once(server, "listening");
        const port = (server.address() as { port: number }).port;

        // 1. Reload broken config -> 400 JSON (does not crash / hang)
        const reloadRes = await adminReq(port, "POST", "/__bili/config/reload");
        assert.equal(reloadRes.status, 400);
        assert.equal(reloadRes.json.ok, false);

        const protectedConfig = { compress: { injectTool: false, ccr: { enabled: true, excludeTools: ["read_file"] } },
            providers: { "https://fixture.example": { compress: { protectedLatestTools: ["manage_task"] } } } };
        fs.writeFileSync(cfgPath, JSON.stringify(protectedConfig));
        const accepted = await adminReq(port, "POST", "/__bili/config/reload");
        assert.equal(accepted.status, 200);
        assert.equal(liveOptions.compress.injectTool, false);
        assert.ok(Object.hasOwn(liveOptions.routes, "https://fixture.example"));
        const snapshot = structuredClone({ compress: liveOptions.compress, routes: liveOptions.routes });
        for (const invalid of ['{"compress":,}', '{"compress":{"injectTool":7}}']) {
            fs.writeFileSync(cfgPath, invalid);
            assert.equal((await adminReq(port, "POST", "/__bili/config/reload")).status, 400);
            assert.deepEqual({ compress: liveOptions.compress, routes: liveOptions.routes }, snapshot);
            const health = await adminReq(port, "GET", "/__bili/health");
            assert.equal(health.json.lastConfigReloadedAt, accepted.json.lastConfigReloadedAt);
        }
        fs.writeFileSync(cfgPath, JSON.stringify(protectedConfig));

        // 2. Concurrent safe GC -> first holds, second gets 409 immediately
        const firstGc = adminReq(port, "POST", "/__bili/storage/gc", { mode: "safe" });
        await Promise.race([
            gcEnteredWait,
            firstGc.then((r) => { throw new Error(`firstGc exited before readRawFile hook: status=${r.status} body=${r.body}`); }),
        ]);
        const secondGc = await adminReq(port, "POST", "/__bili/storage/gc", { mode: "safe" });
        assert.equal(secondGc.status, 409);
        assert.equal(secondGc.json.inProgress, true);

        releaseGc();
        const firstRes = await firstGc;
        assert.equal(firstRes.status, 200);
        assert.equal(firstRes.json.ok, true);

        store.cancelAll();
        store.closeQuietly();
    } finally {
        if (server) {
            server.closeAllConnections?.();
            await new Promise<void>((r) => server!.close(() => r()));
        }
        _resetSessionsForTest();
        _resetStoreForTest();
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        if (prevSessDir === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = prevSessDir;
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        rmrf(dir);
    }
});

test("W1c: dashboard maintenance submits the requested mode, refreshes health and releases the button on failure", async () => {
    const { runWebClient, waitFor } = await import("./web-trajectory-harness.ts");
    const calls: Array<{ url: string; body?: string }> = [];
    let failGc = false;
    const { document, timers } = runWebClient({
        hash: "#/overview",
        fetchImpl: async (url, init) => {
            calls.push({ url, body: (init as { body?: string })?.body });
            if (url.endsWith("/storage/gc") && failGc) throw new Error("busy");
            return { ok: true, json: async () => ({}) };
        },
    });
    for (const [id, endpoint, payload] of [
        ["ag-compact-btn", "/storage/compact", { vacuum: "incremental" }],
        ["ag-gc-btn", "/storage/gc", { mode: "safe" }],
    ] as const) {
        const button = document.getElementById(id);
        const start = calls.length;
        const timerStart = timers.length;
        button.click();
        assert.ok(timers.slice(timerStart).includes(180_000), "long maintenance requests keep the 180s timeout");
        await waitFor(() => calls.slice(start).some(c => c.url.endsWith("/dashboard-health")));
        const submitted = calls.slice(start).find(c => c.url.endsWith(endpoint));
        assert.deepEqual(JSON.parse(submitted?.body ?? "null"), payload);
        await waitFor(() => !(button as unknown as { disabled: boolean }).disabled);
    }
    failGc = true;
    const gc = document.getElementById("ag-gc-btn");
    gc.click();
    assert.equal((gc as unknown as { disabled: boolean }).disabled, true);
    await waitFor(() => !(gc as unknown as { disabled: boolean }).disabled);
    const routed: string[] = [];
    const detail = runWebClient({ hash: "#/sessions/a%2Fb", fetchImpl: async url => {
        routed.push(url);
        return { ok: true, json: async () => ({}) };
    } });
    await detail.poll();
    assert.ok(routed.some(url => url.endsWith("/sessions/a%2Fb/tree")));
});
