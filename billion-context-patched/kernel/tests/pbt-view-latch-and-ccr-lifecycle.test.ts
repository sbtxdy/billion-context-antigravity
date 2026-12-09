import { test } from "node:test";
import assert from "node:assert/strict";
import { applyAbsorb, ABSORBED_SUMMARY_PREFIX } from "../src/absorb.js";
import { isStoredPlaceholderText, storeCoveredOriginals } from "../src/ccr.js";
import { createCore } from "../src/compress.js";
import { defaultConfig } from "../src/config.js";
import { storeOriginal } from "../src/content-store.js";
import { refForRaw } from "../src/refs.js";
import { createInitialState } from "../src/state.js";
import { deactivateBlock } from "../src/index.js";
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

function baseCfg(overrides: Partial<Config> = {}): Config {
  const base = defaultConfig(100_000);
  return {
    ...base,
    preserveRecentMessages: 2,
    preserveRecentTokens: 0,
    compress: { minCompressRange: 2, minSummaryLength: 5, maxSummaryLength: 10_000 },
    ccr: {
      enabled: true,
      toolName: "acp_retrieve",
      minToolTokens: 120,
      excludeTools: ["read_file"],
      exemptErrors: true,
      maxHeadChars: 64,
      retrieveInlineTokens: 500,
    },
    ...overrides,
  };
}

test("PBT: foldBackupOnly keeps decompressed short/exemptErrors outputs verbatim while reprojectExcluded pierces null viewLatch", () => {
  const rng = mulberry32(0x71e7c0de);
  const core = createCore({ countTokens: defaultCountTokens });

  let shortDecompVerbatimHits = 0;
  let errDecompVerbatimHits = 0;
  let exclDecompVerbatimHits = 0;
  let reprojectThroughNullLatchHits = 0;
  let quietLatchHits = 0;

  for (let trial = 0; trial < 40; trial++) {
    const cfg = baseCfg();
    const bigBash = "ok output line\n".repeat(120);
    const shortBash = `short ok ${trial}`;
    const errBash = `Error: command exited with code 1\n` + "stack trace line\n".repeat(120);
    const largeRead = `export const val_${trial} = 1;\n` + "line\n".repeat(140);

    const messages: CoreMessage[] = [
      { id: `u0_${trial}`, role: "user", contentType: "text", text: "begin" },
      { id: `tc_big_${trial}`, role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: `c_big_${trial}`, text: `{"cmd":"cat big"}` },
      { id: `tr_big_${trial}`, role: "tool", contentType: "tool-result", toolName: "bash", toolCallId: `c_big_${trial}`, text: bigBash },
      { id: `tc_short_${trial}`, role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: `c_short_${trial}`, text: `{"cmd":"echo hi"}` },
      { id: `tr_short_${trial}`, role: "tool", contentType: "tool-result", toolName: "bash", toolCallId: `c_short_${trial}`, text: shortBash },
      { id: `tc_err_${trial}`, role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: `c_err_${trial}`, text: `{"cmd":"fail"}` },
      { id: `tr_err_${trial}`, role: "tool", contentType: "tool-result", toolName: "bash", toolCallId: `c_err_${trial}`, text: errBash },
      { id: `tc_rf_${trial}`, role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: `c_rf_${trial}`, text: `{"Path":"a.ts"}` },
      { id: `tr_rf_${trial}`, role: "tool", contentType: "tool-result", toolName: "read_file", toolCallId: `c_rf_${trial}`, text: largeRead },
      { id: `a_tail_${trial}`, role: "assistant", contentType: "text", text: "done" },
      { id: `u_tail_${trial}`, role: "user", contentType: "text", text: "next" },
    ];

    // Turn 1: Arrival CCR stubs bigBash, leaves shortBash, errBash, and largeRead verbatim, and arms viewLatches!
    const t1 = core.processTurn({
      messages,
      state: createInitialState(),
      config: cfg,
      tokenCount: 5_000,
      renderTags: "none",
    });
    assert.ok(isStoredPlaceholderText(t1.messages.find((m) => m.id === `tr_big_${trial}`)?.text ?? ""));
    assert.equal(t1.messages.find((m) => m.id === `tr_short_${trial}`)?.text, shortBash);
    assert.equal(t1.messages.find((m) => m.id === `tr_err_${trial}`)?.text, errBash);
    assert.equal(t1.messages.find((m) => m.id === `tr_rf_${trial}`)?.text, largeRead);
    assert.ok(t1.state.viewLatches, "viewLatches must be armed when CCR transformed tr_big");

    const rfRef = refForRaw(t1.state.messageRefs, `tr_rf_${trial}`)!;
    assert.equal(t1.state.viewLatches![rfRef]?.text, null, "untransformed excludeTools entry latched to null");

    // Turn 1b: Quiet turn replay must remain byte-identical
    const t1Quiet = core.processTurn({
      messages,
      state: t1.state,
      contentStore: t1.contentStore,
      config: cfg,
      tokenCount: 5_200,
      renderTags: "none",
    });
    assert.deepEqual(
      t1Quiet.messages.map((m) => m.text),
      t1.messages.map((m) => m.text),
      `trial=${trial}: quiet turn must preserve exact message texts`,
    );
    quietLatchHits++;

    // Fold shortBash + errBash + largeRead into a block and persist fold backups via storeCoveredOriginals
    const startRef = refForRaw(t1Quiet.state.messageRefs, `tc_short_${trial}`)!;
    const endRef = refForRaw(t1Quiet.state.messageRefs, `tr_rf_${trial}`)!;
    const folded = core.applyCompression({
      ranges: [{ startRef, endRef, summary: `Folded mid tools ${trial}` }],
      messages: t1Quiet.messages,
      state: t1Quiet.state,
      config: cfg,
    });
    assert.equal(folded.result.blocksCreated, 1);
    const blkId = folded.state.blocks[0]!.blockId;
    const storeWithBackups = storeCoveredOriginals(
      t1Quiet.contentStore,
      messages,
      folded.state,
      [blkId],
      defaultCountTokens,
    );

    // Decompress / deactivate block: shortBash, errBash, and largeRead MUST stay verbatim (never stubbed by foldBackupOnly)
    const deactBase = deactivateBlock(folded.state, [blkId]);
    const deactState = {
      ...deactBase,
      blocks: deactBase.blocks.map((b) => (b.blockId === blkId ? { ...b, expanded: true } : b)),
    };
    const t2 = core.processTurn({
      messages,
      state: deactState,
      contentStore: storeWithBackups,
      config: cfg,
      tokenCount: 5_500,
      renderTags: "none",
    });
    assert.equal(t2.messages.find((m) => m.id === `tr_short_${trial}`)?.text, shortBash);
    assert.equal(t2.messages.find((m) => m.id === `tr_err_${trial}`)?.text, errBash);
    assert.equal(t2.messages.find((m) => m.id === `tr_rf_${trial}`)?.text, largeRead);
    shortDecompVerbatimHits++;
    errDecompVerbatimHits++;
    exclDecompVerbatimHits++;

    // Now simulate batch-prune emergency-snip upgrading tr_rf with reprojectExcluded: true (even though viewLatches[rfRef] = { text: null })
    if (rng() < 0.85) {
      const upgradedStore = storeOriginal(t2.contentStore, {
        ref: rfRef,
        rawId: `tr_rf_${trial}`,
        text: largeRead,
        kind: "file read",
        toolName: "read_file",
        tokens: defaultCountTokens(largeRead),
        head: largeRead.slice(0, 64),
        reprojectExcluded: true,
      });
      // Confirm viewLatches[rfRef] was indeed { text: null } going into t3
      assert.equal(t2.state.viewLatches?.[rfRef]?.text, null);
      const t3 = core.processTurn({
        messages,
        state: t2.state,
        contentStore: upgradedStore,
        config: cfg,
        tokenCount: 5_600,
        renderTags: "none",
      });
      const r3Text = t3.messages.find((m) => m.id === `tr_rf_${trial}`)?.text ?? "";
      assert.ok(
        isStoredPlaceholderText(r3Text) && r3Text.includes(`#${rfRef}`),
        `trial=${trial}: reprojectExcluded placeholder must NOT be reverted to raw by null viewLatch`,
      );
      reprojectThroughNullLatchHits++;
    }
  }

  assert.equal(shortDecompVerbatimHits, 40);
  assert.equal(errDecompVerbatimHits, 40);
  assert.equal(exclDecompVerbatimHits, 40);
  assert.equal(quietLatchHits, 40);
  assert.ok(reprojectThroughNullLatchHits >= 25);
});

test("PBT: viewLatch never resurrects hidden pairs after block deactivation, and emergencyTruncateLatch never clobbers CCR or absorb summaries", () => {
  const rng = mulberry32(0x71e7b002);
  const core = createCore({ countTokens: defaultCountTokens });

  let noResurrectHits = 0;
  let absorbProtectedFromTruncHits = 0;
  let ccrProtectedFromTruncHits = 0;

  for (let trial = 0; trial < 36; trial++) {
    const cfg = baseCfg({
      truncate: {
        threshold: 0.8,
        targetSize: 0.5,
        maxToolResultTokens: 150,
        preserveRecentMessages: 2,
      },
      absorb: {
        enabled: true,
        toolName: "acp_absorb",
        minToolTokens: 100,
        contextThresholdPct: 0,
        excludeTools: [],
      },
    });

    const bigText = "payload segment ".repeat(400);
    const messages: CoreMessage[] = [
      { id: `u0_${trial}`, role: "user", contentType: "text", text: "go" },
      { id: `tc1_${trial}`, role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: `c1_${trial}`, text: "{}" },
      { id: `tr1_${trial}`, role: "tool", contentType: "tool-result", toolName: "bash", toolCallId: `c1_${trial}`, text: bigText },
      { id: `tc_rf_${trial}`, role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: `crf_${trial}`, text: `{"Path":"z.ts"}` },
      { id: `tr_rf_${trial}`, role: "tool", contentType: "tool-result", toolName: "read_file", toolCallId: `crf_${trial}`, text: bigText },
      { id: `a_mid_${trial}`, role: "assistant", contentType: "text", text: "ok" },
      { id: `u_mid_${trial}`, role: "user", contentType: "text", text: "more" },
      { id: `a_tail_${trial}`, role: "assistant", contentType: "text", text: "ack" },
      { id: `u_end_${trial}`, role: "user", contentType: "text", text: "end" },
    ];

    // Turn 1 above truncate threshold latches tr_rf (non-CCR) in emergencyTruncateLatch and stubs tr1 in CCR
    const t1 = core.processTurn({
      messages,
      state: createInitialState(),
      config: cfg,
      tokenCount: 95_000,
      renderTags: "none",
    });
    const r1Text = t1.messages.find((m) => m.id === `tr1_${trial}`)?.text ?? "";
    assert.ok(isStoredPlaceholderText(r1Text), "CCR stub must not be overwritten by emergencyTruncateLatch");
    ccrProtectedFromTruncHits++;

    const rfRef = refForRaw(t1.state.messageRefs, `tr_rf_${trial}`)!;
    assert.ok(
      t1.state.emergencyTruncateLatch?.some((e) => e.ref === rfRef),
      `trial=${trial}: unstubbed large read_file must enter emergencyTruncateLatch`,
    );

    // Now absorb tr_rf in inline-summary mode -> must prune rfRef from emergencyTruncateLatch AND never overwrite summary
    const absRes = applyAbsorb({
      ref: rfRef,
      summary: `Distilled read_file summary ${trial}`,
      messages,
      state: t1.state,
      config: cfg,
    });
    assert.equal(absRes.ok, true);
    assert.equal(
      absRes.state.emergencyTruncateLatch?.some((e) => e.ref === rfRef) ?? false,
      false,
      `trial=${trial}: applyAbsorb must evict absorbed ref from emergencyTruncateLatch`,
    );

    // Even if a stale emergencyTruncateLatch entry lingered in persisted state, processTurn in inline-summary mode must NOT clobber [ACP absorbed
    const poisonedState = {
      ...absRes.state,
      emergencyTruncateLatch: [
        ...(absRes.state.emergencyTruncateLatch ?? []),
        { ref: rfRef, text: "STALE_CLIP...[truncated for context space] — original ~999 tokens]...\n\nTAIL" },
      ],
    };
    const t2 = core.processTurn({
      messages,
      state: poisonedState,
      contentStore: t1.contentStore,
      config: cfg,
      tokenCount: 95_000,
      absorbViewMode: "inline-summary",
      renderTags: "none",
    });
    const absMsg = t2.messages.find((m) => m.id === `tr_rf_${trial}`);
    assert.ok(absMsg?.text?.startsWith(ABSORBED_SUMMARY_PREFIX), `trial=${trial}: stale truncate latch must not clobber inline absorbed summary`);
    absorbProtectedFromTruncHits++;

    // Hidden-pair resurrection check: drop-pair absorb (or hide) after viewLatch held text -> must never resurrect
    const latState = {
      ...t1.state,
      viewLatches: {
        ...(t1.state.viewLatches ?? {}),
        [rfRef]: { text: "LATCHED_OLD_TEXT" },
      },
    };
    const absDrop = applyAbsorb({
      ref: rfRef,
      summary: `Drop pair ${trial}`,
      messages,
      state: latState,
      config: cfg,
    });
    // Re-attach stale non-hidden latch entry before running drop-pair processTurn
    const staleLatState = {
      ...absDrop.state,
      viewLatches: { [rfRef]: { text: "LATCHED_OLD_TEXT" } },
      viewLatchConfigDigest: latState.viewLatchConfigDigest,
    };
    const t3 = core.processTurn({
      messages: rng() < 0.5 ? messages : messages.slice(),
      state: staleLatState,
      contentStore: t1.contentStore,
      config: cfg,
      tokenCount: 95_000,
      absorbViewMode: "drop-pair",
      renderTags: "none",
    });
    assert.equal(t3.messages.some((m) => m.id === `tr_rf_${trial}`), false, `trial=${trial}: hidden pair must never resurrect via viewLatch`);
    assert.equal(t3.state.viewLatches?.[rfRef]?.hidden, true);
    noResurrectHits++;
  }

  assert.equal(ccrProtectedFromTruncHits, 36);
  assert.equal(absorbProtectedFromTruncHits, 36);
  assert.equal(noResurrectHits, 36);
});
