import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BLOCKED_REF,
  indexToRef,
  restampRefsToLedger,
} from "../src/refs.js";
import {
  createContentStore,
  restampContentStore,
  retrieveByRef,
  storeOriginal,
  type MessageContentStore,
} from "../src/content-store.js";
import { createInitialState } from "../src/state.js";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("PBT: restampRefsToLedger + restampContentStore preserves live bijection, never reuses superseded slots, preserves CCR ownership, and is idempotent", () => {
  const SEED = 0x55a1d902;
  const rng = mulberry32(SEED);

  for (let c = 0; c < 120; c++) {
    const n = 4 + Math.floor(rng() * 14);
    const byRaw: Record<string, string> = {};
    const byRef: Record<string, string> = {};
    const rawIds: string[] = [];

    // Assign randomized non-contiguous initial refs (and optional BLOCKED slots)
    const usedInit = new Set<number>();
    for (let i = 0; i < n; i++) {
      const rawId = `raw_${c}_${i}`;
      rawIds.push(rawId);
      if (rng() < 0.15) {
        byRaw[rawId] = BLOCKED_REF;
      } else {
        let num = 1 + Math.floor(rng() * (n * 2));
        while (usedInit.has(num)) num++;
        usedInit.add(num);
        const ref = indexToRef(num);
        byRaw[rawId] = ref;
        byRef[ref] = rawId;
      }
    }

    // Store CCR entries for a subset of mapped rawIds
    let cs: MessageContentStore = createContentStore();
    const expectedTextByRaw = new Map<string, string>();
    for (const rawId of rawIds) {
      const ref = byRaw[rawId]!;
      if (ref !== BLOCKED_REF && rng() < 0.7) {
        const text = `ORIGINAL_PAYLOAD_FOR_${rawId}_seed_${c}`;
        expectedTextByRaw.set(rawId, text);
        cs = storeOriginal(cs, {
          ref,
          rawId,
          hash: `h_${rawId}`,
          kind: "tool-result",
          toolName: "read_file",
          text,
          tokens: 100,
          chars: text.length,
        });
      }
    }

    // Also inject a dead/unmapped rawId in contentStore whose old ref may be claimed by a live message
    if (rawIds.length > 0 && byRaw[rawIds[0]!] !== BLOCKED_REF) {
      cs = storeOriginal(cs, {
        ref: "m00099",
        rawId: `dead_${c}`,
        hash: `h_dead_${c}`,
        kind: "tool-result",
        toolName: "bash",
        text: `DEAD_ORIGINAL_${c}`,
        tokens: 50,
        chars: 20,
      });
    }

    // Build randomized seqByRawId (subset of rawIds, non-sequential seqs to stress rehoming/cycles)
    const seqByRawId = new Map<string, number>();
    let seq = 0;
    for (const rawId of rawIds) {
      seq += 1 + Math.floor(rng() * 3);
      if (rng() < 0.85) seqByRawId.set(rawId, seq);
    }

    const state = createInitialState();
    state.messageRefs = { byRaw, byRef };
    const snapshotRefsBefore = JSON.parse(JSON.stringify(state.messageRefs));

    const outcome = restampRefsToLedger(state, seqByRawId);
    const restampedStore = restampContentStore(cs, state.messageRefs.byRaw);

    // Invariant 1: Live bijection between byRaw and byRef (excluding BLOCKED)
    const afterRaw = state.messageRefs.byRaw;
    const afterRef = state.messageRefs.byRef;
    for (const [rId, ref] of Object.entries(afterRaw)) {
      if (ref === BLOCKED_REF) continue;
      assert.equal(afterRef[ref], rId, `seed=${SEED} case=${c}: byRef[${ref}] must point back to ${rId}`);
    }
    for (const [ref, rId] of Object.entries(afterRef)) {
      assert.notEqual(ref, BLOCKED_REF);
      assert.equal(afterRaw[rId], ref, `seed=${SEED} case=${c}: byRaw[${rId}] must point back to ${ref}`);
    }

    // Invariant 2: #5196 / S13c slot retirement & strict zero-overlap rule:
    // - Every superseded oldRef is no longer held by its previous owner.
    // - When prevRawId is a backed mover (present in seqByRawId), its vacated
    //   oldRef stays retired (afterRef[oldRef] === undefined) regardless of map order.
    // - When prevRawId is an unbacked occupant displaced by a backed mover (S13c),
    //   any new occupant must have seq+1 === oldRef.
    for (const [oldRef, prevRawId] of outcome.superseded) {
      assert.notEqual(
        afterRaw[prevRawId],
        oldRef,
        `seed=${SEED} case=${c}: ${prevRawId} still holds its superseded ref ${oldRef}`,
      );
      const currentOwner = afterRef[oldRef];
      if (seqByRawId.has(prevRawId)) {
        assert.equal(
          currentOwner,
          undefined,
          `seed=${SEED} case=${c}: vacated backed mover ref ${oldRef} (from ${prevRawId}) was reused by ${currentOwner}`,
        );
      } else if (currentOwner !== undefined) {
        const ownerSeq = seqByRawId.get(currentOwner);
        assert.ok(
          ownerSeq !== undefined && indexToRef(ownerSeq + 1) === oldRef,
          `seed=${SEED} case=${c}: superseded ref ${oldRef} (from ${prevRawId}) was reused by non-seat owner ${currentOwner}`,
        );
      }
    }

    // Invariant 3: CCR original ownership conservation
    for (const [rawId, expectedText] of expectedTextByRaw) {
      const liveRef = afterRaw[rawId];
      assert.ok(liveRef && liveRef !== BLOCKED_REF, `seed=${SEED} case=${c}: ${rawId} lost live ref`);
      const got = retrieveByRef(restampedStore, liveRef);
      assert.equal(got.ok, true, `seed=${SEED} case=${c}: retrieveByRef(${liveRef}) failed`);
      if (got.ok) {
        assert.equal(got.entry.rawId, rawId);
        assert.equal(got.text, expectedText, `seed=${SEED} case=${c}: content mismatch for ${rawId} at ${liveRef}`);
      }
    }

    // Invariant 4: Post-alignment idempotency (second pass is no-op in mappings/values)
    assert.equal(state.refLedgerAligned, true);
    const secondOutcome = restampRefsToLedger(state, seqByRawId);
    assert.equal(secondOutcome.restamped, 0);
    assert.equal(secondOutcome.rehomed, 0);
    assert.equal(secondOutcome.superseded.size, 0);
    const secondStore = restampContentStore(restampedStore, state.messageRefs.byRaw);
    assert.deepEqual(secondStore, restampedStore, `seed=${SEED} case=${c}: restampContentStore changed content on second pass`);

    void snapshotRefsBefore;
  }
});
