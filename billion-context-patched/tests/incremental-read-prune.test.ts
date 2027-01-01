import assert from "node:assert/strict";
import { test } from "node:test";
import { buildStoredPlaceholder, createContentStore, retrieveByRef, storeOriginal } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import { applyBatchPrunePass } from "../src/batch-prune.js";

const path = "D:/repo/example.ts";
const full = Array.from({ length: 120 }, (_, i) => `${i + 1}: const value${i} = ${i};`).join("\n");
const edited = full.replace("value59 = 59", "value59 = 999");
const meta = { ref: "m00004", kind: "file read", head: "read_file", tokens: 800, preview: "@@ -60 +60 @@\n-59\n+999" };
const stub = buildStoredPlaceholder({ ...meta, retrieveToolName: "acp_retrieve" });
const config = { enabled: true, preserveRecentMessages: 1, minSavingsTokens: 1 };
const options = {
    config, foldJustCommitted: true, nowMs: 120_000,
    refByRawId: { base: "m00002", delta: meta.ref },
    contentStore: storeOriginal(createContentStore(), {
        ...meta, toolName: "read_file", baseId: "base", rawId: "delta", text: edited, reprojectExcluded: true,
    }),
};

function pair(id: string, text: string, name = "read_file"): BiliMessage[] {
    const args = name === "read_file" ? { path } : { path, content: edited };
    return [
        { id: "call-" + id, role: "assistant", contentType: "tool-call", toolName: name, toolCallId: id,
            text: JSON.stringify(args), rawGoogleParts: [{ functionCall: { id, name, args } }] },
        { id, role: "tool", contentType: "tool-result", toolName: name, toolCallId: id,
            text, rawGoogleParts: [{ functionResponse: { id, name, response: { output: text } } }] },
    ];
}

const base = pair("base", full);
const delta = pair("delta", '<acp id="delta">m00004</acp>\n' + stub);

test("only a live, matching delta protects its full read against a later reread, overwrite or cross-fold match", () => {
    for (const next of [pair("new", edited), pair("write", "done", "write_file")]) {
        const messages = [...base, ...delta, ...next];
        const kept = applyBatchPrunePass(messages, options);
        assert.deepEqual(kept.messages, messages);
        assert.equal(kept.pendingCount, 0);
        const retired = applyBatchPrunePass([...base, ...next], options);
        assert.equal(retired.ledger.committed.base?.kind, "dedup-read");
    }
    const crossFoldRereads = new Map([["base", { blockId: "b1", displayPath: path }]]);
    const pass = (body: string) => applyBatchPrunePass([...base, ...pair("delta", body)], { ...options, crossFoldRereads });
    assert.equal(pass(stub).committedNow, 0);
    assert.equal(pass(stub.replaceAll(meta.ref, "m00009")).ledger.committed.base?.kind, "dedup-read");
});

test("Gemini free-tail rescans also require the base of a visible delta", () => {
    const hot = { ...options, config: { ...config, preserveRecentMessages: 8 }, currentModel: "gemini-4-neon-high",
        foldJustCommitted: false, cachedPrefixTokens: 100_000, hotTailAnchorTokens: 4096, hotTailAnchorTailId: "call-base" };
    const next = pair("new", edited);
    assert.equal(applyBatchPrunePass([...base, ...next], hot).hotTailCommittedCount, 1);
    assert.equal(applyBatchPrunePass([...base, ...delta, ...next], hot).hotTailCommittedCount, 0);
});

test("idle pruning retains the base while emergency snipping may archive both versions losslessly", () => {
    const messages = [...base, ...delta];
    const idle = { ...options, config: { ...config, idleColdMinutes: 1, idleMinToolTokens: 100, idleKeepRecentTools: 1 },
        foldJustCommitted: false, lastUpstreamAtMs: 1 };
    assert.equal(applyBatchPrunePass(messages, idle).committedNow, 0);
    const stale = { ...idle, refByRawId: { base: "m00002" } };
    assert.equal(applyBatchPrunePass(messages, stale).ledger.committed.base?.kind, "idle-tool-fold");
    const pressure = applyBatchPrunePass(messages, {
        ...idle, modelContextLimit: 10_000, currentTokens: 9_900,
        config: { ...idle.config, snipEnabled: true, snipKeepRecentMessages: 2, snipMinToolTokens: 100 },
    });
    assert.equal(pressure.ledger.committed.base?.kind, "emergency-snip");
    for (const [ref, text] of [["m00002", full], [meta.ref, edited]] as const) {
        const original = retrieveByRef(pressure.contentStore!, ref);
        assert.ok(original.ok);
        assert.equal(original.text, text);
    }
});
