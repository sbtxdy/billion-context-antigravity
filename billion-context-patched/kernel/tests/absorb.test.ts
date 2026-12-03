import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyAbsorb,
  appendAbsorbPrompts,
  buildAbsorbPrompt,
  buildAbsorbSystemPrompt,
  estimateAbsorbTargetTokens,
  estimateMessageMediaTokens,
  formatAbsorbedSummary,
  hideAbsorbedMessages,
  isAbsorbCandidate,
  parseAbsorbInput,
  DEFAULT_ABSORB_CONFIG,
  ABSORB_PROMPT_MARKER,
  ABSORBED_SUMMARY_PREFIX,
} from "../src/absorb.js";
import { hasMediaPayload } from "../src/protected.js";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { defaultConfig, validateConfig } from "../src/config.js";
import { assignRefs, refForRaw } from "../src/refs.js";
import { isRenderedSummaryMessage } from "../src/prune.js";
import { createContentStore } from "../src/content-store.js";
import {
  buildStoredPlaceholder,
  DEFAULT_CCR_CONFIG,
  isStoredPlaceholderText,
} from "../src/ccr.js";
import { coreToGoogle, type BiliMessage } from "../src/wire/google.js";
import type { CompressionState, Config, CoreMessage } from "../src/types.js";

const countTokens = (text: string) => Math.ceil(text.length / 4);

function bigResult(id: string, callId: string, toolName = "read"): CoreMessage {
  return {
    id,
    role: "tool",
    contentType: "tool-result",
    toolName,
    toolCallId: callId,
    text: "x".repeat(4800),
  };
}

function smallResult(
  id: string,
  callId: string,
  toolName = "read",
): CoreMessage {
  return {
    id,
    role: "tool",
    contentType: "tool-result",
    toolName,
    toolCallId: callId,
    text: "ok",
  };
}

function toolCall(id: string, callId: string, toolName = "read"): CoreMessage {
  return {
    id,
    role: "assistant",
    contentType: "tool-call",
    toolName,
    toolCallId: callId,
    text: `args-${callId}`,
  };
}

function session(): CoreMessage[] {
  return [
    { id: "u1", role: "user", contentType: "text", text: "run the build" },
    toolCall("c1", "call1"),
    bigResult("r1", "call1"),
    toolCall("c2", "call2", "bash"),
    smallResult("r2", "call2", "bash"),
  ];
}

// mediaOnly is pinned false here on purpose: these tests exercise the absorb
// MECHANISM (prompting/hiding/stats/skip rules) in isolation over text results.
// The #3402 media-scope gate (default true) is covered by dedicated tests at
// the bottom of this file — mixing it in would make every fixture need a payload.
function absorbConfig(
  overrides: Partial<Config["absorb"]> = {},
): Config["absorb"] {
  return {
    enabled: true,
    toolName: "absorb",
    minToolTokens: 1000,
    contextThresholdPct: 0,
    excludeTools: [],
    mediaOnly: false,
    ...overrides,
  };
}

function mediaResult(id: string, callId: string, toolName = "screenshot"): CoreMessage {
  return Object.assign(smallResult(id, callId, toolName), {
    imageBase64: "iVBORw0KGgoAAAANSUhEUg==",
  });
}

function stateWithRefs(messages: CoreMessage[]): CompressionState {
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;
  return state;
}

test("appendAbsorbPrompts: disabled config is a no-op", () => {
  const messages = session();
  const state = stateWithRefs(messages);
  const config = defaultConfig(200000);
  const result = appendAbsorbPrompts(
    messages,
    state,
    config,
    5000,
    countTokens,
  );
  assert.equal(result.promptedCount, 0);
  assert.equal(result.messages, messages);
});

test("appendAbsorbPrompts: appends prompt to large un-absorbed tool result, citing its ref", () => {
  const messages = session();
  const state = stateWithRefs(messages);
  const config = defaultConfig(200000, { absorb: absorbConfig() });
  const result = appendAbsorbPrompts(
    messages,
    state,
    config,
    5000,
    countTokens,
  );
  assert.equal(result.promptedCount, 1);
  const r1 = result.messages.find((m) => m.id === "r1")!;
  assert.ok(r1.text!.includes(ABSORB_PROMPT_MARKER));
  const ref = refForRaw(state.messageRefs, "r1")!;
  assert.ok(r1.text!.includes(`ref: "${ref}"`));
  assert.ok(r1.text!.startsWith("x".repeat(10)));
  const r2 = result.messages.find((m) => m.id === "r2")!;
  assert.ok(!r2.text!.includes(ABSORB_PROMPT_MARKER));
});

test("appendAbsorbPrompts: skips ACP tools, protected tools, and excluded tools", () => {
  const messages: CoreMessage[] = [
    toolCall("c1", "call1", "read"),
    bigResult("r1", "call1", "read"),
    toolCall("c2", "call2", "search_context"),
    bigResult("r2", "call2", "search_context"),
    toolCall("c3", "call3", "grep"),
    bigResult("r3", "call3", "grep"),
    toolCall("c4", "call4", "absorb"),
    bigResult("r4", "call4", "absorb"),
  ];
  const state = stateWithRefs(messages);
  const config = defaultConfig(200000, {
    absorb: absorbConfig({ excludeTools: ["gr*"] }),
    protectedTools: ["read"],
  });
  const result = appendAbsorbPrompts(
    messages,
    state,
    config,
    5000,
    countTokens,
  );
  assert.equal(result.promptedCount, 0);
  assert.ok(!isAbsorbCandidate(messages[1]!, config));
  assert.ok(!isAbsorbCandidate(messages[3]!, config));
  assert.ok(!isAbsorbCandidate(messages[5]!, config));
  assert.ok(!isAbsorbCandidate(messages[7]!, config));
});

test("appendAbsorbPrompts: respects the context-usage gate", () => {
  const messages = session();
  const state = stateWithRefs(messages);
  const config = defaultConfig(10000, {
    absorb: absorbConfig({ contextThresholdPct: 0.5 }),
  });
  const below = appendAbsorbPrompts(messages, state, config, 4000, countTokens);
  assert.equal(below.promptedCount, 0);
  const at = appendAbsorbPrompts(messages, state, config, 5000, countTokens);
  assert.equal(at.promptedCount, 1);
});

test("appendAbsorbPrompts: never double-appends (idempotent marker check)", () => {
  const messages = session();
  const state = stateWithRefs(messages);
  const config = defaultConfig(200000, { absorb: absorbConfig() });
  const once = appendAbsorbPrompts(messages, state, config, 5000, countTokens);
  const twice = appendAbsorbPrompts(
    once.messages,
    state,
    config,
    5000,
    countTokens,
  );
  assert.equal(twice.promptedCount, 0);
  const r1 = twice.messages.find((m) => m.id === "r1")!;
  assert.equal(r1.text!.split(ABSORB_PROMPT_MARKER).length - 1, 1);
});

test("applyAbsorb: happy path records the pair and updates stats", () => {
  const messages = session();
  const state = stateWithRefs(messages);
  const config = defaultConfig(200000, { absorb: absorbConfig() });
  const ref = refForRaw(state.messageRefs, "r1")!;
  const outcome = applyAbsorb({
    ref,
    summary: "build ok, 45 tests",
    absorbCallId: "abs-call-1",
    messages,
    state,
    config,
  });
  assert.ok(outcome.ok, outcome.resultText);
  assert.equal(outcome.state.absorbed!.length, 1);
  const record = outcome.state.absorbed![0]!;
  assert.equal(record.toolCallId, "call1");
  assert.equal(record.callMessageId, "c1");
  assert.equal(record.resultMessageId, "r1");
  assert.equal(record.absorbCallId, "abs-call-1");
  assert.ok(record.tokensReclaimed >= 1000);
  assert.equal(outcome.state.stats.absorbedTokens, record.tokensReclaimed);
});

test("applyAbsorb: rejects empty summary, unknown ref, non-tool-result, ACP tool, protected tool", () => {
  const messages: CoreMessage[] = [
    { id: "u1", role: "user", contentType: "text", text: "hi" },
    toolCall("c1", "call1", "read"),
    bigResult("r1", "call1", "read"),
    toolCall("c2", "call2", "search_context"),
    bigResult("r2", "call2", "search_context"),
    toolCall("c3", "call3", "todo"),
    bigResult("r3", "call3", "todo"),
  ];
  const state = stateWithRefs(messages);
  const config = defaultConfig(200000, {
    absorb: absorbConfig(),
    protectedTools: ["todo"],
  });
  const refUser = refForRaw(state.messageRefs, "u1")!;
  const refAcp = refForRaw(state.messageRefs, "r2")!;
  const refProtected = refForRaw(state.messageRefs, "r3")!;

  const empty = applyAbsorb({
    ref: refUser,
    summary: "  ",
    messages,
    state,
    config,
  });
  assert.equal(empty.ok, false);

  const unknown = applyAbsorb({
    ref: "m99999",
    summary: "s",
    messages,
    state,
    config,
  });
  assert.equal(unknown.ok, false);
  assert.ok(unknown.resultText.includes("does not exist"));

  const notToolResult = applyAbsorb({
    ref: refUser,
    summary: "s",
    messages,
    state,
    config,
  });
  assert.equal(notToolResult.ok, false);
  assert.ok(notToolResult.resultText.includes("not a tool result"));

  const acp = applyAbsorb({
    ref: refAcp,
    summary: "s",
    messages,
    state,
    config,
  });
  assert.equal(acp.ok, false);
  assert.ok(acp.resultText.includes("ACP-managed"));

  const protectedTool = applyAbsorb({
    ref: refProtected,
    summary: "s",
    messages,
    state,
    config,
  });
  assert.equal(protectedTool.ok, false);
  assert.ok(protectedTool.resultText.includes("protected"));
});

test("applyAbsorb: second absorb of the same target is idempotent", () => {
  const messages = session();
  const state = stateWithRefs(messages);
  const config = defaultConfig(200000, { absorb: absorbConfig() });
  const ref = refForRaw(state.messageRefs, "r1")!;
  const first = applyAbsorb({ ref, summary: "s1", messages, state, config });
  assert.ok(first.ok);
  const second = applyAbsorb({
    ref,
    summary: "s2",
    messages,
    state: first.state,
    config,
  });
  assert.ok(second.ok);
  assert.ok(second.resultText.includes("already absorbed"));
  assert.equal(second.state.absorbed!.length, 1);
  assert.equal(
    second.state.stats.absorbedTokens,
    first.state.stats.absorbedTokens,
  );
});

test("applyAbsorb: warns when the summary is not smaller than the original", () => {
  const messages = session();
  const state = stateWithRefs(messages);
  const config = defaultConfig(200000, { absorb: absorbConfig() });
  const ref = refForRaw(state.messageRefs, "r1")!;
  const outcome = applyAbsorb({
    ref,
    summary: "y".repeat(messages[2]!.text!.length),
    messages,
    state,
    config,
  });
  assert.ok(outcome.ok);
  assert.ok(outcome.resultText.includes("distill harder"));
});

test("hideAbsorbedMessages: drops both halves of the recorded pair only", () => {
  const messages = session();
  const state = stateWithRefs(messages);
  const config = defaultConfig(200000, { absorb: absorbConfig() });
  const ref = refForRaw(state.messageRefs, "r1")!;
  const absorbed = applyAbsorb({
    ref,
    summary: "s",
    messages,
    state,
    config,
  }).state;
  const visible = hideAbsorbedMessages(messages, absorbed);
  assert.deepEqual(
    visible.map((m) => m.id),
    ["u1", "c2", "r2"],
  );
});

test("full processTurn: prompt appears, then pair is hidden after absorb while the absorb call survives", () => {
  const core = createCore({ countTokens });
  const config = defaultConfig(10000, { absorb: absorbConfig() });
  let state = createInitialState();
  let messages: CoreMessage[] = [
    { id: "u1", role: "user", contentType: "text", text: "read the file" },
    toolCall("c1", "call1", "read"),
    bigResult("r1", "call1", "read"),
  ];

  const turn1 = core.processTurn({ messages, state, config, tokenCount: 3000 });
  state = turn1.state;
  const prompted = turn1.messages.find((m) => m.id === "r1")!;
  assert.ok(prompted.text!.includes(ABSORB_PROMPT_MARKER));
  const ref = refForRaw(state.messageRefs, "r1")!;

  messages = [
    ...messages,
    toolCall("c2", "call2", "absorb"),
    {
      id: "r2",
      role: "tool",
      contentType: "tool-result",
      toolName: "absorb",
      toolCallId: "call2",
      text: "absorbed m00003",
    },
  ];
  const outcome = applyAbsorb({
    ref,
    summary: "file defines foo(a,b) at src/foo.ts:12",
    absorbCallId: "call2",
    messages,
    state,
    config,
  });
  assert.ok(outcome.ok);
  state = outcome.state;

  const turn2 = core.processTurn({ messages, state, config, tokenCount: 3200 });
  const ids = turn2.messages.map((m) => m.id);
  assert.ok(!ids.includes("c1"), "original tool-call hidden");
  assert.ok(!ids.includes("r1"), "original tool-result hidden");
  assert.ok(ids.includes("c2"), "absorb call kept");
  assert.ok(ids.includes("r2"), "absorb result kept");
  assert.ok(
    !turn2.messages
      .find((m) => m.id === "r2")!
      .text!.includes(ABSORB_PROMPT_MARKER),
  );
  for (const m of turn2.messages) {
    if (m.contentType === "tool-result" && m.toolName !== "absorb") {
      assert.ok(!m.text!.includes(ABSORB_PROMPT_MARKER), "no prompts remain");
    }
  }
  assert.equal(turn2.messages.filter(isRenderedSummaryMessage).length, 0);
});

test("absorbed records survive applyCompression cloning", () => {
  const core = createCore({ countTokens });
  const messages: CoreMessage[] = [
    { id: "u1", role: "user", contentType: "text", text: "go" },
    toolCall("c1", "call1", "read"),
    bigResult("r1", "call1", "read"),
    { id: "u2", role: "user", contentType: "text", text: "done" },
  ];
  let state = createInitialState();
  state = core.processTurn({
    messages,
    state,
    config: defaultConfig(200000),
    tokenCount: 100,
  }).state;
  const config = defaultConfig(200000, {
    absorb: absorbConfig(),
    compress: {
      minCompressRange: 0,
      maxSummaryLength: 20000,
      minSummaryLength: 0,
    },
  });
  const ref = refForRaw(state.messageRefs, "r1")!;
  state = applyAbsorb({ ref, summary: "s", messages, state, config }).state;
  const applied = core.applyCompression({
    ranges: [
      { startRef: "m00001", endRef: "m00002", summary: "sum of the range" },
    ],
    messages,
    state,
    config,
  });
  assert.equal(applied.result.blocksCreated, 1);
  assert.equal(applied.state.absorbed!.length, 1);
  assert.equal(applied.state.stats.absorbedTokens, state.stats.absorbedTokens);
});

test("parseAbsorbInput: object, aliases, JSON string, and rejects malformed", () => {
  const warns: string[] = [];
  const plain = parseAbsorbInput(
    { ref: "m00003", summary: "s" },
    "call9",
    (w) => warns.push(w),
  );
  assert.deepEqual(plain, {
    ref: "m00003",
    summary: "s",
    absorbCallId: "call9",
  });

  const aliased = parseAbsorbInput({ of: "m00004", content: "s2" });
  assert.deepEqual(aliased, { ref: "m00004", summary: "s2" });

  const jsonString = parseAbsorbInput('{"messageId":"m00005","summary":"s3"}');
  assert.deepEqual(jsonString, { ref: "m00005", summary: "s3" });

  assert.equal(parseAbsorbInput("not json"), null);
  assert.equal(parseAbsorbInput({ ref: 1, summary: "s" }), null);
  assert.equal(parseAbsorbInput(null), null);
  assert.ok(
    warns.length === 0 ||
      warns.every((w) => w.startsWith("[acp-absorb-input]")),
  );
});

test("buildAbsorbPrompt and buildAbsorbSystemPrompt carry the tool name and marker", () => {
  const prompt = buildAbsorbPrompt("m00007", 1234, "acp_absorb");
  assert.ok(prompt.includes(ABSORB_PROMPT_MARKER));
  assert.ok(prompt.includes('ref: "m00007"'));
  assert.ok(prompt.includes("acp_absorb"));
  assert.ok(prompt.includes("~1.2K tokens"));
  const system = buildAbsorbSystemPrompt("acp_absorb");
  assert.ok(system.includes("acp_absorb"));
  assert.ok(system.includes(ABSORB_PROMPT_MARKER));
});

test("absorb config validation reports range errors", () => {
  const config = defaultConfig(200000, {
    absorb: absorbConfig({ minToolTokens: -5, contextThresholdPct: 1.5 }),
  });
  const errors = validateConfig(config);
  assert.ok(
    errors.some((e) => e.includes("absorb.minToolTokens")),
    "expected minToolTokens error",
  );
  assert.ok(errors.some((e) => e.includes("absorb.contextThresholdPct")));
});

// --- #3402 media-scope gate (revival of absorb, scoped to image-bearing results) ---

test("isAbsorbCandidate: mediaOnly gates on hasMediaPayload", () => {
  const textRes = bigResult("r1", "call1");
  const mediaRes = mediaResult("r2", "call2");
  const on = defaultConfig(200000, { absorb: absorbConfig({ mediaOnly: true }) });
  const off = defaultConfig(200000, { absorb: absorbConfig({ mediaOnly: false }) });
  assert.equal(isAbsorbCandidate(textRes, on), false, "mediaOnly on + no media → not a candidate");
  assert.equal(isAbsorbCandidate(mediaRes, on), true, "mediaOnly on + media → candidate");
  assert.equal(isAbsorbCandidate(textRes, off), true, "mediaOnly off + no media → candidate (old behavior)");
  assert.equal(isAbsorbCandidate(mediaRes, off), true, "mediaOnly off + media → candidate");
});

test("appendAbsorbPrompts: mediaOnly marks image results (even small) and skips text results", () => {
  const build = (): CoreMessage[] => [
    toolCall("c1", "call1", "read"),
    bigResult("r1", "call1", "read"),
    toolCall("c2", "call2", "screenshot"),
    mediaResult("r2", "call2", "screenshot"),
    toolCall("c3", "call3", "echo"),
    smallResult("r3", "call3", "echo"),
  ];
  const onMsgs = build();
  const onState = stateWithRefs(onMsgs);
  const onCfg = defaultConfig(200000, { absorb: absorbConfig({ mediaOnly: true }) });
  const onRes = appendAbsorbPrompts(onMsgs, onState, onCfg, 5000, countTokens);
  assert.ok(!onRes.messages.find((m) => m.id === "r1")!.text!.includes(ABSORB_PROMPT_MARKER), "text-only result NOT marked under mediaOnly");
  assert.ok(onRes.messages.find((m) => m.id === "r2")!.text!.includes(ABSORB_PROMPT_MARKER), "small image result IS marked (exempt from minToolTokens)");
  assert.ok(!onRes.messages.find((m) => m.id === "r3")!.text!.includes(ABSORB_PROMPT_MARKER), "tiny plain-text result stays unmarked under mediaOnly");
  assert.equal(onRes.promptedCount, 1);

  const offMsgs = build();
  const offState = stateWithRefs(offMsgs);
  const offCfg = defaultConfig(200000, { absorb: absorbConfig({ mediaOnly: false }) });
  const offRes = appendAbsorbPrompts(offMsgs, offState, offCfg, 5000, countTokens);
  assert.ok(offRes.messages.find((m) => m.id === "r1")!.text!.includes(ABSORB_PROMPT_MARKER), "mediaOnly:false marks large text result");
  assert.ok(offRes.messages.find((m) => m.id === "r2")!.text!.includes(ABSORB_PROMPT_MARKER), "AC-R3-K2: mediaOnly:false still exempts short-text media result from minToolTokens");
  assert.ok(!offRes.messages.find((m) => m.id === "r3")!.text!.includes(ABSORB_PROMPT_MARKER), "tiny plain-text result below minToolTokens stays unmarked");
  assert.equal(offRes.promptedCount, 2);
});

test("applyAbsorb: mediaOnly rejects a non-media target (mirror of screening)", () => {
  const messages: CoreMessage[] = [
    toolCall("c1", "call1", "read"),
    bigResult("r1", "call1", "read"),
    toolCall("c2", "call2", "screenshot"),
    mediaResult("r2", "call2", "screenshot"),
  ];
  const state = stateWithRefs(messages);
  const cfg = defaultConfig(200000, { absorb: absorbConfig({ mediaOnly: true }) });
  const refused = applyAbsorb({ ref: refForRaw(state.messageRefs, "r1")!, summary: "s", messages, state, config: cfg });
  assert.equal(refused.ok, false);
  assert.ok(refused.resultText.includes("no media payload"));
  const accepted = applyAbsorb({ ref: refForRaw(state.messageRefs, "r2")!, summary: "s", messages, state, config: cfg });
  assert.ok(accepted.ok, accepted.resultText);
  assert.equal(accepted.state.absorbed!.length, 1);
});

test("kernel ships mediaOnly neutral; the media-scoped default is host policy", () => {
  // The engine exposes the capability with a neutral default (unset → legacy
  // full-text when enabled) so engine goldens stay untouched; bili's product
  // stance (media-scoped by default, #3402) is applied one layer up in
  // resolveAbsorbSettings — pinned in tests/absorb.test.ts ("maps settings
  // absorb onto kernel AbsorbConfig").
  assert.equal(defaultConfig(100000).absorb?.mediaOnly, undefined);
  assert.equal(DEFAULT_ABSORB_CONFIG.mediaOnly, undefined);
});

test("AC-2: hideAbsorbedMessages(inline-summary) keeps tool-call intact, retains summary in place, and strips Google/image media sidecars idempotently", () => {
  const googleMediaMsg = Object.assign(
    smallResult("r-img", "call_img", "read_file"),
    {
      text: "Created At: 2026-12-03\nShowing image preview-inline-light.png",
      imageBase64: "A".repeat(4000),
      imageMediaType: "image/png",
      rawGoogleParts: [
        {
          functionResponse: {
            id: "call_img",
            name: "read_file",
            response: {
              output: "Created At: 2026-12-03\nShowing image preview-inline-light.png",
            },
            parts: [
              {
                inlineData: {
                  mimeType: "image/png",
                  data: "A".repeat(4000),
                },
              },
            ],
          },
          thoughtSignature: "sig_resp_keep",
        },
      ],
    },
  );
  const messages: CoreMessage[] = [
    { id: "u1", role: "user", contentType: "text", text: "audit the card preview" },
    toolCall("c-img", "call_img", "read_file"),
    googleMediaMsg,
    toolCall("c-txt", "call_txt", "read_file"),
    smallResult("r-txt", "call_txt", "read_file"),
  ];
  const state = stateWithRefs(messages);
  const ref = refForRaw(state.messageRefs, "r-img")!;
  const cfg = defaultConfig(200000, {
    absorb: absorbConfig({ mediaOnly: true, viewMode: "inline-summary" }),
  });

  const outcome = applyAbsorb({
    ref,
    summary: "Light card has green+blue competing buttons and 12px outer radius.",
    absorbCallId: "abs_1",
    messages,
    state,
    config: cfg,
    viewMode: "inline-summary",
  });
  assert.ok(outcome.ok, outcome.resultText);

  const visible = hideAbsorbedMessages(messages, outcome.state, "inline-summary");
  assert.deepEqual(
    visible.map((m) => m.id),
    ["u1", "c-img", "r-img", "c-txt", "r-txt"],
    "inline-summary keeps tool-call and tool-result positions intact (no dropped sibling call)",
  );

  const replaced = visible.find((m) => m.id === "r-img")! as CoreMessage & {
    imageBase64?: unknown;
    rawGoogleParts?: Array<{
      thoughtSignature?: string;
      functionResponse?: { id?: string; name?: string; response?: { output?: string }; parts?: unknown[] };
    }>;
  };
  const expectedText = formatAbsorbedSummary(
    "Light card has green+blue competing buttons and 12px outer radius.",
    ref,
  );
  assert.equal(replaced.text, expectedText);
  assert.ok(replaced.text!.startsWith(ABSORBED_SUMMARY_PREFIX));
  assert.equal(hasMediaPayload(replaced), false, "all inline media must be stripped");
  assert.equal(replaced.imageBase64, undefined);
  assert.equal(replaced.rawGoogleParts?.length, 1);
  assert.equal(replaced.rawGoogleParts![0]!.thoughtSignature, "sig_resp_keep");
  assert.equal(replaced.rawGoogleParts![0]!.functionResponse?.id, "call_img");
  assert.equal(replaced.rawGoogleParts![0]!.functionResponse?.name, "read_file");
  assert.equal(replaced.rawGoogleParts![0]!.functionResponse?.response?.output, expectedText);
  assert.equal(replaced.rawGoogleParts![0]!.functionResponse?.parts, undefined);

  // Strict idempotency on second pass (returns exact same reference)
  const secondPass = hideAbsorbedMessages(visible, outcome.state, "inline-summary");
  assert.equal(secondPass, visible);
});

test("AC-2: processTurn with absorbViewMode=inline-summary retains summary across turns, survives disable, and releases legacy hidden viewLatches", () => {
  const core = createCore({ countTokens });
  const cfgOn = defaultConfig(200000, { absorb: absorbConfig({ mediaOnly: true }) });
  const cfgOff = defaultConfig(200000, { absorb: absorbConfig({ enabled: false, mediaOnly: true }) });

  const makeInbound = (): CoreMessage[] => [
    { id: "u1", role: "user", contentType: "text", text: "inspect preview" },
    toolCall("c1", "call1", "read_file"),
    Object.assign(smallResult("r1", "call1", "read_file"), {
      text: "Showing preview.png",
      rawGoogleParts: [
        {
          functionResponse: {
            id: "call1",
            name: "read_file",
            response: { output: "Showing preview.png" },
            parts: [{ inlineData: { mimeType: "image/png", data: "B".repeat(20_000) } }],
          },
        },
      ],
    }),
  ];

  let state = createInitialState();
  const t1 = core.processTurn({
    messages: makeInbound(),
    state,
    config: cfgOn,
    tokenCount: 5000,
    absorbViewMode: "inline-summary",
  });
  state = t1.state;
  const r1Prompted = t1.messages.find((m) => m.id === "r1")!;
  assert.ok(r1Prompted.text!.includes(ABSORB_PROMPT_MARKER));
  const ref = refForRaw(state.messageRefs, "r1")!;

  // Model executes absorb in proxy loop (client will NOT persist absorb tool-call).
  const absorbed = applyAbsorb({
    ref,
    summary: "Sidebar uses #1e293b slate instead of neutral black.",
    messages: t1.messages,
    state,
    config: cfgOn,
    viewMode: "inline-summary",
  });
  assert.ok(absorbed.ok, absorbed.resultText);
  state = absorbed.state;

  // Turn 2: client resends raw inbound history (no absorb call). Summary MUST survive.
  const t2 = core.processTurn({
    messages: makeInbound(),
    state,
    config: cfgOn,
    tokenCount: 5200,
    absorbViewMode: "inline-summary",
  });
  state = t2.state;
  const r1Turn2 = t2.messages.find((m) => m.id === "r1")!;
  assert.ok(t2.messages.some((m) => m.id === "c1"), "tool-call retained");
  assert.ok(r1Turn2.text!.includes("Sidebar uses #1e293b slate"), "summary retained across turn");
  assert.equal(hasMediaPayload(r1Turn2), false, "media stripped on Turn 2");
  assert.ok(!r1Turn2.text!.includes(ABSORB_PROMPT_MARKER), "no re-prompt on already absorbed result");

  // Turn 3: user disables absorb.enabled; previously absorbed summary MUST still survive.
  const t3 = core.processTurn({
    messages: makeInbound(),
    state,
    config: cfgOff,
    tokenCount: 5200,
    absorbViewMode: "inline-summary",
  });
  const r1Turn3 = t3.messages.find((m) => m.id === "r1")!;
  assert.equal(r1Turn3.text, r1Turn2.text, "byte-identical summary after absorb disabled");
  assert.equal(hasMediaPayload(r1Turn3), false);

  // Legacy session upgrade: simulate pre-fix state where viewLatches pinned { hidden: true } under old digest.
  const legacyState: CompressionState = {
    ...state,
    viewLatches: {
      [refForRaw(state.messageRefs, "c1")!]: { text: null, hidden: true },
      [ref]: { text: null, hidden: true },
    },
    viewLatchConfigDigest: JSON.stringify({
      absorb: cfgOn.absorb,
      ccr: defaultConfig(200000).ccr,
      filters: { enabled: false, filters: null },
    }),
  };
  const upgraded = core.processTurn({
    messages: makeInbound(),
    state: legacyState,
    config: cfgOn,
    tokenCount: 5200,
    absorbViewMode: "inline-summary",
  });
  assert.ok(upgraded.messages.some((m) => m.id === "c1"), "legacy hidden call latch released on upgrade");
  assert.ok(
    upgraded.messages.find((m) => m.id === "r1")!.text!.includes("Sidebar uses #1e293b slate"),
    "legacy hidden result surfaces retained summary on upgrade",
  );
});

test("AC-3: media-bearing tool result estimates bounded media tokens, avoids false distill-harder warning, and still warns on bloated summary", () => {
  const pngBase64 = "C".repeat(260_000); // ~195 KB decoded PNG screenshot
  const imgMsg = Object.assign(smallResult("r-png", "call_png", "read_file"), {
    text: "Created At: 2026-12-03T14:24:02+08:00\nCompleted At: 2026-12-03T14:24:03+08:00\nShowing image preview-inline-light.png (195 KB)",
    rawGoogleParts: [
      {
        functionResponse: {
          id: "call_png",
          name: "read_file",
          response: { output: "Showing image" },
          parts: [{ inlineData: { mimeType: "image/png", data: pngBase64 } }],
        },
      },
    ],
  });
  const mediaTok = estimateMessageMediaTokens(imgMsg);
  assert.ok(mediaTok >= 1024 && mediaTok <= 2805, `media estimate (${mediaTok}) must be bounded in [1024, 2805]`);

  const messages: CoreMessage[] = [
    toolCall("c-png", "call_png", "read_file"),
    imgMsg,
  ];
  const state = stateWithRefs(messages);
  const cfg = defaultConfig(200000, { absorb: absorbConfig({ mediaOnly: true }) });

  const prompted = appendAbsorbPrompts(messages, state, cfg, 5000, countTokens);
  const promptedMsg = prompted.messages.find((m) => m.id === "r-png")!;
  assert.ok(promptedMsg.text!.includes("K tokens"), `prompt should advertise realistic K-token media size: ${promptedMsg.text}`);

  // Stripping the appended [ACP absorb] tail ensures target token count matches original content + media
  assert.equal(
    estimateAbsorbTargetTokens(promptedMsg, countTokens),
    estimateAbsorbTargetTokens(imgMsg, countTokens),
  );

  // Concise ~180-token visual summary MUST NOT trigger false "distill harder" warning
  const conciseSummary = "Visual audit of light inline card: ".padEnd(720, "detail ");
  const okRes = applyAbsorb({
    ref: refForRaw(state.messageRefs, "r-png")!,
    summary: conciseSummary,
    messages: prompted.messages,
    state,
    config: cfg,
    countTokens,
    viewMode: "inline-summary",
  });
  assert.ok(okRes.ok, okRes.resultText);
  assert.ok(!okRes.resultText.includes("distill harder"), `must not falsely warn on concise image summary: ${okRes.resultText}`);
  const rec = okRes.state.absorbed![0]!;
  assert.equal(
    rec.tokensReclaimed,
    estimateAbsorbTargetTokens(imgMsg, countTokens) - countTokens(conciseSummary),
    "inline-summary credits net tokens reclaimed",
  );

  // Genuine bloated summary larger than image + text MUST still warn
  const hugeSummary = "bloat ".repeat(2000);
  const bloatedRes = applyAbsorb({
    ref: refForRaw(state.messageRefs, "r-png")!,
    summary: hugeSummary,
    messages: prompted.messages,
    state,
    config: cfg,
    countTokens,
    viewMode: "inline-summary",
  });
  assert.ok(bloatedRes.ok);
  assert.ok(bloatedRes.resultText.includes("distill harder"), "genuinely bloated summary must still warn");
  assert.equal(bloatedRes.state.absorbed![0]!.tokensReclaimed, 0);

  // Responses function_call_output carrying multiple input_image items in output[] must score every image
  const respMultiImg: CoreMessage = {
    id: "r-resp-multi",
    role: "tool",
    contentType: "tool-result",
    toolName: "read_file",
    toolCallId: "fc_multi",
    text: "two screenshots",
    rawResponsesItem: {
      type: "function_call_output",
      call_id: "fc_multi",
      output: [
        { type: "input_image", image_url: `data:image/png;base64,${"A".repeat(260_000)}` },
        { type: "input_image", image_url: `data:image/png;base64,${"B".repeat(260_000)}` },
      ],
    },
  } as CoreMessage;
  const respEst = estimateMessageMediaTokens(respMultiImg);
  assert.ok(respEst >= 3000, `multi-image Responses output[] must score both images (got ${respEst})`);
});

test("AC-R3-K2: appendAbsorbPrompts mediaOnly true/false × short-text screenshot / plain text / CCR placeholder with inline media matrix", () => {
  const storedTextOnlyPlaceholder = buildStoredPlaceholder({
    ref: "m00004",
    kind: "tool output",
    tokens: 6000,
    head: "big log",
  });
  const storedWithMediaPlaceholder = buildStoredPlaceholder({
    ref: "m00006",
    kind: "tool output",
    tokens: 6000,
    head: "dom dump",
  });

  const build = (): CoreMessage[] => [
    toolCall("c-small", "call_small", "echo"),
    smallResult("r-small", "call_small", "echo"),
    toolCall("c-big", "call_big", "read"),
    bigResult("r-big", "call_big", "read"),
    toolCall("c-shot", "call_shot", "screenshot"),
    mediaResult("r-shot", "call_shot", "screenshot"),
    toolCall("c-ccr-txt", "call_ccr_txt", "bash"),
    {
      id: "r-ccr-txt",
      role: "tool",
      contentType: "tool-result",
      toolName: "bash",
      toolCallId: "call_ccr_txt",
      text: storedTextOnlyPlaceholder,
    },
    toolCall("c-ccr-img", "call_ccr_img", "browser_snapshot"),
    Object.assign(smallResult("r-ccr-img", "call_ccr_img", "browser_snapshot"), {
      text: storedWithMediaPlaceholder,
      rawGoogleParts: [
        {
          functionResponse: {
            id: "call_ccr_img",
            name: "browser_snapshot",
            response: { output: storedWithMediaPlaceholder },
            parts: [{ inlineData: { mimeType: "image/png", data: "A".repeat(4000) } }],
          },
        },
      ],
    }),
  ];

  for (const mediaOnly of [true, false]) {
    const msgs = build();
    const state = stateWithRefs(msgs);
    const cfg = defaultConfig(200_000, { absorb: absorbConfig({ enabled: true, mediaOnly, minToolTokens: 1000 }) });

    // Direct isAbsorbCandidate checks on CCR placeholders
    assert.equal(isAbsorbCandidate(msgs.find((m) => m.id === "r-ccr-txt")!, cfg), false, `mediaOnly=${mediaOnly}: text-only CCR placeholder stays non-candidate`);
    assert.equal(isAbsorbCandidate(msgs.find((m) => m.id === "r-ccr-img")!, cfg), true, `mediaOnly=${mediaOnly}: CCR placeholder carrying inline media IS candidate`);

    const res = appendAbsorbPrompts(msgs, state, cfg, 5000, countTokens);
    const hasPrompt = (id: string) => res.messages.find((m) => m.id === id)!.text!.includes(ABSORB_PROMPT_MARKER);

    assert.equal(hasPrompt("r-small"), false, `mediaOnly=${mediaOnly}: small plain text unmarked`);
    assert.equal(hasPrompt("r-big"), !mediaOnly, `mediaOnly=${mediaOnly}: large plain text marked iff !mediaOnly`);
    assert.equal(hasPrompt("r-shot"), true, `mediaOnly=${mediaOnly}: short-text screenshot always marked`);
    assert.equal(hasPrompt("r-ccr-txt"), false, `mediaOnly=${mediaOnly}: text-only CCR placeholder never marked`);
    assert.equal(hasPrompt("r-ccr-img"), true, `mediaOnly=${mediaOnly}: CCR placeholder with inline media always marked`);
  }
});

test("AC-R3-K2: CCR-stored tool result carrying inline screenshot absorbs via inline-summary, strips media, keeps retrieve handle, and projects cleanly on Google wire", () => {
  const core = createCore({ countTokens });
  const bigDom =
    "<!-- checkout snapshot header padding to keep body rows beyond 96-char CCR head preview 0123456789abcdef -->\n" +
    "<div>checkout_body_row_marker</div>\n".repeat(400); // >2000 tokens
  const pngB64 = "B".repeat(24_000);
  const makeInbound = (): BiliMessage[] => [
    { id: "u1", role: "user", contentType: "text", text: "inspect checkout page" },
    toolCall("c1", "call_snap", "browser_snapshot") as BiliMessage,
    {
      id: "r1",
      role: "tool",
      contentType: "tool-result",
      toolName: "browser_snapshot",
      toolCallId: "call_snap",
      text: bigDom,
      rawGoogleParts: [
        {
          functionResponse: {
            id: "call_snap",
            name: "browser_snapshot",
            response: { output: bigDom, url: "https://shop.invalid/checkout" },
            parts: [{ inlineData: { mimeType: "image/png", data: pngB64 } }],
          },
          thoughtSignature: "sig_ccr_img",
        },
      ],
    },
  ];

  const cfg: Config = defaultConfig(200_000, {
    ccr: { ...DEFAULT_CCR_CONFIG, enabled: true, minToolTokens: 100 },
    absorb: absorbConfig({ enabled: true, mediaOnly: false, minToolTokens: 4000, viewMode: "inline-summary" }),
  });

  // Turn 1: CCR stores the big DOM text AND absorb STILL prompts for the unstripped inline screenshot
  const t1 = core.processTurn({
    messages: makeInbound(),
    state: createInitialState(),
    config: cfg,
    tokenCount: 5000,
    contentStore: createContentStore(),
    absorbViewMode: "inline-summary",
  });
  const ref = refForRaw(t1.state.messageRefs, "r1")!;
  assert.ok(t1.contentStore.byRef[ref], "CCR must archive the large text payload");
  const r1T1 = t1.messages.find((m) => m.id === "r1")!;
  assert.ok(r1T1.text!.includes(`[acp-stored #${ref}`), "CCR placeholder preserved before absorb prompt");
  assert.ok(r1T1.text!.includes(ABSORB_PROMPT_MARKER), "absorb prompt appended despite CCR placeholder because inline screenshot remains");

  // Google wire projection on Turn 1 must NOT leak raw bigDom back while keeping inline screenshot intact
  const wireT1 = coreToGoogle(t1.messages as BiliMessage[]);
  const frT1 = wireT1.flatMap((c) => c.parts).find((p) => p.functionResponse?.id === "call_snap")?.functionResponse;
  assert.ok(frT1, "functionResponse present on wire");
  assert.ok(!JSON.stringify(frT1.response).includes("checkout_body_row_marker"), "raw CCR-stored body must not leak onto wire");
  assert.equal("url" in (frT1.response as Record<string, unknown>), false, "multi-key raw response replaced by CCR+absorb output");
  assert.ok(JSON.stringify(frT1.response).includes(ABSORB_PROMPT_MARKER), "absorb prompt projected onto wire");
  assert.equal(frT1.parts?.length, 1, "inline screenshot kept intact on Turn 1 so model can inspect and distill it");

  // Model absorbs the visual content
  const absorbed = applyAbsorb({
    ref,
    summary: "Checkout screenshot shows $49 total and red card-declined banner.",
    messages: t1.messages,
    state: t1.state,
    config: cfg,
    countTokens,
    viewMode: "inline-summary",
  });
  assert.ok(absorbed.ok, absorbed.resultText);

  // Turn 2: inline-summary replaces with distilled summary + retrieve handle and strips heavy media
  const t2 = core.processTurn({
    messages: makeInbound(),
    state: absorbed.state,
    config: cfg,
    tokenCount: 5200,
    contentStore: t1.contentStore,
    absorbViewMode: "inline-summary",
  });
  const r1T2 = t2.messages.find((m) => m.id === "r1")! as BiliMessage;
  assert.equal(hasMediaPayload(r1T2), false, "Turn 2 must strip inline screenshot media");
  assert.equal(isStoredPlaceholderText(r1T2.text ?? ""), false);
  assert.ok(r1T2.text!.includes(`${ABSORBED_SUMMARY_PREFIX} ${ref}]`), `expected absorbed summary prefix in: ${r1T2.text}`);
  assert.ok(r1T2.text!.includes("red card-declined banner"), "distilled visual summary retained");
  assert.ok(r1T2.text!.includes(`acp_retrieve("${ref}")`), "CCR retrieve handle retained for stored full text");
  assert.ok(!r1T2.text!.includes(ABSORB_PROMPT_MARKER), "no re-prompt after absorption");
  assert.equal(r1T2.rawGoogleParts?.[0]?.thoughtSignature, "sig_ccr_img");
  assert.equal(r1T2.rawGoogleParts?.[0]?.functionResponse?.parts, undefined);

  // Google wire on Turn 2 carries absorbed summary + retrieve handle with media stripped
  const wireT2 = coreToGoogle(t2.messages as BiliMessage[]);
  const frT2 = wireT2.flatMap((c) => c.parts).find((p) => p.functionResponse?.id === "call_snap")?.functionResponse;
  assert.ok(frT2, "Turn 2 functionResponse present on wire");
  assert.equal(frT2.parts, undefined, "Turn 2 wire functionResponse must not resend stripped inline screenshot");
  assert.ok(JSON.stringify(frT2.response).includes("red card-declined banner"));
  assert.ok(JSON.stringify(frT2.response).includes(`acp_retrieve(\\"${ref}\\")`) || JSON.stringify(frT2.response).includes(`acp_retrieve("${ref}")`));
  assert.ok(!JSON.stringify(frT2.response).includes("checkout_body_row_marker"));

  // Strict idempotency on pre-tag hideAbsorbedMessages(inline-summary) pass
  const preTagInbound: BiliMessage[] = [
    {
      ...makeInbound()[2]!,
      text: buildStoredPlaceholder({ ref, kind: "tool output", tokens: 2000, head: "dom" }),
    },
  ];
  const hiddenOnce = hideAbsorbedMessages(preTagInbound, absorbed.state, "inline-summary");
  const hiddenTwice = hideAbsorbedMessages(hiddenOnce, absorbed.state, "inline-summary");
  assert.equal(hiddenTwice, hiddenOnce, "hideAbsorbedMessages(inline-summary) must stay strictly idempotent");
});
