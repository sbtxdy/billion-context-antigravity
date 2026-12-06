import { test } from "node:test";
import assert from "node:assert/strict";
import { hideConsumedCompressCalls } from "../src/hide-consumed.js";
import { createInitialState } from "../src/state.js";
import { coreToGoogle, googleToCore, type GoogleRequestBody } from "../src/wire/google.js";
import type { BiliMessage } from "../src/wire/bili-message.js";
import type { CompressionBlock, CompressionState } from "../src/types.js";

function block(overrides: Partial<CompressionBlock>): CompressionBlock {
  return {
    blockId: "b0",
    runId: "r0",
    tier: 1,
    summary: "summary",
    directMessageIds: [],
    effectiveMessageIds: [],
    directBlockIds: [],
    compressedTokens: 1000,
    createdAt: 1000,
    survivedCount: 0,
    generation: "young",
    active: true,
    ...overrides,
  };
}

test("#8153 Google wire: aged line-form compress call and receipt shrink on outbound Google parts while newest stays full", () => {
  const longA = "a".repeat(12_000);
  const longReceiptA = `[Compressed m00001–m00010 setup → 1 block(s), ~3000 tokens saved.\n · b1 full summary ${"R".repeat(4_000)}]`;
  const longB = "b".repeat(12_000);
  const longReceiptB = `[Compressed m00011–m00020 second → 1 block(s), ~3000 tokens saved.\n · b2 full summary ${"S".repeat(4_000)}]`;

  const body: GoogleRequestBody = {
    contents: [
      { role: "user", parts: [{ text: "start task" }] },
      {
        role: "model",
        parts: [
          {
            functionCall: {
              id: "callA",
              name: "compress",
              args: { content: `m00001–m00010 setup\n${longA}` },
            },
          },
        ],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "callA",
              name: "compress",
              response: { output: longReceiptA },
            },
          },
          { text: "continue task" },
        ],
      },
      {
        role: "model",
        parts: [
          {
            functionCall: {
              id: "callB",
              name: "compress",
              args: { content: `m00011–m00020 second\n${longB}` },
            },
          },
        ],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "callB",
              name: "compress",
              response: { output: longReceiptB },
            },
          },
          { text: "wrap up" },
        ],
      },
    ],
  };

  const state: CompressionState = createInitialState();
  state.blocks.push(
    block({
      blockId: "b1",
      compressCallId: "callA",
      startRef: "m00001",
      endRef: "m00010",
    }),
    block({
      blockId: "b2",
      compressCallId: "callB",
      startRef: "m00011",
      endRef: "m00020",
    }),
  );

  const { msgs } = googleToCore(body);
  const { messages: hidden } = hideConsumedCompressCalls(state, msgs);
  const outbound = coreToGoogle(hidden as BiliMessage[]);

  // Model turn 1 (callA): functionCall.args must shrink to the recall-pointer stub,
  // preserving name and id.
  const callAPart = outbound[1]!.parts[0]!.functionCall!;
  assert.equal(callAPart.name, "compress");
  assert.equal(callAPart.id, "callA");
  const argsA = callAPart.args as { content?: string };
  assert.ok(
    typeof argsA.content === "string" &&
      argsA.content.startsWith("[stale compress — summary archived in block(s) b1"),
    `expected aged callA args to project stub, got: ${JSON.stringify(argsA).slice(0, 200)}`,
  );
  assert.ok(
    argsA.content.includes('decompress({ blockId: "b1" })'),
    argsA.content,
  );
  assert.ok(JSON.stringify(callAPart.args).length < 400);

  // User turn 2 (callA receipt): functionResponse.response.output must shrink to the
  // recall-pointer stub, preserving name and id (note: text-first normalization puts
  // "continue task" before functionResponse).
  const frAPart = outbound[2]!.parts.find((p) => p.functionResponse)!.functionResponse!;
  assert.equal(frAPart.name, "compress");
  assert.equal(frAPart.id, "callA");
  const respA = frAPart.response as { output?: string };
  assert.ok(
    typeof respA.output === "string" &&
      respA.output.startsWith("[Compressed — stale pair retired to a recall pointer;"),
    `expected aged callA response to project stub, got: ${JSON.stringify(respA).slice(0, 200)}`,
  );
  assert.ok(respA.output.includes("b1"), respA.output);
  assert.ok(JSON.stringify(frAPart.response).length < 400);

  // Latest successful pair (callB): args and response remain completely un-stubbed.
  const callBPart = outbound[3]!.parts[0]!.functionCall!;
  assert.equal(callBPart.id, "callB");
  assert.equal(
    (callBPart.args as { content: string }).content,
    `m00011–m00020 second\n${longB}`,
  );
  const frBPart = outbound[4]!.parts.find((p) => p.functionResponse)!.functionResponse!;
  assert.equal(frBPart.id, "callB");
  assert.equal((frBPart.response as { output: string }).output, longReceiptB);
});

test("#8153 Google wire: tag-prefixed stubbed call text and signed call parts preserve JSON args and thoughtSignature", () => {
  const longA = "x".repeat(8_000);
  const longB = "y".repeat(8_000);
  const body: GoogleRequestBody = {
    contents: [
      { role: "user", parts: [{ text: "work" }] },
      {
        role: "model",
        parts: [
          {
            functionCall: {
              id: "callSig",
              name: "compress",
              args: { content: `m00001–m00005 signed\n${longA}` },
            },
            thoughtSignature: "SIG_AGED_ANCHOR",
          },
          {
            functionCall: {
              id: "callUnsigned",
              name: "compress",
              args: { content: `m00006–m00010 unsigned\n${longA}` },
            },
          },
        ],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "callSig",
              name: "compress",
              response: { output: "[Compressed m00001–m00005 → 1 block(s)]" },
            },
          },
          {
            functionResponse: {
              id: "callUnsigned",
              name: "compress",
              response: { output: "[Compressed m00006–m00010 → 1 block(s)]" },
            },
          },
        ],
      },
      {
        role: "model",
        parts: [
          {
            functionCall: {
              id: "callLatest",
              name: "compress",
              args: { content: `m00011–m00015 latest\n${longB}` },
            },
          },
        ],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "callLatest",
              name: "compress",
              response: { output: "[Compressed m00011–m00015 → 1 block(s)]" },
            },
          },
        ],
      },
    ],
  };

  const state: CompressionState = createInitialState();
  state.blocks.push(
    block({
      blockId: "b1",
      compressCallId: "callSig",
      startRef: "m00001",
      endRef: "m00005",
      active: false, // inactive front anchor: kept by isSignatureAnchorAt + signed guard
    }),
    block({
      blockId: "b2",
      compressCallId: "callUnsigned",
      startRef: "m00006",
      endRef: "m00010",
    }),
    block({
      blockId: "b3",
      compressCallId: "callLatest",
      startRef: "m00011",
      endRef: "m00015",
    }),
  );

  const { msgs } = googleToCore(body);
  // Also simulate a tag-prefixed call text on the unsigned aged call.
  const taggedMsgs = msgs.map((m) =>
    m.toolCallId === "callUnsigned" && m.contentType === "tool-call"
      ? { ...m, text: `<acp tokens="2K" type="compress">m00020</acp>\n${m.text}` }
      : m,
  );
  const { messages: hidden } = hideConsumedCompressCalls(state, taggedMsgs);
  const outbound = coreToGoogle(hidden as BiliMessage[]);

  const model1Parts = outbound[1]!.parts;
  assert.equal(model1Parts[0]!.functionCall!.id, "callSig");
  assert.equal(model1Parts[0]!.thoughtSignature, "SIG_AGED_ANCHOR");
  assert.equal(
    (model1Parts[0]!.functionCall!.args as { content: string }).content,
    `m00001–m00005 signed\n${longA}`,
  );

  assert.equal(model1Parts[1]!.functionCall!.id, "callUnsigned");
  const stubbedUnsignedArgs = model1Parts[1]!.functionCall!.args as {
    content: string;
  };
  assert.ok(
    stubbedUnsignedArgs.content.startsWith("[stale compress — summary archived in block(s) b2"),
    JSON.stringify(stubbedUnsignedArgs),
  );

  // Direct projection unit check: if toolCallPart receives a rawGoogleParts call
  // WITH a thoughtSignature AND a stubbed m.text, it preserves thoughtSignature
  // while updating args.
  const directSignedStub: BiliMessage = {
    id: "direct-1",
    role: "assistant",
    contentType: "tool-call",
    toolName: "compress",
    toolCallId: "c-direct",
    googleThoughtSignature: "SIG_PRESERVED",
    text: `<acp tokens="20" type="compress">m00005</acp>\n${JSON.stringify({ content: '[stale compress — summary archived in block(s) b1; restore with decompress({ blockId: "b1" })]' })}`,
    rawGoogleParts: [
      {
        functionCall: {
          id: "c-direct",
          name: "compress",
          args: { content: `m00001–m00005 old\n${"z".repeat(4_000)}` },
        },
        thoughtSignature: "SIG_PRESERVED",
      },
    ],
  };
  const directOut = coreToGoogle([directSignedStub]);
  assert.equal(directOut[0]!.parts[0]!.thoughtSignature, "SIG_PRESERVED");
  assert.equal(directOut[0]!.parts[0]!.functionCall!.id, "c-direct");
  assert.deepEqual(directOut[0]!.parts[0]!.functionCall!.args, {
    content:
      '[stale compress — summary archived in block(s) b1; restore with decompress({ blockId: "b1" })]',
  });
});

test("#8153 Google wire: non-stub calls with text mentioning stale marker stay untouched (fast path)", () => {
  const body: GoogleRequestBody = {
    contents: [
      { role: "user", parts: [{ text: "edit code" }] },
      {
        role: "model",
        parts: [
          {
            functionCall: {
              id: "call_edit",
              name: "write_file",
              args: {
                path: "notes.ts",
                content: 'const marker = "[stale compress — summary archived";',
              },
            },
            thoughtSignature: "SIG_EDIT",
          },
        ],
      },
    ],
  };

  const { msgs } = googleToCore(body);
  const outbound = coreToGoogle(msgs);
  assert.deepEqual(outbound, body.contents);
});

test("#8153 Google wire: tag-prefixed retired tool-result stub still projects onto response.output", () => {
  const directTaggedResult: BiliMessage = {
    id: "direct-res-1",
    role: "tool",
    contentType: "tool-result",
    toolName: "compress",
    toolCallId: "c-res-1",
    text: `<acp tokens="24" type="compress">m00006</acp>\n[Compressed — stale pair retired to a recall pointer; summary archived in block(s) b1, restore with decompress; see the block ledger above for the full record`,
    rawGoogleParts: [
      {
        functionResponse: {
          id: "c-res-1",
          name: "compress",
          response: { output: `[Compressed m00001–m00005 → 1 block(s), ~3000 tokens saved.\n · b1 ${"R".repeat(4_000)}]` },
        },
      },
    ],
  };
  const out = coreToGoogle([directTaggedResult]);
  const fr = out[0]!.parts[0]!.functionResponse!;
  assert.equal(fr.id, "c-res-1");
  const resp = fr.response as { output: string };
  assert.ok(resp.output.startsWith("[Compressed — stale pair retired to a recall pointer;"), resp.output);
  assert.ok(!resp.output.includes("<acp "), "projected response.output must not carry XML tag prefix");
});
