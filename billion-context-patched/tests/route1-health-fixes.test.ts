import assert from "node:assert/strict";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createCore, defaultConfig, defaultPrompts } from "acp-kernel";
import { bindCoreMessageTimestamps, coreMessageTimestamps, messageTimestampSections } from "../src/compress-tool.ts";
import { isGemini4Model } from "../src/cache-ledger.ts";
import { loadOptions } from "../src/config.ts";
import { cacheLedgerLinesMax } from "../src/knobs.ts";
import { _resetStoreForTest, _setStoreForTest, SessionStore } from "../src/persist.ts";
import { redactSecretsInText } from "../src/secret-redact.ts";
import { startServer } from "../src/server.ts";
import { resolveSessionHeadroom, type InitialWindowConfig } from "../src/server/handle-window.ts";
import type { InboundRequest, RequestEnv } from "../src/server/handle-inbound.ts";
import { warnRouteMissIfNew } from "../src/server/routing.ts";
import { _resetSessionsForTest, createSession, type Session } from "../src/session.ts";
import { planIngest, toLegacyLike } from "../src/storage/ingest.ts";
import { UnifiedStore, verifySqliteBackupQuickCheck } from "../src/storage/store.ts";
import { translate } from "../src/web/i18n.ts";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PATCHED_ROOT = path.resolve(TEST_DIR, "..");
const REPO_ROOT = path.resolve(PATCHED_ROOT, "..");

function rmrf(dir: string): void {
    try {
        rmSync(dir, { recursive: true, force: true });
    } catch {
        // best-effort cleanup on Windows
    }
}

function closeServer(server: http.Server): Promise<void> {
    return new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

function makeStoredSession(id: string, opts: { blocks: number; lastSeen: number }): Session {
    const s = createSession(id);
    s.lastSeen = opts.lastSeen;
    s.lastMessages = [{ id: "m1", role: "user", contentType: "text", text: `session ${id}` }];
    if (opts.blocks > 0) {
        s.state.blocks = [{
            blockId: "b1",
            runId: "r1",
            tier: 1,
            summary: "Compressed long-term summary",
            active: true,
            createdAt: opts.lastSeen,
            directMessageIds: ["m0"],
            effectiveMessageIds: ["m0"],
            directBlockIds: [],
            compressedTokens: 1200,
            survivedCount: 1,
            generation: "young",
        }];
    }
    return s;
}

test("Route1-1: POST /__bili/storage/gc mode=safe preserves compressed sessions even when config enables maxAgeDaysWithBlocks", async () => {
    const prevCfg = process.env.BILI_CONFIG_FILE;
    const prevSessDir = process.env.BILI_SESSIONS_DIR;
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const dir = mkdtempSync(path.join(tmpdir(), "bili-route1-safe-gc-"));
    let store: SessionStore | null = null;
    let proxy: http.Server | null = null;
    try {
        const cfgPath = path.join(dir, "bili-antigravity.json");
        const sessDir = path.join(dir, "sessions");
        mkdirSync(sessDir, { recursive: true });
        writeFileSync(cfgPath, JSON.stringify({
            host: "127.0.0.1",
            port: 18787,
            sessions: { gc: { enabled: false, maxAgeDays: 4, maxAgeDaysWithBlocks: 7, subagentMaxAgeHours: 18 } },
        }, null, 2), "utf8");
        process.env.BILI_CONFIG_FILE = cfgPath;
        process.env.BILI_SESSIONS_DIR = sessDir;
        process.env.BILI_STORAGE_UNIFIED = "sqlite";

        const now = Date.now();
        const expiredTs = now - 10 * 86_400_000;
        store = new SessionStore({ dir: sessDir, debounceMs: 0, enabled: true });
        const oldUncomp = makeStoredSession("s-old-uncomp", { blocks: 0, lastSeen: expiredTs });
        const oldComp = makeStoredSession("s-old-comp", { blocks: 1, lastSeen: expiredTs });
        const fresh = makeStoredSession("s-fresh", { blocks: 0, lastSeen: now });
        await store.writeNow(oldUncomp);
        await store.writeNow(oldComp);
        await store.writeNow(fresh);
        const orphan = { one: null, full: { text: "retained orphan", count: 1 } };
        const protectedChildren = ["s-child-folded", "s-child-orphan", "s-child-legacy"];
        for (const id of [...protectedChildren, "s-child-empty"]) {
            const child = makeStoredSession(id, { blocks: id === "s-child-folded" ? 1 : 0, lastSeen: expiredTs });
            child.metadata.antigravitySubagent = true;
            if (id === "s-child-orphan") child.blockContents.set("b2", orphan);
            await store.writeNow(child);
        }
        store.closeQuietly();
        store = null;

        const db = new DatabaseSync(path.join(sessDir, "index.db"));
        try {
            db.prepare("UPDATE sessions SET updated_at = ? WHERE session_id IN ('s-old-uncomp', 's-old-comp')").run(expiredTs);
            db.prepare("UPDATE sessions SET updated_at = ? WHERE session_id LIKE 's-child-%'").run(now - 20 * 3_600_000);
            db.prepare("UPDATE sessions SET orphans_json = ? WHERE session_id = 's-child-legacy'").run(JSON.stringify({ b2: orphan }));
        } finally {
            db.close();
        }

        store = new SessionStore({ dir: sessDir, debounceMs: 0, enabled: true });
        _setStoreForTest(store);
        const opts = loadOptions();
        proxy = await startServer({
            ...opts,
            port: 0,
            host: "127.0.0.1",
            upstream: "http://127.0.0.1:1",
            logFile: path.join(dir, "test.log"),
        });
        await once(proxy, "listening");
        const port = (proxy.address() as { port: number }).port;

        // Manual safe GC button sends { mode: "safe" } without maxAgeDaysWithBlocks:
        // must remove expired uncompressed session while strictly preserving compressed sessions.
        const res = await fetch(`http://127.0.0.1:${port}/__bili/storage/gc`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ mode: "safe" }),
        });
        assert.equal(res.status, 200);
        const json = await res.json() as { ok: boolean; removedSessions: number };
        assert.equal(json.ok, true);
        assert.equal(json.removedSessions, 2, "safe GC removes only the expired uncompressed parent and child");
        assert.equal(store.loadSync("s-old-uncomp", oldUncomp.meta), null, "expired uncompressed session removed");
        assert.equal(store.loadSync("s-child-empty"), null, "uncompressed subagent still uses the short TTL");
        for (const id of protectedChildren) assert.ok(store.loadSync(id), `safe GC must keep ${id}`);
        assert.notEqual(store.loadSync("s-old-comp", oldComp.meta), null, "compressed session MUST be preserved by safe GC");
        assert.notEqual(store.loadSync("s-fresh", fresh.meta), null, "fresh session preserved");

        // Explicit maxAgeDaysWithBlocks still opts into cleaning old compressed sessions
        const resExplicit = await fetch(`http://127.0.0.1:${port}/__bili/storage/gc`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ mode: "safe", maxAgeDaysWithBlocks: 7 }),
        });
        assert.equal(resExplicit.status, 200);
        const jsonExplicit = await resExplicit.json() as { ok: boolean; removedSessions: number };
        assert.equal(jsonExplicit.ok, true);
        assert.equal(jsonExplicit.removedSessions, 4, "explicit maxAgeDaysWithBlocks allows regular and short-cycle block expiry");
        assert.equal(store.loadSync("s-old-comp", oldComp.meta), null);
        for (const id of protectedChildren) assert.equal(store.loadSync(id), null);

        // Settings copy must not falsely claim background sessions.gc never deletes compressed sessions
        const gcLabel = translate("zh-CN", "cfg.q_session_gc");
        assert.ok(!gcLabel.includes("已压缩会话永不删"), `cfg.q_session_gc must match dual-threshold config: ${gcLabel}`);
    } finally {
        if (proxy) {
            proxy.closeAllConnections?.();
            await closeServer(proxy);
        }
        _resetSessionsForTest();
        _resetStoreForTest();
        store?.closeQuietly();
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        if (prevSessDir === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = prevSessDir;
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        rmrf(dir);
    }
});

test("Route1-2: secret-redact scrubs Google OAuth2 ya29 tokens, x-goog-api-key headers, and high-entropy non-JWT Bearer tokens idempotently", () => {
    const fakeYa29 = ["ya29", "a0AfB_byFakeGoogleOAuthToken0123456789abcdefXYZ"].join(".");
    const fakeGoogKey = ["goog", "proxy", "live", "9f8a7b6c5d4e3f2a1b0c"].join("_");
    const fakeBearer = ["oauth2", "live", "8877665544332211aabbccdd"].join("_");
    const sample = [
        `Authorization: Bearer ${fakeYa29}`,
        `{"access_token":"${fakeYa29}"}`,
        `x-goog-api-key: ${fakeGoogKey}`,
        `{"x-goog-api-key": "${fakeGoogKey}"}`,
        `Authorization: Bearer ${fakeBearer}`,
    ].join("\n");

    const first = redactSecretsInText(sample);
    assert.equal(first.changed, true);
    assert.ok(!first.text.includes("byFakeGoogleOAuthToken"), `ya29 token leaked: ${first.text}`);
    assert.ok(!first.text.includes("9f8a7b6c5d4e3f2a1b0c"), `x-goog-api-key leaked: ${first.text}`);
    assert.ok(!first.text.includes("8877665544332211aabbccdd"), `non-JWT Bearer leaked: ${first.text}`);
    assert.ok(first.kinds.includes("google_oauth_token"));

    const second = redactSecretsInText(first.text);
    assert.equal(second.changed, false, "redaction must be strictly idempotent");
    assert.equal(second.text, first.text);

    // Benign prose and placeholders must remain untouched
    const benign = [
        "Authorization: Bearer <YOUR_TOKEN>",
        "Authorization: Bearer your_access_token_here",
        "x-goog-api-key: <YOUR_API_KEY>",
        "See RFC 6750 Bearer Authentication documentation for details.",
    ].join("\n");
    const benignRes = redactSecretsInText(benign);
    assert.equal(benignRes.changed, false, `benign text must not be redacted: ${benignRes.text}`);
    for (const token of ["your_access_token_here_extra", "test_42", "your_live_42"]) {
        const result = redactSecretsInText("Authorization: Bearer " + token);
        assert.ok(result.changed && !result.text.includes(token));
    }
});

test("Route1-3: bili-antigravity.json caps compress.cacheLedgerLinesMax to prevent unbounded metadata bloat", () => {
    const prevCfg = process.env.BILI_CONFIG_FILE;
    const prevEnvCap = process.env.BILI_CACHE_LEDGER_LINES_MAX;
    try {
        const cfgPath = path.join(REPO_ROOT, "bili-antigravity.json");
        const raw = JSON.parse(readFileSync(cfgPath, "utf8")) as { compress?: { cacheLedgerLinesMax?: number } };
        assert.equal(typeof raw.compress?.cacheLedgerLinesMax, "number", "compress.cacheLedgerLinesMax must be configured");
        assert.ok(
            raw.compress!.cacheLedgerLinesMax! >= 512 && raw.compress!.cacheLedgerLinesMax! <= 4096,
            `expected cap in [512, 4096], got ${raw.compress!.cacheLedgerLinesMax}`,
        );
        delete process.env.BILI_CACHE_LEDGER_LINES_MAX;
        process.env.BILI_CONFIG_FILE = cfgPath;
        assert.equal(cacheLedgerLinesMax(), raw.compress!.cacheLedgerLinesMax);
    } finally {
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        if (prevEnvCap === undefined) delete process.env.BILI_CACHE_LEDGER_LINES_MAX;
        else process.env.BILI_CACHE_LEDGER_LINES_MAX = prevEnvCap;
    }
});

test("Route1-4: UnifiedStore.archiveBlock only deletes zero-ref hashes released by that block, not unrelated rows", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-route1-archive-scoped-"));
    const dbPath = path.join(dir, "index.db");
    const archiveDir = path.join(dir, "archive");
    const store = UnifiedStore.open(dbPath);
    try {
        const session = makeStoredSession("s-arch", { blocks: 1, lastSeen: Date.now() });
        store.ingestSession(planIngest(toLegacyLike(session)));
        const db = (store as unknown as { db: { prepare: (sql: string) => { run: (...a: unknown[]) => void; get: (...a: unknown[]) => unknown } } }).db;
        db.prepare("INSERT INTO content (hash, bytes, byte_len, refcount, algo) VALUES (?, ?, ?, 0, 'raw')").run(
            "unrelated-zero-ref-sentinel",
            Buffer.from("sentinel"),
            8,
        );

        const res = store.archiveBlock("s-arch", "b1", { archiveDir });
        assert.equal(res.ok, true);
        const sentinel = db.prepare("SELECT hash FROM content WHERE hash = ?").get("unrelated-zero-ref-sentinel");
        assert.ok(sentinel, "archiveBlock must scope zero-ref cleanup to released hashes instead of full-table DELETE");
    } finally {
        store.close();
        rmrf(dir);
    }
});

test("Route1-5: isGemini4Model recognizes gemini-pro-orchestrator-neon and preserves non-Gemini-4 negatives", () => {
    assert.equal(isGemini4Model("gemini-4-neon-xhigh"), true);
    assert.equal(isGemini4Model("gemini-pro-orchestrator-neon"), true);
    assert.equal(isGemini4Model("models/gemini-pro-orchestrator-neon"), true);
    assert.equal(isGemini4Model("gemini-2.5-pro"), false);
    assert.equal(isGemini4Model("claude-opus-4-6"), false);
});

test("Route1-6a: resolveSessionHeadroom reads Google generationConfig.maxOutputTokens", () => {
    const cfg = defaultConfig(512_000);
    const session = createSession("s-headroom");
    const inbound = {
        parsed: {
            contents: [{ role: "user", parts: [{ text: "hello" }] }],
            generationConfig: { maxOutputTokens: 16_384 },
        },
        providerDestUrl: "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent",
        upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com",
        requestModel: "gemini-4-neon-xhigh",
        v1Meta: { model: "gemini-4-neon-xhigh" },
    } as unknown as InboundRequest;
    const initial: InitialWindowConfig = {
        reqConfig: { ...cfg },
        resolvedNativeWindow: 512_000,
        windowShrinkReason: undefined,
        codexWindowNetsOutput: false,
        nativeFromFallback: false,
        ratchetableWindowModel: undefined,
        reqPrompts: defaultPrompts,
        reqSurface: {},
        reqSurfacePack: "default",
        wsSourceForLog: "config",
        resolvedCcrCfg: undefined,
        resolvedSearchPlanAware: false,
        reqModelId: "gemini-4-neon-xhigh",
    };
    const env = {
        opts: {
            ...loadOptions({}),
            routes: {
                "https://daily-cloudcode-pa.googleapis.com": {
                    models: { "gemini-4-neon-xhigh": { context: 512_000, output: 262_144 } },
                },
            },
        },
        core: createCore({}),
        config: cfg,
        log: () => {},
        instanceId: "test-inst",
        adminCtx: {} as RequestEnv["adminCtx"],
    } as unknown as RequestEnv;

    const result = resolveSessionHeadroom(
        inbound,
        "google",
        initial,
        session,
        session.id,
        0.25,
        { outputHeadroomMaxPct: 0.25 },
        env,
    );
    // With generationConfig.maxOutputTokens=16384 (< 25% of 512k = 128000),
    // reserved headroom must be 16384 (window = 495616), NOT static fallback 128000 (window = 384000).
    assert.equal(result.reqConfig.modelContextLimit, 512_000 - 16_384);
});

test("Route1-6b: verifySqliteBackupQuickCheck opens readOnly and never unlinks a WAL sidecar", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-route1-ro-check-"));
    try {
        const liveDbPath = path.join(dir, "live.db");
        const snapDbPath = path.join(dir, "snap.db");
        const liveDb = new DatabaseSync(liveDbPath);
        try {
            liveDb.exec("PRAGMA journal_mode = WAL");
            liveDb.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
            liveDb.prepare("INSERT INTO t (v) VALUES (?)").run("row-in-wal");
            copyFileSync(liveDbPath, snapDbPath);
            copyFileSync(`${liveDbPath}-wal`, `${snapDbPath}-wal`);
            if (existsSync(`${liveDbPath}-shm`)) copyFileSync(`${liveDbPath}-shm`, `${snapDbPath}-shm`);
        } finally {
            liveDb.close();
        }
        assert.equal(existsSync(`${snapDbPath}-wal`), true, "precondition: snapshot WAL exists");
        const verdict = verifySqliteBackupQuickCheck(snapDbPath);
        assert.equal(verdict.ok, true, `expected quick_check ok: ${verdict.detail}`);
        assert.equal(existsSync(`${snapDbPath}-wal`), true, "read-only quick_check must not checkpoint/unlink -wal on close");
    } finally {
        rmrf(dir);
    }
});

test("Route1-7: hot reload resets routing diagnostic dedup caches and dashboard-health follows opts.upstream", async () => {
    const prevCfg = process.env.BILI_CONFIG_FILE;
    const prevSessDir = process.env.BILI_SESSIONS_DIR;
    const dir = mkdtempSync(path.join(tmpdir(), "bili-route1-reload-"));
    let store: SessionStore | null = null;
    let proxy: http.Server | null = null;
    try {
        const customOrigin = "https://custom-cloudcode.example";
        const cfgPath = path.join(dir, "bili-antigravity.json");
        const sessDir = path.join(dir, "sessions");
        mkdirSync(sessDir, { recursive: true });
        writeFileSync(cfgPath, JSON.stringify({
            host: "127.0.0.1",
            port: 18787,
            upstream: customOrigin,
            compress: { maxContextLimit: "75%", batchPrune: { snipEnabled: false } },
            providers: {
                [customOrigin]: {
                    compress: {
                        maxContextLimit: "82%",
                        batchPrune: { snipEnabled: true },
                    },
                },
            },
        }, null, 2), "utf8");
        process.env.BILI_CONFIG_FILE = cfgPath;
        process.env.BILI_SESSIONS_DIR = sessDir;

        store = new SessionStore({ dir: sessDir, debounceMs: 0, enabled: true });
        _setStoreForTest(store);
        const opts = loadOptions();
        proxy = await startServer({
            ...opts,
            port: 0,
            host: "127.0.0.1",
            upstream: customOrigin,
            logFile: path.join(dir, "test.log"),
        });
        await once(proxy, "listening");
        const port = (proxy.address() as { port: number }).port;

        // dashboard-health must reflect customOrigin provider overrides instead of hardcoded daily-cloudcode-pa
        const hRes = await fetch(`http://127.0.0.1:${port}/__bili/dashboard-health`);
        assert.equal(hRes.status, 200);
        const hJson = await hRes.json() as { antigravity: { snipEnabled: boolean; maxContextLimit: string } };
        assert.equal(hJson.antigravity.snipEnabled, true, "dashboard-health must read provider compress for opts.upstream");
        assert.equal(hJson.antigravity.maxContextLimit, "82%");

        // warnRouteMissIfNew dedupes before reload and re-arms after POST /__bili/config/reload
        const probeOrigin = "https://probe-reload-dedup.example";
        assert.equal(warnRouteMissIfNew(probeOrigin, "gemini-4-neon", [customOrigin], () => {}), true);
        assert.equal(warnRouteMissIfNew(probeOrigin, "gemini-4-neon", [customOrigin], () => {}), false);
        const rRes = await fetch(`http://127.0.0.1:${port}/__bili/config/reload`, { method: "POST" });
        assert.equal(rRes.status, 200);
        assert.equal(warnRouteMissIfNew(probeOrigin, "gemini-4-neon", [customOrigin], () => {}), true, "config reload must reset routing dedup caches");
    } finally {
        if (proxy) {
            proxy.closeAllConnections?.();
            await closeServer(proxy);
        }
        _resetSessionsForTest();
        _resetStoreForTest();
        store?.closeQuietly();
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        if (prevSessDir === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = prevSessDir;
        rmrf(dir);
    }
});

test("Route1-8: boot-bound messageTimestamps prevents hot-reload split before restart", () => {
    const prevCfg = process.env.BILI_CONFIG_FILE;
    const prevEnv = process.env.BILI_MESSAGE_TIMESTAMPS;
    const dir = mkdtempSync(path.join(tmpdir(), "bili-route1-ts-boot-"));
    try {
        const cfgPath = path.join(dir, "bili-antigravity.json");
        writeFileSync(cfgPath, JSON.stringify({ compress: { messageTimestamps: true } }), "utf8");
        process.env.BILI_CONFIG_FILE = cfgPath;
        delete process.env.BILI_MESSAGE_TIMESTAMPS;

        const core = createCore({});
        bindCoreMessageTimestamps(core, false);
        assert.equal(coreMessageTimestamps(core), false);
        // Even though the config file on disk was edited to messageTimestamps: true,
        // callers bound to the running core keep the boot-time value until restart.
        const sections = messageTimestampSections({}, "function", coreMessageTimestamps(core));
        assert.equal(sections?.acpTags, undefined, "boot-bound timestamps=false must ignore hot-reloaded disk toggle");
    } finally {
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        if (prevEnv === undefined) delete process.env.BILI_MESSAGE_TIMESTAMPS;
        else process.env.BILI_MESSAGE_TIMESTAMPS = prevEnv;
        rmrf(dir);
    }
});

test("Route1-9: debug=true logs Google/v1internal contents, functionDeclarations tools, and stream flag", async () => {
    const prevCfg = process.env.BILI_CONFIG_FILE;
    const prevSessDir = process.env.BILI_SESSIONS_DIR;
    const dir = mkdtempSync(path.join(tmpdir(), "bili-route1-debug-log-"));
    let store: SessionStore | null = null;
    let proxy: http.Server | null = null;
    let upstream: http.Server | null = null;
    try {
        const cfgPath = path.join(dir, "bili-antigravity.json");
        const sessDir = path.join(dir, "sessions");
        const logFile = path.join(dir, "debug.log");
        mkdirSync(sessDir, { recursive: true });
        writeFileSync(cfgPath, JSON.stringify({
            host: "127.0.0.1",
            port: 18787,
            debug: true,
            sessions: { gc: { enabled: false } },
        }, null, 2), "utf8");
        process.env.BILI_CONFIG_FILE = cfgPath;
        process.env.BILI_SESSIONS_DIR = sessDir;

        upstream = http.createServer((_req, res) => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(
                `data: ${JSON.stringify({
                    response: {
                        candidates: [{ content: { role: "model", parts: [{ text: "DEBUG_OK" }] }, finishReason: "STOP" }],
                        usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 5, totalTokenCount: 55 },
                    },
                })}\n\n`,
            );
        });
        upstream.listen(0, "127.0.0.1");
        await once(upstream, "listening");
        const upPort = (upstream.address() as { port: number }).port;

        store = new SessionStore({ dir: sessDir, debounceMs: 0, enabled: true });
        _setStoreForTest(store);
        const opts = loadOptions();
        proxy = await startServer({
            ...opts,
            port: 0,
            host: "127.0.0.1",
            upstream: `http://127.0.0.1:${upPort}`,
            debug: true,
            logFile,
        });
        await once(proxy, "listening");
        const port = (proxy.address() as { port: number }).port;

        const body = {
            project: "test-proj",
            model: "gemini-4-neon-xhigh",
            request: {
                systemInstruction: { parts: [{ text: "Conversation ID: 11111111-2222-3333-4444-555555555555\nYou are helpful." }] },
                contents: [{ role: "user", parts: [{ text: "Hello Google debug log!" }] }],
                tools: [{ functionDeclarations: [{ name: "read_file", description: "Read a file" }] }],
            },
        };
        const res = await fetch(`http://127.0.0.1:${port}/v1internal:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
        });
        assert.equal(res.status, 200);
        const text = await res.text();
        assert.ok(text.includes("DEBUG_OK"));

        const logText = readFileSync(logFile, "utf8");
        assert.ok(
            logText.includes("[debug] INCOMING protocol=google(v1internal)") && logText.includes("contents=1"),
            `expected Google v1internal incoming debug line in:\n${logText}`,
        );
        assert.ok(
            logText.includes("[debug] tools=[") && logText.includes("read_file") && logText.includes("msgs=1") && logText.includes("stream=true"),
            `expected Google tools/msgs/stream debug line in:\n${logText}`,
        );
    } finally {
        if (proxy) {
            proxy.closeAllConnections?.();
            await closeServer(proxy);
        }
        if (upstream) {
            upstream.closeAllConnections?.();
            await closeServer(upstream);
        }
        _resetSessionsForTest();
        _resetStoreForTest();
        store?.closeQuietly();
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        if (prevSessDir === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = prevSessDir;
        rmrf(dir);
    }
});
