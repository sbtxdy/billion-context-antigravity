import assert from "node:assert/strict";
import { test } from "node:test";
import {
    createContentStore, createCore, defaultConfig, storeOriginal, type SearchDoc,
} from "acp-kernel";
import { rankArchive } from "../src/archive-search-index.ts";
import { rankSearchCandidates } from "../src/search-ranking.ts";
import { executeSearchContextTarget } from "../src/decompress-shared.ts";
import { createSession } from "../src/session.ts";

const filler = "·".repeat(200);
function row(ref: string, text: string, command?: string) {
    return { owner: {}, ref, text: text + filler, command };
}

function indexed(rows: ReturnType<typeof row>[], query: string) {
    const makeDoc = ({ ref, text, command }: ReturnType<typeof row>): SearchDoc =>
        ({ kind: "message", ref, title: ref, text: command ? command + "\n" + text : text });
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const expected = rankSearchCandidates(rows.map(makeDoc), query, terms);
    let scored = 0;
    const got = rankArchive(rows, query, terms, item => {
        scored++;
        return makeDoc(item);
    });
    assert.deepEqual(got.ranking.hits, expected.hits, query);
    assert.equal(got.ranking.usedBm25, expected.usedBm25);
    assert.deepEqual(got.ranking.termFrequency, expected.termFrequency);
    assert.equal(got.total, rows.length);
    return { ...got, scored };
}

test("unchanged rows skip scoring, replacements and deletions keep the same literal order as a full scan", () => {
    const rows = Array.from({ length: 40 }, (_, i) => row("b" + i, "unrelated"));
    rows[3]!.text = "evidence" + filler;
    rows[25]!.command = "inspect evidence";
    assert.equal(indexed(rows, "evidence").scored, 2);
    assert.equal(indexed(rows, "Evidence").scored, 2);
    rows[3]!.text = "replaced" + filler; // same owner, same length
    rows[25]!.command = "other";
    rows.push(row("b40", "evidence"));
    assert.deepEqual(indexed(rows, "evidence").entries.map(r => r.ref), ["b40"]);
    rows.pop();
    assert.equal(indexed(rows, "evidence").ranking.hits.length, 0);
    assert.equal(indexed([row("b3", "distinct")], "distinct").ranking.hits.length, 1);
});

test("entire corpus participates in BM25 fallback and supplementary CJK ranking", () => {
    const rows = [
        row("b1", "Gemini"), row("b2", "缓存与前缀的失效"), row("b3", "缓存导致失效"),
        row("b4", "历史的缓存与历史的前缀"), row("b5", "数据库还有更多历史"),
        row("b6", "unrelated"), row("b7", "ΣΟΣ İSTANBUL 😀😃"),
    ];
    for (const query of ["缓存前缀失效", "Gemini 缓存前缀失效"]) {
        const result = indexed(rows, query);
        assert.equal(result.ranking.usedBm25, true);
        assert.equal(result.entries.length, rows.length);
    }
    for (const query of ["缓存", "ΣΟΣ", "İstanbul", "😀😃", "😀", "缀", "gemini 缓存", "Gemini 失效 缓存", "  "]) {
        indexed(rows, query);
    }
});

test("index work limit never truncates an oversized or late matching document", () => {
    const rows = [row("a", "x".repeat(270_000) + "needle")];
    for (let i = 0; i < 5; i++) rows.push(row("b" + i, "z".repeat(150_000)));
    rows.at(-1)!.text += "needle";
    assert.deepEqual(indexed(rows, "needle").ranking.hits.map(h => h.ref), ["a", "b4"]);
});

test("real providers strip wrappers before indexing and read the current block, command and CCR bytes", () => {
    const core = createCore();
    const session = createSession("archive-index");
    session.state.blocks = [{
        blockId: "b1", runId: "r", tier: 1, active: true, summary: "generic",
        directMessageIds: [], effectiveMessageIds: [], directBlockIds: [],
        compressedTokens: 0, createdAt: 0, survivedCount: 0, generation: "young",
    }];
    const full = { text: 'before<acp tokens="905" type="text">m00001</acp>after' + filler, count: 1 };
    session.blockContents.set("b1", { one: null, full });
    const store = storeOriginal(createContentStore(), {
        ref: "m00002", rawId: "h", kind: "shell output", tokens: 123,
        text: "alpha" + filler, command: "inspect-beta", head: "alpha",
    });
    session.contentStore = store;
    const lookup = (query: string) => executeSearchContextTarget({ query }, core, session.id, session.state,
        { session, messages: [], config: defaultConfig(100_000), log: () => {} }).text;
    assert.match(lookup("beforem00001after"), /b1 \(original text/);
    assert.match(lookup("tokens"), /^\[No blocks matched/);
    assert.match(lookup("alpha"), /#m00002/);
    assert.match(lookup("inspect-beta"), /#m00002/);
    full.text = "revised" + filler;
    session.contentStore = storeOriginal(createContentStore(), {
        ref: "m00002", rawId: "h", kind: "shell output", tokens: 123,
        text: "gamma" + filler, command: "inspect-delta", head: "gamma",
    });
    assert.match(lookup("revised"), /b1 \(original text/);
    assert.match(lookup("gamma"), /#m00002/);
    assert.match(lookup("alpha"), /^\[No blocks matched.*1 stored CCR/);
    assert.match(lookup("beforem00001after"), /^\[No blocks matched/);
    session.blockContents.delete("b1");
    assert.match(lookup("revised"), /^\[No blocks matched/);
});
