import assert from "node:assert/strict";
import { test } from "node:test";
import { createCore, defaultConfig, defaultCountTokens, type CoreMessage } from "acp-kernel";
import {
    commitRetrievalsWithRollback, drainPendingRetrievals, dropRetrievals,
    rollbackCommittedRetrievals, storeEffectiveCcr,
} from "../src/ccr-store.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import { contextFeedbackSummary } from "../src/context-feedback.ts";
import { resolveDecompress } from "../src/decompress-shared.ts";
import { createNudgeBookingTracker } from "../src/server/relay-egress.ts";
import { handleNonStreamingRewrite } from "../src/server/relay-response.ts";
import { createSession, getSession } from "../src/session.ts";
import { applyRanges } from "../src/stream.ts";

const span = { startId: "m00001", endId: "m00002" };
const initial = "The setup is complete and the initial configuration and regression checks passed.";

function setup(session = createSession("fold-feedback")) {
    const core = createCore();
    const config = defaultConfig(200_000);
    storeEffectiveCcr(session, { enabled: true });
    const raw = Array.from({ length: 14 }, (_, i): CoreMessage => ({
        id: "h_" + i, contentType: "text", role: i % 2 ? "assistant" : "user", text: "Detail " + i + " " + "z".repeat(3000),
    }));
    const turn = core.processTurn({ messages: raw, state: session.state, config, tokenCount: 12_000, renderTags: "none" });
    session.state = turn.state;
    // Earlier pruning has already removed most of the first row from the wire.
    const messages = [...turn.messages];
    messages[0] = { ...messages[0]!, text: "live preview" };
    const ctx = { core, config, messages, compressMessages: raw, session, log: () => {} };
    return ctx;
}

function fold(ctx = setup()) {
    const { session } = ctx;
    const apply = (summary: string) => applyRanges(parseCompressInput({ content: [{ ...span, summary }] }), ctx);
    const outcome = apply(initial);
    assert.equal(outcome.blocksCreated, 1, outcome.text);
    const blockId = session.state.blocks[0]!.blockId;
    const stats = () => contextFeedbackSummary(session.metadata)!.layers.fold;
    return { ctx, apply, session, blockId, stats };
}

test("the Google JSON lane measures pruned input but still folds and caches the original text", async () => {
    const { core, config, session, messages, compressMessages } = setup();
    messages[1] = { ...messages[1]!, text: "short" };
    const call = { name: "compress", args: { content: [{ ...span, summary: initial }] } };
    const responseBody = Response.json({ candidates: [{ content: { parts: [{ functionCall: call }] } }] }).body!;
    type Input = Parameters<typeof handleNonStreamingRewrite>[0];
    let reply = "";
    await handleNonStreamingRewrite({
        core, config, responseBody,
        res: { end: (text: string) => { reply = text; } } as Input["res"],
        opts: { debug: false } as Input["opts"],
        prepared: {
            session, protocol: "google", stream: false, body: "{}", compressInjected: true,
            processedMessages: messages, originalMessages: compressMessages,
        },
        wireBody: "{}", foldEpochAtStart: 0, mySendSeq: 1, clientAbort: new AbortController(),
        nudgeTracker: createNudgeBookingTracker(), log: () => {},
        finalizeAttachedRetrievals: () => {}, rollbackAttachedRetrievals: () => {}, clearUpstreamTimer: () => {},
    });
    assert.match(reply, /Compressed m00001/);
    assert.ok(session.blockContents.get("b1")?.full.text.includes(compressMessages[0]!.text!));
    const live = defaultCountTokens("live preview") + defaultCountTokens("short");
    assert.equal(contextFeedbackSummary(session.metadata)?.layers.fold.saved, live - defaultCountTokens(initial));
});

test("an ancestor block lookup is read-only for both sessions' fold feedback", () => {
    const { ctx, session, blockId, stats } = fold(setup(getSession("feedback-parent")));
    const child = createSession("feedback-child");
    child.metadata.derivedFromSessionId = session.id;
    const out = resolveDecompress({ blockId }, { ...ctx, session: child, messages: [], compressMessages: [] });
    assert.match(out.text, /read-only from derived session/);
    assert.equal(contextFeedbackSummary(child.metadata), undefined);
    assert.equal(stats().returned, 0);
});

test("fold accounting uses the observed view and only the incremental saving of an in-place refold", () => {
    const { ctx, session, blockId, apply, stats } = fold();
    const live = defaultCountTokens(ctx.messages[0]!.text!) + defaultCountTokens(ctx.messages[1]!.text!);
    assert.equal(stats().saved, live - defaultCountTokens(initial));
    assert.equal(resolveDecompress({ blockId: "b999" }, ctx).outcome, "failure");
    assert.equal(stats().returned, 0);
    const restored = resolveDecompress({ blockId }, ctx);
    assert.equal(restored.outcome, "success");
    const returned = defaultCountTokens(restored.text);
    assert.equal(stats().returned, returned);
    ctx.messages = [];
    ctx.compressMessages = [];
    assert.equal(apply(initial + " Additional unnecessary context.").outcome, "refused");
    assert.equal(stats().saved, live - defaultCountTokens(initial));
    const shorter = "Re-summarized: initial phase, setup and config done.";
    assert.equal(apply(shorter).blocksCreated, 1);
    assert.equal(session.state.blocks.length, 1);
    const saved = live - defaultCountTokens(shorter);
    assert.deepEqual(stats(), { saved, returned, net: saved - returned });
});

test("whole-block export charges its pointer text only", () => {
    const { ctx, session, blockId, stats } = fold();
    session.blockContents.set(blockId, { one: null, full: { count: 2, text: "detail".repeat(5000) } });
    const out = resolveDecompress({ blockId }, ctx);
    assert.match(out.text, /written to:/);
    assert.equal(stats().returned, defaultCountTokens(out.text));
});

test("range returns charge one delivered payload and roll back a truncated response", () => {
    const { ctx, session, blockId, stats } = fold();
    for (let i = 0; i < 2; i++) assert.equal(resolveDecompress({ blockId, ...span }, ctx).outcome, "success");
    assert.equal(session.pendingRetrievals.length, 1);
    assert.equal(stats().returned, 0);
    const item = session.pendingRetrievals[0]!;
    item.deferredProxy = true;
    const expected = defaultCountTokens(item.injection.text!);
    const rb = commitRetrievalsWithRollback(session, [item.ref]);
    assert.ok(rb);
    assert.equal(stats().returned, expected);
    assert.ok(rollbackCommittedRetrievals(session, rb, "truncated"));
    assert.equal(stats().returned, 0);
    assert.equal(drainPendingRetrievals(session).length, 1);
    assert.equal(drainPendingRetrievals(session).length, 0);
    assert.equal(stats().returned, expected);
    resolveDecompress({ blockId, ...span }, ctx);
    dropRetrievals(session, [item.ref], "upstream HTTP 400");
    assert.equal(stats().returned, expected);
});
