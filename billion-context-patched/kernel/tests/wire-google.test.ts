import { test } from "node:test";
import assert from "node:assert/strict";
import {
  conversationSignalGoogle,
  coreToGoogle,
  googleSystemText,
  googleToCore,
  injectGoogleSystem,
  normalizeGoogleUserPartOrder,
  signLeadingFunctionCall,
  GOOGLE_SIGNATURE_BYPASS,
  type GooglePart,
  type GoogleRequestBody,
} from "../src/wire/google.js";
import { hasUnrecoverableMediaPayload } from "../src/protected.js";
import { extractMediaRefs } from "../src/media-refs.js";
import { createCore } from "../src/compress.js";
import { defaultConfig } from "../src/config.js";
import { createInitialState } from "../src/state.js";

const IMG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
// Gemini 3 attaches an opaque signature to text and thinking parts; the client
// resends it verbatim (and sends this sentinel when its compat required it on
// the first functionCall).
const SENTINEL = "skip_thought_signature_validator";

function ompBody(): GoogleRequestBody {
  return {
    contents: [
      {
        role: "user",
        parts: [
          { text: "run the tests" },
          { inlineData: { mimeType: "image/png", data: IMG } },
        ],
      },
      {
        role: "model",
        parts: [
          {
            thought: true,
            text: "List the files first.",
            thoughtSignature: "sig-think",
          },
          {
            text: "Listing the tree.",
            thoughtSignature: "sig-text",
            videoMetadata: { fps: 24 },
          },
          { executableCode: { language: "PYTHON", code: "print(1)" } },
          {
            functionCall: {
              name: "bash",
              args: { cmd: "ls" },
              id: "call_list",
            },
            thoughtSignature: SENTINEL,
          },
        ],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              name: "bash",
              response: { output: "a.ts\nb.ts" },
              id: "call_list",
            },
          },
          {
            functionResponse: {
              name: "bash",
              response: { output: "second, no id" },
            },
          },
        ],
      },
    ],
    systemInstruction: {
      parts: [{ text: "You are omp." }, { text: "Be terse." }],
    },
    tools: [
      {
        functionDeclarations: [
          { name: "bash", description: "run", parameters: { type: "object" } },
        ],
      },
    ],
    toolConfig: { functionCallingConfig: { mode: "AUTO" } },
    generationConfig: { temperature: 1, maxOutputTokens: 4096 },
  };
}

/** Read `contents` off a body returned by the stripper through a runtime guard,
 *  so a shape regression fails loudly instead of reading undefined. */
function rebuiltContents(body: unknown): unknown[] {
  if (typeof body === "object" && body !== null && "contents" in body) {
    const contents = body.contents;
    if (Array.isArray(contents)) return contents;
  }
  throw new Error("rebuilt body has no contents array");
}

test("google: systemInstruction is hoisted out of the fold space", () => {
  const body = ompBody();
  const flat = googleToCore(body);
  assert.equal(googleSystemText(body), "You are omp.\n\nBe terse.");
  assert.equal(flat.systemText, "You are omp.\n\nBe terse.");
  assert.equal(flat.msgs.filter((m) => m.role === "system").length, 0);
  assert.ok(!flat.msgs.some((m) => (m.text ?? "").includes("You are omp.")));
});

test("google: model maps to assistant, user to user, thought parts to reasoning", () => {
  const { msgs } = googleToCore(ompBody());
  // #3642 canonical granularity: every content part is its own core (the
  // anthropic codec's model), so the [text, image] user content yields two
  // user cores and the model turn yields reasoning + text (the opaque
  // executableCode part rides the preceding text core's raw sidecar).
  assert.deepEqual(
    msgs.map((m) => `${m.role}/${m.contentType}`),
    [
      "user/text",
      "user/text",
      "assistant/reasoning",
      "assistant/text",
      "assistant/tool-call",
      "tool/tool-result",
      "tool/tool-result",
    ],
  );
  assert.equal(msgs[0]!.text, "run the tests");
  assert.equal(msgs[0]!.imageMediaType, undefined);
  assert.equal(msgs[1]!.text, "[image]");
  assert.equal(msgs[1]!.imageMediaType, "image/png");
  assert.equal(msgs[1]!.imageBase64, IMG);
  assert.equal(msgs[2]!.text, "List the files first.");
  assert.equal(msgs[4]!.toolName, "bash");
  assert.equal(msgs[4]!.toolCallId, "call_list");
  assert.equal(msgs[4]!.text, '{"cmd":"ls"}');
  // #3658: google functionResponse single-key {output} objects unwrap into
  // plain text — the tool-result core text is "a.ts\nb.ts", not a JSON blob.
  assert.equal(msgs[5]!.text, "a.ts\nb.ts");
});

test("google: functionResponse parts become tool cores ahead of the user core", () => {
  const body: GoogleRequestBody = {
    contents: [
      {
        role: "user",
        parts: [
          { functionResponse: { name: "bash", response: { output: "ok" } } },
          { text: "and now" },
        ],
      },
    ],
  };
  const { msgs } = googleToCore(body);
  assert.deepEqual(
    msgs.map((m) => `${m.role}/${m.contentType}`),
    ["tool/tool-result", "user/text"],
  );
  assert.equal(msgs[1]!.text, "and now");
});

test("google: full round-trip preserves signatures, ids and unknown part fields", () => {
  const body = ompBody();
  const rebuilt = coreToGoogle(googleToCore(body).msgs);
  // The strongest form: the rebuilt contents ARE the request the client sent.
  assert.deepEqual(rebuilt, body.contents);
  assert.deepEqual(
    rebuilt.map((c) => c.role),
    ["user", "model", "user"],
  );
  const modelParts = rebuilt[1]!.parts;
  assert.deepEqual(modelParts[0], {
    thought: true,
    text: "List the files first.",
    thoughtSignature: "sig-think",
  });
  assert.equal(modelParts[1]!.thoughtSignature, "sig-text");
  assert.deepEqual(modelParts[1]!.videoMetadata, { fps: 24 });
  assert.deepEqual(modelParts[2]!.executableCode, {
    language: "PYTHON",
    code: "print(1)",
  });
  assert.equal(modelParts[3]!.thoughtSignature, SENTINEL);
  assert.deepEqual(modelParts[3]!.functionCall, {
    name: "bash",
    args: { cmd: "ls" },
    id: "call_list",
  });
  const userParts = rebuilt[2]!.parts;
  assert.deepEqual(userParts[0]!.functionResponse, {
    name: "bash",
    response: { output: "a.ts\nb.ts" },
    id: "call_list",
  });
  assert.deepEqual(userParts[1]!.functionResponse, {
    name: "bash",
    response: { output: "second, no id" },
  });
});

test("google: rebuilt contents alternate roles (consecutive same-side cores merge)", () => {
  const body: GoogleRequestBody = {
    contents: [
      { role: "user", parts: [{ text: "one" }] },
      { role: "user", parts: [{ text: "two" }] },
      { role: "model", parts: [{ text: "a" }] },
      { role: "model", parts: [{ text: "b" }] },
      { role: "user", parts: [{ text: "three" }] },
    ],
  };
  const { msgs } = googleToCore(body);
  const contents = coreToGoogle(msgs);
  assert.deepEqual(
    contents.map((c) => c.role),
    ["user", "model", "user"],
  );
  assert.deepEqual(contents[0]!.parts, [{ text: "one" }, { text: "two" }]);
  assert.deepEqual(contents[1]!.parts, [{ text: "a" }, { text: "b" }]);
  assert.ok(contents.length < msgs.length);
  for (let i = 1; i < contents.length; i++)
    assert.notEqual(contents[i]!.role, contents[i - 1]!.role);
});

test("google: model content rebuilds parts in reasoning/text/tool-call order", () => {
  const body: GoogleRequestBody = {
    contents: [
      { role: "user", parts: [{ text: "go" }] },
      {
        role: "model",
        parts: [
          { functionCall: { name: "read", args: { path: "a" }, id: "c1" } },
          { text: "after the call" },
          { thought: true, text: "thinking" },
        ],
      },
    ],
  };
  const contents = coreToGoogle(googleToCore(body).msgs);
  assert.deepEqual(contents[1]!.parts, [
    { thought: true, text: "thinking" },
    { text: "after the call" },
    { functionCall: { name: "read", args: { path: "a" }, id: "c1" } },
  ]);
});

test("google: ids and synthesized toolCallIds are deterministic across passes", () => {
  const first = googleToCore(ompBody());
  const second = googleToCore(structuredClone(ompBody()));
  assert.deepEqual(first.msgs, second.msgs);
  assert.deepEqual(
    first.msgs.map((m) => m.id),
    second.msgs.map((m) => m.id),
  );
  assert.deepEqual(
    first.msgs.map((m) => m.toolCallId),
    second.msgs.map((m) => m.toolCallId),
  );
});

test("google: a functionResponse without an id pairs with the earliest unmatched call", () => {
  const body: GoogleRequestBody = {
    contents: [
      { role: "user", parts: [{ text: "go" }] },
      {
        role: "model",
        parts: [
          { functionCall: { name: "grep", args: { q: "x" } } },
          { functionCall: { name: "grep", args: { q: "y" } } },
        ],
      },
      {
        role: "user",
        parts: [
          { functionResponse: { name: "grep", response: { output: "hit" } } },
        ],
      },
    ],
  };
  const calls = googleToCore(body).msgs.filter(
    (m) => m.contentType === "tool-call",
  );
  const result = googleToCore(body).msgs.find(
    (m) => m.contentType === "tool-result",
  );
  assert.equal(calls[0]!.toolCallId, result!.toolCallId);
  assert.notEqual(calls[0]!.toolCallId, calls[1]!.toolCallId);
  assert.equal(
    result!.toolCallId,
    googleToCore(structuredClone(body)).msgs.find(
      (m) => m.contentType === "tool-result",
    )!.toolCallId,
  );
});

test("google: sidecar signature and image rebuild a core that lost its raw parts", () => {
  const { msgs } = googleToCore(ompBody());
  // Simulate a core whose raw parts array is gone (a host-set message), where
  // only the scalar sidecars remain.
  const rebuilt = coreToGoogle(msgs.map(({ rawGoogleParts, ...rest }) => rest));
  // #3642: the [text, image] user run rebuilds as ONE content with the
  // text part first and the image core's sidecar re-rendered as inlineData
  // (the "[image]" marker never re-renders as a text part).
  assert.deepEqual(rebuilt[0]!.parts, [
    { text: "run the tests" },
    { inlineData: { mimeType: "image/png", data: IMG } },
  ]);
  assert.deepEqual(rebuilt[1]!.parts, [
    {
      text: "List the files first.",
      thought: true,
      thoughtSignature: "sig-think",
    },
    { text: "Listing the tree.", thoughtSignature: "sig-text" },
    {
      functionCall: { name: "bash", args: { cmd: "ls" }, id: "call_list" },
      thoughtSignature: SENTINEL,
    },
  ]);
  assert.deepEqual(rebuilt[2]!.parts, [
    {
      functionResponse: {
        name: "bash",
        response: { output: "a.ts\nb.ts" },
        id: "call_list",
      },
    },
    {
      functionResponse: {
        name: "bash",
        response: { output: "second, no id" },
        id: msgs[6]!.toolCallId,
      },
    },
  ]);
});

test("conversationSignalGoogle prefers the header over the content fingerprint", () => {
  const body = ompBody();
  assert.equal(conversationSignalGoogle(body, "  sess-42  "), "sess-42");
  const fingerprint = conversationSignalGoogle(body);
  assert.equal(fingerprint, conversationSignalGoogle(structuredClone(body)));
  assert.notEqual(
    fingerprint,
    conversationSignalGoogle({
      contents: [{ role: "user", parts: [{ text: "other" }] }],
    }),
  );
});

test("injectGoogleSystem goes into the leading user content, else prepends one", () => {
  const contents = [{ role: "user", parts: [{ text: "hi" }] }];
  assert.deepEqual(injectGoogleSystem(contents, ["S"]), [
    { role: "user", parts: [{ text: "S" }, { text: "hi" }] },
  ]);
  assert.deepEqual(
    injectGoogleSystem([{ role: "model", parts: [{ text: "m" }] }], ["S"]),
    [
      { role: "user", parts: [{ text: "S" }] },
      { role: "model", parts: [{ text: "m" }] },
    ],
  );
  assert.equal(injectGoogleSystem(contents, []), contents);
});

test("google: edited core text re-renders plain while sibling raw parts and signature survive", () => {
  const body: GoogleRequestBody = {
    contents: [
      { role: "user", parts: [{ text: "go" }] },
      {
        role: "model",
        parts: [
          { text: "hello", thoughtSignature: "sig-t" },
          { videoMetadata: { startOffset: 0 } },
        ],
      },
    ],
  };
  const { msgs } = googleToCore(body);
  const modelText = msgs.find(
    (m) => m.role === "assistant" && m.contentType === "text",
  )!;
  assert.equal(modelText.googleThoughtSignature, "sig-t");
  modelText.text = "hello [m00002]";
  const contents = coreToGoogle(msgs);
  assert.deepEqual(contents[1]!.parts, [
    { text: "hello [m00002]", thoughtSignature: "sig-t" },
    { videoMetadata: { startOffset: 0 } },
  ]);
});

test("normalizeGoogleUserPartOrder: stable partition; signed/thought/non-text parts never move", () => {
  const fr: GooglePart = {
    functionResponse: { name: "add", response: { result: 66 }, id: "c1" },
  };
  const pure: GooglePart[] = [
    { text: "hello" },
    { inlineData: { mimeType: "image/png", data: "x" } },
  ];
  assert.equal(normalizeGoogleUserPartOrder(pure), pure);
  assert.deepEqual(
    normalizeGoogleUserPartOrder([
      fr,
      { text: "nudge" },
      { inlineData: { mimeType: "image/png", data: "x" } },
      { text: "more" },
    ]),
    [
      { text: "nudge" },
      { text: "more" },
      fr,
      { inlineData: { mimeType: "image/png", data: "x" } },
    ],
  );
  const signed: GooglePart = { text: "signed", thoughtSignature: "sig" };
  const thought: GooglePart = { text: "thinking", thought: true };
  assert.deepEqual(
    normalizeGoogleUserPartOrder([fr, signed, thought, { text: "plain" }]),
    [{ text: "plain" }, fr, signed, thought],
  );
});

test("coreToGoogle rebuilds a mixed user run with plain text before functionResponse parts (#3159)", () => {
  const body: GoogleRequestBody = {
    contents: [
      { role: "user", parts: [{ text: "go" }] },
      {
        role: "model",
        parts: [{ functionCall: { name: "add", args: { a: 37, b: 29 }, id: "c1" } }],
      },
      {
        role: "user",
        parts: [
          { functionResponse: { name: "add", response: { result: 66 }, id: "c1" } },
          { text: "nudge" },
        ],
      },
    ],
  };
  const contents = coreToGoogle(googleToCore(body).msgs);
  assert.deepEqual(contents[2]!.parts, [
    { text: "nudge" },
    { functionResponse: { name: "add", response: { result: 66 }, id: "c1" } },
  ]);
});

test("an already-safe user part order round-trips byte-identical through coreToGoogle (#3159)", () => {
  const body: GoogleRequestBody = {
    contents: [
      { role: "user", parts: [{ text: "go" }] },
      {
        role: "model",
        parts: [{ functionCall: { name: "add", args: { a: 37, b: 29 }, id: "c1" } }],
      },
      {
        role: "user",
        parts: [
          { text: "nudge" },
          { functionResponse: { name: "add", response: { result: 66 }, id: "c1" } },
        ],
      },
    ],
  };
  assert.deepEqual(coreToGoogle(googleToCore(body).msgs), body.contents);
});

test("normalizeGoogleUserPartOrder: Claude-family target keeps natural responses-first order (#5390)", () => {
  const fr: GooglePart = {
    functionResponse: { name: "add", response: { result: 66 }, id: "c1" },
  };
  const parts: GooglePart[] = [fr, { text: "nudge" }];
  assert.deepEqual(normalizeGoogleUserPartOrder(parts), [
    { text: "nudge" },
    fr,
  ]);
  // Anthropic-behind-Google needs tool_result(functionResponse) to LEAD the user
  // message — the input order is returned byte-for-byte (same reference).
  for (const m of ["claude-opus-4-8", "Claude-Sonnet-4-6"]) {
    assert.equal(normalizeGoogleUserPartOrder(parts, { model: m }), parts);
  }
});

test("coreToGoogle: Claude-family target emits functionResponse before text (#5390)", () => {
  const body: GoogleRequestBody = {
    contents: [
      { role: "user", parts: [{ text: "go" }] },
      {
        role: "model",
        parts: [{ functionCall: { name: "add", args: { a: 37, b: 29 }, id: "c1" } }],
      },
      {
        role: "user",
        parts: [
          { functionResponse: { name: "add", response: { result: 66 }, id: "c1" } },
          { text: "nudge" },
        ],
      },
    ],
  };
  const contents = coreToGoogle(googleToCore(body).msgs, { model: "claude-opus-4-8" });
  assert.deepEqual(contents[2]!.parts, [
    { functionResponse: { name: "add", response: { result: 66 }, id: "c1" } },
    { text: "nudge" },
  ]);
});

function parallelBatchBody(): GoogleRequestBody {
  return {
    contents: [
      { role: "user", parts: [{ text: "go" }] },
      {
        role: "model",
        parts: [
          { functionCall: { name: "read_file", args: { path: "a" } }, thoughtSignature: "SIG-HEAD" },
          { functionCall: { name: "manage_task", args: { op: "list" } } },
          { functionCall: { name: "manage_task", args: { op: "add" } } },
        ],
      },
      {
        role: "user",
        parts: [
          { functionResponse: { name: "read_file", response: { output: "a" } } },
          { functionResponse: { name: "manage_task", response: { output: "list" } } },
          { functionResponse: { name: "manage_task", response: { output: "add" } } },
        ],
      },
    ],
  };
}

test("coreToGoogle: a fold that drops the signed head of a parallel batch still leads with a signed call", () => {
  const body = parallelBatchBody();
  body.contents.push(
    { role: "model", parts: [{ functionCall: { name: "ls", args: {} }, thoughtSignature: "SIG-LATER" }] },
    { role: "user", parts: [{ functionResponse: { name: "ls", response: { output: "." } } }] },
  );
  const msgs = googleToCore(body).msgs;
  const calls = msgs.filter((m) => m.contentType === "tool-call");
  const results = msgs.filter((m) => m.contentType === "tool-result");
  const covered = new Set([calls[0], calls[1], results[0], results[1]]);
  const kept = msgs.filter((m) => !covered.has(m));
  const contents = coreToGoogle([
    kept[0]!,
    { id: "sum", role: "user", contentType: "text", text: "summary" },
    ...kept.slice(1),
  ] as typeof msgs);
  const model = contents.filter((c) => c.role === "model");
  assert.equal(model[0]!.parts[0]!.functionCall!.name, "manage_task");
  assert.equal(model[0]!.parts[0]!.thoughtSignature, GOOGLE_SIGNATURE_BYPASS);
  assert.equal(model[1]!.parts[0]!.thoughtSignature, "SIG-LATER");
});

test("coreToGoogle: an intact signed parallel batch round-trips byte-identical", () => {
  const body = parallelBatchBody();
  assert.deepEqual(coreToGoogle(googleToCore(body).msgs), body.contents);
});

test("coreToGoogle: an unsigned history is never given a bypass signature", () => {
  const body = parallelBatchBody();
  delete body.contents[1]!.parts[0]!.thoughtSignature;
  assert.deepEqual(coreToGoogle(googleToCore(body).msgs), body.contents);
});

test("coreToGoogle: a Gemini 3+ target signs the surviving head even when no signature is left", () => {
  const body = parallelBatchBody();
  const msgs = googleToCore(body).msgs.filter(
    (m) => !(m.contentType === "tool-call" && m.toolName === "read_file"),
  );
  const model = coreToGoogle(msgs, { model: "gemini-4-carbon-high" }).find((c) => c.role === "model")!;
  assert.equal(model.parts[0]!.thoughtSignature, GOOGLE_SIGNATURE_BYPASS);
  assert.equal(model.parts[1]!.thoughtSignature, undefined);
});

test("signLeadingFunctionCall: only an unsigned model content on a signing target changes", () => {
  const head: GooglePart = { functionCall: { name: "f", args: {} } };
  const sib: GooglePart = { functionCall: { name: "g", args: {} } };
  const text: GooglePart = { text: "t" };
  const signedHead: GooglePart = { functionCall: { name: "f", args: {} }, thoughtSignature: "S" };
  const signedThought: GooglePart = { thought: true, text: "x", thoughtSignature: "S" };
  assert.deepEqual(signLeadingFunctionCall([text, head, sib], { signing: true }), [
    text,
    { ...head, thoughtSignature: GOOGLE_SIGNATURE_BYPASS },
    sib,
  ]);
  assert.deepEqual(signLeadingFunctionCall([head, sib], { model: "gemini-3.8-flash-high" })[0], {
    ...head,
    thoughtSignature: GOOGLE_SIGNATURE_BYPASS,
  });
  assert.equal(signLeadingFunctionCall([head, sib], { signing: false })[0], head);
  assert.equal(signLeadingFunctionCall([head, sib])[0], head);
  assert.equal(signLeadingFunctionCall([head, sib], { model: "gemini-2.5-pro" })[0], head);
  assert.equal(signLeadingFunctionCall([signedHead, sib], { signing: true })[0], signedHead);
  assert.equal(signLeadingFunctionCall([signedThought, head], { signing: true })[1], head);
  assert.equal(
    signLeadingFunctionCall([head, sib], { signing: true, model: "claude-opus-4-6-thinking" })[0],
    head,
  );
  assert.deepEqual(signLeadingFunctionCall([text], { signing: true }), [text]);
});

test("coreToGoogle: projects emergencyTruncate and appended [ACP absorb] prompts into functionResponse.response", async () => {
  const { truncateLargeToolOutputs } = await import("../src/truncate-tools.ts");
  const { appendAbsorbPrompts } = await import("../src/absorb.ts");
  const { createInitialState, defaultConfig } = await import("../src/index.ts");

  // 1. truncateLargeToolOutputs projection across output / result / multi-field response shapes
  const hugeA = "alpha-line-".repeat(1200);
  const hugeB = "beta-line-".repeat(1200);
  const body: GoogleRequestBody = {
    contents: [
      { role: "user", parts: [{ text: "inspect logs" }] },
      {
        role: "model",
        parts: [
          { functionCall: { id: "c_a", name: "read_file", args: { path: "a.ts" } } },
          { functionCall: { id: "c_b", name: "bash", args: { cmd: "test" } } },
        ],
      },
      {
        role: "user",
        parts: [
          { functionResponse: { id: "c_a", name: "read_file", response: { output: hugeA, exitCode: 0 } } },
          { functionResponse: { id: "c_b", name: "bash", response: { result: hugeB } } },
        ],
      },
      { role: "model", parts: [{ text: "tail reply" }] },
    ],
  };
  const { msgs } = googleToCore(body);
  const cfg = defaultConfig(10_000);
  const trunc = truncateLargeToolOutputs(
    msgs,
    13_000,
    cfg,
    (t) => Math.ceil(t.length / 4),
    { protectRecentMessages: 1, minOutputTokens: 200, keepPrefixChars: 400, keepSuffixChars: 400 },
  );
  assert.equal(trunc.truncatedCount, 2, "truncateLargeToolOutputs must clip both oversized tool results");
  const rebuilt = coreToGoogle(trunc.messages as typeof msgs);
  const frParts = rebuilt[2]!.parts;
  const respA = frParts[0]!.functionResponse!.response as Record<string, unknown>;
  const respB = frParts[1]!.functionResponse!.response as Record<string, unknown>;
  assert.ok(typeof respA.output === "string" && respA.output.includes("[truncated for context space]"), "output field must reflect emergency truncation");
  assert.ok((respA.output as string).length < hugeA.length / 2, "outbound Google payload must actually shrink");
  assert.equal(respA.exitCode, 0, "sibling non-text response metadata must stay intact");
  assert.equal(frParts[0]!.functionResponse!.id, "c_a");
  assert.ok(typeof respB.result === "string" && respB.result.includes("[truncated for context space]"), "result field must reflect emergency truncation");

  // 2. [ACP absorb] prompt projection onto text + media functionResponse (preserving inlineData parts)
  const mediaBody: GoogleRequestBody = {
    contents: [
      { role: "user", parts: [{ text: "take screenshot" }] },
      { role: "model", parts: [{ functionCall: { id: "c_img", name: "screenshot", args: {} } }] },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "c_img",
              name: "screenshot",
              response: { output: "captured screenshot ok" },
              parts: [{ inlineData: { mimeType: "image/png", data: IMG } }],
            },
          },
        ],
      },
    ],
  };
  const mediaMsgs = googleToCore(mediaBody).msgs;
  const state = createInitialState();
  state.messageRefs = {
    next: 4,
    byRaw: { [mediaMsgs[2]!.id]: "m00003" },
    byRef: { m00003: mediaMsgs[2]!.id },
  };
  const absorbCfg = {
    ...defaultConfig(100_000),
    absorb: { enabled: true, mediaOnly: true, toolName: "absorb", minToolTokens: 1, contextThresholdPct: 0, excludeTools: [] },
  };
  const absorbed = appendAbsorbPrompts(
    mediaMsgs,
    state,
    absorbCfg,
    50_000,
    (t) => Math.ceil(t.length / 4),
  );
  assert.equal(absorbed.promptedCount, 1, "appendAbsorbPrompts must append to media tool result");
  const rebuiltMedia = coreToGoogle(absorbed.messages as typeof mediaMsgs);
  const mediaFr = rebuiltMedia[2]!.parts[0]!.functionResponse!;
  const mediaOut = (mediaFr.response as Record<string, unknown>).output as string;
  assert.ok(mediaOut.includes("[ACP absorb]"), `outbound functionResponse must carry [ACP absorb], got: ${mediaOut}`);
  assert.ok(mediaOut.includes("m00003"), "outbound [ACP absorb] must cite canonical ref");
  assert.deepEqual(mediaFr.parts, [{ inlineData: { mimeType: "image/png", data: IMG } }], "inline media part must stay intact");
});

test("AC-H4: google snake_case inline_data / file_data matches camelCase inlineData / fileData across wire, protection, and media-refs", () => {
  const variants: Array<{
    label: string;
    inlinePart: GooglePart;
    filePart: GooglePart;
    ephemeralFilePart: GooglePart;
  }> = [
    {
      label: "camelCase",
      inlinePart: { inlineData: { mimeType: "image/png", data: IMG } },
      filePart: { fileData: { fileUri: "https://files.example.com/report.pdf", mimeType: "application/pdf" } },
      ephemeralFilePart: { fileData: { fileUri: "https://files.example.com/signed.pdf?X-Amz-Signature=deadbeef", mimeType: "application/pdf" } },
    },
    {
      label: "snake_case",
      inlinePart: { inline_data: { mime_type: "image/png", data: IMG } },
      filePart: { file_data: { file_uri: "https://files.example.com/report.pdf", mime_type: "application/pdf" } },
      ephemeralFilePart: { file_data: { file_uri: "https://files.example.com/signed.pdf?X-Amz-Signature=deadbeef", mime_type: "application/pdf" } },
    },
  ];

  for (const v of variants) {
    const flat = googleToCore({
      contents: [
        { role: "user", parts: [{ text: "check" }, v.inlinePart] },
        { role: "model", parts: [{ text: "ok" }] },
        { role: "user", parts: [v.filePart] },
        { role: "model", parts: [{ text: "ok2" }] },
        { role: "user", parts: [v.ephemeralFilePart] },
      ],
    });
    const imgMsg = flat.msgs.find((m) => m.imagePart === true);
    assert.ok(imgMsg, `${v.label}: inline image must decode as imagePart`);
    assert.equal(imgMsg!.imageMediaType, "image/png");
    assert.equal(imgMsg!.imageBase64, IMG);

    const fileMsg = flat.msgs[3]!;
    assert.deepEqual(
      extractMediaRefs(fileMsg),
      ["https://files.example.com/report.pdf"],
      `${v.label}: extractMediaRefs must extract fileUri/file_uri`,
    );
    assert.equal(
      hasUnrecoverableMediaPayload(fileMsg),
      false,
      `${v.label}: durable file ref is ref-recoverable`,
    );

    const ephemMsg = flat.msgs[5]!;
    assert.deepEqual(extractMediaRefs(ephemMsg), [], `${v.label}: signed ephemeral URL is not a durable handle`);
    assert.equal(
      hasUnrecoverableMediaPayload(ephemMsg),
      true,
      `${v.label}: ephemeral fileData/file_data must be marked unrecoverable so it cannot be silently folded away`,
    );
  }
});

test("textless signed thought parts route through reasoning channel, stay untagged, keep order, and avoid injecting text field", () => {
  const core = createCore();
  for (const [label, secondModelPart] of [
    ["preceding-text", { text: "Visible answer text." }],
    ["preceding-functionCall", { functionCall: { name: "read_file", args: { path: "a.ts" }, id: "fc_1" } }],
  ] as const) {
    const body: GoogleRequestBody = {
      contents: [
        { role: "user", parts: [{ text: "Start task" }] },
        {
          role: "model",
          parts: [
            { thought: true, thoughtSignature: "sig_opaque_only" },
            secondModelPart,
          ],
        },
        ...(label === "preceding-functionCall"
          ? [
              {
                role: "user" as const,
                parts: [{ functionResponse: { name: "read_file", id: "fc_1", response: { output: "file body" } } }],
              },
            ]
          : []),
      ],
    };

    const flat = googleToCore(body);
    const reasoningMsg = flat.msgs.find((m) => m.contentType === "reasoning");
    assert.ok(reasoningMsg, `${label}: textless signed thought part must produce a reasoning core`);
    assert.equal(reasoningMsg!.text, "");
    assert.equal(reasoningMsg!.googleThoughtSignature, "sig_opaque_only");
    assert.equal(
      flat.msgs.filter((m) => m.role === "assistant").indexOf(reasoningMsg!),
      0,
      `${label}: reasoning core must precede sibling assistant payload`,
    );

    const turnOut = core.processTurn({
      messages: flat.msgs,
      state: createInitialState(),
      config: defaultConfig(200_000),
      tokenCount: 1_000,
      renderTags: "text-only",
    });
    const renderedReasoning = turnOut.messages.find((m) => m.id === reasoningMsg!.id);
    assert.ok(renderedReasoning);
    assert.equal(renderedReasoning!.text, "", `${label}: render-refs must not inject <acp> tag onto textless thought`);

    const rebuilt = coreToGoogle(turnOut.messages as typeof flat.msgs, { model: "gemini-3-pro-preview" });
    const modelTurn = rebuilt.find((c) => c.role === "model")!;
    assert.equal(modelTurn.parts[0]!.thought, true, `${label}: thought part must remain first`);
    assert.equal(modelTurn.parts[0]!.thoughtSignature, "sig_opaque_only");
    assert.equal(Object.hasOwn(modelTurn.parts[0]!, "text"), false, `${label}: must not synthesize empty text field`);
    if (label === "preceding-text") {
      assert.ok(typeof modelTurn.parts[1]?.text === "string" && modelTurn.parts[1]!.text.includes("Visible answer text."));
    } else {
      assert.equal(modelTurn.parts[1]?.functionCall?.name, "read_file");
    }
  }
});
