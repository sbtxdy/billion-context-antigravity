import { test } from "node:test";
import assert from "node:assert/strict";
import { applyStickyRemints, reconcileCoveredLiveIds } from "../src/instance-reid.js";
import { baseIdOf, prune } from "../src/prune.js";
import { createInitialState } from "../src/state.js";
import type { CompressionBlock, CompressionState, CoreMessage } from "../src/types.js";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function rootId(seed: number): string {
  return `h_${seed.toString(16).padStart(16, "0")}`;
}

test("PBT: applyStickyRemints is strictly idempotent across single, chained, #tail, and post-prune subsets", () => {
  const rng = mulberry32(0x41ce0001);
  let chainHits = 0;
  let tailHits = 0;
  let subsetHits = 0;

  for (let trial = 0; trial < 80; trial++) {
    const rA = rootId(0x1000 + trial);
    const rB = rootId(0x2000 + trial);
    const rC = rootId(0x3000 + trial);

    // Build single and chained (A -> B -> C) remint maps.
    const remintMap: Record<string, string> = {};
    const msgs: CoreMessage[] = [];

    if (trial % 2 === 0) {
      // Chain: rA -> rA_1, rA_1 -> rA_2
      const b1 = `${rA}_1`;
      const b2 = `${rA}_2`;
      remintMap[rA] = b1;
      remintMap[b1] = b2;
      chainHits++;
      const tail = rng() < 0.5 ? "#part1" : "";
      if (tail) tailHits++;
      msgs.push(
        { id: `${rA}${tail}`, role: "user", contentType: "text", text: "dup A" },
        { id: `${b1}${tail}`, role: "assistant", contentType: "text", text: "dup B" },
      );
    } else {
      remintMap[rA] = `${rA}_1`;
      remintMap[rB] = `${rB}_2`;
      const tail = rng() < 0.6 ? "#t0" : "";
      if (tail) tailHits++;
      msgs.push(
        { id: `${rA}${tail}`, role: "user", contentType: "text", text: "raw A" },
        { id: `${rB}`, role: "user", contentType: "text", text: "raw B" },
        { id: `${rC}`, role: "assistant", contentType: "text", text: "unmapped C" },
      );
    }

    const pass1 = applyStickyRemints(msgs, remintMap);
    const pass2 = applyStickyRemints(pass1, remintMap);
    assert.deepEqual(pass2, pass1, `trial=${trial}: applyStickyRemints must be strictly idempotent`);

    // Post-prune subset: drop the predecessor (e.g. rA) and ensure already-reminted target stays put.
    if (pass1.length >= 2) {
      subsetHits++;
      const subset = pass1.slice(1);
      const subsetAgain = applyStickyRemints(subset, remintMap);
      assert.deepEqual(
        subsetAgain.map((m) => m.id),
        subset.map((m) => m.id),
        `trial=${trial}: post-prune subset must never double-remint`,
      );
    }
  }

  assert.ok(chainHits >= 30);
  assert.ok(tailHits >= 30);
  assert.ok(subsetHits >= 60);
});

test("PBT: reconcileCoveredLiveIds avoids covered/inactive collisions, honors reasoning companions, and preserves sticky mappings", () => {
  const rng = mulberry32(0x41ce0002);
  let remintHits = 0;
  let companionHoldHits = 0;
  let inactiveDodgeHits = 0;
  let rewindResurrectHits = 0;

  for (let trial = 0; trial < 90; trial++) {
    const r = rootId(0x9000 + trial);
    const r2 = rootId(0xa000 + trial);
    const coveredRaw = `${r}`;
    const inactiveRaw = `${r2}`;

    const activeBlk: CompressionBlock = {
      blockId: "b1",
      runId: "run1",
      tier: 1,
      summary: "active summary",
      directMessageIds: [coveredRaw, `${coveredRaw}_1`],
      effectiveMessageIds: [coveredRaw, `${coveredRaw}_1`],
      directBlockIds: [],
      compressedTokens: 100,
      createdAt: 1000,
      survivedCount: 1,
      generation: "mature",
      active: true,
    };

    const inactiveBlk: CompressionBlock = {
      blockId: "b2",
      runId: "run2",
      tier: 1,
      summary: "inactive summary",
      directMessageIds: [inactiveRaw],
      effectiveMessageIds: [inactiveRaw],
      directBlockIds: [],
      compressedTokens: 100,
      createdAt: 900,
      survivedCount: 0,
      generation: "young",
      active: false,
    };

    // Case mix:
    // 0 = active collision on fresh duplicate (must remint to >= _2)
    // 1 = stripped-then-restored reasoning before covered companion (must NOT remint past prune)
    // 2 = inactive block collision with continuing sibling in prior (must dodge)
    // 3 = whole-root rewind onto inactive block with NO sibling in prior (must NOT remint)
    const mode = trial % 4;
    let state: CompressionState = {
      ...createInitialState(),
      blocks: [activeBlk, inactiveBlk],
      lastPassIds: [coveredRaw, `${coveredRaw}_1`],
    };

    if (mode === 0) {
      const freshDup: CoreMessage = { id: coveredRaw, role: "user", contentType: "text", text: "echoed" };
      const freshDup2: CoreMessage = { id: coveredRaw, role: "user", contentType: "text", text: "brand new dup" };
      // Only freshDup2 is genuinely new if coveredRaw was in prior? Actually both share coveredRaw if caller didn't suffix;
      // simulate Turn T where coveredRaw was already in prior and a new copy arrives at `${r}_1` vs new message with same content after prior lacked it:
      state = { ...state, lastPassIds: [`${coveredRaw}_1`] };
      const msgs: CoreMessage[] = [
        { id: `${coveredRaw}_1`, role: "user", contentType: "text", text: "prior echo" },
        freshDup2,
      ];
      const res = reconcileCoveredLiveIds(msgs, state);
      const minted = res.messages[1]!.id;
      assert.notEqual(minted, coveredRaw, `trial=${trial}: fresh collision must remint away from covered base`);
      assert.notEqual(minted, `${coveredRaw}_1`, `trial=${trial}: fresh collision must skip already-claimed _1`);
      assert.ok(res.remintMap?.[coveredRaw] === minted);
      remintHits++;

      // Sticky replay on next turn (now both raw ids are in lastPassIds)
      const nextState: CompressionState = {
        ...state,
        lastPassIds: msgs.map((m) => m.id),
        remintMap: res.remintMap,
      };
      const replay = reconcileCoveredLiveIds(msgs, nextState);
      assert.equal(replay.messages[1]!.id, minted, `trial=${trial}: sticky remintMap must stay stable across next turn`);
    } else if (mode === 1) {
      const rsnBase = rootId(0xb000 + trial);
      const compBase = rootId(0xc000 + trial);
      const blkWithComp: CompressionBlock = {
        ...activeBlk,
        blockId: "b3",
        directMessageIds: [rsnBase, compBase],
        effectiveMessageIds: [rsnBase, compBase],
      };
      state = {
        ...createInitialState(),
        blocks: [blkWithComp],
        // Host stripped reasoning last turn, kept companion in prior
        lastPassIds: [compBase],
      };
      const msgs: CoreMessage[] = [
        { id: rsnBase, role: "assistant", contentType: "reasoning", text: "restored thought" },
        { id: compBase, role: "assistant", contentType: "text", text: "folded companion" },
        { id: `tail_${trial}`, role: "user", contentType: "text", text: "live tail" },
      ];
      const res = reconcileCoveredLiveIds(msgs, state);
      assert.equal(res.messages[0]!.id, rsnBase, `trial=${trial}: covered reasoning companion must NOT be reminted`);
      const pruned = prune(res.messages, state);
      assert.equal(
        pruned.some((m) => baseIdOf(m.id) === rsnBase),
        false,
        `trial=${trial}: restored reasoning belonging to pruned companion must not leak past prune`,
      );
      companionHoldHits++;
    } else if (mode === 2) {
      state = {
        ...createInitialState(),
        blocks: [inactiveBlk],
        lastPassIds: [`${inactiveRaw}_1`],
      };
      const msgs: CoreMessage[] = [
        { id: `${inactiveRaw}_1`, role: "user", contentType: "text", text: "live sibling" },
        { id: inactiveRaw, role: "user", contentType: "text", text: "new collision onto dead block" },
      ];
      const res = reconcileCoveredLiveIds(msgs, state);
      assert.notEqual(res.messages[1]!.id, inactiveRaw, `trial=${trial}: continuing cluster must dodge inactive covered id`);
      inactiveDodgeHits++;
    } else {
      state = {
        ...createInitialState(),
        blocks: [inactiveBlk],
        lastPassIds: [`unrelated_${Math.floor(rng() * 100)}`],
      };
      const msgs: CoreMessage[] = [
        { id: inactiveRaw, role: "user", contentType: "text", text: "rewound checkpoint" },
      ];
      const res = reconcileCoveredLiveIds(msgs, state);
      assert.equal(res.messages[0]!.id, inactiveRaw, `trial=${trial}: whole-root rewind must keep id so inactive block can resurrect`);
      rewindResurrectHits++;
    }
  }

  assert.ok(remintHits >= 20);
  assert.ok(companionHoldHits >= 20);
  assert.ok(inactiveDodgeHits >= 20);
  assert.ok(rewindResurrectHits >= 20);
});
