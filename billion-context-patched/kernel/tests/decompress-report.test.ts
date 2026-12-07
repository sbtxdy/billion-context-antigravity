import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseBlockIdArg,
  findBlocksOverlappingMessages,
  findActiveAncestor,
  deactivateBlock,
  buildRestoredContentPreview,
  collectBlockContent,
} from "../src/decompress.js";
import { buildStatusReport } from "../src/report.js";
import { createInitialState } from "../src/state.js";
import { defaultCountTokens } from "../src/tokenize.js";
import { createCore } from "../src/compress.js";
import { defaultConfig } from "../src/config.js";
import type {
  CompressionBlock,
  CompressionState,
  CoreMessage,
} from "../src/types.js";

function block(overrides: Partial<CompressionBlock>): CompressionBlock {
  return {
    blockId: "b0",
    runId: "r0",
    tier: 1,
    summary: "summary",
    directMessageIds: [],
    effectiveMessageIds: [],
    directBlockIds: [],
    createdAt: 1000,
    survivedCount: 0,
    generation: "young",
    active: true,
    ...overrides,
  };
}

test("parseBlockIdArg accepts bN and plain N", () => {
  assert.equal(parseBlockIdArg("b3"), "b3");
  assert.equal(parseBlockIdArg("3"), "b3");
  assert.equal(parseBlockIdArg("b005"), "b5");
  assert.equal(parseBlockIdArg("b5"), "b5");
  assert.equal(parseBlockIdArg("garbage"), null);
});

test("findBlocksOverlappingMessages returns active blocks covering given messages", () => {
  const state: CompressionState = {
    ...createInitialState(),
    blocks: [
      block({ blockId: "b1", effectiveMessageIds: ["m1", "m2"], active: true }),
      block({ blockId: "b2", effectiveMessageIds: ["m3"], active: true }),
      block({ blockId: "b3", effectiveMessageIds: ["m2"], active: false }),
    ],
  };
  const result = findBlocksOverlappingMessages(state, new Set(["m2"]));
  assert.equal(result.length, 1);
  assert.equal(result[0]!.blockId, "b1");
});

test("findActiveAncestor walks nested lineage to nearest active parent", () => {
  const state: CompressionState = {
    ...createInitialState(),
    blocks: [
      block({ blockId: "b1", active: true }),
      block({ blockId: "b2", directBlockIds: ["b1"], active: false }),
      block({ blockId: "b3", directBlockIds: ["b2"], active: true }),
    ],
  };
  assert.equal(findActiveAncestor(state, "b3"), "b1");
  assert.equal(findActiveAncestor(state, "b2"), "b1");
});

test("deactivateBlock returns new state with target inactive (immutable)", () => {
  const original: CompressionState = {
    ...createInitialState(),
    blocks: [
      block({ blockId: "b1", active: true }),
      block({ blockId: "b2", active: true }),
    ],
  };
  const updated = deactivateBlock(original, ["b1"]);
  assert.equal(updated.blocks[0]!.active, false);
  assert.equal(updated.blocks[1]!.active, true);
  assert.equal(original.blocks[0]!.active, true);
});

test("deactivateBlock deep cascades through nested lineage", () => {
  const state: CompressionState = {
    ...createInitialState(),
    blocks: [
      block({ blockId: "b1", active: true }),
      block({ blockId: "b2", directBlockIds: ["b1"], active: true }),
    ],
  };
  const updated = deactivateBlock(state, ["b2"], { deep: true });
  assert.equal(updated.blocks[0]!.active, false);
  assert.equal(updated.blocks[1]!.active, false);
});

test("buildRestoredContentPreview lists messages no longer covered", () => {
  const messages: CoreMessage[] = [
    { id: "m1", role: "user", contentType: "text", text: "hello world" },
    {
      id: "m2",
      role: "assistant",
      contentType: "tool-result",
      toolName: "bash",
      text: "output",
    },
  ];
  const before = new Set(["m1", "m2"]);
  const state: CompressionState = {
    ...createInitialState(),
    blocks: [],
  };
  const result = buildRestoredContentPreview(messages, before, state);
  assert.equal(result.restoredCount, 2);
  assert.ok(result.preview.includes("hello world"));
});

test("buildStatusReport overview shows breakdown and active blocks", () => {
  const state: CompressionState = {
    ...createInitialState(),
    blocks: [
      block({
        blockId: "b1",
        summary: "compressed summary",
        effectiveMessageIds: ["old1"],
        active: true,
        tier: 1,
      }),
    ],
  };
  const messages: CoreMessage[] = [
    {
      id: "live1",
      role: "user",
      contentType: "text",
      text: "visible text message",
    },
  ];
  const report = buildStatusReport(state, messages, defaultCountTokens);
  assert.ok(report.includes("CONTEXT BREAKDOWN"));
  assert.ok(report.includes("COMPRESSED BLOCKS"));
  assert.ok(report.includes("b1"));
});

test("buildStatusReport compressed scope lists blocks with details", () => {
  const state: CompressionState = {
    ...createInitialState(),
    blocks: [
      block({
        blockId: "b1",
        summary: "first block",
        topic: "auth",
        active: true,
        survivedCount: 3,
      }),
      block({
        blockId: "b2",
        summary: "second block",
        topic: "deploy",
        active: true,
      }),
    ],
  };
  const report = buildStatusReport(state, [], defaultCountTokens, {
    scope: "compressed",
  });
  assert.ok(report.includes("COMPRESSED — 2 blocks"));
  assert.ok(report.includes('"auth"'));
  assert.ok(report.includes('"deploy"'));
});


test("collectBlockContent: full=false shows consumed child summary + direct messages", () => {
  const messages: CoreMessage[] = [
    { id: "m1", role: "user", contentType: "text", text: "hello" },
    {
      id: "m2",
      role: "assistant",
      contentType: "tool-result",
      toolName: "read",
      text: "file a",
    },
    { id: "m3", role: "assistant", contentType: "text", text: "found bug" },
    { id: "m4", role: "user", contentType: "text", text: "direct message" },
  ];
  const state: CompressionState = {
    ...createInitialState(),
    blocks: [
      // Real T2 distillation marks consumed T1 child active=false
      block({
        blockId: "b1",
        effectiveMessageIds: ["m1", "m2"],
        active: false,
        summary: "child summary",
        topic: "intro",
      }),
      // T2 parent covering m1..m4, consumes b1
      block({
        blockId: "b2",
        tier: 2,
        effectiveMessageIds: ["m1", "m2", "m3", "m4"],
        directBlockIds: ["b1"],
        active: true,
      }),
    ],
  };
  const parent = state.blocks.find((b) => b.blockId === "b2")!;
  const result = collectBlockContent(state, parent, messages);
  assert.ok(result.count > 0);
  // child summary rendered with topic label
  assert.match(result.text, /\[Compressed conversation section\] — b1: intro/);
  assert.ok(result.text.includes("child summary"));
  // m1,m2 NOT shown (covered by folded child); m3,m4 shown in full
  assert.ok(!result.text.includes("hello"));
  assert.ok(!result.text.includes("file a"));
  assert.ok(result.text.includes("found bug"));
  assert.ok(result.text.includes("direct message"));
});

test("collectBlockContent: full=true recurses to all original messages", () => {
  const messages: CoreMessage[] = [
    { id: "m1", role: "user", contentType: "text", text: "hello" },
    {
      id: "m2",
      role: "assistant",
      contentType: "tool-result",
      toolName: "read",
      text: "file a",
    },
    { id: "m3", role: "assistant", contentType: "text", text: "found bug" },
  ];
  const state: CompressionState = {
    ...createInitialState(),
    blocks: [
      block({
        blockId: "b1",
        effectiveMessageIds: ["m1", "m2"],
        active: true,
        summary: "child summary",
      }),
      block({
        blockId: "b2",
        effectiveMessageIds: ["m1", "m2", "m3"],
        directBlockIds: ["b1"],
        active: true,
      }),
    ],
  };
  const parent = state.blocks.find((b) => b.blockId === "b2")!;
  const result = collectBlockContent(state, parent, messages, { full: true });
  assert.equal(result.count, 3);
  // ALL original messages shown, no summary
  assert.ok(result.text.includes("hello"));
  assert.ok(result.text.includes("file a"));
  assert.ok(result.text.includes("found bug"));
  assert.ok(!result.text.includes("child summary"));
  assert.ok(!result.text.includes("[Compressed"));
});

test("collectBlockContent: full=false with expanded or inline-restored nested child shows child's messages directly", () => {
  const messages: CoreMessage[] = [
    { id: "m1", role: "user", contentType: "text", text: "hello" },
    { id: "m2", role: "assistant", contentType: "text", text: "world" },
  ];
  for (const childFlags of [{ expanded: true }, { restoredInline: true }] as const) {
    const state: CompressionState = {
      ...createInitialState(),
      blocks: [
        block({
          blockId: "b1",
          effectiveMessageIds: ["m1"],
          active: false,
          summary: "decompressed child",
          ...childFlags,
        }),
        block({
          blockId: "b2",
          tier: 2,
          effectiveMessageIds: ["m1", "m2"],
          directBlockIds: ["b1"],
          active: true,
        }),
      ],
    };
    const parent = state.blocks.find((b) => b.blockId === "b2")!;
    const result = collectBlockContent(state, parent, messages);
    assert.equal(result.count, 2);
    assert.ok(result.text.includes("hello"));
    assert.ok(result.text.includes("world"));
    assert.ok(!result.text.includes("decompressed child"));
  }
});

test("collectBlockContent: real T1->T2 applyCompression flow renders child summary on full=false and originals on full=true", () => {
  const core = createCore();
  const cfg = defaultConfig(200000, {
    compress: { minCompressRange: 0, maxSummaryLength: 0, minSummaryLength: 0 },
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
  });
  const messages: CoreMessage[] = [
    { id: "u1", role: "user", contentType: "text", text: "step1 secret detail" },
    { id: "u2", role: "assistant", contentType: "text", text: "step2 secret detail" },
    { id: "u3", role: "user", contentType: "text", text: "step3 direct tail" },
  ];
  const t0 = core.processTurn({
    messages,
    state: createInitialState(),
    config: cfg,
    tokenCount: 5000,
  });
  const t1 = core.applyCompression({
    ranges: [
      {
        startRef: t0.state.messageRefs.byRaw["u1"]!,
        endRef: t0.state.messageRefs.byRaw["u2"]!,
        topic: "early",
        summary: "child t1 summary text",
      },
    ],
    messages,
    state: t0.state,
    config: cfg,
  });
  assert.equal(t1.result.blocksCreated, 1);
  const t2 = core.applyCompression({
    ranges: [
      {
        startRef: "b1",
        endRef: t1.state.messageRefs.byRaw["u3"]!,
        topic: "combined",
        summary: "parent t2 summary text",
      },
    ],
    messages,
    state: t1.state,
    config: cfg,
  });
  assert.equal(t2.result.blocksCreated, 1);
  const b2 = t2.state.blocks.find((b) => b.blockId === "b2")!;
  assert.equal(t2.state.blocks.find((b) => b.blockId === "b1")!.active, false);

  const oneTier = collectBlockContent(t2.state, b2, messages, { full: false });
  assert.ok(oneTier.text.includes("child t1 summary text"));
  assert.ok(!oneTier.text.includes("step1 secret detail"));
  assert.ok(oneTier.text.includes("step3 direct tail"));

  const fullRestore = collectBlockContent(t2.state, b2, messages, { full: true });
  assert.equal(fullRestore.count, 3);
  assert.ok(fullRestore.text.includes("step1 secret detail"));
  assert.ok(fullRestore.text.includes("step2 secret detail"));
  assert.ok(fullRestore.text.includes("step3 direct tail"));
});

test("collectBlockContent: does not mutate state", () => {
  const messages: CoreMessage[] = [
    { id: "m1", role: "user", contentType: "text", text: "hello" },
  ];
  const state: CompressionState = {
    ...createInitialState(),
    blocks: [
      block({ blockId: "b1", effectiveMessageIds: ["m1"], active: true }),
    ],
  };
  const before = JSON.stringify(state);
  collectBlockContent(state, state.blocks[0]!, messages, { full: true });
  const after = JSON.stringify(state);
  assert.equal(after, before, "state must not be mutated");
});

test("collectBlockContent: empty block returns empty", () => {
  const state: CompressionState = {
    ...createInitialState(),
    blocks: [block({ blockId: "b1", effectiveMessageIds: [], active: true })],
  };
  const result = collectBlockContent(state, state.blocks[0]!, []);
  assert.equal(result.count, 0);
  assert.equal(result.text, "");
});
