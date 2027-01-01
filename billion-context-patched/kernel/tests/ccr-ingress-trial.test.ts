import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CCR_CONFIG, isStoredPlaceholderText } from "../src/ccr.js";
import { createCore } from "../src/compress.js";
import { defaultConfig } from "../src/config.js";
import { createContentStore, retrieveByRef, storeOriginal } from "../src/content-store.js";
import { createInitialState } from "../src/state.js";
import type { CoreMessage } from "../src/types.js";

const countTokens = (text: string) => Math.ceil(text.length / 4);
const log = "log entry\n".repeat(400); // 1,000 tokens
const core = createCore({ countTokens });

function pair(id: string, text = log, toolName = "run_command"): CoreMessage[] {
  const tool = { toolName, toolCallId: `call-${id}` };
  return [
    { ...tool, id: tool.toolCallId, role: "assistant", contentType: "tool-call", text: '{"command":"check"}' },
    { ...tool, id, role: "tool", contentType: "tool-result", text },
  ];
}

function turn(messages: CoreMessage[], observe?: boolean) {
  const ids = new Set(messages.filter((m) => m.role === "tool" && m.id !== "old").map((m) => m.id));
  const config = defaultConfig(100000, {
    protectedTools: ["protected"],
    ccr: {
      ...DEFAULT_CCR_CONFIG,
      enabled: true,
      exemptErrors: false,
      excludeTools: ["excluded"],
      previewMode: "structured",
      ...(observe === undefined ? {} : { ingressTrial: { ids, floor: 1000, observe } }),
    },
  });
  return {
    messages, config, state: createInitialState(), contentStore: createContentStore(),
    tokenCount: 10000, renderTags: "none" as const,
  };
}

test("trial observation matches normal CCR output and predicts exact extra savings, including the preview", () => {
  const messages = [
    ...pair("old"), ...pair("small", log.slice(4)), ...pair("normal", log.repeat(4)),
    ...pair("first"), ...pair("second", log.repeat(2)),
  ];
  const baseline = core.processTurn(turn(messages));
  const { ccrTrial, ...observed } = core.processTurn(turn(messages, true));
  assert.deepEqual(observed, baseline);
  assert.equal(baseline.state.stats.storedCount, 1);
  const input = turn(messages, false);
  const before = structuredClone(input);
  const active = core.processTurn(input);
  assert.deepEqual(input, before);
  assert.equal(active.state.stats.storedCount, 3);
  assert.deepEqual(active.ccrTrial, ccrTrial);
  let saved = 0;
  for (const id of ["first", "second"]) {
    const original = messages.find((m) => m.id === id)!.text!;
    const stub = active.messages.find((m) => m.id === id)!.text!;
    assert.ok(isStoredPlaceholderText(stub));
    assert.match(stub, /preview:/);
    saved += countTokens(original) - countTokens(stub);
    const ref = active.state.messageRefs.byRaw[id]!;
    const found = retrieveByRef(active.contentStore, ref);
    assert.ok(found.ok && found.text === original);
  }
  assert.deepEqual(ccrTrial, { count: 2, saved });
  const replay = core.processTurn({ ...turn(messages), state: active.state, contentStore: active.contentStore });
  assert.deepEqual(replay.messages, active.messages);
  assert.equal("ccrTrial" in replay, false);
});

test("trial skips protected, excluded, failed and fold-backup results even with exemptErrors off", () => {
  const messages = [
    ...pair("protected", log, "protected"), ...pair("excluded", log, "excluded"),
    ...pair("backup"), ...pair("text-error", "3 failed, 12 passed\n" + log), ...pair("structured-error"),
  ];
  Object.assign(messages.at(-1)!, { rawGoogleParts: [{ functionResponse: { response: { exitCode: 2 } } }] });
  const input = turn(messages, false);
  const ref = core.processTurn(turn(messages)).state.messageRefs.byRaw.backup!;
  input.contentStore = storeOriginal(input.contentStore, {
    ref, rawId: "backup", text: log, tokens: countTokens(log), kind: "shell output", head: "", foldBackupOnly: true,
  });
  const result = core.processTurn(input);
  assert.equal("ccrTrial" in result, false);
  assert.equal(result.state.stats.storedCount, 0);
  assert.equal(result.contentStore, input.contentStore);
  assert.deepEqual(result.messages, messages);
});

test("trial requires net savings of at least half the input", () => {
  for (const cost of [500, 501]) {
    const metered = createCore({ countTokens: (s) => isStoredPlaceholderText(s) ? cost : countTokens(s) });
    const result = metered.processTurn(turn(pair("candidate"), false));
    assert.deepEqual(result.ccrTrial, cost === 500 ? { count: 1, saved: 500 } : undefined);
    assert.equal(result.state.stats.storedCount, cost === 500 ? 1 : 0);
  }
});
