import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { applyStickyRemints, remintCoveredLiveIds } from "../src/instance-reid.js";
import { collectBlockContent } from "../src/decompress.js";
import { storeCoveredOriginals } from "../src/ccr.js";
import { createContentStore } from "../src/content-store.js";
import { defaultConfig } from "../src/config.js";
import type { CompressionBlock, CoreMessage } from "../src/types.js";

const HASH = "h_0123456789abcdef";
const EARLY = "h_aaaaaaaaaaaaaaaa";

function msg(
  id: string,
  text: string,
  role: CoreMessage["role"] = "user",
): CoreMessage {
  return { id, role, contentType: "text", text };
}

function folded(ids: string[]): CompressionBlock {
  return {
    blockId: "b1",
    runId: "r1",
    tier: 1,
    summary: "s",
    directMessageIds: [],
    effectiveMessageIds: ids,
    directBlockIds: [],
    compressedTokens: 0,
    createdAt: 0,
    survivedCount: 0,
    generation: "young",
    active: true,
  };
}

test("re-mints a live message whose id collides with a folded copy (#1476)", () => {
  const state = createInitialState();
  state.blocks.push(folded([HASH]));
  state.lastPassIds = [];
  const out = remintCoveredLiveIds([msg(HASH, "都按推荐来")], state);
  assert.equal(out[0].id, `${HASH}_1`);
});

test("leaves numbering untouched when the base is not folded (incident 3)", () => {
  const state = createInitialState();
  const msgs = [msg(HASH, "x"), msg(`${HASH}_1`, "x")];
  const out = remintCoveredLiveIds(msgs, state);
  assert.deepEqual(
    out.map((m) => m.id),
    [HASH, `${HASH}_1`],
  );
  assert.equal(out, msgs);
});

test("renumbers only the colliding new instance, keeping stable ids (#462)", () => {
  const state = createInitialState();
  state.blocks.push(folded([HASH]));
  state.lastPassIds = [`${HASH}_1`];
  // The bare instance is genuinely new (absent last pass); HASH_1 is not
  // exactly covered, so it keeps the converter's numbering. The renumbered
  // instance dodges the number the live HASH_1 already holds.
  const out = remintCoveredLiveIds(
    [msg(HASH, "a"), msg(`${HASH}_1`, "b")],
    state,
  );
  assert.deepEqual(
    out.map((m) => m.id),
    [`${HASH}_2`, `${HASH}_1`],
  );
});

test("skips instance numbers already claimed by folded copies", () => {
  const state = createInitialState();
  state.blocks.push(folded([HASH, `${HASH}_1`]));
  state.lastPassIds = [];
  const out = remintCoveredLiveIds([msg(HASH, "a")], state);
  assert.equal(out[0].id, `${HASH}_2`);
});

test("renumber skips numbers claimed by the previous pass inbound (#462)", () => {
  const state = createInitialState();
  state.blocks.push(folded([HASH]));
  // HASH_1 was live in the previous pass (ref'd there) but is no longer in the
  // resend set; re-minting it would alias its stale ref onto the new instance.
  state.lastPassIds = [`${HASH}_1`];
  const out = remintCoveredLiveIds([msg(HASH, "a")], state);
  assert.equal(out[0].id, `${HASH}_2`);
});

test("preserves the sub-id projection tail", () => {
  const state = createInitialState();
  state.blocks.push(folded([HASH]));
  state.lastPassIds = [];
  const out = remintCoveredLiveIds([msg(`${HASH}#sub`, "a")], state);
  assert.equal(out[0].id, `${HASH}_1#sub`);
});

test("ignores non-content-hash ids", () => {
  const state = createInitialState();
  state.blocks.push(folded(["acp_summary_b9"]));
  const out = remintCoveredLiveIds(
    [msg("acp_summary_b9", "x"), msg("host-123", "y")],
    state,
  );
  assert.deepEqual(
    out.map((m) => m.id),
    ["acp_summary_b9", "host-123"],
  );
});

test("is deterministic for a fixed (state, body)", () => {
  const state = createInitialState();
  state.blocks.push(folded([HASH]));
  state.lastPassIds = [];
  const a = remintCoveredLiveIds([msg(HASH, "x")], state).map((m) => m.id);
  const b = remintCoveredLiveIds([msg(HASH, "x")], state).map((m) => m.id);
  assert.deepEqual(a, b);
});

function seededFoldState(): ReturnType<typeof createInitialState> {
  const state = createInitialState();
  // Earlier "都按推荐来" was ref'd (m00001) then folded into b1 (off the wire).
  state.messageRefs.byRaw[HASH] = "m00001";
  state.messageRefs.byRef["m00001"] = HASH;
  state.blocks.push(folded([HASH]));
  return state;
}

test("fresh later user turn survives prune with a distinct id + ref (#1476 e2e)", () => {
  const core = createCore();
  const state = seededFoldState();
  // Pass A: history WITHOUT any HASH instance — establishes the prior-pass
  // snapshot the next pass discriminates against.
  const passA = core.processTurn({
    messages: [
      msg(EARLY, "帮我看看这段代码"),
      msg("acp_summary_b1", "[Compressed conversation section] …", "system"),
    ],
    state,
    config: defaultConfig(100000),
    tokenCount: 300,
  });
  // Pass B: the fresh resend whose bare id collides with the folded original
  // and was absent from pass A.
  const result = core.processTurn({
    messages: [
      msg(EARLY, "帮我看看这段代码"),
      msg("acp_summary_b1", "[Compressed conversation section] …", "system"),
      msg(HASH, "都按推荐来"),
    ],
    state: passA.state,
    config: defaultConfig(100000),
    tokenCount: 300,
  });
  const fresh = result.messages.find((m) => m.id === `${HASH}_1`);
  assert.ok(fresh, "fresh user turn must survive prune under a distinct id");
  assert.match(fresh!.text ?? "", /都按推荐来/);
  assert.ok(
    result.state.messageRefs.byRaw[`${HASH}_1`],
    "re-minted id gets a ref",
  );
  assert.ok(
    !result.messages.some((m) => m.id === HASH),
    "folded bare id must not be re-issued",
  );
});

test("post-fold resend of the folded original stays covered and pruned (#462 e2e)", () => {
  const core = createCore();
  const state = seededFoldState();
  // Pass A: the original "都按推荐来" still live (pre-fold shape).
  const passA = core.processTurn({
    messages: [msg(EARLY, "帮我看看这段代码"), msg(HASH, "都按推荐来")],
    state,
    config: defaultConfig(100000),
    tokenCount: 300,
  });
  // Pass B: the stateless host resends the SAME raw history. This is the
  // folded original's echo — #459 renumbered it, prune then missed it, and
  // the summarized content re-inflated the wire every turn.
  const result = core.processTurn({
    messages: [msg(EARLY, "帮我看看这段代码"), msg(HASH, "都按推荐来")],
    state: passA.state,
    config: defaultConfig(100000),
    tokenCount: 300,
  });
  assert.ok(
    !result.messages.some((m) => m.id === HASH || m.id === `${HASH}_1`),
    "echo of the folded original must stay pruned, not renumbered back onto the wire",
  );
  assert.ok(
    !result.state.messageRefs.byRaw[`${HASH}_1`],
    "no fresh ref may be minted for the echo",
  );
  assert.equal(
    result.state.messageRefs.byRaw[HASH],
    "m00001",
    "the folded original keeps its original ref (no churn)",
  );
});

test("first-user pinned echo keeps its id and ref across post-fold passes (#462 e2e)", () => {
  const core = createCore();
  const state = createInitialState();
  state.messageRefs.byRaw[HASH] = "m00001";
  state.messageRefs.byRef["m00001"] = HASH;
  state.blocks.push(folded([HASH]));
  const history = [msg(HASH, "开场白"), msg(EARLY, "后续")];
  const passA = core.processTurn({
    messages: history,
    state,
    config: defaultConfig(100000),
    tokenCount: 300,
  });
  const passB = core.processTurn({
    messages: history,
    state: passA.state,
    config: defaultConfig(100000),
    tokenCount: 300,
  });
  const pinned = passB.messages.find((m) => (m.text ?? "").includes("开场白"));
  assert.ok(pinned, "pinned first user message stays on the wire");
  assert.equal(pinned.id, HASH, "pinned first user message keeps its id");
  assert.equal(
    passB.state.messageRefs.byRaw[HASH],
    "m00001",
    "pinned first user message keeps its ref (no per-turn churn)",
  );
});

test("processTurn writes this pass's inbound ids into state.lastPassIds (#462)", () => {
  const core = createCore();
  const out = core.processTurn({
    messages: [msg(EARLY, "帮我看看这段代码"), msg(HASH, "都按推荐来")],
    state: createInitialState(),
    config: defaultConfig(100000),
    tokenCount: 300,
  });
  assert.deepEqual(out.state.lastPassIds, [EARLY, HASH]);
});

test("missing lastPassIds falls back to renumber-nothing for one pass (#462)", () => {
  const state = seededFoldState();
  const out = remintCoveredLiveIds([msg(HASH, "都按推荐来")], state);
  assert.equal(
    out[0].id,
    HASH,
    "0.0.95 semantics: untouched without a snapshot",
  );
  assert.equal(out.length, 1);
});

test("renumbers a new cluster extension off an INACTIVE block's covered ids (#2695)", () => {
  const state = createInitialState();
  // b2 died when the host decimated its substrate; its covered numbers are
  // h_.._5.._7 of the duplicated-reply cluster.
  const dead = folded([`${HASH}_5`, `${HASH}_6`, `${HASH}_7`]);
  dead.active = false;
  state.blocks.push(dead);
  // Last pass carried the continuing cluster h_.._0.._4 (a live sibling of
  // the same root) — so h_.._5 arriving now is a new extension, not a rewind.
  state.lastPassIds = [
    EARLY,
    HASH,
    `${HASH}_1`,
    `${HASH}_2`,
    `${HASH}_3`,
    `${HASH}_4`,
  ];
  const out = remintCoveredLiveIds(
    [
      msg(EARLY, "hi"),
      msg(HASH, "a"),
      msg(`${HASH}_1`, "a"),
      msg(`${HASH}_2`, "a"),
      msg(`${HASH}_3`, "a"),
      msg(`${HASH}_4`, "a"),
      msg(`${HASH}_5`, "a"),
    ],
    state,
  );
  const five = out.find((m) => (m.text ?? "") === "a" && m.id === `${HASH}_5`);
  assert.ok(!five, "the dead block's h_.._5 must not be re-occupied");
  const minted = out[out.length - 1]!;
  assert.equal(minted.id, `${HASH}_8`, "dodges the dead block's _5.._7");
  assert.equal(out[1]!.id, HASH, "continuing instances keep their ids");
});

test("keeps a whole-root rewind onto an inactive block intact (#2695)", () => {
  const state = createInitialState();
  const dead = folded([HASH, `${HASH}_1`]);
  dead.active = false;
  state.blocks.push(dead);
  // Prior pass saw none of this root (client trimmed it away); the arrival
  // is a rewind to a checkpoint that still holds the folded originals — an
  // echo class, not a new extension.
  state.lastPassIds = [EARLY];
  const out = remintCoveredLiveIds(
    [msg(EARLY, "hi"), msg(HASH, "a"), msg(`${HASH}_1`, "a")],
    state,
  );
  assert.deepEqual(
    out.map((m) => m.id),
    [EARLY, HASH, `${HASH}_1`],
    "rewind echoes keep the converter ids so the block can resurrect",
  );
});

test("sticky remintMap keeps colliding live message on its reminted id/ref across Pass B, Pass C, Pass D, and evicts on fold/drop", () => {
  const core = createCore();
  const state = seededFoldState();
  const cfg = defaultConfig(100_000);

  // Pass A: establishes lastPassIds without HASH.
  const passA = core.processTurn({
    messages: [
      msg(EARLY, "帮我看看这段代码"),
      msg("acp_summary_b1", "[Compressed conversation section] …", "system"),
    ],
    state,
    config: cfg,
    tokenCount: 300,
  });

  // Pass B: colliding HASH arrives live -> remints to HASH_1 and populates remintMap.
  const passB = core.processTurn({
    messages: [
      msg(EARLY, "帮我看看这段代码"),
      msg("acp_summary_b1", "[Compressed conversation section] …", "system"),
      msg(HASH, "都按推荐来"),
    ],
    state: passA.state,
    config: cfg,
    tokenCount: 300,
  });
  const refB = passB.state.messageRefs.byRaw[`${HASH}_1`];
  assert.ok(refB, "Pass B assigns a ref to HASH_1");
  assert.equal(passB.state.remintMap?.[HASH], `${HASH}_1`);

  // Pass C: client resends raw HASH while lastPassIds now contains HASH.
  // Sticky remintMap must keep it at HASH_1 with the exact same ref (no swallow by b1!).
  const passC = core.processTurn({
    messages: [
      msg(EARLY, "帮我看看这段代码"),
      msg("acp_summary_b1", "[Compressed conversation section] …", "system"),
      msg(HASH, "都按推荐来"),
    ],
    state: passB.state,
    config: cfg,
    tokenCount: 300,
  });
  const liveC = passC.messages.find((m) => m.id === `${HASH}_1`);
  assert.ok(liveC, "Pass C must keep colliding live message on HASH_1 instead of swallowing it into b1");
  assert.equal(passC.state.messageRefs.byRaw[`${HASH}_1`], refB, "Pass C must have zero ref churn");
  assert.equal(passC.state.remintMap?.[HASH], `${HASH}_1`);

  // Pass D: a 2nd identical colliding message arrives in the same cluster -> raw inbound is [HASH, HASH_1].
  // 1st holds sticky HASH_1; 2nd must be minted to HASH_2 and survive.
  const passD = core.processTurn({
    messages: [
      msg(EARLY, "帮我看看这段代码"),
      msg("acp_summary_b1", "[Compressed conversation section] …", "system"),
      msg(HASH, "都按推荐来"),
      msg(`${HASH}_1`, "都按推荐来"),
    ],
    state: passC.state,
    config: cfg,
    tokenCount: 300,
  });
  assert.ok(passD.messages.some((m) => m.id === `${HASH}_1`), "1st message stays at HASH_1");
  assert.ok(passD.messages.some((m) => m.id === `${HASH}_2`), "2nd message remints to HASH_2");
  const refD2 = passD.state.messageRefs.byRaw[`${HASH}_2`];
  assert.ok(refD2, "HASH_2 gets a distinct ref");
  assert.equal(passD.state.remintMap?.[HASH], `${HASH}_1`);
  assert.equal(passD.state.remintMap?.[`${HASH}_1`], `${HASH}_2`);

  // Pass E: resending both raw ids preserves HASH_1 and HASH_2 with zero ref churn.
  const passE = core.processTurn({
    messages: [
      msg(EARLY, "帮我看看这段代码"),
      msg("acp_summary_b1", "[Compressed conversation section] …", "system"),
      msg(HASH, "都按推荐来"),
      msg(`${HASH}_1`, "都按推荐来"),
    ],
    state: passD.state,
    config: cfg,
    tokenCount: 300,
  });
  assert.ok(passE.messages.some((m) => m.id === `${HASH}_1`));
  assert.ok(passE.messages.some((m) => m.id === `${HASH}_2`));
  assert.equal(passE.state.messageRefs.byRaw[`${HASH}_2`], refD2);

  // Fold HASH_1 into b2 and drop the 2nd message; Pass F remints raw HASH -> HASH_1 so b2 prunes it cleanly.
  const stateBeforeF = {
    ...passE.state,
    blocks: [...passE.state.blocks, { ...folded([`${HASH}_1`]), blockId: "b2", runId: "r2" }],
  };
  const passF = core.processTurn({
    messages: [
      msg(EARLY, "帮我看看这段代码"),
      msg("acp_summary_b1", "[Compressed conversation section] …", "system"),
      msg("acp_summary_b2", "[Compressed conversation section] …", "system"),
      msg(HASH, "都按推荐来"),
    ],
    state: stateBeforeF,
    config: cfg,
    tokenCount: 300,
  });
  assert.ok(!passF.messages.some((m) => m.id === HASH || m.id === `${HASH}_1`), "folded HASH_1 must be pruned once covered by b2");
  assert.equal(passF.state.remintMap?.[HASH], `${HASH}_1`);
  assert.equal(passF.state.remintMap?.[`${HASH}_1`], undefined, "evicted dropped HASH_1 binding");

  // Pass G: raw HASH disappears from inbound -> remintMap clears completely.
  const passG = core.processTurn({
    messages: [
      msg(EARLY, "帮我看看这段代码"),
      msg("acp_summary_b1", "[Compressed conversation section] …", "system"),
      msg("acp_summary_b2", "[Compressed conversation section] …", "system"),
    ],
    state: passF.state,
    config: cfg,
    tokenCount: 300,
  });
  assert.equal(passG.state.remintMap, undefined, "empty remintMap must be omitted");
  assert.equal("remintMap" in passG.state, false, "empty remintMap key must not linger on state");
});

test("inactive-block #2695 cluster extension stays reminted on Pass C without resurrecting dead block", () => {
  const core = createCore();
  const cfg = defaultConfig(100_000);
  const state = createInitialState();
  const dead = folded([`${HASH}_5`, `${HASH}_6`, `${HASH}_7`]);
  dead.blockId = "b2";
  dead.active = false;
  state.blocks.push(dead);
  const baseCluster: CoreMessage[] = [
    msg(EARLY, "hi"),
    msg(HASH, "a"),
    msg(`${HASH}_1`, "a"),
    msg(`${HASH}_2`, "a"),
    msg(`${HASH}_3`, "a"),
    msg(`${HASH}_4`, "a"),
  ];
  const passA = core.processTurn({ messages: baseCluster, state, config: cfg, tokenCount: 200 });
  const extCluster = [...baseCluster, msg(`${HASH}_5`, "a")];
  const passB = core.processTurn({ messages: extCluster, state: passA.state, config: cfg, tokenCount: 200 });
  assert.ok(passB.messages.some((m) => m.id === `${HASH}_8`), "Pass B dodges dead block onto _8");
  assert.equal(passB.state.blocks[0]!.active, false, "Pass B must keep dead block inactive");

  const passC = core.processTurn({ messages: extCluster, state: passB.state, config: cfg, tokenCount: 200 });
  assert.ok(passC.messages.some((m) => m.id === `${HASH}_8`), "Pass C must keep sticky _8");
  assert.ok(!passC.messages.some((m) => m.id === `${HASH}_5`), "Pass C must not leak _5");
  assert.equal(passC.state.blocks[0]!.active, false, "Pass C must not resurrect dead block");
});

test("c7e4730d-shaped colliding tail tool-call/tool-result pair survives across 3 passes", () => {
  const core = createCore();
  const cfg = defaultConfig(100_000);
  const tcId = "h_48e8aa276ca62d22";
  const trId = "h_59acf2bfde621794";
  const state = createInitialState();
  state.messageRefs.byRaw[tcId] = "m00103";
  state.messageRefs.byRef["m00103"] = tcId;
  state.messageRefs.byRaw[trId] = "m00120";
  state.messageRefs.byRef["m00120"] = trId;
  state.blocks.push(folded([tcId, trId]));

  const passA = core.processTurn({
    messages: [
      msg(EARLY, "open"),
      msg("acp_summary_b1", "[Compressed conversation section] …", "system"),
    ],
    state,
    config: cfg,
    tokenCount: 300,
  });

  const makeTail = () => [
    msg(EARLY, "open"),
    msg("acp_summary_b1", "[Compressed conversation section] …", "system"),
    { id: tcId, role: "assistant" as const, contentType: "tool-call" as const, toolName: "read_file", toolCallId: "c1", text: "{}" },
    { id: trId, role: "tool" as const, contentType: "tool-result" as const, toolName: "read_file", toolCallId: "c1", text: "ok" },
  ];

  const passB = core.processTurn({ messages: makeTail(), state: passA.state, config: cfg, tokenCount: 300 });
  const passC = core.processTurn({ messages: makeTail(), state: passB.state, config: cfg, tokenCount: 300 });
  const passD = core.processTurn({ messages: makeTail(), state: passC.state, config: cfg, tokenCount: 300 });

  for (const [label, res] of [["Pass B", passB], ["Pass C", passC], ["Pass D", passD]] as const) {
    const last = res.messages[res.messages.length - 1]!;
    assert.equal(last.role, "tool", `${label}: trailing tool-result must not be swallowed`);
    assert.equal(last.id, `${trId}_1`, `${label}: trailing tool-result keeps sticky _1 id`);
    assert.ok(res.messages.some((m) => m.id === `${tcId}_1`), `${label}: matching tool-call keeps sticky _1 id`);
  }
  assert.equal(passD.state.messageRefs.byRaw[`${trId}_1`], passB.state.messageRefs.byRaw[`${trId}_1`]);
});

test("applyStickyRemints is idempotent on single/chained remints and fixes downstream applyCompression, collectBlockContent, storeCoveredOriginals", () => {
  // 1) Pure idempotence on single and chained remints + post-prune subsets.
  const chainMap = { [HASH]: `${HASH}_1`, [`${HASH}_1`]: `${HASH}_2` };
  const preRemint = [msg(EARLY, "open"), msg(HASH, "dup"), msg(`${HASH}_1#tail`, "dup")];
  const once = applyStickyRemints(preRemint, chainMap);
  assert.deepEqual(
    once.map((m) => m.id),
    [EARLY, `${HASH}_1`, `${HASH}_2#tail`],
  );
  const twice = applyStickyRemints(once, chainMap);
  assert.equal(twice, once, "already-reminted array must be a no-op");
  const subset = [msg(`${HASH}_1`, "dup")];
  assert.equal(
    applyStickyRemints(subset, chainMap),
    subset,
    "post-prune subset must not double-remint HASH_1 -> HASH_2",
  );

  // 2) Raw pre-remint host messages passed directly to applyCompression /
  //    collectBlockContent / storeCoveredOriginals resolve reminted ids/refs.
  const core = createCore();
  const cfg = defaultConfig(100_000);
  cfg.compress.minCompressRange = 10;
  cfg.preserveRecentMessages = 1;
  cfg.preserveRecentTokens = 1;
  const seeded = seededFoldState();
  seeded.nextBlockId = 2;
  const passA = core.processTurn({
    messages: [
      msg(EARLY, "open context"),
      msg("acp_summary_b1", "[Compressed conversation section] …", "system"),
    ],
    state: seeded,
    config: cfg,
    tokenCount: 300,
  });

  const MID = "h_bbbbbbbbbbbbbbbb";
  const TAIL = "h_cccccccccccccccc";
  const rawPassB: CoreMessage[] = [
    msg(EARLY, "open context"),
    msg("acp_summary_b1", "[Compressed conversation section] …", "system"),
    msg(HASH, "都按推荐来，保留这条最新回复作为后续折叠对象"),
    msg(MID, "确认细节并整理需要折叠的中段记录"),
    msg(TAIL, "latest live turn"),
  ];
  const passB = core.processTurn({
    messages: rawPassB,
    state: passA.state,
    config: cfg,
    tokenCount: 400,
  });
  const remintedRef = passB.state.messageRefs.byRaw[`${HASH}_1`];
  const midRef = passB.state.messageRefs.byRaw[MID];
  assert.ok(remintedRef && midRef, "reminted HASH_1 and MID must both hold refs");

  const applied = core.applyCompression({
    messages: rawPassB,
    state: passB.state,
    config: cfg,
    ranges: [
      {
        startRef: remintedRef,
        endRef: midRef,
        topic: "reminted fold",
        summary: "Folded the sticky-reminted duplicate user reply and middle confirmation turn cleanly.",
      },
    ],
  });
  assert.equal(applied.result.errors.length, 0, `applyCompression failed: ${applied.result.errors.join("; ")}`);
  assert.equal(applied.result.blocksCreated, 1);
  const b2 = applied.state.blocks.find((b) => b.blockId !== "b1")!;
  assert.ok(b2.effectiveMessageIds.includes(`${HASH}_1`), "new block must cover HASH_1");

  const collected = collectBlockContent(applied.state, b2, rawPassB, { full: true });
  assert.equal(collected.count, 2);
  assert.match(collected.text, /都按推荐来，保留这条最新回复作为后续折叠对象/);

  const store = storeCoveredOriginals(
    createContentStore(),
    rawPassB,
    applied.state,
    [b2.blockId],
    (t) => Math.ceil(t.length / 4),
  );
  assert.equal(store.byRef[remintedRef]?.rawId, `${HASH}_1`);
  assert.match(store.byHash[store.byRef[remintedRef]!.hash] ?? "", /都按推荐来，保留这条最新回复作为后续折叠对象/);
});
