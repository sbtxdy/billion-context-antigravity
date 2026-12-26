import assert from "node:assert/strict";
import { test } from "node:test";
import { coreToGoogle, googleToCore, type BiliMessage } from "acp-kernel/wire";
import { applyBatchPrunePass, normalizeBatchPruneLedger, replayBatchPruneCommitted } from "../src/batch-prune.js";

const config = { enabled: true, shedOldMedia: true };
const ref = "m00003";
const recoverableRefs = new Set([ref]);

function history(callId: string | undefined, response: object, includeImage: boolean): BiliMessage[] {
    const tool = { ...(callId === undefined ? {} : { id: callId }), name: "read_file" };
    const image = { inlineData: { mimeType: "image/png", data: "A".repeat(24_000) } };
    return googleToCore({
        contents: [
            { role: "user", parts: [{ text: "inspect" }] },
            { role: "model", parts: [{ functionCall: { ...tool, args: { Path: "capture.png" } } }] },
            { role: "user", parts: [{ functionResponse: { ...tool, response, ...(includeImage ? { parts: [image] } : {}) } }] },
            ...Array.from({ length: 6 }, (_, i) => [
                { role: "model", parts: [{ text: `ok ${i}` }] },
                { role: "user", parts: [{ text: `turn ${i}` }] },
            ]).flat(),
        ],
    }).msgs;
}

function commit(response: object = { output: "Showing binary file of type image/png" }) {
    const original = history("read-1", response, true);
    const id = original[2]!.id;
    const refByRawId = { [id]: ref };
    const first = applyBatchPrunePass(original, { config, foldJustCommitted: true, refByRawId, recoverableRefs });
    assert.equal(first.committedNow, 1);
    assert.equal(first.ledger.committed[id]!.kind, "shed-old-media");
    const wire = JSON.stringify(coreToGoogle(first.messages));
    assert.match(wire, /imageRef/);
    assert.doesNotMatch(wire, /inlineData/);
    const ledger = normalizeBatchPruneLedger(JSON.parse(JSON.stringify(first.ledger)));
    // The session stabilizer restores the original message ID for an otherwise unchanged shell.
    const shell = history("read-1", response, false);
    shell[2] = { ...shell[2]!, id };
    return { original, shell, refByRawId, id, ledger, wire };
}

test("an unavailable restore ref preserves live pixels and never advertises recovery for an empty shell", () => {
    const { original, shell, refByRawId, ledger } = commit();
    for (const input of [original, shell]) {
        const opts = { config, ledger, refByRawId, recoverableRefs: new Set<string>() };
        const before = JSON.stringify(coreToGoogle(input));
        for (const result of [replayBatchPruneCommitted(input, ledger, opts), applyBatchPrunePass(input, opts)]) {
            assert.equal(result.replayedCount, 0);
            assert.equal(result.replayedSavingsTokens, 0);
            assert.equal(JSON.stringify(coreToGoogle(result.messages)), before);
        }
    }
});

test("restorable stripped responses keep the committed Google prefix without charging image savings twice", () => {
    for (const response of [{ output: "image" }, { output: "image", status: 0 }, { status: "done" }]) {
        const { original, shell, refByRawId, ledger, wire } = commit(response);
        const opts = { config, ledger, refByRawId, recoverableRefs };
        for (const input of [shell, original]) {
            const pre = replayBatchPruneCommitted(input, ledger, opts);
            assert.equal(pre.replayedCount, 1);
            if (input === shell) assert.equal(pre.replayedSavingsTokens, 0);
            else assert.ok(pre.replayedSavingsTokens > 0);
            assert.equal(JSON.stringify(coreToGoogle(pre.messages)), wire);
            const post = applyBatchPrunePass(pre.messages, opts);
            assert.equal(post.replayedSavingsTokens, 0);
            assert.equal(JSON.stringify(coreToGoogle(post.messages)), wire);
        }
    }
});

test("a duplicate image inheriting a prior result ID cannot inherit another call's shed entry", () => {
    const { original, id, ledger, refByRawId } = commit();
    const duplicate = history("read-2", { output: "Showing binary file of type image/png" }, true);
    assert.equal(duplicate[2]!.id, id);
    const opts = { refByRawId, recoverableRefs };
    const replay = replayBatchPruneCommitted(duplicate, ledger, opts);
    assert.equal(replay.replayedCount, 0);
    assert.equal(replay.replayedSavingsTokens, 0);
    assert.match(JSON.stringify(coreToGoogle(replay.messages)), /inlineData/);
    const legacy = normalizeBatchPruneLedger(JSON.parse(JSON.stringify(ledger), (k, v) => k === "toolCallId" ? undefined : v));
    const old = replayBatchPruneCommitted(original, legacy, opts);
    assert.equal(old.replayedCount, 1);
    assert.match(JSON.stringify(coreToGoogle(old.messages)), /imageRef/);
});

test("an aged Google image without an explicit response ID never creates a shed entry", () => {
    for (const callId of [undefined, "", "   "]) {
        const messages = history(callId, { output: "image" }, true);
        const refByRawId = { [messages[2]!.id]: ref };
        const pass = applyBatchPrunePass(messages, { config, foldJustCommitted: true, refByRawId, recoverableRefs });
        assert.equal(pass.committedNow, 0);
        assert.equal(pass.pendingCount, 0);
        assert.match(JSON.stringify(coreToGoogle(pass.messages)), /inlineData/);
    }
});

test("after head eviction a newer id-less Google read cannot replay a shed using the recycled synthetic call ID", () => {
    const { id, ledger, refByRawId } = commit({ output: "image" });
    const old = history(undefined, { output: "image" }, true);
    const before = coreToGoogle(old);
    const again = before.slice(1, 3);
    const both = googleToCore({ contents: [...before, ...again] }).msgs;
    const recent = googleToCore({ contents: [...before.slice(3), ...again] }).msgs;
    const current = recent.at(-1)!;
    assert.equal(current.id, id);
    assert.notEqual(current.toolCallId, both.at(-1)!.toolCallId);
    assert.ok(current.toolCallId && current.toolCallId === old[2]!.toolCallId);
    for (const toolCallId of [current.toolCallId, undefined]) {
        ledger.committed[id]!.toolCallId = toolCallId;
        const pass = replayBatchPruneCommitted(recent, ledger, { refByRawId, recoverableRefs });
        assert.equal(pass.replayedCount, 0);
        assert.equal(pass.replayedSavingsTokens, 0);
        assert.match(JSON.stringify(coreToGoogle(pass.messages)), /inlineData/);
    }
});
