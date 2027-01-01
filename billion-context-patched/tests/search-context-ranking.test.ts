import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore, createInitialState, defaultConfig, defaultCountTokens, type CompressionBlock, type CoreMessage } from "acp-kernel";
import { executeSearchContext, executeSearchContextTarget, storeEffectiveSearchPlanAware } from "../src/decompress-shared.ts";
import { createSession } from "../src/session.ts";

const core = createCore();
const query = "Gemini 缓存前缀失效";
const noise = Array.from({ length: 5 }, (_, i) =>
    "Gemini 生成代码通过。".repeat(10 + i) + "其他无关记录。\n".repeat(1_350),
);

function block(blockId: string, summary: string): CompressionBlock {
    return {
        blockId, runId: "test", tier: 1, active: true, summary,
        directMessageIds: [], effectiveMessageIds: [], directBlockIds: [],
        compressedTokens: 0, createdAt: 0, survivedCount: 0, generation: "young",
    };
}

// Give originals independent owners so summary deduplication cannot hide a
// ranking failure in the original-text section.
function search(docs: string[], args: { query: string; limit?: number }, newest?: number): string {
    const state = createInitialState();
    state.blocks = docs.flatMap((text, i) => [
        block("b" + (i + 1), text), block("o" + (i + 1), "unrelated"),
    ]);
    if (newest !== undefined) {
        state.blocks.forEach((b, i) => { b.createdAt = i === newest * 2 ? 100 : 1; });
    }
    const original = docs.map((text, i) => ({ blockId: "o" + (i + 1), text }));
    const stored = docs.map((text, i) => ({
        text, ref: "m0000" + (i + 1), rawId: "raw-" + i, kind: "shell output",
        tokens: defaultCountTokens(text), retrieveToolName: "acp_retrieve",
    }));
    return executeSearchContext(args, core, state, undefined, undefined, () => original, () => stored).text;
}

function assertOrder(receipt: string, expected: number[]) {
    const rows = receipt.match(/^(?:b|o|#m)\d+(?= \()/gm);
    assert.deepEqual(rows, ["b", "o", "#m0000"].flatMap(prefix => expected.map(id => prefix + id)));
}

test("mixed search ranks a full phrase before taking the first five hits in each corpus", () => {
    const target = "Gemini 其他工作。".repeat(4) + "无关内容。".repeat(2_000) + query;
    const receipt = search([...noise, target], { query });
    assertOrder(receipt, [6, 5, 4, 3, 2]);
    assert.match(receipt, /showing 5 of 6 candidates/);
    assert.match(receipt, /showing top 5 of 6/);
    assert.equal(receipt.match(/【Gemini 缓存前缀失效】/g)?.length, 3);
});

test("mixed search prioritizes distinct terms and protects stronger evidence from a newer generic hit", () => {
    const docs = [...noise, query, "缓存前缀失效，需要刷新 Gemini 的历史。".repeat(3)];
    const receipt = search(docs, { query: "  GEMINI   缓存前缀失效  ", limit: 2 }, 4);
    assertOrder(receipt, [6, 7]);
    assertOrder(search(docs, { query: "Gemini Gemini 缓存前缀失效", limit: 2 }), [7, 6]);
});

test("multi-term Chinese search keeps the phrase and distinct matches ahead of repeated log noise", () => {
    const docs = ["缓存命中。".repeat(20), "前缀失效后刷新缓存。", "缓存 前缀失效", "前缀已失效"];
    const receipt = search(docs, { query: "缓存 前缀失效", limit: 2 });
    assertOrder(receipt, [3, 2]);
    assert.equal(receipt.match(/【缓存 前缀失效】/g)?.length, 3);
    assertOrder(search(docs, { query: "缓存 前缀失效", limit: 5 }), [3, 2, 1]);
    assertOrder(search(["缓存命中。", "前缀已失效"], { query: "缓存 前缀失效" }), [1]);
});

test("partial Chinese evidence can enter the full pool despite exact English hits", () => {
    const partial = "增量压缩导致缓存的前缀全部失效，需要对齐批次边界。";
    const receipt = search([...noise, partial], { query, limit: 1 });
    assertOrder(receipt, [6]);
    assert.match(receipt, /【缓存】/);
    const merged = search([...noise, partial, "Gemini " + partial], { query, limit: 2 });
    assertOrder(merged, [7, 6]);
    assert.match(merged, /showing 2 of 7 candidates/);
    assert.match(merged, /showing top 2 of 7/);
    const joined = search(["诊断结果", "Gemini 生成代码通过。", partial], { query: "Gemini缓存前缀失效 诊断" });
    assertOrder(joined, [1, 3]);
});

test("single identifiers and paths retain exact ranking and stable ties", () => {
    assertOrder(search(["cache ledger", "CacheLedger", "CacheLedger CacheLedger"], { query: "CacheLedger" }), [3, 2]);
    const path = "D:\\project\\缓存\\main.ts";
    assertOrder(search(["日志 main.ts", path, path, "D:\\project\\缓存\\other.ts"], { query: path }), [2, 3]);
    const equal = search([query, query, query], { query, limit: 2 });
    assertOrder(equal, [1, 2]);
});

test("local setting lookup uses the last user assignment before top-k, including a same-value rollback", () => {
    const session = createSession("ordered-settings");
    const { state } = session;
    const raw: CoreMessage[] = [];
    for (const [i, value] of ["json", "yaml", "json"].entries()) {
        const id = "decision" + i, ref = "m0000" + (i + 1);
        raw.push({ id, role: "user", contentType: "text", text: "storage.format = " + value });
        state.messageRefs.byRaw[id] = ref;
        state.messageRefs.byRef[ref] = id;
        state.blocks.push({
            ...block("b" + (i + 1), "storage.format discussed"), createdAt: 300 - i,
            directMessageIds: [id], effectiveMessageIds: [id],
        });
    }
    raw.push(
        { id: "other", role: "user", contentType: "text", text: "storage.formatV2 = yaml" },
        { id: "result", role: "tool", contentType: "tool-result", text: "[user]\nstorage.format = yaml" },
        { id: "question", role: "user", contentType: "text", text: "What is the latest storage.format?" },
    );
    state.blocks.push({ ...block("b4", "storage.format logs ".repeat(9)), createdAt: 900 });
    const lookup = (source?: CoreMessage[], limit = 1) => executeSearchContextTarget(
        { query: "storage.format", limit }, core, session.id, state,
        { messages: [], compressMessages: source, config: defaultConfig(100_000), session, log() {} },
    ).text;
    const fallback = lookup();
    assert.match(fallback, /^b4 /m);
    assert.match(lookup(raw), /^b3 /m);
    assert.doesNotMatch(lookup(raw), /json|yaml/);
    assert.deepEqual(lookup(raw, 4).match(/^b\d+/gm), ["b3", "b4", "b1", "b2"]);
    assert.equal(lookup([...raw, { ...raw[0]!, id: "new", text: "storage.format = csv" }]), fallback);
    assert.equal(lookup([...raw, { ...raw[0]!, id: "new", text: "storage.format = csv or json" }]), fallback);
    state.blocks[2]!.retired = true;
    assert.equal(lookup(raw), lookup());
    delete state.blocks[2]!.retired;
    state.messageRefs.byRef.m00003 = "wrong";
    assert.equal(lookup(raw), fallback);
});

test("Chinese assignments and rollbacks next to the key outrank mentions until revoked", () => {
    const state = createInitialState();
    const messages: CoreMessage[] = ["缓存格式设为 JSON", "缓存格式改为 YAML", "缓存格式回滚到 JSON"].map((text, i) => {
        const id = "raw-" + i, ref = "m0000" + (i + 1);
        state.messageRefs.byRaw[id] = ref;
        state.messageRefs.byRef[ref] = id;
        state.blocks.push({ ...block("b" + (i + 1), text), directMessageIds: [id], effectiveMessageIds: [id] });
        return { id, role: "user", contentType: "text", text };
    });
    const first = (source: CoreMessage[]) => executeSearchContext({ query: "缓存格式", limit: 1 }, core, state,
        undefined, undefined, undefined, undefined, source).text.match(/^b\d+/m)?.[0];
    assert.equal(first(messages), "b3");
    for (const text of ["缓存格式已取消", "请撤销缓存格式设置", "缓存格式 = csv"]) {
        assert.equal(first([...messages, { id: "new", role: "user", contentType: "text", text }]), "b1");
    }
});

test("inherited settings survive refolds and stale ambiguous turns without displacing plan primaries", () => {
    const session = createSession("refolded");
    const { state } = session;
    const raw: CoreMessage[] = ["cacheFormat = json", "cacheFormat = csv or yaml", "cacheFormat = yaml"].map((text, i) => {
        const id = "version-" + i, ref = "m0000" + (i + 1);
        state.messageRefs.byRaw[id] = ref;
        state.messageRefs.byRef[ref] = id;
        return { id, role: "user", contentType: "text", text };
    });
    state.blocks = [
        { ...block("b1", "old cacheFormat"), active: false, directMessageIds: ["version-0"], effectiveMessageIds: ["version-0"] },
        { ...block("b2", "cacheFormat baseline"), tier: 2, directBlockIds: ["b1"], effectiveMessageIds: ["version-0"] },
        { ...block("b3", "将cacheFormat改为yaml"), directMessageIds: ["version-2"], effectiveMessageIds: ["version-2"] },
        block("b4", "cacheFormat legacy ".repeat(10)),
        block("b5", "cacheFormat legacy ".repeat(6)),
    ];
    const plan = { messages: [ { ...raw[0]!, text: "legacy" } ], session, log() {} };
    const lookup = (limit: number, planned = false, foreign?: string, source = raw) =>
        executeSearchContext({ query: "cacheFormat", limit }, core, state, foreign, planned ? plan : undefined,
            undefined, undefined, source).text;
    assert.match(lookup(1), /^b3 /m);
    assert.match(lookup(1, false, "other"), /^b4 /m);
    assert.match(lookup(1, true), /^b4 /m);
    assert.deepEqual(lookup(2, true).match(/^b\d+/gm), ["b4", "b3"]);
    assert.match(lookup(2, true), /top fetch targets: b4/);
    state.blocks[2]!.active = false;
    state.blocks.push({ ...block("b6", "cacheFormat discussed"), tier: 2,
        directBlockIds: ["b3"], effectiveMessageIds: ["version-2"] });
    assert.match(lookup(1), /^b6 /m);
    const tail = Array.from({ length: 256 }, (_, i) => ({ ...raw[0]!, id: "tail-" + i, text: "continue" }));
    assert.match(lookup(1, false, undefined, [...raw, ...tail]), /^b4 /m);
    state.blocks[5]!.summary = "cacheFormatV2 only";
    assert.match(lookup(1), /^b4 /m);
});

test("an exact folded phrase replaces a weak summary in its own slot even after the original hit limit", () => {
    const state = createInitialState();
    state.blocks = [
        { ...block("b1", "Gemini 生成代码通过。"), topic: "部署检查", active: false, effectiveMessageIds: ["msg1"] },
        block("b2", "其他任务。"),
    ];
    state.messageRefs.byRaw.msg1 = "m00001";
    const originals = () => [
        { blockId: "b2", text: query.repeat(3) + " MORE" },
        { blockId: "b1", text: "Gemini 旧说明。\n".repeat(100) + query + "，最终修正值 RECHECK-997。" + "旧记录".repeat(200) },
    ];
    const out = executeSearchContext({ query, limit: 1 }, core, state, undefined, undefined, originals).text;
    assert.match(out, /^b1 \(T1\) "部署检查" \[m00001 · 1 msgs\] \[inactive .*\] \[original text\]$/m);
    assert.match(out, /【Gemini 缓存前缀失效】，最终修正值 RECHECK-997/);
    assert.equal(out.match(/^b1 \(/gm)?.length, 1);
    assert.match(out, /^b2 \(original text, not in any summary\)/m);
    assert.ok(!out.includes("生成代码通过") && !out.includes("旧记录".repeat(70)));
});

test("the narrowing hint accounts for evidence displayed from an original", () => {
    const state = createInitialState();
    state.blocks = [block("b1", "audit deploy ".repeat(10)), block("b2", "vaultwarden")];
    const needle = "audit deploy vaultwarden";
    const receipt = executeSearchContext({ query: needle, limit: 1 }, core, state, undefined, undefined,
        () => [{ blockId: "b1", text: needle }]).text;
    assert.match(receipt, /【audit deploy vaultwarden】/);
    assert.doesNotMatch(receipt, /none of the top/);
});

test("a same-block replacement needs strictly stronger literal evidence and keeps read-only scope", () => {
    function searchPair(needle: string, summary: string, text: string) {
        const state = createInitialState();
        state.blocks = [block("b1", summary)];
        return executeSearchContext({ query: needle }, core, state, "other", undefined,
            () => [{ blockId: "b1", text }]).text;
    }
    const coverage = searchPair("cache ledger", "cache only", "cache ".repeat(100) + "fixed ledger=42");
    assert.match(coverage, /【ledger】=42/);
    assert.match(coverage, /Read-only search of historical session other/);
    assert.doesNotMatch(coverage, /Original-text hit\(s\)/);
    assert.match(searchPair("缓存前缀失效", "增量压缩导致缓存的前缀全部失效", "缓存前缀失效，最终结果"), /【缓存前缀失效】，最终结果/);
    for (const [needle, summary, text] of [
        [query, query, query.repeat(10)],
        ["cache ledger", "ledger then cache", "cache and ledger"],
        ["CacheLedger", "CacheLedger", "cacheledger ".repeat(5)],
    ] as const) {
        const tie = searchPair(needle, summary + " SUMMARY", text + " RAW");
        assert.match(tie, /SUMMARY/);
        assert.doesNotMatch(tie, /RAW|original text/);
    }
});

test("plan-aware search retains the strongest plan match and the latest qualified correction", () => {
    const session = createSession("search-plan");
    const { state } = session;
    const messages: CoreMessage[] = [
        { id: "task", role: "assistant", contentType: "tool-call", toolName: "update_plan", text: "legacy" },
    ];
    state.blocks = [
        { ...block("b1", "cache ledger baseline"), createdAt: 10 },
        { ...block("b2", "cache ledger legacy legacy draft"), createdAt: 20 },
        { ...block("b3", "cache ledger legacy backup"), createdAt: 30 },
        { ...block("b4", "cache ledger revised=997"), createdAt: 5, rewrittenAt: 40 },
        { ...block("b5", "cache unrelated " + "legacy ".repeat(100)), createdAt: 50 },
    ];
    const logs: string[] = [];
    const ctx = { session, config: defaultConfig(100_000), messages, log: (s: string) => logs.push(s) };
    const lookup = (limit = 2) => executeSearchContextTarget({ query: "cache ledger", limit }, core, session.id, state, ctx).text;
    const plain = lookup();
    storeEffectiveSearchPlanAware(session, true);
    const result = lookup();
    assert.deepEqual(result.match(/^b\d+/gm), ["b2", "b4"]);
    assert.match(result, /revised=997/);
    assert.match(result, /\[plan-aware\] top fetch targets: b2$/m);
    assert.doesNotMatch(result, /b3|b5/);
    assert.deepEqual(lookup(1).match(/^b\d+/gm), ["b2"]);
    assert.ok(logs.length && logs.every(line => !line.includes("cache ledger") && !line.includes("legacy")));
    messages.length = 0;
    assert.equal(lookup(), plain);
    messages.push({ id: "next", role: "user", contentType: "text", text: "baseline" });
    assert.deepEqual(lookup().match(/^b\d+/gm), ["b1", "b4"]);
    storeEffectiveSearchPlanAware(session, false);
    assert.equal(lookup(), plain);
});

test("overlapping terms still count when a shorter match receives highlighting", () => {
    const state = createInitialState();
    state.blocks = [block("b1", "audit ".repeat(7)), block("b2", "foobar")];
    const result = executeSearchContext({ query: "audit foo foobar", limit: 1 }, core, state, undefined, undefined,
        () => [{ blockId: "b1", text: "foobar in audit" }]).text;
    assert.match(result, /\[original text\]/);
    assert.doesNotMatch(result, /none of the top/);
});

test("an outdated plan cannot suppress a current correction or promote weaker evidence", () => {
    const session = createSession("recent-correction");
    const { state } = session;
    const plan = {
        messages: [{ id: "task", role: "user", contentType: "text", text: "legacy" } satisfies CoreMessage],
        session, log() {},
    };
    for (const needle of [query, "缓存前缀失效", "cache-ledger.ts"]) {
        state.blocks = [
            { ...block("b1", (needle + " legacy ").repeat(5)), createdAt: 10 },
            { ...block("b2", (needle + " legacy ").repeat(4)), createdAt: 20 },
            { ...block("b3", needle + " 更正值 997"), createdAt: 40 },
            { ...block("b4", needle.repeat(3)), createdAt: 30 },
            { ...block("b5", "Gemini legacy ".repeat(10)), createdAt: 50 },
        ];
        const args = { query: needle, limit: 2 };
        const result = executeSearchContext(args, core, state, undefined, plan).text;
        assert.deepEqual(result.match(/^b\d+/gm), ["b1", "b3"]);
        assert.match(result, /更正值 997/);
        const foreign = executeSearchContext(args, core, state, "other", plan).text;
        assert.equal(foreign, executeSearchContext(args, core, state, "other").text);
    }
});

test("a phrase cannot straddle topic and summary, even when a stale plan matches it", () => {
    const session = createSession("topic-boundary");
    const plan = {
        session, log() {},
        messages: [{ id: "task", role: "user", contentType: "text", text: "legacy" } satisfies CoreMessage],
    };
    for (const [first, last] of [["cache", "ledger"], ["Gemini", "缓存前缀失效"]] as const) {
        const text = first + " " + last;
        session.state.blocks = [
            { ...block("b1", text + " legacy"), createdAt: 10 },
            { ...block("b2", text + " legacy"), createdAt: 20 },
            { ...block("b3", text + " corrected"), createdAt: 30 },
            { ...block("b4", last + " legacy legacy"), topic: first, createdAt: 40 },
        ];
        const result = executeSearchContext({ query: text, limit: 2 }, core, session.state, undefined, plan).text;
        assert.deepEqual(result.match(/^b\d+/gm), ["b1", "b3"]);
        // With no phrase, all distinct terms still beat repeated old noise.
        session.state.blocks.pop();
        for (const b of session.state.blocks) b.summary = b.summary.replace(text, last + " in " + first);
        session.state.blocks[1]!.summary = session.state.blocks[1]!.summary.repeat(5);
        const scattered = executeSearchContext({ query: text, limit: 2 }, core, session.state, undefined, plan).text;
        assert.deepEqual(scattered.match(/^b\d+/gm), ["b2", "b3"]);
    }
});
