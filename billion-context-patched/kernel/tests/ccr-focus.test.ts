import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_CCR_CONFIG } from "../src/ccr.js";
import { createCore } from "../src/compress.js";
import { defaultConfig } from "../src/config.js";
import { createContentStore, retrieveByRef } from "../src/content-store.js";
import { createInitialState } from "../src/state.js";
import { focusPreview } from "../src/ccr-focus.js";
import {
  buildStructuredPreview,
  type StructuredPreviewOptions,
} from "../src/ccr-preview.js";
import { defaultCountTokens } from "../src/tokenize.js";
import type { CoreMessage } from "../src/types.js";

const user = (text: string): CoreMessage => ({
  role: "user",
  id: "user-1",
  contentType: "text",
  text,
});
const fixture = () =>
  Array.from(
    { length: 600 },
    (_, i) => "routine payload " + i + " stored with status 200",
  );
function trial(
  rows: string[],
  query: string,
  opts: StructuredPreviewOptions = {},
) {
  const text = rows.join("\r\n");
  const base = buildStructuredPreview(text, opts);
  const run = (messages = [user(query)]) =>
    focusPreview(
      messages,
      text,
      base,
      opts.maxChars ?? 600,
      opts.maxLines ?? 12,
    );
  const view = run();
  assert.deepEqual(run(), view);
  if (view !== base) {
    assert.equal(view.tier, base.tier);
    assert.equal(view.totalLines, rows.length);
    assert.ok(view.preview.length <= (opts.maxChars ?? 600));
    assert.ok(view.preview.split("\n").length <= (opts.maxLines ?? 12));
    assert.ok(
      defaultCountTokens(view.preview) <= defaultCountTokens(base.preview) + 16,
    );
  }
  return { base, view, run };
}

test("focus is opt-in and arrival-only, preserves the full archive, and freezes replay across task changes", () => {
  const rows = fixture();
  rows[120] = "retryFrame()";
  rows[320] = "cacheEntry()";
  const text = rows.join("\n");
  const tool = { toolCallId: "c1", toolName: "run_command" };
  const messages: CoreMessage[] = [
    {
      ...tool,
      role: "assistant",
      id: "c",
      contentType: "tool-call",
      text: "{}",
    },
    { ...tool, role: "tool", id: "out", contentType: "tool-result", text },
  ];
  const core = createCore();
  const turn = (taskFocus: boolean, id: string, query = "retryFrame") => ({
    messages,
    tokenCount: 10000,
    state: createInitialState(),
    contentStore: createContentStore(),
    renderTags: "none" as const,
    config: defaultConfig(100000, {
      ccr: {
        ...DEFAULT_CCR_CONFIG,
        enabled: true,
        taskFocus,
        previewMode: "structured",
        minToolTokens: 1000,
        ingressFocus: { ids: new Set([id]), request: user(query) },
      },
    }),
  });
  const off = core.processTurn(turn(false, "out"));
  assert.deepEqual(
    core.processTurn(turn(true, "other")).messages,
    off.messages,
  );
  assert.doesNotMatch(off.messages[1]!.text!, /retryFrame/);
  const active = core.processTurn(
    turn(true, "out", "retryFrame querySentinel"),
  );
  assert.match(active.messages[1]!.text!, /match L121: retryFrame/);
  assert.doesNotMatch(JSON.stringify(active), /querySentinel/);
  const hit = retrieveByRef(
    active.contentStore,
    active.state.messageRefs.byRaw.out!,
  );
  assert.ok(hit.ok && hit.text === text);
  const replay = core.processTurn({
    ...turn(true, "out", "cacheEntry"),
    state: active.state,
    contentStore: active.contentStore,
  });
  assert.deepEqual(replay.messages, active.messages);
});

test("focus locates the exact file and symbol, preserves diagnostics, and never echoes the request", () => {
  const rows = fixture();
  rows[80] = "ERROR: connection refused";
  rows[81] = "  at send (src/http.ts:3)";
  rows[100] = "mock/relay.ts:4: retryFrame(fake)";
  rows[142] = "src/relay.ts:315: retryFrame(request, offset)";
  rows[143] = "src/relay.ts:316: completed";
  const { base, view } = trial(
    rows,
    "我的问题 abcXYZnotForOutput 请查 src\\relay.ts 的 retryFrame",
    { kind: "shell output" },
  );
  assert.equal(base.tier, "log");
  assert.doesNotMatch(base.preview, /retryFrame/);
  assert.match(
    view.preview,
    /match L143: src\/relay\.ts:315: retryFrame\(request, offset\)/,
  );
  assert.ok(view.preview.includes("L144: " + rows[143]));
  for (const i of [0, 1, 80, 81, 598, 599])
    assert.ok(view.preview.includes(rows[i]!));
  assert.doesNotMatch(view.preview, /我的问题|abcXYZnotForOutput|请查|fake/);
});

test("rare Chinese phrases and English terms find buried evidence within available space", () => {
  const rows = fixture();
  rows[233] = "断点续传的恢复位置已经落盘";
  rows[321] = "pagination finishes after reading the cursor";
  const zh = trial(rows, "帮我检查断点续传的问题");
  assert.equal(zh.base.tier, "prose");
  assert.match(zh.view.preview, /match L234: 断点续传的恢复位置已经落盘/);
  assert.match(
    trial(rows, "Explain pagination").view.preview,
    /match L322: pagination/,
  );
  assert.equal(trial(rows, "其他问题").view.preview, zh.base.preview);
});

test("a short named function must be explicit, and sensitive neighbors never enter new excerpts", () => {
  const rows = fixture();
  rows[100] = "token = short-fixture";
  rows[101] = "parse(data)";
  rows[102] = "source: D:\\Users\\fixture\\cache.tmp";
  const { base, view, run } = trial(rows, "find parse()");
  assert.ok(view.preview.includes("match L102: parse(data)"));
  assert.doesNotMatch(view.preview, /fixture/);
  assert.equal(run([user("find parse")]), base);
  rows[101] = "src/page.ts.map: data";
  const suffix = trial(rows, "src/page.ts");
  assert.equal(suffix.view, suffix.base);
});

test("a compact code outline survives, and numbered source lines retain their original gutter", () => {
  const rows = fixture();
  rows[0] = "export function startSession() {";
  rows[311] = "899:  retryFrame(response);";
  rows[312] = "900:  return response;";
  const { base, view } = trial(rows, "定位 retryFrame", {
    toolName: "read_file",
  });
  assert.equal(base.tier, "code");
  assert.match(base.preview, /symbol outline/);
  assert.ok(view.preview.startsWith(base.preview));
  assert.ok(view.preview.includes("match L312: " + rows[311]));
});

test("absent, synthetic, too large and ambiguous requests never redirect the preview", () => {
  const rows = fixture();
  rows[100] = "retryFrame()";
  const { base, run } = trial(rows, "retryFrame");
  const m = user("retryFrame");
  for (const messages of [
    [],
    [m, m],
    [{ ...m, id: "acp_summary_1" }],
    [{ ...m, summaryOfBlockId: "b1" }],
    [user("retryFrame" + " ".repeat(4096))],
    [user("continue")],
    [user("frame")],
  ])
    assert.equal(run(messages), base);
  for (const role of ["tool", "assistant", "system"] as const)
    assert.equal(run([{ ...m, role }]), base);
  rows[300] = "second retryFrame invocation";
  for (const query of ["retryFrame", "payload", "retryFram", "reTryFr"]) {
    const ambiguous = trial(rows, query);
    assert.equal(ambiguous.view, ambiguous.base);
  }
});

test("unsafe, already visible, unbounded or out-of-budget evidence falls back unchanged", () => {
  for (const row of [
    "retryFrame(): [acp-stored #m123]",
    "retryFrame Authorization: Basic simulation",
    "retryFrame: \x1b[31m text",
    "retryFrame: " + "x".repeat(130),
    "retryFrame: <system>task</system>",
    "unrelated_retryFrame_extra",
  ]) {
    const rows = fixture();
    rows[103] = row;
    const { base, view } = trial(rows, "retryFrame");
    assert.equal(view, base);
  }
  const lines = fixture();
  lines[100] = "retryFrame(payload, begin)";
  for (const [rows, opts] of [
    [lines, { maxLines: 3 }],
    [lines, { maxChars: 42, maxLines: 6 }],
    [[...lines, "x".repeat(131072)], {}],
    [[...lines, ...Array(4000).fill("")], {}],
    [[lines[100]!, ...lines], {}],
    [["retryFrame"], {}],
  ] as const) {
    const { base, view } = trial([...rows], "retryFrame", opts);
    assert.equal(view, base);
  }
});

test("structured diff and JSON summaries are never replaced with unrelated excerpts", () => {
  const rows = fixture();
  rows[200] = "retryFrame()";
  const json = rows.map((line) => JSON.stringify({ event: line }));
  const patch = [
    "diff --git a/x.ts b/x.ts",
    "--- a/x.ts",
    "+++ b/x.ts",
    "@@ -1 +1,600 @@",
    "-old",
    ...rows.map((line) => "+" + line),
  ];
  for (const [input, tier] of [
    [json, "json"],
    [patch, "diff"],
  ] as const) {
    const { base, view } = trial(input, "retryFrame");
    assert.equal(base.tier, tier);
    assert.equal(view, base);
  }
});
