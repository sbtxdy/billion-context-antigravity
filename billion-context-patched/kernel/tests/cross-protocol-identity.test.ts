import { test } from "node:test";
import assert from "node:assert/strict";
import { googleToCore, type GoogleRequestBody } from "../src/wire/google.js";
import { CANONICAL_IMAGE_TEXT } from "../src/wire/identity.js";

/**
 * #3642 canonical core identity (Google wire): identity is derived from
 * canonical content (role, contentType, toolName, canonical tool args,
 * verbatim text, image marker + media fingerprint), never from transport
 * plumbing (wire tool-call ids, key order).
 */

const IMG_DATA = "aGVsbG8=";

const USER_TEXT = "list the files, then read package.json";

function googleBody(): GoogleRequestBody {
  return {
    systemInstruction: { parts: [{ text: "be terse" }] },
    contents: [
      { role: "user", parts: [{ text: USER_TEXT }] },
      { role: "model", parts: [{ functionCall: { name: "bash", args: { cmd: "ls" }, id: "call_g" } }] },
      { role: "user", parts: [{ functionResponse: { name: "bash", response: { output: "a.ts\nb.ts" }, id: "call_g" } }] },
      { role: "model", parts: [{ text: "done" }] },
    ],
  };
}

function shapeOf(msgs: { role: string; contentType: string; text?: string; toolName?: string }[]) {
  return msgs.map((m) => `${m.role}/${m.contentType}:${m.toolName ?? ""}`);
}

test("google canonical golden: text/tool-call/tool-result conversation yields stable cores and ids", () => {
  const first = googleToCore(googleBody()).msgs;
  const second = googleToCore({
    ...googleBody(),
    contents: [
      { role: "user", parts: [{ text: USER_TEXT }] },
      { role: "model", parts: [{ functionCall: { name: "bash", args: { cmd: "ls" }, id: "call_other" } }] },
      { role: "user", parts: [{ functionResponse: { name: "bash", response: { output: "a.ts\nb.ts" }, id: "call_other" } }] },
      { role: "model", parts: [{ text: "done" }] },
    ],
  }).msgs;

  assert.deepEqual(shapeOf(first), [
    "user/text:",
    "assistant/tool-call:bash",
    "tool/tool-result:bash",
    "assistant/text:",
  ]);
  assert.deepEqual(
    first.map((m) => m.id),
    second.map((m) => m.id),
    "wire call id is transport plumbing and must not change core ids",
  );
  assert.equal(first[0]!.text, USER_TEXT);
  assert.equal(first[3]!.text, "done");
});

test("google canonical golden: [text, image] multi-part user content splits into text + image cores", () => {
  const msgs = googleToCore({
    contents: [
      {
        role: "user",
        parts: [
          { text: "see this" },
          { inlineData: { mimeType: "image/png", data: IMG_DATA } },
        ],
      },
    ],
  }).msgs;

  assert.equal(msgs.length, 2, "one core per content part");
  assert.equal(msgs[0]!.text, "see this");
  assert.equal(msgs[1]!.text, CANONICAL_IMAGE_TEXT);
  assert.equal(msgs[1]!.imageMediaType, "image/png");
  assert.equal(msgs[1]!.imageBase64, IMG_DATA);
});

test("google canonical golden: identical logical tool args in different key order yield the same id", () => {
  const a = googleToCore({
    contents: [
      { role: "user", parts: [{ text: "go" }] },
      { role: "model", parts: [{ functionCall: { name: "edit", args: { file: "a.ts", line: 3 }, id: "c1" } }] },
    ],
  }).msgs;
  const b = googleToCore({
    contents: [
      { role: "user", parts: [{ text: "go" }] },
      { role: "model", parts: [{ functionCall: { name: "edit", args: { line: 3, file: "a.ts" }, id: "c2" } }] },
    ],
  }).msgs;
  const callA = a.find((m) => m.contentType === "tool-call")!;
  const callB = b.find((m) => m.contentType === "tool-call")!;
  assert.equal(callA.id, callB.id, "canonical args are key-sorted: wire key order is plumbing");
});

test("google canonical golden: deleting one of two sibling tool calls only renumbers its sibling suffix", () => {
  const call = (id: string) => ({ functionCall: { id, name: "grep", args: { q: "same" } } });
  const both = googleToCore({
    contents: [
      { role: "user", parts: [{ text: "go" }] },
      { role: "model", parts: [call("t1"), call("t2")] },
    ],
  }).msgs;
  const onlySecond = googleToCore({
    contents: [
      { role: "user", parts: [{ text: "go" }] },
      { role: "model", parts: [call("t2")] },
    ],
  }).msgs;
  const bothCalls = both.filter((m) => m.contentType === "tool-call").map((m) => m.id);
  const soloCall = onlySecond.filter((m) => m.contentType === "tool-call").map((m) => m.id);
  assert.match(bothCalls[0]!, /^h_[0-9a-f]+$/, "first twin takes the bare base id");
  assert.match(bothCalls[1]!, /_1$/, "second twin takes the _1 suffix");
  assert.equal(bothCalls[1]!.replace(/_1$/, ""), soloCall[0]!);
  assert.notEqual(bothCalls[1], soloCall[0], "suffix renumbers when the earlier twin disappears");
});

test("#3751: one image changing re-mints only its own core, never the sibling", () => {
  const conv = (imgB: string) =>
    googleToCore({
      contents: [
        {
          role: "user",
          parts: [
            { inlineData: { mimeType: "image/png", data: IMG_DATA } },
            { inlineData: { mimeType: "image/png", data: imgB } },
          ],
        },
      ],
    }).msgs;

  const before = conv("c2hvcA==");
  const after = conv("c2hvcEch");
  assert.equal(before.length, 2);
  assert.equal(after.length, 2);
  assert.equal(before[0]!.imageBase64, IMG_DATA);
  assert.equal(after[0]!.id, before[0]!.id, "sibling image id stable");
  assert.notEqual(after[1]!.id, before[1]!.id, "changed image re-mints only itself");
  for (const m of [...before, ...after]) assert.match(m.id, /^h_[0-9a-f]+$/);
});

test("#3751: byte-identical images share the base id and split via the _N ordinal", () => {
  const msgs = googleToCore({
    contents: [
      {
        role: "user",
        parts: [
          { inlineData: { mimeType: "image/png", data: IMG_DATA } },
          { inlineData: { mimeType: "image/png", data: IMG_DATA } },
        ],
      },
    ],
  }).msgs;
  assert.equal(msgs.length, 2);
  assert.match(msgs[0]!.id, /^h_[0-9a-f]+$/, "first duplicate: bare base");
  assert.match(msgs[1]!.id, /^h_[0-9a-f]+_1$/, "second duplicate: _1 ordinal");
});
