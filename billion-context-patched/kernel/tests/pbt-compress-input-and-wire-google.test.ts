import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCompressArgs } from "../src/parse-compress-input.js";
import { createInitialState } from "../src/state.js";
import { prune } from "../src/prune.js";
import { coreToGoogle, googleToCore, type BiliMessage, type GoogleContent } from "../src/wire/google.js";
import type { CompressionBlock, CoreMessage } from "../src/types.js";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("PBT: parseCompressArgs multi-shape roundtrip, forbidden separator narrowing, and truncation crash freedom", () => {
  const SEED = 0x3f88d210;
  const rng = mulberry32(SEED);
  const topics = ["auth-flow", "缓存优化", "batch_prune", "fix \"quotes\""];

  for (let i = 0; i < 80; i++) {
    const startNum = 1 + Math.floor(rng() * 50);
    const endNum = startNum + 1 + Math.floor(rng() * 30);
    const startRef = `m${String(startNum).padStart(5, "0")}`;
    const endRef = `m${String(endNum).padStart(5, "0")}`;
    const topic = topics[Math.floor(rng() * topics.length)]!;
    const summary = `Summary #${i}: resolved 根因与测试 (${topic})`;

    const shapes: unknown[] = [
      { content: [{ startRef, endRef, topic, summary }] },
      JSON.stringify({ content: [{ startRef, endRef, topic, summary }] }),
      JSON.stringify(JSON.stringify({ content: [{ startRef, endRef, topic, summary }] })),
      { content: "```json\n" + JSON.stringify([{ startRef, endRef, topic, summary }]) + "\n```" },
      { content: `${startRef}–${endRef} ${topic}\n${summary}` },
    ];

    for (let sIdx = 0; sIdx < shapes.length; sIdx++) {
      const parsed = parseCompressArgs(shapes[sIdx]);
      assert.equal(parsed.diagnostics.ok, true, `seed=${SEED} iter=${i} shape=${sIdx}: ${JSON.stringify(parsed.diagnostics)}`);
      assert.equal(parsed.ranges.length, 1);
      assert.equal(parsed.ranges[0]!.startRef, startRef);
      assert.equal(parsed.ranges[0]!.endRef, endRef);
      assert.equal(parsed.ranges[0]!.summary, summary);
    }

    // Forbidden narrowing on unrecognized separator between two refs
    const badSep = i % 2 === 0 ? "to" : "->";
    const bad = parseCompressArgs({ content: `${startRef} ${badSep} ${endRef} ${topic}\n${summary}` });
    if (bad.ranges.length > 0) {
      assert.notEqual(
        `${bad.ranges[0]!.startRef}..${bad.ranges[0]!.endRef}`,
        `${startRef}..${startRef}`,
        `seed=${SEED} iter=${i}: must never silently narrow ${startRef} ${badSep} ${endRef} to single message`,
      );
    }

    // Random truncated JSON prefixes never throw
    const jsonFull = JSON.stringify({ content: [{ startRef, endRef, topic, summary }] });
    const cut = 1 + Math.floor(rng() * jsonFull.length);
    const truncated = parseCompressArgs(jsonFull.slice(0, cut));
    assert.ok(truncated && typeof truncated.diagnostics.kind === "string");
  }
});

test("PBT: googleToCore -> prune -> coreToGoogle preserves alternating turns, tool pairing, Gemini 3+ signatures, non-Claude user order, and steady-state idempotency", () => {
  const SEED = 0x9b70e415;
  const rng = mulberry32(SEED);

  for (let c = 0; c < 60; c++) {
    const turns = 3 + Math.floor(rng() * 5);
    const contents: GoogleContent[] = [
      { role: "user", parts: [{ text: `Initial prompt ${c}` }] },
    ];

    for (let t = 0; t < turns; t++) {
      const callCount = 1 + Math.floor(rng() * 3);
      const modelParts: Array<Record<string, unknown>> = [];
      if (rng() < 0.5) {
        modelParts.push({ text: `thought ${t}`, thought: true, thoughtSignature: `tsig_${c}_${t}` });
      }
      const responseParts: Array<Record<string, unknown>> = [];
      for (let k = 0; k < callCount; k++) {
        const callId = `call_${c}_${t}_${k}`;
        const name = k % 2 === 0 ? "read_file" : "run_command";
        modelParts.push({
          functionCall: { name, args: { i: k }, id: callId },
          ...(k === 0 ? { thoughtSignature: `fsig_${c}_${t}` } : {}),
        });
        responseParts.push({
          functionResponse: { name, id: callId, response: { output: `res_${t}_${k}` } },
        });
      }
      // Optionally add user prose after functionResponse to test normalizeGoogleUserPartOrder
      if (rng() < 0.5) {
        responseParts.push({ text: `follow-up user note ${t}` });
      }
      contents.push({ role: "model", parts: modelParts as GoogleContent["parts"] });
      contents.push({ role: "user", parts: responseParts as GoogleContent["parts"] });
    }

    const flat = googleToCore({ contents });
    const state = createInitialState();

    // Randomly fold either an earlier turn pair (or whole prefix up to a safe turn boundary)
    if (flat.msgs.length >= 4 && rng() < 0.7) {
      const cutEnd = 1 + Math.floor(rng() * Math.max(1, flat.msgs.length - 3));
      const directIds = flat.msgs.slice(1, cutEnd + 1).map((m) => m.id);
      if (directIds.length > 0) {
        const block: CompressionBlock = {
          blockId: "b1",
          runId: "r1",
          tier: 1,
          active: true,
          topic: "turn-fold",
          summary: "folded earlier steps",
          directMessageIds: directIds,
          effectiveMessageIds: directIds,
          survivedCount: 0,
          createdAt: Date.now(),
        };
        state.blocks.push(block);
      }
    }

    const pruned = prune(flat.msgs as CoreMessage[], state) as BiliMessage[];
    const encoded = coreToGoogle(pruned, { model: "gemini-3-pro-preview" });

    // Invariant 1: Strict role alternation (no empty parts, no consecutive identical roles)
    assert.ok(encoded.length > 0, `seed=${SEED} case=${c}: encoded must not be empty`);
    for (let i = 0; i < encoded.length; i++) {
      const turn = encoded[i]!;
      assert.ok(turn.parts.length > 0, `seed=${SEED} case=${c}: turn ${i} has empty parts`);
      if (i > 0) {
        assert.notEqual(turn.role, encoded[i - 1]!.role, `seed=${SEED} case=${c}: adjacent same roles at ${i}`);
      }
      // Invariant 2: Gemini 3+ model turn with functionCall carries at least one thoughtSignature
      if (turn.role === "model" && turn.parts.some((p) => p.functionCall !== undefined)) {
        assert.ok(
          turn.parts.some((p) => typeof p.thoughtSignature === "string" && p.thoughtSignature.length > 0),
          `seed=${SEED} case=${c}: Gemini 3+ functionCall turn ${i} missing thoughtSignature`,
        );
      }
      // Invariant 3: Non-Claude user turn keeps text before functionResponse
      if (turn.role === "user") {
        let sawFr = false;
        for (const p of turn.parts) {
          if (p.functionResponse !== undefined) sawFr = true;
          else if (typeof p.text === "string" && sawFr) {
            assert.fail(`seed=${SEED} case=${c}: user text part appeared after functionResponse at turn ${i}`);
          }
        }
      }
    }

    // Invariant 4: Every functionCall has matching functionResponse in immediate next user turn (and vice versa)
    for (let i = 0; i < encoded.length; i++) {
      const turn = encoded[i]!;
      const calls = turn.parts.filter((p) => p.functionCall !== undefined);
      if (calls.length > 0) {
        const next = encoded[i + 1];
        assert.ok(next && next.role === "user", `seed=${SEED} case=${c}: functionCall at ${i} has no following user turn`);
        const resps = next.parts.filter((p) => p.functionResponse !== undefined);
        assert.equal(resps.length, calls.length, `seed=${SEED} case=${c}: call/response count mismatch at ${i}`);
      }
    }

    // Invariant 5: Steady-state roundtrip idempotency on second pass with no new blocks
    const flat2 = googleToCore({ contents: encoded });
    const encoded2 = coreToGoogle(flat2.msgs, { model: "gemini-3-pro-preview" });
    assert.equal(
      JSON.stringify(encoded2),
      JSON.stringify(encoded),
      `seed=${SEED} case=${c}: steady-state google roundtrip not byte-identical`,
    );
  }
});
