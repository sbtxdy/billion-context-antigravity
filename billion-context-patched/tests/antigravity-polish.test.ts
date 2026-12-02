import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assignRefs, createInitialState, emptyRefMap, type CoreMessage } from "acp-kernel";
import { auditCompressedBlock, formatAuditReceipt } from "../src/compress-audit.ts";
import { clientFamilyOf } from "../src/client-ua-registry.ts";
import { loadOptions } from "../src/config.ts";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import { peekRegistryCostRow, peekRegistryPriceProfile, _resetForTest, _setForTest } from "../src/registry.ts";
import { deriveTitle, startServer } from "../src/server.ts";
import type { Session } from "../src/session.ts";
import { gcSessionFiles } from "../src/session-gc.ts";
import { displaySessionTitle, stripAntigravityTitleEnvelope } from "../src/session-title.ts";
import { DatabaseSync } from "node:sqlite";
import { UnifiedStore } from "../src/storage/store.ts";
import { WEB_CLIENT } from "../src/web/client.ts";
import { renderPage } from "../src/web/page.ts";
import { rmrf } from "./tmp-rm.ts";

// Pin pure-SQLite storage mode explicitly so tests/preload-storage-baseline.mjs
// (which runs under `npm test` with legacy baseline) does not disable SQLite CAS/GC tests.
process.env.BILI_STORAGE_UNIFIED = "sqlite";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");

function makeSession(id: string, opts?: { blocks?: number; lastSeen?: number; contextTokens?: number }): Session {
    const now = opts?.lastSeen ?? Date.now();
    const msgs: CoreMessage[] = [
        { id: `${id}-m1`, role: "user", contentType: "text", text: "A".repeat(1200) },
        { id: `${id}-m2`, role: "assistant", contentType: "text", text: "B".repeat(1200) },
    ];
    const state = createInitialState();
    state.messageRefs = assignRefs(msgs, { existing: emptyRefMap(), nextIndex: 0 }).map;
    if ((opts?.blocks ?? 0) > 0) {
        state.blocks = [{
            blockId: "b1",
            runId: "r1",
            tier: 1,
            summary: "Important retained project summary with decisions and file paths.",
            directMessageIds: [`${id}-m1`, `${id}-m2`],
            effectiveMessageIds: [`${id}-m1`, `${id}-m2`],
            directBlockIds: [],
            compressedTokens: 20,
            createdAt: now,
            survivedCount: 1,
            generation: "young",
            active: true,
            startRef: "m00001",
            endRef: "m00002",
        }];
        state.stats.compressionCount = 1;
    }
    return {
        id,
        meta: { protocol: "google", upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com", title: "<USER_REQUEST>\n测试会话\n</USER_REQUEST>" },
        stats: {
            requests: 2,
            tokensSaved: 0,
            inputTokens: 4000,
            cachedTokens: 3000,
            outputTokens: 200,
            cacheSamples: 2,
            lastInputTokens: 2000,
            contextTokens: opts?.contextTokens ?? 2000,
            compressCreditTokens: 0,
            retrieveCalls: 0,
            retrieveHits: 0,
            retrieveMisses: 0,
            storedBytes: 0,
            storeBytesSaved: 0,
            rangeRestores: 0,
        },
        metadata: { clientHint: "antigravity" },
        state,
        createdAt: now,
        lastSeen: now,
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
        pendingRetrievals: [],
    };
}

function closeServer(server: http.Server): Promise<void> {
    return new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

async function freePort(): Promise<number> {
    const s = http.createServer();
    s.listen(0, "127.0.0.1");
    await once(s, "listening");
    const p = (s.address() as { port: number }).port;
    await closeServer(s);
    return p;
}

test("AC-1: bili-antigravity.json disables effortRouting, enables 7d session GC, and stop script drain exceeds 10s", () => {
    const cfg = JSON.parse(readFileSync(path.join(repoRoot, "bili-antigravity.json"), "utf8")) as {
        compress?: { outputSteering?: { enabled?: boolean; effortRouting?: boolean } };
        sessions?: { gc?: { enabled?: boolean; maxAgeDays?: number } };
    };
    assert.equal(cfg.compress?.outputSteering?.enabled, false, "outputSteering disabled by default");
    assert.equal(cfg.compress?.outputSteering?.effortRouting, false, "effortRouting disabled by default");
    assert.equal(cfg.sessions?.gc?.enabled, true, "safe session GC enabled by default");
    assert.equal(cfg.sessions?.gc?.maxAgeDays, 7, "safe session GC retains 7 days");

    const stopPs1 = readFileSync(path.join(repoRoot, "stop-bili-proxy.ps1"), "utf8");
    const timeoutParamMatch = /\$GracefulTimeoutMs\s*=\s*(\d+)/.exec(stopPs1);
    const loopMatch = /\$i\s*-lt\s*(\d+)/.exec(stopPs1);
    const sleepMatch = /Start-Sleep\s+-Milliseconds\s+(\d+)/.exec(stopPs1);
    assert.ok(sleepMatch && (timeoutParamMatch || loopMatch), "stop-bili-proxy.ps1 has bounded graceful drain polling");
    const totalWaitMs = timeoutParamMatch
        ? Number(timeoutParamMatch[1])
        : Number(loopMatch![1]) * Number(sleepMatch![1]);
    assert.ok(totalWaitMs >= 15_000, `graceful stop wait (${totalWaitMs}ms) must exceed server 10s drain window`);
});

test("AC-2: Cloud Code host maps Gemini->google and Claude->anthropic with -tiered suffix stripping", () => {
    _resetForTest();
    _setForTest(
        {
            "google/gemini-4-hydrogen": { limit: { context: 1_048_576, output: 65_536 } },
            "google/gemini-4-neon": { limit: { context: 1_048_576, output: 65_536 } },
            "anthropic/claude-opus-5-5": { limit: { context: 1_000_000, output: 64_000 } },
            "kunavo/claude-opus-5-5": { limit: { context: 1_000_000, output: 64_000 } },
        },
        {
            "google/gemini-4-hydrogen": { input: 2.0, output: 12.0, cache_read: 0.2 },
            "google/gemini-4-neon": { input: 1.25, output: 10.0, cache_read: 0.125 },
            "anthropic/claude-opus-5-5": { input: 15.0, output: 75.0, cache_read: 1.5, cache_write: 18.75 },
            "kunavo/claude-opus-5-5": { input: 3.5, output: 14.0 },
        },
    );
    try {
        const tiered = peekRegistryCostRow("gemini-4-hydrogen-tiered-xhigh", "daily-cloudcode-pa.googleapis.com");
        assert.ok(tiered, "gemini-4-hydrogen-tiered-xhigh resolves via -tiered + -xhigh stripping");
        assert.equal(tiered!.input, 2.0);
        assert.equal(tiered!.output, 12.0);
        assert.ok(peekRegistryPriceProfile("gemini-4-hydrogen-tiered-xhigh", "daily-cloudcode-pa.googleapis.com"));

        const claude = peekRegistryCostRow("claude-opus-5-5-high", "daily-cloudcode-pa.googleapis.com");
        assert.ok(claude, "claude-opus-5-5-high resolves via anthropic on Cloud Code host");
        assert.equal(claude!.input, 15.0, "must pick official anthropic price instead of third-party relay");
        assert.equal(claude!.output, 75.0);

        const bareHost = peekRegistryCostRow("gemini-4-neon-xhigh", "cloudcode-pa.googleapis.com");
        assert.ok(bareHost, "cloudcode-pa.googleapis.com also maps Gemini models to google");
        assert.equal(bareHost!.input, 1.25);
    } finally {
        _resetForTest();
    }
});

test("AC-3: compress-audit ignores Antigravity system paths and gates acp_rewrite receipt hint on blockOps", () => {
    const sources: CoreMessage[] = [
        {
            id: "m1",
            role: "user",
            contentType: "text",
            text: [
                "Read C:\\Users\\foo\\.gemini\\antigravity\\builtin\\skills\\demo\\SKILL.md",
                "Also checked C:\\Users\\foo\\.gemini\\antigravity\\brain\\abc\\.system_generated\\steps\\1\\output.txt",
                "Also checked C:\\Users\\foo\\.gemini\\antigravity\\brain\\abc\\scratch\\probe.py",
                "Edited src/server/admin.ts and src/storage/store.ts for health checks.",
            ].join("\n"),
        },
    ];
    const cleanAudit = auditCompressedBlock(
        "b1",
        "Updated src/server/admin.ts and src/storage/store.ts with health endpoint and CAS compression.",
        sources,
        { knownRefs: new Set(["m00001"]), sourceTokens: 4000 },
    );
    assert.equal(cleanAudit.warningCount, 0, `Antigravity internal paths should not trigger missing_paths: ${JSON.stringify(cleanAudit.findings)}`);

    const missingWorkspaceAudit = auditCompressedBlock(
        "b1",
        "Updated health endpoint and storage without naming any workspace files.",
        sources,
        { knownRefs: new Set(["m00001"]), sourceTokens: 4000 },
    );
    assert.ok(missingWorkspaceAudit.warningCount >= 1);
    const mp = missingWorkspaceAudit.findings.find((f) => f.code === "missing_paths");
    assert.ok(mp, "real workspace paths must still be flagged");
    assert.ok(mp!.message.includes("src/server/admin.ts") && mp!.message.includes("src/storage/store.ts"));
    assert.ok(!mp!.message.includes("SKILL.md") && !mp!.message.includes("output.txt"));

    const receiptNoBlockOps = formatAuditReceipt([missingWorkspaceAudit], { blockOpsEnabled: false });
    assert.ok(receiptNoBlockOps.includes("missing_paths"));
    assert.ok(!receiptNoBlockOps.includes("acp_rewrite"), "must not recommend acp_rewrite when blockOps is disabled");

    const receiptWithBlockOps = formatAuditReceipt([missingWorkspaceAudit], { blockOpsEnabled: true });
    assert.ok(receiptWithBlockOps.includes("acp_rewrite"), "recommends acp_rewrite when blockOps is enabled");
});

test("AC-4: SQLite CAS compresses new blobs transparently, reads legacy sha256 rows, and safe GC preserves compressed sessions", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-ag-polish-ac4-"));
    let store: SessionStore | null = null;
    try {
        // Persist a session with a large repetitive block summary + blockContents via the real SessionStore pipeline
        const blobDir = path.join(dir, "blob-sessions");
        mkdirSync(blobDir, { recursive: true });
        const blobStore = new SessionStore({ dir: blobDir, debounceMs: 0, enabled: true });
        const sBlob = makeSession("s-blob", { blocks: 1 });
        const bigPayload = JSON.stringify({ role: "user", text: "repetitive context payload ".repeat(120) });
        sBlob.state.blocks[0]!.summary = `Detailed summary: ${bigPayload}`;
        sBlob.blockContents.set("b1", { one: null, full: { text: bigPayload, count: 1 } });
        await blobStore.writeNow(sBlob);
        blobStore.closeQuietly();

        // Inspect raw SQLite content table directly + insert a legacy uncompressed sha256 row
        const dbPath = path.join(blobDir, "index.db");
        const legacyText = "legacy uncompressed row ".repeat(30);
        const rawInspect = new DatabaseSync(dbPath);
        try {
            const compressedRows = rawInspect
                .prepare("SELECT algo, byte_len, LENGTH(bytes) AS stored_len FROM content WHERE algo = 'sha256+deflate'")
                .all() as Array<{ algo: string; byte_len: number; stored_len: number }>;
            assert.ok(compressedRows.length >= 1, "expected at least one deflated blob in content table");
            assert.ok(compressedRows.some((r) => r.stored_len < r.byte_len * 0.35), "expected strong deflate shrink ratio");

            rawInspect.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)")
                .run("legacy-hash-1", Buffer.byteLength(legacyText, "utf8"), Buffer.from(legacyText, "utf8"));
        } finally {
            rawInspect.close();
        }

        // Reopen UnifiedStore and verify mixed compressed + legacy readback and disk summary
        const u2 = UnifiedStore.open(dbPath);
        try {
            assert.ok(u2.contentRefCountOfBody("repetitive context payload") >= 1);
            assert.equal(u2.contentRefCountOfBody("legacy uncompressed row"), 1);
            const disk = u2.storageDiskSummary();
            assert.ok(disk.compressedRows >= 1);
            assert.ok(disk.storedBlobBytes < disk.uncompressedBytes);
        } finally {
            u2.close();
        }

        // Reload via SessionStore and confirm byte-identical summary & blockContents roundtrip
        const verifyStore = new SessionStore({ dir: blobDir, debounceMs: 0, enabled: true });
        try {
            const reloaded = verifyStore.loadSync("s-blob", sBlob.meta);
            assert.ok(reloaded);
            assert.equal(reloaded!.state.blocks[0]?.summary, `Detailed summary: ${bigPayload}`);
            assert.equal(reloaded!.blockContents.get("b1")?.full.text, bigPayload);
        } finally {
            verifyStore.closeQuietly();
        }

        // Pure-SQLite safe GC: removes expired never-compressed sessions, keeps compressed and fresh ones
        const gcDir = path.join(dir, "gc-sessions");
        mkdirSync(gcDir, { recursive: true });
        store = new SessionStore({ dir: gcDir, debounceMs: 0, enabled: true });
        const now = Date.now();
        const oldTs = now - 10 * 86_400_000;
        const oldUncompressed = makeSession("s-old-uncomp", { blocks: 0, lastSeen: oldTs });
        const oldCompressed = makeSession("s-old-comp", { blocks: 1, lastSeen: oldTs });
        const freshUncompressed = makeSession("s-fresh-uncomp", { blocks: 0, lastSeen: now });

        await store.writeNow(oldUncompressed);
        await store.writeNow(oldCompressed);
        await store.writeNow(freshUncompressed);

        // Close store briefly so we can backdate updated_at directly in SQLite without lock contention
        store.closeQuietly();
        store = null;
        const rawDb = new DatabaseSync(path.join(gcDir, "index.db"));
        try {
            rawDb.prepare("UPDATE sessions SET updated_at = ? WHERE session_id IN ('s-old-uncomp', 's-old-comp')").run(oldTs);
        } finally {
            rawDb.close();
        }

        store = new SessionStore({ dir: gcDir, debounceMs: 0, enabled: true });
        const res = await gcSessionFiles({ dir: gcDir, store, now, forceEnabled: true, maxAgeDays: 7 });
        assert.equal(res.unifiedRemoved, 1, "exactly 1 expired uncompressed SQLite session removed");
        assert.equal(store.loadSync("s-old-uncomp", oldUncompressed.meta), null, "expired uncompressed session removed");
        assert.ok(store.loadSync("s-old-comp", oldCompressed.meta), "expired COMPRESSED session MUST be preserved");
        assert.ok(store.loadSync("s-fresh-uncomp", freshUncompressed.meta), "fresh uncompressed session MUST be preserved");

        // Regression: in shadow mode, Loop 2 MUST NOT run or bypass Loop 1's disk protection
        const prevUnified = process.env.BILI_STORAGE_UNIFIED;
        const shadowDir = path.join(dir, "shadow-gc");
        mkdirSync(shadowDir, { recursive: true });
        process.env.BILI_STORAGE_UNIFIED = "shadow";
        let shadowStore: SessionStore | null = null;
        try {
            shadowStore = new SessionStore({ dir: shadowDir, debounceMs: 0, enabled: true });
            const sShadow = makeSession("s-shadow-keep", { blocks: 0, lastSeen: oldTs });
            await shadowStore.writeNow(sShadow);
            shadowStore.closeQuietly();
            shadowStore = null;
            // Backdate SQLite row AND plant an unreadable companion file next to the .json envelope
            const rawShadow = new DatabaseSync(path.join(shadowDir, "index.db"));
            try {
                rawShadow.prepare("UPDATE sessions SET updated_at = ? WHERE session_id = 's-shadow-keep'").run(oldTs);
            } finally {
                rawShadow.close();
            }
            shadowStore = new SessionStore({ dir: shadowDir, debounceMs: 0, enabled: true });
            assert.equal(shadowStore.isUnifiedAuthoritative(), false, "shadow mode must not claim SQLite authority");
            const shadowRes = await gcSessionFiles({ dir: shadowDir, store: shadowStore, now, forceEnabled: true, maxAgeDays: 7 });
            assert.equal(shadowRes.unifiedRemoved, 0, "shadow mode must never run pure-SQLite Loop 2");
            assert.ok(shadowStore.loadSync("s-shadow-keep", sShadow.meta), "protected session survives shadow GC");
        } finally {
            shadowStore?.closeQuietly();
            process.env.BILI_STORAGE_UNIFIED = prevUnified;
        }
    } finally {
        store?.closeQuietly();
        rmrf(dir);
    }
});

test("AC-5 & AC-6: title cleaning, Antigravity UA detection, default upstream, health/maintenance APIs, and removed pack routes", async () => {
    // Title cleaning (new sessions + legacy stored titles)
    const derived = deriveTitle([
        { id: "m0", role: "user", contentType: "text", text: "The following is a <SYSTEM_MESSAGE>\nSessionStart hook" },
        { id: "m1", role: "user", contentType: "text", text: "<USER_REQUEST>\n# 日常维护与体检\n帮我检查一下\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n2026-12-02\n</ADDITIONAL_METADATA>" },
    ]);
    assert.equal(derived, "日常维护与体检 帮我检查一下");
    assert.equal(stripAntigravityTitleEnvelope("<USER_REQUEST>\n修复配置同步\n</USER_REQUEST>"), "修复配置同步");
    assert.equal(displaySessionTitle(null, "<USER_REQUEST>\n旧会话标题", "fallback-topic"), "旧会话标题");
    assert.equal(displaySessionTitle(null, "The following is a <SYSTEM_MESSAGE>\nNotice", "fallback-topic"), "fallback-topic");

    // Client UA classification
    assert.equal(clientFamilyOf({ "user-agent": "antigravity/hub/2.37.0" }), "antigravity");

    // Default upstream fallback points to Antigravity Cloud Code
    const prevCfg = process.env.BILI_CONFIG_FILE;
    const prevUp = process.env.ACP_UPSTREAM;
    const dir = mkdtempSync(path.join(tmpdir(), "bili-ag-polish-ac5-"));
    let store: SessionStore | null = null;
    let proxy: http.Server | null = null;
    try {
        process.env.BILI_CONFIG_FILE = path.join(dir, "absent.json");
        delete process.env.ACP_UPSTREAM;
        const opts = loadOptions();
        assert.equal(opts.upstream, "https://daily-cloudcode-pa.googleapis.com");

        // Dashboard HTML + client bundle contracts
        const html = renderPage("http://127.0.0.1:8787", "0.1.218");
        assert.ok(html.includes('id="conflicts-banner"'), "conflicts-banner restored in page.ts");
        assert.ok(html.includes('id="ag-health-storage"'), "health card storage field present");
        assert.ok(html.includes('id="ag-backup-btn"'), "one-click backup button present");
        assert.ok(html.includes('id="ag-gc-btn"'), "one-click safe GC button present");
        assert.ok(WEB_CLIENT.includes("ensureAgCompress"), "Quick Settings targets Antigravity provider compress block");
        assert.ok(!WEB_CLIENT.includes("refreshPackInventory"), "unused prompt-pack inventory code removed");
        assert.ok(!WEB_CLIENT.includes("quick-pck"), "unused OpenAI prompt_cache_key UI removed");
        assert.ok(!WEB_CLIENT.includes("quick-wm"), "unused pluginFullResendWatermark UI removed");

        // Live admin endpoints: /__bili/dashboard-health, /__bili/storage/gc (mode=safe), /__bili/storage/backup ({}), and /__bili/packs removed
        const sessDir = path.join(dir, "sessions");
        mkdirSync(sessDir, { recursive: true });
        store = new SessionStore({ dir: sessDir, debounceMs: 0, enabled: true });
        _setStoreForTest(store);
        const upstreamPort = await freePort();
        proxy = await startServer({
            ...opts,
            port: 0,
            host: "127.0.0.1",
            upstream: `http://127.0.0.1:${upstreamPort}`,
            debug: false,
            passthrough: false,
            logFile: path.join(dir, "test-bili.log"),
        });
        await once(proxy, "listening");
        const port = (proxy.address() as { port: number }).port;

        const healthRes = await fetch(`http://127.0.0.1:${port}/__bili/dashboard-health`);
        assert.equal(healthRes.status, 200);
        const health = await healthRes.json() as { ok: boolean; storage: { totalBytes: number } | null; antigravity: { effortRouting: boolean }; diagnostics: { warnCount: number; errorCount: number } };
        assert.equal(health.ok, true);
        assert.ok(health.storage && typeof health.storage.totalBytes === "number");
        assert.equal(typeof health.antigravity.effortRouting, "boolean");
        assert.equal(typeof health.diagnostics.warnCount, "number");

        const gcRes = await fetch(`http://127.0.0.1:${port}/__bili/storage/gc`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ mode: "safe" }),
        });
        assert.equal(gcRes.status, 200);
        const gcJson = await gcRes.json() as { ok: boolean; mode: string; removedSessions: number };
        assert.equal(gcJson.ok, true);
        assert.equal(gcJson.mode, "safe");

        const backupRes = await fetch(`http://127.0.0.1:${port}/__bili/storage/backup`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "",
        });
        assert.equal(backupRes.status, 200);
        const backupJson = await backupRes.json() as { ok: boolean; path: string };
        assert.equal(backupJson.ok, true);
        assert.ok(backupJson.path.length > 0);

        const packsRes = await fetch(`http://127.0.0.1:${port}/__bili/packs`);
        assert.notEqual(packsRes.status, 200, "removed /__bili/packs endpoint must not return 200");
    } finally {
        if (proxy) await closeServer(proxy);
        _resetStoreForTest();
        store?.closeQuietly();
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE; else process.env.BILI_CONFIG_FILE = prevCfg;
        if (prevUp === undefined) delete process.env.ACP_UPSTREAM; else process.env.ACP_UPSTREAM = prevUp;
        rmrf(dir);
    }
});
