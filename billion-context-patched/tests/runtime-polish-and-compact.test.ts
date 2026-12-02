import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, statSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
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
import {
    displaySessionTitle,
    extractAntigravityTaskMessage,
    stripAntigravityTitleEnvelope,
} from "../src/session-title.ts";
import { UnifiedStore, sha256Hex, type StorageCompactResult } from "../src/storage/store.ts";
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
