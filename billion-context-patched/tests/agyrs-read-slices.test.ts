import assert from "node:assert/strict";
import test from "node:test";
import type { CompressionBlock } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import { applyBatchPrunePass } from "../src/batch-prune.js";
import { findCrossFoldRereadMatches } from "../src/cross-fold-reread.js";

const tool = "mcp_agyrs_agyrs_read_slices";
const cwd = "D:/repo";
const path = "src/a.ts";
const rev = "123456789abc";
const span = { path, start_line: 3, end_line: 12, expected_rev: rev };
const request = { cwd, slices: [span] };
const lines = Array.from({ length: 10 }, (_, i) => `${i + 3}:export const value${i} = "${"z".repeat(70)}";`).join("\n");
const body = `${path} L3-L12 [rev:${rev}, 50L]\n${lines}`;

function pair(id: string, args: Record<string, unknown> = request, text = body, name = tool): BiliMessage[] {
    return [
        { id: id + "-call", role: "assistant", contentType: "tool-call", toolName: name, toolCallId: id,
            text: JSON.stringify(args), rawGoogleParts: [{ functionCall: { id, name, args } }] },
        { id, role: "tool", contentType: "tool-result", toolName: name, toolCallId: id, text,
            rawGoogleParts: [{ functionResponse: { id, name, response: { output: text } } }] },
    ];
}

function prune(messages: BiliMessage[], foldJustCommitted = true) {
    return applyBatchPrunePass(messages, {
        config: { enabled: true, dedupReads: true, preserveRecentMessages: 1, minSavingsTokens: 100 },
        cachedPrefixTokens: 200_000, foldJustCommitted,
    });
}

function cross(messages: BiliMessage[]) {
    const block = { active: true, blockId: "b1", directMessageIds: [messages[0]!.id, messages[1]!.id] } as CompressionBlock;
    return findCrossFoldRereadMatches({ originalMessages: messages, blocks: [block] });
}

test("agyrs: matching complete single slices normalize cwd and preserve the latest result", () => {
    const first = pair("a", request, `<acp id="a">m00001</acp>\n${body}`);
    const next = pair("b", { cwd: "d:\\REPO", slices: [{ ...span, path: "./src/../src/a.ts" }] },
        JSON.stringify({ structuredContent: { text: body, complete: true, remaining: 0, cursor: null } }));
    const messages = [...first, ...next];
    const warm = prune(messages, false);
    assert.equal(warm.committedNow, 0);
    assert.equal(warm.pendingCount, 1);
    const result = prune(messages);
    assert.equal(result.committedNow, 1);
    assert.match(result.messages[1]!.text!, /superseded read.*src\/a\.ts \(L3-L12\)/);
    assert.deepEqual(result.messages[3], next[1]);
    assert.equal(cross(messages).get("b")?.blockId, "b1");
    const replay = applyBatchPrunePass(messages, { config: { enabled: true }, ledger: result.ledger });
    assert.deepEqual(replay.messages, result.messages);
});

test("agyrs: full-file reads and legacy top-level path requests stay separate from slices", () => {
    const raw = "const legacy = true;\n".repeat(60);
    const legacy = { cwd, path };
    const repeated = [...pair("a", legacy, raw), ...pair("b", legacy, raw)];
    assert.equal(prune(repeated).committedNow, 1);
    assert.equal(cross(repeated).size, 1);
    for (const other of [pair("b", legacy, raw), pair("b", legacy, raw, "read_file")]) {
        const single = pair("a", { cwd, slices: [{ path, start_line: 1, end_line: 60 }] }, raw);
        for (const messages of [[...single, ...other], [...other, ...single]]) {
            assert.equal(prune(messages).committedNow, 0);
            assert.equal(cross(messages).size, 0);
        }
    }
});

test("agyrs: changed range, revision, body, cwd or options invalidate live and cross-fold matches", () => {
    for (const next of [
        pair("b", { ...request, cwd: "D:/another" }),
        pair("b", { cwd, slices: [{ ...span, path: "src/b.ts" }] }),
        pair("b", { cwd, slices: [{ ...span, start_line: 2 }] }),
        pair("b", { cwd, slices: [{ ...span, expected_rev: "abcdef012345" }] }),
        pair("b", { ...request, max_chars: 12_000 }),
        pair("b", { ...request, dedup: true }),
        pair("b", request, body.replace("value1", "other1")),
        pair("b", request, body.replace(rev, "abcdef012345")),
    ]) {
        const messages = [...pair("a"), ...next];
        assert.equal(prune(messages).committedNow, 0);
        assert.equal(cross(messages).size, 0);
    }
    // Equal returned bytes alone do not establish the same requested span.
    const raw = "x".repeat(80) + ("\n" + "y".repeat(80)).repeat(9);
    const different = [...pair("a", request, raw), ...pair("b", { cwd, slices: [{ ...span, start_line: 4, end_line: 13 }] }, raw)];
    assert.equal(prune(different).committedNow, 0);
    assert.equal(cross(different).size, 0);
});

test("agyrs: incomplete or ambiguous reads cannot validate each other even when both results are identical", () => {
    const bad: Array<[Record<string, unknown>, string]> = [
        [{ cwd, slices: [span, span] }, body],
        [{ ...request, path }, body],
        [{ cwd, slices: [{ ...span, start_line: 0 }] }, body],
        [{ cwd, slices: [{ ...span, start_char: 1 }] }, body],
        [{ cwd, slices: [{ path, symbol: "read" }] }, body],
        [{ ...request, since_rev: rev }, body],
        [request, body.replace("6:export", "7:export")],
        [request, body.replace(path, " ")],
        [request, body.replace(path, "src/b.ts")],
        [request, JSON.stringify({ output: body, rev: "abcdef012345" })],
        [request, "shorter than requested ".repeat(40)],
        [request, body.slice(0, body.lastIndexOf("\n"))],
        [request, body.replace(rev, "abcdef012345")],
        [request, body + "\n[resume request: {...}]"],
        [request, lines + "\n[full output spilled]"],
        [request, JSON.stringify({ output: body, isError: true })],
        [request, JSON.stringify({ structuredContent: { text: body, complete: false } })],
        [request, JSON.stringify({ text: body, cursor: { next: true } })],
        [request, "Error: stale cursor\n" + lines],
    ];
    for (const [args, text] of bad) {
        const messages = [...pair("a", args, text), ...pair("b", args, text)];
        assert.equal(prune(messages).committedNow, 0);
        assert.equal(cross(messages).size, 0);
    }
    const failed = [...pair("a"), ...pair("b")];
    failed[3]!.toolIsError = true;
    assert.equal(prune(failed).committedNow, 0);
    assert.equal(cross(failed).size, 0);
});

test("agyrs: intervening edits and full overwrites preserve the pre-write slice", () => {
    for (const edit of [
        pair("edit", { cwd, edits: [{ path, target: "a", replacement: "b" }] }, "ok", "mcp_agyrs_agyrs_apply_edits"),
        pair("edit", { Path: "D:/repo/src/a.ts", Content: "new text" }, "ok", "write_file"),
    ]) {
        const messages = [...pair("a"), ...edit, ...pair("b")];
        assert.equal(prune(messages).committedNow, 0);
        assert.equal(cross(messages).size, 0);
    }
});
