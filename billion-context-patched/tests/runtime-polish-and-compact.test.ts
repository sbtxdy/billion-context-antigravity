import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import type { CoreMessage } from "acp-kernel";
import {
    _resetAffinityPersistForTest,
    flushPrefixAffinity,
    hydrateAffinityUnified,
} from "../src/affinity-persist.ts";
import { auditCompressedBlock } from "../src/compress-audit.ts";
import { loadOptions } from "../src/config.ts";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import { prefixAffinity } from "../src/prefix-affinity.ts";
import { deriveTitle, startServer } from "../src/server.ts";
import {
    _resetSessionsForTest,
    closeSessionStorage,
    flushAllSessions,
    initSessions,
} from "../src/session.ts";
import { gcSessionFiles } from "../src/session-gc.ts";
import {
    displaySessionTitle,
    extractAntigravityTaskMessage,
    stripAntigravityTitleEnvelope,
} from "../src/session-title.ts";
import { UnifiedStore, sha256Hex, type StorageCompactResult } from "../src/storage/store.ts";
import { runStorageBackupCommand } from "../src/storage-backup-repair.ts";
import { renderPage } from "../src/web/page.ts";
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

        // Inspect raw SQLite: fresh b1 must be compressed with \0BCZ; also seed legacy uncompressed content + legacy plaintext block + zero-ref orphan
        const legacySumHash = sha256Hex(legacySummaryBody);
        const raw = new DatabaseSync(dbPath);
        try {
            const b1Row = raw
                .prepare("SELECT summary_bytes FROM blocks WHERE session_id = 's-compact' AND block_id = 'b1'")
                .get() as { summary_bytes: Uint8Array };
            assert.ok(b1Row.summary_bytes && b1Row.summary_bytes.byteLength > 4, "b1 inline summary_bytes must remain non-null (Ruling 7439-2)");
            assert.equal(b1Row.summary_bytes[0], 0x00);
            assert.equal(b1Row.summary_bytes[1], 0x42);
            assert.equal(b1Row.summary_bytes[2], 0x43);
            assert.equal(b1Row.summary_bytes[3], 0x5a);
            assert.ok(
                b1Row.summary_bytes.byteLength < Buffer.byteLength(bigSummary, "utf8") * 0.4,
                `expected >=60% inline shrink, got ${b1Row.summary_bytes.byteLength}/${Buffer.byteLength(bigSummary, "utf8")}`,
            );

            // Seed legacy uncompressed content rows (30 copies with distinct text) + orphan row + legacy uncompressed block b2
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

        // First compact pass: backs up first, compresses legacy content + legacy block b2, sweeps orphan, shrinks file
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
        assert.equal(firstBody.blocksCompressed, 2, "expected legacy plaintext b2 + multi-byte CJK TEXT block b3 to be compacted");
        assert.equal(firstBody.zeroRefDeleted, 1, "expected zero-ref orphan to be collected");
        assert.equal(firstBody.vacuumed, "full");
        assert.ok(firstBody.bytesAfter < firstBody.bytesBefore, `expected file shrink: ${firstBody.bytesBefore} -> ${firstBody.bytesAfter}`);

        // Second compact pass: idempotent (zero new rows compressed)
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

        // Close server + store and verify all blocks and messages read back byte-identical
        await closeServer(proxy);
        proxy = null;
        _resetStoreForTest();
        store.closeQuietly();
        store = null;

        const verifyDb = UnifiedStore.open(dbPath);
        try {
            const blocks = verifyDb.getBlocks("s-compact");
            assert.equal(blocks.length, 3);
            assert.equal(blocks[0]!.summary, bigSummary);
            assert.equal(blocks[1]!.summary, legacySummaryBody);
            assert.ok(blocks[2]!.summary.includes("这是一段重复的中文压缩摘要记录"));
            const msgs = verifyDb.getMessages("s-compact");
            assert.equal(msgs.length, 31);
            assert.equal(msgs[1]!.content, `${legacyContentBody}-0`);
            assert.equal(msgs[30]!.content, `${legacyContentBody}-29`);
        } finally {
            verifyDb.close();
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
