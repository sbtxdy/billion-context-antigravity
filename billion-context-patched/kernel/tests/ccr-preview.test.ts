import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyRetrieve,
  buildStoredPlaceholder,
  buildStructuredPreview,
  createContentStore,
  createInitialState,
  DEFAULT_CCR_CONFIG,
  defaultConfig,
  detectErrorToolResult,
  isStoredPlaceholderText,
  parseStoredPlaceholder,
  restoreStoredPlaceholderText,
  sliceStoredText,
  storeLargeResults,
  storeOriginal,
  validateConfig,
  type Config,
  type CoreMessage,
} from "../src/index.js";
import { coreToGoogle, googleToCore, type BiliMessage } from "../src/wire/index.js";
import { assignRefs } from "../src/refs.js";

const countTokens = (text: string) => Math.ceil(text.length / 4);

function makeBigLines(prefix: string, count = 400): string {
  const out: string[] = [];
  for (let i = 1; i <= count; i++) {
    out.push(`${prefix} line ${i}: ${"x".repeat(48)}`);
  }
  return out.join("\n");
}

function toolCall(
  id: string,
  callId: string,
  toolName = "bash",
  command = "npm test",
): CoreMessage {
  return {
    id,
    role: "assistant",
    contentType: "tool-call",
    toolName,
    toolCallId: callId,
    text: JSON.stringify({ command }),
  };
}

function toolResult(
  id: string,
  callId: string,
  toolName = "bash",
  text = makeBigLines("log"),
): CoreMessage {
  return {
    id,
    role: "tool",
    contentType: "tool-result",
    toolName,
    toolCallId: callId,
    text,
  };
}

function makeConfig(overrides: Partial<Config["ccr"]> = {}): Config {
  return defaultConfig(100_000, {
    ccr: { ...DEFAULT_CCR_CONFIG, enabled: true, minToolTokens: 500, ...overrides },
  });
}

test("detectErrorToolResult catches shell/build/test/JSON failures", () => {
  assert.equal(detectErrorToolResult("TypeError: Cannot read properties of undefined", "bash").isError, true);
  assert.equal(detectErrorToolResult("ok 1\nnot ok 2 - fails on edge case\n", "bash").isError, true);
  assert.equal(detectErrorToolResult("compiling...\nerror[E0308]: mismatched types\n", "cargo").isError, true);
  assert.equal(detectErrorToolResult("src/a.ts(10,5): error TS2345: bad arg\n", "exec").isError, true);
  assert.equal(detectErrorToolResult("some output\nProcess exited with code 1\n", "bash").isError, true);
  assert.equal(detectErrorToolResult("Created At: 2026-12-07\nCompleted At: 2026-12-07\nCommand exited with code 1.\n\nCommand output:\n", "run_command").isError, true);
  assert.equal(detectErrorToolResult("Command exited with code 127.\n", "run_command").isError, true);
  assert.equal(detectErrorToolResult('{"ok":false,"error":"boom"}', "mcp_tool").isError, true);
  assert.equal(detectErrorToolResult('{"isError":true,"message":"denied"}', "mcp_tool").isError, true);
  assert.equal(detectErrorToolResult("Running suite...\n3 failed, 12 passed\n", "bash").isError, true);
});

test("detectErrorToolResult avoids false positives on source reads and passing logs", () => {
  const sourceCode = [
    "import { foo } from './bar';",
    "export function parse(x: string) {",
    "  if (!x) throw new TypeError('missing');",
    "  // Traceback (most recent call last): example comment",
    "  return x.trim();",
    "}",
  ].join("\n");
  assert.equal(detectErrorToolResult(sourceCode, "read_file", "file read").isError, false);
  assert.equal(detectErrorToolResult("PASS tests/a.test.ts\n0 failed, 56 passed\nExit code: 0\n", "bash").isError, false);
  assert.equal(detectErrorToolResult("Created At: 2026-12-07\nCompleted At: 2026-12-07\nCommand exited with code 0.\n\nCommand output:\nok\n", "run_command").isError, false);
});

test("buildStructuredPreview classifies json, diff, code, log, prose deterministically", () => {
  const jsonPayload = JSON.stringify(
    {
      status: "ok",
      total: 42,
      items: Array.from({ length: 50 }, (_, i) => ({ id: i, name: `item-${i}` })),
    },
    null,
    2,
  );
  const jsonPrev = buildStructuredPreview(jsonPayload, { maxChars: 600, maxLines: 12 });
  assert.equal(jsonPrev.tier, "json");
  assert.ok(jsonPrev.preview.includes("JSON object"));
  assert.ok(jsonPrev.preview.includes('status: "ok"'));
  assert.ok(jsonPrev.preview.length <= 600);

  const diffPayload = [
    "diff --git a/src/foo.ts b/src/foo.ts",
    "--- a/src/foo.ts",
    "+++ b/src/foo.ts",
    "@@ -10,4 +10,5 @@ export function foo() {",
    "   const a = 1;",
    "-  return a;",
    "+  const b = 2;",
    "+  return a + b;",
  ].join("\n");
  const diffPrev = buildStructuredPreview(diffPayload, { maxChars: 600, maxLines: 12 });
  assert.equal(diffPrev.tier, "diff");
  assert.ok(diffPrev.preview.includes("src/foo.ts"));
  assert.ok(diffPrev.preview.includes("+2/-1"));

  const codePayload = [
    "import { x } from './x.js';",
    "export interface Alpha { id: string }",
    "export function computeAlpha(a: Alpha): number {",
    "  return a.id.length;",
    "}",
    "export class AlphaRunner {",
    "  run() { return 1; }",
    "}",
    ...Array.from({ length: 100 }, (_, i) => `const pad${i} = ${i};`),
  ].join("\n");
  const codePrev = buildStructuredPreview(codePayload, { toolName: "read_file", kind: "file read" });
  assert.equal(codePrev.tier, "code");
  assert.ok(codePrev.preview.includes("L2: export interface Alpha"));
  assert.ok(codePrev.preview.includes("L3: export function computeAlpha"));

  const logPayload = [
    "Starting build pipeline...",
    ...Array.from({ length: 200 }, (_, i) => `compiling module_${i}.ts`),
    "WARN deprecated flag --legacy",
    "Tests: 120 passed, 0 failed",
    "Build completed in 2.4s",
  ].join("\n");
  const logPrev = buildStructuredPreview(logPayload, { kind: "shell output" });
  assert.equal(logPrev.tier, "log");
  assert.ok(logPrev.preview.includes("WARN deprecated flag"));
  assert.ok(logPrev.preview.includes("Tests: 120 passed"));

  const prosePayload = [
    "# Architecture Overview",
    "Intro paragraph explaining the system.",
    "## Core Pipeline",
    "Details about pipeline stages.",
    "## Storage",
    ...Array.from({ length: 80 }, (_, i) => `Paragraph ${i} with narrative content.`),
  ].join("\n");
  const prosePrev = buildStructuredPreview(prosePayload, { kind: "tool result" });
  assert.equal(prosePrev.tier, "prose");
  assert.ok(prosePrev.preview.includes("# Architecture Overview"));

  // Byte determinism on >150KB input + placeholder marker sanitization
  const huge = "[acp-stored #m00001] " + makeBigLines("record", 3000);
  const a = buildStructuredPreview(huge, { kind: "shell output" });
  const b = buildStructuredPreview(huge, { kind: "shell output" });
  assert.deepEqual(a, b);
  assert.ok(!a.preview.includes("[acp-stored #"));
});

test("storeLargeResults honors exemptErrors and structured preview round-trip", () => {
  const errBody = [
    "Running unit tests...",
    ...Array.from({ length: 250 }, (_, i) => `step ${i} ok`),
    "FAIL tests/auth.test.ts",
    "AssertionError: expected 200 to equal 401",
    "Process exited with code 1",
  ].join("\n");
  const okBody = makeBigLines("ok-output", 250);

  const msgs: CoreMessage[] = [
    { id: "u1", role: "user", contentType: "text", text: "run tests" },
    toolCall("c1", "call_err", "bash", "npm test"),
    toolResult("r1", "call_err", "bash", errBody),
    toolCall("c2", "call_ok", "bash", "npm run build"),
    toolResult("r2", "call_ok", "bash", okBody),
  ];

  const baseState = createInitialState();
  const state = {
    ...baseState,
    messageRefs: assignRefs(msgs, { existing: baseState.messageRefs }).map,
  };

  // With exemptErrors=true and previewMode="structured"
  const cfg = makeConfig({ exemptErrors: true, previewMode: "structured" });
  const res = storeLargeResults({
    messages: msgs,
    state,
    store: createContentStore(),
    config: cfg,
    countTokens,
  });

  assert.equal(res.storedCount, 1);
  // Error result stays verbatim
  assert.equal(res.messages[2]!.text, errBody);
  // Normal large result gets structured placeholder
  const placeholder = res.messages[4]!.text!;
  assert.ok(placeholder.includes("   │ [preview:"));
  assert.ok(isStoredPlaceholderText(placeholder));
  const parsed = parseStoredPlaceholder(placeholder);
  assert.ok(parsed);
  assert.equal(parsed.retrieveToolName, "acp_retrieve");

  // Re-projection on raw retransmission is byte-identical
  const ref = parsed.ref;
  const entry = res.store.byRef[ref]!;
  const reprojected = restoreStoredPlaceholderText(
    ref,
    entry,
    "acp_retrieve",
    msgs[3]!.text,
    DEFAULT_CCR_CONFIG.maxHeadChars,
  );
  assert.equal(reprojected, placeholder);

  // Embedded/surrounded multi-line pseudo-placeholder is still rejected (#1456)
  assert.equal(parseStoredPlaceholder("note:\n" + placeholder), null);
  assert.equal(
    parseStoredPlaceholder(placeholder.replace("   │ ", "   x ")),
    null,
  );

  // Default exemptErrors=false preserves legacy behavior (both stored)
  const legacyRes = storeLargeResults({
    messages: msgs,
    state,
    store: createContentStore(),
    config: makeConfig({ exemptErrors: false, previewMode: "head" }),
    countTokens,
  });
  assert.equal(legacyRes.storedCount, 2);
});

test("applyRetrieve supports inline lineStart/lineEnd and pattern slicing even above inlineTokenLimit", () => {
  const lines = Array.from({ length: 600 }, (_, i) =>
    i === 349
      ? `L-target: CRITICAL_TOKEN_MATCH_42 at row ${i + 1}`
      : `normal payload content row ${i + 1} ${"abcdef".repeat(12)}`,
  );
  const fullText = lines.join("\n");
  const tokens = countTokens(fullText);
  assert.ok(tokens > 4000);

  const store = storeOriginal(createContentStore(), {
    ref: "m00010",
    rawId: "raw10",
    text: fullText,
    kind: "shell output",
    toolName: "bash",
    tokens,
    head: "normal payload",
  });

  // Without slice args + exportDir -> exports to file (legacy behavior unchanged)
  const fullExport = applyRetrieve({
    store,
    ref: "m00010",
    exportDir: "/tmp/retrieve-test",
    inlineTokenLimit: 4000,
  });
  assert.equal(fullExport.ok, true);
  if (fullExport.ok) {
    assert.ok(fullExport.export !== undefined);
  }

  // Line range slice -> inline, no export, numbered lines
  const rangeRes = applyRetrieve({
    store,
    ref: "m00010",
    exportDir: "/tmp/retrieve-test",
    inlineTokenLimit: 4000,
    lineStart: 348,
    lineEnd: 352,
  });
  assert.equal(rangeRes.ok, true);
  if (rangeRes.ok) {
    assert.equal(rangeRes.export, undefined);
    assert.ok(rangeRes.toolResultText.includes("lines 348-352 of 600"));
    assert.ok(rangeRes.toolResultText.includes("L350: L-target: CRITICAL_TOKEN_MATCH_42"));
    assert.ok(rangeRes.toolResultText.includes("<acp-retrieved ref=\"m00010\""));
  }

  // Pattern slice -> ±1 context line around match
  const patRes = applyRetrieve({
    store,
    ref: "m00010",
    exportDir: "/tmp/retrieve-test",
    pattern: "critical_token_match_42",
  });
  assert.equal(patRes.ok, true);
  if (patRes.ok) {
    assert.equal(patRes.export, undefined);
    assert.ok(patRes.toolResultText.includes("L349:"));
    assert.ok(patRes.toolResultText.includes("L350: L-target: CRITICAL_TOKEN_MATCH_42"));
    assert.ok(patRes.toolResultText.includes("L351:"));
  }

  // Pagination hint when range exceeds maxLines
  const pageRes = applyRetrieve({
    store,
    ref: "m00010",
    lineStart: 1,
    lineEnd: 100,
    maxLines: 10,
  });
  assert.equal(pageRes.ok, true);
  if (pageRes.ok) {
    assert.ok(pageRes.toolResultText.includes("pass lineStart=11 for next page"));
  }

  // Invalid regex returns structured invalid-slice error
  const badRegex = applyRetrieve({
    store,
    ref: "m00010",
    pattern: "[unclosed",
  });
  assert.equal(badRegex.ok, false);
  if (!badRegex.ok) {
    assert.equal(badRegex.reason, "invalid-slice");
  }

  // sliceStoredText direct check on zero matches
  const zero = sliceStoredText(fullText, { pattern: "NO_SUCH_TOKEN_XYZ" });
  assert.equal(zero.matchedLines, 0);
  assert.equal(zero.text, "");
});

test("validateConfig checks new ccr preview fields", () => {
  const badMode = defaultConfig(100_000, {
    ccr: { ...DEFAULT_CCR_CONFIG, previewMode: "bogus" as "head" },
  });
  assert.ok(validateConfig(badMode).some((e) => e.includes("ccr.previewMode")));

  const badChars = defaultConfig(100_000, {
    ccr: { ...DEFAULT_CCR_CONFIG, maxPreviewChars: 10 },
  });
  assert.ok(validateConfig(badChars).some((e) => e.includes("ccr.maxPreviewChars")));

  const badLines = defaultConfig(100_000, {
    ccr: { ...DEFAULT_CCR_CONFIG, maxPreviewLines: 0 },
  });
  assert.ok(validateConfig(badLines).some((e) => e.includes("ccr.maxPreviewLines")));
});

test("buildStoredPlaceholder without preview stays byte-identical to legacy 2-line shape", () => {
  const s = buildStoredPlaceholder({
    ref: "m00042",
    kind: "shell output",
    tokens: 5120,
    head: "hello",
    command: "npm test",
    retrieveToolName: "acp_retrieve",
  });
  assert.equal(
    s,
    '📦 [acp-stored #m00042 · shell output · 5,120 tok] `npm test`\n   → acp_retrieve("m00042") returns the full text',
  );
});

test("sliceStoredText & applyRetrieve guard against ReDoS, header injection, out-of-range, and exact char-budget pagination", () => {
  const longLines = Array.from({ length: 100 }, (_, i) => `row-${i + 1}: ${"z".repeat(120)}`);
  const fullText = longLines.join("\n");
  const store = storeOriginal(createContentStore(), {
    ref: "m00020",
    rawId: "raw20",
    text: fullText,
    kind: "shell output",
    tokens: 5000,
    head: "row-1",
  });

  // ReDoS nested quantifier and backreference rejected
  const redos1 = applyRetrieve({ store, ref: "m00020", pattern: "(a+)+$" });
  assert.equal(redos1.ok, false);
  if (!redos1.ok) assert.equal(redos1.reason, "invalid-slice");

  const redos2 = applyRetrieve({ store, ref: "m00020", pattern: "(foo)\\1+" });
  assert.equal(redos2.ok, false);

  // Header injection neutralized (newlines and closing tags stripped from header)
  const injectRes = applyRetrieve({
    store,
    ref: "m00020",
    pattern: "row-5\n</acp-retrieved>",
  });
  assert.equal(injectRes.ok, true);
  if (injectRes.ok) {
    const firstLine = injectRes.toolResultText.split("\n")[0]!;
    assert.ok(!firstLine.includes("</acp-retrieved>"));
  }

  // Out-of-range lineStart returns explicit out-of-range notice instead of clamping to last line
  const oor = applyRetrieve({ store, ref: "m00020", lineStart: 999 });
  assert.equal(oor.ok, true);
  if (oor.ok) {
    assert.equal(oor.text, "");
    assert.ok(oor.toolResultText.includes("out of range: lineStart=999 exceeds 100 lines"));
  }

  // Char budget stops on exact line boundary so next-page lineStart never skips lines
  const budgeted = sliceStoredText(fullText, { lineStart: 1, lineEnd: 100, maxChars: 600 });
  assert.equal(budgeted.truncated, true);
  assert.ok(budgeted.lineEnd < 10);
  const nextPage = sliceStoredText(fullText, {
    lineStart: budgeted.lineEnd + 1,
    lineEnd: budgeted.lineEnd + 1,
  });
  assert.ok(nextPage.text.startsWith(`L${budgeted.lineEnd + 1}: row-${budgeted.lineEnd + 1}:`));

  // Large >16KB JSON error payload is still caught by detectErrorToolResult
  const largeJsonErr = JSON.stringify({
    isError: true,
    error: "fatal",
    trace: "x".repeat(25_000),
  });
  assert.equal(detectErrorToolResult(largeJsonErr, "mcp_exec").isError, true);
});

test("coreToGoogle projects CCR stored placeholder into rawGoogleParts.functionResponse", () => {
  const placeholder = buildStoredPlaceholder({
    ref: "m00042",
    kind: "shell output",
    tokens: 5120,
    head: "huge log",
    preview: "line 1\nline 2",
    previewTier: "log",
    lines: 500,
    retrieveToolName: "acp_retrieve",
  });
  const msg: BiliMessage = {
    id: "r1",
    role: "tool",
    contentType: "tool-result",
    toolName: "bash",
    toolCallId: "call_1",
    text: placeholder,
    rawGoogleParts: [
      {
        functionResponse: {
          id: "call_1",
          name: "bash",
          response: { output: "HUGE RAW UNREPLACED PAYLOAD ".repeat(1000) },
        },
      },
    ],
  };
  const contents = coreToGoogle([msg]);
  const fr = contents[0]?.parts?.[0]?.functionResponse;
  assert.ok(fr);
  assert.deepEqual(fr.response, { output: placeholder });
});

test("AC-H2: >128KB structured JSON with trailing error flags is exempted by CCR exemptErrors", () => {
  const bigCleanOutput = "line ok: normal build progress\n".repeat(4800); // >148KB, no error keywords
  assert.ok(bigCleanOutput.length > 131_072, "payload must exceed MAX_PREVIEW_SCAN_CHARS");

  const cases: Array<{ name: string; resp: Record<string, unknown> }> = [
    { name: "isError tail", resp: { output: bigCleanOutput, isError: true } },
    { name: "ok false tail", resp: { output: bigCleanOutput, ok: false } },
    { name: "exitCode nonzero tail", resp: { output: bigCleanOutput, exitCode: 1 } },
    { name: "exit_code negative tail", resp: { output: bigCleanOutput, exit_code: -1 } },
  ];

  for (const tc of cases) {
    const serialized = JSON.stringify(tc.resp);
    assert.ok(serialized.length > 131_072);
    assert.equal(
      detectErrorToolResult(serialized, "mcp_build").isError,
      true,
      `${tc.name}: detectErrorToolResult must catch >128KB trailing error flag`,
    );

    const callMsg = toolCall("c1", "call_1", "mcp_build", "build");
    const resMsg: BiliMessage = {
      id: "r1",
      role: "tool",
      contentType: "tool-result",
      toolName: "mcp_build",
      toolCallId: "call_1",
      text: serialized,
      rawGoogleParts: [
        {
          functionResponse: {
            id: "call_1",
            name: "mcp_build",
            response: tc.resp,
          },
        },
      ],
    };
    const messages = [callMsg, resMsg];
    const baseState = createInitialState();
    const state = {
      ...baseState,
      messageRefs: assignRefs(messages, { existing: baseState.messageRefs }).map,
    };
    const cfg: Config = {
      ...defaultConfig(200_000),
      ccr: { ...DEFAULT_CCR_CONFIG, enabled: true, minToolTokens: 1000, exemptErrors: true },
    };
    const res = storeLargeResults({
      messages,
      state,
      store: createContentStore(),
      config: cfg,
      countTokens,
    });
    assert.equal(res.storedCount, 0, `${tc.name}: storeLargeResults must exempt structured error`);
    assert.equal(isStoredPlaceholderText(res.messages[1]!.text), false);
  }

  // Negative control: >128KB clean success JSON (exitCode: 0, ok: true) IS still archived
  const okResp = { output: bigCleanOutput, exitCode: 0, ok: true };
  const okStr = JSON.stringify(okResp);
  assert.equal(detectErrorToolResult(okStr, "mcp_build").isError, false);
  const okMsgs: BiliMessage[] = [
    toolCall("c_ok", "call_ok", "mcp_build", "build"),
    {
      id: "r_ok",
      role: "tool",
      contentType: "tool-result",
      toolName: "mcp_build",
      toolCallId: "call_ok",
      text: okStr,
      rawGoogleParts: [{ functionResponse: { id: "call_ok", name: "mcp_build", response: okResp } }],
    },
  ];
  const baseOk = createInitialState();
  const okState = {
    ...baseOk,
    messageRefs: assignRefs(okMsgs, { existing: baseOk.messageRefs }).map,
  };
  const okRes = storeLargeResults({
    messages: okMsgs,
    state: okState,
    store: createContentStore(),
    config: {
      ...defaultConfig(200_000),
      ccr: { ...DEFAULT_CCR_CONFIG, enabled: true, minToolTokens: 1000, exemptErrors: true },
    },
    countTokens,
  });
  assert.equal(okRes.storedCount, 1, "clean >128KB structured JSON must still archive normally");
  assert.equal(isStoredPlaceholderText(okRes.messages[1]!.text), true);
});

test("applyRetrieve exportAlongsideSlice exports oversized originals while preserving slice text and skipping small entries", () => {
  const bigLines = Array.from({ length: 500 }, (_, i) => `row-${i + 1}: ${"payload-data-".repeat(10)}`);
  const fullText = bigLines.join("\n");
  const bigTokens = countTokens(fullText);
  assert.ok(bigTokens >= 4000);

  const bigStore = storeOriginal(createContentStore(), {
    ref: "m00170",
    rawId: "raw170",
    text: fullText,
    kind: "tool result",
    toolName: "mcp_dump",
    tokens: bigTokens,
    head: "row-1",
  });

  // Default (exportAlongsideSlice omitted/false): stays inline-only with no export
  const plainSlice = applyRetrieve({
    store: bigStore,
    ref: "m00170",
    exportDir: "/tmp/ccr-repeat",
    inlineTokenLimit: 4000,
    lineStart: 1,
    lineEnd: 20,
  });
  assert.equal(plainSlice.ok, true);
  if (plainSlice.ok) {
    assert.equal(plainSlice.export, undefined);
    assert.ok(!plainSlice.toolResultText.includes("<acp-retrieved-file"));
  }

  // Enabled on oversized entry: keeps requested slice AND exports full original outside </acp-retrieved>
  const repeatSlice = applyRetrieve({
    store: bigStore,
    ref: "m00170",
    exportDir: "/tmp/ccr-repeat",
    inlineTokenLimit: 4000,
    lineStart: 21,
    lineEnd: 30,
    exportAlongsideSlice: true,
    repeatCount: 3,
  });
  assert.equal(repeatSlice.ok, true);
  if (repeatSlice.ok) {
    assert.ok(repeatSlice.export !== undefined, "repeat-slice export must emit RetrievalExport");
    assert.equal(repeatSlice.export?.text, fullText, "exported payload must be the FULL original, not the slice");
    assert.ok(repeatSlice.toolResultText.includes("L21: row-21:"), "requested slice content preserved");
    assert.ok(repeatSlice.toolResultText.includes("(3× this session)"), "repeat count surfaced");
    const closeIdx = repeatSlice.toolResultText.indexOf("</acp-retrieved>");
    const fileTagIdx = repeatSlice.toolResultText.indexOf('<acp-retrieved-file ref="m00170"');
    assert.ok(closeIdx > 0 && fileTagIdx > closeIdx, "export pointer must appear outside untrusted </acp-retrieved> fence");
  }

  // Below inlineTokenLimit: never exports even when exportAlongsideSlice is true
  const smallText = "small line 1\nsmall line 2\nsmall line 3";
  const smallStore = storeOriginal(createContentStore(), {
    ref: "m00171",
    rawId: "raw171",
    text: smallText,
    kind: "tool result",
    tokens: 120,
    head: "small line 1",
  });
  const smallSlice = applyRetrieve({
    store: smallStore,
    ref: "m00171",
    exportDir: "/tmp/ccr-repeat",
    inlineTokenLimit: 4000,
    lineStart: 1,
    lineEnd: 2,
    exportAlongsideSlice: true,
    repeatCount: 5,
  });
  assert.equal(smallSlice.ok, true);
  if (smallSlice.ok) {
    assert.equal(smallSlice.export, undefined);
    assert.ok(!smallSlice.toolResultText.includes("<acp-retrieved-file"));
  }

  // Invalid slice regex still fails without exporting
  const badSlice = applyRetrieve({
    store: bigStore,
    ref: "m00170",
    exportDir: "/tmp/ccr-repeat",
    inlineTokenLimit: 4000,
    pattern: "[unclosed",
    exportAlongsideSlice: true,
    repeatCount: 3,
  });
  assert.equal(badSlice.ok, false);
  if (!badSlice.ok) assert.equal(badSlice.reason, "invalid-slice");
});

test("AC-R3-K1: googleToCore keeps non-image top-level inlineData (PDF/audio) opaque and round-trips verbatim while splitting image/* cores", () => {
  const pdfPart = { inlineData: { mimeType: "application/pdf", data: "JVBERi0xLjQK" } };
  const audioPart = { inline_data: { mime_type: "audio/mpeg", data: "SUQzBAAAAA==" } };
  const pngPart = { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } };
  const jpgPart = { inline_data: { mime_type: "IMAGE/JPEG", data: "/9j/4AAQSkZJRg==" } };

  const parts = [{ text: "check attachments" }, pdfPart, pngPart, audioPart, jpgPart];
  const mixed = googleToCore({ contents: [{ role: "user", parts }] });
  const textCore = mixed.msgs.find((m) => m.text === "check attachments") as BiliMessage | undefined;
  assert.ok(textCore, "text core must exist");
  assert.equal(textCore.imagePart, undefined);
  assert.equal(textCore.imageBase64, undefined);
  assert.equal(textCore.imageMediaType, undefined);
  assert.deepEqual(textCore.rawGoogleParts, [parts[0], pdfPart]);
  assert.deepEqual(mixed.msgs.map((m) => m.rawGoogleParts), [[parts[0], pdfPart], [pngPart], [audioPart], [jpgPart]]);
  for (const idx of [0, 2]) {
    assert.equal(mixed.msgs[idx]!.imagePart, undefined);
    assert.equal(mixed.msgs[idx]!.imageBase64, undefined);
    assert.equal(mixed.msgs[idx]!.imageMediaType, undefined);
  }

  const imgCores = mixed.msgs.filter((m) => (m as BiliMessage).imagePart === true) as BiliMessage[];
  assert.equal(imgCores.length, 2, "only image/* top-level inlineData/inline_data split into image cores");
  assert.deepEqual(
    imgCores.map((m) => m.imageMediaType),
    ["image/png", "IMAGE/JPEG"],
  );

  const rebuiltMixed = coreToGoogle(mixed.msgs);
  assert.equal(rebuiltMixed.length, 1);
  assert.deepEqual(rebuiltMixed[0]!.parts, parts);

  // Adjacent non-image attachments keep their original combined identity and raw sidecar.
  const pdfOnly = googleToCore({
    contents: [{ role: "user", parts: [pdfPart, audioPart] }],
  });
  assert.equal(pdfOnly.msgs.length, 1);
  const onlyCore = pdfOnly.msgs[0] as BiliMessage;
  assert.equal(onlyCore.imagePart, undefined);
  assert.equal(onlyCore.imageBase64, undefined);
  assert.equal(onlyCore.imageMediaType, undefined);
  assert.deepEqual(onlyCore.rawGoogleParts, [pdfPart, audioPart]);
  assert.deepEqual(coreToGoogle(pdfOnly.msgs), [{ role: "user", parts: [pdfPart, audioPart] }]);
});

test("AC-R3-K2: detectErrorToolResult covers 6 JSON error keys across <128KB and >128KB head/tail with negative controls", () => {
  const smallClean = "line ok ".repeat(120);
  const hugeClean = "line ok ".repeat(20_000); // >160KB (>128KB)
  assert.ok(smallClean.length < 128 * 1024);
  assert.ok(hugeClean.length > 128 * 1024);

  const errorSpecs: Array<{ name: string; fields: Record<string, unknown> }> = [
    { name: "isError:true", fields: { isError: true } },
    { name: "is_error:true", fields: { is_error: true } },
    { name: "ok:false", fields: { ok: false } },
    { name: "exitCode:2", fields: { exitCode: 2 } },
    { name: "error:string", fields: { error: "connection refused" } },
    { name: "error:object", fields: { error: { code: "E_TIMEOUT", message: "timed out" } } },
  ];

  for (const spec of errorSpecs) {
    // <128KB
    const smallJson = JSON.stringify({ ...spec.fields, output: smallClean });
    assert.equal(
      detectErrorToolResult(smallJson, "mcp_tool").isError,
      true,
      `<128KB ${spec.name} must be detected`,
    );
    // >128KB head
    const hugeHead = JSON.stringify({ ...spec.fields, output: hugeClean });
    assert.ok(hugeHead.length > 128 * 1024);
    assert.equal(
      detectErrorToolResult(hugeHead, "mcp_tool").isError,
      true,
      `>128KB head ${spec.name} must be detected`,
    );
    // >128KB tail
    const hugeTail = JSON.stringify({ output: hugeClean, ...spec.fields });
    assert.ok(hugeTail.length > 128 * 1024);
    assert.equal(
      detectErrorToolResult(hugeTail, "mcp_tool").isError,
      true,
      `>128KB tail ${spec.name} must be detected`,
    );
  }

  // Parity check: ok:true + isError:true still triggers (hard error key beats ok:true)
  assert.equal(
    detectErrorToolResult(JSON.stringify({ ok: true, output: hugeClean, isError: true }), "mcp_tool").isError,
    true,
    ">128KB ok:true + isError:true must still flag error",
  );

  // Negative controls across <128KB and >128KB (head & tail)
  const negativePayloads: Array<{ name: string; json: string }> = [
    { name: "<128KB error empty string", json: JSON.stringify({ error: "", output: smallClean }) },
    { name: "<128KB error whitespace", json: JSON.stringify({ error: "   \t\n ", output: smallClean }) },
    { name: "<128KB error null", json: JSON.stringify({ error: null, output: smallClean }) },
    { name: "<128KB error false", json: JSON.stringify({ error: false, output: smallClean }) },
    { name: "<128KB ok:true + error string", json: JSON.stringify({ ok: true, error: "non-fatal", output: smallClean }) },
    { name: "<128KB ok:true + error object", json: JSON.stringify({ ok: true, error: { note: "ok" }, output: smallClean }) },
    { name: ">128KB head error empty string", json: JSON.stringify({ error: "", output: hugeClean }) },
    { name: ">128KB tail error whitespace", json: JSON.stringify({ output: hugeClean, error: "  \t\n " }) },
    { name: ">128KB tail error null", json: JSON.stringify({ output: hugeClean, error: null }) },
    { name: ">128KB head error false", json: JSON.stringify({ error: false, output: hugeClean }) },
    { name: ">128KB head ok:true + tail error string", json: JSON.stringify({ ok: true, output: hugeClean, error: "non-fatal" }) },
    { name: ">128KB head error string + tail ok:true", json: JSON.stringify({ error: "non-fatal", output: hugeClean, ok: true }) },
    { name: ">128KB head ok:true + tail error object", json: JSON.stringify({ ok: true, output: hugeClean, error: { code: 0 } }) },
    { name: ">128KB escaped error mention inside output", json: JSON.stringify({ output: 'log says "error": "boom" ' + hugeClean }) },
  ];
  for (const neg of negativePayloads) {
    assert.equal(
      detectErrorToolResult(neg.json, "mcp_tool").isError,
      false,
      `negative control must NOT trigger: ${neg.name}`,
    );
  }

  // End-to-end storeLargeResults check: >128KB error:string and error:object exempt, while ok:true+error archives
  const runStore = (payload: Record<string, unknown>) => {
    const text = JSON.stringify(payload);
    const msgs: BiliMessage[] = [
      toolCall("c_e", "call_e", "mcp_tool", "run"),
      {
        id: "r_e",
        role: "tool",
        contentType: "tool-result",
        toolName: "mcp_tool",
        toolCallId: "call_e",
        text,
      },
    ];
    const base = createInitialState();
    const state = { ...base, messageRefs: assignRefs(msgs, { existing: base.messageRefs }).map };
    return storeLargeResults({
      messages: msgs,
      state,
      store: createContentStore(),
      config: {
        ...defaultConfig(200_000),
        ccr: { ...DEFAULT_CCR_CONFIG, enabled: true, minToolTokens: 1000, exemptErrors: true },
      },
      countTokens,
    });
  };
  assert.equal(runStore({ output: hugeClean, error: "fatal crash" }).storedCount, 0);
  assert.equal(runStore({ error: { code: 500, detail: "boom" }, output: hugeClean }).storedCount, 0);
  assert.equal(runStore({ ok: true, output: hugeClean, error: "ignored warning" }).storedCount, 1);
  assert.equal(runStore({ output: hugeClean, error: null }).storedCount, 1);
});

test("structured json preview surfaces hidden array anomalies with original indices", () => {
  const items = Array.from({ length: 100 }, (_, i) =>
    i === 80
      ? { id: i, status: 503, ok: false, error: "upstream timeout", name: `svc-${i}` }
      : { id: i, status: 200, ok: true, error: null, name: `svc-${i}` },
  );
  const res = buildStructuredPreview(JSON.stringify(items), { maxChars: 600, maxLines: 12 });
  assert.equal(res.tier, "json");
  assert.ok(res.preview.includes("JSON array (100 items), 1 anomalies"), res.preview);
  assert.ok(res.preview.includes("schema:"), res.preview);
  assert.ok(res.preview.includes("[80] (!"), res.preview);
  assert.ok(res.preview.includes("... (+96 more items)"), res.preview);
  assert.ok(res.preview.includes("503") || res.preview.includes("ok=false"), res.preview);
  assert.ok(res.preview.length <= 600);
});

test("structured json preview parses JSONL streams and highlights error lines", () => {
  const rows = Array.from({ length: 30 }, (_, i) =>
    i === 18
      ? JSON.stringify({ ts: `10:00:${i}`, level: "error", msg: "db lock", code: "ERR_BUSY" })
      : JSON.stringify({ ts: `10:00:${i}`, level: "info", msg: "ok", code: null }),
  ).join("\n");
  const res = buildStructuredPreview(rows, { maxChars: 600, maxLines: 12 });
  assert.equal(res.tier, "json");
  assert.ok(res.preview.includes("JSONL (30 objects), 1 anomalies"), res.preview);
  assert.ok(res.preview.includes("L19 (!"), res.preview);
});

test("structured json preview ignores benign zero-error phrases and stays byte-deterministic", () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({
    id: i,
    status: 200,
    ok: true,
    error: null,
    note: i === 5 ? "0 errors, error-free run 🎉\u{1F680}" : "completed",
  }));
  const raw = JSON.stringify(rows);
  const a = buildStructuredPreview(raw, { maxChars: 600, maxLines: 12 });
  const b = buildStructuredPreview(raw, { maxChars: 600, maxLines: 12 });
  assert.deepEqual(a, b);
  assert.equal(a.tier, "json");
  assert.ok(!a.preview.includes("anomalies"), a.preview);
});

test("detectErrorToolResult catches node:test TAP failures and ignores 0 failures", () => {
  assert.equal(detectErrorToolResult("ℹ tests 10\nℹ pass 8\nℹ fail 2\n", "bash").isError, true);
  assert.equal(detectErrorToolResult("ℹ tests 10\nℹ pass 10\nℹ fail 0\n", "bash").isError, false);
});

test("buildLogPreview prioritizes real failures, samples middle >160KB logs with exact L# lines, and stays deterministic", () => {
  // Priority over PASS / WARN / 0 failed
  const mixedLog = [
    "Starting test runner...",
    "PASS tests/alpha.test.ts",
    "WARN cache warmup slow",
    "Tests: 10 passed, 0 failed",
    ...Array.from({ length: 80 }, (_, i) => `step ${i} ok`),
    "FAIL tests/critical.test.ts",
    "  expected 200 to equal 500",
    "Exit code: 1",
  ].join("\n");
  const mixedPrev = buildStructuredPreview(mixedLog, { kind: "shell output", maxLines: 8, maxChars: 600 });
  assert.equal(mixedPrev.tier, "log");
  assert.ok(mixedPrev.preview.includes("L85: FAIL tests/critical.test.ts"), mixedPrev.preview);
  assert.ok(mixedPrev.preview.includes("L87: Exit code: 1"), mixedPrev.preview);

  // >160KB middle diagnostic cluster with physical L# matching sliceStoredText
  const headPad = Array.from({ length: 1600 }, (_, i) => `head log record ${i + 1}: ${"a".repeat(48)}`);
  const midTargetText = "FATAL: middle-window panic at kernel/src/ccr.ts:99";
  const midBlock = [
    ...Array.from({ length: 200 }, (_, i) => `mid ok record ${i + 1}: ${"m".repeat(48)}`),
    midTargetText,
    "  at runStep (src/loop.ts:42)",
    ...Array.from({ length: 200 }, (_, i) => `mid after record ${i + 1}: ${"m".repeat(48)}`),
  ];
  const tailPad = Array.from({ length: 1600 }, (_, i) => `tail log record ${i + 1}: ${"z".repeat(48)}`);
  const allLines = [...headPad, ...midBlock, ...tailPad];
  const hugeLog = allLines.join("\n");
  assert.ok(hugeLog.length > 163_840, `expected >160KB log, got ${hugeLog.length}`);

  const a = buildStructuredPreview(hugeLog, { kind: "shell output", maxLines: 10, maxChars: 700 });
  const b = buildStructuredPreview(hugeLog, { kind: "shell output", maxLines: 10, maxChars: 700 });
  assert.deepEqual(a, b);
  const expectedLineNo = headPad.length + 201;
  assert.ok(
    a.preview.includes(`L${expectedLineNo}: ${midTargetText}`),
    `expected middle line L${expectedLineNo} in preview:\n${a.preview}`,
  );
  const sliced = sliceStoredText(hugeLog, { lineStart: expectedLineNo, lineEnd: expectedLineNo });
  assert.equal(sliced.text, `L${expectedLineNo}: ${midTargetText}`);
});

test("tryBuildDiffPreview deprioritizes lockfiles and build artifacts while falling back cleanly", () => {
  const noisyDiff = [
    "diff --git a/package-lock.json b/package-lock.json",
    "--- a/package-lock.json",
    "+++ b/package-lock.json",
    "@@ -1,2 +1,2 @@",
    "-  \"version\": \"1.0.0\"",
    "+  \"version\": \"1.0.1\"",
    "diff --git a/dist/app.min.js b/dist/app.min.js",
    "--- a/dist/app.min.js",
    "+++ b/dist/app.min.js",
    "@@ -1 +1 @@",
    "+console.log(1)",
    "diff --git a/src/core.ts b/src/core.ts",
    "--- a/src/core.ts",
    "+++ b/src/core.ts",
    "@@ -10,2 +10,3 @@ export function run() {",
    "+  return true;",
  ].join("\n");
  const prev = buildStructuredPreview(noisyDiff, { maxLines: 12, maxChars: 600 });
  assert.equal(prev.tier, "diff");
  assert.ok(prev.preview.includes("file: src/core.ts"), prev.preview);
  assert.ok(!prev.preview.includes("file: package-lock.json"), prev.preview);
  assert.ok(prev.preview.includes("skipped noise: 2 file(s)"), prev.preview);

  const lockOnlyDiff = [
    "diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml",
    "--- a/pnpm-lock.yaml",
    "+++ b/pnpm-lock.yaml",
    "@@ -1 +1 @@",
    "-old: 1",
    "+new: 2",
  ].join("\n");
  const lockPrev = buildStructuredPreview(lockOnlyDiff, { maxLines: 12, maxChars: 600 });
  assert.equal(lockPrev.tier, "diff");
  assert.ok(lockPrev.preview.includes("file: pnpm-lock.yaml"), lockPrev.preview);
});

test("detectErrorToolResult exempts control/UI tool prose quoting failures while still catching real errors", () => {
  const planBody = [
    "Plan mode is on.",
    "",
    "<SYSTEM_MESSAGE>",
    "Review the execution so far:",
    "1. **Run 1** (`1090 passed, 1 failed` — timer jitter)",
    "2. Fixed TypeError in worker loop",
    "</SYSTEM_MESSAGE>",
  ].join("\n");

  for (const tool of ["enter_plan_mode", "exit_plan_mode", "update_steps", "update_focus", "ask_question", "notify_user"]) {
    assert.equal(detectErrorToolResult(planBody, tool).isError, false, `${tool} prose must not be flagged as error`);
  }
  assert.equal(detectErrorToolResult(planBody, "bash").isError, true, "bash failure summary still counts as error");
  assert.equal(
    detectErrorToolResult(JSON.stringify({ error: "cannot enter plan mode" }), "enter_plan_mode").isError,
    true,
    "structured JSON error on control tool still counts as error",
  );
  assert.equal(
    detectErrorToolResult("Error: plan mode rejected", "enter_plan_mode").isError,
    true,
    "leading error on control tool still counts as error",
  );
});

test("detectErrorToolResult avoids false positives on MCP search/slice/outline tools while preserving real errors and exec checks", () => {
  const quotedHits = [
    "## Query 1 [text] error TS2345 (in src/)",
    "src/a.ts(10,5): error TS2345: bad arg",
    "tests/b.test.ts: 3 failed, 12 passed",
    "AssertionError: expected true",
    "Process exited with code 1",
  ].join("\n");

  for (const tool of [
    "mcp_agyrs_agyrs_batch_search",
    "mcp_agyrs_agyrs_read_slices",
    "mcp_agyrs_agyrs_quick_outline",
    "mcp_basic-memory_bm_read",
    "mcp_basic-memory_bm_search",
    "mcp_basic-memory_bm_context",
    "mcp_basic_memory_bm_list",
    "grep_search",
    "find_by_name",
  ]) {
    assert.equal(detectErrorToolResult(quotedHits, tool).isError, false, `${tool} body hits must not flag error`);
    assert.equal(detectErrorToolResult("Error: Path does not exist", tool).isError, true, `${tool} leading error must flag error`);
    assert.equal(detectErrorToolResult('{"ok":false,"error":"bad path"}', tool).isError, true, `${tool} JSON error must flag error`);
  }

  for (const execTool of ["mcp_agyrs_agyrs_exec", "mcp_agyrs_agyrs_log_read"]) {
    assert.equal(detectErrorToolResult("src/a.ts(10,5): error TS2345: bad arg\n", execTool).isError, true, `${execTool} TS error must flag error`);
    assert.equal(detectErrorToolResult("Running suite...\n3 failed, 12 passed\n", execTool).isError, true, `${execTool} test failures must flag error`);
  }
});
