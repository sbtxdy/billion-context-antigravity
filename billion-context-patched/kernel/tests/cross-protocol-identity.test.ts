import { test } from "node:test";
import assert from "node:assert/strict";
import { coreToGoogle, googleToCore, type GooglePart, type GoogleRequestBody } from "../src/wire/google.js";
import { CANONICAL_IMAGE_TEXT, deriveCanonicalMessageId } from "../src/wire/identity.js";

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

test("#3751: functionResponse.parts media content-addresses each tool result so evicting earlier images never shifts sibling ids", () => {
  const mkResp = (id: string, part: object) => ({
    role: "user" as const,
    parts: [
      {
        functionResponse: {
          id,
          name: "read_file",
          response: { output: "Showing binary file of type image/png" },
          parts: [part],
        },
      },
    ],
  });

  const full = googleToCore({
    contents: [
      mkResp("c1", { inlineData: { mimeType: "image/png", data: "SU1HX0E=" } }),
      mkResp("c2", { inlineData: { mimeType: "image/png", data: "SU1HX0I=" } }),
      mkResp("c3", { inline_data: { mime_type: "image/jpeg", data: "SU1HX0M=" } }),
      mkResp("c4", { fileData: { mimeType: "image/png", fileUri: "gs://bucket/a.png" } }),
      mkResp("c5", { file_data: { mime_type: "image/png", file_uri: "gs://bucket/b.png" } }),
    ],
  }).msgs;

  assert.equal(full.length, 5);
  assert.equal(new Set(full.map((m) => m.id)).size, 5, "all 5 distinct media tool results must have distinct ids");
  for (const m of full) assert.match(m.id, /^h_[0-9a-f]{16}$/, "no positional _N collision suffix");

  // Evicting the first two tool results must leave siblings 3..5 byte-identical
  const afterEvict = googleToCore({
    contents: [
      { role: "user", parts: [{ functionResponse: { id: "c1", name: "read_file", response: { output: "[evicted]" } } }] },
      mkResp("c3", { inlineData: { mimeType: "image/jpeg", data: "SU1HX0M=" } }),
      mkResp("c4", { fileData: { mimeType: "image/png", fileUri: "gs://bucket/a.png" } }),
      mkResp("c5", { file_data: { mime_type: "image/png", file_uri: "gs://bucket/b.png" } }),
    ],
  }).msgs;

  assert.equal(afterEvict[1]!.id, full[2]!.id, "inlineData and inline_data match and stay immune to earlier evictions");
  assert.equal(afterEvict[2]!.id, full[3]!.id, "fileData id stays identical after earlier evictions");
  assert.equal(afterEvict[3]!.id, full[4]!.id, "file_data id stays identical after earlier evictions");
});

test("#3751: functionResponse.parts duplicates split via _N, multi-part order matters, and text-only tool results keep legacy ids", () => {
  const dupMsgs = googleToCore({
    contents: [
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "c1",
              name: "read_file",
              response: { output: "Showing binary file of type image/png" },
              parts: [{ inlineData: { mimeType: "image/png", data: IMG_DATA } }],
            },
          },
          {
            functionResponse: {
              id: "c2",
              name: "read_file",
              response: { output: "Showing binary file of type image/png" },
              parts: [{ inlineData: { mimeType: "image/png", data: IMG_DATA } }],
            },
          },
        ],
      },
    ],
  }).msgs;
  assert.match(dupMsgs[0]!.id, /^h_[0-9a-f]{16}$/);
  assert.equal(dupMsgs[1]!.id, `${dupMsgs[0]!.id}_1`, "true duplicate media tool results still split via _1");

  const multiAB = googleToCore({
    contents: [
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "m1",
              name: "read_file",
              response: { output: "two images" },
              parts: [
                { inlineData: { mimeType: "image/png", data: "QUFB" } },
                { inlineData: { mimeType: "image/png", data: "QkJC" } },
              ],
            },
          },
        ],
      },
    ],
  }).msgs[0]!;
  const multiBA = googleToCore({
    contents: [
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "m2",
              name: "read_file",
              response: { output: "two images" },
              parts: [
                { inlineData: { mimeType: "image/png", data: "QkJC" } },
                { inlineData: { mimeType: "image/png", data: "QUFB" } },
              ],
            },
          },
        ],
      },
    ],
  }).msgs[0]!;
  assert.notEqual(multiAB.id, multiBA.id, "multi-part media fingerprint preserves part order");

  // Text-only functionResponse (no parts or pure text parts) must keep exact pre-existing id
  const expectedLegacy = deriveCanonicalMessageId("tool", "tool-result", "ok", { toolName: "bash" });
  const plainFr = googleToCore({
    contents: [{ role: "user", parts: [{ functionResponse: { id: "t1", name: "bash", response: { output: "ok" } } }] }],
  }).msgs[0]!;
  const textPartsFr = googleToCore({
    contents: [
      {
        role: "user",
        parts: [{ functionResponse: { id: "t2", name: "bash", response: { output: "ok" }, parts: [{ text: "extra" }] } }],
      },
    ],
  }).msgs[0]!;
  assert.equal(plainFr.id, expectedLegacy);
  assert.equal(textPartsFr.id, expectedLegacy);
});

test("#3751: standalone non-image leftover media (PDF inlineData / fileData) gets content-addressed ids without sibling shift", () => {
  const twoPdfs = googleToCore({
    contents: [
      { role: "user", parts: [{ inlineData: { mimeType: "application/pdf", data: "JVBERi0xLjQKX0E=" } }] },
      { role: "model", parts: [{ text: "ack" }] },
      { role: "user", parts: [{ inlineData: { mimeType: "application/pdf", data: "JVBERi0xLjQKX0I=" } }] },
    ],
  }).msgs;
  const pdfA = twoPdfs[0]!;
  const pdfB = twoPdfs[2]!;
  assert.notEqual(pdfA.id, pdfB.id);
  assert.match(pdfB.id, /^h_[0-9a-f]{16}$/);

  const onlySecond = googleToCore({
    contents: [
      { role: "user", parts: [{ inlineData: { mimeType: "application/pdf", data: "JVBERi0xLjQKX0I=" } }] },
    ],
  }).msgs[0]!;
  assert.equal(onlySecond.id, pdfB.id, "deleting earlier standalone PDF must not shift later PDF id");
});

test("#3751: mixed attachment ids follow payloads across signed text and images without moving parts", () => {
  const text = { text: "compare", thoughtSignature: "signed" };
  const image = { inlineData: { mimeType: "image/png", data: IMG_DATA } };
  const pdf = { fileData: { mimeType: "application/pdf", fileUri: "gs://bucket/a.pdf" } };
  const replacement = { file_data: { mime_type: "application/pdf", file_uri: "gs://bucket/b.pdf" } };
  const decode = (parts: GooglePart[]) => googleToCore({ contents: [{ role: "user", parts }] }).msgs;
  const id = (part: GooglePart) => decode([part])[0]!.id;
  const before = decode([text, pdf]);
  const after = decode([text, replacement]);
  assert.notDeepEqual(before.map((m) => m.id), after.map((m) => m.id), "replacing a PDF invalidates its old fold identity");
  assert.equal(before.length, 1, "trailing PDF remains on the text sidecar");
  assert.equal(after.length, 1);
  for (const [messages, file] of [[before, pdf], [after, replacement]] as const) {
    assert.notEqual(messages[0]!.id, id(text));
    assert.notEqual(messages[0]!.id, id(file));
    assert.deepEqual(coreToGoogle(messages), [{ role: "user", parts: [text, file] }]);
  }
  for (const parts of [[pdf, text, image, replacement], [text, image, pdf], [image, pdf, text]]) {
    const msgs = decode(parts);
    assert.deepEqual(msgs.map((m) => m.id), parts.map(id));
    assert.deepEqual(coreToGoogle(msgs), [{ role: "user", parts }]);
  }
  const combined = before[0]!.id;
  assert.deepEqual(decode([pdf, text, pdf, text, pdf, text]).map((m) => m.id),
    [id(pdf), combined, `${combined}_1`, id(text)]);
});
