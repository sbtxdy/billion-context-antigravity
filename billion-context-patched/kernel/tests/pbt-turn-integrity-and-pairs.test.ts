import { test } from "node:test";
import assert from "node:assert/strict";
import { BoundaryNotFoundError } from "../src/boundaries.js";
import { createCore } from "../src/compress.js";
import { defaultConfig } from "../src/config.js";
import { prune } from "../src/prune.js";
import { createInitialState, activeBlocks } from "../src/state.js";
import { defaultCountTokens } from "../src/tokenize.js";
import type { Config, CoreMessage } from "../src/types.js";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pairConfig(): Config {
  const base = defaultConfig(300_000);
  return {
    ...base,
    tiers: { enabled: false, tier2Trigger: 100, tier3Trigger: 200 },
    compress: { minCompressRange: 5, maxSummaryLength: 20_000, minSummaryLength: 1 },
    protectedTools: ["pin_tool"],
    preserveRecentMessages: 2,
    preserveRecentTokens: 0,
  };
}

test("PBT: parallel tool-call bursts, repeated callIds, reasoning/googleThoughtSignature, and protectedTools never break call/result pairing or turn boundaries", () => {
  const rng = mulberry32(0x9e3779b1);
  const core = createCore({ countTokens: defaultCountTokens });
  const cfg = pairConfig();
  let createdBlocksTotal = 0;
  let expectedBoundaryErrors = 0;

  for (let trial = 0; trial < 50; trial++) {
    const messages: CoreMessage[] = [];
    // Track explicit turn-unit groups, individual call/result pairs, and protected pairs
    const turnGroups: Array<{ ids: string[]; hasSignature: boolean }> = [];
    const allPairs: Array<{ tcId: string; trId: string; protected: boolean }> = [];
    const turns = 4 + Math.floor(rng() * 5);

    for (let t = 0; t < turns; t++) {
      const userId = `u_${trial}_${t}`;
      messages.push({ id: userId, role: "user", contentType: "text", text: `user turn ${t}` });

      const r = rng();
      if (r < 0.75) {
        const fanout = 1 + Math.floor(rng() * 3);
        const groupIds: string[] = [];
        const callIds: string[] = [];
        const withReasoning = rng() < 0.65;
        const withSig = rng() < 0.6;
        let hasProtected = false;

        if (withReasoning) {
          const rId = `rsn_${trial}_${t}`;
          groupIds.push(rId);
          messages.push({
            id: rId,
            role: "assistant",
            contentType: "reasoning",
            text: `thinking for turn ${t}`,
            ...(withSig ? { googleThoughtSignature: `sig_${trial}_${t}` } : {}),
          });
        }

        const pendingBatch: Array<{ tcId: string; callId: string; toolName: string }> = [];
        for (let k = 0; k < fanout; k++) {
          // Deliberately reuse a callId across turns occasionally to stress callId scoping
          const cid = k === 0 && t > 0 && rng() < 0.25 ? "reused_cid" : `cid_${trial}_${t}_${k}`;
          const toolName = rng() < 0.25 ? "pin_tool" : "grep";
          if (toolName === "pin_tool") hasProtected = true;
          const tcId = `tc_${trial}_${t}_${k}`;
          groupIds.push(tcId);
          callIds.push(cid);
          pendingBatch.push({ tcId, callId: cid, toolName });
          messages.push({
            id: tcId,
            role: "assistant",
            contentType: "tool-call",
            toolName,
            toolCallId: cid,
            text: `{"q":"${t}_${k}"}`,
            ...(k === 0 && withSig ? { googleThoughtSignature: `sig_tc_${trial}_${t}` } : {}),
          });
        }

        for (let k = 0; k < pendingBatch.length; k++) {
          const trId = `tr_${trial}_${t}_${k}`;
          groupIds.push(trId);
          allPairs.push({
            tcId: pendingBatch[k]!.tcId,
            trId,
            protected: pendingBatch[k]!.toolName === "pin_tool",
          });
          messages.push({
            id: trId,
            role: "tool",
            contentType: "tool-result",
            toolName: pendingBatch[k]!.toolName,
            toolCallId: pendingBatch[k]!.callId,
            text: `result_${t}_${k} ` + "r".repeat(60),
          });
        }

        turnGroups.push({ ids: groupIds, hasSignature: withSig });
      } else {
        messages.push({
          id: `a_${trial}_${t}`,
          role: "assistant",
          contentType: "text",
          text: `plain reply ${t} ` + "p".repeat(50),
        });
      }
    }

    let state = createInitialState();
    const turn = core.processTurn({ state, messages, config: cfg });
    state = turn.state;

    // Attempt 1-2 folds using arbitrary boundary indices (including mid-burst endpoints)
    const foldAttempts = 1 + Math.floor(rng() * 2);
    for (let f = 0; f < foldAttempts; f++) {
      const limitIdx = Math.max(2, messages.length - cfg.preserveRecentMessages);
      const a = Math.floor(rng() * (limitIdx - 1));
      const b = a + 1 + Math.floor(rng() * (limitIdx - 1 - a));
      const refA = state.messageRefs.byRaw[messages[a]!.id];
      const refB = state.messageRefs.byRaw[messages[b]!.id];
      if (!refA || !refB || refA === "m?????" || refB === "m?????") continue;

      try {
        const res = core.applyCompression({
          state,
          messages,
          config: cfg,
          compressCallId: `cmp_${trial}_${f}`,
          ranges: [{ startRef: refA, endRef: refB, summary: `pair-safe summary ${trial}/${f}`, topic: "pbt" }],
        });
        state = res.state;
        createdBlocksTotal += res.result.blocksCreated;
      } catch (err) {
        if (
          err instanceof BoundaryNotFoundError ||
          (err instanceof Error && /not found|below minimum|active block|cannot compress|protected|no compressible|invalid/i.test(err.message))
        ) {
          expectedBoundaryErrors++;
          continue;
        }
        throw err;
      }
    }

    // Invariant 1: No two active blocks overlap
    const coveredByBlock = new Map<string, string>();
    const allCovered = new Set<string>();
    for (const blk of activeBlocks(state)) {
      for (const id of blk.effectiveMessageIds) {
        assert.equal(coveredByBlock.get(id), undefined, `trial=${trial}: double-claimed ${id}`);
        coveredByBlock.set(id, blk.blockId);
        allCovered.add(id);
      }
    }

    // Invariant 2: Every turn group is atomic with respect to active coverage OR, if split by a recent/protected rule,
    // no uncovered tool-result is left dangling without its matching preceding tool-call, and no signed tool-call is left
    // uncovered while its preceding reasoning was folded away.
    const pruned = prune(messages, state);
    const visibleIds = new Set(pruned.map((m) => m.id));

    for (let i = 0; i < pruned.length; i++) {
      const m = pruned[i]!;
      if (m.contentType === "tool-result" && m.toolCallId) {
        const hasVisiblePrecedingCall = pruned
          .slice(0, i)
          .some((prev) => prev.contentType === "tool-call" && prev.toolCallId === m.toolCallId);
        assert.ok(
          hasVisiblePrecedingCall,
          `trial=${trial}: orphaned tool-result ${m.id} (callId=${m.toolCallId}) visible after prune without matching tool-call`,
        );
      }
    }

    for (const pair of allPairs) {
      const tcFolded = allCovered.has(pair.tcId);
      const trFolded = allCovered.has(pair.trId);
      assert.equal(
        tcFolded,
        trFolded,
        `trial=${trial}: tool-call ${pair.tcId} (folded=${tcFolded}) split from tool-result ${pair.trId} (folded=${trFolded})`,
      );
      if (pair.protected) {
        assert.equal(tcFolded, false, `trial=${trial}: protected tool pair ${pair.tcId}/${pair.trId} must never be folded`);
      }
    }

    for (const grp of turnGroups) {
      const visibleCount = grp.ids.filter((id) => visibleIds.has(id)).length;
      if (grp.hasSignature && visibleCount > 0) {
        // If any signed tool-call survives, its sibling reasoning in the same turn must also survive (not half-folded)
        const reasoningId = grp.ids.find((id) => id.startsWith("rsn_"));
        if (reasoningId) {
          assert.ok(
            visibleIds.has(reasoningId),
            `trial=${trial}: turn group ${grp.ids[0]} left signed tool-calls visible while folding reasoning ${reasoningId}`,
          );
        }
      }
    }
  }
  assert.ok(createdBlocksTotal >= 15, `expected >=15 real folds across 50 trials, got ${createdBlocksTotal}`);
  assert.ok(expectedBoundaryErrors < 40, `unexpectedly high boundary error count: ${expectedBoundaryErrors}`);
});

test("PBT: tiers.enabled=true bN..bM merge ladder and googleThoughtSignature anchor retention preserve turn integrity", () => {
  const rng = mulberry32(0x31415926);
  const core = createCore({ countTokens: defaultCountTokens });
  const base = defaultConfig(300_000);
  const cfg: Config = {
    ...base,
    tiers: { enabled: true, tier2Trigger: 2, tier3Trigger: 3 },
    promotionThreshold: 2,
    compress: { minCompressRange: 5, maxSummaryLength: 20_000, minSummaryLength: 1 },
    protectedTools: ["pin_tool"],
    preserveRecentMessages: 2,
    preserveRecentTokens: 0,
  };
  let t2Merges = 0;
  let pinProtectedHits = 0;

  for (let trial = 0; trial < 30; trial++) {
    const messages: CoreMessage[] = [];
    const spanEndpoints: Array<{ start: string; end: string }> = [];
    const turnGroups: Array<{ ids: string[]; hasSignature: boolean }> = [];
    const pinResultIds: string[] = [];
    const turns = 6 + Math.floor(rng() * 3);

    for (let t = 0; t < turns; t++) {
      const uId = `tu_${trial}_${t}`;
      messages.push({ id: uId, role: "user", contentType: "text", text: `turn ${t}` });
      const cid = `tcid_${trial}_${t}`;
      const rId = `trsn_${trial}_${t}`;
      const tcId = `ttc_${trial}_${t}`;
      const trId = `ttr_${trial}_${t}`;
      const hasSig = rng() < 0.7;
      const toolName = t === turns - 1 && rng() < 0.4 ? "pin_tool" : "grep";
      if (toolName === "pin_tool") {
        pinProtectedHits++;
        pinResultIds.push(trId);
      }
      messages.push({
        id: rId,
        role: "assistant",
        contentType: "reasoning",
        text: "",
        ...(hasSig ? { googleThoughtSignature: `sig_turn_${trial}_${t}` } : {}),
      });
      messages.push({
        id: tcId,
        role: "assistant",
        contentType: "tool-call",
        toolName,
        toolCallId: cid,
        text: `{"q":"${t}"}`,
        ...(hasSig ? { googleThoughtSignature: `sig_call_${trial}_${t}` } : {}),
      });
      messages.push({
        id: trId,
        role: "tool",
        contentType: "tool-result",
        toolName,
        toolCallId: cid,
        text: `res ${t} ` + "x".repeat(40),
      });
      turnGroups.push({ ids: [rId, tcId, trId], hasSignature: hasSig });
      if (t < turns - 1) spanEndpoints.push({ start: uId, end: trId });
    }

    let state = core.processTurn({ state: createInitialState(), messages, config: cfg, tokenCount: 4000 }).state;
    const t1Ranges = spanEndpoints
      .filter((_, idx) => idx < 4)
      .map((ep, idx) => ({
        startRef: state.messageRefs.byRaw[ep.start]!,
        endRef: state.messageRefs.byRaw[ep.end]!,
        summary: `T1 turn ${idx}`,
      }));

    if (t1Ranges.length >= 2) {
      const t1Out = core.applyCompression({
        state,
        messages,
        config: cfg,
        compressCallId: `cmp_ladder_t1_${trial}`,
        ranges: t1Ranges,
      });
      state = t1Out.state;
      const t1Live = activeBlocks(state);
      if (t1Live.length >= 2) {
        const t2Out = core.applyCompression({
          state,
          messages: prune(messages, state),
          config: cfg,
          compressCallId: `cmp_ladder_t2_${trial}`,
          ranges: [{ startRef: t1Live[0]!.blockId, endRef: t1Live[1]!.blockId, summary: `T2 merge ${trial}` }],
        });
        state = t2Out.state;
        if (t2Out.result.blocksCreated > 0) t2Merges++;
      }
    }

    const covered = new Set<string>();
    for (const blk of activeBlocks(state)) {
      for (const id of blk.effectiveMessageIds) {
        assert.equal(covered.has(id), false, `trial=${trial}: overlapping coverage for ${id}`);
        covered.add(id);
      }
    }
    const pruned = prune(messages, state);
    const visibleIds = new Set(pruned.map((m) => m.id));
    for (let i = 0; i < pruned.length; i++) {
      const m = pruned[i]!;
      if (m.contentType === "tool-result" && m.toolCallId) {
        assert.ok(
          pruned.slice(0, i).some((p) => p.contentType === "tool-call" && p.toolCallId === m.toolCallId),
          `trial=${trial}: orphaned tool-result ${m.id} after tiered merge`,
        );
      }
    }
    for (const grp of turnGroups) {
      if (grp.hasSignature && grp.ids.some((id) => visibleIds.has(id))) {
        assert.ok(
          visibleIds.has(grp.ids[0]!),
          `trial=${trial}: signed turn left visible tool-call without reasoning anchor ${grp.ids[0]}`,
        );
      }
    }
    for (const pinId of pinResultIds) {
      assert.ok(visibleIds.has(pinId), `trial=${trial}: protected pin_tool result ${pinId} must stay visible`);
    }
  }
  assert.ok(t2Merges >= 20, `expected >=20 tiered T2 merges, got ${t2Merges}`);
  assert.ok(pinProtectedHits >= 5, `expected >=5 pin_tool protection checks, got ${pinProtectedHits}`);
});
