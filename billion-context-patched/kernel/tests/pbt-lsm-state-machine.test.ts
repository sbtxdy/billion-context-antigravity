import { test } from "node:test";
import assert from "node:assert/strict";
import { BoundaryNotFoundError } from "../src/boundaries.js";
import { createCore } from "../src/compress.js";
import { defaultConfig } from "../src/config.js";
import { collectBlockContent, markBlockRestoredInline } from "../src/decompress.js";
import { screenRecommendedUnits } from "../src/recommend.js";
import {
  hideConsumedCompressCalls,
  isRetiredCompressCallStub,
} from "../src/hide-consumed.js";
import {
  isSummaryMessageId,
  prune,
  summaryBlockIdOf,
  summaryMessageId,
} from "../src/prune.js";
import { assignRefs, indexToRef, refToIndex, restampRefsToLedger } from "../src/refs.js";
import { activeBlocks, createInitialState } from "../src/state.js";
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

function lsmConfig(overrides: Partial<Config> = {}): Config {
  const base = defaultConfig(200_000);
  return {
    ...base,
    tiers: { enabled: true, tier2Trigger: 2, tier3Trigger: 5 },
    promotionThreshold: 2,
    compress: { minCompressRange: 10, maxSummaryLength: 20_000, minSummaryLength: 1 },
    protectedTools: ["pin_tool"],
    preserveRecentMessages: 2,
    preserveRecentTokens: 0,
    ...overrides,
  };
}

function assertDisjointActiveBlocks(state: ReturnType<typeof createInitialState>, label: string): void {
  const claimed = new Map<string, string>();
  for (const b of activeBlocks(state)) {
    for (const mid of b.effectiveMessageIds) {
      const prev = claimed.get(mid);
      assert.equal(
        prev,
        undefined,
        `${label}: message ${mid} double-claimed by ${prev} and ${b.blockId}`,
      );
      claimed.set(mid, b.blockId);
    }
  }
}

test("PBT: multi-round LSM compression, clipping, cloneState latch retention, restamp, and T2 collection preserve invariants", () => {
  const rng = mulberry32(0x4b91e207);
  const core = createCore({ countTokens: defaultCountTokens });

  let t1CreatedTotal = 0;
  let t2CreatedCount = 0;
  let retiredCheckedCount = 0;
  let expectedBoundaryErrors = 0;

  for (let trial = 0; trial < 50; trial++) {
    const cfg = lsmConfig();
    let state = createInitialState();
    state.viewLatches = { m00001: { text: "latched", hidden: false } };
    state.viewLatchConfigDigest = `digest_${trial}`;
    state.renderDeferredRefs = ["m00001"];

    const msgCount = 8 + Math.floor(rng() * 14);
    const messages: CoreMessage[] = [];
    for (let i = 0; i < msgCount; i++) {
      if (i % 3 === 1 && rng() < 0.45) {
        const cid = `call_${trial}_${i}`;
        const isProtected = rng() < 0.25;
        messages.push({
          id: `raw_${trial}_${i}`,
          role: "assistant",
          contentType: "tool-call",
          toolName: isProtected ? "pin_tool" : "read_file",
          toolCallId: cid,
          text: `tool args ${i} ` + "a".repeat(60),
        });
        messages.push({
          id: `raw_${trial}_${i + 0.5}`,
          role: "tool",
          contentType: "tool-result",
          toolName: isProtected ? "pin_tool" : "read_file",
          toolCallId: cid,
          text: `tool res ${i} ` + "b".repeat(80),
        });
      } else {
        messages.push({
          id: `raw_${trial}_${i}`,
          role: i % 2 === 0 ? "user" : "assistant",
          contentType: "text",
          text: `turn ${i} payload ` + "z".repeat(40 + Math.floor(rng() * 80)),
        });
      }
    }

    const turnOut = core.processTurn({ state, messages, config: cfg });
    state = turnOut.state;

    // Seed viewLatches / viewLatchConfigDigest / renderDeferredRefs after processTurn initializes state
    state.viewLatches = { [`m00001`]: { text: `v_${trial}`, hidden: false } };
    state.viewLatchConfigDigest = `digest_${trial}`;
    state.renderDeferredRefs = [`m00002`];

    // Perform 2-4 compression steps (including boundary-clipped / noop ranges)
    const steps = 2 + Math.floor(rng() * 3);
    for (let s = 0; s < steps; s++) {
      const activeIds = new Set<string>();
      for (const b of activeBlocks(state)) {
        for (const id of b.effectiveMessageIds) activeIds.add(id);
      }
      const uncoveredIndices: number[] = [];
      for (let i = 0; i < messages.length - cfg.preserveRecentMessages; i++) {
        if (!activeIds.has(messages[i]!.id)) uncoveredIndices.push(i);
      }
      if (uncoveredIndices.length < 2) break;

      const loPos = Math.floor(rng() * (uncoveredIndices.length - 1));
      const hiPos = loPos + 1 + Math.floor(rng() * (uncoveredIndices.length - 1 - loPos));
      const startMsg = messages[uncoveredIndices[loPos]!]!;
      const endMsg = messages[uncoveredIndices[hiPos]!]!;
      const startRef = state.messageRefs.byRaw[startMsg.id];
      const endRef = state.messageRefs.byRaw[endMsg.id];
      if (!startRef || !endRef || startRef === "m?????" || endRef === "m?????") continue;

      const callId = `cmp_${trial}_${s}`;
      const prevBlockIds = new Set(state.blocks.map((b) => b.blockId));
      let applied;
      try {
        applied = core.applyCompression({
          state,
          messages,
          config: cfg,
          compressCallId: callId,
          ranges: [
            {
              startRef,
              endRef,
              summary: `Anchored summary t${trial} s${s}`,
              topic: `topic_${trial}_${s}`,
            },
          ],
        });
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

      state = applied.state;
      t1CreatedTotal += applied.result.blocksCreated;
      assertDisjointActiveBlocks(state, `trial=${trial} step=${s}`);

      // Clone-preservation invariant: on noop (blocksCreated === 0), viewLatches / digest /
      // renderDeferredRefs must survive intact. When blocksCreated > 0, compress.ts:1132-1136 deliberately
      // resets viewLatches & renderDeferredRefs while keeping viewLatchConfigDigest.
      assert.equal(state.viewLatchConfigDigest, `digest_${trial}`);
      const createdBlocks = state.blocks.filter((b) => !prevBlockIds.has(b.blockId));
      if (applied.result.blocksCreated === 0) {
        assert.deepEqual(state.viewLatches, { m00001: { text: `v_${trial}`, hidden: false } });
        assert.deepEqual(state.renderDeferredRefs, ["m00002"]);
      } else {
        state.viewLatches = { m00001: { text: `v_${trial}`, hidden: false } };
        state.renderDeferredRefs = ["m00002"];
        // Re-submit the same covered range to force an explicit noop pass and prove cloneState preserves them.
        const noopOut = core.applyCompression({
          state,
          messages,
          config: cfg,
          compressCallId: `cmp_${trial}_${s}_noop`,
          ranges: [
            {
              startRef,
              endRef,
              summary: `Noop re-submit t${trial} s${s}`,
              topic: `topic_${trial}_${s}`,
            },
          ],
        });
        assert.equal(noopOut.result.blocksCreated, 0);
        assert.deepEqual(noopOut.state.viewLatches, { m00001: { text: `v_${trial}`, hidden: false } });
        assert.equal(noopOut.state.viewLatchConfigDigest, `digest_${trial}`);
        assert.deepEqual(noopOut.state.renderDeferredRefs, ["m00002"]);
        state = noopOut.state;
      }

      // Clipped-range bound invariant: if any requested endpoint was omitted from effectiveMessageIds
      // (e.g. clipped by protectedTools or sibling blocks), block startRef/endRef must contract inside effective refs
      for (const blk of createdBlocks) {
        const effNums = blk.effectiveMessageIds
          .map((id) => state.messageRefs.byRaw[id])
          .filter((r): r is string => typeof r === "string" && r !== "m?????")
          .map((r) => refToIndex(r))
          .filter((n): n is number => n !== null);
        if (effNums.length > 0 && blk.startRef && blk.endRef) {
          const minEff = Math.min(...effNums);
          const maxEff = Math.max(...effNums);
          const sNum = refToIndex(blk.startRef);
          const eNum = refToIndex(blk.endRef);
          const startReqOmitted = !blk.effectiveMessageIds.includes(startMsg.id);
          const endReqOmitted = !blk.effectiveMessageIds.includes(endMsg.id);
          if ((startReqOmitted || endReqOmitted) && sNum !== null && eNum !== null) {
            assert.ok(sNum >= minEff && eNum <= maxEff, `trial=${trial}: clipped block span [${blk.startRef}, ${blk.endRef}] exceeded effective [${indexToRef(minEff)}, ${indexToRef(maxEff)}]`);
          }
        }
      }
    }

    // Restamp ledger invariant: block startRef/endRef and emergencyTruncateLatch must stay synchronized with byRaw
    const seqMap = new Map<string, number>();
    messages.forEach((m, idx) => seqMap.set(m.id, idx * 2 + 1));
    const latchTarget = messages[messages.length - 1]!;
    const latchOldRef = state.messageRefs.byRaw[latchTarget.id];
    if (latchOldRef && latchOldRef !== "m?????") {
      state = {
        ...state,
        emergencyTruncateLatch: [{ ref: latchOldRef, text: "pbt-latched-text" }],
      };
    }
    const restampOut = restampRefsToLedger(state, seqMap);
    for (const b of state.blocks) {
      const mappedRefs = b.effectiveMessageIds
        .map((id) => state.messageRefs.byRaw[id])
        .filter((r): r is string => typeof r === "string" && r !== "m?????")
        .sort((a, c) => (refToIndex(a) ?? 0) - (refToIndex(c) ?? 0));
      if (mappedRefs.length > 0 && restampOut.superseded.size > 0 && b.startRef && b.endRef) {
        const minIdx = refToIndex(mappedRefs[0]!)!;
        const maxIdx = refToIndex(mappedRefs[mappedRefs.length - 1]!)!;
        const sIdx = refToIndex(b.startRef);
        const eIdx = refToIndex(b.endRef);
        if (sIdx !== null && eIdx !== null) {
          assert.ok(sIdx <= minIdx && eIdx >= maxIdx, `trial=${trial}: block ${b.blockId} span [${b.startRef}, ${b.endRef}] failed to enclose effective [${mappedRefs[0]}, ${mappedRefs[mappedRefs.length - 1]}]`);
        }
      }
    }
    if (latchOldRef && latchOldRef !== "m?????" && state.emergencyTruncateLatch?.[0]) {
      assert.equal(state.emergencyTruncateLatch[0].ref, state.messageRefs.byRaw[latchTarget.id]);
    }

    // T2 one-tier-up collection invariant: if 2+ active blocks exist, merge via real core.applyCompression into T2
    const activeBeforeT2 = activeBlocks(state);
    if (activeBeforeT2.length >= 2) {
      const b1 = activeBeforeT2[0]!;
      const b2 = activeBeforeT2[1]!;
      const t2Out = core.applyCompression({
        state,
        messages,
        config: cfg,
        compressCallId: `cmp_t2_${trial}`,
        ranges: [{ startRef: b1.blockId, endRef: b2.blockId, summary: `T2 distilled ${trial}`, topic: "t2" }],
      });
      const t2Block = t2Out.state.blocks.find((b) => b.tier >= 2 && b.active);
      assert.ok(t2Block, `trial=${trial}: merging active blocks ${b1.blockId}..${b2.blockId} must create an active T2 block`);
      t2CreatedCount++;
      const collected = collectBlockContent(t2Out.state, t2Block, messages, { full: false });
      assert.ok(collected.count >= 2, `trial=${trial}: T2 collectBlockContent({full:false}) must include child blocks even though active===false`);
      for (const childId of t2Block.directBlockIds) {
        const child = t2Out.state.blocks.find((b) => b.blockId === childId);
        if (child && !child.expanded && !child.restoredInline) {
          assert.ok(collected.text.includes(child.summary), `trial=${trial}: T2 text must include child ${childId} summary`);
        }
      }
    }

    // #4311 vs #8153 invariant: when an active block's line-form compress call is retired (or about to be retired
    // in hideConsumedCompressCalls because multiple line-form calls exist), prune MUST keep its acp_summary_bN visible.
    const activeList = activeBlocks(state);
    if (activeList.length >= 2) {
      const older = activeList[0]!;
      const newer = activeList[1]!;
      const tailMsg = messages[messages.length - 1]!;
      const call1: CoreMessage = {
        id: `call_line_1_${trial}`,
        role: "assistant",
        contentType: "tool-call",
        toolName: "compress",
        toolCallId: older.compressCallId ?? `cmp_${trial}_0`,
        text: JSON.stringify({ content: `${older.startRef ?? "m00001"}–${older.endRef ?? "m00002"} older\n${older.summary}` }),
      };
      const res1: CoreMessage = {
        id: `res_line_1_${trial}`,
        role: "tool",
        contentType: "tool-result",
        toolName: "compress",
        toolCallId: call1.toolCallId!,
        text: `[Compressed ${older.blockId}: older summary saved]`,
      };
      const call2: CoreMessage = {
        id: `call_line_2_${trial}`,
        role: "assistant",
        contentType: "tool-call",
        toolName: "compress",
        toolCallId: newer.compressCallId && newer.compressCallId !== call1.toolCallId ? newer.compressCallId : `cmp_${trial}_1_distinct`,
        text: JSON.stringify({ content: `${newer.startRef ?? "m00003"}–${newer.endRef ?? "m00004"} newer\n${newer.summary}` }),
      };
      const res2: CoreMessage = {
        id: `res_line_2_${trial}`,
        role: "tool",
        contentType: "tool-result",
        toolName: "compress",
        toolCallId: call2.toolCallId!,
        text: `[Compressed ${newer.blockId}: newer summary saved]`,
      };
      const wire = [...messages, call1, res1, call2, res2, { id: `tail_${trial}`, role: "user", contentType: "text", text: `follow up ${tailMsg.id}` } as CoreMessage];
      // Exercise real buildNodes pipeline order: prune runs BEFORE hideConsumedCompressCalls
      // (so findStaleLineFormCallIds must recognize call1 before it becomes a stub).
      const prunedBeforeHide = prune(wire, state, { isCompressTool: (n) => n === "compress" });
      const preHideSummaryIds = new Set(prunedBeforeHide.filter((m) => isSummaryMessageId(m.id)).map((m) => summaryBlockIdOf(m.id)));
      assert.ok(preHideSummaryIds.has(older.blockId), `trial=${trial}: prune-before-hide (findStaleLineFormCallIds) must preserve ${summaryMessageId(older.blockId)}`);

      const hidden = hideConsumedCompressCalls(state, wire, (n) => n === "compress");
      const retiredCall = hidden.messages.find((m) => m.id === call1.id);
      if (retiredCall && isRetiredCompressCallStub(retiredCall.text)) {
        retiredCheckedCount++;
        const pruned = prune(hidden.messages, state, { isCompressTool: (n) => n === "compress" });
        const summaryIds = new Set(pruned.filter((m) => isSummaryMessageId(m.id)).map((m) => summaryBlockIdOf(m.id)));
        assert.ok(summaryIds.has(older.blockId), `trial=${trial}: retired call1 stub must NOT suppress ${summaryMessageId(older.blockId)} in prune`);
      }
    }
  }
  assert.ok(t1CreatedTotal >= 20, `expected >=20 T1 blocks across 50 trials, got ${t1CreatedTotal}`);
  assert.ok(t2CreatedCount >= 10, `expected >=10 T2 merge checks across 50 trials, got ${t2CreatedCount}`);
  assert.ok(retiredCheckedCount >= 10, `expected >=10 retired compress stub checks across 50 trials, got ${retiredCheckedCount}`);
  assert.ok(expectedBoundaryErrors < 50, `unexpectedly high boundary error count: ${expectedBoundaryErrors}`);
});

test("PBT: T1/T2/T3 non-empty-view refold, prune-view bN..bM merge, and multi-range disjoint batch apply preserve invariants", () => {
  const rng = mulberry32(0x71c4a91b);
  const core = createCore({ countTokens: defaultCountTokens });
  let t2RefoldCount = 0;
  let t3RefoldCount = 0;
  let batchMultiCount = 0;

  for (let trial = 0; trial < 36; trial++) {
    const cfg = lsmConfig({ tiers: { enabled: true, tier2Trigger: 2, tier3Trigger: 3 } });
    const messages: CoreMessage[] = Array.from({ length: 18 }, (_, i) => ({
      id: `m_t_${trial}_${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      contentType: "text",
      text: `step ${i} ` + "k".repeat(48),
    }));
    let state = core.processTurn({ state: createInitialState(), messages, config: cfg, tokenCount: 2000 }).state;

    // Multi-range batch fold of 4 disjoint T1 spans in one applyCompression call
    const batchOut = core.applyCompression({
      state,
      messages,
      config: cfg,
      compressCallId: `cmp_batch_${trial}`,
      ranges: [
        { startRef: "m00001", endRef: "m00004", summary: `T1-A ${trial}` },
        { startRef: "m00005", endRef: "m00008", summary: `T1-B ${trial}` },
        { startRef: "m00009", endRef: "m00012", summary: `T1-C ${trial}` },
        { startRef: "m00013", endRef: "m00016", summary: `T1-D ${trial}` },
      ],
    });
    assert.equal(batchOut.result.errors.length, 0);
    assert.equal(batchOut.result.blocksCreated, 4);
    batchMultiCount++;
    state = batchOut.state;
    assertDisjointActiveBlocks(state, `t3-pbt batch trial=${trial}`);

    // Merge T1 pairs via bN..bM on prune(messages, state) view -> two T2 blocks
    const t2Merge = core.applyCompression({
      state,
      messages: prune(messages, state),
      config: cfg,
      compressCallId: `cmp_t2_${trial}`,
      ranges: [
        { startRef: "b1", endRef: "b2", summary: `T2-AB ${trial}` },
        { startRef: "b3", endRef: "b4", summary: `T2-CD ${trial}` },
      ],
    });
    assert.equal(t2Merge.result.errors.length, 0);
    assert.equal(t2Merge.result.blocksCreated, 2);
    state = t2Merge.state;
    assertDisjointActiveBlocks(state, `t3-pbt t2 trial=${trial}`);

    const t2Blocks = activeBlocks(state).filter((b) => b.tier === 2);
    assert.equal(t2Blocks.length, 2);

    // Pick either T2 refold or promote to T3 then refold
    if (rng() < 0.5) {
      const target = t2Blocks[trial % 2]!;
      const markedOut = markBlockRestoredInline(state, target.blockId);
      state = markedOut.state;
      const spanStart = markedOut.result!.restoredStartRef!;
      const spanEnd = markedOut.result!.restoredEndRef!;
      const screened = screenRecommendedUnits(
        [{ startRef: spanStart, endRef: spanEnd, tokenCount: 300 }],
        messages,
        state,
        cfg,
        new Set(),
      );
      assert.equal(screened.length, 1, `trial=${trial}: restored T2 block must pass recommendation screen`);
      const view = rng() < 0.5 ? messages : prune(messages, state);
      const refoldOut = core.applyCompression({
        state,
        messages: view,
        config: cfg,
        compressCallId: `cmp_refold_t2_${trial}`,
        ranges: [{ startRef: spanStart, endRef: spanEnd, summary: `Refolded T2 ${trial}` }],
      });
      assert.equal(refoldOut.result.errors.length, 0);
      assert.equal(refoldOut.result.blocksCreated, 1);
      assert.ok(!refoldOut.result.warnings.some((w) => w.startsWith("Auto-split at tier boundary:")));
      const updated = refoldOut.state.blocks.find((b) => b.blockId === target.blockId)!;
      assert.equal(updated.restoredInline, false);
      assertDisjointActiveBlocks(refoldOut.state, `t3-pbt t2-refold trial=${trial}`);
      t2RefoldCount++;
    } else {
      const t3Merge = core.applyCompression({
        state,
        messages: prune(messages, state),
        config: cfg,
        compressCallId: `cmp_t3_${trial}`,
        ranges: [{ startRef: t2Blocks[0]!.blockId, endRef: t2Blocks[1]!.blockId, summary: `T3-ALL ${trial}` }],
      });
      assert.equal(t3Merge.result.errors.length, 0);
      assert.equal(t3Merge.result.blocksCreated, 1);
      state = t3Merge.state;
      const t3Block = activeBlocks(state).find((b) => b.tier === 3)!;
      assert.ok(t3Block);
      const markedT3 = markBlockRestoredInline(state, t3Block.blockId);
      state = markedT3.state;
      const spanStart = markedT3.result!.restoredStartRef!;
      const spanEnd = markedT3.result!.restoredEndRef!;
      const view = rng() < 0.5 ? messages : prune(messages, state);
      const refoldOut = core.applyCompression({
        state,
        messages: view,
        config: cfg,
        compressCallId: `cmp_refold_t3_${trial}`,
        ranges: [{ startRef: spanStart, endRef: spanEnd, summary: `Refolded T3 ${trial}` }],
      });
      assert.equal(refoldOut.result.errors.length, 0);
      assert.equal(refoldOut.result.blocksCreated, 1);
      assert.ok(!refoldOut.result.warnings.some((w) => w.startsWith("Auto-split at tier boundary:")));
      const updated = refoldOut.state.blocks.find((b) => b.blockId === t3Block.blockId)!;
      assert.equal(updated.restoredInline, false);
      assertDisjointActiveBlocks(refoldOut.state, `t3-pbt t3-refold trial=${trial}`);
      t3RefoldCount++;
    }
  }
  assert.ok(batchMultiCount === 36);
  assert.ok(t2RefoldCount >= 8 && t3RefoldCount >= 8, `expected both T2(${t2RefoldCount}) and T3(${t3RefoldCount}) refolds`);
});
