import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { test } from "node:test";
import { createCore, defaultConfig, type Config } from "acp-kernel";
import type { GoogleContent } from "acp-kernel/wire";
import { applyCompressSettings } from "../src/compress-settings.js";
import { diffRestartRequiredKeys, loadOptions, type ProxyOptions } from "../src/config.js";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.js";
import { _setForTest as setRegistryForTest } from "../src/registry.js";
import { startServer } from "../src/server.js";
import { handleAdminRoute } from "../src/server/admin.js";
import { _resetSessionsForTest, createSession, peekSession } from "../src/session.js";
import { gcSessionFiles } from "../src/session-gc.js";
import { _resetUpstreamAlertsForTest, _resetUpstreamCircuitsForTest } from "../src/upstream-alerts.js";

function makeText(tag: string, chars: number): string {
    const unit = `${tag}: payload line alpha beta gamma delta\n`;
    return unit.repeat(Math.max(1, Math.ceil(chars / unit.length))).slice(0, chars);
}

function rmBestEffort(dir: string): void {
    try {
        rmSync(dir, { recursive: true, force: true });
    } catch {
        // Windows SQLite handle release race
    }
}

async function closeHttp(server: http.Server | null): Promise<void> {
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
}

// ---------------------------------------------------------------------------
// A1 (B1): Preflight fail-fast must roll back batchPrune ledger & lastPreparedModel
// ---------------------------------------------------------------------------
test("A1: Preflight fail-fast rolls back batchPrune ledger and lastPreparedModel so retries are not polluted", async () => {
    _resetSessionsForTest();
    _resetUpstreamAlertsForTest();
    _resetUpstreamCircuitsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});

    const seenMainPayloads: Array<{ model: string; isMain: boolean }> = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const bodyText = Buffer.concat(chunks).toString("utf8");
            let reqModel = "";
            try {
                const parsed = JSON.parse(bodyText) as { model?: string };
                reqModel = typeof parsed.model === "string" ? parsed.model : "";
            } catch { /* ignore */ }
            const isMain = bodyText.includes("Conversation ID: a1-preflight-failfast-rollback");
            seenMainPayloads.push({ model: reqModel, isMain });
            if (reqModel === "claude-tiny-failfast") {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: { message: "context length exceeded during summary" } }));
                return;
            }
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(
                `data: ${JSON.stringify({
                    response: {
                        candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
                        usageMetadata: { promptTokenCount: 180_000, cachedContentTokenCount: 170_000, candidatesTokenCount: 12 },
                    },
                })}\n\n`,
            );
        });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;

    const largeLimit = 512_000;
    // Tiny model window for Model B forces preflight fail-fast (413/502) before forward()
    const tinyFailFastLimit = 1_500;
    const compress = {
        injectTool: true,
        injectNudge: false,
        maxContextLimit: "75%",
        emergencyThresholdPercent: "92%",
        outputHeadroomMaxPct: 0,
        ccr: { enabled: true, minToolTokens: 100_000, excludeTools: ["read_file"] },
        batchPrune: {
            enabled: true,
            dedupReads: true,
            purgeErrorInputs: true,
            preserveRecentMessages: 2,
            errorMinAgeTurns: 2,
            errorInputMinChars: 1500,
            minSavingsTokens: 25_000,
            minCooldownTurns: 8,
            idleColdMinutes: 0,
            snipEnabled: false,
        },
        reconcile: "off" as const,
    };
    let proxy: http.Server | null = null;
    try {
        proxy = await startServer({
            port: 0,
            host: "127.0.0.1",
            upstream: `http://127.0.0.1:${upstreamPort}`,
            routes: {
                [`http://127.0.0.1:${upstreamPort}`]: {
                    compress,
                    models: {
                        "gemini-4-neon-xhigh": { context: largeLimit },
                        "claude-tiny-failfast": { context: tinyFailFastLimit },
                    },
                },
            },
            modelContextLimit: largeLimit,
            kernelConfig: applyCompressSettings(defaultConfig(largeLimit), largeLimit, compress) as Config,
            compress,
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
        const proxyPort = (proxy.address() as AddressInfo).port;

        const fileText = "Showing lines 1-120 of 120\n" + makeText("a1-warm-file", 3_000);
        const errOutput = "Error: compile failed\n" + makeText("a1-err-output", 2_400);
        const tailOverflow = makeText("a1-tail-overflow", 24_000);
        const bloatContents: GoogleContent[] = [
            { role: "user", parts: [{ text: "start task" }] },
            { role: "model", parts: [{ functionCall: { id: "c1", name: "read_file", args: { Path: "src/mod.ts", StartLine: 1, EndLine: 120 } } }] },
            { role: "user", parts: [{ functionResponse: { id: "c1", name: "read_file", response: { output: fileText } } }] },
            { role: "model", parts: [{ functionCall: { id: "ce", name: "run_command", args: { CommandLine: "npm run build" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "ce", name: "run_command", response: { error: errOutput } } }] },
            { role: "user", parts: [{ text: "turn 1" }] },
            { role: "model", parts: [{ text: "ack 1" }] },
            { role: "user", parts: [{ text: "turn 2" }] },
            { role: "model", parts: [{ functionCall: { id: "c2", name: "read_file", args: { Path: "src/mod.ts", StartLine: 1, EndLine: 120 } } }] },
            { role: "user", parts: [{ functionResponse: { id: "c2", name: "read_file", response: { output: fileText } } }] },
            { role: "model", parts: [{ text: "done" }] },
            { role: "user", parts: [{ text: "next step\n" + tailOverflow }] },
        ];

        const sendV1 = async (convId: string, model: string): Promise<Response> => {
            const envelope = {
                project: "proj",
                requestId: `agent/${convId}`,
                model,
                userAgent: "antigravity",
                requestType: "agent",
                request: {
                    contents: bloatContents,
                    systemInstruction: { parts: [{ text: `<user_information>\nConversation ID: ${convId}\n</user_information>` }] },
                    generationConfig: { maxOutputTokens: 256 },
                },
            };
            return fetch(
                `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1internal:streamGenerateContent?alt=sse`,
                {
                    method: "POST",
                    headers: { "content-type": "application/json", "x-acp-session": convId },
                    body: JSON.stringify(envelope),
                },
            );
        };

        const convId = "a1-preflight-failfast-rollback";
        const r1 = await sendV1(convId, "gemini-4-neon-xhigh");
        assert.equal(r1.status, 200);
        await r1.text();
        assert.equal(seenMainPayloads.length, 1);

        const s = peekSession(convId)!;
        assert.equal(s.transient?.lastPreparedModel, "gemini-4-neon-xhigh");
        assert.equal((s.metadata.batchPrune as { commits?: number } | undefined)?.commits ?? 0, 0);

        // Model B triggers cross-model batchPrune during prepareGoogle, then fails fast in preflight before forward()
        const r2 = await sendV1(convId, "claude-tiny-failfast");
        const r2Body = await r2.text();
        assert.notEqual(r2.status, 200, `expected preflight fail-fast status, got 200: ${r2Body.slice(0, 200)}`);
        assert.match(r2Body, /preflight_compress_failed|exceeds the model window/i);
        assert.equal(seenMainPayloads.filter((p) => p.model === "claude-tiny-failfast" && p.isMain).length, 0, "fail-fast main payload must not reach upstream");

        // Must restore BOTH lastPreparedModel and batchPrune ledger
        assert.equal(s.transient?.lastPreparedModel, "gemini-4-neon-xhigh", "preflight fail-fast must restore lastPreparedModel");
        const bp = s.metadata.batchPrune as { commits?: number; lastModel?: string; committed?: Record<string, unknown> } | undefined;
        assert.equal(bp?.commits ?? 0, 0, "preflight fail-fast must roll back batchPrune commits");
        assert.equal(bp?.lastModel, "gemini-4-neon-xhigh", "preflight fail-fast must restore batchPrune.lastModel");
        assert.equal(Object.keys(bp?.committed ?? {}).length, 0, "preflight fail-fast must clear uncommitted prune stubs");
    } finally {
        await closeHttp(proxy);
        await closeHttp(upstream);
        _resetStoreForTest();
        _resetSessionsForTest();
        setRegistryForTest({});
    }
});

// ---------------------------------------------------------------------------
// A2a (B2-1): Periodic gcSessionFiles skips while storage maintenance is active
//             (both store worker maintenance AND admin HTTP maintenance lock),
//             while admin POST /__bili/storage/gc (mode=safe) does not self-deadlock
// ---------------------------------------------------------------------------
test("A2a: Periodic gcSessionFiles yields to active storage maintenance locks while admin mode=safe stays allowed", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-a2a-gc-lock-"));
    const sessDir = path.join(dir, "sessions");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    const prevSessDir = process.env.BILI_SESSIONS_DIR;
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevJsonWriter = process.env.BILI_STORAGE_JSON_WRITER;
    const prevGc = process.env.BILI_SESSION_GC;
    const prevAge = process.env.BILI_SESSION_MAX_AGE_DAYS;
    process.env.BILI_CONFIG_FILE = path.join(dir, "absent.json");
    process.env.BILI_SESSIONS_DIR = sessDir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_STORAGE_JSON_WRITER = "off";
    process.env.BILI_SESSION_GC = "1";
    process.env.BILI_SESSION_MAX_AGE_DAYS = "1";
    _resetSessionsForTest();

    let store: SessionStore | null = new SessionStore({ dir: sessDir, enabled: true, debounceMs: 0, backgroundIntegrity: false });
    _setStoreForTest(store);
    try {
        const oldTime = Date.now() - 10 * 86_400_000;
        const expiredSess = createSession("a2a-expired-session", { protocol: "google" });
        expiredSess.lastSeen = oldTime;
        expiredSess.lastMessages = [{ id: "m1", role: "user", text: "expired turn", contentType: "text" }];
        await store.writeNow(expiredSess);
        store.closeQuietly();
        store = null;

        const dbPath = path.join(sessDir, "index.db");
        const rawDb = new DatabaseSync(dbPath);
        rawDb.prepare("UPDATE sessions SET updated_at = ? WHERE session_id = ?").run(oldTime, "a2a-expired-session");
        rawDb.close();
        _resetSessionsForTest();
        const liveStore = new SessionStore({ dir: sessDir, enabled: true, debounceMs: 0, backgroundIntegrity: false });
        store = liveStore;
        _setStoreForTest(liveStore);

        // 1. While admin POST /__bili/storage/backup holds storage maintenance lock, periodic gcSessionFiles must skip!
        let backupEntered!: () => void;
        let releaseBackup!: () => void;
        const backupEnteredP = new Promise<void>((r) => { backupEntered = r; });
        const backupGate = new Promise<void>((r) => { releaseBackup = r; });
        const mockStore = Object.assign(Object.create(Object.getPrototypeOf(liveStore)), liveStore, {
            replicasAvailable: () => true,
            unifiedBackupAsync: async () => {
                backupEntered();
                await backupGate;
                return { ok: true, path: path.join(dir, "mock-backup.db"), bytes: 128 };
            },
        });
        _setStoreForTest(mockStore);

        const adminCtx = {
            opts: { host: "127.0.0.1", port: 8787 },
            core: createCore(),
            config: defaultConfig(200_000),
            log: () => {},
            instanceId: "test-a2a",
            instanceStartedAt: Date.now(),
            proxyWatchers: new Set<number>(),
            initialWatcherPid: null,
            bootReady: () => true,
        } as unknown as Parameters<typeof handleAdminRoute>[2];

        const callAdmin = (url: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> =>
            new Promise((resolve) => {
                let status = 200;
                const chunks: Buffer[] = [];
                const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
                    method: "POST",
                    url,
                    headers: { host: "127.0.0.1:8787", "content-type": "application/json" },
                    socket: { remoteAddress: "127.0.0.1" },
                }) as unknown as http.IncomingMessage;
                const res = {
                    writeHead(code: number) { status = code; return this; },
                    end(chunk?: string | Buffer) {
                        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                        resolve({ status, json: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") });
                    },
                } as unknown as http.ServerResponse;
                void handleAdminRoute(req, res, adminCtx);
            });

        const backupReqP = callAdmin("/__bili/storage/backup", {});
        try {
            await backupEnteredP;

            // Periodic sweep during admin backup MUST skip without touching the expired session
            const skippedDuringAdmin = await gcSessionFiles({ dir: sessDir, store: mockStore });
            assert.equal(skippedDuringAdmin.unifiedRemoved, 0, "periodic gcSessionFiles must skip while admin maintenance lock is held");
            assert.ok(liveStore.unifiedListSessionIds()?.includes("a2a-expired-session"), "expired session must remain untouched during active admin backup");
        } finally {
            releaseBackup();
        }
        const backupResp = await backupReqP;
        assert.equal(backupResp.status, 200);

        // 2. While SessionStore worker maintenance is active directly (bypassing admin HTTP), periodic gcSessionFiles must also skip!
        _setStoreForTest(liveStore);
        const maintP = liveStore.unifiedMaintenanceAsync({ tasks: ["quick_check", "integrity_check", "quick_check"], stepYieldMs: 250 });
        const skippedDuringWorker = await gcSessionFiles({ dir: sessDir, store: liveStore });
        assert.equal(skippedDuringWorker.unifiedRemoved, 0, "periodic gcSessionFiles must skip while store worker maintenance is active");
        assert.ok(liveStore.unifiedListSessionIds()?.includes("a2a-expired-session"), "expired session must remain untouched during worker maintenance");
        await liveStore.requestCompactAbortAndWait(5_000);
        await maintP;

        // 3. Admin POST /__bili/storage/gc (mode=safe) holds the admin lock itself and must NOT self-skip
        const safeGcResp = await callAdmin("/__bili/storage/gc", { mode: "safe", archiveAfterDays: 1 });
        assert.equal(safeGcResp.status, 200);
        assert.equal(safeGcResp.json.ok, true);
        assert.equal(safeGcResp.json.unifiedRemoved, 1, "admin mode=safe must not self-deadlock on its own maintenance lock");
        assert.ok(!liveStore.unifiedListSessionIds()?.includes("a2a-expired-session"));
    } finally {
        _resetStoreForTest();
        _resetSessionsForTest();
        store?.closeQuietly();
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE; else process.env.BILI_CONFIG_FILE = prevCfg;
        if (prevSessDir === undefined) delete process.env.BILI_SESSIONS_DIR; else process.env.BILI_SESSIONS_DIR = prevSessDir;
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED; else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevJsonWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER; else process.env.BILI_STORAGE_JSON_WRITER = prevJsonWriter;
        if (prevGc === undefined) delete process.env.BILI_SESSION_GC; else process.env.BILI_SESSION_GC = prevGc;
        if (prevAge === undefined) delete process.env.BILI_SESSION_MAX_AGE_DAYS; else process.env.BILI_SESSION_MAX_AGE_DAYS = prevAge;
        rmBestEffort(dir);
    }
});

// ---------------------------------------------------------------------------
// A2b (B2-2): Periodic gcSessionFiles reclaims retired >=16 KiB text and
//             zero-ref content even when unifiedRemoved === 0
// ---------------------------------------------------------------------------
test("A2b: Periodic gcSessionFiles runs unifiedGc retired/zero-ref cleanup even when no whole session expires", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-a2b-retired-gc-"));
    const sessDir = path.join(dir, "sessions");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    const prevSessDir = process.env.BILI_SESSIONS_DIR;
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevJsonWriter = process.env.BILI_STORAGE_JSON_WRITER;
    const prevGc = process.env.BILI_SESSION_GC;
    const prevAge = process.env.BILI_SESSION_MAX_AGE_DAYS;
    process.env.BILI_CONFIG_FILE = path.join(dir, "absent.json");
    process.env.BILI_SESSIONS_DIR = sessDir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_STORAGE_JSON_WRITER = "off";
    process.env.BILI_SESSION_GC = "1";
    process.env.BILI_SESSION_MAX_AGE_DAYS = "7";
    _resetSessionsForTest();

    let store: SessionStore | null = new SessionStore({ dir: sessDir, enabled: true, debounceMs: 0, backgroundIntegrity: false });
    _setStoreForTest(store);
    try {
        const now = Date.now();
        const activeSess = createSession("a2b-live-session", { protocol: "google" });
        activeSess.lastSeen = now;
        const bigPayload = makeText("a2b-retired-large-text", 24_000);
        activeSess.lastMessages = [
            { id: "m-retire", role: "user", text: bigPayload, contentType: "text" },
            { id: "m-keep", role: "assistant", text: "still active", contentType: "text" },
        ];
        await store.writeNow(activeSess);

        // Rewrite session without m-retire so m-retire becomes retired in SQLite, then age retired_at > 24h
        activeSess.lastMessages = [{ id: "m-keep", role: "assistant", text: "still active", contentType: "text" }];
        await store.writeNow(activeSess);
        store.closeQuietly();
        store = null;

        const dbPath = path.join(sessDir, "index.db");
        const rawDb = new DatabaseSync(dbPath);
        const oldRetiredAt = now - 48 * 3_600_000;
        const upd = rawDb.prepare("UPDATE messages SET retired_at = ? WHERE session_id = ? AND msg_id = ?").run(oldRetiredAt, "a2b-live-session", "m-retire");
        assert.ok(upd.changes >= 1, "expected retired message row to exist");
        // Also seed a dangling zero-ref content row
        rawDb.prepare("INSERT INTO content (hash, algo, byte_len, bytes, refcount) VALUES (?, 'sha256', 12, X'6132622d7a65726f2d726566', 0)").run("a2b-zero-ref-hash");
        rawDb.close();

        store = new SessionStore({ dir: sessDir, enabled: true, debounceMs: 0, backgroundIntegrity: false });
        _setStoreForTest(store);

        // Periodic call: forceEnabled NOT set (simulates server.ts hourly timer)
        const gcRes = await gcSessionFiles({ dir: sessDir, store, now });
        assert.equal(gcRes.unifiedRemoved, 0, "fresh session must not be deleted");
        assert.ok(gcRes.zeroRefDeleted >= 2, `expected both retired >=16KiB blob and zero-ref row to be reclaimed when unifiedRemoved===0, got zeroRefDeleted=${gcRes.zeroRefDeleted}`);

        const checkDb = new DatabaseSync(dbPath, { readOnly: true });
        const zeroLeft = checkDb.prepare("SELECT COUNT(*) AS c FROM content WHERE hash = ?").get("a2b-zero-ref-hash") as { c: number };
        const retiredBigLeft = checkDb.prepare(
            "SELECT COUNT(*) AS c FROM messages m JOIN content c ON c.hash = m.content_hash WHERE m.session_id = ? AND m.msg_id = ? AND c.byte_len >= 16384",
        ).get("a2b-live-session", "m-retire") as { c: number };
        checkDb.close();
        assert.equal(zeroLeft.c, 0, "zero-ref content row must be swept");
        assert.equal(retiredBigLeft.c, 0, "retired >=16KiB text blob must be reclaimed");
    } finally {
        _resetStoreForTest();
        _resetSessionsForTest();
        store?.closeQuietly();
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE; else process.env.BILI_CONFIG_FILE = prevCfg;
        if (prevSessDir === undefined) delete process.env.BILI_SESSIONS_DIR; else process.env.BILI_SESSIONS_DIR = prevSessDir;
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED; else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevJsonWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER; else process.env.BILI_STORAGE_JSON_WRITER = prevJsonWriter;
        if (prevGc === undefined) delete process.env.BILI_SESSION_GC; else process.env.BILI_SESSION_GC = prevGc;
        if (prevAge === undefined) delete process.env.BILI_SESSION_MAX_AGE_DAYS; else process.env.BILI_SESSION_MAX_AGE_DAYS = prevAge;
        rmBestEffort(dir);
    }
});

// ---------------------------------------------------------------------------
// A3 (B3): Hot-reload restart detection covers all 6 startup-frozen nested keys
// ---------------------------------------------------------------------------
test("A3: diffRestartRequiredKeys and live POST /__bili/config/reload flag all 6 startup-frozen nested keys", async () => {
    const cases: Array<{ key: string; next: Record<string, unknown> }> = [
        { key: "sessions.dir", next: { sessions: { dir: "./alt-sessions" } } },
        { key: "persist.enabled", next: { persist: { enabled: false } } },
        { key: "diagnostics.logRetentionHours", next: { diagnostics: { logRetentionHours: 72 } } },
        { key: "diagnostics.logBudgetBytes", next: { diagnostics: { logBudgetBytes: 64 * 1024 * 1024 } } },
        { key: "sessions.warmMax", next: { sessions: { warmMax: 16 } } },
        { key: "sessions.warmMaxBytes", next: { sessions: { warmMaxBytes: 128 * 1024 * 1024 } } },
    ];
    for (const c of cases) {
        const changed = diffRestartRequiredKeys({}, c.next, {});
        assert.deepEqual(changed, [c.key], `modifying ${c.key} must be flagged as restart-required`);
        const reverted = diffRestartRequiredKeys(c.next, c.next, {});
        assert.deepEqual(reverted, [], `identical ${c.key} must produce empty restart diff`);
    }

    // Live POST /__bili/config/reload round-trip for sessions.dir
    const dir = mkdtempSync(path.join(tmpdir(), "bili-a3-reload-"));
    const cfgPath = path.join(dir, "bili.json");
    const sessA = path.join(dir, "sess-a");
    const sessB = path.join(dir, "sess-b");
    mkdirSync(sessA, { recursive: true });
    mkdirSync(sessB, { recursive: true });
    const baseCfg = { debug: false, sessions: { dir: sessA } };
    writeFileSync(cfgPath, JSON.stringify(baseCfg, null, 2), "utf8");

    const prevCfg = process.env.BILI_CONFIG_FILE;
    const prevSessDir = process.env.BILI_SESSIONS_DIR;
    let proxy: http.Server | null = null;
    try {
        process.env.BILI_CONFIG_FILE = cfgPath;
        delete process.env.BILI_SESSIONS_DIR;
        _setStoreForTest(new SessionStore({ enabled: false }));
        const liveOpts = {
            ...loadOptions({}),
            port: 0,
            host: "127.0.0.1",
            upstream: "http://127.0.0.1:9",
            log: false,
            logFile: "off",
            autoUpdate: false,
            autoRestartOnUpdate: false,
            advisoryCheck: false,
            releaseNotesCheck: false,
            mitm: { enabled: false, domains: [] },
        };
        proxy = await startServer(liveOpts);
        await once(proxy, "listening");
        const port = (proxy.address() as AddressInfo).port;

        // Change sessions.dir -> reload must report configRestartRequired=true
        writeFileSync(cfgPath, JSON.stringify({ debug: false, sessions: { dir: sessB } }, null, 2), "utf8");
        const r1 = await fetch(`http://127.0.0.1:${port}/__bili/config/reload`, { method: "POST" });
        assert.equal(r1.status, 200);
        const j1 = await r1.json() as { ok: boolean; configRestartRequired: boolean };
        assert.equal(j1.ok, true);
        assert.equal(j1.configRestartRequired, true, "changing sessions.dir must set configRestartRequired=true");

        // Revert sessions.dir -> reload must clear configRestartRequired=false
        writeFileSync(cfgPath, JSON.stringify(baseCfg, null, 2), "utf8");
        const r2 = await fetch(`http://127.0.0.1:${port}/__bili/config/reload`, { method: "POST" });
        assert.equal(r2.status, 200);
        const j2 = await r2.json() as { ok: boolean; configRestartRequired: boolean };
        assert.equal(j2.ok, true);
        assert.equal(j2.configRestartRequired, false, "reverting sessions.dir must clear configRestartRequired=false");
    } finally {
        await closeHttp(proxy);
        _resetStoreForTest();
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE; else process.env.BILI_CONFIG_FILE = prevCfg;
        if (prevSessDir === undefined) delete process.env.BILI_SESSIONS_DIR; else process.env.BILI_SESSIONS_DIR = prevSessDir;
        rmBestEffort(dir);
    }
});

// ---------------------------------------------------------------------------
// A4 (B5): GET /__bili/dashboard-health redacts $HOME / %USERPROFILE% in
//          configPath, storage.dbPath, and diagnostics.lastBackupPath
// ---------------------------------------------------------------------------
test("A4: /__bili/dashboard-health masks home-directory paths and normalizes dbPath separators", async () => {
    const fakeHome = mkdtempSync(path.join(tmpdir(), "bili-a4-alice-home-"));
    const cfgPath = path.join(fakeHome, ".config", "billion-context", "bili-antigravity.json");
    const sessDir = path.join(fakeHome, ".local", "share", "billion-context", "sessions");
    mkdirSync(path.dirname(cfgPath), { recursive: true });
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(cfgPath, JSON.stringify({ host: "127.0.0.1", port: 8787 }, null, 2), "utf8");

    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    const prevCfg = process.env.BILI_CONFIG_FILE;
    const prevSessDir = process.env.BILI_SESSIONS_DIR;
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    let proxy: http.Server | null = null;
    let store: SessionStore | null = null;
    try {
        process.env.HOME = fakeHome;
        process.env.USERPROFILE = fakeHome;
        process.env.BILI_CONFIG_FILE = cfgPath;
        process.env.BILI_SESSIONS_DIR = sessDir;
        process.env.BILI_STORAGE_UNIFIED = "full";

        store = new SessionStore({ dir: sessDir, enabled: true, debounceMs: 0, backgroundIntegrity: false });
        _setStoreForTest(store);
        const liveOpts = {
            ...loadOptions({}),
            port: 0,
            host: "127.0.0.1",
            upstream: "http://127.0.0.1:9",
            log: false,
            logFile: "off",
            autoUpdate: false,
            autoRestartOnUpdate: false,
            advisoryCheck: false,
            releaseNotesCheck: false,
            mitm: { enabled: false, domains: [] },
        };
        proxy = await startServer(liveOpts);
        await once(proxy, "listening");
        const port = (proxy.address() as AddressInfo).port;

        // Trigger a backup so diagnostics.lastBackupPath is populated too
        const bakRes = await fetch(`http://127.0.0.1:${port}/__bili/storage/backup`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
        });
        assert.equal(bakRes.status, 200);

        const healthRes = await fetch(`http://127.0.0.1:${port}/__bili/dashboard-health`);
        assert.equal(healthRes.status, 200);
        const health = await healthRes.json() as {
            configPath: string;
            storage: { dbPath: string } | null;
            diagnostics: { lastBackupPath: string | null };
        };

        assert.ok(health.storage && typeof health.storage.dbPath === "string");
        assert.ok(typeof health.diagnostics.lastBackupPath === "string" && health.diagnostics.lastBackupPath.length > 0);
        for (const [label, val] of [
            ["configPath", health.configPath],
            ["storage.dbPath", health.storage.dbPath],
            ["diagnostics.lastBackupPath", health.diagnostics.lastBackupPath],
        ] as const) {
            assert.ok(!val.includes(fakeHome), `${label} must not leak raw home path (${fakeHome}), got: ${val}`);
            assert.ok(val.startsWith("~"), `${label} must rewrite home prefix to ~, got: ${val}`);
            assert.ok(!(val.includes("\\") && val.includes("/")), `${label} must not mix path separators, got: ${val}`);
        }
    } finally {
        await closeHttp(proxy);
        _resetStoreForTest();
        store?.closeQuietly();
        if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
        if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE; else process.env.BILI_CONFIG_FILE = prevCfg;
        if (prevSessDir === undefined) delete process.env.BILI_SESSIONS_DIR; else process.env.BILI_SESSIONS_DIR = prevSessDir;
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED; else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        rmBestEffort(fakeHome);
    }
});
