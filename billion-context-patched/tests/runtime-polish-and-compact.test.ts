import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { createContentStore, createCore, defaultConfig, resolvePrompts, storeOriginal, type Config, type CoreMessage } from "acp-kernel";
import type { GoogleContent } from "acp-kernel/wire";
import {
    _resetAffinityPersistForTest,
    flushPrefixAffinity,
    hydrateAffinityUnified,
} from "../src/affinity-persist.ts";
import { auditCompressedBlock } from "../src/compress-audit.ts";
import { applyCompressSettings } from "../src/compress-settings.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import { RESTART_REQUIRED_CONFIG_KEYS, loadOptions } from "../src/config.ts";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import { prefixAffinity } from "../src/prefix-affinity.ts";
import { startServer } from "../src/server.ts";
import { prepareGoogle } from "../src/server/prepare-google.ts";
import {
    _resetSessionsForTest,
    acquireInFlight,
    closeSessionStorage,
    flushAllSessions,
    getSession,
    initSessions,
    listSessions,
    markDirty,
    releaseInFlight,
} from "../src/session.ts";
import { settleUsageReport } from "../src/cache-ledger.ts";
import { planIngest, toLegacyLike } from "../src/storage/ingest.ts";
import { applyRanges } from "../src/stream.ts";
import { gcSessionFiles } from "../src/session-gc.ts";
import {
    deriveTitle,
    displaySessionTitle,
    extractAntigravityTaskMessage,
    stripAntigravityTitleEnvelope,
} from "../src/session-title.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { UnifiedStore, sha256Hex, verifySqliteBackupQuickCheck, type StorageCompactResult } from "../src/storage/store.ts";
import { runStorageBackupCommand } from "../src/storage-backup-repair.ts";
import { renderPage } from "../src/web/page.ts";
import {
    _resetDiskCacheForTest,
    buildOverview,
    buildSessionDetail,
    buildSessionList,
    buildSessionTree,
} from "../src/web/sessions-data.ts";
import { rmrf } from "./tmp-rm.ts";

// Pin pure-SQLite storage mode explicitly so tests/preload-storage-baseline.mjs
// does not disable unified SQLite tests during full `npm test` runs.
process.env.BILI_STORAGE_UNIFIED = "sqlite";

function makeMessage(id: string, role: "user" | "assistant" | "tool", text: string): CoreMessage {
    return { id, role, contentType: "text", text };
}

async function freePort(): Promise<number> {
    const s = http.createServer();
    s.listen(0, "127.0.0.1");
    await once(s, "listening");
    const port = (s.address() as { port: number }).port;
    await new Promise<void>((resolve) => s.close(() => resolve()));
    return port;
}

async function closeServer(s: http.Server): Promise<void> {
    await new Promise<void>((resolve) => s.close(() => resolve()));
}

function rawHttpRequest(opts: {
    port: number;
    method: string;
    path: string;
    hostHeader: string;
    body?: string;
}): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        const payload = opts.body ?? "";
        const req = http.request(
            {
                hostname: "127.0.0.1",
                port: opts.port,
                method: opts.method,
                path: opts.path,
                headers: {
                    host: opts.hostHeader,
                    "content-type": "application/json",
                    "content-length": Buffer.byteLength(payload, "utf8"),
                },
            },
            (res) => {
                let data = "";
                res.setEncoding("utf8");
                res.on("data", (chunk) => { data += chunk; });
                res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
            },
        );
        req.on("error", reject);
        if (payload) req.write(payload);
        req.end();
    });
}

test("AC-1: subagent and swarm dispatch messages inside SYSTEM_MESSAGE derive readable titles while hooks stay skipped", () => {
    const hookNotice = [
        "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.",
        "",
        "<SYSTEM_MESSAGE>",
        "The following system message was injected by a SessionStart hook:",
        "[agyrs startup snapshot] Workspace: d:\\repo",
        "</SYSTEM_MESSAGE>",
    ].join("\n");

    const delegatedTask = [
        "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.",
        "",
        "<SYSTEM_MESSAGE>",
        "[Message] timestamp=2026-12-02T09:37:23Z sender=f7d2920d-8e3e-4ef3-9dfe-d18e40791d7e priority=MESSAGE_PRIORITY_HIGH content=在仓库 `d:\\demo` 中只读复审 PR #5 和 PR #6 的改动",
        "</SYSTEM_MESSAGE>",
    ].join("\n");

    assert.equal(extractAntigravityTaskMessage(hookNotice), undefined);
    assert.equal(stripAntigravityTitleEnvelope(hookNotice), "");
    assert.equal(
        extractAntigravityTaskMessage(delegatedTask),
        "在仓库 `d:\\demo` 中只读复审 PR #5 和 PR #6 的改动",
    );
    assert.equal(
        stripAntigravityTitleEnvelope(delegatedTask),
        "在仓库 `d:\\demo` 中只读复审 PR #5 和 PR #6 的改动",
    );
    assert.equal(
        displaySessionTitle(null, delegatedTask, null),
        "在仓库 `d:\\demo` 中只读复审 PR #5 和 PR #6 的改动",
    );

    // deriveTitle skips SessionStart hook messages and picks the delegated task
    const title = deriveTitle([
        makeMessage("m1", "user", hookNotice),
        makeMessage("m2", "user", delegatedTask),
    ]);
    assert.equal(title, "在仓库 `d:\\demo` 中只读复审 PR #5 和 PR #6 的改动");

    // Plain SessionStart-only conversation still returns undefined
    assert.equal(deriveTitle([makeMessage("m1", "user", hookNotice)]), undefined);

    // Dual <SYSTEM_MESSAGE> blocks in a single message (SessionStart followed by [Message])
    const dualBlock = [
        "The following is a <SYSTEM_MESSAGE> not actually sent by the user.",
        "",
        "<SYSTEM_MESSAGE>",
        "The following system message was injected by a SessionStart hook:",
        "</SYSTEM_MESSAGE>",
        "",
        "<SYSTEM_MESSAGE>",
        "[Message] timestamp=2026-12-02T10:00:00Z sender=abc content=独立审查双块消息提取逻辑",
        "</SYSTEM_MESSAGE>",
    ].join("\n");
    assert.equal(extractAntigravityTaskMessage(dualBlock), "独立审查双块消息提取逻辑");

    // Normal <USER_REQUEST> continues to work unchanged
    const normalReq = "<USER_REQUEST>\n帮我检查一下今天的代理日志\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>";
    assert.equal(deriveTitle([makeMessage("m1", "user", normalReq)]), "帮我检查一下今天的代理日志");
});

test("AC-2: graceful shutdown flushes prefix-affinity into SQLite before closing storage without fallback or error", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-shutdown-order-"));
    const prevStateDir = process.env.BILI_STATE_DIR;
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    let store: SessionStore | null = null;
    try {
        process.env.BILI_STATE_DIR = dir;
        process.env.BILI_STORAGE_UNIFIED = "sqlite";
        _resetSessionsForTest();
        _resetAffinityPersistForTest();
        prefixAffinity.forget("sess-shutdown-test");

        const sessionsDir = path.join(dir, "sessions");
        mkdirSync(sessionsDir, { recursive: true });
        store = new SessionStore({ dir: sessionsDir, enabled: true, debounceMs: 0 });
        _setStoreForTest(store);
        await initSessions();
        await hydrateAffinityUnified();

        prefixAffinity.note("sess-shutdown-test", 3, "tail-hash-3", ["hash-a", "hash-b", "hash-c"]);

        // Exact server.ts graceful shutdown order: flush sessions keeping DB open -> flush affinity -> close DB
        await flushAllSessions({ closeStorage: false });
        await flushPrefixAffinity();
        closeSessionStorage();

        // Must NOT have demoted onto legacy JSON file
        assert.equal(existsSync(path.join(dir, "prefix-affinity.json")), false);

        // Reopen SQLite independently and confirm the affinity chain persisted into kv_store
        const db = new DatabaseSync(path.join(sessionsDir, "index.db"));
        try {
            const row = db
                .prepare("SELECT value_json FROM kv_store WHERE namespace = 'prefix-affinity' AND key = 'v1'")
                .get() as { value_json: string } | undefined;
            assert.ok(row, "prefix-affinity row must exist in kv_store");
            const doc = JSON.parse(row.value_json) as { entries: Array<{ sessionId: string; depth: number }> };
            const found = doc.entries.find((e) => e.sessionId === "sess-shutdown-test");
            assert.ok(found, "recorded session affinity must survive graceful shutdown in SQLite");
            assert.equal(found!.depth, 3);
        } finally {
            db.close();
        }
    } finally {
        _resetAffinityPersistForTest();
        prefixAffinity.forget("sess-shutdown-test");
        _resetSessionsForTest();
        _resetStoreForTest();
        store?.closeQuietly();
        if (prevStateDir === undefined) delete process.env.BILI_STATE_DIR;
        else process.env.BILI_STATE_DIR = prevStateDir;
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        rmrf(dir);
    }
});

test("AC-3: compress-audit avoids JSON escape fused paths, URLs, and front-loaded directory-dump dominance", () => {
    // Part A: escaped \n / \t / \" and URLs must not produce phantom paths like nserver/archive-inspect.mjs
    const escapedToolOutput = [
        '{"stdout":"modified:\\nserver/archive-inspect.mjs\\nserver/sqlite-inspect.mjs\\tscripts/deploy.mjs"}',
        '{"url":"https://github.com/example-org/example-repo/blob/main/server/ignored-url-file.ts","local":"file:///C:/Users/demo/ignored.md"}',
        '{"win":"C:\\\\node\\\\app.ts","winSingle":"C:\\node\\helper.ts"}',
    ].join("\n");

    const auditClean = auditCompressedBlock(
        "b1",
        "Reviewed server/archive-inspect.mjs, server/sqlite-inspect.mjs, scripts/deploy.mjs, node/app.ts and node/helper.ts.",
        [makeMessage("m1", "tool", escapedToolOutput)],
        { knownRefs: new Set(["m00001"]), sourceTokens: 4000 },
    );
    assert.equal(auditClean.warningCount, 0, `expected zero false missing_paths, got: ${JSON.stringify(auditClean.findings)}`);

    const auditMissing = auditCompressedBlock(
        "b1",
        "Reviewed everything and finished cleanly without naming files.",
        [makeMessage("m1", "tool", escapedToolOutput)],
        { knownRefs: new Set(["m00001"]), sourceTokens: 4000 },
    );
    const mp = auditMissing.findings.find((f) => f.code === "missing_paths");
    assert.ok(mp, "real paths must still be reported when omitted");
    assert.ok(!mp!.message.includes("nserver/"), `must never emit fused nserver/ phantom path: ${mp!.message}`);
    assert.ok(!mp!.message.includes("ignored-url-file.ts"), `must ignore URL path segments: ${mp!.message}`);
    assert.ok(mp!.message.includes("server/archive-inspect.mjs"), `must retain clean server/archive-inspect.mjs: ${mp!.message}`);

    // Adversarial Part A2: O(N) linear time (no catastrophic backtracking), mixed-slash Windows paths,
    // JSON-escaped backslash paths, and URL immediately followed by \npath.
    const adversarialText = [
        '{"stdout":"modified:\\nserver\\\\archive-inspect.mjs"}',
        '{"stdout":"line1\\n\\tserver\\\\win-only.ts"}',
        '{"url":"https://github.com/org/repo/blob/main/url-only.ts\\nserver/after-url.ts"}',
        '{"mixed":"src\\tests/app.ts","mixedJson":"D:\\\\repo\\\\tests/helper.ts"}',
        `${"\\".repeat(30_000)}n${"a".repeat(30_000)}`,
    ].join("\n");
    const t0 = Date.now();
    const advAudit = auditCompressedBlock(
        "b-adv",
        "Reviewed everything cleanly without mentioning any file paths.",
        [makeMessage("m-adv", "tool", adversarialText)],
        { knownRefs: new Set(["m00001"]), sourceTokens: 4000 },
    );
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 300, `sanitizeTextForPathScan must stay linear O(N), took ${elapsedMs}ms`);
    const mpAdv = advAudit.findings.find((f) => f.code === "missing_paths");
    assert.ok(mpAdv);
    const advDetails = mpAdv!.details ?? [];
    assert.ok(!advDetails.some((p) => p.includes("nserver/")), `no fused nserver: ${JSON.stringify(advDetails)}`);
    assert.ok(!advDetails.some((p) => p.includes("ests/app.ts")), `mixed-slash src\\tests/app.ts must not split: ${JSON.stringify(advDetails)}`);
    assert.ok(!advDetails.some((p) => p.includes("url-only.ts")), `URL path must be ignored: ${JSON.stringify(advDetails)}`);
    assert.ok(advDetails.includes("server/after-url.ts"), `path after URL\\n must survive: ${JSON.stringify(advDetails)}`);
    assert.ok(advDetails.includes("repo/tests/helper.ts"), `mixed-slash JSON Windows path must stay intact: ${JSON.stringify(advDetails)}`);
    assert.ok(advDetails.includes("server/win-only.ts"), `escaped \\n\\t Windows path must decode cleanly: ${JSON.stringify(advDetails)}`);
    assert.ok(advDetails.includes("server/archive-inspect.mjs"), `escaped modified:\\n Windows path must decode cleanly: ${JSON.stringify(advDetails)}`);

    // Dedicated check that src\tests/app.ts extracts intact as src/tests/app.ts (not ests/app.ts)
    const mixedAudit = auditCompressedBlock(
        "b-mixed",
        "Reviewed everything cleanly without naming files.",
        [makeMessage("m-mixed", "tool", 'Edited src\\tests/app.ts and D:\\\\repo\\\\tests/helper.ts')],
        { knownRefs: new Set(["m00001"]), sourceTokens: 4000 },
    );
    const mpMixed = mixedAudit.findings.find((f) => f.code === "missing_paths");
    assert.ok(mpMixed && mpMixed.details?.includes("src/tests/app.ts"), `expected intact src/tests/app.ts: ${JSON.stringify(mpMixed)}`);
    assert.ok(mpMixed && mpMixed.details?.includes("repo/tests/helper.ts"), `expected intact repo/tests/helper.ts: ${JSON.stringify(mpMixed)}`);

    // Part B: huge upfront directory listing in msg 0 must not drown out files repeatedly edited in later messages
    const hugeListing = Array.from(
        { length: 400 },
        (_, i) => `docs/listing-${i % 10}/noise.json plugin/plugin.json tests/shell-blackbox/run.mjs ${"x".repeat(650)}`,
    ).join("\n");
    const longHistory: CoreMessage[] = [
        makeMessage("m0", "tool", hugeListing),
        makeMessage("m1", "tool", hugeListing),
    ];
    for (let i = 0; i < 22; i++) {
        longHistory.push(
            makeMessage(`e-${i}`, "assistant", `Updated src/core/engine.ts and src/core/parser.ts in step ${i}.`),
        );
    }

    const longClean = auditCompressedBlock(
        "b2",
        "Refactored src/core/engine.ts and src/core/parser.ts across 22 steps.",
        longHistory,
        { knownRefs: new Set(["m00001"]), sourceTokens: 40_000 },
    );
    assert.equal(longClean.warningCount, 0, `core edited files must outrank upfront noise: ${JSON.stringify(longClean.findings)}`);

    const longMissing = auditCompressedBlock(
        "b2",
        "Completed refactoring work across 22 steps with tests passing.",
        longHistory,
        { knownRefs: new Set(["m00001"]), sourceTokens: 40_000 },
    );
    const mpLong = longMissing.findings.find((f) => f.code === "missing_paths");
    assert.ok(mpLong);
    assert.ok(mpLong!.message.includes("src/core/engine.ts") && mpLong!.message.includes("src/core/parser.ts"));
});

test("AC-4: inline blocks.summary_bytes compresses transparently, legacy rows compact losslessly after backup, and admin endpoint enforces guards", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-compact-ac4-"));
    const prevStateDir = process.env.BILI_STATE_DIR;
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    let store: SessionStore | null = null;
    let proxy: http.Server | null = null;
    try {
        process.env.BILI_STATE_DIR = dir;
        process.env.BILI_STORAGE_UNIFIED = "sqlite";
        const sessionsDir = path.join(dir, "sessions");
        mkdirSync(sessionsDir, { recursive: true });
        const dbPath = path.join(sessionsDir, "index.db");

        // 1. Verify fresh block inline summary_bytes is non-null, compressed with \0BCZ magic, and round-trips exact UTF-8
        const bigSummary = JSON.stringify({
            text: "Structured archive summary payload with repeated diagnostics ".repeat(400),
            count: 42,
        });
        const legacyContentBody = JSON.stringify({
            id: "legacy-msg-1",
            role: "tool",
            contentType: "tool-result",
            text: "Legacy uncompressed content row before deflate rollout ".repeat(600),
        });
        const legacySummaryBody = JSON.stringify({
            text: "Legacy uncompressed inline block summary payload ".repeat(500),
            count: 9,
        });

        const u1 = UnifiedStore.open(dbPath);
        try {
            u1.ingestSession({
                session: {
                    sessionId: "s-compact",
                    createdAt: 1000,
                    updatedAt: 2000,
                    nextBlockId: 3,
                    nextRunId: 1,
                    metaJson: "{}",
                    statsJson: "{}",
                    metadataJson: "{}",
                    kstateJson: "{}",
                    tailJson: "{}",
                    ccrJson: null,
                    orphansJson: null,
                },
                messages: [
                    {
                        seq: 0,
                        msgId: "m0",
                        ref: "m00001",
                        refNum: 1,
                        role: "user",
                        kind: "message",
                        content: JSON.stringify({ id: "m0", role: "user", contentType: "text", text: "hello" }),
                    },
                ],
                refs: [],
                deadRefs: [],
                ccrEntries: [],
                orphansJson: null,
                blocks: [
                    {
                        blockId: "b1",
                        ord: 0,
                        startSeq: 0,
                        endSeq: 0,
                        startRef: 1,
                        endRef: 1,
                        tier: 1,
                        summary: bigSummary,
                        one: null,
                        summaryHash: sha256Hex(bigSummary),
                        oneHash: null,
                        supersedesBlockId: null,
                        active: true,
                        createdAt: 1500,
                        coveredHash: "cov-1",
                        payloadJson: JSON.stringify({ blockId: "b1", directMessageIds: ["m0"], effectiveMessageIds: ["m0"] }),
                    },
                ],
            });
        } finally {
            u1.close();
        }

        // Inspect raw SQLite: fresh b1 stores single-source CAS (summary_bytes=NULL, deflated in content);
        // also seed legacy uncompressed content + legacy plaintext/CJK/\0BCZ duplicate blocks + diverged-CAS safety block + zero-ref orphan
        const legacySumHash = sha256Hex(legacySummaryBody);
        const divergedInlineBody = JSON.stringify({
            text: "Salvage-only inline block summary whose CAS row diverged and must never be dropped ".repeat(30),
            count: 7,
        });
        const raw = new DatabaseSync(dbPath);
        try {
            const b1Row = raw
                .prepare("SELECT b.summary_bytes, c.algo, LENGTH(c.bytes) AS cas_len FROM blocks b JOIN content c ON c.hash = b.summary_hash WHERE b.session_id = 's-compact' AND b.block_id = 'b1'")
                .get() as { summary_bytes: Uint8Array | null; algo: string; cas_len: number };
            assert.equal(b1Row.summary_bytes, null, "fresh b1 must avoid double storage (summary_bytes=NULL, single source in content CAS)");
            assert.equal(b1Row.algo, "sha256+deflate");
            assert.ok(
                b1Row.cas_len < Buffer.byteLength(bigSummary, "utf8") * 0.4,
                `expected >=60% CAS deflate shrink, got ${b1Row.cas_len}/${Buffer.byteLength(bigSummary, "utf8")}`,
            );

            // Seed legacy uncompressed content rows (30 copies with distinct text) + orphan row + legacy duplicate blocks b2/b3/b4 + diverged-CAS block b5
            for (let i = 0; i < 30; i++) {
                const body = `${legacyContentBody}-${i}`;
                const h = sha256Hex(body);
                const buf = Buffer.from(body, "utf8");
                raw.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)")
                    .run(h, buf.byteLength, buf);
                raw.prepare("INSERT INTO messages (session_id, seq, msg_id, ref, ref_num, role, kind, content_hash) VALUES ('s-compact', ?, ?, NULL, NULL, 'tool', 'message', ?)")
                    .run(i + 1, `legacy-${i}`, h);
            }
            const legacySumBuf = Buffer.from(legacySummaryBody, "utf8");
            raw.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)")
                .run(legacySumHash, legacySumBuf.byteLength, legacySumBuf);
            raw.prepare(
                `INSERT INTO blocks (block_id, session_id, ord, start_seq, end_seq, start_ref, end_ref, tier, summary_hash, one_hash, supersedes_block_id, active, created_at, covered_hash, payload_json, summary_bytes)
                 VALUES ('b2', 's-compact', 1, 0, 0, 1, 1, 1, ?, NULL, NULL, 1, 1600, 'cov-2', '{}', ?)`,
            ).run(legacySumHash, legacySumBuf);
            // Legacy UTF-8 multi-byte Chinese block stored with TEXT affinity (<256 chars, >256 UTF-8 bytes)
            const cjkSummaryBody = JSON.stringify({
                text: "这是一段重复的中文压缩摘要记录，用于验证多字节字符按真实字节长度触发无损瘦身压缩。".repeat(4),
                count: 3,
            });
            assert.ok(cjkSummaryBody.length < 256, `cjk char length expected <256, got ${cjkSummaryBody.length}`);
            assert.ok(Buffer.byteLength(cjkSummaryBody, "utf8") >= 256, "cjk UTF-8 byte length must be >=256");
            const cjkSumHash = sha256Hex(cjkSummaryBody);
            raw.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)")
                .run(cjkSumHash, Buffer.byteLength(cjkSummaryBody, "utf8"), Buffer.from(cjkSummaryBody, "utf8"));
            raw.prepare(
                `INSERT INTO blocks (block_id, session_id, ord, start_seq, end_seq, start_ref, end_ref, tier, summary_hash, one_hash, supersedes_block_id, active, created_at, covered_hash, payload_json, summary_bytes)
                 VALUES ('b3', 's-compact', 2, 0, 0, 1, 1, 1, ?, NULL, NULL, 1, 1700, 'cov-3', '{}', ?)`,
            ).run(cjkSumHash, cjkSummaryBody);
            // Legacy block b4 whose CAS row diverged from its inline summary_bytes: compact must NOT drop inline bytes, instead compress in-place with \0BCZ
            const divergedCasText = JSON.stringify({ text: "mismatched cas payload", count: 0 });
            const divergedHash = sha256Hex(divergedInlineBody);
            raw.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)")
                .run(divergedHash, Buffer.byteLength(divergedCasText, "utf8"), Buffer.from(divergedCasText, "utf8"));
            raw.prepare(
                `INSERT INTO blocks (block_id, session_id, ord, start_seq, end_seq, start_ref, end_ref, tier, summary_hash, one_hash, supersedes_block_id, active, created_at, covered_hash, payload_json, summary_bytes)
                 VALUES ('b4', 's-compact', 3, 0, 0, 1, 1, 1, ?, NULL, NULL, 1, 1800, 'cov-4', '{}', ?)`,
            ).run(divergedHash, Buffer.from(divergedInlineBody, "utf8"));
            // Zero-ref orphan row
            const orphanBody = "orphan unused payload ".repeat(50);
            const orphanBuf = Buffer.from(orphanBody, "utf8");
            raw.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 0, 'sha256', ?)")
                .run(sha256Hex(orphanBody), orphanBuf.byteLength, orphanBuf);
        } finally {
            raw.close();
        }

        // 2. Boot live proxy HTTP server and exercise POST /__bili/storage/compact
        store = new SessionStore({ dir: sessionsDir, enabled: true, debounceMs: 0 });
        _setStoreForTest(store);
        assert.ok(store.replicasAvailable());

        const upstreamPort = await freePort();
        const opts = loadOptions({});
        proxy = await startServer({
            ...opts,
            port: 0,
            host: "127.0.0.1",
            upstream: `http://127.0.0.1:${upstreamPort}`,
            debug: false,
            passthrough: false,
            logFile: path.join(dir, "test-compact.log"),
        });
        await once(proxy, "listening");
        const port = (proxy.address() as { port: number }).port;

        // DNS-rebinding Host must be rejected
        const blocked = await rawHttpRequest({
            port,
            method: "POST",
            path: "/__bili/storage/compact",
            hostHeader: `evil.example.com:${port}`,
            body: "{}",
        });
        assert.equal(blocked.status, 403);

        // Invalid vacuum mode must fail fast with 400
        const badVacuum = await rawHttpRequest({
            port,
            method: "POST",
            path: "/__bili/storage/compact?vacuum=invalid",
            hostHeader: `127.0.0.1:${port}`,
            body: "{}",
        });
        assert.equal(badVacuum.status, 400);

        // First compact pass with default `{}`: backs up first, compresses legacy content + legacy block b2, sweeps orphan, defaults to vacuum="none" (never blocks live traffic with exclusive full VACUUM)
        const firstRes = await rawHttpRequest({
            port,
            method: "POST",
            path: "/__bili/storage/compact",
            hostHeader: `127.0.0.1:${port}`,
            body: "{}",
        });
        assert.equal(firstRes.status, 200, `compact failed: ${firstRes.body}`);
        const firstBody = JSON.parse(firstRes.body) as StorageCompactResult & { ok: boolean; backupPath: string };
        assert.equal(firstBody.ok, true);
        assert.ok(typeof firstBody.backupPath === "string" && existsSync(firstBody.backupPath), "pre-compact backup file must exist");
        assert.ok(statSync(firstBody.backupPath).size > 0);
        assert.ok(firstBody.contentCompressed >= 31, `expected >=31 legacy content rows compacted, got ${firstBody.contentCompressed}`);
        assert.equal(firstBody.blocksCompressed, 3, "expected verified b2 + b3 deduplicated to NULL and diverged b4 inline-compressed");
        assert.equal(firstBody.zeroRefDeleted, 1, "expected zero-ref orphan to be collected");
        assert.equal(firstBody.vacuumed, "none");

        // Full VACUUM must be refused with 409 while any request is in flight (both /storage/compact and /storage/gc)
        const busySession = getSession("s-compact-inflight-guard");
        acquireInFlight(busySession);
        try {
            const busyCompactRes = await rawHttpRequest({
                port,
                method: "POST",
                path: "/__bili/storage/compact",
                hostHeader: `127.0.0.1:${port}`,
                body: JSON.stringify({ vacuum: "full" }),
            });
            assert.equal(busyCompactRes.status, 409, `expected 409 while inFlight > 0, got ${busyCompactRes.status}: ${busyCompactRes.body}`);
            const busyCompactBody = JSON.parse(busyCompactRes.body) as { ok: boolean; error: string; inFlight: number };
            assert.equal(busyCompactBody.ok, false);
            assert.ok(busyCompactBody.inFlight >= 1);
            assert.match(busyCompactBody.error, /full VACUUM/i);

            const busyGcRes = await rawHttpRequest({
                port,
                method: "POST",
                path: "/__bili/storage/gc",
                hostHeader: `127.0.0.1:${port}`,
                body: JSON.stringify({ vacuum: "full" }),
            });
            assert.equal(busyGcRes.status, 409, `expected 409 for /storage/gc vacuum=full while inFlight > 0, got ${busyGcRes.status}: ${busyGcRes.body}`);
            const busyGcBody = JSON.parse(busyGcRes.body) as { ok: boolean; error: string; inFlight: number };
            assert.equal(busyGcBody.ok, false);
            assert.ok(busyGcBody.inFlight >= 1);
        } finally {
            releaseInFlight(busySession);
        }

        // Explicit `{ vacuum: "full" }` pass when idle: reclaims freelist pages and shrinks the DB file
        const fullRes = await rawHttpRequest({
            port,
            method: "POST",
            path: "/__bili/storage/compact",
            hostHeader: `127.0.0.1:${port}`,
            body: JSON.stringify({ vacuum: "full" }),
        });
        assert.equal(fullRes.status, 200, `explicit full compact failed: ${fullRes.body}`);
        const fullBody = JSON.parse(fullRes.body) as StorageCompactResult & { ok: boolean };
        assert.equal(fullBody.ok, true);
        assert.equal(fullBody.vacuumed, "full");
        assert.ok(fullBody.bytesAfter < fullBody.bytesBefore, `expected file shrink: ${fullBody.bytesBefore} -> ${fullBody.bytesAfter}`);

        // Third compact pass: idempotent (zero new rows compressed, default vacuum="none")
        const secondRes = await rawHttpRequest({
            port,
            method: "POST",
            path: "/__bili/storage/compact",
            hostHeader: `127.0.0.1:${port}`,
            body: "{}",
        });
        assert.equal(secondRes.status, 200);
        const secondBody = JSON.parse(secondRes.body) as StorageCompactResult & { ok: boolean };
        assert.equal(secondBody.contentCompressed, 0);
        assert.equal(secondBody.blocksCompressed, 0);
        assert.equal(secondBody.zeroRefDeleted, 0);
        assert.equal(secondBody.vacuumed, "none");

        // Close server + store and verify all blocks and messages read back byte-identical
        await closeServer(proxy);
        proxy = null;
        _resetStoreForTest();
        store.closeQuietly();
        store = null;

        const verifyDb = UnifiedStore.open(dbPath);
        try {
            const blocks = verifyDb.getBlocks("s-compact");
            assert.equal(blocks.length, 4);
            assert.equal(blocks[0]!.summary, bigSummary);
            assert.equal(blocks[1]!.summary, legacySummaryBody);
            assert.ok(blocks[2]!.summary.includes("这是一段重复的中文压缩摘要记录"));
            assert.equal(blocks[3]!.summary, divergedInlineBody, "diverged-CAS block must preserve inline summary via fallback compression");
            const msgs = verifyDb.getMessages("s-compact");
            assert.equal(msgs.length, 31);
            assert.equal(msgs[1]!.content, `${legacyContentBody}-0`);
            assert.equal(msgs[30]!.content, `${legacyContentBody}-29`);
        } finally {
            verifyDb.close();
        }
        const inspectAfter = new DatabaseSync(dbPath);
        try {
            const rows = inspectAfter
                .prepare("SELECT block_id, summary_bytes FROM blocks WHERE session_id = 's-compact' ORDER BY block_id")
                .all() as Array<{ block_id: string; summary_bytes: Uint8Array | null }>;
            const byId = new Map(rows.map((r) => [r.block_id, r.summary_bytes]));
            assert.equal(byId.get("b1"), null);
            assert.equal(byId.get("b2"), null, "verified legacy b2 inline copy must be deduplicated to NULL");
            assert.equal(byId.get("b3"), null, "verified legacy CJK b3 inline copy must be deduplicated to NULL");
            const b4Bytes = byId.get("b4");
            assert.ok(b4Bytes && b4Bytes.byteLength > 4 && b4Bytes[0] === 0x00 && b4Bytes[1] === 0x42 && b4Bytes[2] === 0x43 && b4Bytes[3] === 0x5a, "diverged-CAS b4 must retain \\0BCZ-compressed inline copy");
        } finally {
            inspectAfter.close();
        }

        // Dashboard page renders the new compact button
        const html = renderPage(`http://127.0.0.1:${port}`, "0.1.218");
        assert.ok(html.includes('id="ag-compact-btn"'), "dashboard health card must expose compact button");
    } finally {
        if (proxy) await closeServer(proxy);
        _resetStoreForTest();
        store?.closeQuietly();
        if (prevStateDir === undefined) delete process.env.BILI_STATE_DIR;
        else process.env.BILI_STATE_DIR = prevStateDir;
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        rmrf(dir);
    }
});

const SHUTDOWN_FIXTURE = fileURLToPath(new URL("./fixtures/ac-s4-shutdown-order.mts", import.meta.url));

test("AC-S4: real startServer + POST /__bili/shutdown flushes prefix-affinity into SQLite before closing storage", { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-e2e-shutdown-"));
    const cfgDir = path.join(dir, "cfg");
    const dataDir = path.join(dir, "data");
    const cacheDir = path.join(dir, "cache");
    const sessionsDir = path.join(dir, "sessions");
    mkdirSync(cfgDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(sessionsDir, { recursive: true });
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        BILI_STATE_DIR: dir,
        BILI_SESSIONS_DIR: sessionsDir,
        BILI_STORAGE_UNIFIED: "sqlite",
        XDG_CONFIG_HOME: cfgDir,
        XDG_DATA_HOME: dataDir,
        XDG_STATE_HOME: dir,
        XDG_CACHE_HOME: cacheDir,
    };
    delete env.BILI_PARENT_PID;
    const child = spawn(process.execPath, ["--import", "tsx", SHUTDOWN_FIXTURE], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (c) => { stdout += String(c); });
    child.stderr!.on("data", (c) => { stderr += String(c); });
    let exitCode: number | null = null;
    child.on("exit", (code) => { exitCode = code; });
    try {
        const deadline = Date.now() + 25_000;
        let port = 0;
        while (!port && Date.now() < deadline) {
            const m = /^READY (\d+)$/m.exec(stdout);
            if (m) port = Number(m[1]);
            else await new Promise((r) => setTimeout(r, 100));
        }
        assert.ok(port > 0, `shutdown fixture did not emit READY (stderr: ${stderr.slice(-500)})`);

        const res = await fetch(`http://127.0.0.1:${port}/__bili/shutdown`, { method: "POST" });
        assert.equal(res.status, 202, "POST /__bili/shutdown must return 202");

        const exitDeadline = Date.now() + 20_000;
        while (exitCode === null && Date.now() < exitDeadline) {
            await new Promise((r) => setTimeout(r, 100));
        }
        assert.equal(exitCode, 0, `expected clean exit code 0 (stderr: ${stderr.slice(-500)})`);
        assert.equal(existsSync(path.join(dir, "prefix-affinity.json")), false, "must not fall back to legacy prefix-affinity.json");

        const dbPath = path.join(dir, "sessions", "index.db");
        assert.ok(existsSync(dbPath), "index.db must exist after real graceful shutdown");
        const db = new DatabaseSync(dbPath);
        try {
            const row = db
                .prepare("SELECT value_json FROM kv_store WHERE namespace = 'prefix-affinity' AND key = 'v1'")
                .get() as { value_json: string } | undefined;
            assert.ok(row, "prefix-affinity row must be written to kv_store by real /__bili/shutdown");
            const doc = JSON.parse(row.value_json) as { entries: Array<{ sessionId: string; depth: number }> };
            const found = doc.entries.find((e) => e.sessionId === "sess-e2e-shutdown");
            assert.ok(found, "seeded affinity entry must persist into SQLite on real shutdown");
            assert.equal(found!.depth, 4);
        } finally {
            db.close();
        }
    } finally {
        if (exitCode === null && child.pid) {
            child.kill("SIGKILL");
            await once(child, "exit").catch(() => {});
        }
        rmrf(dir);
    }
});

test("AC-S4b: idle POST /__bili/shutdown drains buffered shutdown log lines to logFile before exit", { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-e2e-shutdown-log-"));
    const cfgDir = path.join(dir, "cfg");
    const dataDir = path.join(dir, "data");
    const cacheDir = path.join(dir, "cache");
    const sessionsDir = path.join(dir, "sessions");
    const logFile = path.join(dir, "bili.log");
    mkdirSync(cfgDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(sessionsDir, { recursive: true });
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        BILI_STATE_DIR: dir,
        BILI_SESSIONS_DIR: sessionsDir,
        BILI_STORAGE_UNIFIED: "sqlite",
        BILI_TEST_LOG_FILE: logFile,
        XDG_CONFIG_HOME: cfgDir,
        XDG_DATA_HOME: dataDir,
        XDG_STATE_HOME: dir,
        XDG_CACHE_HOME: cacheDir,
    };
    delete env.BILI_PARENT_PID;
    const child = spawn(process.execPath, ["--import", "tsx", SHUTDOWN_FIXTURE], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (c) => { stdout += String(c); });
    child.stderr!.on("data", (c) => { stderr += String(c); });
    let exitCode: number | null = null;
    child.on("exit", (code) => { exitCode = code; });
    try {
        const deadline = Date.now() + 25_000;
        let port = 0;
        while (!port && Date.now() < deadline) {
            const m = /^READY (\d+)$/m.exec(stdout);
            if (m) port = Number(m[1]);
            else await new Promise((r) => setTimeout(r, 100));
        }
        assert.ok(port > 0, `shutdown fixture did not emit READY (stderr: ${stderr.slice(-500)})`);

        const res = await fetch(`http://127.0.0.1:${port}/__bili/shutdown`, { method: "POST" });
        assert.equal(res.status, 202, "POST /__bili/shutdown must return 202");

        const exitDeadline = Date.now() + 20_000;
        while (exitCode === null && Date.now() < exitDeadline) {
            await new Promise((r) => setTimeout(r, 100));
        }
        assert.equal(exitCode, 0, `expected clean exit code 0 (stderr: ${stderr.slice(-500)})`);
        assert.equal(existsSync(logFile), true, "logFile must exist after idle shutdown");
        const content = readFileSync(logFile, "utf8");
        assert.ok(content.includes("POST /__bili/shutdown — graceful shutdown requested"), `missing shutdown admin log line in:\n${content}`);
        assert.ok(content.includes("rotation-requested (#3544) received — flushing sessions"), `missing shutdown signal log line in:\n${content}`);
    } finally {
        if (exitCode === null && child.pid) {
            child.kill("SIGKILL");
            await once(child, "exit").catch(() => {});
        }
        rmrf(dir);
    }
});

test("AC-S1: compact rotates backups (keep<=3), yields across multi-batch/incompressible rows, guards concurrent 409, and CLI backup tolerates live open DB", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-ac-s1-"));
    const prevStateDir = process.env.BILI_STATE_DIR;
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    let store: SessionStore | null = null;
    let proxy: http.Server | null = null;
    try {
        process.env.BILI_STATE_DIR = dir;
        process.env.BILI_STORAGE_UNIFIED = "sqlite";
        const sessionsDir = path.join(dir, "sessions");
        mkdirSync(sessionsDir, { recursive: true });
        const dbPath = path.join(sessionsDir, "index.db");

        // Seed 1 session + 25 compressible legacy rows + 5 incompressible high-entropy rows
        const u = UnifiedStore.open(dbPath);
        const incompressibleRows: Array<{ hash: string; buf: Buffer }> = [];
        try {
            u.ingestSession({
                session: {
                    sessionId: "s-batch",
                    createdAt: 1000,
                    updatedAt: 2000,
                    nextBlockId: 1,
                    nextRunId: 1,
                    metaJson: "{}",
                    statsJson: "{}",
                    metadataJson: "{}",
                    kstateJson: "{}",
                    tailJson: "{}",
                    ccrJson: null,
                    orphansJson: null,
                },
                messages: [],
                refs: [],
                deadRefs: [],
                ccrEntries: [],
                orphansJson: null,
                blocks: [],
            });
            // Yield test directly on compactStorageAsync with small batchSize=5
            const raw = new DatabaseSync(dbPath);
            try {
                for (let i = 0; i < 25; i++) {
                    const body = `compressible payload line ${i} `.repeat(200);
                    const buf = Buffer.from(body, "utf8");
                    const h = sha256Hex(body);
                    raw.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)").run(h, buf.byteLength, buf);
                    raw.prepare("INSERT INTO messages (session_id, seq, msg_id, ref, ref_num, role, kind, content_hash) VALUES ('s-batch', ?, ?, NULL, NULL, 'tool', 'message', ?)").run(i, `c-${i}`, h);
                }
                for (let i = 0; i < 5; i++) {
                    // Raw high-entropy bytes (all 256 byte values, non-\0BCZ) cannot shrink under deflate
                    const buf = randomBytes(1500);
                    buf[0] = 0x55;
                    const h = sha256Hex(buf.toString("latin1"));
                    incompressibleRows.push({ hash: h, buf });
                    raw.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)").run(h, buf.byteLength, buf);
                    raw.prepare("INSERT INTO messages (session_id, seq, msg_id, ref, ref_num, role, kind, content_hash) VALUES ('s-batch', ?, ?, NULL, NULL, 'tool', 'message', ?)").run(25 + i, `r-${i}`, h);
                }
            } finally {
                raw.close();
            }

            let timerTicks = 0;
            const ticker = setInterval(() => { timerTicks += 1; }, 1);
            try {
                const res = await u.compactStorageAsync({ batchSize: 5, vacuum: "none" });
                assert.equal(res.contentCompressed, 25, "all 25 compressible rows must compact across batches");
                assert.ok(res.contentSavedBytes > 0, "compaction must save bytes");
            } finally {
                clearInterval(ticker);
            }
            // Verify incompressible random rows stayed byte-identical in SQLite
            const rawVerify = new DatabaseSync(dbPath);
            try {
                for (const item of incompressibleRows) {
                    const got = rawVerify.prepare("SELECT bytes FROM content WHERE hash = ?").get(item.hash) as { bytes: Uint8Array };
                    assert.ok(Buffer.from(got.bytes).equals(item.buf), `incompressible row ${item.hash} must stay byte-identical`);
                }
            } finally {
                rawVerify.close();
            }
            // CLI backup command with PRAGMA busy_timeout=5000 succeeds while UnifiedStore holds DB open
            const cliBackup = await runStorageBackupCommand({ dir: sessionsDir, keep: 3, json: true });
            assert.equal(cliBackup.code, 0, `CLI backup failed while store open: ${JSON.stringify(cliBackup)}`);
            void timerTicks;
        } finally {
            u.close();
        }

        // Now test backup rotation (keep=3) + HTTP 409 reentrancy guard via live proxy
        store = new SessionStore({ dir: sessionsDir, enabled: true, debounceMs: 0 });
        _setStoreForTest(store);
        const backupsDir = path.join(sessionsDir, "backups");
        let lastBackupPath = "";
        for (let i = 0; i < 5; i++) {
            const b = store.unifiedBackup(undefined, { keep: 3 });
            assert.ok(b.ok && b.path, `backup #${i} failed`);
            lastBackupPath = b.path!;
        }
        const surviving = readdirSync(backupsDir).filter((f) => /^index-.*\.db$/.test(f));
        assert.ok(surviving.length <= 3, `expected <=3 backups after rotation, got ${surviving.length}: ${surviving.join(", ")}`);
        assert.ok(existsSync(lastBackupPath), "freshly created backup must never be deleted by rotation");

        // Reentrancy guard via live POST /__bili/storage/compact:
        // seed 450 compressible rows so compactStorageAsync spans multiple batches & yields
        const raw2 = new DatabaseSync(dbPath);
        try {
            for (let i = 0; i < 450; i++) {
                const body = `concurrent-guard-row-${i}-`.repeat(120);
                const buf = Buffer.from(body, "utf8");
                const h = sha256Hex(body);
                raw2.prepare("INSERT OR IGNORE INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)").run(h, buf.byteLength, buf);
                raw2.prepare("INSERT INTO messages (session_id, seq, msg_id, ref, ref_num, role, kind, content_hash) VALUES ('s-batch', ?, ?, NULL, NULL, 'tool', 'message', ?)").run(100 + i, `cg-${i}`, h);
            }
        } finally {
            raw2.close();
        }

        const upstreamPort = await freePort();
        proxy = await startServer({
            ...loadOptions({}),
            port: 0,
            host: "127.0.0.1",
            upstream: `http://127.0.0.1:${upstreamPort}`,
            debug: false,
            passthrough: false,
            logFile: path.join(dir, "s1.log"),
        });
        await once(proxy, "listening");
        const port = (proxy.address() as { port: number }).port;

        // Fire two overlapping compact requests (the 2nd arrives while compactInProgress is true)
        const p1 = rawHttpRequest({ port, method: "POST", path: "/__bili/storage/compact?vacuum=none", hostHeader: `127.0.0.1:${port}`, body: "{}" });
        const p2 = rawHttpRequest({ port, method: "POST", path: "/__bili/storage/compact?vacuum=none", hostHeader: `127.0.0.1:${port}`, body: "{}" });
        const [r1, r2] = await Promise.all([p1, p2]);
        const statuses = [r1.status, r2.status].sort((a, b) => a - b);
        assert.deepEqual(statuses, [200, 409], `expected one 200 and one 409 conflict, got ${JSON.stringify([r1, r2])}`);
        const conflictResp = r1.status === 409 ? r1 : r2;
        assert.equal(JSON.parse(conflictResp.body).inProgress, true);
    } finally {
        if (proxy) await closeServer(proxy);
        _resetStoreForTest();
        store?.closeQuietly();
        if (prevStateDir === undefined) delete process.env.BILI_STATE_DIR;
        else process.env.BILI_STATE_DIR = prevStateDir;
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        rmrf(dir);
    }
});

test("AC-S2: session GC counts CCR orig_hash bytes and protects SQLite rows backed by corrupt .json files", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-ac-s2-"));
    const prevStateDir = process.env.BILI_STATE_DIR;
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevGcMaxTokens = process.env.BILI_SESSION_GC_MAX_TOKENS;
    let store: SessionStore | null = null;
    try {
        process.env.BILI_STATE_DIR = dir;
        process.env.BILI_STORAGE_UNIFIED = "sqlite";
        process.env.BILI_SESSION_GC_MAX_TOKENS = "20000";
        const sessionsDir = path.join(dir, "sessions");
        mkdirSync(sessionsDir, { recursive: true });
        const dbPath = path.join(sessionsDir, "index.db");

        const now = Date.now();
        const aged = now - 30 * 86_400_000;
        const smallPreview = "stored placeholder preview (~100 bytes)";
        const hugeOriginal = "ORIGINAL_CCR_PAYLOAD_LINE_".repeat(8000); // > 200 KB (~52k tokens > 20k gate)

        const u = UnifiedStore.open(dbPath);
        try {
            u.ingestSession({
                session: {
                    sessionId: "s-big-ccr",
                    createdAt: aged,
                    updatedAt: aged,
                    nextBlockId: 1,
                    nextRunId: 1,
                    metaJson: "{}",
                    statsJson: "{}",
                    metadataJson: "{}",
                    kstateJson: "{}",
                    tailJson: "{}",
                    ccrJson: null,
                    orphansJson: null,
                },
                messages: [
                    { seq: 0, msgId: "m0", ref: "m00001", refNum: 1, role: "user", kind: "message", content: '{"text":"hi"}' },
                ],
                refs: [],
                deadRefs: [],
                ccrEntries: [
                    {
                        ord: 0,
                        key: "m00002",
                        content: smallPreview,
                        contentHash: sha256Hex(smallPreview),
                        origContent: hugeOriginal,
                        origHash: sha256Hex(hugeOriginal),
                    },
                ],
                orphansJson: null,
                blocks: [],
            });
            u.ingestSession({
                session: {
                    sessionId: "s-corrupt-guard",
                    createdAt: aged,
                    updatedAt: aged,
                    nextBlockId: 1,
                    nextRunId: 1,
                    metaJson: "{}",
                    statsJson: "{}",
                    metadataJson: "{}",
                    kstateJson: "{}",
                    tailJson: "{}",
                    ccrJson: null,
                    orphansJson: null,
                },
                messages: [
                    { seq: 0, msgId: "m0", ref: "m00001", refNum: 1, role: "user", kind: "message", content: '{"text":"tiny"}' },
                ],
                refs: [],
                deadRefs: [],
                ccrEntries: [],
                orphansJson: null,
                blocks: [],
            });
            u.ingestSession({
                session: {
                    sessionId: "s-tiny-deletable",
                    createdAt: aged,
                    updatedAt: aged,
                    nextBlockId: 1,
                    nextRunId: 1,
                    metaJson: "{}",
                    statsJson: "{}",
                    metadataJson: "{}",
                    kstateJson: "{}",
                    tailJson: "{}",
                    ccrJson: null,
                    orphansJson: null,
                },
                messages: [
                    { seq: 0, msgId: "m0", ref: "m00001", refNum: 1, role: "user", kind: "message", content: '{"text":"tiny"}' },
                ],
                refs: [],
                deadRefs: [],
                ccrEntries: [],
                orphansJson: null,
                blocks: [],
            });

            // Direct SQL check: listGcCandidates must include orig_hash bytes for s-big-ccr
            const cands = u.listGcCandidates(now - 7 * 86_400_000);
            const bigCand = cands.find((c) => c.sessionId === "s-big-ccr");
            assert.ok(bigCand, "s-big-ccr must appear in age-eligible candidates");
            assert.ok(
                bigCand!.ccrBytes >= Buffer.byteLength(hugeOriginal, "utf8"),
                `expected ccrBytes to include orig_hash (>=${Buffer.byteLength(hugeOriginal, "utf8")}), got ${bigCand!.ccrBytes}`,
            );
        } finally {
            u.close();
        }

        // Write a corrupt truncated .json file carrying "id":"s-corrupt-guard" aged 30 days
        const corruptPath = path.join(sessionsDir, "s-corrupt-guard.json");
        writeFileSync(corruptPath, '{"id":"s-corrupt-guard","messages":[{"truncated":', "utf8");
        const oldDate = new Date(aged);
        utimesSync(corruptPath, oldDate, oldDate);

        store = new SessionStore({ dir: sessionsDir, enabled: true, debounceMs: 0 });
        const gcRes = await gcSessionFiles({ dir: sessionsDir, store, now, forceEnabled: true, maxAgeDays: 7 });
        assert.ok(gcRes.unreadable >= 1, `expected corrupt .json counted as unreadable, got ${JSON.stringify(gcRes)}`);
        assert.equal(gcRes.unifiedRemoved, 1, `only s-tiny-deletable should be removed, got ${JSON.stringify(gcRes)}`);

        store.closeQuietly();
        store = null;

        const verify = new DatabaseSync(dbPath);
        try {
            const exists = (sid: string) => Boolean(verify.prepare("SELECT 1 FROM sessions WHERE session_id = ?").get(sid));
            assert.equal(exists("s-big-ccr"), true, "session with huge CCR orig_hash must NOT be deleted by GC");
            assert.equal(exists("s-corrupt-guard"), true, "session backed by corrupt .json on disk must NOT be deleted from SQLite");
            assert.equal(exists("s-tiny-deletable"), false, "genuinely tiny expired session should still be GC'd");
        } finally {
            verify.close();
        }
    } finally {
        store?.closeQuietly();
        if (prevStateDir === undefined) delete process.env.BILI_STATE_DIR;
        else process.env.BILI_STATE_DIR = prevStateDir;
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevGcMaxTokens === undefined) delete process.env.BILI_SESSION_GC_MAX_TOKENS;
        else process.env.BILI_SESSION_GC_MAX_TOKENS = prevGcMaxTokens;
        rmrf(dir);
    }
});

test("session GC avoids rawInputTokens+CCR double-counting, excludes preview wrapper when orig_hash exists, and caps oversized uncompressed sessions via maxAgeDaysWithBlocks", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-gc-dedup-cap-"));
    const prevStateDir = process.env.BILI_STATE_DIR;
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevGcMaxTokens = process.env.BILI_SESSION_GC_MAX_TOKENS;
    let store: SessionStore | null = null;
    try {
        process.env.BILI_STATE_DIR = dir;
        process.env.BILI_STORAGE_UNIFIED = "sqlite";
        process.env.BILI_SESSION_GC_MAX_TOKENS = "20000";
        const sessionsDir = path.join(dir, "sessions");
        mkdirSync(sessionsDir, { recursive: true });
        const dbPath = path.join(sessionsDir, "index.db");

        const now = Date.now();
        const age5d = now - 5 * 86_400_000;
        const age8d = now - 8 * 86_400_000;
        const previewJson = "P".repeat(20_000); // 20 KB (~5k tok) preview metadata wrapper
        const orig15k = "O".repeat(60_000); // 60 KB (~15k tok) CCR original
        const legacyInline24k = "L".repeat(96_000); // 96 KB (~24k tok) pre-step-6 entry with orig_hash=null
        const hugeOrig120k = "H".repeat(120_000); // 120 KB (~30k tok > 20k gate)

        const ingestRow = (
            u: UnifiedStore,
            id: string,
            updatedAt: number,
            stats: Record<string, unknown>,
            meta: Record<string, unknown>,
            ccrEntries: Array<{ ord: number; key: string; content: string; origContent?: string }>,
        ) => {
            u.ingestSession({
                session: {
                    sessionId: id,
                    createdAt: updatedAt,
                    updatedAt,
                    nextBlockId: 1,
                    nextRunId: 1,
                    metaJson: "{}",
                    statsJson: JSON.stringify(stats),
                    metadataJson: JSON.stringify(meta),
                    kstateJson: "{}",
                    tailJson: "{}",
                    ccrJson: null,
                    orphansJson: null,
                },
                messages: [
                    { seq: 0, msgId: "m0", ref: "m00001", refNum: 1, role: "user", kind: "message", content: '{"text":"hi"}' },
                ],
                refs: [],
                deadRefs: [],
                ccrEntries: ccrEntries.map((e) => ({
                    ord: e.ord,
                    key: e.key,
                    content: e.content,
                    contentHash: sha256Hex(e.content),
                    origContent: e.origContent ?? null,
                    origHash: e.origContent !== undefined ? sha256Hex(e.origContent) : null,
                })),
                orphansJson: null,
                blocks: [],
            });
        };

        const u = UnifiedStore.open(dbPath);
        try {
            // 1. Double-count case: rawInputTokens=18k + ccrOrig=15k (sum 33k > 20k, max 18k <= 20k).
            //    Also has a 20KB previewJson that must NOT be added on top of orig_hash.
            ingestRow(u, "s-no-double-count", age5d, { contextTokens: 8000 }, { rawInputTokens: 18_000 }, [
                { ord: 0, key: "m00002", content: previewJson, origContent: orig15k },
            ]);
            // 2. Client shrank live history (rawInputTokens=4k) while CCR retains 30k original (>20k gate):
            //    max(4k, 30k) = 30k > 20k -> protected at 5d, expired at 8d with maxAgeDaysWithBlocks=7.
            ingestRow(u, "s-shrunk-live-5d", age5d, { contextTokens: 4000 }, { rawInputTokens: 4000 }, [
                { ord: 0, key: "m00002", content: "tiny", origContent: hugeOrig120k },
            ]);
            // 3. Absent rawInputTokens: contextTokens=10k + ccrOrig=15k = 25k > 20k -> protected at 5d.
            ingestRow(u, "s-no-raw-sum-5d", age5d, { contextTokens: 10_000 }, {}, [
                { ord: 0, key: "m00002", content: "tiny", origContent: orig15k },
            ]);
            // 4. Legacy pre-step-6 CCR row (orig_hash=null): must fall back to content_hash (24k > 20k).
            ingestRow(u, "s-legacy-ccr-5d", age5d, { contextTokens: 1000 }, { rawInputTokens: 1000 }, [
                { ord: 0, key: "m00002", content: legacyInline24k },
            ]);
            // 5. Truly oversized uncompressed sessions (rawInputTokens=35k > 20k): 5d vs 8d.
            ingestRow(u, "s-oversized-5d", age5d, { contextTokens: 12_000 }, { rawInputTokens: 35_000 }, [
                { ord: 0, key: "m00002", content: "tiny", origContent: orig15k },
            ]);
            ingestRow(u, "s-oversized-8d", age8d, { contextTokens: 12_000 }, { rawInputTokens: 35_000 }, [
                { ord: 0, key: "m00002", content: "tiny", origContent: orig15k },
            ]);

            const cands = u.listGcCandidates(now - 4 * 86_400_000);
            const dedupCand = cands.find((c) => c.sessionId === "s-no-double-count");
            assert.equal(dedupCand?.ccrBytes, Buffer.byteLength(orig15k, "utf8"), "ccrBytes must count orig_hash without adding preview content_hash");
            const legacyCand = cands.find((c) => c.sessionId === "s-legacy-ccr-5d");
            assert.equal(legacyCand?.ccrBytes, Buffer.byteLength(legacyInline24k, "utf8"), "ccrBytes must fall back to content_hash when orig_hash is null");
        } finally {
            u.close();
        }

        store = new SessionStore({ dir: sessionsDir, enabled: true, debounceMs: 0 });

        // Pass 1: maxAgeDays=4, maxAgeDaysWithBlocks=null (safe GC) -> only s-no-double-count removed;
        // s-oversized-8d MUST survive when maxAgeDaysWithBlocks is unset.
        const pass1 = await gcSessionFiles({ dir: sessionsDir, store, now, forceEnabled: true, maxAgeDays: 4, maxAgeDaysWithBlocks: null });
        assert.equal(pass1.unifiedRemoved, 1, `expected only s-no-double-count removed in pass 1, got ${JSON.stringify(pass1)}`);

        // Pass 2: maxAgeDays=4, maxAgeDaysWithBlocks=7 -> s-oversized-8d expires via cap; all 5d oversized sessions survive.
        const pass2 = await gcSessionFiles({ dir: sessionsDir, store, now, forceEnabled: true, maxAgeDays: 4, maxAgeDaysWithBlocks: 7 });
        assert.equal(pass2.unifiedRemoved, 1, `expected only s-oversized-8d removed in pass 2, got ${JSON.stringify(pass2)}`);

        store.closeQuietly();
        store = null;

        const verify = new DatabaseSync(dbPath);
        try {
            const exists = (sid: string) => Boolean(verify.prepare("SELECT 1 FROM sessions WHERE session_id = ?").get(sid));
            assert.equal(exists("s-no-double-count"), false, "non-oversized session must not be double-counted past maxTokens");
            assert.equal(exists("s-oversized-8d"), false, "oversized uncompressed session > maxAgeDaysWithBlocks must expire");
            assert.equal(exists("s-oversized-5d"), true, "5d oversized uncompressed session (<7d cap) survives");
            assert.equal(exists("s-shrunk-live-5d"), true, "shrunk live session with huge CCR original survives under 7d cap");
            assert.equal(exists("s-no-raw-sum-5d"), true, "session without rawInputTokens uses contextTokens+ccrTokens and survives under 7d cap");
            assert.equal(exists("s-legacy-ccr-5d"), true, "legacy orig_hash=null CCR session survives under 7d cap");
        } finally {
            verify.close();
        }
    } finally {
        store?.closeQuietly();
        if (prevStateDir === undefined) delete process.env.BILI_STATE_DIR;
        else process.env.BILI_STATE_DIR = prevStateDir;
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevGcMaxTokens === undefined) delete process.env.BILI_SESSION_GC_MAX_TOKENS;
        else process.env.BILI_SESSION_GC_MAX_TOKENS = prevGcMaxTokens;
        rmrf(dir);
    }
});

test("AC-S3: real dashboard JS execution verifies clear-passthrough visibility, quick-absorb sibling preservation, null-DOM safety, and live opts.debug sync", async () => {
    // Part A: Execute the REAL rendered dashboard <script> inside Node vm
    const html = renderPage("http://127.0.0.1:8787", "0.1.218");
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch, "renderPage must contain inline <script>");
    const scriptCode = scriptMatch![1]!;

    class MockElement {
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
        children: MockElement[] = [];
        attributes = new Map<string, string>();
        listeners = new Map<string, Array<(ev: unknown) => void>>();
        parentElement: MockElement | null = null;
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
        setAttribute(k: string, v: string) {
            this.attributes.set(k, String(v));
            if (k === "id") {
                this.id = String(v);
                byId.set(this.id, this);
            }
        }
        getAttribute(k: string) { return this.attributes.get(k) ?? null; }
        removeAttribute(k: string) { this.attributes.delete(k); }
        appendChild(child: MockElement) {
            child.parentElement = this;
            this.children.push(child);
            if (child.id) byId.set(child.id, child);
            return child;
        }
        get options(): MockElement[] { return this.children; }
        get lastChild(): MockElement | null { return this.children[this.children.length - 1] ?? null; }
        removeChild(child: MockElement | null) {
            if (!child) return null;
            const idx = this.children.indexOf(child);
            if (idx >= 0) this.children.splice(idx, 1);
            return child;
        }
        append(...nodes: Array<MockElement | string>) {
            for (const n of nodes) {
                if (typeof n === "string") {
                    const t = new MockElement("#text");
                    t.textContent = n;
                    this.appendChild(t);
                } else {
                    this.appendChild(n);
                }
            }
        }
        replaceChildren(...nodes: MockElement[]) {
            this.children = [];
            for (const n of nodes) this.appendChild(n);
        }
        addEventListener(type: string, fn: (ev: unknown) => void) {
            const list = this.listeners.get(type) ?? [];
            list.push(fn);
            this.listeners.set(type, list);
        }
        dispatchEvent(ev: { type: string; target?: unknown; preventDefault?: () => void; stopPropagation?: () => void }) {
            const eventObj = { target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...ev };
            for (const fn of this.listeners.get(ev.type) ?? []) fn(eventObj);
        }
        click() { this.dispatchEvent({ type: "click" }); }
        focus() {}
        blur() {}
        scrollIntoView() {}
        closest() { return null; }
        querySelector(sel: string) {
            if (sel.startsWith("#")) return byId.get(sel.slice(1)) ?? null;
            return null;
        }
        querySelectorAll(sel: string) {
            if (sel.startsWith("#")) {
                const el = byId.get(sel.slice(1));
                return el ? [el] : [];
            }
            return [];
        }
        getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 20, right: 100, bottom: 20 }; }
    }

    const byId = new Map<string, MockElement>();
    for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
        const el = new MockElement();
        el.id = m[1]!;
        byId.set(el.id, el);
    }

    let currentConfigPayload: Record<string, unknown> = {
        path: "D:\\demo\\bili-antigravity.json",
        raw: JSON.stringify({
            debug: false,
            passthrough: true,
            compress: { absorb: { enabled: true, mediaOnly: true } },
        }, null, 2),
        passthrough: { enabled: true, source: "file" },
        compress: { absorb: { enabled: true, mediaOnly: true } },
        providers: {},
    };

    const windowListeners = new Map<string, Array<(ev: unknown) => void>>();
    const storageMap = new Map<string, string>();
    const mockDoc = {
        hidden: false,
        documentElement: new MockElement("html"),
        body: new MockElement("body"),
        getElementById: (id: string) => byId.get(id) ?? null,
        createElement: (tag: string) => new MockElement(tag),
        createTextNode: (text: string) => { const e = new MockElement("#text"); e.textContent = text; return e; },
        querySelector: (sel: string) => (sel.startsWith("#") ? byId.get(sel.slice(1)) ?? null : null),
        querySelectorAll: (sel: string) => {
            if (sel === "[data-nav]" || sel === ".nav-item") return [];
            if (sel.startsWith("#")) {
                const el = byId.get(sel.slice(1));
                return el ? [el] : [];
            }
            return [];
        },
        addEventListener: () => {},
    };
    const mockLocation = { hash: "#/config", href: "http://127.0.0.1:8787/#/config", origin: "http://127.0.0.1:8787", pathname: "/" };
    const mockWindow: Record<string, unknown> = {
        document: mockDoc,
        location: mockLocation,
        navigator: { language: "zh-CN", clipboard: { writeText: async () => {} } },
        localStorage: {
            getItem: (k: string) => storageMap.get(k) ?? null,
            setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
            removeItem: (k: string) => { storageMap.delete(k); },
        },
        addEventListener: (type: string, fn: (ev: unknown) => void) => {
            const list = windowListeners.get(type) ?? [];
            list.push(fn);
            windowListeners.set(type, list);
        },
        history: { replaceState: () => {}, pushState: () => {} },
        matchMedia: () => ({ matches: false, addEventListener: () => {} }),
        requestAnimationFrame: (fn: () => void) => { fn(); return 1; },
        setTimeout: (fn: () => void) => { void fn; return 1; },
        clearTimeout: () => {},
        setInterval: () => 1,
        clearInterval: () => {},
        fetch: async (url: string) => {
            if (url.endsWith("/config")) {
                return { ok: true, status: 200, json: async () => currentConfigPayload, text: async () => JSON.stringify(currentConfigPayload) };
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
    mockWindow.window = mockWindow;
    mockWindow.self = mockWindow;
    mockWindow.globalThis = mockWindow;

    const flushMicrotasks = async () => {
        for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
    };

    vm.runInNewContext(scriptCode, mockWindow, { timeout: 5000 });
    await flushMicrotasks();

    // 1. passthrough.enabled=true, source="file" -> clear-passthrough must be VISIBLE (hidden=false)
    assert.equal(byId.get("clear-passthrough")!.hidden, false, "file-driven passthrough must show clear-passthrough button");

    // 2. Unchecking quick-absorb must set compress.absorb.enabled=false while preserving mediaOnly=true
    const quickAbsorb = byId.get("quick-absorb");
    assert.ok(quickAbsorb, "quick-absorb control must be hydrated by real dashboard JS");
    assert.equal(quickAbsorb!.checked, true);
    quickAbsorb!.checked = false;
    quickAbsorb!.dispatchEvent({ type: "change" });
    const editedCfg = JSON.parse(byId.get("cfg-file-edit")!.value) as { compress?: { absorb?: { enabled?: boolean; mediaOnly?: boolean } } };
    assert.equal(editedCfg.compress?.absorb?.enabled, false, "unchecking quick-absorb must disable absorb");
    assert.equal(editedCfg.compress?.absorb?.mediaOnly, true, "unchecking quick-absorb must preserve mediaOnly=true");

    // 3. passthrough.enabled=true, source="env" -> clear-passthrough must be HIDDEN (hidden=true)
    currentConfigPayload = { ...currentConfigPayload, passthrough: { enabled: true, source: "env" } };
    for (const fn of windowListeners.get("hashchange") ?? []) fn({});
    await flushMicrotasks();
    assert.equal(byId.get("clear-passthrough")!.hidden, true, "env-driven passthrough must hide clear-passthrough button");

    // 4. passthrough.enabled=false -> clear-passthrough must be HIDDEN
    currentConfigPayload = { ...currentConfigPayload, passthrough: { enabled: false, source: null } };
    for (const fn of windowListeners.get("hashchange") ?? []) fn({});
    await flushMicrotasks();
    assert.equal(byId.get("clear-passthrough")!.hidden, true, "disabled passthrough must hide clear-passthrough button");

    // 5. Missing clear-passthrough DOM node must not throw during loadConfig
    byId.delete("clear-passthrough");
    currentConfigPayload = { ...currentConfigPayload, passthrough: { enabled: true, source: "file" } };
    for (const fn of windowListeners.get("hashchange") ?? []) fn({});
    await flushMicrotasks();

    // Part B: Live HTTP PUT /__bili/config and POST /__bili/config/reload synchronize opts.debug
    const dir = mkdtempSync(path.join(tmpdir(), "bili-ac-s3-cfg-"));
    const cfgPath = path.join(dir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ debug: false }, null, 2), "utf8");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    let proxy: http.Server | null = null;
    try {
        process.env.BILI_CONFIG_FILE = cfgPath;
        const upstreamPort = await freePort();
        const liveOpts = {
            ...loadOptions({}),
            port: 0,
            host: "127.0.0.1",
            upstream: `http://127.0.0.1:${upstreamPort}`,
            debug: false,
            passthrough: false,
            logFile: "off",
        };
        proxy = await startServer(liveOpts);
        await once(proxy, "listening");
        const port = (proxy.address() as { port: number }).port;

        const putRes = await rawHttpRequest({
            port,
            method: "PUT",
            path: "/__bili/config",
            hostHeader: `127.0.0.1:${port}`,
            body: JSON.stringify({ file: JSON.stringify({ debug: true }, null, 2) }),
        });
        assert.equal(putRes.status, 200, `PUT /__bili/config failed: ${putRes.body}`);
        assert.equal(liveOpts.debug, true, "PUT /__bili/config must hot-sync opts.debug=true");

        writeFileSync(cfgPath, JSON.stringify({ debug: false }, null, 2), "utf8");
        const reloadRes = await rawHttpRequest({
            port,
            method: "POST",
            path: "/__bili/config/reload",
            hostHeader: `127.0.0.1:${port}`,
            body: "{}",
        });
        assert.equal(reloadRes.status, 200, `POST /__bili/config/reload failed: ${reloadRes.body}`);
        assert.equal(liveOpts.debug, false, "POST /__bili/config/reload must hot-sync opts.debug=false");
    } finally {
        if (proxy) await closeServer(proxy);
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        rmrf(dir);
    }
});

test("AC-S4: webSummaryRows tolerates every corrupted payload_json, stats_json, and metadata_json shape without throwing", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-ac-s4-corrupt-"));
    try {
        const dbPath = path.join(dir, "index.db");
        const u = UnifiedStore.open(dbPath);
        u.close();
        const raw = new DatabaseSync(dbPath);
        const cases: Array<[string, string | null, string, string, string]> = [
            ["corrupt-empty", null, "", "", ""],
            ["corrupt-trunc", null, '{"k":"trunc', '{"k":"trunc', '{"topic":"trunc'],
            ["corrupt-null", null, "null", "null", "null"],
            ["corrupt-array", null, "[]", "[]", "[]"],
            ["corrupt-num", null, "123", "456", "789"],
            ["corrupt-stats", "Readable Title", "{bad-stats", "{}", '{"topic":"Valid Topic"}'],
        ];
        try {
            const sumBuf = Buffer.from("{}", "utf8");
            const sumHash = sha256Hex("{}");
            raw.prepare("INSERT OR IGNORE INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)").run(sumHash, sumBuf.byteLength, sumBuf);
            const sessStmt = raw.prepare(
                `INSERT INTO sessions (session_id, title, created_at, updated_at, next_block_id, next_run_id, meta_json, stats_json, metadata_json, kstate_json, tail_json)
                 VALUES (?, ?, 1000, 2000, 1, 1, '{}', ?, ?, '{}', '{}')`,
            );
            const blkStmt = raw.prepare(
                `INSERT INTO blocks (block_id, session_id, ord, start_seq, end_seq, start_ref, end_ref, tier, summary_hash, one_hash, supersedes_block_id, active, created_at, covered_hash, payload_json, summary_bytes)
                 VALUES ('b1', ?, 0, 0, 0, 1, 1, 1, ?, NULL, NULL, 1, 1500, 'cov', ?, ?)`,
            );
            for (const [id, title, statsJson, metadataJson, payloadJson] of cases) {
                sessStmt.run(id, title, statsJson, metadataJson);
                blkStmt.run(id, sumHash, payloadJson, sumBuf);
            }
        } finally {
            raw.close();
        }

        const u2 = UnifiedStore.open(dbPath);
        try {
            const rows = u2.webSummaryRows();
            assert.equal(rows.length, cases.length, "all corrupted rows must degrade cleanly instead of throwing");
            const goodMetaBadStats = rows.find((r) => r.sessionId === "corrupt-stats");
            assert.ok(goodMetaBadStats);
            assert.equal(goodMetaBadStats!.title, "Readable Title");
            assert.equal(goodMetaBadStats!.firstTopic, "Valid Topic");
        } finally {
            u2.close();
        }
    } finally {
        rmrf(dir);
    }
});

test("AC-H5: compactStorageAsync aborts cleanly on shutdown before VACUUM and sweeps zero-ref rows in batches", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-ac-h5-compact-abort-"));
    const prevStateDir = process.env.BILI_STATE_DIR;
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    let store: SessionStore | null = null;
    try {
        process.env.BILI_STATE_DIR = dir;
        process.env.BILI_STORAGE_UNIFIED = "sqlite";
        const sessionsDir = path.join(dir, "sessions");
        mkdirSync(sessionsDir, { recursive: true });
        const dbPath = path.join(sessionsDir, "index.db");

        // 1. Direct UnifiedStore test: mid-flight abort skips VACUUM & batched zero-ref sweep works in sync + async modes
        const u = UnifiedStore.open(dbPath);
        try {
            u.ingestSession({
                session: {
                    sessionId: "s-abort",
                    createdAt: 1000,
                    updatedAt: 2000,
                    nextBlockId: 1,
                    nextRunId: 1,
                    metaJson: "{}",
                    statsJson: "{}",
                    metadataJson: "{}",
                    kstateJson: "{}",
                    tailJson: "{}",
                    ccrJson: null,
                    orphansJson: null,
                },
                messages: [],
                refs: [],
                deadRefs: [],
                ccrEntries: [],
                orphansJson: null,
                blocks: [],
            });
            const raw = new DatabaseSync(dbPath);
            try {
                for (let i = 0; i < 35; i++) {
                    const body = `abort-compressible-row-${i}-`.repeat(150);
                    const buf = Buffer.from(body, "utf8");
                    const h = sha256Hex(body);
                    raw.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)").run(h, buf.byteLength, buf);
                    raw.prepare("INSERT INTO messages (session_id, seq, msg_id, ref, ref_num, role, kind, content_hash) VALUES ('s-abort', ?, ?, NULL, NULL, 'tool', 'message', ?)").run(i, `ab-${i}`, h);
                }
                for (let i = 0; i < 45; i++) {
                    const body = `orphan-zero-ref-${i}-`.repeat(30);
                    const buf = Buffer.from(body, "utf8");
                    const h = sha256Hex(body);
                    raw.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 0, 'sha256', ?)").run(h, buf.byteLength, buf);
                }
            } finally {
                raw.close();
            }

            let checks = 0;
            const abortedRes = await u.compactStorageAsync({
                batchSize: 10,
                vacuum: "full",
                shouldAbort: () => {
                    checks += 1;
                    return checks >= 3;
                },
            });
            assert.equal(abortedRes.aborted, true, "compactStorageAsync must report aborted=true when shouldAbort triggers");
            assert.equal(abortedRes.vacuumed, "none", "aborted compact must NEVER launch synchronous VACUUM");
            assert.ok(abortedRes.contentCompressed < 35, `expected early abort before compressing all 35 rows, got ${abortedRes.contentCompressed}`);

            // Complete without abort: sweeps all 45 zero-ref orphans across multiple batches of 10
            const fullRes = await u.compactStorageAsync({ batchSize: 10, vacuum: "none" });
            assert.equal(fullRes.aborted, undefined);
            assert.equal(fullRes.zeroRefDeleted, 45, "async batched zero-ref sweep must collect all 45 orphan rows");

            // Sync compactStorage also sweeps zero-ref rows in batches
            const raw2 = new DatabaseSync(dbPath);
            try {
                for (let i = 0; i < 25; i++) {
                    const body = `sync-orphan-zero-ref-${i}-`.repeat(20);
                    const buf = Buffer.from(body, "utf8");
                    const h = sha256Hex(body);
                    raw2.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 0, 'sha256', ?)").run(h, buf.byteLength, buf);
                }
            } finally {
                raw2.close();
            }
            const syncRes = u.compactStorage({ batchSize: 10, vacuum: "none" });
            assert.equal(syncRes.zeroRefDeleted, 25, "sync batched zero-ref sweep must collect all 25 orphan rows");
        } finally {
            u.close();
        }

        // 2. SessionStore shutdown coordination: requestCompactAbortAndWait settles in-flight compact before closeStorage
        const raw3 = new DatabaseSync(dbPath);
        try {
            for (let i = 0; i < 260; i++) {
                const body = `shutdown-race-row-${i}-`.repeat(140);
                const buf = Buffer.from(body, "utf8");
                const h = sha256Hex(body);
                raw3.prepare("INSERT OR IGNORE INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)").run(h, buf.byteLength, buf);
                raw3.prepare("INSERT INTO messages (session_id, seq, msg_id, ref, ref_num, role, kind, content_hash) VALUES ('s-abort', ?, ?, NULL, NULL, 'tool', 'message', ?)").run(100 + i, `sr-${i}`, h);
            }
        } finally {
            raw3.close();
        }

        store = new SessionStore({ dir: sessionsDir, enabled: true, debounceMs: 0 });
        _setStoreForTest(store);
        const compactPromise = store.unifiedCompactAsync({ batchSize: 10, vacuum: "full" });
        await new Promise<void>((resolve) => setImmediate(resolve));
        await store.requestCompactAbortAndWait(5_000);
        store.closeStorage();
        const compactOut = await compactPromise;
        assert.ok(
            (compactOut.ok && compactOut.result?.aborted === true && compactOut.result.vacuumed === "none")
            || (!compactOut.ok && String(compactOut.error ?? "").includes("shutdown")),
            `expected clean shutdown abort without touching closed DB, got ${JSON.stringify(compactOut)}`,
        );

        const postCheck = verifySqliteBackupQuickCheck(dbPath);
        assert.equal(postCheck.ok, true, `index.db must stay intact after aborted compact + close: ${postCheck.detail}`);
    } finally {
        _resetStoreForTest();
        store?.closeQuietly();
        if (prevStateDir === undefined) delete process.env.BILI_STATE_DIR;
        else process.env.BILI_STATE_DIR = prevStateDir;
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        rmrf(dir);
    }
});

test("AC-H5: POST /__bili/storage/backup rejects corrupt backup before pruning older healthy backups and invalidates disk summary cache", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-ac-h5-backup-check-"));
    const prevStateDir = process.env.BILI_STATE_DIR;
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    let store: SessionStore | null = null;
    let proxy: http.Server | null = null;
    try {
        process.env.BILI_STATE_DIR = dir;
        process.env.BILI_STORAGE_UNIFIED = "sqlite";
        const sessionsDir = path.join(dir, "sessions");
        mkdirSync(sessionsDir, { recursive: true });
        const dbPath = path.join(sessionsDir, "index.db");

        store = new SessionStore({ dir: sessionsDir, enabled: true, debounceMs: 0 });
        _setStoreForTest(store);
        assert.ok(store.replicasAvailable());

        // Seed 3 healthy backups (keep=3 full)
        const backupsDir = path.join(sessionsDir, "backups");
        const healthyPaths: string[] = [];
        for (let i = 0; i < 3; i++) {
            await new Promise((r) => setTimeout(r, 15));
            const b: { ok: boolean; path?: string; bytes?: number; pruned?: number; error?: string } = store.unifiedBackup(undefined, { keep: 3 });
            assert.equal(b.ok, true, `healthy backup #${i} failed: ${b.error}`);
            assert.ok(b.path && existsSync(b.path));
            healthyPaths.push(b.path!);
        }

        const upstreamPort = await freePort();
        proxy = await startServer({
            ...loadOptions({}),
            port: 0,
            host: "127.0.0.1",
            upstream: `http://127.0.0.1:${upstreamPort}`,
            debug: false,
            passthrough: false,
            logFile: "off",
        });
        await once(proxy, "listening");
        const port = (proxy.address() as { port: number }).port;

        // Warm 15s disk summary cache
        const h1 = JSON.parse((await rawHttpRequest({ port, method: "GET", path: "/__bili/dashboard-health", hostHeader: `127.0.0.1:${port}` })).body) as { storage: { contentRows: number } };
        const initialRows = h1.storage.contentRows;

        // Insert a row directly into SQLite while cache is warm
        const raw = new DatabaseSync(dbPath);
        try {
            const body = "cache-invalidation-probe-row-1";
            raw.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)")
                .run(sha256Hex(body), Buffer.byteLength(body, "utf8"), Buffer.from(body, "utf8"));
        } finally {
            raw.close();
        }
        const hCached = JSON.parse((await rawHttpRequest({ port, method: "GET", path: "/__bili/dashboard-health", hostHeader: `127.0.0.1:${port}` })).body) as { storage: { contentRows: number } };
        assert.equal(hCached.storage.contentRows, initialRows, "disk summary cache should still serve warm snapshot before mutation endpoint");

        // Force one corrupt backup output from shadow.backupInto and call POST /__bili/storage/backup
        const shadowObj = (store as unknown as { shadow: { backupInto: (dst: string, opts?: { verify?: boolean }) => number } }).shadow;
        const origBackupInto = shadowObj.backupInto.bind(shadowObj);
        let corruptTarget = "";
        shadowObj.backupInto = (dst: string) => {
            corruptTarget = dst;
            mkdirSync(path.dirname(dst), { recursive: true });
            const junk = Buffer.from("NOT_A_VALID_SQLITE_DATABASE_HEADER_BYTES", "utf8");
            writeFileSync(dst, junk);
            return junk.byteLength;
        };
        try {
            const badRes = await rawHttpRequest({
                port,
                method: "POST",
                path: "/__bili/storage/backup",
                hostHeader: `127.0.0.1:${port}`,
                body: "{}",
            });
            assert.equal(badRes.status, 409, `corrupt backup must be rejected with 409, got ${badRes.status}: ${badRes.body}`);
            const badJson = JSON.parse(badRes.body) as { ok: boolean; error?: string };
            assert.equal(badJson.ok, false);
            assert.match(String(badJson.error), /quick_check/i);
            assert.equal(existsSync(corruptTarget), false, "corrupt backup file must be deleted immediately");
            for (const p of healthyPaths) {
                assert.equal(existsSync(p), true, `older healthy backup MUST survive when new backup fails quick_check: ${p}`);
            }
        } finally {
            shadowObj.backupInto = origBackupInto;
        }

        // Now run a healthy POST /__bili/storage/backup -> passes quick_check, rotates to <=3, and invalidates disk summary cache
        await new Promise((r) => setTimeout(r, 15));
        const okRes = await rawHttpRequest({
            port,
            method: "POST",
            path: "/__bili/storage/backup",
            hostHeader: `127.0.0.1:${port}`,
            body: "{}",
        });
        assert.equal(okRes.status, 200, `healthy backup failed: ${okRes.body}`);
        const okJson = JSON.parse(okRes.body) as { ok: boolean; path: string };
        assert.equal(okJson.ok, true);
        assert.equal(verifySqliteBackupQuickCheck(okJson.path).ok, true);
        const filesAfterBackup = readdirSync(backupsDir).filter((f) => /^index-.*\.db$/.test(f));
        assert.ok(filesAfterBackup.length <= 3, `expected <=3 backups after healthy rotation, got ${filesAfterBackup.length}`);

        const hAfterBackup = JSON.parse((await rawHttpRequest({ port, method: "GET", path: "/__bili/dashboard-health", hostHeader: `127.0.0.1:${port}` })).body) as { storage: { contentRows: number } };
        assert.equal(hAfterBackup.storage.contentRows, initialRows + 1, "POST /__bili/storage/backup must invalidate 15s disk summary cache");

        // Also verify non-vacuum POST /__bili/storage/gc invalidates 15s disk summary cache
        const raw2 = new DatabaseSync(dbPath);
        try {
            const body2 = "cache-invalidation-probe-row-2";
            raw2.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)")
                .run(sha256Hex(body2), Buffer.byteLength(body2, "utf8"), Buffer.from(body2, "utf8"));
        } finally {
            raw2.close();
        }
        const gcRes = await rawHttpRequest({
            port,
            method: "POST",
            path: "/__bili/storage/gc",
            hostHeader: `127.0.0.1:${port}`,
            body: JSON.stringify({ archiveAfterDays: 999 }),
        });
        assert.equal(gcRes.status, 200, `non-vacuum gc failed: ${gcRes.body}`);
        const hAfterGc = JSON.parse((await rawHttpRequest({ port, method: "GET", path: "/__bili/dashboard-health", hostHeader: `127.0.0.1:${port}` })).body) as { storage: { contentRows: number } };
        assert.equal(hAfterGc.storage.contentRows, initialRows + 2, "non-vacuum POST /__bili/storage/gc must invalidate 15s disk summary cache");
    } finally {
        if (proxy) await closeServer(proxy);
        _resetStoreForTest();
        store?.closeQuietly();
        if (prevStateDir === undefined) delete process.env.BILI_STATE_DIR;
        else process.env.BILI_STATE_DIR = prevStateDir;
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        rmrf(dir);
    }
});

test("AC-H5: PUT /__bili/config and POST /__bili/config/reload synchronize identical hot-reloadable ProxyOptions fields and report lastConfigReloadedAt", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-ac-h5-reload-sym-"));
    const cfgPath = path.join(dir, "config.json");
    const initialCfg = {
        host: "127.0.0.1",
        port: 8787,
        debug: false,
        upstreamProxyMode: "direct",
        promptCache: { routing: "disabled" },
        imageBilling: "auto",
        imageTokenCap: 1024,
        egressTransforms: [],
        providers: {},
    };
    writeFileSync(cfgPath, JSON.stringify(initialCfg, null, 2), "utf8");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    let proxy: http.Server | null = null;
    try {
        process.env.BILI_CONFIG_FILE = cfgPath;
        const upstreamPort = await freePort();
        const liveOpts = {
            ...loadOptions({}),
            port: 0,
            host: "127.0.0.1",
            upstream: `http://127.0.0.1:${upstreamPort}`,
            logFile: "off",
        };
        proxy = await startServer(liveOpts);
        await once(proxy, "listening");
        const port = (proxy.address() as { port: number }).port;

        // Wait for async startup registration (bootReady -> HTTP 200) then assert initial reload metadata
        let h0Res = await rawHttpRequest({ port, method: "GET", path: "/__bili/health", hostHeader: `127.0.0.1:${port}` });
        const readyDeadline = Date.now() + 5_000;
        while (h0Res.status === 503 && Date.now() < readyDeadline) {
            await new Promise((r) => setTimeout(r, 25));
            h0Res = await rawHttpRequest({ port, method: "GET", path: "/__bili/health", hostHeader: `127.0.0.1:${port}` });
        }
        assert.equal(h0Res.status, 200, `expected /__bili/health to reach 200, got ${h0Res.status}: ${h0Res.body}`);
        const h0 = JSON.parse(h0Res.body) as {
            lastConfigReloadedAt: number | null;
            configRestartRequired: boolean;
        };
        assert.equal(h0.lastConfigReloadedAt, null);
        assert.equal(h0.configRestartRequired, false);

        // 1. PUT /__bili/config must hot-sync ALL hot-reloadable fields (including imageBilling, imageTokenCap, egressTransforms, promptCache, proxy)
        const putCfg = {
            host: "127.0.0.1",
            port: 8787,
            debug: true,
            upstreamProxyMode: "manual",
            upstreamProxy: "http://127.0.0.1:19991",
            promptCache: { routing: "enabled" },
            imageBilling: "bytes",
            imageTokenCap: 4096,
            egressTransforms: [{ id: "put-xform", module: "./put-xform.mjs", enabled: true }],
            providers: {
                "https://put-provider.example": { contextLimit: 128000 },
            },
        };
        const putRes = await rawHttpRequest({
            port,
            method: "PUT",
            path: "/__bili/config",
            hostHeader: `127.0.0.1:${port}`,
            body: JSON.stringify({ file: JSON.stringify(putCfg, null, 2) }),
        });
        assert.equal(putRes.status, 200, `PUT /__bili/config failed: ${putRes.body}`);
        assert.equal(liveOpts.debug, true);
        assert.equal(liveOpts.proxyMode, "manual");
        assert.equal(liveOpts.proxy, "http://127.0.0.1:19991");
        assert.equal(liveOpts.proxySource, "web-manual");
        assert.equal(liveOpts.promptCache.routing, "enabled");
        assert.equal(liveOpts.imageBilling, "bytes");
        assert.equal(liveOpts.imageTokenCap, 4096);
        assert.ok(liveOpts.routes["https://put-provider.example"], "PUT must sync routes");

        const h1 = JSON.parse((await rawHttpRequest({ port, method: "GET", path: "/__bili/health", hostHeader: `127.0.0.1:${port}` })).body) as {
            lastConfigReloadedAt: number | null;
            configRestartRequired: boolean;
        };
        assert.ok(typeof h1.lastConfigReloadedAt === "number" && h1.lastConfigReloadedAt > 0, "PUT must update lastConfigReloadedAt");
        assert.equal(h1.configRestartRequired, false, "hot-only PUT must keep configRestartRequired=false");

        // 2. POST /__bili/config/reload must hot-sync the EXACT same field set (including proxy, proxyMode, proxySource, promptCache)
        const reloadCfg = {
            host: "127.0.0.1",
            port: 8787,
            debug: false,
            upstreamProxyMode: "direct",
            promptCache: { routing: "auto" },
            imageBilling: "pixels",
            imageTokenCap: 2048,
            egressTransforms: [{ id: "reload-xform", module: "./reload-xform.mjs", enabled: true }],
            providers: {
                "https://reload-provider.example": { contextLimit: 64000 },
            },
        };
        writeFileSync(cfgPath, JSON.stringify(reloadCfg, null, 2), "utf8");
        const reloadRes = await rawHttpRequest({
            port,
            method: "POST",
            path: "/__bili/config/reload",
            hostHeader: `127.0.0.1:${port}`,
            body: "{}",
        });
        assert.equal(reloadRes.status, 200, `POST /__bili/config/reload failed: ${reloadRes.body}`);
        assert.equal(liveOpts.debug, false);
        assert.equal(liveOpts.proxyMode, "direct");
        assert.equal(liveOpts.proxy, "");
        assert.equal(liveOpts.proxySource, "direct");
        assert.equal(liveOpts.promptCache.routing, "auto");
        assert.equal(liveOpts.imageBilling, "pixels");
        assert.equal(liveOpts.imageTokenCap, 2048);
        assert.equal(liveOpts.routes["https://put-provider.example"], undefined);
        assert.ok(liveOpts.routes["https://reload-provider.example"], "reload must sync routes");

        const h2 = JSON.parse((await rawHttpRequest({ port, method: "GET", path: "/__bili/health", hostHeader: `127.0.0.1:${port}` })).body) as {
            lastConfigReloadedAt: number | null;
            configRestartRequired: boolean;
        };
        assert.ok(typeof h2.lastConfigReloadedAt === "number" && h2.lastConfigReloadedAt >= h1.lastConfigReloadedAt!);
        assert.equal(h2.configRestartRequired, false);

        // 3. Modifying a restart-required field (port) via PUT flags configRestartRequired=true on /health & /dashboard-health
        const portChangedCfg = { ...reloadCfg, port: 8899 };
        const putPortRes = await rawHttpRequest({
            port,
            method: "PUT",
            path: "/__bili/config",
            hostHeader: `127.0.0.1:${port}`,
            body: JSON.stringify({ file: JSON.stringify(portChangedCfg, null, 2) }),
        });
        assert.equal(putPortRes.status, 200);
        const h3 = JSON.parse((await rawHttpRequest({ port, method: "GET", path: "/__bili/health", hostHeader: `127.0.0.1:${port}` })).body) as {
            lastConfigReloadedAt: number | null;
            configRestartRequired: boolean;
        };
        const dh3 = JSON.parse((await rawHttpRequest({ port, method: "GET", path: "/__bili/dashboard-health", hostHeader: `127.0.0.1:${port}` })).body) as {
            lastConfigReloadedAt: number | null;
            configRestartRequired: boolean;
        };
        assert.equal(h3.configRestartRequired, true);
        assert.equal(dh3.configRestartRequired, true);
        assert.equal(dh3.lastConfigReloadedAt, h3.lastConfigReloadedAt);
    } finally {
        if (proxy) await closeServer(proxy);
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        rmrf(dir);
    }
});

test("AC-R2-6: pure SQLite + ingestClean folded session stays on deltaIngests across turns instead of falling back to path=full", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-ac-r2-6-sqlite-delta-"));
    const prevStateDir = process.env.BILI_STATE_DIR;
    const prevSessionsDir = process.env.BILI_SESSIONS_DIR;
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevJsonWriter = process.env.BILI_STORAGE_JSON_WRITER;
    let store: SessionStore | null = null;
    try {
        const sessionsDir = path.join(dir, "sessions");
        mkdirSync(sessionsDir, { recursive: true });
        process.env.BILI_STATE_DIR = dir;
        process.env.BILI_SESSIONS_DIR = sessionsDir;
        process.env.BILI_STORAGE_UNIFIED = "sqlite";
        process.env.BILI_STORAGE_JSON_WRITER = "off";
        _resetSessionsForTest();
        store = new SessionStore({ dir: sessionsDir, enabled: true, debounceMs: 0 });
        _setStoreForTest(store);
        assert.equal(store.replicasAvailable(), true, "pure SQLite store must be active");

        const shadowStats = (store as unknown as {
            shadow: { stats: { ingests: number; deltaIngests: number } };
        }).shadow.stats;

        const core = createCore();
        const prompts = resolvePrompts(undefined);
        const baseOpts = loadOptions({});
        const fakeReq = { headers: {} } as unknown as http.IncomingMessage;
        const cfg = applyCompressSettings(defaultConfig(200_000), 200_000, {
            ccr: { enabled: false },
            ingestClean: { enabled: true },
        }) as Config;
        cfg.compress.minCompressRange = 50;
        cfg.preserveRecentMessages = 2;
        cfg.preserveRecentTokens = 100;

        const session = getSession("ac-r2-6-sqlite-delta-sess", {
            protocol: "google",
            upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com",
        });

        const contents: GoogleContent[] = [
            { role: "user", parts: [{ text: "opening task request" }] },
            { role: "model", parts: [{ text: "opening reply" }] },
            { role: "user", parts: [{ text: "early turn " + "alpha detail ".repeat(120) }] },
            { role: "model", parts: [{ text: "early reply " + "beta answer ".repeat(120) }] },
            { role: "user", parts: [{ text: "continue step 1" }] },
        ];

        // Turn 1: establish session & commit an active compression block so resident folding shrinks lastMessages
        session.inFlight = 1;
        const prep1 = await prepareGoogle(
            { contents: structuredClone(contents) },
            baseOpts,
            core,
            cfg,
            prompts,
            {},
            () => {},
            session,
            false,
            200_000,
            "gemini-2.5-pro",
            true,
            false,
            "https://daily-cloudcode-pa.googleapis.com",
            fakeReq,
        );
        const r0 = session.state.messageRefs.byRaw[prep1.processedMessages[2]!.id]!;
        const r1 = session.state.messageRefs.byRaw[prep1.processedMessages[3]!.id]!;
        const foldRes = applyRanges(
            parseCompressInput({
                content: [{
                    startId: r0,
                    endId: r1,
                    summary: "Compressed early alpha/beta investigation details for AC-R2-6 delta persistence test.",
                    topic: "Early details",
                }],
            }),
            {
                core,
                config: cfg,
                messages: prep1.processedMessages,
                compressMessages: prep1.originalMessages,
                session,
                log: () => {},
            },
        );
        assert.equal(foldRes.outcome, "applied");
        assert.equal(foldRes.blocksCreated, 1);
        session.inFlight = 0;
        await store.writeNow(session);

        // Turn 2: settle post-fold raw watermark, then go idle so foldResidentTail sets lastMessagesFolded = true
        contents.push(
            { role: "model", parts: [{ text: "step 1 done" }] },
            { role: "user", parts: [{ text: "run command for step 2" }] },
        );
        session.inFlight = 1;
        await prepareGoogle(
            { contents: structuredClone(contents) },
            baseOpts,
            core,
            cfg,
            prompts,
            {},
            () => {},
            session,
            false,
            200_000,
            "gemini-2.5-pro",
            true,
            false,
            "https://daily-cloudcode-pa.googleapis.com",
            fakeReq,
        );
        session.inFlight = 0;
        await store.writeNow(session);
        await new Promise((r) => setImmediate(r));
        assert.equal(session.lastMessagesFolded, true, "precondition: idle folded session must hold folded resident view");
        assert.ok(session.state.blocks.some((b) => b.active), "precondition: session has an active fold block");

        // Turns 3 & 4: append new cleanable tool results while session enters prepareGoogle with lastMessagesFolded=true.
        // Without deferring ingestClean's markDirty past snapshotMessages, the writerOff microtask fires during
        // yieldToEventLoop() with the short folded snapshot and forces every turn onto path=full.
        const ingestsBefore = shadowStats.ingests;
        const deltaBefore = shadowStats.deltaIngests;
        for (let turnIdx = 3; turnIdx <= 4; turnIdx++) {
            const callId = `call_cmd_${turnIdx}`;
            contents.push(
                { role: "model", parts: [{ functionCall: { id: callId, name: "run_command", args: { CommandLine: `echo turn-${turnIdx}` } } }] },
                { role: "user", parts: [{ functionResponse: { id: callId, name: "run_command", response: { output: `\u001b[32mPASS turn ${turnIdx}\u001b[0m\n${"ok-line ".repeat(20)}` } } }] },
                { role: "model", parts: [{ text: `completed turn ${turnIdx}` }] },
                { role: "user", parts: [{ text: `proceed after turn ${turnIdx}` }] },
            );
            assert.equal(session.lastMessagesFolded, true, `turn ${turnIdx} precondition: session starts folded`);
            session.inFlight = 1;
            await prepareGoogle(
                { contents: structuredClone(contents) },
                baseOpts,
                core,
                cfg,
                prompts,
                {},
                () => {},
                session,
                false,
                200_000,
                "gemini-2.5-pro",
                true,
                false,
                "https://daily-cloudcode-pa.googleapis.com",
                fakeReq,
            );
            session.inFlight = 0;
            await store.writeNow(session);
            await new Promise((r) => setImmediate(r));
        }

        const ingestsAdded = shadowStats.ingests - ingestsBefore;
        const deltaAdded = shadowStats.deltaIngests - deltaBefore;
        assert.ok(ingestsAdded >= 2, `expected >=2 ingests across turns 3-4, got ${ingestsAdded}`);
        assert.equal(
            deltaAdded,
            ingestsAdded,
            `folded pure-SQLite + ingestClean turns must stay 100% on deltaIngests (ingests=+${ingestsAdded}, delta=+${deltaAdded})`,
        );
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
        store?.closeQuietly();
        if (prevStateDir === undefined) delete process.env.BILI_STATE_DIR;
        else process.env.BILI_STATE_DIR = prevStateDir;
        if (prevSessionsDir === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = prevSessionsDir;
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevJsonWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevJsonWriter;
        rmrf(dir);
    }
});

test("AC-R2-6: unified RESTART_REQUIRED_CONFIG_KEYS hot-reloads pure in-memory keys and flags listener/file-handle keys", async () => {
    // Part A: verify single source of truth list — listener/handle keys require restart; pure in-memory keys hot-reload
    assert.equal(RESTART_REQUIRED_CONFIG_KEYS.length, 7);
    for (const k of ["host", "port", "upstream", "logFile", "sessionHeader", "mitm", "storage"] as const) {
        assert.ok(RESTART_REQUIRED_CONFIG_KEYS.includes(k), `RESTART_REQUIRED_CONFIG_KEYS must include ${k}`);
    }
    for (const hotKey of ["forkAdoption", "maskHosts", "subagentSplit", "personaSplit", "affinitySimhash", "resumeInheritance", "modelContextLimit", "log", "streamErrorShape", "degenerateTurn"] as const) {
        assert.ok(!RESTART_REQUIRED_CONFIG_KEYS.includes(hotKey as never), `${hotKey} must hot-reload without restart`);
    }

    const dir = mkdtempSync(path.join(tmpdir(), "bili-ac-r2-6-restart-keys-"));
    const cfgPath = path.join(dir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ forkAdoption: true, maskHosts: false, debug: false, modelContextLimit: 512000 }, null, 2), "utf8");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    const prevMsgTs = process.env.BILI_MESSAGE_TIMESTAMPS;
    let proxy: http.Server | null = null;
    try {
        process.env.BILI_CONFIG_FILE = cfgPath;
        delete process.env.BILI_MESSAGE_TIMESTAMPS;
        const upstreamPort = await freePort();
        const liveOpts = {
            ...loadOptions({}),
            port: 0,
            host: "127.0.0.1",
            upstream: `http://127.0.0.1:${upstreamPort}`,
            logFile: "off",
        };
        proxy = await startServer(liveOpts);
        await once(proxy, "listening");
        const port = (proxy.address() as { port: number }).port;

        // compat.*, dumpSse, and pure in-memory keys (forkAdoption, maskHosts, modelContextLimit, subagentSplit) hot-reload cleanly without flagging restart
        const hotPutRes = await rawHttpRequest({
            port,
            method: "PUT",
            path: "/__bili/config",
            hostHeader: `127.0.0.1:${port}`,
            body: JSON.stringify({
                file: JSON.stringify({
                    forkAdoption: false,
                    maskHosts: true,
                    subagentSplit: false,
                    modelContextLimit: 256000,
                    debug: false,
                    compat: { streamErrorShape: "completion", degenerateTurn: "passthrough" },
                    dumpSse: path.join(dir, "sse-dump"),
                }, null, 2),
            }),
        });
        assert.equal(hotPutRes.status, 200);
        const hotPutJson = JSON.parse(hotPutRes.body) as { ok: boolean; restartRequired?: boolean };
        assert.equal(hotPutJson.restartRequired, undefined, "pure in-memory keys must hot-reload without restart");
        assert.equal(liveOpts.streamErrorShape, "completion");
        assert.equal(liveOpts.degenerateTurn, "passthrough");
        assert.equal(liveOpts.dumpSse, path.join(dir, "sse-dump"));
        assert.equal(liveOpts.forkAdoption, false);
        assert.equal(liveOpts.maskHosts, true);
        assert.equal(liveOpts.subagentSplit, false);
        assert.equal(liveOpts.modelContextLimit, 256000);
        assert.equal(liveOpts.kernelConfig.modelContextLimit, 256000);

        const putRes = await rawHttpRequest({
            port,
            method: "PUT",
            path: "/__bili/config",
            hostHeader: `127.0.0.1:${port}`,
            body: JSON.stringify({
                file: JSON.stringify({
                    forkAdoption: false,
                    maskHosts: true,
                    debug: false,
                    port: 9999,
                    logFile: path.join(dir, "other.log"),
                    compress: { messageTimestamps: false },
                }, null, 2),
            }),
        });
        assert.equal(putRes.status, 200, `PUT /__bili/config failed: ${putRes.body}`);
        const putJson = JSON.parse(putRes.body) as { ok: boolean; restartRequired?: boolean; restartKeys?: string[] };
        assert.equal(putJson.ok, true);
        assert.equal(putJson.restartRequired, true, "modifying port/logFile/compress.messageTimestamps must return restartRequired: true");
        assert.ok(putJson.restartKeys?.includes("port"), `restartKeys should include port: ${JSON.stringify(putJson)}`);
        assert.ok(putJson.restartKeys?.includes("logFile"), `restartKeys should include logFile: ${JSON.stringify(putJson)}`);
        assert.ok(putJson.restartKeys?.includes("compress.messageTimestamps"), `restartKeys should include compress.messageTimestamps: ${JSON.stringify(putJson)}`);

        let hRes = await rawHttpRequest({ port, method: "GET", path: "/__bili/health", hostHeader: `127.0.0.1:${port}` });
        const deadline = Date.now() + 5_000;
        while (hRes.status === 503 && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 25));
            hRes = await rawHttpRequest({ port, method: "GET", path: "/__bili/health", hostHeader: `127.0.0.1:${port}` });
        }
        assert.equal(hRes.status, 200);
        const health = JSON.parse(hRes.body) as { configRestartRequired: boolean };
        assert.equal(health.configRestartRequired, true, "/__bili/health must agree that restart is required");
    } finally {
        if (proxy) await closeServer(proxy);
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        if (prevMsgTs === undefined) delete process.env.BILI_MESSAGE_TIMESTAMPS;
        else process.env.BILI_MESSAGE_TIMESTAMPS = prevMsgTs;
        rmrf(dir);
    }

    // Part B: real dashboard JS in VM — putCfg receiving restartRequired: true emits a toast containing "重启"
    const html = renderPage("http://127.0.0.1:8787", "0.1.218");
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch, "renderPage must include inline <script>");
    const scriptCode = scriptMatch![1]!;

    class SimpleEl {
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
        type = "";
        value = "";
        textContent = "";
        innerHTML = "";
        className = "";
        style: Record<string, string> = {};
        dataset: Record<string, string> = {};
        children: SimpleEl[] = [];
        parentElement: SimpleEl | null = null;
        listeners = new Map<string, Array<(ev: unknown) => void>>();
        attrs = new Map<string, string>();
        classList = {
            set: new Set<string>(),
            add: (...c: string[]) => c.forEach((x) => this.classList.set.add(x)),
            remove: (...c: string[]) => c.forEach((x) => this.classList.set.delete(x)),
            toggle: (c: string, f?: boolean) => { if (f === undefined ? !this.classList.set.has(c) : f) this.classList.set.add(c); else this.classList.set.delete(c); },
            contains: (c: string) => this.classList.set.has(c),
        };
        constructor(tag = "div") { this.tagName = tag.toUpperCase(); }
        setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); if (k === "id") { this.id = String(v); byId.set(this.id, this); } }
        getAttribute(k: string) { return this.attrs.get(k) ?? null; }
        removeAttribute(k: string) { this.attrs.delete(k); }
        appendChild(ch: SimpleEl) { ch.parentElement = this; this.children.push(ch); if (ch.id) byId.set(ch.id, ch); return ch; }
        get options(): SimpleEl[] { return this.children; }
        get lastChild(): SimpleEl | null { return this.children[this.children.length - 1] ?? null; }
        removeChild(ch: SimpleEl | null) {
            if (!ch) return null;
            const idx = this.children.indexOf(ch);
            if (idx >= 0) this.children.splice(idx, 1);
            return ch;
        }
        append(...nodes: Array<SimpleEl | string>) {
            for (const n of nodes) {
                if (typeof n === "string") {
                    const t = new SimpleEl("#text");
                    t.textContent = n;
                    this.appendChild(t);
                } else {
                    this.appendChild(n);
                }
            }
        }
        replaceChildren(...nodes: SimpleEl[]) {
            this.children = [];
            for (const n of nodes) this.appendChild(n);
        }
        remove() {
            if (this.parentElement) {
                const idx = this.parentElement.children.indexOf(this);
                if (idx >= 0) this.parentElement.children.splice(idx, 1);
            }
        }
        focus() {}
        blur() {}
        scrollIntoView() {}
        addEventListener(type: string, fn: (ev: unknown) => void) {
            const list = this.listeners.get(type) ?? [];
            list.push(fn);
            this.listeners.set(type, list);
        }
        dispatchEvent(ev: { type: string }) {
            for (const fn of this.listeners.get(ev.type) ?? []) fn({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...ev });
        }
        querySelector() { return null; }
        querySelectorAll() { return []; }
        closest() { return null; }
        getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
    }

    const byId = new Map<string, SimpleEl>();
    for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
        const el = new SimpleEl();
        el.id = m[1]!;
        byId.set(el.id, el);
    }

    const storageMap = new Map<string, string>();
    const mockDoc = {
        hidden: false,
        documentElement: new SimpleEl("html"),
        body: new SimpleEl("body"),
        getElementById: (id: string) => byId.get(id) ?? null,
        createElement: (tag: string) => new SimpleEl(tag),
        createTextNode: (txt: string) => { const e = new SimpleEl("#text"); e.textContent = txt; return e; },
        querySelector: (sel: string) => (sel.startsWith("#") ? byId.get(sel.slice(1)) ?? null : null),
        querySelectorAll: () => [],
        addEventListener: () => {},
    };
    const mockWindow: Record<string, unknown> = {
        document: mockDoc,
        location: { hash: "#/config", href: "http://127.0.0.1:8787/#/config", origin: "http://127.0.0.1:8787", pathname: "/" },
        navigator: { language: "zh-CN", clipboard: { writeText: async () => {} } },
        localStorage: {
            getItem: (k: string) => storageMap.get(k) ?? null,
            setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
            removeItem: (k: string) => { storageMap.delete(k); },
        },
        addEventListener: () => {},
        history: { replaceState: () => {}, pushState: () => {} },
        matchMedia: () => ({ matches: false, addEventListener: () => {} }),
        requestAnimationFrame: (fn: () => void) => { fn(); return 1; },
        setTimeout: () => 1,
        clearTimeout: () => {},
        setInterval: () => 1,
        clearInterval: () => {},
        fetch: async (url: string, init?: { method?: string }) => {
            if (url.endsWith("/config") && init?.method === "PUT") {
                const body = { ok: true, applied: ["config file"], restartRequired: true, restartKeys: ["forkAdoption", "maskHosts"] };
                return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
            }
            if (url.endsWith("/config")) {
                const body = { path: "D:\\demo\\bili-antigravity.json", raw: JSON.stringify({ forkAdoption: false, maskHosts: true }, null, 2), passthrough: { enabled: false, source: null }, providers: {} };
                return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
            }
            if (url.endsWith("/pricing")) {
                return { ok: true, status: 200, json: async () => ({ models: [] }), text: async () => '{"models":[]}' };
            }
            return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
        },
        URLSearchParams,
        AbortController,
        Event: class { type: string; constructor(t: string) { this.type = t; } },
        console, Date, Math, JSON, Promise, Set, Map, RegExp, Error, Object, Array, Number, String, Boolean, encodeURIComponent, decodeURIComponent,
    };
    mockWindow.window = mockWindow;
    mockWindow.self = mockWindow;
    mockWindow.globalThis = mockWindow;

    const flushMicrotasks = async () => {
        for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
    };

    vm.runInNewContext(scriptCode, mockWindow, { timeout: 5000 });
    await flushMicrotasks();

    const saveFileBtn = byId.get("save-file");
    assert.ok(saveFileBtn, "#save-file button must exist");
    byId.get("cfg-file-edit")!.value = JSON.stringify({ forkAdoption: false, maskHosts: true }, null, 2);
    saveFileBtn!.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const toastHost = byId.get("toast-host")!;
    const messages = toastHost.children.map((el) => el.textContent);
    assert.equal(
        toastHost.children.some((el) => el.className.includes("err")),
        false,
        `expected no error toast during config load/save, got ${JSON.stringify(messages)}`,
    );
    assert.ok(
        messages.some((m) => m.includes("重启") && m.includes("forkAdoption")),
        `expected restart-required toast containing "重启" and changed keys, got ${JSON.stringify(messages)}`,
    );
});

test("AC-R3-S1: node:sqlite driver.open tracks real isOpen state and compactStorageAsync aborts cleanly on close() without shouldAbort", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-ac-r3-s1-open-"));
    try {
        // 1. Direct driver.open verification against real built-in node:sqlite DatabaseSync
        const rawDbPath = path.join(dir, "driver-check.db");
        const opened = openSqliteDatabase(rawDbPath);
        assert.strictEqual(opened.db.open, true, "driver.open must be boolean true while DatabaseSync is open");
        opened.db.close();
        assert.strictEqual(opened.db.open, false, "driver.open must turn boolean false immediately after close()");

        // 2. compactStorageAsync WITHOUT shouldAbort: close() mid-compaction must abort cleanly without ERR_INVALID_STATE
        const dbPath = path.join(dir, "index.db");
        const u = UnifiedStore.open(dbPath);
        const internalDb = (u as unknown as { db: typeof opened.db }).db;
        const ins = internalDb.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 0, 'sha256', ?)");
        internalDb.transaction(() => {
            for (let i = 0; i < 1600; i++) {
                const buf = Buffer.from(`zero-ref-payload-${i}-${"x".repeat(64)}`, "utf8");
                ins.run(`zhash-${i}`, buf.byteLength, buf);
            }
        });

        let result: StorageCompactResult;
        try {
            // Schedule close() after the first batch yield (compactStorageAsync yields via setImmediate between batches).
            const compactPromise = u.compactStorageAsync({ batchSize: 100, vacuum: "full" });
            setImmediate(() => {
                u.close();
            });
            result = await compactPromise;
        } finally {
            if (internalDb.open) u.close();
        }
        assert.strictEqual(internalDb.open, false, "store db must report open === false after close()");
        assert.equal(result.aborted, true, `compactStorageAsync must abort cleanly when closed without shouldAbort: ${JSON.stringify(result)}`);
        assert.equal(result.vacuumed, "none", "aborted compaction must skip VACUUM");
    } finally {
        rmrf(dir);
    }
});

test("AC-R3-S1: corrupt payload_json, stats_json, and metadata_json degrade cleanly across list, overview, detail, and tree read paths", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-ac-r3-s1-corrupt-read-"));
    const prevDir = process.env.BILI_SESSIONS_DIR;
    try {
        process.env.BILI_SESSIONS_DIR = dir;
        _resetSessionsForTest();
        _resetStoreForTest();
        _resetDiskCacheForTest();

        const dbPath = path.join(dir, "index.db");
        const u = UnifiedStore.open(dbPath);
        u.close();

        const raw = new DatabaseSync(dbPath);
        try {
            const okSummaryText = JSON.stringify({ messages: [{ id: "m1", role: "user", contentType: "text", text: "hello" }] });
            const okSummary = Buffer.from(okSummaryText, "utf8");
            const okSummaryHash = sha256Hex(okSummaryText);
            const okMsg = Buffer.from(JSON.stringify({ id: "m1", role: "user", contentType: "text", text: "hello" }), "utf8");
            const okMsgHash = sha256Hex(okMsg.toString("utf8"));
            const insContent = raw.prepare("INSERT OR IGNORE INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)");
            insContent.run(okSummaryHash, okSummary.byteLength, okSummary);
            insContent.run(okMsgHash, okMsg.byteLength, okMsg);

            const insSess = raw.prepare(
                `INSERT INTO sessions (session_id, title, created_at, updated_at, next_block_id, next_run_id, meta_json, stats_json, metadata_json, kstate_json, tail_json)
                 VALUES (?, ?, 1000, 2000, 2, 1, '{}', ?, ?, '{}', '{}')`,
            );
            const insBlk = raw.prepare(
                `INSERT INTO blocks (block_id, session_id, ord, start_seq, end_seq, start_ref, end_ref, tier, summary_hash, one_hash, supersedes_block_id, active, created_at, covered_hash, payload_json, summary_bytes)
                 VALUES ('b1', ?, 0, 0, 0, 1, 1, 1, ?, NULL, NULL, 1, 1500, 'cov', ?, ?)`,
            );

            // Healthy sibling session
            insSess.run("healthy-s1", "Healthy Session", JSON.stringify({ requests: 4, inputTokens: 1200, cachedTokens: 600, tokensSaved: 300 }), JSON.stringify({}));
            insBlk.run(
                "healthy-s1",
                okSummaryHash,
                JSON.stringify({
                    blockId: "b1",
                    tier: 1,
                    topic: "Healthy Topic",
                    summary: "Healthy block summary",
                    active: true,
                    startRef: "m00001",
                    endRef: "m00001",
                    directBlockIds: [],
                    originalTokens: 500,
                    compressedTokens: 100,
                }),
                okSummary,
            );
            raw.prepare(
                `INSERT INTO messages (session_id, seq, msg_id, ref, ref_num, role, kind, content_hash)
                 VALUES ('healthy-s1', 0, 'm1', 'm00001', 1, 'user', 'message', ?)`,
            ).run(okMsgHash);

            // Syntactically corrupted sessions across stats_json, metadata_json, and blocks.payload_json
            const corruptRows: Array<[string, string | null, string, string, string]> = [
                ["corrupt-empty", null, "", "", ""],
                ["corrupt-trunc", null, '{"requests":1', '{"k":"trunc', '{"topic":"trunc'],
                ["corrupt-syntax", "Corrupt Stats Title", "{bad-stats", "{bad-meta", "{bad-payload"],
                ["corrupt-block-only", "Bad Payload Only", '{"requests":2}', "{}", "{not-json"],
            ];
            for (const [id, title, statsJson, metadataJson, payloadJson] of corruptRows) {
                insSess.run(id, title, statsJson, metadataJson);
                insBlk.run(id, okSummaryHash, payloadJson, okSummary);
            }
        } finally {
            raw.close();
        }

        const store = new SessionStore({ dir, enabled: true, debounceMs: 0 });
        try {
            _setStoreForTest(store);
            _resetDiskCacheForTest();

            // 1. Session list must succeed without throwing and keep healthy + degraded rows readable
            const list = await buildSessionList();
            assert.equal(list.length, 5, `expected all 5 sessions in list without throwing, got ${list.length}`);
            const healthyRow = list.find((s) => s.id === "healthy-s1");
            assert.ok(healthyRow, "healthy sibling session must remain intact in list");
            assert.equal(healthyRow!.requests, 4);

            // 2. Overview must aggregate without throwing
            const overview = await buildOverview();
            assert.equal(overview.sessions, 5, "overview must include all sessions without throwing");
            assert.ok(overview.requests >= 4, "overview must preserve healthy session request totals");

            // 3. Detail read path: healthy returns full detail; corrupted rows degrade cleanly without throwing
            const healthyDetail = await buildSessionDetail("healthy-s1");
            assert.ok(healthyDetail, "healthy session detail must load");
            assert.equal(healthyDetail!.id, "healthy-s1");
            for (const badId of ["corrupt-empty", "corrupt-trunc", "corrupt-syntax", "corrupt-block-only"]) {
                const detail = await buildSessionDetail(badId);
                assert.equal(detail, null, `corrupted session ${badId} detail must degrade cleanly to null without throwing`);
            }

            // 4. Tree read path: healthy returns tree; corrupted rows degrade cleanly without throwing
            const healthyTree = await buildSessionTree("healthy-s1");
            assert.ok(healthyTree, "healthy session tree must load");
            assert.equal(healthyTree!.blocks.length, 1);
            assert.equal(healthyTree!.blocks[0]!.blockId, "b1");
            for (const badId of ["corrupt-empty", "corrupt-trunc", "corrupt-syntax", "corrupt-block-only"]) {
                const tree = await buildSessionTree(badId);
                assert.equal(tree, null, `corrupted session ${badId} tree must degrade cleanly to null without throwing`);
            }
        } finally {
            store.closeQuietly();
        }
    } finally {
        _resetStoreForTest();
        _resetSessionsForTest();
        _resetDiskCacheForTest();
        if (prevDir === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = prevDir;
        rmrf(dir);
    }
});

test("finishPlan WeakMap caches invalidate immediately on in-place mutations and path=full skips redundant CAS churn without losing media/refcounts", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-ingest-fastpath-"));
    const dbPath = path.join(dir, "index.db");
    const store = UnifiedStore.open(dbPath);
    try {
        const sid = "fastpath-s1";
        let ccr = createContentStore();
        ccr = storeOriginal(ccr, {
            ref: "m00001",
            rawId: "r1",
            text: "original-tool-body-alpha",
            kind: "file read",
            toolName: "read_file",
            tokens: 10,
            head: "original-tool-body-alpha",
        });
        const fullView = { text: "block-full-text-v1", count: 2 };
        const session = {
            id: sid,
            createdAt: 1_700_000_000_000,
            lastSeen: 1_700_000_001_000,
            meta: { protocol: "google" },
            stats: { requests: 1 },
            metadata: {},
            state: {
                blocks: [{
                    blockId: "b1",
                    tier: 1,
                    active: true,
                    createdAt: 1_700_000_000_500,
                    startRef: "m00001",
                    endRef: "m00002",
                    summary: "sum",
                    effectiveMessageIds: ["r1", "r2"],
                    directMessageIds: ["r1", "r2"],
                }],
                messageRefs: { byRaw: { r1: "m00001", r2: "m00002" }, byRef: { m00001: "r1", m00002: "r2" }, nextId: 3 },
                deadRefs: [],
                nextBlockId: 2,
                nextRunId: 1,
            },
            blockContents: new Map([["b1", { one: null, full: fullView }]]),
            lastMessages: [
                { id: "r1", role: "user", contentType: "text", text: "msg-1", imageBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" },
                { id: "r2", role: "assistant", contentType: "text", text: "msg-2" },
            ] as CoreMessage[],
            contentStore: ccr,
        };

        // 1. Repeated planIngest matches; in-place mutation invalidates WeakMap caches immediately.
        const p1 = planIngest(toLegacyLike(session));
        const p2 = planIngest(toLegacyLike(session));
        assert.equal(p2.blocks[0]!.summaryHash, p1.blocks[0]!.summaryHash);
        assert.equal(p2.ccrEntries[0]!.origHash, p1.ccrEntries[0]!.origHash);

        fullView.text = "block-full-text-v2";
        const origKey = session.contentStore.byRef["m00001"]!.hash;
        session.contentStore.byHash[origKey] = "original-tool-body-beta";
        const p3 = planIngest(toLegacyLike(session));
        assert.equal(p3.blocks[0]!.summaryHash, sha256Hex(JSON.stringify(fullView)), "mutated block view must invalidate cache");
        assert.equal(p3.ccrEntries[0]!.origHash, sha256Hex("original-tool-body-beta"), "mutated CCR original must invalidate cache");

        // 2. Full ingest -> repeat full ingest (hits existingActiveSeqs skip) -> retire media row -> reactivate media row.
        assert.equal(store.ingestSession(p3, undefined, { completeLog: true }), true);
        const raw = new DatabaseSync(dbPath);
        try {
            const counts1 = raw.prepare("SELECT hash, refcount FROM content ORDER BY hash").all() as Array<{ hash: string; refcount: number }>;
            assert.equal(store.ingestSession(planIngest(toLegacyLike(session)), undefined, { completeLog: true }), true);
            const counts2 = raw.prepare("SELECT hash, refcount FROM content ORDER BY hash").all() as Array<{ hash: string; refcount: number }>;
            assert.deepEqual(counts2, counts1, "repeat full ingest must keep identical content refcounts");

            // Retire r1 (with media), then bring it back: reactivated row must restore message_media + refcounts cleanly.
            const retiredSession = { ...session, lastMessages: [session.lastMessages[1]!] };
            assert.equal(store.ingestSession(planIngest(toLegacyLike(retiredSession)), undefined, { completeLog: true }), true);
            const mediaAfterRetire = (raw.prepare("SELECT COUNT(*) AS c FROM message_media WHERE session_id = ?").get(sid) as { c: number }).c;
            assert.equal(mediaAfterRetire, 0, "retiring r1 releases its media mapping");

            assert.equal(store.ingestSession(planIngest(toLegacyLike(session)), undefined, { completeLog: true }), true);
            const mediaAfterReactivate = (raw.prepare("SELECT COUNT(*) AS c FROM message_media WHERE session_id = ?").get(sid) as { c: number }).c;
            assert.equal(mediaAfterReactivate, 1, "reactivating retired r1 must restore its media mapping");
            const counts3 = raw.prepare("SELECT hash, refcount FROM content ORDER BY hash").all() as Array<{ hash: string; refcount: number }>;
            assert.deepEqual(counts3, counts1, "refcounts after retire+reactivate must match original baseline");
        } finally {
            raw.close();
        }
    } finally {
        store.close();
        rmrf(dir);
    }
});

test("GET /__bili/cache-report?session=<id> serves SQLite cold sessions without polluting live pool and POST /__bili/storage/backup honors keep", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-cold-cache-report-"));
    const prevStateDir = process.env.BILI_STATE_DIR;
    const prevSessionsDir = process.env.BILI_SESSIONS_DIR;
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    let store: SessionStore | null = null;
    let proxy: http.Server | null = null;
    try {
        process.env.BILI_STATE_DIR = dir;
        process.env.BILI_STORAGE_UNIFIED = "sqlite";
        const sessionsDir = path.join(dir, "sessions");
        mkdirSync(sessionsDir, { recursive: true });
        process.env.BILI_SESSIONS_DIR = sessionsDir;

        _resetSessionsForTest();
        store = new SessionStore({ dir: sessionsDir, enabled: true, debounceMs: 0 });
        _setStoreForTest(store);
        await initSessions();

        // Create and persist a session with real cache-ledger data, then clear live pool so it is SQLite-only (cold).
        const s = getSession("cold-ledger-s1");
        s.meta.protocol = "google";
        s.stats.requests = 1;
        settleUsageReport(s, { total: 50_000, reportedCached: 45_000 });
        markDirty(s);
        await flushAllSessions({ closeStorage: false });
        _resetSessionsForTest();
        _resetDiskCacheForTest();
        assert.equal(listSessions().length, 0, "live session pool must be empty before cold lookup");

        const upstreamPort = await freePort();
        proxy = await startServer({
            ...loadOptions({}),
            port: 0,
            host: "127.0.0.1",
            upstream: `http://127.0.0.1:${upstreamPort}`,
            debug: false,
            passthrough: false,
            logFile: "off",
        });
        await once(proxy, "listening");
        const port = (proxy.address() as { port: number }).port;

        // 1. Cold session cache-report returns 200 with full ledger report and keeps live pool untouched.
        const coldRes = await rawHttpRequest({
            port,
            method: "GET",
            path: "/__bili/cache-report?session=cold-ledger-s1",
            hostHeader: `127.0.0.1:${port}`,
        });
        assert.equal(coldRes.status, 200, `cold cache-report expected 200, got ${coldRes.status}: ${coldRes.body}`);
        const coldJson = JSON.parse(coldRes.body) as { reports: Array<{ id: string; report: string }> };
        assert.equal(coldJson.reports.length, 1);
        assert.equal(coldJson.reports[0]!.id, "cold-ledger-s1");
        assert.ok(coldJson.reports[0]!.report.length > 0, "cold cache-report should include rendered ledger text");
        assert.equal(listSessions().length, 0, "cold lookup must not pollute live memory pool");

        // 2. Truly unknown session still returns 404.
        const missRes = await rawHttpRequest({
            port,
            method: "GET",
            path: "/__bili/cache-report?session=nonexistent-session",
            hostHeader: `127.0.0.1:${port}`,
        });
        assert.equal(missRes.status, 404);

        // 3. Read-only guarantee: cold lookup of a session with negative tokens (#408)
        // must clamp in-memory for reporting without writing back to SQLite.
        const rawCheck = new DatabaseSync(path.join(sessionsDir, "index.db"));
        try {
            const origStats = (rawCheck.prepare("SELECT stats_json FROM sessions WHERE session_id = ?").get("cold-ledger-s1") as { stats_json: string }).stats_json;
            const negStats = JSON.stringify({ ...JSON.parse(origStats), inputTokens: -123 });
            rawCheck.prepare("UPDATE sessions SET stats_json = ? WHERE session_id = ?").run(negStats, "cold-ledger-s1");
            const negRes = await rawHttpRequest({
                port,
                method: "GET",
                path: "/__bili/cache-report?session=cold-ledger-s1",
                hostHeader: `127.0.0.1:${port}`,
            });
            assert.equal(negRes.status, 200);
            await new Promise((r) => setTimeout(r, 30));
            const statsAfterRead = (rawCheck.prepare("SELECT stats_json FROM sessions WHERE session_id = ?").get("cold-ledger-s1") as { stats_json: string }).stats_json;
            assert.equal(statsAfterRead, negStats, "read-only cold cache-report must not trigger #408 write-back");
        } finally {
            rawCheck.close();
        }

        // 4. POST /__bili/storage/backup & compact validate keep/keepBackups strictly and rotate cleanly.
        for (const [p, b] of [
            ["/__bili/storage/backup?keep=0", "{}"],
            ["/__bili/storage/backup", JSON.stringify({ keep: true })],
            ["/__bili/storage/backup", JSON.stringify({ keep: [1] })],
            ["/__bili/storage/compact", JSON.stringify({ vacuum: "none", keepBackups: false })],
        ] as const) {
            const bad = await rawHttpRequest({
                port,
                method: "POST",
                path: p,
                hostHeader: `127.0.0.1:${port}`,
                body: b,
            });
            assert.equal(bad.status, 400, `expected 400 for ${p} ${b}, got ${bad.status}: ${bad.body}`);
        }

        const b1 = await rawHttpRequest({
            port,
            method: "POST",
            path: "/__bili/storage/backup?keep=2",
            hostHeader: `127.0.0.1:${port}`,
            body: "{}",
        });
        assert.equal(b1.status, 200, `backup 1 failed: ${b1.body}`);
        await new Promise((r) => setTimeout(r, 20));
        // Empty ?keep= query must not shadow body keep=1.
        const b2 = await rawHttpRequest({
            port,
            method: "POST",
            path: "/__bili/storage/backup?keep=",
            hostHeader: `127.0.0.1:${port}`,
            body: JSON.stringify({ keep: 1 }),
        });
        assert.equal(b2.status, 200, `backup 2 failed: ${b2.body}`);
        const backups = readdirSync(path.join(sessionsDir, "backups")).filter((f) => /^index-.*\.db$/.test(f));
        assert.equal(backups.length, 1, `expected keep=1 to rotate backups down to 1, got ${backups.length}`);

        await new Promise((r) => setTimeout(r, 20));
        const cmp = await rawHttpRequest({
            port,
            method: "POST",
            path: "/__bili/storage/compact?vacuum=none&keepBackups=1",
            hostHeader: `127.0.0.1:${port}`,
            body: "{}",
        });
        assert.equal(cmp.status, 200, `compact with keepBackups=1 failed: ${cmp.body}`);
        const backupsAfterCompact = readdirSync(path.join(sessionsDir, "backups")).filter((f) => /^index-.*\.db$/.test(f));
        assert.equal(backupsAfterCompact.length, 1, `expected compact keepBackups=1 to keep 1 backup, got ${backupsAfterCompact.length}`);
    } finally {
        if (proxy) await closeServer(proxy);
        _resetStoreForTest();
        _resetSessionsForTest();
        _resetDiskCacheForTest();
        store?.closeQuietly();
        if (prevStateDir === undefined) delete process.env.BILI_STATE_DIR;
        else process.env.BILI_STATE_DIR = prevStateDir;
        if (prevSessionsDir === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = prevSessionsDir;
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        rmrf(dir);
    }
});

test("webSummaryRows strips heavy metadata blobs, caches incrementally, and invalidates across connections; deferWalCheckpoint defers hot-path checkpoint", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-websummary-cache-"));
    try {
        const dbPath = path.join(dir, "index.db");
        const u = UnifiedStore.open(dbPath);
        try {
            const makeLegacy = (id: string, requests: number, updatedAt: number) => ({
                id,
                createdAt: 1_000,
                lastSeen: updatedAt,
                meta: { protocol: "google", title: `Title ${id}` },
                stats: { requests, inputTokens: requests * 1000, cachedTokens: requests * 900, outputTokens: 100, contextTokens: 5000, tokensSaved: 0 },
                metadata: {
                    lastModel: "gemini-4-neon-xhigh",
                    cachePriceProfileAbs: true,
                    ingestClean: { cleanedById: { big: "X".repeat(60_000) }, seenIds: ["big"] },
                    foldAnchors: { m00001: "A".repeat(20_000) },
                    cacheLedger: {
                        agg: { requests, input: requests * 1000, cached: requests * 900, output: 100 },
                        folds: [{ bid: "b1", S: 10_000, sigma: 200, T: 1000, requestsAfter: 5 }],
                        lines: Array.from({ length: 50 }, (_, idx) => ({ seq: idx + 1, input: 1000, cached: 900 })),
                    },
                },
                state: { blocks: [], messageRefs: { byRaw: {}, byRef: {} }, nextBlockId: 1, nextRunId: 1 },
                blockContents: new Map(),
                lastMessages: [{ id: "m1", role: "user" as const, contentType: "text" as const, text: "hello" }],
                lastMessagesFolded: false,
            });

            // 1. Ingest 20 times with deferWalCheckpoint: true -> periodic checkpoint must NOT fire synchronously
            for (let i = 1; i <= 20; i++) {
                const ok = u.ingestSession(planIngest(makeLegacy("s1", i, 2000 + i)), undefined, { deferWalCheckpoint: true });
                assert.equal(ok, true);
            }
            const suffixImmediately = u.walDiagnosticsSuffix();
            assert.equal(suffixImmediately?.includes("lastCheckpoint="), false, "deferWalCheckpoint must keep periodic WAL checkpoint off the synchronous ingest hot path");
            await new Promise((r) => setTimeout(r, 240));
            const suffixAfterIdle = u.walDiagnosticsSuffix();
            assert.ok(suffixAfterIdle?.includes("lastCheckpoint=(busy="), `deferred WAL checkpoint must land after idle timer: ${suffixAfterIdle}`);

            // 2. webSummaryRows strips heavy non-summary metadata blobs while preserving summary-critical fields and exact boolean types
            const rows1 = u.webSummaryRows();
            assert.equal(rows1.length, 1);
            assert.ok(rows1[0]!.metadataJson.length < 2_000, `expected stripped metadataJson < 2KB, got ${rows1[0]!.metadataJson.length}`);
            const parsedMeta = JSON.parse(rows1[0]!.metadataJson) as Record<string, unknown>;
            assert.equal(parsedMeta.lastModel, "gemini-4-neon-xhigh");
            assert.equal(parsedMeta.cachePriceProfileAbs, true, "boolean JSON types must survive json_remove intact");
            assert.equal("ingestClean" in parsedMeta, false);
            assert.equal("foldAnchors" in parsedMeta, false);
            const led = parsedMeta.cacheLedger as { agg?: { requests?: number }; folds?: unknown[]; lines?: unknown };
            assert.equal(led.agg?.requests, 20);
            assert.equal(led.folds?.length, 1);
            assert.equal("lines" in led, false);

            // 3. Warm cache hit returns exact cached row object, and in-process write invalidates that session
            const rows2 = u.webSummaryRows();
            assert.equal(rows2[0], rows1[0], "warm unchanged session must hit incremental webSummaryCache");
            u.ingestSession(planIngest(makeLegacy("s1", 21, 3000)));
            const rows3 = u.webSummaryRows();
            assert.notEqual(rows3[0], rows1[0], "in-process write must invalidate webSummaryCache for the updated session");
            assert.equal((JSON.parse(rows3[0]!.statsJson) as { requests: number }).requests, 21);

            // 4. Cross-connection write bumps PRAGMA data_version and invalidates the cache
            const foreign = new DatabaseSync(dbPath);
            try {
                foreign.prepare("UPDATE sessions SET title = 'Foreign Updated' WHERE session_id = 's1'").run();
            } finally {
                foreign.close();
            }
            const rows4 = u.webSummaryRows();
            assert.equal(rows4[0]!.title, "Foreign Updated", "cross-connection update must invalidate webSummaryCache via data_version");
        } finally {
            u.close();
        }
    } finally {
        rmrf(dir);
    }
});
