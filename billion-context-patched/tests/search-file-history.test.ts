import test from "node:test";
import assert from "node:assert/strict";
import { createCore, createInitialState, defaultConfig, type CoreMessage } from "acp-kernel";
import { googleToCore, type BiliMessage, type GoogleContent } from "acp-kernel/wire";
import { executeSearchContext, executeSearchContextTarget } from "../src/decompress-shared.ts";
import { createSession } from "../src/session.ts";

const core = createCore();
const path = "D:\\project\\目录\\Main.ts";
const edited = "Applied 2 edits (2 replacements) in Main.ts";
const noisy = "main.ts ".repeat(12);
const order = (text: string) => text.match(/^b\d+(?= \()/gm);

function pair(id: string, name = "edit_file", response: object = { output: edited }, args: object = { Path: path }): GoogleContent[] {
    return [
        { role: "model", parts: [{ functionCall: { id, name, args } }] },
        { role: "user", parts: [{ functionResponse: { id, name, response } }] },
    ];
}

function history(contents: GoogleContent[], summaries = [noisy, "main.ts"], owners = [1, 1, 2, 2]) {
    const { msgs } = googleToCore({ contents });
    const state = createInitialState();
    for (const [i, m] of msgs.entries()) {
        const ref = "m" + String(i + 1).padStart(5, "0");
        state.messageRefs.byRaw[m.id] = ref;
        state.messageRefs.byRef[ref] = m.id;
    }
    state.blocks = summaries.map((summary, i) => {
        const ids = msgs.filter((_, j) => owners[j] === i + 1).map(m => m.id);
        return {
            blockId: "b" + (i + 1), runId: "test", tier: 1, active: true, summary,
            directMessageIds: [...ids], effectiveMessageIds: ids, directBlockIds: [],
            compressedTokens: 0, createdAt: 100 - i, survivedCount: 0, generation: "young",
        };
    });
    const search = (query = "main.ts", limit = 1, original?: string[], source: BiliMessage[] = msgs) =>
        executeSearchContext({ query, limit }, core, state, undefined, undefined,
            original && (() => original.map((text, i) => ({ blockId: "b" + (i + 1), text }))), undefined, source).text;
    return { state, msgs, search };
}

test("native edit completion outranks repeated older occurrences before top-k, including long histories", () => {
    const { state, msgs, search } = history([
        ...pair("create", "write_file", { output: "Created file." }),
        ...pair("edit", "edit_file", { output: "Made 1 replacement in Main.ts" }),
    ]);
    assert.deepEqual(order(search("main.ts", 1, undefined, [])), ["b1"]);
    assert.deepEqual(order(search()), ["b2"]);
    assert.deepEqual(order(search("MAIN.ts", 2)), ["b2", "b1"]);
    for (let i = 0; i < 300; i++) msgs.push({ id: "tail" + i, role: "user", contentType: "text", text: "continue" });
    const before = structuredClone({ msgs, state });
    const session = createSession("file-history");
    session.state = state;
    const result = executeSearchContextTarget({ query: "main.ts", limit: 1 }, core, session.id, state,
        { messages: [], compressMessages: msgs, session, config: defaultConfig(100_000), log() {} });
    assert.deepEqual(order(result.text), ["b2"]);
    assert.doesNotMatch(result.text, /project|Applied|replacement|Created file/);
    assert.deepEqual({ msgs, state }, before);
});

test("interleaved replies are matched by wire id, ordered by completion and not fold time", () => {
    const [a, ar] = pair("a"), [b, br] = pair("b");
    const { search } = history([a!, b!, br!, ar!], undefined, [2, 1, 1, 2]);
    assert.deepEqual(order(search()), ["b2"]);
    const duplicate = history([...pair("a"), ...pair("a")]);
    assert.deepEqual(order(duplicate.search()), ["b1"]);
});

test("a confirmed failure or dry run cannot supersede a successful write", () => {
    for (const failed of [
        pair("f", "edit_file", { error: "permission denied" }),
        pair("f", "edit_file", { output: "Edit error in file, no edits were applied" }),
        pair("f", "edit_file", { output: edited, isError: true }),
        pair("f", "edit_file", { output: edited, exit_code: 1 }),
        pair("f", "edit_file", { output: edited }, { Path: path, dry_run: true }),
    ]) {
        const { search } = history([...pair("ok"), ...failed], undefined, [2, 2, 1, 1]);
        assert.deepEqual(order(search()), ["b2"]);
    }
});

test("uncertain, pending, moved or still-visible writes prevent a stale promotion", () => {
    for (const tail of [
        pair("tail"), pair("tail").slice(0, 1), pair("tail", "delete_file"), pair("tail", "rename_file"),
        pair("tail", "edit_file", { output: "" }), pair("tail", "edit_file", { output: "proposed change" }),
        pair("tail", "edit_file", { output: "Applied 0 edits" }),
        pair("tail", "edit_file", { output: "Applied 2 edits but failed" }),
    ]) {
        const { search } = history([...pair("ok"), ...tail], undefined, [2, 2]);
        assert.deepEqual(order(search()), ["b1"]);
    }
});

test("only a uniquely owned call and receipt with intact refs can raise a fold", () => {
    const { state, msgs, search } = history([...pair("a"), ...pair("b")]);
    const latest = state.blocks[1]!;
    latest.active = false;
    assert.deepEqual(order(search()), ["b1"]);
    const parent = { ...latest, blockId: "b3", active: true, directBlockIds: ["b2"], directMessageIds: [], tier: 2 as const };
    state.blocks.push(parent);
    assert.deepEqual(order(search()), ["b3"]);
    latest.active = true;
    assert.deepEqual(order(search()), ["b1"]);
    state.blocks.pop();
    for (const flag of ["retired", "expanded", "restoredInline"] as const) {
        latest[flag] = true;
        assert.deepEqual(order(search()), ["b1"]);
        delete latest[flag];
    }
    const receipt = latest.effectiveMessageIds.pop()!;
    state.blocks[0]!.effectiveMessageIds.push(receipt);
    assert.deepEqual(order(search()), ["b1"]);
    state.blocks[0]!.effectiveMessageIds.pop();
    latest.effectiveMessageIds.push(receipt);
    state.messageRefs.byRef.m00004 = "unrelated";
    assert.deepEqual(order(search()), ["b1"]);
    state.messageRefs.byRef.m00004 = receipt;
    msgs[3]!.toolCallId = "other";
    assert.deepEqual(order(search()), ["b1"]);
});

test("old repeated reads count once, but a read of the updated version keeps its relevance", () => {
    const read = (id: string) => pair(id, "read_file", { output: "contents" });
    const contents = [...read("r1"), ...read("r2"), ...pair("w")];
    const docs = [noisy, "main.ts", "main.ts design of main.ts"];
    const owners = [1, 1, 1, 1, 2, 2];
    const { search } = history(contents, docs, owners);
    assert.deepEqual(order(search("main.ts", 2)), ["b2", "b3"]);
    assert.deepEqual(order(search("main.ts", 3)), ["b2", "b3", "b1"]);
    const after = history([...contents, ...read("new")], docs, [...owners, 1, 1]);
    assert.deepEqual(order(after.search("main.ts", 3)), ["b2", "b1", "b3"]);
    const distinct = history([...read("1"), ...pair("old"), ...read("2"), ...pair("new")], docs, [1, 1, 1, 1, 1, 1, 2, 2]);
    assert.deepEqual(order(distinct.search("main.ts", 3)), ["b2", "b1", "b3"]);
    const failed = history([...read("r"), ...pair("f", "read_file", { output: "Error: file not found" }), ...pair("w")], docs, owners);
    assert.deepEqual(order(failed.search("main.ts", 3)), ["b2", "b1", "b3"]);
    const onlyReads = history([...read("1"), ...read("2")], docs, owners);
    assert.deepEqual(order(onlyReads.search("main.ts", 3)), ["b1", "b3", "b2"]);
});

test("only an exact unambiguous path or suffix changes ordering, with filesystem case rules", () => {
    const { search } = history([
        ...pair("r", "read_file", { output: "source" }, { Path: "D:/other/main.ts" }),
        ...pair("w", "edit_file", { output: edited }, { cwd: "D:/project", Path: "目录/Main.ts" }),
    ], ["目录/main.ts ".repeat(4), "目录/Main.ts"]);
    assert.deepEqual(order(search()), ["b1"]);
    assert.deepEqual(order(search("目录/main.ts")), ["b2"]);
    for (const name of ["D:/project/目录/Main.ts", "D:\\project\\目录\\Main.ts", "file:///D:/project/目录/Main.ts"]) {
        const full = history([...pair("other"), ...pair("w")], [(name + " ").repeat(5), name]);
        assert.deepEqual(order(full.search(name)), ["b2"]);
    }
    const posix = history(pair("w", "edit_file", { output: edited }, { Path: "/app/Main.ts" }), undefined, [2, 2]);
    assert.deepEqual(order(posix.search("main.ts")), ["b1"]);
    assert.deepEqual(order(posix.search("Main.ts")), ["b2"]);
    for (const summary of ["my-main.ts", "main.ts.bak", "main.tsExtra", "main.ts/child"]) {
        assert.deepEqual(order(history(pair("w"), [noisy, summary], [2, 2]).search()), ["b1"]);
    }
});

test("original-only edits can lead without duplicating summary results or spending a second quota", () => {
    const { search } = history(pair("w"), [noisy, "unrelated", "other"], [2, 2]);
    const original = [noisy, "edit main.ts", noisy];
    const receipt = search("main.ts", 1, original);
    assert.deepEqual(order(receipt), ["b2", "b1"]);
    assert.match(receipt, /^b2 \(original text, not in any summary\)/m);
    assert.doesNotMatch(receipt, /Original-text hit\(s\)/);
    assert.deepEqual(order(search("main.ts", 2, original)), ["b2", "b1", "b3"]);
    assert.deepEqual(order(search("main.ts", 1, [noisy, "main.ts.bak", noisy])), ["b1", "b3"]);
    const only = history(pair("w"), ["other", "unrelated", "none"], [2, 2]);
    assert.deepEqual(order(only.search("main.ts", 1, original)), ["b2"]);
    const weak = history(pair("w"), [noisy, "main.ts.bak", "other"], [2, 2]);
    const promoted = weak.search("main.ts", 1, original);
    assert.deepEqual(order(promoted), ["b2", "b1"]);
    assert.match(promoted, /^b2 \(T1\).*\[original text\]\n  edit 【main\.ts】/m);
    assert.doesNotMatch(promoted, /main\.ts\.bak/);
    const long = "main.ts.bak ".repeat(50) + "edited main.ts";
    assert.match(weak.search("main.ts", 1, [noisy, long]), /edited 【main\.ts】/);
    assert.match(search("main.ts", 1, [noisy, long]), /edited 【main\.ts】/);
    assert.deepEqual(order(weak.search("main.ts", 1)), ["b1"]);
});

test("active plans retain the primary result and foreign or non-file lookups remain lexical", () => {
    const { state, msgs, search } = history(pair("w"), ["legacy " + noisy, "main.ts", "main.ts ".repeat(4)], [2, 2]);
    const messages: CoreMessage[] = [{ id: "q", role: "user", contentType: "text", text: "legacy" }];
    const plan = { session: createSession("file-plan"), messages, log() {} };
    const planned = (limit: number) => executeSearchContext({ query: "main.ts", limit }, core, state,
        undefined, plan, undefined, undefined, msgs).text;
    assert.deepEqual(order(planned(1)), ["b1"]);
    assert.deepEqual(order(planned(2)), ["b1", "b2"]);
    assert.match(planned(2), /top fetch targets: b1/);
    assert.deepEqual(order(executeSearchContext({ query: "main.ts", limit: 1 }, core, state,
        "other", undefined, undefined, undefined, msgs).text), ["b1"]);
    for (const query of ["main", "main.ts legacy", "main.tsx", "ma.n.ts"]) {
        assert.equal(search(query), search(query, 1, undefined, []));
    }
});
