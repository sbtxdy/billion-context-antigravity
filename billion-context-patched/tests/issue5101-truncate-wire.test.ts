import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createCore,
  createInitialState,
  defaultConfig,
  BLOCKED_REF,
} from "acp-kernel";
import { coreToGoogle } from "acp-kernel/wire";
import type { CoreMessage } from "acp-kernel";
import { isMcpBiliHardProtected } from "../src/config.js";

test("#5101: hydrated shared latch cannot alter MCP arguments in any outbound codec", () => {
  const toolName = "mcp__bili__acp_rule";
  const args = '{"action":"remove","id":"rule1"}';
  const messages: CoreMessage[] = [
    { id: "user", role: "user", contentType: "text", text: "Start" },
    {
      id: "call",
      role: "assistant",
      contentType: "tool-call",
      toolName,
      toolCallId: "call_test",
      text: args,
    },
    {
      id: "result",
      role: "tool",
      contentType: "tool-result",
      toolName,
      toolCallId: "call_test",
      text: '{"ok":true}',
    },
    { id: "tail", role: "user", contentType: "text", text: "Continue" },
  ];
  const config = {
    ...defaultConfig(10000),
    isToolProtected: isMcpBiliHardProtected,
  };
  const core = createCore();
  const initial = core.processTurn({
    messages,
    state: createInitialState(),
    config,
    tokenCount: 100,
  });
  assert.equal(initial.state.messageRefs.byRaw.call, BLOCKED_REF);
  initial.state.emergencyTruncateLatch = [
    { ref: BLOCKED_REF, text: "OLD_RECEIPT_NOT_ARGUMENTS" },
  ];
  const persisted = JSON.parse(
    JSON.stringify(initial.state),
  ) as typeof initial.state;
  const turn = core.processTurn({
    messages,
    state: persisted,
    config,
    tokenCount: 100,
  });
  assert.equal(turn.state.emergencyTruncateLatch, undefined);

  const google = coreToGoogle(turn.messages);
  const parts = google.flatMap((content) => content.parts ?? []);
  const googleCall = parts.find(
    (part) => part.functionCall?.name === toolName,
  );
  assert.ok(googleCall?.functionCall);
  assert.deepEqual(googleCall.functionCall.args, JSON.parse(args));
  const googleOutput = parts.find(
    (part) => part.functionResponse?.name === toolName,
  );
  assert.ok(googleOutput?.functionResponse);
  assert.deepEqual(googleOutput.functionResponse.response, { ok: true });
});
