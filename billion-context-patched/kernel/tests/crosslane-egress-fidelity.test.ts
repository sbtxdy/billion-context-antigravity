import { test } from "node:test";
import assert from "node:assert/strict";
import { coreToGoogle } from "../src/wire/google.js";
import type { BiliMessage } from "../src/wire/bili-message.js";

/**
 * Cross-lane egress fidelity for Google/Gemini (egress-plane follow-up, #7439).
 *
 * When stored cores lack Google raw sidecars (e.g. canonical cores synthesized
 * or replayed without thought signatures), coreToGoogle degrades unsigned
 * thinking to plain text, rebuilds images natively from imageBase64/
 * imageMediaType sidecars, and preserves tool calls/results.
 */

const IMG_B64 = "aGVsbG8td29ybGQ="; // "hello-world"
const REASONING = "first inspect both files, then compare";

function canonicalCores(): BiliMessage[] {
  return [
    { id: "m1", role: "user", contentType: "text", text: "see the diagram" },
    {
      id: "m2",
      role: "user",
      contentType: "text",
      text: "[image]",
      imagePart: true,
      imageMediaType: "image/png",
      imageBase64: IMG_B64,
    },
    { id: "m3", role: "assistant", contentType: "reasoning", text: REASONING },
    { id: "m4", role: "assistant", contentType: "text", text: "reading now" },
    { id: "m5", role: "assistant", contentType: "tool-call", toolCallId: "c1", toolName: "read", text: '{"path":"a"}' },
    { id: "m6", role: "assistant", contentType: "tool-call", toolCallId: "c2", toolName: "read", text: '{"path":"b"}' },
    { id: "m7", role: "tool", contentType: "tool-result", toolCallId: "c1", toolName: "read", text: "A" },
    { id: "m8", role: "tool", contentType: "tool-result", toolCallId: "c2", toolName: "read", text: "B" },
    { id: "m9", role: "assistant", contentType: "text", text: "both read" },
  ];
}

type AnyBlock = Record<string, any>;

test("coreToGoogle: unsigned reasoning degrades to plain text; image rebuilds", () => {
  const contents = coreToGoogle(canonicalCores()) as AnyBlock[];
  const parts = contents.flatMap((c) => c.parts);

  // Gemini 3 validates thought signatures — an unsigned thought part is a
  // rejected request; the text must survive as a plain part instead.
  const thought = parts.filter((p) => p.thought === true);
  assert.equal(thought.length, 0, "unsigned thought part emitted");
  const text = parts.filter((p) => typeof p.text === "string").map((p) => p.text).join("\n");
  assert.ok(text.includes(REASONING), `reasoning text lost: ${text}`);

  const img = parts.find((p) => p.inlineData);
  assert.ok(img, "no inlineData part emitted");
  assert.deepEqual(img.inlineData, { mimeType: "image/png", data: IMG_B64 });

  const fc = parts.filter((p) => p.functionCall).map((p) => p.functionCall.name);
  assert.deepEqual(fc, ["read", "read"]);
});
