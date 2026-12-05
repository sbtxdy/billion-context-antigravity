// Regression: two adjacent ranges in ONE compress batch both claimed the
// seam messages (a tool-call/tool-result pair sitting on the boundary
// between them).
//
// Live incident: pi session 01a1f6ff (2026-11-20) — one compress call with
// two ranges, "m04508–m04512 (question + partial answer)" and
// "m04513–m04515 (the fold itself, meta)". The fold's own carrier pair
// (compress tool-call + tool-result) sat exactly at the seam; both sibling
// blocks b100 and b101 recorded the same two directMessageIds, their seq
// intervals overlapped (4694–4698 / 4697–4698), and a later fold then
// consumed b101 positionally although b101's ref range (m04513–m04515) lay
// OUTSIDE the newer block's range (m04469–m04511).
//
// Root cause: the coverage snapshot (collectCoverage) was frozen once before
// the batch; the per-range projection (unit-projection.ts) filters a range's
// direct claims against that frozen set, so a later sibling could not see
// what an earlier sibling had just claimed. The no-overlapping-active-
// siblings invariant (compress.ts header contract) was bypassed on exactly
// this path.
//
// Fix: refresh the snapshot inside the batch loop (first-come-first-served
// ownership of seam messages); a range left with nothing new becomes the
// #4521 idempotent no-op (warning, no error, batch survives).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import type { Config, CoreMessage } from "../src/types.js";

const LIMIT = 872_000;

function config(overrides: Partial<Config> = {}): Config {
  return {
    tiers: { enabled: true, tier2Trigger: 5, tier3Trigger: 10 },
    nudge: {
      maxContextLimitPct: 0.75,
      minContextLimitPct: 0.05,
      frequency: 1,
      iterationThreshold: 15,
      force: "soft",
      growthRatio: 0.06,
      growthFloor: 50_000,
      growthCap: 50_000,
      minGrowthFloor: 22_500,
      minGrowthRatio: 0.45,
      emergencyThresholdPct: 0.98,
    },
    promotionThreshold: 5,
    truncate: { threshold: 1 },
    merge: { maxSummaryLength: 3000, minOldGenBlocks: 3 },
    compress: { minCompressRange: 100, maxSummaryLength: 20000, minSummaryLength: 1 },
    protectedTools: [],
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    modelContextLimit: LIMIT,
    ...overrides,
  };
}

function text(id: string, role: CoreMessage["role"], len = 3000): CoreMessage {
  return { id, role, contentType: "text", text: "x".repeat(len) };
}

function toolCall(id: string, callId: string, toolName = "bash"): CoreMessage {
  return { id, role: "assistant", contentType: "tool-call", toolName, toolCallId: callId, text: `args-${callId}` };
}

function toolResult(id: string, callId: string, toolName = "bash", len = 3000): CoreMessage {
  return { id, role: "tool", contentType: "tool-result", toolName, toolCallId: callId, text: "x".repeat(len) };
}

function seed(messages: CoreMessage[]) {
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  return state;
}

/** Invariant under test: no two ACTIVE sibling blocks overlap in either
 *  directMessageIds or effectiveMessageIds. */
function assertDisjointDirectClaims(state: ReturnType<typeof createInitialState>, label: string): void {
  const directClaims = new Map<string, string>();
  const effectiveClaims = new Map<string, string>();
  for (const b of state.blocks) {
    if (!b.active) continue;
    for (const id of b.directMessageIds) {
      const other = directClaims.get(id);
      assert.equal(
        other,
        undefined,
        `${label}: message ${id} is directly claimed by BOTH block ${other} and block ${b.blockId}`,
      );
      directClaims.set(id, b.blockId);
    }
    for (const id of b.effectiveMessageIds) {
      const other = effectiveClaims.get(id);
      assert.equal(
        other,
        undefined,
        `${label}: message ${id} is effectively covered by BOTH block ${other} and block ${b.blockId}`,
      );
      effectiveClaims.set(id, b.blockId);
    }
  }
}

test("adjacent ranges in one batch must not double-claim the seam tool pair", () => {
  const core = createCore();
  // m00001 u0 / m00002 a1 / m00003 a2 / m00004 call / m00005 result /
  // m00006 a3 / m00007 u1 — the tool pair sits on the boundary between the
  // two requested ranges, exactly like the fold's carrier pair in the
  // live incident.
  const messages = [
    text("u0", "user"),
    text("a1", "assistant"),
    text("a2", "assistant"),
    toolCall("c1", "call-1"),
    toolResult("r1", "call-1"),
    text("a3", "assistant"),
    text("u1", "user"),
  ];
  const state = seed(messages);

  const r = core.applyCompression({
    ranges: [
      { startRef: "m00001", endRef: "m00004", summary: "part one: lead-up and the call" },
      { startRef: "m00005", endRef: "m00007", summary: "part two: the result and the tail" },
    ],
    messages,
    state,
    config: config(),
  });

  assert.equal(r.result.errors.length, 0, r.result.errors.join("; "));
  const active = r.state.blocks.filter((b) => b.active);
  assert.equal(active.length, 2, `both sibling blocks must stay active (no same-batch swallowing), got ${active.length}`);
  assert.deepEqual(
    active.map((b) => b.summary),
    ["part one: lead-up and the call", "part two: the result and the tail"],
    "neither sibling summary may be lost across a seam tool pair",
  );
  assert.deepEqual(active[0]!.directBlockIds, []);
  assert.deepEqual(active[1]!.directBlockIds, []);
  assertDisjointDirectClaims(r.state, "seam pair");
});

test("multi-range batch split mid-parallel-tool-call burst keeps every sibling active and preserves all summaries", () => {
  const core = createCore();
  // Production repro (session 008ffead / 89920eca / c7462f30):
  // Three disjoint requested ranges where range 1 ends inside a parallel
  // tool-call burst (m00004/m00005 calls -> m00006/m00007 results) and range 2
  // ends inside a second parallel burst (m00010/m00011 calls -> m00012/m00013
  // results). Pair-boundary widening pulls b1 past m00005 and b2 past m00011;
  // b2 and b3 must NOT treat the seam overlap with just-created same-batch
  // siblings as #1592 re-folds or deactivate b1/b2.
  const messages: CoreMessage[] = [
    text("u0", "user"),               // m00001 (seq 1)
    text("a1", "assistant"),          // m00002 (seq 2)
    toolCall("c1", "call-1"),         // m00003 (seq 3)
    toolCall("c2", "call-2"),         // m00004 (seq 4) <- range 1 endRef
    toolCall("c3", "call-3"),         // m00005 (seq 5) <- range 2 startRef
    toolResult("r1", "call-1"),       // m00006 (seq 6)
    toolResult("r2", "call-2"),       // m00007 (seq 7)
    toolResult("r3", "call-3"),       // m00008 (seq 8) <- b1 widens to here
    text("a2", "assistant"),          // m00009 (seq 9)
    toolCall("c4", "call-4"),         // m00010 (seq 10) <- range 2 endRef
    toolCall("c5", "call-5"),         // m00011 (seq 11) <- range 3 startRef
    toolResult("r4", "call-4"),       // m00012 (seq 12)
    toolResult("r5", "call-5"),       // m00013 (seq 13) <- b2 widens to here
    text("a3", "assistant"),          // m00014 (seq 14)
    text("u1", "user"),               // m00015 (seq 15) <- range 3 endRef
  ].map((m, idx) => ({ ...m, ledgerSeq: idx + 1 }));
  const state = seed(messages);

  const r = core.applyCompression({
    ranges: [
      { startRef: "m00001", endRef: "m00004", summary: "summary-one: phase 1 findings" },
      { startRef: "m00005", endRef: "m00010", summary: "summary-two: phase 2 analysis" },
      { startRef: "m00011", endRef: "m00015", summary: "summary-three: phase 3 wrap-up" },
    ],
    messages,
    state,
    config: config(),
  });

  assert.equal(r.result.errors.length, 0, r.result.errors.join("; "));
  assert.equal(r.result.blocksCreated, 3);
  const active = r.state.blocks.filter((b) => b.active);
  assert.equal(active.length, 3, "all three blocks must stay active");
  assert.deepEqual(
    active.map((b) => b.summary),
    [
      "summary-one: phase 1 findings",
      "summary-two: phase 2 analysis",
      "summary-three: phase 3 wrap-up",
    ],
  );
  for (const b of active) {
    assert.deepEqual(b.directBlockIds, [], `${b.blockId} must not consume same-batch siblings`);
  }
  assertDisjointDirectClaims(r.state, "3-range parallel burst");
  // Contiguous partition of all 15 messages with zero gaps and zero overlaps.
  const allCovered = active.flatMap((b) => b.effectiveMessageIds);
  assert.equal(allCovered.length, messages.length);
  assert.deepEqual(new Set(allCovered), new Set(messages.map((m) => m.id)));
  assert.deepEqual(
    active.map((b) => [b.startSeq, b.endSeq]),
    [
      [1, 8],
      [9, 13],
      [14, 15],
    ],
  );
});

test("reverse-order batch ranges where earlier sibling widens left into later range's requested span still preserve both blocks", () => {
  const core = createCore();
  // Caller submits the later range first: m00005..m00007 widens left across
  // the tool pair to include m00004, placing b1's earliest index inside the
  // second range's requested span (m00001..m00004). b2 must keep b1 active and
  // fold only the unclaimed prefix m00001..m00003.
  const messages: CoreMessage[] = [
    text("u0", "user"),         // m00001
    text("a1", "assistant"),    // m00002
    text("a2", "assistant"),    // m00003
    toolCall("c1", "call-1"),   // m00004
    toolResult("r1", "call-1"), // m00005
    text("a3", "assistant"),    // m00006
    text("u1", "user"),         // m00007
  ].map((m, idx) => ({ ...m, ledgerSeq: idx + 1 }));
  const state = seed(messages);

  const r = core.applyCompression({
    ranges: [
      { startRef: "m00005", endRef: "m00007", summary: "later block: result and tail" },
      { startRef: "m00001", endRef: "m00004", summary: "earlier block: lead-up" },
    ],
    messages,
    state,
    config: config(),
  });

  assert.equal(r.result.errors.length, 0, r.result.errors.join("; "));
  assert.equal(r.result.blocksCreated, 2);
  const active = r.state.blocks.filter((b) => b.active);
  assert.equal(active.length, 2, "both blocks must stay active in reverse-order batch");
  assert.deepEqual(
    active.map((b) => b.summary),
    ["later block: result and tail", "earlier block: lead-up"],
  );
  assert.deepEqual(active[0]!.directBlockIds, []);
  assert.deepEqual(active[1]!.directBlockIds, []);
  assertDisjointDirectClaims(r.state, "reverse-order batch");
  assert.deepEqual(
    active.map((b) => [b.startSeq, b.endSeq]),
    [
      [4, 7],
      [1, 3],
    ],
  );
});

test("cross-turn overlap with a pre-existing block still preserves #1592 containment re-fold semantics", () => {
  const core = createCore();
  const messages = [
    text("u0", "user"),
    text("a1", "assistant"),
    text("a2", "assistant"),
    toolCall("c1", "call-1"),
    toolResult("r1", "call-1"),
    text("a3", "assistant"),
    text("u1", "user"),
  ];
  const state = seed(messages);

  const first = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00004", summary: "turn 1 block" }],
    messages,
    state,
    config: config(),
  });
  assert.equal(first.result.errors.length, 0, first.result.errors.join("; "));
  assert.equal(first.state.blocks.length, 1);

  // Separate later compress call intentionally overlapping the pre-existing
  // block's seam must still contain and replace b1 (#1592).
  const second = core.applyCompression({
    ranges: [{ startRef: "m00005", endRef: "m00007", summary: "turn 2 re-fold including b1" }],
    messages,
    state: first.state,
    config: config(),
  });
  assert.equal(second.result.errors.length, 0, second.result.errors.join("; "));
  const active = second.state.blocks.filter((b) => b.active);
  assert.equal(active.length, 1, "pre-existing block should be contained and replaced on a separate turn");
  assert.deepEqual(active[0]!.directBlockIds, ["b1"]);
  assertDisjointDirectClaims(second.state, "cross-turn #1592 refold");
});

test("seam range left with nothing new is an idempotent no-op, not a batch rejection", () => {
  const core = createCore();
  // Same shape as the first test, but the second range's ONLY compressible
  // content is the seam pair itself (kept small so nothing else is left):
  // m00001 a1 / m00002 a2 / m00003 call / m00004 result.
  const messages = [
    text("a1", "assistant"),
    text("a2", "assistant"),
    toolCall("c1", "call-1"),
    toolResult("r1", "call-1"),
  ];
  const state = seed(messages);

  const r = core.applyCompression({
    ranges: [
      { startRef: "m00001", endRef: "m00003", summary: "lead-up and the call" },
      { startRef: "m00004", endRef: "m00004", summary: "the result alone" },
    ],
    messages,
    state,
    config: config(),
  });

  // The batch must survive: no errors, the second range reports the
  // #4521 no-op class (folded nothing, do not resend).
  assert.equal(r.result.errors.length, 0, r.result.errors.join("; "));
  assert.equal(r.result.blocksCreated, 1, "only the first sibling should create a block");
  assert.equal(r.state.blocks.filter((b) => b.active).length, 1, "first sibling block must stay active");
  assert.ok(
    r.result.warnings.some(
      (w) => /folded nothing/.test(w) && /already covered by active block/.test(w) && /do not resend this range/.test(w),
    ),
    `expected an already-covered no-op warning for the emptied seam range, got: ${JSON.stringify(r.result.warnings)}`,
  );
  assertDisjointDirectClaims(r.state, "result alone");
});

test("pre-existing covering block (no same-batch block) gets the covered wording, never a same-batch claim", () => {
  const core = createCore();
  // The covering block is created in an EARLIER turn; the retried range is a
  // sub-range of it whose anchor lies outside the requested span, so the
  // covering block is not nested in the range and the no-op lands on the
  // allCovered branch with no block created in this batch.
  const messages = [
    text("a1", "assistant"),
    text("a2", "assistant"),
    text("a3", "assistant"),
    text("a4", "assistant"),
    text("u1", "user"),
  ];
  const state = seed(messages);

  const r1 = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00004", summary: "early material" }],
    messages,
    state,
    config: config(),
  });
  assert.equal(r1.result.errors.length, 0, r1.result.errors.join("; "));
  assert.equal(r1.state.blocks.length, 1, "expected exactly one pre-existing block");

  const r2 = core.applyCompression({
    ranges: [{ startRef: "m00002", endRef: "m00004", summary: "retry sub-range" }],
    messages,
    state: r1.state,
    config: config(),
  });
  assert.equal(r2.result.errors.length, 0, r2.result.errors.join("; "));
  const warning = r2.result.warnings.find((w) => /folded nothing/.test(w));
  assert.ok(warning, `expected a no-op warning, got: ${JSON.stringify(r2.result.warnings)}`);
  // The covered wording — not the protected/filtered one — and no claim of
  // same-batch involvement (no block was created in this batch).
  assert.match(warning, /already covered by active block/);
  assert.doesNotMatch(warning, /same batch/);
  assertDisjointDirectClaims(r2.state, "pre-existing cover");
});

test("same-batch seam overlap plus protected uncovered remainder keeps protected/filtered wording", () => {
  const core = createCore();
  // Range 1 widens across call-1/result-1 to cover m00004. Range 2 asks for
  // m00004..m00006, where m00004 is covered by same-batch b1 and m00005..m00006
  // is a protected tool pair (never foldable). After stripping b1, directMessageIds
  // is non-empty (m00005, m00006) before protected filtering empties filteredIds —
  // so the no-op warning must keep the protected/filtered wording, not misreport
  // the whole range as already covered.
  const messages = [
    text("a1", "assistant"),
    text("a2", "assistant"),
    toolCall("c1", "call-1", "bash"),
    toolResult("r1", "call-1", "bash"),
    toolCall("p1", "call-prot", "pinned_tool"),
    toolResult("p2", "call-prot", "pinned_tool"),
  ];
  const state = seed(messages);

  const r = core.applyCompression({
    ranges: [
      { startRef: "m00001", endRef: "m00003", summary: "first block over call-1" },
      { startRef: "m00004", endRef: "m00006", summary: "seam plus protected tool" },
    ],
    messages,
    state,
    config: config({ protectedTools: ["pinned_tool"] }),
  });

  assert.equal(r.result.errors.length, 0, r.result.errors.join("; "));
  assert.equal(r.result.blocksCreated, 1);
  assert.equal(r.state.blocks.filter((b) => b.active).length, 1);
  const warning = r.result.warnings.find((w) => /folded nothing/.test(w));
  assert.ok(warning, `expected a no-op warning, got: ${JSON.stringify(r.result.warnings)}`);
  assert.match(warning, /protected or filtered/);
  assert.doesNotMatch(warning, /already covered by active block/);
  assertDisjointDirectClaims(r.state, "seam plus protected");
});

test("same-batch in-place refold followed by adjacent seam range preserves the refolded sibling", () => {
  const core = createCore();
  const messages = [
    text("u0", "user"),
    text("a1", "assistant"),
    text("a2", "assistant"),
    toolCall("c1", "call-1"),
    toolResult("r1", "call-1"),
    text("a3", "assistant"),
    text("u1", "user"),
  ];
  const state = seed(messages);

  // Turn 1: create b1 covering m00001..m00005 (widened across call-1/result-1).
  const first = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00004", summary: "initial b1 summary" }],
    messages,
    state,
    config: config(),
  });
  assert.equal(first.result.errors.length, 0, first.result.errors.join("; "));
  assert.equal(first.state.blocks.length, 1);

  // Mark b1 as inline-restored so a plain-ref resubmit over m00001..m00004
  // triggers in-place refold in the same batch as the adjacent range m00005..m00007.
  first.state.blocks[0]!.restoredInline = true;

  const second = core.applyCompression({
    ranges: [
      { startRef: "m00001", endRef: "m00004", summary: "refolded b1 summary" },
      { startRef: "m00005", endRef: "m00007", summary: "adjacent tail summary" },
    ],
    messages,
    state: first.state,
    config: config(),
  });

  assert.equal(second.result.errors.length, 0, second.result.errors.join("; "));
  const active = second.state.blocks.filter((b) => b.active);
  assert.equal(active.length, 2, "refolded sibling b1 must stay active alongside new b2");
  assert.deepEqual(
    active.map((b) => b.summary),
    ["refolded b1 summary", "adjacent tail summary"],
  );
  assert.deepEqual(active[1]!.directBlockIds, []);
  assertDisjointDirectClaims(second.state, "same-batch refold + seam");
});
