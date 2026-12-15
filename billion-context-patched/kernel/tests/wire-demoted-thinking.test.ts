import { test } from "node:test";
import assert from "node:assert/strict";

import { splitDemotedThinking } from "../src/wire/demoted-thinking.js";

// --- splitDemotedThinking unit -------------------------------------------------

test("splitDemotedThinking reverses each dialect form byte-exactly", () => {
  assert.deepStrictEqual(
    splitDemotedThinking("<think>\nA\n</think>\n\n\n两个 PR："),
    {
      reasoning: "A",
      text: "\n\n两个 PR：",
    },
  );
  assert.deepStrictEqual(
    splitDemotedThinking("<thinking>\nB\n</thinking>\ntail"),
    {
      reasoning: "B",
      text: "tail",
    },
  );
  assert.deepStrictEqual(splitDemotedThinking("```thinking\nC\n```\ntail"), {
    reasoning: "C",
    text: "tail",
  });
});

test("splitDemotedThinking handles stacked blocks and glue", () => {
  assert.deepStrictEqual(
    splitDemotedThinking("<think>\nA\n</think>\n<think>\nB\n</think>\n\ntext"),
    {
      reasoning: "A\nB",
      text: "\ntext",
    },
  );
  // thinking-only turn: glue consumed, text empty
  assert.deepStrictEqual(splitDemotedThinking("<think>\nA\n</think>"), {
    reasoning: "A",
    text: "",
  });
});

test("splitDemotedThinking refuses malformed / non-tag content", () => {
  assert.strictEqual(splitDemotedThinking(""), null);
  assert.strictEqual(splitDemotedThinking("plain answer"), null);
  assert.strictEqual(splitDemotedThinking("pre <think>\nA\n</think>"), null); // tag must open at offset 0
  assert.strictEqual(splitDemotedThinking("<think>\nA\n</thin>"), null); // unterminated
  assert.strictEqual(splitDemotedThinking("<think>x"), null); // renderer always breaks after the open tag
  assert.strictEqual(splitDemotedThinking("<think>\n</think>"), null); // empty block
});
