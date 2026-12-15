import test from "node:test";
import assert from "node:assert/strict";
import {
    applyRetrieve,
    createContentStore,
    defaultCountTokens,
    isStoredPlaceholderText,
    parseStoredPlaceholder,
} from "acp-kernel";
import { coreToGoogle, type BiliMessage } from "acp-kernel/wire";
import {
    applyBatchPrunePass,
    createBatchPruneLedger,
    replayBatchPruneCommitted,
} from "../src/batch-prune.js";

function makeReadToolCall(id: string, callId: string, toolName: string, args: Record<string, unknown>): BiliMessage {
    return {
        id,
        role: "assistant",
        contentType: "tool-call",
        toolName,
        toolCallId: callId,
        text: JSON.stringify(args),
        rawGoogleParts: [{ functionCall: { id: callId, name: toolName, args } }],
    };
}

function makeReadToolResult(id: string, callId: string, toolName: string, output: string): BiliMessage {
    return {
        id,
        role: "tool",
        contentType: "tool-result",
        toolName,
        toolCallId: callId,
        text: output,
        rawGoogleParts: [{ functionResponse: { id: callId, name: toolName, response: { output } } }],
    };
}

function makeLargeNumberedTsOutput(startLine: number): string {
    const raw: string[] = [
        'import { createHash } from "node:crypto";',
        "export interface CacheEntry {",
        "  key: string;",
        "  digest: string;",
        "}",
        "export class CacheIndex {",
        "  private readonly map = new Map<string, CacheEntry>();",
        "  getEntry(key: string): CacheEntry | undefined {",
        "    return this.map.get(key);",
        "  }",
        "  setEntry(key: string, value: string): CacheEntry {",
        '    const digest = createHash("sha256").update(value).digest("hex");',
        "    const entry: CacheEntry = { key, digest };",
        "    this.map.set(key, entry);",
        "    return entry;",
        "  }",
        "}",
    ];
    for (let i = 0; i < 60; i++) {
        raw.push(`export function transformSegment_${i}(chunk: string): string {`);
        raw.push(`  return chunk.trim() + "::segment_${i}_" + "${"a".repeat(60)}";`);
        raw.push("}");
    }
    const header = `Showing lines ${startLine}-${startLine + raw.length - 1} of 2000`;
    return [header, ...raw.map((line, i) => `${startLine + i}: ${line}`)].join("\n");
}

function makeLargeAgyrsRustOutput(startLine: number): string {
    const raw: string[] = [
        "use std::collections::HashMap;",
        "pub struct IndexStore {",
        "    entries: HashMap<String, Vec<u8>>,",
        "}",
        "impl IndexStore {",
        "    pub fn new() -> Self {",
        "        Self { entries: HashMap::new() }",
        "    }",
        "    pub fn insert_blob(&mut self, key: String, data: Vec<u8>) {",
        "        self.entries.insert(key, data);",
        "    }",
        "}",
    ];
    for (let i = 0; i < 55; i++) {
        raw.push(`pub fn process_chunk_${i}(buf: &[u8]) -> usize {`);
        raw.push(`    // deterministic padding ${"r".repeat(64)}`);
        raw.push(`    buf.len() + ${i}`);
        raw.push("}");
    }
    return [
        `=== crates/core/src/store.rs:${startLine}-${startLine + raw.length - 1} ===`,
        ...raw.map((line, i) => `${String(startLine + i).padStart(4)} │ ${line}`),
    ].join("\n");
}

test("Wave 4.4: emergency-snip appends accurate compact symbol outline on read_file & agyrs code stubs, skips logs, and replays byte-stably", () => {
    const tsPayload = makeLargeNumberedTsOutput(400);
    const rustPayload = makeLargeAgyrsRustOutput(120);
    const logPayload = Array.from(
        { length: 180 },
        (_, i) => `2026-12-15T12:00:${String(i % 60).padStart(2, "0")}Z INFO [proxy] handled request ${i} ${"x".repeat(48)}`,
    ).join("\n");
    const tailPayload = "recent tail payload " + "z".repeat(400);

    const messages: BiliMessage[] = [
        { id: "u1", role: "user", contentType: "text", text: "inspect cache index and rust store" },
        makeReadToolCall("c_ts", "id_ts", "read_file", { Path: "src/cache-index.ts", StartLine: 400, EndLine: 600 }),
        makeReadToolResult("r_ts", "id_ts", "read_file", tsPayload),
        makeReadToolCall("c_rs", "id_rs", "mcp_agyrs_agyrs_read_slices", { path: "crates/core/src/store.rs" }),
        makeReadToolResult("r_rs", "id_rs", "mcp_agyrs_agyrs_read_slices", rustPayload),
        makeReadToolCall("c_log", "id_log", "read_file", { Path: "bili.log", StartLine: 1, EndLine: 180 }),
        makeReadToolResult("r_log", "id_log", "read_file", logPayload),
        { id: "u_tail", role: "user", contentType: "text", text: "continue" },
        makeReadToolCall("c_tail", "id_tail", "read_file", { Path: "src/tail.ts" }),
        makeReadToolResult("r_tail", "id_tail", "read_file", tailPayload),
    ];

    const refByRawId: Record<string, string> = {
        r_ts: "m00003",
        r_rs: "m00005",
        r_log: "m00007",
        r_tail: "m00010",
    };

    const snipped = applyBatchPrunePass(messages, {
        config: {
            enabled: true,
            snipEnabled: true,
            snipTriggerRatio: 0.6,
            snipTargetRatio: 0.3,
            snipKeepRecentMessages: 3,
            snipMinToolTokens: 250,
        },
        ledger: createBatchPruneLedger(),
        nowMs: 1_700_000_000_000,
        contentStore: createContentStore(),
        allowCcrArchive: true,
        refByRawId,
        modelContextLimit: 20_000,
        currentTokens: 15_000,
        countTokens: defaultCountTokens,
    });

    assert.equal(snipped.gateReason, "emergency-snip");
    assert.equal(snipped.snipCommittedCount, 3);

    // 1. TS read_file stub: canonical placeholder + exact 400-based line numbers + compact outline
    const tsStub = snipped.messages[2]!.text!;
    assert.equal(isStoredPlaceholderText(tsStub), true);
    assert.equal(parseStoredPlaceholder(tsStub)?.ref, "m00003");
    assert.ok(tsStub.includes("   │ symbol outline (ts, "), tsStub);
    assert.ok(tsStub.includes("   │ L401-404 interface CacheEntry"), tsStub);
    assert.ok(tsStub.includes("   │ L405-416 class CacheIndex"), tsStub);
    assert.ok(tsStub.includes("   │   L407-409 .getEntry"), tsStub);
    assert.ok(tsStub.includes("   │   L410-415 .setEntry"), tsStub);
    assert.ok(tsStub.includes("more symbols)"), tsStub);

    // Extract outline section alone and verify compact ~150-300 token cap
    const tsOutlineStart = tsStub.indexOf("symbol outline (ts,");
    const tsOutlineEnd = tsStub.indexOf("\n   → acp_retrieve");
    const tsOutlineRaw = tsStub
        .slice(tsOutlineStart, tsOutlineEnd)
        .replace(/^   │ /gm, "");
    const tsOutlineTokens = defaultCountTokens(tsOutlineRaw);
    assert.ok(
        tsOutlineTokens >= 120 && tsOutlineTokens <= 300,
        `expected ~150-300 tok outline, got ${tsOutlineTokens} tok`,
    );

    // 2. Rust agyrs │ stub: canonical placeholder + exact 120-based line numbers
    const rsStub = snipped.messages[4]!.text!;
    assert.equal(isStoredPlaceholderText(rsStub), true);
    assert.equal(parseStoredPlaceholder(rsStub)?.ref, "m00005");
    assert.ok(rsStub.includes("   │ symbol outline (rust, "), rsStub);
    assert.ok(rsStub.includes("   │ L121-123 struct IndexStore"), rsStub);
    assert.ok(rsStub.includes("   │ L124-131 impl IndexStore"), rsStub);
    assert.ok(rsStub.includes("   │   L125-127 .new"), rsStub);
    assert.ok(rsStub.includes("   │   L128-130 .insert_blob"), rsStub);

    // 3. Log file read via read_file: snipped cleanly with NO symbol outline pollution
    const logStub = snipped.messages[6]!.text!;
    assert.equal(isStoredPlaceholderText(logStub), true);
    assert.ok(!logStub.includes("symbol outline ("), `log stub must not contain symbol outline:\n${logStub}`);

    // 4. Deterministic replay + Google wire projection + lossless retrieval
    const replayed = replayBatchPruneCommitted(messages, snipped.ledger, {
        refByRawId,
        contentStore: snipped.contentStore,
    });
    assert.equal(replayed.messages[2]!.text, tsStub);
    assert.equal(replayed.messages[4]!.text, rsStub);

    const googleWire = coreToGoogle(snipped.messages);
    const tsWireText = JSON.stringify(googleWire);
    assert.ok(tsWireText.includes("L405-416 class CacheIndex"));
    assert.ok(tsWireText.includes("L121-123 struct IndexStore"));

    const retrieved = applyRetrieve({ store: snipped.contentStore!, ref: "m00003" });
    assert.equal(retrieved.ok, true);
    if (retrieved.ok) assert.equal(retrieved.text, tsPayload);
});
