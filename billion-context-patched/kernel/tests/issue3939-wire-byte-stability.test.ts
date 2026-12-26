import { test } from "node:test";
import assert from "node:assert/strict";
import { coreToGoogle, googleToCore } from "../src/wire/google.js";

// #3938 / #3939⑥ — wire byte fidelity (Google codec). The upstream prefix
// cache only holds when the SAME logical shape serializes to IDENTICAL bytes
// on every request.

const FC = { functionCall: { name: "f", args: { b: 1, a: 2 } } };
const THOUGHT = { thought: true, text: "hmm", thoughtSignature: "SIG" };
const SIGNED_TEXT = { text: "MT", thoughtSignature: "SIGT" };
const FD = { fileData: { fileUri: "https://x/y.bin" } };

function gRebuild(contents: object[]) {
  return coreToGoogle(googleToCore({ contents } as never).msgs);
}

test("google: model run emits the canonical reasoning → text → tool-call order regardless of input order", () => {
  assert.deepEqual(gRebuild([{ role: "model", parts: [FC, THOUGHT, SIGNED_TEXT] }]), [
    { role: "model", parts: [THOUGHT, SIGNED_TEXT, FC] },
  ]);
});

test("google: movable plain text after a functionResponse leads (#3159)", () => {
  assert.deepEqual(
    gRebuild([
      {
        role: "user",
        parts: [
          { functionResponse: { name: "f", response: { output: "ok" }, id: "c1" } },
          { text: "plain after fr" },
        ],
      },
    ]),
    [
      {
        role: "user",
        parts: [
          { text: "plain after fr" },
          { functionResponse: { name: "f", response: { output: "ok" }, id: "c1" } },
        ],
      },
    ],
  );
});

test("google: signed text after a functionResponse stays put (not movable)", () => {
  assert.deepEqual(
    gRebuild([
      {
        role: "user",
        parts: [
          { functionResponse: { name: "f", response: {}, id: "c1" } },
          { text: "signed", thoughtSignature: "S2" },
        ],
      },
    ]),
    [
      {
        role: "user",
        parts: [
          { functionResponse: { name: "f", response: {}, id: "c1" } },
          { text: "signed", thoughtSignature: "S2" },
        ],
      },
    ],
  );
});

test("google: fileData rides verbatim in its original position on both sides of text", () => {
  const text = { text: "after fd" };
  for (const parts of [[text, FD], [FD, text]]) {
    const contents = [{ role: "user", parts }];
    assert.deepEqual(gRebuild(structuredClone(contents)), contents);
  }
});

const G_SHAPES: [string, { role: string; parts: object[] }][] = [
  ["user-text-filedata", { role: "user", parts: [{ text: "look at" }, FD] }],
  ["user-filedata-text", { role: "user", parts: [FD, { text: "look at" }] }],
  ["model-mixed", { role: "model", parts: [THOUGHT, SIGNED_TEXT, FC] }],
];
for (const [name, first] of G_SHAPES) {
  test(`google: ${name} — appended alternating turn leaves the rebuilt prefix byte-identical`, () => {
    const req1 = gRebuild([first]);
    const req2 = gRebuild([
      first,
      first.role === "model"
        ? { role: "user", parts: [{ text: "next" }] }
        : { role: "model", parts: [{ text: "reply" }] },
    ]);
    assert.equal(req2.length, 2);
    assert.equal(JSON.stringify(req2.slice(0, req1.length)), JSON.stringify(req1));
  });
}

test("google: consecutive same-role contents merge into ONE canonical content (required normalization)", () => {
  // Gemini rejects non-alternating roles, so the merge is mandatory; its
  // output order (reasoning → text → tool-call) is the canonical one. No
  // healthy client ever sends these — this pins the normalization itself.
  assert.deepEqual(
    gRebuild([
      { role: "model", parts: [{ text: "A1" }, FC] },
      { role: "model", parts: [{ text: "B1" }] },
    ]),
    [
      {
        role: "model",
        parts: [{ text: "A1" }, { text: "B1" }, { functionCall: { name: "f", args: { b: 1, a: 2 } } }],
      },
    ],
  );
});

test("google: repeated parses of one body mint identical ids", () => {
  const body = { contents: [{ role: "user", parts: [{ text: "after fd" }, FD] }] };
  const a = googleToCore(body as never).msgs.map((m) => m.id);
  const b = googleToCore(body as never).msgs.map((m) => m.id);
  assert.deepEqual(b, a);
});
