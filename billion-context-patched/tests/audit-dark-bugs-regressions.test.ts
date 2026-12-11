import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createCore, createContentStore, createInitialState, defaultConfig, storeOriginal, type CompressionState, type CoreMessage } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import {
    SessionStore,
    _resetStoreForTest,
    _setStoreForTest,
} from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import {
    _resetSessionsForTest,
    getSession,
    markDirty,
    snapshotMessages,
    type Session,
} from "../src/session.ts";
import { executeRetrieve, storeEffectiveCcr, adoptContentStore } from "../src/ccr-store.ts";
import { resolveDecompress } from "../src/decompress-shared.ts";
import {
    applyBatchPrunePass,
    createBatchPruneLedger,
    replayBatchPruneCommitted,
} from "../src/batch-prune.ts";
import { replayLatchedNudgesToMessages } from "../src/nudge-latch.ts";
import { createGoogleAdapter, runCompressLoop, type ParsedStreamEvent } from "../src/loop/index.ts";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { diffRestartRequiredKeys } from "../src/config.ts";
import { runStorageBackupCommand } from "../src/storage-backup-repair.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { analyzeCrossFoldRereads } from "../src/cross-fold-reread.ts";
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

function makeImgSession(id: string): Session {
    const s = getSession(id, { protocol: "google", upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com" });
    storeEffectiveCcr(s, {
        enabled: true,
        toolName: "acp_retrieve",
        minToolTokens: 24_000,
        excludeTools: [],
        maxHeadChars: 96,
        retrieveInlineTokens: 4000,
    });
    return s;
}

// ---------------------------------------------------------------------------
// Fix #1: ingestRowsNow failure + durabilitySkip cross-request guard
// ---------------------------------------------------------------------------

test("Fix #1A: ingestRowsNow does NOT arm durabilitySkip when shadow.record returns false (retry runs full save)", async () => {
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_STORAGE_JSON_WRITER = "off";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-fix1a-"));
    try {
        _resetSessionsForTest();
        const store = new SessionStore({ dir, debounceMs: 60_000, enabled: true });
        const anyStore = store as unknown as {
            shadow: { record: (...args: unknown[]) => boolean };
            ingestRowsNow: (s: Session, opts?: { armSkip?: boolean }) => void;
            scheduleSave: (s: Session) => void;
            lastSaveLanded: Map<string, boolean>;
        };
        const session = getSession("s-fix1a", { protocol: "google", upstreamOrigin: "http://127.0.0.1:8199" });
        snapshotMessages(session, [{ id: "m1", role: "user", contentType: "text", text: "hello fix1a" } as CoreMessage]);
        session.revisionEpoch = 1;

        const origRecord = anyStore.shadow.record.bind(anyStore.shadow);
        let calls = 0;
        let failFirst = true;
        anyStore.shadow.record = (...args: unknown[]): boolean => {
            calls++;
            if (failFirst) {
                failFirst = false;
                return false;
            }
            return origRecord(...args);
        };

        anyStore.ingestRowsNow(session);
        assert.equal(calls, 1, "ingestRowsNow attempted shadow.record");
        // Simulate prepare's follow-up markDirty
        session.revisionEpoch = (session.revisionEpoch ?? 0) + 1;
        anyStore.scheduleSave(session);
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(calls, 2, "failed shadow.record must NOT arm durabilitySkip — coalesced build must retry");
        assert.equal(anyStore.lastSaveLanded.get(session.id), true, "retried save landed cleanly");

        store.cancelAll();
        store.closeQuietly();
    } finally {
        _resetSessionsForTest();
        rmrf(dir);
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevWriter;
    }
});

test("Fix #1B: armSkip:false and stats/meta mutations prevent false durabilitySkip across async requests", async () => {
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_STORAGE_JSON_WRITER = "off";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-fix1b-"));
    try {
        _resetSessionsForTest();
        const store = new SessionStore({ dir, debounceMs: 60_000, enabled: true });
        const anyStore = store as unknown as {
            shadow: { record: (...args: unknown[]) => boolean };
            ingestRowsNow: (s: Session, opts?: { armSkip?: boolean }) => void;
            scheduleSave: (s: Session) => void;
        };
        const session = getSession("s-fix1b", { protocol: "google", upstreamOrigin: "http://127.0.0.1:8199" });
        snapshotMessages(session, [{ id: "m1", role: "user", contentType: "text", text: "hello fix1b" } as CoreMessage]);
        session.revisionEpoch = 1;

        const origRecord = anyStore.shadow.record.bind(anyStore.shadow);
        let calls = 0;
        anyStore.shadow.record = (...args: unknown[]): boolean => {
            calls++;
            return origRecord(...args);
        };

        // Case 1: armSkip:false (simulating snapFlush.ok === true path in prepare-google.ts)
        anyStore.ingestRowsNow(session, { armSkip: false });
        assert.equal(calls, 1);
        // Simulate async upstream abort restoring stats via markDirty WITHOUT changing lastMessages or metadata
        session.stats.contextTokens = 9999;
        session.revisionEpoch = (session.revisionEpoch ?? 0) + 1;
        anyStore.scheduleSave(session);
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(calls, 2, "armSkip:false must ensure later stats-only markDirty persists");

        // Case 2: even when armSkip:true, mutating stats after ingestRowsNow defeats durabilitySkip
        anyStore.ingestRowsNow(session, { armSkip: true });
        assert.equal(calls, 3);
        session.stats.contextTokens = 12345;
        session.revisionEpoch = (session.revisionEpoch ?? 0) + 1;
        anyStore.scheduleSave(session);
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(calls, 4, "stats mutation after arming must defeat durabilitySkip");

        store.cancelAll();
        store.closeQuietly();
    } finally {
        _resetSessionsForTest();
        rmrf(dir);
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevWriter;
    }
});

// ---------------------------------------------------------------------------
// Fix #2: shed-old-media restamp & restampSuperseded in retrieve / decompress
// ---------------------------------------------------------------------------

test("Fix #2: replayBatchPruneCommitted remaps shed-old-media imageRef (single & indexed) after restamp", () => {
    const ledger: ReturnType<typeof createBatchPruneLedger> = createBatchPruneLedger();
    ledger.committed["raw_img_1"] = {
        kind: "shed-old-media",
        stubText: `[acp-pruned: aged image (image/png, ~120 KB) shed at batch boundary — restore via decompress({ imageRef: "m00025" })]`,
        savedTokens: 1200,
        committedAtTurn: 1,
    };
    ledger.committed["raw_img_2"] = {
        kind: "shed-old-media",
        stubText: `[acp-pruned: aged image (image/png, ~120 KB) shed at batch boundary — restore via decompress({ imageRef: "m00026[-1]" })]`,
        savedTokens: 1200,
        committedAtTurn: 1,
    };
    const msgs: BiliMessage[] = [
        { id: "raw_img_1", role: "user", contentType: "text", text: "old" },
        { id: "raw_img_2", role: "user", contentType: "text", text: "old2" },
    ];
    const replayed = replayBatchPruneCommitted(msgs, ledger, {
        refByRawId: { raw_img_1: "m00028", raw_img_2: "m00029" },
    });
    assert.equal(replayed.replayedCount, 2);
    assert.ok(replayed.messages[0]!.text!.includes(`decompress({ imageRef: "m00028" })`));
    assert.ok(replayed.messages[1]!.text!.includes(`decompress({ imageRef: "m00029[-1]" })`));
});

test("Fix #2: executeRetrieve, resolveDecompress(startId/endId), and resolveImageRestore honor session.restampSuperseded", () => {
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    const tmpImgDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-fix2-img-"));
    try {
        const session = makeImgSession("s-fix2");
        const imgPath = path.join(tmpImgDir, "shot.png");
        fs.writeFileSync(imgPath, Buffer.from([137, 80, 78, 71]));

        const cs = storeOriginal(createContentStore(), {
            ref: "m00018",
            rawId: "raw_15",
            kind: "tool-result",
            toolName: "read_file",
            text: "Restamped original body line 1\nRestamped original body line 2\n",
            tokens: 40,
            head: "Restamped original body",
        });
        adoptContentStore(session, cs);
        session.state = {
            ...createInitialState(),
            messageRefs: { byRaw: { raw_15: "m00018" }, byRef: { m00018: "raw_15" } },
            blocks: [{
                blockId: "b1",
                runId: "r1",
                tier: 1,
                active: true,
                topic: "t",
                summary: "see #m00015",
                directMessageIds: ["raw_15"],
                effectiveMessageIds: ["raw_15"],
                directBlockIds: [],
                compressedTokens: 100,
                generation: "young",
                survivedCount: 0,
                createdAt: Date.now(),
            }],
        };
        session.restampSuperseded = new Map([["m00015", "raw_15"], ["m00025", "raw_img"]]);
        session.state.messageRefs.byRaw.raw_img = "m00028";
        session.state.messageRefs.byRef.m00028 = "raw_img";
        session.incomingImageIndex = new Map([
            ["m00028", [{ path: imgPath, mediaType: "image/png", bytes: 4 }]],
        ]);

        // 1. executeRetrieve using superseded m00015
        const ret = executeRetrieve({ ref: "m00015" }, session);
        assert.equal(ret.outcome, "success", `executeRetrieve should succeed via restampSuperseded: ${ret.text}`);
        assert.ok(ret.text.includes("#m00015 was renumbered to #m00018"));
        assert.ok(ret.text.includes("Restamped original body line 1"));

        // 2. resolveDecompress range using superseded m00015 (full body is queued in pendingRetrievals)
        const core = createCore();
        const rangeRes = resolveDecompress({ blockId: "b1", startId: "m00015", endId: "m00015" }, {
            core,
            session,
            messages: [],
            config: defaultConfig(100_000),
            log: () => {},
        });
        assert.equal(rangeRes.outcome, "success", `range decompress should succeed via restampSuperseded: ${rangeRes.text}`);
        assert.ok(rangeRes.text.includes("restored 1 item(s)"), rangeRes.text);
        assert.equal(session.pendingRetrievals.length, 1, "range decompress queues restored content into pendingRetrievals");
        const injText = session.pendingRetrievals[0]!.injection.text ?? "";
        assert.ok(injText.includes("mapped from m00015–m00015"), injText);
        assert.ok(injText.includes("Restamped original body line 1"), injText);

        // 3. resolveImageRestore using superseded m00025
        const imgRes = resolveDecompress({ imageRef: "m00025" }, {
            core,
            session,
            messages: [],
            config: defaultConfig(100_000),
            log: () => {},
        });
        assert.equal(imgRes.outcome, "success", `image restore should succeed via restampSuperseded: ${imgRes.text}`);
        assert.ok(imgRes.text.includes("#m00025 -> #m00028"));
        assert.ok(imgRes.text.includes(imgPath));
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
        rmrf(tmpImgDir);
    }
});

// ---------------------------------------------------------------------------
// Fix #3: Cold-session & persistent POST /__bili/conflicts/clear
// Fix #4: PUT /__bili/config manual proxy null-URL validation + restart keys
// ---------------------------------------------------------------------------

test("Fix #3 & Fix #4: cold/global /__bili/conflicts/clear persists to SQLite and PUT /config rejects null manual URL", async () => {
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    const prevCfg = process.env.BILI_CONFIG_FILE;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_STORAGE_JSON_WRITER = "off";
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bili-fix3-fix4-"));
    const biliConfig = path.join(root, "bili-antigravity.json");
    fs.writeFileSync(biliConfig, JSON.stringify({
        providers: {},
        upstreamProxyMode: "manual",
        upstreamProxy: "http://127.0.0.1:7890",
    }) + "\n", "utf8");
    process.env.BILI_CONFIG_FILE = biliConfig;

    let server: http.Server | undefined;
    try {
        _resetSessionsForTest();
        const store = new SessionStore({ dir: path.join(root, "sessions"), debounceMs: 5, enabled: true });
        _setStoreForTest(store);
        setRegistryForTest({});

        // Seed cold session with conflictEvents directly into SQLite, then evict from live pool
        const cold = getSession("cold-conflict-sess", { protocol: "google", upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com" });
        cold.metadata.conflictEvents = [{ kind: "foreign_write", at: Date.now(), detail: "test-conflict" }];
        snapshotMessages(cold, [{ id: "u1", role: "user", contentType: "text", text: "hi" } as CoreMessage]);
        markDirty(cold);
        await store.flushAll([cold], { closeStorage: false });
        _resetSessionsForTest(); // cold session is now ONLY in index.db!

        server = await startServer(makeBaseOpts(0));
        if (!server.listening) await once(server, "listening");
        const port = (server.address() as { port: number }).port;

        // Fix #3a: unknown session still 404
        const miss = await adminReq(port, "POST", "/__bili/conflicts/clear?session=nonexistent-id", {});
        assert.equal(miss.status, 404);

        // Fix #3b: cold session clear succeeds 200 and persists in SQLite (no resurrection on reload)
        const coldRes = await adminReq(port, "POST", "/__bili/conflicts/clear?session=cold-conflict-sess", {});
        assert.equal(coldRes.status, 200, coldRes.body);
        assert.deepEqual(coldRes.json.cleared, { events: 1, sessions: 1 });
        const reloaded = store.loadSync("cold-conflict-sess", { protocol: "google", upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com" });
        assert.equal(reloaded?.metadata.conflictEvents, undefined, "cold session conflicts must stay cleared in SQLite");

        // Re-seed one live + one cold session, test global clear does NOT double count live session
        _resetSessionsForTest();
        const cold2 = getSession("cold-2", { protocol: "google", upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com" });
        cold2.metadata.conflictEvents = [{ kind: "foreign_write", at: Date.now(), detail: "c2" }];
        markDirty(cold2);
        await store.flushAll([cold2], { closeStorage: false });
        _resetSessionsForTest();
        const live1 = getSession("live-1", { protocol: "google", upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com" });
        live1.metadata.conflictEvents = [{ kind: "foreign_write", at: Date.now(), detail: "l1" }];

        const globRes = await adminReq(port, "POST", "/__bili/conflicts/clear", {});
        assert.equal(globRes.status, 200, globRes.body);
        assert.deepEqual(globRes.json.cleared, { events: 2, sessions: 2 });

        // Fix #3 P2: global clear counts SQLite conflicts even if an in-memory session handle has 0 live events
        _resetSessionsForTest();
        const emptyHandleInDb = getSession("shadow-db-conflict", { protocol: "google", upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com" });
        emptyHandleInDb.metadata.conflictEvents = [{ kind: "foreign_write", at: Date.now(), detail: "db-only" }];
        markDirty(emptyHandleInDb);
        await store.flushAll([emptyHandleInDb], { closeStorage: false });
        emptyHandleInDb.metadata.conflictEvents = undefined; // live handle has 0 events, DB still has 1
        const globRes2 = await adminReq(port, "POST", "/__bili/conflicts/clear", {});
        assert.equal(globRes2.status, 200, globRes2.body);
        assert.deepEqual(globRes2.json.cleared, { events: 1, sessions: 1 });

        // Fix #4a: PUT /__bili/config must reject clearing upstreamProxy while manual mode is selected or active on disk
        const clearManualUrl = await adminReq(port, "PUT", "/__bili/config", {
            upstreamProxyMode: "manual",
            upstreamProxy: null,
        });
        assert.equal(clearManualUrl.status, 400, clearManualUrl.body);
        const clearImplicitManual = await adminReq(port, "PUT", "/__bili/config", {
            upstreamProxy: null,
        });
        assert.equal(clearImplicitManual.status, 400, clearImplicitManual.body);

        // Fix #4b: startup-frozen dotted keys are flagged by diffRestartRequiredKeys
        const restartDiff = diffRestartRequiredKeys(
            { persist: { debounceMs: 500 }, sessions: { gc: { intervalMs: 3600_000 } }, compress: { foldMaxOrder: 8 } },
            { persist: { debounceMs: 1000 }, sessions: { gc: { intervalMs: 1800_000 } }, compress: { foldMaxOrder: 4 } },
        );
        assert.ok(restartDiff.includes("persist.debounceMs"));
        assert.ok(restartDiff.includes("sessions.gc.intervalMs"));
        assert.ok(restartDiff.includes("compress.foldMaxOrder"));
    } finally {
        if (server) {
            server.closeAllConnections?.();
            await new Promise<void>((r) => server!.close(() => r()));
        }
        _resetSessionsForTest();
        _resetStoreForTest();
        rmrf(root);
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevWriter;
    }
});

// ---------------------------------------------------------------------------
// Fix #5: iterGoogleChunks read error propagation & noRetry on AbortError
// ---------------------------------------------------------------------------

test("Fix #5: Google stream read errors propagate cause and AbortError suppresses blind truncation retry", async () => {
    // 1. ECONNRESET propagates real cause
    {
        const adapter = createGoogleAdapter({}, undefined, undefined, "gemini-4-argon-high");
        const stream = new ReadableStream<Uint8Array>({
            pull() {
                const err = Object.assign(new Error("terminated"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
                return Promise.reject(err);
            },
        });
        const events: ParsedStreamEvent[] = [];
        for await (const ev of adapter.parseStream(stream, 1)) events.push(ev);
        const errEv = events.find((e) => e.kind === "error");
        assert.ok(errEv && errEv.kind === "error", "expected error event on stream read error");
        assert.ok(errEv.message.includes("ECONNRESET"), `expected ECONNRESET detail, got: ${errEv.message}`);
        assert.notEqual(errEv.noRetry, true);
    }

    // 2. AbortError (body timeout) sets noRetry:true and runCompressLoop performs NO blind truncation retry
    {
        _resetSessionsForTest();
        _setStoreForTest(new SessionStore({ enabled: false }));
        const origFetch = globalThis.fetch;
        let retryFetchCount = 0;
        globalThis.fetch = (async () => {
            retryFetchCount++;
            return new Response("data: {}\n\n");
        }) as typeof globalThis.fetch;
        try {
            const session = getSession("s-fix5-abort", { protocol: "google", upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com" });
            const adapter = createGoogleAdapter({}, undefined, undefined, "gemini-4-argon-high");
            const abortedStream = new ReadableStream<Uint8Array>({
                start(ctrl) {
                    ctrl.enqueue(new TextEncoder().encode("data: {}\n\n"));
                },
                pull() {
                    return Promise.reject(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
                },
            });
            const chunks: Buffer[] = [];
            const loop = runCompressLoop(
                abortedStream,
                {
                    core: createCore(),
                    config: defaultConfig(400_000),
                    messages: [{ id: "u1", role: "user", contentType: "text", text: "hi" }],
                    session,
                    log: () => {},
                },
                { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
                { url: "http://127.0.0.1:1/test", headers: {} },
                adapter,
                "",
            );
            for await (const c of loop) chunks.push(c);
            assert.equal(retryFetchCount, 0, "AbortError from body watchdog must NOT trigger blind truncation retry");
            const wire = Buffer.concat(chunks).toString("utf8");
            assert.ok(wire.includes("AbortError"), `expected AbortError surfaced on wire, got: ${wire}`);
        } finally {
            globalThis.fetch = origFetch;
            _resetSessionsForTest();
            _resetStoreForTest();
        }
    }

    // 3. Undici pool UND_ERR_BODY_TIMEOUT also sets noRetry:true
    {
        const adapter = createGoogleAdapter({}, undefined, undefined, "gemini-4-argon-high");
        const stream = new ReadableStream<Uint8Array>({
            pull() {
                const err = Object.assign(new Error("Body Timeout Error"), { code: "UND_ERR_BODY_TIMEOUT" });
                return Promise.reject(err);
            },
        });
        const events: ParsedStreamEvent[] = [];
        for await (const ev of adapter.parseStream(stream, 1)) events.push(ev);
        const errEv = events.find((e) => e.kind === "error");
        assert.ok(errEv && errEv.kind === "error");
        assert.equal(errEv.noRetry, true, "UND_ERR_BODY_TIMEOUT must set noRetry:true");
    }
});

// ---------------------------------------------------------------------------
// Fix #6: Live-aware eviction in boundCommittedEntries
// ---------------------------------------------------------------------------

test("Fix #6: boundCommittedEntries evicts offline and CCR-backed entries before live unbacked dedup/media stubs", () => {
    const ledger = createBatchPruneLedger();
    ledger.turnCounter = 30;
    const messages: BiliMessage[] = [];
    // Critical live non-CCR entry that has NO contentStore backup
    ledger.committed["live_media_1"] = {
        kind: "shed-old-media",
        stubText: `[acp-pruned: aged image (image/png, ~200 KB) shed at batch boundary — restore via decompress({ imageRef: "m00002" })]`,
        savedTokens: 2000,
        committedAtTurn: 1, // earliest turn!
    };
    messages.push({ id: "live_media_1", role: "user", contentType: "text", text: "img" });
    // Old offline entries
    for (let i = 0; i < 100; i++) {
        ledger.committed[`offline_${i}`] = {
            kind: "dedup-read",
            stubText: "[offline]",
            savedTokens: 5000,
            committedAtTurn: 20,
        };
    }
    // 520 live entries (mix of CCR-backed emergency-snip and unbacked dedup-read)
    const liveIds = new Set<string>(["live_media_1"]);
    for (let i = 0; i < 450; i++) {
        const id = `live_read_${i}`;
        liveIds.add(id);
        ledger.committed[id] = {
            kind: "dedup-read",
            stubText: "[live-read]",
            savedTokens: 800,
            committedAtTurn: 25,
        };
    }
    for (let i = 0; i < 100; i++) {
        const id = `live_snip_${i}`;
        liveIds.add(id);
        ledger.committed[id] = {
            kind: "emergency-snip",
            stubText: "[snip]",
            savedTokens: 900,
            committedAtTurn: 28,
        };
    }
    const res = applyBatchPrunePass(messages, {
        config: { enabled: true, snipEnabled: false },
        ledger,
        liveRawIds: liveIds,
    });
    assert.ok(Object.keys(res.ledger.committed).length <= 500, "hard cap <= 500 preserved");
    assert.ok(res.ledger.committed["live_media_1"] !== undefined, "live unbacked shed-old-media must survive eviction");
    // Offline entries (only 3 turns old so not swept by >=4 turn GC, only by boundCommittedEntries) must be evicted first
    const offlineLeft = Object.keys(res.ledger.committed).filter((k) => k.startsWith("offline_")).length;
    assert.equal(offlineLeft, 0, "all offline entries must be evicted before live entries");
});

// ---------------------------------------------------------------------------
// Fix #7: replayLatchedNudgesToMessages deduplicates acp_tail_*
// ---------------------------------------------------------------------------

test("Fix #7: replayLatchedNudgesToMessages avoids duplicating acp_tail_* already sitting in baseLoopMessages", () => {
    const tailText = "[ACP:reread-guard] duplicate file reads detected";
    const msgs: BiliMessage[] = [
        { id: "u1", role: "user", contentType: "text", text: "go" },
        { id: "acp_tail_reread_guard", role: "user", contentType: "text", text: tailText },
        { id: "a1", role: "assistant", contentType: "text", text: "ok" },
    ];
    const out = replayLatchedNudgesToMessages(msgs, [
        { anchorId: "u1", text: tailText },
    ]);
    assert.equal(out.replayedTexts.length, 0, "matching acp_tail_* in the same run must prevent duplicate replay");
    assert.equal(out.messages.filter((m) => m.text === tailText).length, 1);
});

// ---------------------------------------------------------------------------
// Fix A: Watchdog destroys stalled response on headersSent timeout
// ---------------------------------------------------------------------------

test("Fix A: request watchdog calls res.destroy() on stalled streaming response so awaitDrain unblocks", async () => {
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const { _setRequestWatchdogDelayForTest, _resetRequestWatchdogSeamsForTest } = await import("../src/server/request-liveness.ts");
    let server: http.Server | undefined;
    let upstream: http.Server | undefined;
    try {
        let upstreamHit = false;
        let statusCode = 0;
        let gotFirstChunk = false;
        upstream = http.createServer((_req, res) => {
            upstreamHit = true;
            _setRequestWatchdogDelayForTest(80);
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(`data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: "model", parts: [{ text: "start" }] } }] })}\n\n`);
            // Stay silent indefinitely until closed
        });
        await new Promise<void>((r) => upstream!.listen(0, "127.0.0.1", r));
        const upPort = (upstream.address() as { port: number }).port;

        _setRequestWatchdogDelayForTest(5_000);
        server = await startServer({
            ...makeBaseOpts(0),
            upstream: `http://127.0.0.1:${upPort}`,
        });
        if (!server.listening) await once(server, "listening");
        const port = (server.address() as { port: number }).port;

        const body = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] });
        const closed = await new Promise<boolean>((resolve) => {
            const guard = setTimeout(() => resolve(false), 4_000);
            const done = (ok: boolean): void => {
                clearTimeout(guard);
                resolve(ok);
            };
            const req = http.request(
                {
                    host: "127.0.0.1",
                    port,
                    method: "POST",
                    path: "/v1beta/models/gemini-4-argon:streamGenerateContent?alt=sse",
                    headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) },
                },
                (res) => {
                    statusCode = res.statusCode ?? 0;
                    res.once("data", () => {
                        gotFirstChunk = true;
                        // Pause reading completely to simulate stalled downstream after headers + first chunk
                        res.pause();
                    });
                    res.once("close", () => done(true));
                    res.once("error", () => done(true));
                    res.once("aborted", () => done(true));
                },
            );
            req.on("error", () => done(true));
            req.write(body);
            req.end();
        });
        assert.equal(upstreamHit, true, "request must reach upstream before watchdog fires");
        assert.equal(statusCode, 200, `expected 200 headersSent before watchdog fired, got ${statusCode}`);
        assert.equal(gotFirstChunk, true, "must receive first SSE chunk before simulating stalled downstream");
        assert.equal(closed, true, "watchdog must destroy stalled connection rather than hanging forever");
    } finally {
        _resetRequestWatchdogSeamsForTest();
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
// Fix B: Read-only VACUUM INTO backup & foreign-writer-safe GC checkpoint
// ---------------------------------------------------------------------------

test("Fix B: CLI read-only backup succeeds against live WAL writer, and collectZeroRefContent uses PASSIVE when foreign writer is active", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-fixb-"));
    const sessDir = path.join(dir, "sessions");
    const dbPath = path.join(sessDir, "index.db");
    fs.mkdirSync(sessDir, { recursive: true });
    const prevDir = process.env.BILI_STATE_DIR;
    process.env.BILI_STATE_DIR = dir;
    try {
        // 1. Live WAL writer open during read-only backup
        const { db } = openSqliteDatabase(dbPath);
        db.exec("PRAGMA journal_mode=WAL; CREATE TABLE sample(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, 'ok');");
        const res = await runStorageBackupCommand({ dir: sessDir, keep: 3, json: true });
        db.close();
        assert.equal(res.code, 0, `read-only VACUUM INTO backup failed: ${res.text}`);
        const parsed = JSON.parse(res.text) as { ok?: boolean; backup?: string };
        assert.equal(parsed.ok, true);
        assert.ok(parsed.backup && fs.existsSync(parsed.backup), "backup file created");

        // 2. collectZeroRefContent checks activeForeignWriter() -> PASSIVE when foreign writer active
        const prevQc = process.env.BILI_STORAGE_QUICK_CHECK;
        process.env.BILI_STORAGE_QUICK_CHECK = "0";
        const storeDbPath = path.join(dir, "gc-index.db");
        const ustore = UnifiedStore.open(storeDbPath);
        try {
            const execSqls: string[] = [];
            const anyUstore = ustore as unknown as {
                db: { prepare: (sql: string) => { all: (...a: unknown[]) => unknown[]; run: (...a: unknown[]) => { changes: number }; get: (...a: unknown[]) => unknown } };
                activeForeignWriter: () => number | null;
                collectZeroRefContent: (n: number) => number;
            };
            const origPrepare = anyUstore.db.prepare.bind(anyUstore.db);
            anyUstore.db.prepare = (sql: string) => {
                execSqls.push(sql);
                return origPrepare(sql);
            };
            anyUstore.activeForeignWriter = () => 99999;
            // Insert a zero-ref content row
            origPrepare("INSERT OR IGNORE INTO content(hash, bytes, algo, refcount, byte_len) VALUES ('h_zero', X'6162', 'raw', 0, 2)").run();
            const deleted = anyUstore.collectZeroRefContent(10);
            assert.equal(deleted, 1);
            assert.ok(execSqls.some((s) => s.includes("PRAGMA wal_checkpoint(PASSIVE)")), "must use PASSIVE checkpoint under active foreign writer");
            assert.ok(!execSqls.some((s) => s.includes("PRAGMA wal_checkpoint(TRUNCATE)")), "must NOT TRUNCATE under active foreign writer");
        } finally {
            ustore.close();
            if (prevQc === undefined) delete process.env.BILI_STORAGE_QUICK_CHECK;
            else process.env.BILI_STORAGE_QUICK_CHECK = prevQc;
        }
    } finally {
        if (prevDir === undefined) delete process.env.BILI_STATE_DIR;
        else process.env.BILI_STATE_DIR = prevDir;
        try { rmrf(dir); } catch { /* Windows ephemeral stray handle */ }
    }
});

// ---------------------------------------------------------------------------
// Fix C: cross-fold-reread honors apply_edits rename_to + cwd
// ---------------------------------------------------------------------------

test("Fix C: cross-fold-reread invalidates folded path when apply_edits specifies rename_to + relative cwd", () => {
    const fileBody = "A".repeat(500);
    const messages: BiliMessage[] = [
        // Folded read of d:/repo/sub/target.ts via cwd + relative path
        { id: "c1", role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: "tc1", text: JSON.stringify({ cwd: "d:/repo", path: "sub/target.ts" }) },
        { id: "r1", role: "tool", contentType: "tool-result", toolName: "read_file", toolCallId: "tc1", text: fileBody },
        // Intervening apply_edits renaming into sub/target.ts via rename_to + cwd
        {
            id: "c2",
            role: "assistant",
            contentType: "tool-call",
            toolName: "apply_edits",
            toolCallId: "tc2",
            text: JSON.stringify({
                cwd: "d:/repo",
                edits: [{ path: "sub/source.ts", rename_to: "sub/target.ts" }],
            }),
        },
        { id: "r2", role: "tool", contentType: "tool-result", toolName: "apply_edits", toolCallId: "tc2", text: "[effects: applied]" },
        // Live re-read of d:/repo/sub/target.ts — must NOT flag as unmodified cross-fold reread
        { id: "c3", role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: "tc3", text: JSON.stringify({ path: "d:/repo/sub/target.ts" }) },
        { id: "r3", role: "tool", contentType: "tool-result", toolName: "read_file", toolCallId: "tc3", text: fileBody },
    ];
    const state = createInitialState();
    state.blocks.push({
        blockId: "b1",
        runId: "run1",
        tier: 1,
        active: true,
        topic: "read",
        summary: "s",
        directMessageIds: ["c1", "r1"],
        effectiveMessageIds: ["c1", "r1"],
        directBlockIds: [],
        compressedTokens: 100,
        generation: "young",
        survivedCount: 0,
        createdAt: Date.now(),
    });
    const out = analyzeCrossFoldRereads({
        originalMessages: messages,
        blocks: state.blocks,
        foldSig: "sig-fix-c",
    });
    assert.equal(out?.liveHitCount ?? 0, 0, "rename_to + cwd must clear folded path cache and prevent false cross-fold reread hit");

    // Top-level rename_file({ cwd, path, rename_to }) also clears folded path cache
    const topRenameMsgs: BiliMessage[] = [
        messages[0]!,
        messages[1]!,
        {
            id: "c2b",
            role: "assistant",
            contentType: "tool-call",
            toolName: "rename_file",
            toolCallId: "tc2b",
            text: JSON.stringify({ cwd: "d:/repo", path: "sub/source.ts", rename_to: "sub/target.ts" }),
        },
        { id: "r2b", role: "tool", contentType: "tool-result", toolName: "rename_file", toolCallId: "tc2b", text: "ok" },
        messages[4]!,
        messages[5]!,
    ];
    const outTop = analyzeCrossFoldRereads({
        originalMessages: topRenameMsgs,
        blocks: state.blocks,
        foldSig: "sig-fix-c-top",
    });
    assert.equal(outTop?.liveHitCount ?? 0, 0, "top-level rename_file rename_to + cwd must also clear folded path cache");
});
