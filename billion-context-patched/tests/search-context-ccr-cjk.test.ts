import assert from "node:assert/strict";
import test from "node:test";
import {
    createContentStore,
    createCore,
    createInitialState,
    defaultConfig,
    storeOriginal,
    type CoreMessage,
} from "acp-kernel";
import { executeSearchContextTarget } from "../src/decompress-shared.ts";
import { buildVisibilityMarker, executeProxyTool, type LoopCtx } from "../src/loop/core.ts";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import { _resetSessionsForTest, getSession, type Session } from "../src/session.ts";
import { adoptContentStore, storeEffectiveCcr } from "../src/ccr-store.ts";

const core = createCore({ countTokens: (text) => Math.ceil(text.length / 4) });
const config = defaultConfig(100_000, {
    compress: { minCompressRange: 0, minSummaryLength: 1, maxSummaryLength: 5000 },
    preserveRecentMessages: 2,
    preserveRecentTokens: 0,
});

function hasUnpairedSurrogate(s: string): boolean {
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
            const n = s.charCodeAt(i + 1);
            if (!(n >= 0xdc00 && n <= 0xdfff)) return true;
            i++;
        } else if (c >= 0xdc00 && c <= 0xdfff) {
            return true;
        }
    }
    return false;
}

function createCcrSession(id: string): Session {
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

test.beforeEach(() => {
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
});

test.afterEach(() => {
    _resetSessionsForTest();
    _resetStoreForTest();
});

test("search_context searches CCR contentStore when 0 compressed blocks exist (hit + clean no-match marker)", () => {
    const session = createCcrSession("ccr-zero-blocks");
    const store = storeOriginal(createContentStore(), {
        ref: "m00042",
        rawId: "h_42",
        text: "Running integration suite...\n" + "ok line\n".repeat(40) + "FATAL: sqlite checkpoint lock contention at store.ts:407\n",
        kind: "shell output",
        toolName: "run_command",
        tokens: 28_500,
        head: "Running integration suite...",
        command: "npm test",
        lines: 43,
    });
    adoptContentStore(session, store);

    const ctx = { config, messages: [], session, log: () => {} };
    const hit = executeSearchContextTarget({ query: "checkpoint contention" }, core, session.id, session.state, ctx);
    assert.equal(hit.outcome, "success");
    assert.match(hit.text, /^Found 0 summary block\(s\) for "checkpoint contention" — but 1 stored CCR payload\(s\) match:/);
    assert.ok(hit.text.includes("#m00042 (shell output · 28,500 tok · 43 lines · `npm test`)"));
    assert.ok(hit.text.includes('acp_retrieve({ ref: "m00042", pattern: "..." })'));
    assert.ok(hit.text.includes("【checkpoint】"), "snippet highlights matched term");

    const markerHit = buildVisibilityMarker("search_context", hit.text);
    assert.ok(markerHit.includes("🔍") && !markerHit.includes("❌"));

    const miss = executeSearchContextTarget({ query: "quantum-unicorn-999" }, core, session.id, session.state, ctx);
    assert.equal(miss.outcome, "success");
    assert.match(miss.text, /^\[No stored CCR payloads matched "quantum-unicorn-999" among 1 stored payload\(s\) \(no compressed blocks exist yet\)/);
    const markerMiss = buildVisibilityMarker("search_context", miss.text);
    assert.ok(markerMiss.includes("🔍") && !markerMiss.includes("❌"), "CCR no-match must NOT trigger failure icon");
});

test("search_context returns exact legacy empty string when both blocks and CCR store are empty", () => {
    const session = getSession("empty-both");
    const out = executeSearchContextTarget({ query: "anything" }, core, session.id, session.state, {
        config,
        messages: [],
        session,
        log: () => {},
    });
    assert.equal(out.text, "[No compressed blocks exist yet — nothing to search.]");
});

test("search_context searches CCR contentStore alongside folded blocks and respects foreign read-only framing", () => {
    const session = createCcrSession("ccr-with-blocks");
    const messages: CoreMessage[] = Array.from({ length: 12 }, (_, i) => ({
        id: `msg-${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        contentType: "text",
        text: `Turn ${i}: planning auth token cleanup `.repeat(10),
    }));
    const turn = core.processTurn({ messages, state: createInitialState(), config, tokenCount: 2000 });
    const compressed = core.applyCompression({
        ranges: [{ startRef: "m00001", endRef: "m00008", summary: "Auth token cleanup milestone completed.", topic: "Auth Cleanup" }],
        state: turn.state,
        messages: turn.messages,
        config,
    });
    session.state = compressed.state;

    const store = storeOriginal(createContentStore(), {
        ref: "m00015",
        rawId: "h_15",
        text: "Auth token audit report: found expired oauth2-bearer-leaker in legacy middleware.",
        kind: "shell output",
        toolName: "run_command",
        tokens: 25_000,
        head: "Auth token audit report",
        command: "rg oauth2",
        lines: 120,
    });
    adoptContentStore(session, store);

    const own = executeSearchContextTarget({ query: "auth" }, core, session.id, session.state, {
        config,
        messages: [],
        session,
        log: () => {},
    });
    assert.match(own.text, /^Found 1 block\(s\) for "auth":/);
    assert.ok(own.text.includes("Stored CCR tool-output hit(s)"));
    assert.ok(own.text.includes("#m00015"));
    assert.ok(own.text.includes('call acp_retrieve({ ref: "m00015", pattern: "..." })'));

    // Foreign resident lookup must mark CCR hit read-only and never mutate foreign store
    const beforeStoreJson = JSON.stringify(session.contentStore);
    const foreignCaller = getSession("caller-other");
    const foreignRes = executeSearchContextTarget(
        { query: "oauth2-bearer-leaker", conversation_id: session.id },
        core,
        foreignCaller.id,
        foreignCaller.state,
    );
    assert.match(foreignRes.text, new RegExp(`in session ${session.id}`));
    assert.ok(foreignRes.text.includes(`[read-only in session ${session.id}]`));
    assert.ok(!foreignRes.text.includes('call acp_retrieve({ ref: "m00015"'));
    assert.equal(JSON.stringify(session.contentStore), beforeStoreJson);
});

test("search_context falls back to bm25-cjk for unsegmented Chinese queries across summaries, originals, and CCR payloads", () => {
    const session = createCcrSession("cjk-bm25-all-corpora");
    const messages: CoreMessage[] = Array.from({ length: 12 }, (_, i) => ({
        id: `cjk-${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        contentType: "text",
        text: `第${i}轮讨论内容 `.repeat(10),
    }));
    const turn = core.processTurn({ messages, state: createInitialState(), config, tokenCount: 2000 });
    const compressed = core.applyCompression({
        ranges: [{
            startRef: "m00001",
            endRef: "m00008",
            topic: "缓存协议",
            summary: "前缀".padStart(160, "常规逻辑处理。") + "增量压缩会导致缓存前缀失效，需对齐批次边界。",
        }],
        state: turn.state,
        messages: turn.messages,
        config,
    });
    session.state = compressed.state;
    session.blockContents.set(session.state.blocks[0]!.blockId, {
        one: { text: "摘要", count: 8 },
        full: { text: "原文细节：并发事务中检测到数据库死锁回滚重试。", count: 8 },
    });
    adoptContentStore(
        session,
        storeOriginal(createContentStore(), {
            ref: "m00020",
            rawId: "h_20",
            text: "🚀".repeat(5) + "测试报告输出：检测到长会话上下文指纹漂移告警。",
            kind: "shell output",
            tokens: 26_000,
            head: "测试报告输出",
        }),
    );

    const ctx = { config, messages: [], session, log: () => {} };

    // 1. Summary unsegmented CJK recall
    const summaryHit = executeSearchContextTarget({ query: "压缩缓存前缀失效" }, core, session.id, session.state, ctx);
    assert.match(summaryHit.text, /^Found 1 block\(s\) for "压缩缓存前缀失效":/);
    assert.ok(summaryHit.text.includes("【"), "summary CJK hit is highlighted");
    assert.ok(!hasUnpairedSurrogate(summaryHit.text));

    // 2. Folded original unsegmented CJK recall (non-contiguous, falls back to bm25-cjk)
    const origHit = executeSearchContextTarget({ query: "并发死锁重试" }, core, session.id, session.state, ctx);
    assert.match(origHit.text, /^Found 0 summary block\(s\) for "并发死锁重试" — but 1 folded original\(s\) match:/);
    assert.ok(origHit.text.includes("【"), "original CJK hit is highlighted");
    assert.ok(!hasUnpairedSurrogate(origHit.text));

    // 3. CCR stored payload unsegmented CJK recall (with astral emoji nearby)
    const ccrHit = executeSearchContextTarget({ query: "上下文指纹漂移" }, core, session.id, session.state, ctx);
    assert.match(ccrHit.text, /^Found 0 summary block\(s\) for "上下文指纹漂移" — but 1 stored CCR payload\(s\) match:/);
    assert.ok(ccrHit.text.includes("#m00020"));
    assert.ok(ccrHit.text.includes("【"), "CCR CJK hit is highlighted");
    assert.ok(!hasUnpairedSurrogate(ccrHit.text));
});

test("search_context derived child falls back to parent CCR store when child has no blocks or store", () => {
    const parent = createCcrSession("ccr-parent");
    adoptContentStore(
        parent,
        storeOriginal(createContentStore(), {
            ref: "m00009",
            rawId: "h_9",
            text: "Parent-only CCR payload containing sentinel-ccr-token-xyz.",
            kind: "shell output",
            tokens: 25_000,
            head: "Parent-only CCR payload",
        }),
    );
    const child = getSession("ccr-child");
    child.metadata.derivedFromSessionId = parent.id;

    const res = executeSearchContextTarget({ query: "sentinel-ccr-token-xyz" }, core, child.id, child.state, {
        config,
        messages: [],
        session: child,
        log: () => {},
    });
    assert.match(res.text, new RegExp(`in session ${parent.id}`));
    assert.ok(res.text.includes("#m00009"));
});

test("search_context CCR corpus tries exact substring first and ignores Windows-path noise on bm25-cjk fallback", () => {
    const session = createCcrSession("ccr-path-anti-noise");
    const store = storeOriginal(createContentStore(), {
        ref: "m00031",
        rawId: "h_31",
        text: "Compiling modules on drive d and c; unrelated logs without target file.\n" + "ok\n".repeat(30),
        kind: "shell output",
        toolName: "run_command",
        tokens: 26_000,
        head: "Compiling modules",
        command: "npm run build",
        lines: 31,
    });
    adoptContentStore(session, store);

    const ctx = { config, messages: [], session, log: () => {} };
    const missPath = executeSearchContextTarget({ query: "d:\\billion-context\\missing.ts" }, core, session.id, session.state, ctx);
    assert.match(missPath.text, /^\[No stored CCR payloads matched/);

    // Exact path hit still matches cleanly via substring first
    const store2 = storeOriginal(store, {
        ref: "m00032",
        rawId: "h_32",
        text: "Failed opening d:\\billion-context\\missing.ts: ENOENT\n",
        kind: "shell output",
        toolName: "run_command",
        tokens: 26_000,
        head: "Failed opening file",
        command: "type file",
        lines: 2,
    });
    adoptContentStore(session, store2);
    const hitPath = executeSearchContextTarget({ query: "d:\\billion-context\\missing.ts" }, core, session.id, session.state, ctx);
    assert.ok(hitPath.text.includes("#m00032"));
    assert.ok(!hitPath.text.includes("#m00031"));
});

test("search_context recalls camelCase/stems with highlights, anchors latest update, and deduplicates per turn", () => {
    const session = getSession("search-p1-enhancements", { protocol: "google", upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com" });
    const messages: CoreMessage[] = Array.from({ length: 14 }, (_, i) => ({
        id: `p1m-${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        contentType: "text",
        text: `Turn ${i} context `.repeat(12),
    }));
    const turn = core.processTurn({ messages, state: createInitialState(), config, tokenCount: 2000 });
    session.state = turn.state;

    // Create 6 blocks matching "ledger" where older blocks (b1..b5) have higher TF,
    // and the newest block (b6) contains a camelCase CacheLedger / failing note that would be pushed to rank 6.
    session.state.blocks = [
        {
            blockId: "b1", runId: "r1", tier: 1, active: true, topic: "Old 1",
            summary: "ledger ledger ledger old entry 1",
            directMessageIds: [], effectiveMessageIds: [], directBlockIds: [],
            compressedTokens: 100, createdAt: 100, survivedCount: 0, generation: "young",
        },
        {
            blockId: "b2", runId: "r1", tier: 1, active: true, topic: "Old 2",
            summary: "ledger ledger ledger old entry 2",
            directMessageIds: [], effectiveMessageIds: [], directBlockIds: [],
            compressedTokens: 100, createdAt: 200, survivedCount: 0, generation: "young",
        },
        {
            blockId: "b3", runId: "r1", tier: 1, active: true, topic: "Old 3",
            summary: "ledger ledger ledger old entry 3",
            directMessageIds: [], effectiveMessageIds: [], directBlockIds: [],
            compressedTokens: 100, createdAt: 300, survivedCount: 0, generation: "young",
        },
        {
            blockId: "b4", runId: "r1", tier: 1, active: true, topic: "Old 4",
            summary: "ledger ledger ledger old entry 4",
            directMessageIds: [], effectiveMessageIds: [], directBlockIds: [],
            compressedTokens: 100, createdAt: 400, survivedCount: 0, generation: "young",
        },
        {
            blockId: "b5", runId: "r1", tier: 1, active: true, topic: "Old 5",
            summary: "ledger ledger old entry 5",
            directMessageIds: [], effectiveMessageIds: [], directBlockIds: [],
            compressedTokens: 100, createdAt: 500, survivedCount: 0, generation: "young",
        },
        {
            blockId: "b6", runId: "r1", tier: 1, active: true, topic: "Newest Cache Update",
            summary: "Refactored cache ledger eviction after tests failed in retry path.",
            directMessageIds: [], effectiveMessageIds: [], directBlockIds: [],
            compressedTokens: 100, createdAt: 900, survivedCount: 0, generation: "young",
        },
    ];

    const ctx: LoopCtx = { core, config, messages: [], session, log: () => {} };

    // 1. CamelCase query recalls "cache ledger" and highlights subword 【cache】
    const camelRes = executeSearchContextTarget({ query: "CacheLedger" }, core, session.id, session.state, ctx);
    assert.match(camelRes.text, /^Found 1 block\(s\) for "CacheLedger":/);
    assert.ok(camelRes.text.includes("b6"));
    assert.ok(camelRes.text.includes("【cache】"), camelRes.text);

    // 2. Stemmed query "failing" recalls "failed"
    const stemRes = executeSearchContextTarget({ query: "failing" }, core, session.id, session.state, ctx);
    assert.match(stemRes.text, /^Found 1 block\(s\) for "failing":/);
    assert.ok(stemRes.text.includes("b6"));

    // 3. applyLatestUpdateAnchor promotes strictly newer b6 into top-5 when older b1..b5 outscore it
    const anchoredRes = executeSearchContextTarget({ query: "ledger", limit: 5 }, core, session.id, session.state, ctx);
    assert.match(anchoredRes.text, /^Found 5 block\(s\) for "ledger":/);
    assert.ok(anchoredRes.text.includes("b1"), "top rank 0 stays preserved");
    assert.ok(anchoredRes.text.includes("b6"), "latest update block b6 promoted into top-5");

    // 4. executeProxyTool same-turn dedup + foldEpoch invalidation + safe visibility marker
    const seen = new Set<string>();
    const first = executeProxyTool("search_context", { query: "FAILED" }, ctx, "c1", undefined, seen);
    assert.equal(first.outcome, "success");
    const dup = executeProxyTool("search_context", { query: "  failed  " }, ctx, "c2", undefined, seen);
    assert.equal(dup.outcome, "success");
    assert.ok(dup.text.startsWith("[search_context skipped:"));
    const dupMarker = buildVisibilityMarker("search_context", dup.text);
    assert.ok(dupMarker.includes("🔍") && !dupMarker.includes("❌"), `skip marker must not show ❌: ${dupMarker}`);

    // Different limit is NOT skipped
    const diffLimit = executeProxyTool("search_context", { query: "FAILED", limit: 3 }, ctx, "c3", undefined, seen);
    assert.ok(!diffLimit.text.startsWith("[search_context skipped:"));

    // Incrementing foldEpoch invalidates same-turn dedup cache
    session.transient = { foldEpoch: 1 };
    const postFold = executeProxyTool("search_context", { query: "FAILED" }, ctx, "c4", undefined, seen);
    assert.ok(!postFold.text.startsWith("[search_context skipped:"));
});
