import assert from "node:assert/strict";
import { test } from "node:test";
import { assignRefs, createCore, createInitialState, type CoreMessage } from "acp-kernel";
import { executeSearchContext } from "../src/decompress-shared.ts";

const core = createCore();
const key = "cacheFormat";

// The lexical winner is always the first block. Later summaries omit the
// value so a passing result has to identify the actual source of the edit.
function history(query: string, edits: string[]) {
    const state = createInitialState();
    const messages: CoreMessage[] = edits.map((text, i) => ({
        id: "raw-" + i, role: "user", contentType: "text", text,
    }));
    state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
    state.blocks = messages.map(({ id }, i) => ({
        blockId: "b" + (i + 1), runId: "settings", tier: 1, active: true, generation: "young",
        summary: (query + " discussion ").repeat(i ? 1 : 6), createdAt: 100 - i, survivedCount: 0,
        directMessageIds: [id], effectiveMessageIds: [id], directBlockIds: [], compressedTokens: 0,
    }));
    const search = (source = messages, foreign?: string) => executeSearchContext(
        { query, limit: 1 }, core, state, foreign, undefined, undefined, undefined, source,
    ).text;
    const baseline = search([]);
    assert.match(baseline, /^b1 \(/m);
    return { state, messages, search, baseline };
}

test("named natural-language edits, rollbacks and withdrawals select the user instruction's block", () => {
    for (const [query, edit] of [
        [key, "请把 cacheFormat 改成 YAML"],
        ["缓存格式", "将缓存格式从 JSON 改为 YAML"],
        ["格式", "请把格式恢复到 JSON"],
        ["格式", "撤销对格式的修改"],
        [key, "Actually, set cacheFormat to csv"],
        [key, "请将 cacheFormat 回滚到 JSON"],
        [key, "roll back cacheFormat to json"],
        [key, "请撤销对 cacheFormat 的修改"],
        [key, "请撤回上一次对 cacheFormat 的变更。"],
        ["缓存格式", "取消缓存格式设置"],
        [key, "undo the last change to cacheFormat"],
        [key, "revert the last change to cacheFormat"],
        [key, "roll back the last change to cacheFormat"],
        [key, "revert cacheFormat"],
        [key, "cancel the cacheFormat setting"],
        [key, "cacheFormat is cancelled"],
        [key, "set cacheFormat = yaml"],
        [key, "change cacheFormat back from yaml to json"],
        [key, "更正：把 cacheFormat 改成 csv"],
        [key, "把 cacheFormat 改用 csv"],
        [key, "请把 `cacheFormat` 改成 `yaml`"],
        ["change", "undo the last change to change"],
        ["setting", "cancel the previous setting for setting"],
        ["set", "set set to 1"],
        ["back", "roll back back to 1"],
    ] as const) {
        const prior = edit.includes("从 JSON") ? ["toml", "json"] : ["json", "toml"];
        const { search } = history(query, [...prior.map(value => query + " = " + value), edit]);
        const receipt = search();
        assert.match(receipt, /^b3 \(/m, edit);
        assert.doesNotMatch(receipt, /json|toml|yaml|csv/i);
    }
});

test("neither an ambiguous instruction nor the decision it might supersede is promoted", () => {
    for (const uncertain of [
        "撤销上次的修改", "Actually, use csv instead.",
        "如果测试通过，请把 cacheFormat 改成 yaml", "请把 cacheFormat 改成 yaml 吗？",
        "Should I roll back cacheFormat to JSON?", "请把 cacheFormat 改成 yaml 或 json",
        "Set cacheFormat to toml or csv", "cacheFormat is slow.",
        "请把 cacheFormat 改为 yaml或json", "cacheFormat改成yaml并重启",
        "改成 toml", "Change it to toml", "switch it back to YAML", "撤回上一条", "恢复之前的格式",
        "cacheFormat 改为多少", "把 cacheFormat 改成啥", "cacheFormat 设为哪个", "把 cacheFormat 改成 yaml行不行",
        "把 cacheFormat 改成 yaml了没有", "把 cacheFormat 改为 yaml先别生效", "set cacheFormat to what",
        "change cacheFormat to which", "`set cacheFormat to yaml`", "cacheFormat 改成什么？",
    ]) {
        const { search, baseline } = history(key, ["cacheFormat = json", "cacheFormat = yaml", uncertain]);
        assert.equal(search(), baseline, uncertain);
    }
});

test("host notices and actual lookup requests cannot hide the latest setting", () => {
    const { messages, search } = history(key, ["cacheFormat = json", "请把 cacheFormat 改成 yaml"]);
    const tail = (text: string, fields?: Partial<CoreMessage>) => [
        ...messages, { ...messages[0]!, id: "next", text, ...fields },
    ];
    for (const text of [
        "cacheFormat 是什么？", "帮我查一下 cacheFormat 现在是什么？", "What is cacheFormat?",
        "What is the latest value of cacheFormat?", "<CHECKPOINT>\nActually keep cacheFormat",
        "<system-reminder>cancel cacheFormat</system-reminder>", "<environment_context>undo cacheFormat</environment_context>",
        "You are a subagent spawned by another session.\n撤销对 cacheFormat 的修改",
        "<SYSTEM_MESSAGE>cancel cacheFormat " + "x".repeat(5000),
    ]) assert.match(search(tail(text)), /^b2 \(/m, text.slice(0, 50));
    for (const fields of [{ id: "acp_recovered" }, { summaryOfBlockId: "b1" }]) {
        assert.match(search(tail("cacheFormat = toml", fields)), /^b2 \(/m);
    }
    assert.match(search(tail("x".repeat(520) + " cacheFormat = toml")), /^b1 \(/m);
    assert.match(search(tail("Should I change cacheFormat to YAML?")), /^b1 \(/m);
});

test("a searchable consumed decision can establish prior history, but not inside the latest fold", () => {
    const { messages, state, search } = history(key, ["cacheFormat = json", "请把 cacheFormat 改成 yaml"]);
    const prior = state.blocks[0]!, latest = state.blocks[1]!;
    prior.active = false;
    state.blocks.push({ ...prior, blockId: "b3", active: true, directBlockIds: ["b1"], tier: 2, restoredInline: true });
    assert.match(search(), /^b2 \(/m);
    latest.directBlockIds.push("b1");
    latest.effectiveMessageIds.push(messages[0]!.id);
    assert.equal(search(), search([]));
});

test("a pending revision suppresses a stale boost while a tool log cannot override a human decision", () => {
    const { messages, search, baseline } = history(key, [
        "请把 cacheFormat 改成 YAML", "roll back cacheFormat to json", "请撤销对 cacheFormat 的修改",
    ]);
    messages[2]!.role = "tool";
    messages[2]!.contentType = "tool-result";
    assert.match(search(), /^b2 \(/m);
    assert.match(search(messages, "foreign"), /^b1 \(/m);
    for (const text of ["请把 cacheFormat 改为 toml", "undo the last change to cacheFormat"]) {
        assert.equal(search([...messages, { id: "pending", role: "user", contentType: "text", text }]), baseline);
    }
});

test("multiple instructions in a single fold cannot justify reordering unrelated matches", () => {
    const { state, messages, search } = history(key, [
        "Run the tests.", "cacheFormat = json", "请把 cacheFormat 改成 YAML",
    ]);
    state.blocks.pop();
    state.blocks[1]!.directMessageIds.push(messages[2]!.id);
    state.blocks[1]!.effectiveMessageIds.push(messages[2]!.id);
    assert.equal(search(), search([]));
});

test("a named withdrawal can lead from folded originals when its summary omitted the key", () => {
    const { state, messages } = history(key, ["cacheFormat = json", "cacheFormat = yaml", "请撤销对 cacheFormat 的修改"]);
    state.blocks[2]!.summary = "User revised an earlier choice.";
    const originals = messages.map((m, i) => ({ blockId: "b" + (i + 1), text: m.text! }));
    const query = (source: CoreMessage[]) => executeSearchContext(
        { query: key, limit: 1 }, core, state, undefined, undefined, () => originals, undefined, source,
    ).text;
    assert.equal(query([]).match(/^b\d+/m)?.[0], "b1");
    assert.deepEqual(query(messages).match(/^b\d+/gm), ["b3", "b1"]);
    assert.match(query(messages), /撤销对 【cacheFormat】 的修改/);
    originals[2]!.text = "cacheFormatV2 only";
    assert.equal(query(messages), query([]));
});
