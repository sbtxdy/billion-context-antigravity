import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  effectiveTextLength,
  formatTierTargetBlocks,
  defaultCountTokens,
  defaultConfig,
  createInitialState,
  createCore,
  assignRefs,
  parseCompressArgs,
  resolveBoundaries,
  BoundaryNotFoundError,
} from "../src/index.js";
import { NEVER_PRESERVE_RECENT_TOOLS, isNeverPreserveRecent } from "../src/protected.js";
import { buildCompressibleRanges, mergeRangesToThreshold } from "../src/recommend.js";
import type { CoreMessage, CompressionBlock, CompressionState } from "../src/types.js";

const core = createCore({ countTokens: defaultCountTokens });

function assignStateRefs(state: CompressionState, messages: CoreMessage[]): CompressionState {
  const assigned = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: state.messageRefs.nextIndex,
  });
  return { ...state, messageRefs: assigned.map };
}

function msg(id: string, role: CoreMessage["role"], text: string, extra?: Partial<CoreMessage>): CoreMessage {
  return { id, role, text, contentType: "text", ...extra };
}

describe("Group 2B Item 1: NEVER_PRESERVE_RECENT_TOOLS Antigravity/Agyrs additions", () => {
  const REQUIRED = [
    "read_file",
    "view_file",
    "run_command",
    "exec",
    "exec_batch",
    "acp_retrieve",
    "grep_search",
    "find_by_name",
    "mcp_agyrs_agyrs_read_slices",
    "mcp_agyrs_agyrs_exec",
    "mcp_agyrs_agyrs_batch_search",
  ] as const;

  it("includes every Antigravity/Agyrs heavy-output tool in NEVER_PRESERVE_RECENT_TOOLS", () => {
    for (const tool of REQUIRED) {
      assert.ok(
        (NEVER_PRESERVE_RECENT_TOOLS as readonly string[]).includes(tool),
        `missing ${tool} from NEVER_PRESERVE_RECENT_TOOLS`,
      );
      const m: CoreMessage = {
        id: `m-${tool}`,
        role: "tool",
        contentType: "tool-result",
        toolName: tool,
        text: "large output",
      };
      assert.equal(isNeverPreserveRecent(m), true, `isNeverPreserveRecent failed for ${tool}`);
      assert.equal(
        isNeverPreserveRecent({ ...m, toolName: tool.toUpperCase() }),
        true,
        `case-insensitive match failed for ${tool}`,
      );
      assert.equal(
        isNeverPreserveRecent(m, undefined, [tool]),
        false,
        `preserveRecentTools opt-back-in failed for ${tool}`,
      );
    }
  });
});

describe("Group 2B Item 2: CJK effective length, formatTierTargetBlocks, and cjkWeightedGates", () => {
  it("effectiveTextLength defaults to raw text.length and scales CJK by 4x only when cjkWeighted=true", () => {
    const cjk = "这是一段中文测试内容，包含标点。".repeat(10); // 160 chars, 160 tokens
    assert.equal(effectiveTextLength(cjk), cjk.length);
    assert.equal(effectiveTextLength(cjk, false), cjk.length);
    assert.equal(effectiveTextLength(cjk, true), defaultCountTokens(cjk) * 4);
    assert.ok(effectiveTextLength(cjk, true) > cjk.length * 3);

    const ascii = "hello world ".repeat(20);
    assert.equal(effectiveTextLength(ascii, true), Math.max(ascii.length, defaultCountTokens(ascii) * 4));
  });

  it("formatTierTargetBlocks uses countTokens instead of Math.ceil(len / 4)", () => {
    const cjkSummary = "中文摘要内容记录关键决策与路径。".repeat(25); // 400 chars -> 400 tokens (vs 100 under len/4)
    const block: CompressionBlock = {
      blockId: "b1",
      runId: "run1",
      tier: 1,
      startRef: "m00001",
      endRef: "m00004",
      directMessageIds: ["raw-1", "raw-2", "raw-3", "raw-4"],
      effectiveMessageIds: ["raw-1", "raw-2", "raw-3", "raw-4"],
      directBlockIds: [],
      summary: cjkSummary,
      topic: "中文主题",
      compressedTokens: 2000,
      createdAt: 1,
      survivedCount: 0,
      generation: "old",
      active: true,
    };
    const rendered = formatTierTargetBlocks([block]);
    assert.match(rendered, /2\.0K→400/);
    const customRendered = formatTierTargetBlocks([block], () => 777);
    assert.match(customRendered, /2\.0K→777/);
  });

  it("cjkWeightedGates enables 300-char Chinese ranges to clear minCompressRange=1000 while default keeps raw length", () => {
    const cfgDefault = defaultConfig(200_000);
    assert.equal(cfgDefault.compress.cjkWeightedGates, false);
    assert.equal(cfgDefault.compress.partialPrefixCommit, false);

    const cjkText = "中文技术架构讨论与关键约束说明。".repeat(10); // 160 chars (~640 effective chars)
    const messages = [
      msg("r1", "user", cjkText),
      msg("r2", "assistant", cjkText),
      msg("r3", "user", "recent"),
      msg("r4", "assistant", "recent"),
    ];
    let state = assignStateRefs(createInitialState(), messages);

    // Default (cjkWeightedGates: false): 320 raw chars < 1000 -> rejected
    const cfgOff = {
      ...cfgDefault,
      preserveRecentMessages: 0,
      preserveRecentTokens: 0,
      compress: { ...cfgDefault.compress, minCompressRange: 1000, minSummaryLength: 10, cjkWeightedGates: false },
    };
    const rangesOff = buildCompressibleRanges(messages, state, cfgOff, undefined, defaultCountTokens);
    assert.equal(mergeRangesToThreshold(rangesOff.compressible, 1000, false).length, 0);
    const applyOff = core.applyCompression({
      state,
      messages,
      ranges: [{ startRef: "m00001", endRef: "m00002", summary: "简洁但完整的中文摘要内容覆盖了全部架构要点。" }],
      config: cfgOff,
    });
    assert.equal(applyOff.result.blocksCreated, 0);

    // Enabled (cjkWeightedGates: true): 320 CJK chars -> 1280 effective chars >= 1000 -> passes!
    const cfgOn = {
      ...cfgOff,
      compress: { ...cfgOff.compress, cjkWeightedGates: true },
    };
    const rangesOn = buildCompressibleRanges(messages, state, cfgOn, undefined, defaultCountTokens);
    assert.equal(mergeRangesToThreshold(rangesOn.compressible, 1000, true).length, 1);
    const applyOn = core.applyCompression({
      state,
      messages,
      ranges: [{ startRef: "m00001", endRef: "m00002", summary: "简洁但完整的中文摘要内容覆盖了全部架构要点。" }],
      config: cfgOn,
    });
    assert.equal(applyOn.result.blocksCreated, 1);
  });
});

describe("Group 2B Item 3: parse-compress-input Chinese/Unicode connectors, markdown/hash prefixes, b05/m000001 normalization, and boundaries inward snap", () => {
  it("parses 至 / 到 / -> / → / ～ range connectors without shrinking to a single ref", () => {
    const connectors = ["至", "到", "->", "→", "～"];
    for (const conn of connectors) {
      const parsed = parseCompressArgs({
        content: `m00150 ${conn} m00220 topic ${conn}\nSummary body for connector ${conn}.`,
      });
      assert.equal(parsed.diagnostics.ok, true, `connector ${conn} failed`);
      assert.equal(parsed.ranges.length, 1);
      assert.equal(parsed.ranges[0]!.startRef, "m00150");
      assert.equal(parsed.ranges[0]!.endRef, "m00220");
    }
    // Also no-space Chinese/fullwidth connectors
    const tight = parseCompressArgs({
      content: "m00150～m00220 主题\n紧凑连接符测试\n\nm00221至m00240 第二段\n无空格至连接符",
    });
    assert.equal(tight.ranges.length, 2);
    assert.deepEqual(
      tight.ranges.map((r) => [r.startRef, r.endRef]),
      [
        ["m00150", "m00220"],
        ["m00221", "m00240"],
      ],
    );
  });

  it("strips leading #, backticks, and Markdown list prefixes and normalizes b05 / m000001", () => {
    const input = [
      "- #m000001–#m000010 第一段",
      "带短横与井号前缀及前导零归一化。",
      "",
      "* `m00011 -> m00020` 第二段",
      "带星号与反引号包裹。",
      "",
      "• m00021 → m00030 第三段",
      "带圆点列表符号。",
      "",
      "1. #b05 到 #b08 蒸馏",
      "带数字列表与 b05 归一化。",
      "",
      "- b00–b02 边界零",
      "保留 b0 不变。",
    ].join("\n");
    const parsed = parseCompressArgs({ content: input });
    assert.equal(parsed.diagnostics.ok, true);
    assert.deepEqual(
      parsed.ranges.map((r) => [r.startRef, r.endRef]),
      [
        ["m00001", "m00010"],
        ["m00011", "m00020"],
        ["m00021", "m00030"],
        ["b5", "b8"],
        ["b0", "b2"],
      ],
    );
  });

  it("boundaries inward-snaps deadRefs, hiddenOrphanRefs, covered holes, and oversized end while still throwing on unknown in-band holes", () => {
    const allMsgs = [
      msg("r1", "user", "m1"),
      msg("r2", "assistant", "m2"),
      msg("r3", "user", "m3"),
      msg("r4", "assistant", "m4"),
      msg("r5", "user", "m5"),
      msg("r6", "assistant", "m6"),
    ];
    let state: CompressionState = assignStateRefs(createInitialState(), allMsgs);

    // Hide m00001 (host-pruned deadRef with no byRef entry, #3302), m00002 (hiddenOrphanRef),
    // and mark m00005 covered by an active block.
    // Leave m00003 as an UNKNOWN hole (not dead, not hidden orphan, not covered).
    const visible = [allMsgs[3]!, allMsgs[5]!]; // m00004, m00006 visible
    const hostPrunedByRef = { ...state.messageRefs.byRef };
    delete hostPrunedByRef["m00001"];
    const stateWithHoles: CompressionState = {
      ...state,
      messageRefs: { ...state.messageRefs, byRef: hostPrunedByRef },
      deadRefs: ["m00001"],
      hiddenOrphanRefs: ["m00002"],
      blocks: [
        {
          blockId: "b1",
          runId: "run1",
          tier: 1,
          startRef: "m00005",
          endRef: "m00005",
          directMessageIds: ["r5"],
          effectiveMessageIds: ["r5"],
          directBlockIds: [],
          summary: "covered",
          compressedTokens: 10,
          createdAt: 1,
          survivedCount: 0,
          generation: "old",
          active: true,
        },
      ],
    };

    // Dead start + oversized end -> snaps inward to m00004..m00006
    const snappedDead = resolveBoundaries({
      startRef: "m00001",
      endRef: "m00999",
      messages: visible,
      state: stateWithHoles,
    });
    assert.deepEqual(snappedDead.messageIds, ["r4", "r6"]);

    // Hidden orphan start + covered end -> snaps inward to m00004..m00004
    const snappedHiddenCovered = resolveBoundaries({
      startRef: "m00002",
      endRef: "m00005",
      messages: visible,
      state: stateWithHoles,
    });
    assert.deepEqual(snappedHiddenCovered.messageIds, ["r4"]);

    // Unknown in-band hole m00003 with NO tombstone still throws (#3302 invariant)
    assert.throws(
      () =>
        resolveBoundaries({
          startRef: "m00003",
          endRef: "m00006",
          messages: visible,
          state: stateWithHoles,
        }),
      BoundaryNotFoundError,
    );
  });
});

describe("Group 2B Item 6: Over-length grace allowance and partialPrefixCommit", () => {
  function setupFourRanges() {
    const messages = [
      msg("r1", "user", "a".repeat(2000)),
      msg("r2", "assistant", "b".repeat(2000)),
      msg("r3", "user", "c".repeat(2000)),
      msg("r4", "assistant", "d".repeat(2000)),
      msg("r5", "user", "e".repeat(2000)),
      msg("r6", "assistant", "f".repeat(2000)),
    ];
    const state = assignStateRefs(createInitialState(), messages);
    const baseCfg = defaultConfig(200_000);
    const config = {
      ...baseCfg,
      preserveRecentMessages: 0,
      preserveRecentTokens: 0,
      compress: {
        ...baseCfg.compress,
        minCompressRange: 500,
        minSummaryLength: 20,
        maxSummaryLength: 200,
      },
    };
    return { messages, state, config };
  }

  it("allows summaries up to floor(1.25 * maxSummaryLength) when <= 10% of effective source chars, rejecting beyond either bound", () => {
    const bigMsgs = [
      msg("r1", "user", "x".repeat(1500)),
      msg("r2", "assistant", "y".repeat(1500)),
    ]; // 3000 source chars -> 10% is 300 chars; max=200 -> grace ceiling is 250
    const state = assignStateRefs(createInitialState(), bigMsgs);
    const baseCfg = defaultConfig(200_000);
    const config = {
      ...baseCfg,
      preserveRecentMessages: 0,
      preserveRecentTokens: 0,
      compress: { ...baseCfg.compress, minCompressRange: 500, minSummaryLength: 20, maxSummaryLength: 200 },
    };

    // 240 chars <= 250 (1.25 * 200) and <= 300 (10% of 3000) -> grace PASS
    const pass = core.applyCompression({
      state,
      messages: bigMsgs,
      ranges: [{ startRef: "m00001", endRef: "m00002", summary: "s".repeat(240) }],
      config,
    });
    assert.equal(pass.result.blocksCreated, 1);

    // 251 chars > 250 (floor(1.25 * 200)) -> REJECT
    const overGrace = core.applyCompression({
      state,
      messages: bigMsgs,
      ranges: [{ startRef: "m00001", endRef: "m00002", summary: "s".repeat(251) }],
      config,
    });
    assert.equal(overGrace.result.blocksCreated, 0);

    // Small source (1000 chars -> 10% is 100 chars): 220 chars > 10% -> REJECT
    const smallMsgs = [msg("s1", "user", "x".repeat(500)), msg("s2", "assistant", "y".repeat(500))];
    const smallState = assignStateRefs(createInitialState(), smallMsgs);
    const overRatio = core.applyCompression({
      state: smallState,
      messages: smallMsgs,
      ranges: [{ startRef: "m00001", endRef: "m00002", summary: "s".repeat(220) }],
      config,
    });
    assert.equal(overRatio.result.blocksCreated, 0);
  });

  it("commits only the oldest contiguous valid prefix when partialPrefixCommit=true and a later range exceeds maxSummaryLength", () => {
    const { messages, state, config } = setupFourRanges();
    const ranges = [
      { startRef: "m00001", endRef: "m00002", summary: "Valid oldest summary covering r1..r2 cleanly." },
      { startRef: "m00003", endRef: "m00004", summary: "z".repeat(450) }, // exceeds 200 and grace 250
      { startRef: "m00005", endRef: "m00006", summary: "Valid newer summary after oversized range." },
    ];

    // Default partialPrefixCommit=false keeps #3003 all-or-nothing rejection
    const offRes = core.applyCompression({ state, messages, ranges, config });
    assert.equal(offRes.result.blocksCreated, 0);

    // Opt-in partialPrefixCommit=true commits ONLY r0 (m00001..m00002) and reports skipped r1 & r2
    const onCfg = { ...config, compress: { ...config.compress, partialPrefixCommit: true } };
    const onRes = core.applyCompression({ state, messages, ranges, config: onCfg });
    assert.equal(onRes.result.blocksCreated, 1);
    assert.equal(onRes.state.blocks.length, 1);
    assert.equal(onRes.state.blocks[0]!.startRef, "m00001");
    assert.equal(onRes.state.blocks[0]!.endRef, "m00002");
    assert.equal(onRes.result.errors.length, 2);
    assert.ok(onRes.result.errors[0]!.includes("Summary too long"));
    assert.ok(onRes.result.errors[1]!.includes("oldest-contiguous prefix"));

    // Out-of-order input [r1(tooLong), r0(valid)] still sorts oldest-first and commits r0
    const reversed = core.applyCompression({
      state,
      messages,
      ranges: [ranges[1]!, ranges[0]!],
      config: onCfg,
    });
    assert.equal(reversed.result.blocksCreated, 1);
    assert.equal(reversed.state.blocks[0]!.startRef, "m00001");

    // If the oldest range itself fails (k=0), reject the whole batch
    const firstFails = core.applyCompression({
      state,
      messages,
      ranges: [
        { startRef: "m00001", endRef: "m00002", summary: "z".repeat(450) },
        { startRef: "m00003", endRef: "m00004", summary: "Valid second summary." },
      ],
      config: onCfg,
    });
    assert.equal(firstFails.result.blocksCreated, 0);

    // If failure is empty (not tooLong), reject whole batch
    const emptyTail = core.applyCompression({
      state,
      messages,
      ranges: [
        { startRef: "m00001", endRef: "m00002", summary: "Valid oldest summary covering r1..r2." },
        { startRef: "m00003", endRef: "m00004", summary: "   " },
      ],
      config: onCfg,
    });
    assert.equal(emptyTail.result.blocksCreated, 0);
  });
});
