import assert from "node:assert/strict";
import { test } from "node:test";
import { createCore } from "../src/compress.js";
import { defaultConfig } from "../src/config.js";
import { createInitialState } from "../src/state.js";
import { DEFAULT_CCR_CONFIG, isStoredPlaceholderText } from "../src/ccr.js";
import {
  collectLatestProtected,
  isMessageLatestProtected,
  isMessageProtected,
  isNeverPreserveRecent,
} from "../src/protected.js";
import { coreToGoogle, googleToCore, type GooglePart } from "../src/wire/google.js";
import { canonicalToolArgs, deriveCanonicalMessageId } from "../src/wire/identity.js";

const wrapper = "call_mcp_tool";
const effective = "mcp_agyrs_agyrs_read_slices";
const args = { slices: [{ path: "example.ts", start_line: 2 }] };
const wrapped = { ServerName: "agyrs", ToolName: "agyrs_read_slices", Arguments: args };

function call(id?: string, input: unknown = wrapped, name = wrapper): GooglePart {
  return { functionCall: { name, args: input, ...(id === undefined ? {} : { id }) }, thoughtSignature: "keep" };
}

function response(id?: string, output = "read output", name = wrapper): GooglePart {
  return { functionResponse: { name, response: { output }, ...(id === undefined ? {} : { id }) } };
}

function pair(calls: GooglePart[], results: GooglePart[]) {
  return [{ role: "model", parts: calls }, { role: "user", parts: results }];
}

test("Google MCP policy preserves canonical IDs, signed raw parts and serialized Google bytes", () => {
  for (const id of ["read-1", undefined]) {
    for (const Arguments of [args, JSON.stringify(args)]) {
      const input = { ...wrapped, Arguments };
      const contents = pair([call(id, input)], [response(id)]);
      const before = JSON.stringify(contents);
      const { msgs } = googleToCore({ contents });
      assert.equal(msgs.length, 2);
      for (const [i, m] of msgs.entries()) {
        assert.deepEqual(m.toolPolicy, { name: effective, args });
        assert.equal(m.toolName, wrapper);
        assert.equal(m.toolCallId, id ?? msgs[0]!.id);
        assert.equal(m.rawGoogleParts![0], contents[i]!.parts[0]);
      }
      assert.equal(msgs[0]!.googleThoughtSignature, "keep");
      assert.equal(msgs[0]!.text, JSON.stringify(input));
      assert.equal(msgs[1]!.text, "read output");
      assert.equal(msgs[0]!.id, deriveCanonicalMessageId("assistant", "tool-call", canonicalToolArgs(JSON.stringify(input)), { toolName: wrapper }));
      assert.equal(msgs[1]!.id, deriveCanonicalMessageId("tool", "tool-result", "read output", { toolName: wrapper }));
      assert.equal(JSON.stringify(coreToGoogle(msgs, { model: "gemini-4-argon" })), before);
      assert.equal(JSON.stringify(contents), before);
    }
  }
});

test("legacy function responses retain MCP policy and the incoming role is never mutated", () => {
  const contents = pair([call("tag")], [response("tag")]);
  contents[1]!.role = "function";
  const { msgs } = googleToCore({ contents });
  assert.deepEqual(msgs.map(m => m.toolPolicy?.name), [effective, effective]);
  assert.equal(contents[1]!.role, "function");
});

test("Google MCP policy resolves parallel responses by explicit ID and separate anonymous turns by their own calls", () => {
  const names = [["agyrs", "agyrs_exec"], ["win-explorer", "explorer_ask_card"], ["basic-memory", "bm_read"], ["qmd", "query"]];
  const inputs = names.map(([ServerName, ToolName]) => ({ ServerName, ToolName, Arguments: "{}" }));
  const expected = names.map(([s, t]) => "mcp_" + s + "_" + t);
  const contents = pair(inputs.map((a, i) => call(String(i), a)), inputs.map((_, i) => response(String(i))).reverse());
  const { msgs } = googleToCore({ contents });
  assert.deepEqual(msgs.map(m => m.toolPolicy?.name), [...expected, ...expected.slice().reverse()]);
  assert.equal(JSON.stringify(coreToGoogle(msgs)), JSON.stringify(contents));
  const serial = googleToCore({ contents: inputs.flatMap(a => pair([call(undefined, a)], [response()])) });
  assert.deepEqual(serial.msgs.map(m => m.toolPolicy?.name), expected.flatMap(name => [name, name]));
  const lastRead = collectLatestProtected(msgs, { protectedLatestTools: ["mcp_win-explorer_explorer_ask_card"] });
  assert.deepEqual(msgs.filter(m => isMessageLatestProtected(m, lastRead)).map(m => m.toolCallId), ["1", "1"]);
  const inferred = googleToCore({ contents: pair([call("tag")], [response()]) });
  assert.deepEqual(inferred.msgs.map(m => m.toolPolicy?.name), [effective, effective]);
});

test("Google MCP policy ignores malformed wrappers, unknown servers and attempts to borrow another tool identity", () => {
  for (const invalid of [
    null, [], {}, JSON.stringify(wrapped),
    ...[undefined, null, "null", "1", "[]", [], "not json", '"{}"'].map(Arguments => ({ ...wrapped, Arguments })),
    ...["unknown", "bili", "agyrs/", "agyrs__other", "constructor"].map(ServerName => ({ ...wrapped, ServerName })),
    ...["", "run_command", "compress", "acp_rule", "agyrs_run_command", "agyrs_acp_retrieve",
      "agyrs_../read", "agyrs__exec", "agyrs_exec ", "mcp__bili__compress"].map(ToolName => ({ ...wrapped, ToolName })),
  ]) {
    const { msgs } = googleToCore({ contents: pair([call("a", invalid)], [response("a")]) });
    assert.ok(msgs.every(m => !m.toolPolicy));
  }
});

test("Google MCP policy never guesses unresolved, duplicate, ambiguous or wrong-role pairings", () => {
  for (const contents of [
    pair([call("a")], []), pair([], [response("a")]), pair([call("a")], [response("b")]),
    pair([call("a")], [response("a", "unrelated", "read_file")]),
    pair([call("a"), call("a")], [response("a")]), pair([call("a")], [response("a"), response("a")]),
    [...pair([call("a")], [response("a")]), ...pair([call("a", {}, "read_file")], [response("a", "other", "read_file")])],
    pair([call(), call()], [response(), response()]),
    pair([call("a"), call("b")], [response(), response()]),
    pair([call(" ")], [response(" ")]), pair([call("")], [response("")]),
    pair([call("a"), call("b")], [response()]),
    [...pair([call("a")], [response("a")]), ...pair([call("a")], [response("a")])],
    pair([call("a")], [response("a")]).reverse(),
    [{ role: "user", parts: [call("a")] }, { role: "model", parts: [response("a")] }],
  ]) {
    const { msgs } = googleToCore({ contents });
    assert.ok(msgs.every(m => !m.toolPolicy));
    assert.ok(msgs.every(m => m.toolName === wrapper || m.toolName === "read_file"));
  }
});

test("Google MCP hard, latest and recent policies honor the underlying tool and explicit wrapper settings", () => {
  const { msgs } = googleToCore({ contents: [...pair([call("a")], [response("a")]), ...pair([call("b")], [response("b")])] });
  for (const pattern of [wrapper, effective, "mcp_agyrs_*"]) {
    const latest = collectLatestProtected(msgs, { protectedLatestTools: [pattern] });
    assert.deepEqual(msgs.map(m => isMessageLatestProtected(m, latest)), [false, false, true, true]);
    for (const msg of msgs) {
      assert.ok(isMessageProtected(msg, { protectedTools: [pattern] }));
      assert.equal(isNeverPreserveRecent(msg), true);
      assert.equal(isNeverPreserveRecent(msg, undefined, [pattern]), false);
    }
  }
});

test("Google MCP CCR respects wrapper and policy exclusions and classifies the underlying read on both passes", () => {
  const output = "quoted file line\n".repeat(1200) + "tests/foo.ts:9: error TS1234: quoted diagnostic";
  const messages = googleToCore({ contents: pair([call("a")], [response("a", output)]) }).msgs;
  const core = createCore();
  const turn = (excludeTools: string[]) => ({
    messages, state: createInitialState(), tokenCount: 10000, renderTags: "none" as const,
    config: defaultConfig(100000, {
      ccr: { ...DEFAULT_CCR_CONFIG, enabled: true, excludeTools, minToolTokens: 500, exemptErrors: true, previewMode: "structured" },
    }),
  });
  for (const pattern of [effective, "mcp_agyrs_*", wrapper]) {
    const excluded = core.processTurn(turn([pattern]));
    assert.equal(excluded.messages[1]!.text, output);
    assert.equal(excluded.state.stats.storedCount, 0);
  }
  const first = core.processTurn(turn([]));
  const entry = first.contentStore.byRef[first.state.messageRefs.byRaw[messages[1]!.id]!]!;
  assert.equal(entry.kind, "file read");
  assert.ok(isStoredPlaceholderText(first.messages[1]!.text!));
  assert.equal(first.messages[1]!.toolName, wrapper);
  const wire = coreToGoogle(first.messages);
  assert.deepEqual(wire[0]!.parts, [call("a")]);
  assert.deepEqual(wire[1]!.parts, [response("a", first.messages[1]!.text)]);
  const replay = core.processTurn({ ...turn([]), state: first.state, contentStore: first.contentStore });
  assert.deepEqual(replay.messages, first.messages);
});
