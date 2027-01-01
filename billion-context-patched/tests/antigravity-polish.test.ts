import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { assignRefs, createInitialState, emptyRefMap, type CoreMessage } from "acp-kernel";
import { mergeCompress } from "../src/compress-settings.ts";
import { auditCompressedBlock, formatAuditReceipt } from "../src/compress-audit.ts";
import { clientFamilyOf } from "../src/client-ua-registry.ts";
import { loadOptions } from "../src/config.ts";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import { peekRegistryCostRow, peekRegistryPriceProfile, _resetForTest, _setForTest } from "../src/registry.ts";
import { startServer } from "../src/server.ts";
import type { Session } from "../src/session.ts";
import { gcSessionFiles } from "../src/session-gc.ts";
import { deriveTitle, displaySessionTitle, stripAntigravityTitleEnvelope } from "../src/session-title.ts";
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

test("AC-1: bili-antigravity.json enables 3d/5d/12h-archived session GC and stop script drain exceeds 10s", () => {
    const cfg = JSON.parse(readFileSync(path.join(repoRoot, "bili-antigravity.json"), "utf8")) as {
        sessions?: { gc?: { enabled?: boolean; maxAgeDays?: number; maxAgeDaysWithBlocks?: number; archivedMaxAgeHours?: number } };
    };
    assert.equal(cfg.sessions?.gc?.enabled, true, "safe session GC enabled by default");
    assert.equal(cfg.sessions?.gc?.maxAgeDays, 3, "safe session GC retains 3 days");
    assert.equal(cfg.sessions?.gc?.maxAgeDaysWithBlocks, 5, "cold compressed sessions expire after 5 days by default");
    assert.equal(cfg.sessions?.gc?.archivedMaxAgeHours, 12, "archived Antigravity sessions expire after 12 hours by default");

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
        const veryOldTs = now - 20 * 86_400_000;
        const oldUncompressed = makeSession("s-old-uncomp", { blocks: 0, lastSeen: oldTs });
        const oldCompressed = makeSession("s-old-comp", { blocks: 1, lastSeen: oldTs });
        const veryOldCompressed = makeSession("s-very-old-comp", { blocks: 1, lastSeen: veryOldTs });
        veryOldCompressed.metadata.rawInputTokens = 2_500_000; // exceeds 1M uncompressed token cap — must still expire via maxAgeDaysWithBlocks
        const freshUncompressed = makeSession("s-fresh-uncomp", { blocks: 0, lastSeen: now });

        await store.writeNow(oldUncompressed);
        await store.writeNow(oldCompressed);
        await store.writeNow(veryOldCompressed);
        await store.writeNow(freshUncompressed);

        // Close store briefly so we can backdate updated_at directly in SQLite without lock contention
        store.closeQuietly();
        store = null;
        const rawDb = new DatabaseSync(path.join(gcDir, "index.db"));
        try {
            rawDb.prepare("UPDATE sessions SET updated_at = ? WHERE session_id IN ('s-old-uncomp', 's-old-comp')").run(oldTs);
            rawDb.prepare("UPDATE sessions SET updated_at = ? WHERE session_id = 's-very-old-comp'").run(veryOldTs);
        } finally {
            rawDb.close();
        }

        store = new SessionStore({ dir: gcDir, debounceMs: 0, enabled: true });
        // Pass 1: without maxAgeDaysWithBlocks, compressed sessions are preserved regardless of age
        const res = await gcSessionFiles({ dir: gcDir, store, now, forceEnabled: true, maxAgeDays: 7 });
        assert.equal(res.unifiedRemoved, 1, "exactly 1 expired uncompressed SQLite session removed");
        assert.equal(store.loadSync("s-old-uncomp", oldUncompressed.meta), null, "expired uncompressed session removed");
        assert.ok(store.loadSync("s-old-comp", oldCompressed.meta), "10d COMPRESSED session MUST be preserved when withBlocks GC is unset");
        assert.ok(store.loadSync("s-very-old-comp", veryOldCompressed.meta), "20d COMPRESSED session MUST be preserved when withBlocks GC is unset");
        assert.ok(store.loadSync("s-fresh-uncomp", freshUncompressed.meta), "fresh uncompressed session MUST be preserved");

        // Pass 2: fractional <1 day (e.g. 0.5) must NOT floor to 0ms and wipe compressed sessions
        const resFrac = await gcSessionFiles({ dir: gcDir, store, now, forceEnabled: true, maxAgeDays: 7, maxAgeDaysWithBlocks: 0.5 });
        assert.equal(resFrac.unifiedRemoved, 0, "fractional <1 day maxAgeDaysWithBlocks must be treated as disabled, not 0ms");
        assert.ok(store.loadSync("s-very-old-comp", veryOldCompressed.meta), "20d compressed session survives invalid fractional threshold");

        // Pass 3: with maxAgeDaysWithBlocks=14, 20d compressed session expires (even >1M rawInputTokens) while 10d compressed survives
        const resDual = await gcSessionFiles({ dir: gcDir, store, now, forceEnabled: true, maxAgeDays: 7, maxAgeDaysWithBlocks: 14 });
        assert.equal(resDual.unifiedRemoved, 1, "exactly 1 20d compressed session removed under 14d dual-threshold GC");
        assert.equal(store.loadSync("s-very-old-comp", veryOldCompressed.meta), null, "20d cold compressed session removed");
        assert.ok(store.loadSync("s-old-comp", oldCompressed.meta), "10d compressed session (<14d) MUST survive");
        assert.ok(store.loadSync("s-fresh-uncomp", freshUncompressed.meta), "fresh uncompressed session MUST survive");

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
        const health = await healthRes.json() as { ok: boolean; storage: { totalBytes: number } | null; antigravity: { snipEnabled: boolean }; diagnostics: { warnCount: number; errorCount: number } };
        assert.equal(health.ok, true);
        assert.ok(health.storage && typeof health.storage.totalBytes === "number");
        assert.equal(typeof health.antigravity.snipEnabled, "boolean");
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

test("AC-H5: dashboard Quick Config reads and writes all compress controls consistently under Antigravity provider override", async () => {
    const html = renderPage("http://127.0.0.1:8787", "0.1.218");
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch, "renderPage must include inline <script>");
    const scriptCode = scriptMatch![1]!;

    const AG_KEY = "https://daily-cloudcode-pa.googleapis.com";

    async function runDashboardConfigVm(initialDoc: Record<string, unknown>) {
        class MockEl {
            private _id = "";
            get id(): string { return this._id; }
            set id(v: string) {
                this._id = String(v);
                if (this._id) byId.set(this._id, this);
            }
            tagName: string;
            hidden = false;
            disabled = false;
            checked = false;
            value = "";
            type = "";
            textContent = "";
            innerHTML = "";
            className = "";
            style: Record<string, string> = {};
            dataset: Record<string, string> = {};
            children: MockEl[] = [];
            listeners = new Map<string, Array<(ev: unknown) => void>>();
            parentElement: MockEl | null = null;
            classList = {
                set: new Set<string>(),
                add: (...cls: string[]) => cls.forEach((c) => this.classList.set.add(c)),
                remove: (...cls: string[]) => cls.forEach((c) => this.classList.set.delete(c)),
                toggle: (c: string, force?: boolean) => {
                    if (force === undefined) {
                        if (this.classList.set.has(c)) this.classList.set.delete(c);
                        else this.classList.set.add(c);
                    } else if (force) this.classList.set.add(c);
                    else this.classList.set.delete(c);
                },
                contains: (c: string) => this.classList.set.has(c),
            };
            constructor(tag = "div") { this.tagName = tag.toUpperCase(); }
            setAttribute(k: string, v: string) { if (k === "id") this.id = String(v); }
            getAttribute() { return null; }
            removeAttribute() {}
            appendChild(child: MockEl) {
                child.parentElement = this;
                this.children.push(child);
                if (child.id) byId.set(child.id, child);
                return child;
            }
            get options(): MockEl[] { return this.children; }
            get lastChild(): MockEl | null { return this.children[this.children.length - 1] ?? null; }
            removeChild(child: MockEl | null) {
                if (!child) return null;
                const idx = this.children.indexOf(child);
                if (idx >= 0) this.children.splice(idx, 1);
                return child;
            }
            append(...nodes: Array<MockEl | string>) {
                for (const n of nodes) {
                    if (typeof n === "string") {
                        const t = new MockEl("#text");
                        t.textContent = n;
                        this.appendChild(t);
                    } else {
                        this.appendChild(n);
                    }
                }
            }
            replaceChildren(...nodes: MockEl[]) {
                this.children = [];
                for (const n of nodes) this.appendChild(n);
            }
            addEventListener(type: string, fn: (ev: unknown) => void) {
                const list = this.listeners.get(type) ?? [];
                list.push(fn);
                this.listeners.set(type, list);
            }
            dispatchEvent(ev: { type: string }) {
                const eventObj = { target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...ev };
                for (const fn of this.listeners.get(ev.type) ?? []) fn(eventObj);
            }
            querySelector(sel: string) { return sel.startsWith("#") ? byId.get(sel.slice(1)) ?? null : null; }
            querySelectorAll(sel: string) {
                if (sel.startsWith("#")) {
                    const el = byId.get(sel.slice(1));
                    return el ? [el] : [];
                }
                return [];
            }
            closest() { return null; }
            focus() {}
            blur() {}
        }

        const byId = new Map<string, MockEl>();
        for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
            const el = new MockEl();
            el.id = m[1]!;
            byId.set(el.id, el);
        }
        const cfgPayload = {
            path: "D:\\demo\\bili-antigravity.json",
            raw: JSON.stringify(initialDoc, null, 2),
            passthrough: { enabled: false, source: null },
            compress: initialDoc.compress ?? null,
            providers: initialDoc.providers ?? {},
        };
        const storage = new Map<string, string>();
        const mockDoc = {
            hidden: false,
            documentElement: new MockEl("html"),
            body: new MockEl("body"),
            getElementById: (id: string) => byId.get(id) ?? null,
            createElement: (tag: string) => new MockEl(tag),
            createTextNode: (text: string) => { const e = new MockEl("#text"); e.textContent = text; return e; },
            querySelector: (sel: string) => (sel.startsWith("#") ? byId.get(sel.slice(1)) ?? null : null),
            querySelectorAll: () => [],
            addEventListener: () => {},
        };
        const mockWin: Record<string, unknown> = {
            document: mockDoc,
            location: { hash: "#/config", href: "http://127.0.0.1:8787/#/config", origin: "http://127.0.0.1:8787", pathname: "/" },
            navigator: { language: "zh-CN", clipboard: { writeText: async () => {} } },
            localStorage: {
                getItem: (k: string) => storage.get(k) ?? null,
                setItem: (k: string, v: string) => { storage.set(k, String(v)); },
                removeItem: (k: string) => { storage.delete(k); },
            },
            addEventListener: () => {},
            history: { replaceState: () => {}, pushState: () => {} },
            matchMedia: () => ({ matches: false, addEventListener: () => {} }),
            requestAnimationFrame: (fn: () => void) => { fn(); return 1; },
            setTimeout: () => 1,
            clearTimeout: () => {},
            setInterval: () => 1,
            clearInterval: () => {},
            fetch: async (url: string) => {
                if (url.endsWith("/config")) {
                    return { ok: true, status: 200, json: async () => cfgPayload, text: async () => JSON.stringify(cfgPayload) };
                }
                if (url.endsWith("/pricing")) {
                    return { ok: true, status: 200, json: async () => ({ models: [] }), text: async () => '{"models":[]}' };
                }
                return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
            },
            URLSearchParams,
            AbortController,
            Event: class { type: string; constructor(t: string) { this.type = t; } },
            console,
            Date,
            Math,
            JSON,
            Promise,
            Set,
            Map,
            RegExp,
            Error,
            Object,
            Array,
            Number,
            String,
            Boolean,
            encodeURIComponent,
            decodeURIComponent,
        };
        mockWin.window = mockWin;
        mockWin.self = mockWin;
        mockWin.globalThis = mockWin;

        vm.runInNewContext(scriptCode, mockWin, { timeout: 5000 });
        for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
        return byId;
    }

    // Part A: Antigravity provider present -> read agCp ?? cp, write into agCp consistently with mergeCompress
    const agDoc = {
        compress: {
            absorb: { enabled: true, mediaOnly: true },
            requireNudge: true,
            requireRecommendation: false,
            messageTimestamps: true,
            preserveRecentMessages: 4,
            minSummaryLength: 80,
            protectedTools: ["top_tool"],
            neverPreserveRecentTools: ["read"],
            nudgeGrowthTokens: 60000,
            promptPack: "lean",
        },
        providers: {
            [AG_KEY]: {
                compress: {
                    absorb: { enabled: false },
                    requireRecommendation: true,
                    messageTimestamps: false, // stale inert provider-level value ignored & stripped on save
                    preserveRecentMessages: 6,
                    minSummaryLength: 120,
                    protectedTools: ["ag_tool_1", "ag_tool_2"],
                    neverPreserveRecentTools: ["search_context"],
                    nudgeGrowthTokens: 180000,
                    tierNudgeTokens: { t1: 220000 },
                },
            },
        },
    };
    const byId = await runDashboardConfigVm(agDoc);
    assert.equal(byId.get("quick-ag-scope")!.hidden, false, "Antigravity scope notice must be shown");
    assert.equal(byId.get("quick-absorb")!.checked, false, "provider absorb.enabled=false overrides top-level true");
    assert.equal(byId.get("quick-require-nudge")!.checked, true, "inherits top-level requireNudge=true when provider omits it");
    assert.equal(byId.get("quick-require-rec")!.checked, true, "reads provider requireRecommendation=true");
    assert.equal(byId.get("quick-message-ts")!.checked, true, "reads top-level messageTimestamps=true and ignores stale provider key");
    assert.equal(byId.get("quick-pack")!.value, "lean", "inherits top-level promptPack when provider omits it");
    assert.equal(byId.get("quick-prm")!.value, "6");
    assert.equal(byId.get("quick-sumfloor")!.value, "120");
    assert.equal(byId.get("quick-ptools")!.value, "ag_tool_1, ag_tool_2");
    assert.equal(byId.get("quick-never")!.value, "search_context");
    assert.equal(byId.get("quick-nudge")!.value, "180000");
    assert.equal(byId.get("quick-tiers-t1")!.value, "220000");

    // Mutate all compress.* controls and verify writes land on providers[AG].compress and match runtime mergeCompress
    byId.get("quick-absorb")!.checked = true;
    byId.get("quick-absorb")!.dispatchEvent({ type: "change" });
    byId.get("quick-require-nudge")!.checked = false;
    byId.get("quick-require-nudge")!.dispatchEvent({ type: "change" });
    byId.get("quick-require-rec")!.checked = false;
    byId.get("quick-require-rec")!.dispatchEvent({ type: "change" });
    byId.get("quick-message-ts")!.checked = false;
    byId.get("quick-message-ts")!.dispatchEvent({ type: "change" });
    byId.get("quick-message-ts")!.checked = true;
    byId.get("quick-message-ts")!.dispatchEvent({ type: "change" });
    byId.get("quick-pack")!.value = "default";
    byId.get("quick-pack")!.dispatchEvent({ type: "change" });
    byId.get("quick-prm")!.value = "8";
    byId.get("quick-prm")!.dispatchEvent({ type: "change" });
    byId.get("quick-sumfloor")!.value = "95";
    byId.get("quick-sumfloor")!.dispatchEvent({ type: "change" });
    byId.get("quick-ptools")!.value = "read_file, edit_file";
    byId.get("quick-ptools")!.dispatchEvent({ type: "change" });
    byId.get("quick-never")!.value = "bash, grep";
    byId.get("quick-never")!.dispatchEvent({ type: "change" });

    const edited = JSON.parse(byId.get("cfg-file-edit")!.value) as {
        compress: Record<string, unknown>;
        providers: Record<string, { compress: Record<string, unknown> }>;
    };
    const agAfter = edited.providers[AG_KEY]!.compress;
    assert.equal((agAfter.absorb as { enabled?: boolean })?.enabled, true);
    assert.equal(agAfter.requireNudge, false, "unchecking requireNudge with top-level=true must write explicit provider false");
    assert.equal(agAfter.messageTimestamps, undefined, "saving quick-message-ts strips inert provider-level messageTimestamps");
    assert.equal(agAfter.promptPack, "default", "switching pack to default with top-level=lean must write explicit provider default");
    assert.equal(agAfter.preserveRecentMessages, 8);
    assert.equal(agAfter.minSummaryLength, 95);
    assert.deepEqual(agAfter.protectedTools, ["read_file", "edit_file"]);
    assert.deepEqual(agAfter.neverPreserveRecentTools, ["bash", "grep"]);
    // Top-level compress stays intact for other routes (and receives messageTimestamps writes)
    assert.equal(edited.compress.preserveRecentMessages, 4);
    assert.deepEqual(edited.compress.protectedTools, ["top_tool"]);
    assert.equal(edited.compress.messageTimestamps, undefined);

    // Runtime mergeCompress agrees 100% with the UI state
    const merged = mergeCompress(edited.compress as never, agAfter as never);
    assert.equal(merged.absorb?.enabled, true);
    assert.equal(merged.absorb?.mediaOnly, true);
    assert.equal(merged.requireNudge, false);
    assert.equal(merged.requireRecommendation, false);
    assert.equal(merged.messageTimestamps, undefined, "default-on timestamps leave override unset");
    assert.equal(merged.promptPack, "default");
    assert.equal(merged.preserveRecentMessages, 8);
    assert.equal(merged.minSummaryLength, 95);
    assert.deepEqual(merged.protectedTools, ["read_file", "edit_file"]);
    assert.deepEqual(merged.neverPreserveRecentTools, ["bash", "grep"]);

    const providerNever = byId.get("quick-never")!;
    providerNever.value = "[]";
    providerNever.dispatchEvent({ type: "change" });
    const readProviderNever = () => JSON.parse(byId.get("cfg-file-edit")!.value).providers[AG_KEY].compress.neverPreserveRecentTools;
    assert.deepEqual(readProviderNever(), [], "explicit empty list overrides inherited exclusions");
    assert.equal(providerNever.value, "[]");
    providerNever.value = "";
    providerNever.dispatchEvent({ type: "change" });
    assert.equal(readProviderNever(), undefined, "clearing the provider field restores inheritance");
    assert.equal(providerNever.value, "read");

    // Unchecking quick-message-ts writes explicit false to top-level compress and disables via mergeCompress
    byId.get("quick-message-ts")!.checked = false;
    byId.get("quick-message-ts")!.dispatchEvent({ type: "change" });
    const uncheckedEdited = JSON.parse(byId.get("cfg-file-edit")!.value) as { compress: Record<string, unknown> };
    assert.equal(uncheckedEdited.compress.messageTimestamps, false);
    assert.equal(mergeCompress(uncheckedEdited.compress as never, agAfter as never).messageTimestamps, false);

    // Part B: No Antigravity provider -> writes go cleanly to top-level compress
    const plainById = await runDashboardConfigVm({ compress: {} });
    assert.equal(plainById.get("quick-ag-scope")!.hidden, true);
    plainById.get("quick-require-nudge")!.checked = true;
    plainById.get("quick-require-nudge")!.dispatchEvent({ type: "change" });
    plainById.get("quick-prm")!.value = "5";
    plainById.get("quick-prm")!.dispatchEvent({ type: "change" });
    const plainEdited = JSON.parse(plainById.get("cfg-file-edit")!.value) as { compress?: Record<string, unknown> };
    assert.equal(plainEdited.compress?.requireNudge, true);
    assert.equal(plainEdited.compress?.preserveRecentMessages, 5);

    const plainNever = plainById.get("quick-never")!;
    const legacyList = ["decompress", "search_context", "read", "bash"];
    plainNever.value = legacyList.join(", ");
    plainNever.dispatchEvent({ type: "change" });
    assert.deepEqual(JSON.parse(plainById.get("cfg-file-edit")!.value).compress.neverPreserveRecentTools, legacyList,
        "the previous four-tool default is now an explicit override and must survive saving");
    assert.equal(plainNever.value, legacyList.join(", "));
    plainNever.value = "";
    plainNever.dispatchEvent({ type: "change" });
    assert.equal(JSON.parse(plainById.get("cfg-file-edit")!.value).compress.neverPreserveRecentTools, undefined);
});
