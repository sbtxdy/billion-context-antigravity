import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  classifyKind,
  buildStructuredPreview,
  sliceStoredText,
  searchBlocks,
  renderNudgeText,
  TIER2_COMPACT_RULES,
  TIER3_COMPACT_RULES,
  sanitizePackSurface,
  leanPack,
  defaultPrompts,
  hideConsumedCompressCalls,
  defaultCountTokens,
  createInitialState,
  type CoreMessage,
  type NudgeDecision,
  type CompressionState,
  type SearchDoc,
} from "../src/index.js";
import { findStaleLineFormCallIds } from "../src/hide-consumed.js";
import { googleToCore, coreToGoogle, GOOGLE_SIGNATURE_BYPASS } from "../src/wire/google.js";
import type { GoogleContent } from "../src/wire/google.js";

function buildStoredPreview(text: string, toolName?: string, kind?: string): string {
  return buildStructuredPreview(text, { toolName, kind }).preview;
}

function makeBlockDocs(items: Array<{ ref: string; text: string }>): SearchDoc[] {
  return items.map((d) => ({
    kind: "block",
    ref: d.ref,
    text: d.text,
    title: d.ref,
    blockId: d.ref,
  }));
}

describe("Group 2B Item 4: CCR kind/preview patterns and BM25-CJK retrieval", () => {
  it("classifyKind emits 'search results' and strips mcp_* prefixes for Antigravity/Agyrs tools", () => {
    assert.equal(classifyKind("grep"), "search results");
    assert.equal(classifyKind("grep_search"), "search results");
    assert.equal(classifyKind("find_by_name"), "search results");
    assert.equal(classifyKind("batch_search"), "search results");
    assert.equal(classifyKind("mcp_agyrs_agyrs_batch_search"), "search results");
    assert.equal(classifyKind("mcp_agyrs_agyrs_exec"), "shell output");
    assert.equal(classifyKind("run_command"), "shell output");
  });

  it("ccr-preview recognizes new tool groups, Windows/PowerShell/Cargo/MSVC errors, agyrs │ lines, quoted diffs, and search results", () => {
    // Non-error subagent / win-explorer body should NOT classify as error even when text mentions "error"
    const subagentPrev = buildStoredPreview(
      "Status report: checked error handling in auth module, zero failures found.\nLine 2 ok.\nLine 3 ok.",
      "invoke_subagent",
      "tool output",
    );
    assert.ok(!subagentPrev.includes("error:"));

    const explorerPrev = buildStoredPreview(
      "Rendered card showing error summary list for user selection.\nItem 1\nItem 2",
      "mcp_win-explorer_explorer_show_files_inline",
      "tool output",
    );
    assert.ok(!explorerPrev.includes("error:"));

    // Read-only search tools (inspect/trace/analyze/changes/qmd_status)
    const inspectPrev = buildStoredPreview(
      "src/a.ts:10: fn foo\nsrc/b.ts:20: fn bar\nsrc/c.ts:30: fn baz",
      "mcp_agyrs_agyrs_inspect",
      "search results",
    );
    assert.ok(inspectPrev.length > 0);
    // Backward compatibility with legacy "search output"
    const legacySearchPrev = buildStoredPreview(
      "src/a.ts:10: fn foo\nsrc/b.ts:20: fn bar",
      "grep",
      "search output",
    );
    assert.ok(legacySearchPrev.length > 0);

    // Windows crash code + PowerShell + Cargo + MSBuild/MSVC error extraction
    const crashPrev = buildStoredPreview(
      "Running build...\nProcess exited with status 0xc0000409 (STATUS_STACK_BUFFER_OVERRUN)\nDone.",
      "run_command",
      "command output",
    );
    assert.ok(crashPrev.includes("0xc0000409"));

    const psPrev = buildStoredPreview(
      "At line:14 char:5\n+ bad syntax\nParserError: Unexpected token\nFullyQualifiedErrorId : UnexpectedToken",
      "run_command",
      "command output",
    );
    assert.ok(psPrev.includes("ParserError") || psPrev.includes("FullyQualifiedErrorId"));

    const cargoPrev = buildStoredPreview(
      "Compiling app v0.1.0\nerror[E0382]: borrow of moved value: `buf`\nerror: could not compile `app`",
      "mcp_agyrs_agyrs_exec",
      "command output",
    );
    assert.ok(cargoPrev.includes("error[E0382]"));

    const msbuildPrev = buildStoredPreview(
      "Building solution...\nmain.cpp(42): error C2065: 'foo': undeclared identifier\nerror MSB4018: The task failed\nBuild FAILED.",
      "run_command",
      "command output",
    );
    assert.ok(msbuildPrev.includes("error C2065") || msbuildPrev.includes("Build FAILED."));

    // agyrs │ line-number stripping on file reads + get_file / open
    const agyrsRead = buildStoredPreview(
      "  10 │ export function alpha() {\n  11 │   return 1;\n  12 │ }\n  13 │ export class Beta {}\n",
      "get_file",
      "file contents",
    );
    assert.ok(agyrsRead.includes("alpha") || agyrsRead.includes("Beta"));

    // Quoted git diff paths
    const quotedDiff = buildStoredPreview(
      'diff --git "a/docs/中文 notes.md" "b/docs/中文 notes.md"\n--- "a/docs/中文 notes.md"\n+++ "b/docs/中文 notes.md"\n@@ -1,1 +1,1 @@\n-old\n+new\n',
      "run_command",
      "command output",
    );
    assert.ok(quotedDiff.includes("docs/中文 notes.md"));
  });

  it("sliceStoredText strips regex escapes before smart-case detection so \\S/\\D/\\W/\\B/\\p{...} stay case-insensitive", () => {
    const sample = "line 1 ok\nErrorCode42 happened here\nline 3 ok";
    const matchS = sliceStoredText(sample, { pattern: "error\\S+" });
    assert.ok(matchS.text.includes("ErrorCode42"), "\\S should keep smart-case insensitive");

    const matchD = sliceStoredText(sample, { pattern: "errorcode\\D*42" });
    assert.ok(matchD.text.includes("ErrorCode42"), "\\D should keep smart-case insensitive");

    const matchW = sliceStoredText(sample, { pattern: "errorcode42\\W+happened" });
    assert.ok(matchW.text.includes("ErrorCode42"), "\\W should keep smart-case insensitive");

    const matchP = sliceStoredText(sample, { pattern: "error\\p{L}+42" });
    assert.ok(matchP.text.includes("ErrorCode42"), "\\p{L} should keep smart-case insensitive");

    // Literal uppercase still enforces case-sensitive matching
    const strictUpper = sliceStoredText("errorcode42 lowercase only", { pattern: "ErrorCode42" });
    assert.ok(!strictUpper.text.includes("errorcode42"));
  });

  it("bm25-cjk handles unspaced CJK+Latin without forced full-AND, preserves short ASCII, ranks 3-char CJK by hit count, and mutually searches Windows/POSIX paths", () => {
    // 1. Unspaced CJK+Latin: "缓存TTL" matches partial docs AND ranks full match first
    const mixedDocs = makeBlockDocs([
      { ref: "b-both", text: "配置了缓存TTL为300秒" },
      { ref: "b-cjk", text: "本地缓存淘汰策略" },
      { ref: "b-lat", text: "default ttl value is 60s" },
      { ref: "b-none", text: "completely unrelated document" },
    ]);
    const mixedHits = searchBlocks(mixedDocs, "缓存TTL", { algorithm: "bm25-cjk" });
    assert.equal(mixedHits.length, 3);
    assert.equal(mixedHits[0]!.ref, "b-both");
    assert.ok(mixedHits.some((h) => h.ref === "b-cjk"));
    assert.ok(mixedHits.some((h) => h.ref === "b-lat"));

    // 2. Short ASCII next to CJK ("C++开发", "A/B测试", "C语言教程") preserved
    const shortAsciiDocs = makeBlockDocs([
      { ref: "b-cpp", text: "C++开发指南与内存管理" },
      { ref: "b-ab", text: "A/B测试分流实验结果" },
      { ref: "b-clang", text: "C语言教程指针章节" },
      { ref: "b-noise", text: "just ordinary english notes" },
    ]);
    assert.equal(searchBlocks(shortAsciiDocs, "C++开发", { algorithm: "bm25-cjk" })[0]!.ref, "b-cpp");
    assert.equal(searchBlocks(shortAsciiDocs, "A/B测试", { algorithm: "bm25-cjk" })[0]!.ref, "b-ab");
    assert.equal(searchBlocks(shortAsciiDocs, "C语言教程", { algorithm: "bm25-cjk" })[0]!.ref, "b-clang");

    // 3. 3-char CJK (2 bigrams): minHits=1 matches 1-bigram doc, while 2-bigram match outranks 1-bigram spam
    const cjk3Docs = makeBlockDocs([
      { ref: "b-exact", text: "设计缓存层架构" },
      { ref: "b-both-bg", text: "缓存与存层解耦" },
      { ref: "b-spam-one", text: "缓存 缓存 缓存 缓存 缓存" },
    ]);
    const cjk3Hits = searchBlocks(cjk3Docs, "缓存层", { algorithm: "bm25-cjk" });
    assert.equal(cjk3Hits.length, 3);
    assert.equal(cjk3Hits[0]!.ref, "b-exact");
    assert.equal(cjk3Hits[1]!.ref, "b-both-bg");
    assert.equal(cjk3Hits[2]!.ref, "b-spam-one");

    // 4. Windows backslash and POSIX forward-slash paths mutually match
    const pathDocs = makeBlockDocs([
      { ref: "b-posix", text: "edited kernel/src/ccr-preview.ts for windows errors" },
      { ref: "b-win", text: "edited kernel\\src\\ccr-preview.ts for windows errors" },
      { ref: "b-other", text: "edited src/other/file.ts" },
    ]);
    const winQueryHits = searchBlocks(pathDocs, "kernel\\src\\ccr-preview.ts", { algorithm: "bm25-cjk" });
    assert.deepEqual(
      winQueryHits.map((h) => h.ref).sort(),
      ["b-posix", "b-win"],
    );
    const posixQueryHits = searchBlocks(pathDocs, "kernel/src/ccr-preview.ts", { algorithm: "bm25-cjk" });
    assert.deepEqual(
      posixQueryHits.map((h) => h.ref).sort(),
      ["b-posix", "b-win"],
    );
  });
});

describe("Group 2B Item 5: T2/T3 compact rules and stale schema text cleanup", () => {
  it("provides ~150-token TIER2_COMPACT_RULES and TIER3_COMPACT_RULES preserving required anchors", () => {
    const t2Tok = defaultCountTokens(TIER2_COMPACT_RULES);
    const t3Tok = defaultCountTokens(TIER3_COMPACT_RULES);
    assert.ok(t2Tok >= 80 && t2Tok <= 220, `t2 compact tokens=${t2Tok}`);
    assert.ok(t3Tok >= 80 && t3Tok <= 220, `t3 compact tokens=${t3Tok}`);
    for (const anchor of ["TIER 2", "Distill", "raw", "absorbed", "HOW TO COMPRESS"]) {
      assert.ok(TIER2_COMPACT_RULES.includes(anchor), `T2 compact missing ${anchor}`);
    }
    for (const anchor of ["TIER 3", "Condense", "raw", "absorbed", "HOW TO COMPRESS"]) {
      assert.ok(TIER3_COMPACT_RULES.includes(anchor), `T3 compact missing ${anchor}`);
    }
  });

  it("supports t2Rules / t3Rules overrides in NudgePromptSections and prompt packs, and removes stale startId/endId and inline:true", () => {
    const t2Decision: NudgeDecision = {
      shouldInject: true,
      tier: 2,
      reason: "tier2",
      contextUsage: 0.8,
      compressibleRanges: [],
      breakdown: {
        usage: 0.8,
        growth: 10000,
        growthReference: 0,
        effectiveThreshold: 10000,
        nudgeGrowthTokens: 10000,
        growthFloor: 10000,
        hasPendingNudge: 0,
        overLimit: 0,
        emergencyOverride: 0,
        pendingT1: 0,
        pendingT2: 1000,
        pendingT3: 0,
        maxPending: 1000,
      },
      tierTargetBlocks: [
        {
          blockId: "b1",
          runId: "run1",
          tier: 1,
          startRef: "m00001",
          endRef: "m00002",
          directMessageIds: ["r1", "r2"],
          effectiveMessageIds: ["r1", "r2"],
          directBlockIds: [],
          summary: "Block 1 summary",
          compressedTokens: 1000,
          createdAt: 1,
          survivedCount: 0,
          generation: "old",
          active: true,
        },
      ],
    };
    const renderedT2 = renderNudgeText(t2Decision, undefined, { t2Rules: TIER2_COMPACT_RULES });
    assert.ok(renderedT2.text.includes(TIER2_COMPACT_RULES));
    assert.ok(!renderedT2.text.includes("startId and endId"));
    assert.ok(!renderedT2.text.includes("inline: true"));

    const omittedT3 = renderNudgeText({ ...t2Decision, tier: 3 }, undefined, { t3Rules: null });
    assert.ok(!omittedT3.text.includes("TIER 3 —"));
    assert.ok(!omittedT3.text.includes("startId and endId"));

    const surface = sanitizePackSurface({
      nudgeSections: { t2Rules: TIER2_COMPACT_RULES, t3Rules: TIER3_COMPACT_RULES },
    });
    assert.equal(surface.nudgeSections?.t2Rules, TIER2_COMPACT_RULES);
    assert.equal(surface.nudgeSections?.t3Rules, TIER3_COMPACT_RULES);

    const leanText = JSON.stringify(leanPack.surface) + defaultPrompts.howToCompress + defaultPrompts.tier2DistillRules + defaultPrompts.tier3CondenseRules;
    assert.ok(!leanText.includes("inline: true"));
  });
});

describe("Group 2B Item 7: #8153 unsigned functionResponse stubbing for signed calls & snake_case thought_signature", () => {
  it("keeps signed aged compress functionCall intact while independently retiring its unsigned functionResponse to staleResultStub", () => {
    const state: CompressionState = {
      ...createInitialState(),
      blocks: [
        {
          blockId: "b1",
          runId: "run1",
          tier: 1,
          startRef: "m00001",
          endRef: "m00002",
          directMessageIds: ["r1", "r2"],
          effectiveMessageIds: ["r1", "r2"],
          directBlockIds: [],
          summary: "Block 1 summary",
          compressedTokens: 1200,
          createdAt: 1,
          survivedCount: 0,
          generation: "old",
          active: true,
          compressCallId: "call-signed",
        },
        {
          blockId: "b2",
          runId: "run2",
          tier: 1,
          startRef: "m00003",
          endRef: "m00004",
          directMessageIds: ["r3", "r4"],
          effectiveMessageIds: ["r3", "r4"],
          directBlockIds: [],
          summary: "Block 2 summary",
          compressedTokens: 1200,
          createdAt: 2,
          survivedCount: 0,
          generation: "new",
          active: true,
          compressCallId: "call-newest",
        },
      ],
    };

    const oldArgs = JSON.stringify({ content: "m00001–m00002 old\nDetailed summary of block 1." });
    const oldReceipt = "[Compressed m00001–m00002 → 1 block(s), ~1200 tokens saved. folded at 2026-12-15]\nExtra long receipt payload.";
    const newArgs = JSON.stringify({ content: "m00003–m00004 new\nDetailed summary of block 2." });
    const newReceipt = "[Compressed m00003–m00004 → 1 block(s), ~1200 tokens saved.]";

    const messages: CoreMessage[] = [
      {
        id: "c1",
        role: "assistant",
        contentType: "tool-call",
        toolName: "compress",
        toolCallId: "call-signed",
        text: oldArgs,
        googleThoughtSignature: "gemini-sig-123",
      },
      {
        id: "t1",
        role: "tool",
        contentType: "tool-result",
        toolName: "compress",
        toolCallId: "call-signed",
        text: oldReceipt,
      },
      {
        id: "c2",
        role: "assistant",
        contentType: "tool-call",
        toolName: "compress",
        toolCallId: "call-newest",
        text: newArgs,
      },
      {
        id: "t2",
        role: "tool",
        contentType: "tool-result",
        toolName: "compress",
        toolCallId: "call-newest",
        text: newReceipt,
      },
    ];

    // Signed call is NOT in findStaleLineFormCallIds (its call args keep their carrier role)
    const staleCalls = findStaleLineFormCallIds(state, messages);
    assert.equal(staleCalls.has("call-signed"), false);

    const out = hideConsumedCompressCalls(state, messages);
    const outCall = out.messages.find((m) => m.id === "c1")!;
    const outResp = out.messages.find((m) => m.id === "t1")!;
    const newestResp = out.messages.find((m) => m.id === "t2")!;

    // Signed functionCall preserved verbatim (KDD#10)
    assert.equal(outCall.text, oldArgs);
    assert.equal(outCall.googleThoughtSignature, "gemini-sig-123");
    // Unsigned functionResponse independently retired to staleResultStub
    assert.ok(outResp.text.startsWith("[Compressed — stale pair retired to a recall pointer;"));
    assert.ok(outResp.text.includes("b1"));
    // Newest receipt stays untouched
    assert.equal(newestResp.text, newReceipt);

    // Also verify thinkingSignature protection
    const withAnthropicSig = messages.map((m) =>
      m.id === "c1"
        ? { ...m, googleThoughtSignature: undefined, thinkingSignature: "claude-sig-999" }
        : m,
    );
    const outAnthropic = hideConsumedCompressCalls(state, withAnthropicSig);
    assert.equal(outAnthropic.messages.find((m) => m.id === "c1")!.text, oldArgs);
    assert.ok(
      outAnthropic.messages
        .find((m) => m.id === "t1")!
        .text.startsWith("[Compressed — stale pair retired to a recall pointer;"),
    );
  });

  it("wire/google recognizes snake_case thought_signature without overwriting with bypass signature", () => {
    const rawContents: GoogleContent[] = [
      { role: "user", parts: [{ text: "hello" }] },
      {
        role: "model",
        parts: [
          {
            functionCall: { name: "read_file", args: { path: "a.ts" }, id: "fc-1" },
            thought_signature: "snake-sig-abc",
          } as GoogleContent["parts"][number],
        ],
      },
      {
        role: "user",
        parts: [{ functionResponse: { name: "read_file", id: "fc-1", response: { output: "ok" } } }],
      },
    ];
    const flat = googleToCore({ contents: rawContents });
    const callMsg = flat.msgs.find((m) => m.contentType === "tool-call")!;
    assert.equal(callMsg.googleThoughtSignature, "snake-sig-abc");

    const back = coreToGoogle(flat.msgs, { model: "gemini-3-pro" });
    const modelParts = back.find((c) => c.role === "model")!.parts;
    const fcPart = modelParts.find((p) => p.functionCall) as Record<string, unknown>;
    assert.equal(fcPart.thought_signature, "snake-sig-abc");
    assert.notEqual(fcPart.thoughtSignature, GOOGLE_SIGNATURE_BYPASS);
  });
});

describe("Group 2B Item 8: defaultCountTokens CJK fullwidth punctuation & dense code calibration", () => {
  it("counts CJK & fullwidth punctuation 1:1 and calibrates dense JSON/code upward while keeping English prose unchanged", () => {
    // Fullwidth punctuation (0x3000-0x303f, 0xff00-0xffef)
    assert.equal(defaultCountTokens("，。！？（）、【】"), 9);
    assert.equal(defaultCountTokens("你好，世界！"), 6);

    // Dense JSON calibrates above naive ceil(len/4)
    const denseJson = '{"a":1,"b":[2,3],"c":{"d":"e"}}';
    assert.ok(defaultCountTokens(denseJson) > Math.ceil(denseJson.length / 4));

    // Normal English prose stays identical to Math.ceil(len/4)
    const prose = "The quick brown fox jumps over the lazy dog near the river bank.";
    assert.equal(defaultCountTokens(prose), Math.ceil(prose.length / 4));

    // Provably monotonic under appending any character class
    const samples = ["", "{}:", '{"k":"v"}', "abc", "中文，", "a=1;b=2;"];
    const additions = ["a", " ", "{", ":", '"', "中", "，", "！"];
    for (const s of samples) {
      const base = defaultCountTokens(s);
      for (const ch of additions) {
        assert.ok(
          defaultCountTokens(s + ch) >= base,
          `monotonicity violated for ${JSON.stringify(s)} + ${JSON.stringify(ch)}`,
        );
      }
    }
  });
});
