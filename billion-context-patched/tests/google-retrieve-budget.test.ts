import assert from "node:assert/strict";
import { test } from "node:test";
import { createContentStore, createCore, defaultConfig, defaultCountTokens, storeOriginal } from "acp-kernel";
import type { GooglePart } from "acp-kernel/wire";
import { adoptContentStore, storeEffectiveCcr } from "../src/ccr-store.ts";
import { contextFeedbackSummary, type ReturnFeedback } from "../src/context-feedback.ts";
import { executeProxyTool, runCompressLoop, type CompressLoopAdapter, type LoopCtx } from "../src/loop/core.ts";
import {
    createRoundRetrieveTracking, createTurnRetrieveBudgetState, IN_TURN_MAX_INLINE_RETRIEVE_TOKENS,
    planInlineRetrieve, recordExecutedProxyToolOutcome,
} from "../src/loop/retrieve-guard.ts";
import { createSession } from "../src/session.ts";
import { rewriteGoogleJsonResponseAsync } from "../src/stream-google.ts";
import { CALIBRATION_PROVENANCE_TEXT_ONLY } from "../src/util.ts";

const model = "gemini-4-neon";
const origin = "https://example.invalid";
const tool = "acp_retrieve";
const slices = ["m00001", "m00002"].map(ref => ({ ref, lineStart: 1, lineEnd: 200 }));

function fixture(id: string): LoopCtx & { model: string } {
    const session = createSession(id);
    storeEffectiveCcr(session, { enabled: true, retrieveInlineTokens: 25_000 });
    Object.assign(session.stats, {
        calibratedEstimate: 1.5, calibratedEstimateOrigin: origin, calibratedEstimateModel: model,
        calibratedEstimateProvenance: CALIBRATION_PROVENANCE_TEXT_ONLY,
    });
    let store = createContentStore();
    for (const { ref } of slices) {
        const text = ("附".repeat(90) + "\n").repeat(200);
        store = storeOriginal(store, {
            ref, rawId: "raw-" + ref, kind: "shell output", toolName: "run_command",
            head: "example", text, tokens: defaultCountTokens(text),
        });
    }
    adoptContentStore(session, store);
    return {
        session, model, upstreamOrigin: origin, protocol: "google", core: createCore(), config: defaultConfig(512_000),
        messages: [{ id: "u1", role: "user", contentType: "text", text: "Compare the two logs." }], log: () => {},
    };
}

function checkPages(pages: string[], events: ReturnFeedback[]) {
    assert.equal(pages.length, 2);
    assert.equal(events.length, 2);
    assert.match(pages[0]!, /附{90}/u);
    assert.match(pages[1]!, /lineStart=\d+ for next page/);
    assert.match(pages[1]!, /附{90}/u);
    let total = 0;
    for (const [i, page] of pages.entries()) {
        assert.match(page, /<\/acp-retrieved>$/);
        const tokens = defaultCountTokens(page);
        assert.equal(events[i]!.tokens, tokens, "feedback counts the receipt once, without the route multiplier");
        total += Math.ceil(1.5 * (tokens + defaultCountTokens(JSON.stringify(slices[i]))));
    }
    assert.ok(total <= IN_TURN_MAX_INLINE_RETRIEVE_TOKENS, String(total));
    assert.ok(total > 31_000, "the first page must not be charged again against the second page");
}

test("streamed parallel retrieves share the remaining CJK budget and preserve deferred delivery", async () => {
    const ctx = fixture("retrieve-budget-sse");
    const empty = () => Buffer.alloc(0);
    const adapter: CompressLoopAdapter = {
        buildRequest() { throw new Error("a real tool call must defer both receipts"); },
        async *parseStream() {
            for (const args of slices) {
                yield { kind: "tool_call", name: tool, callId: args.ref, arguments: JSON.stringify(args) };
            }
            yield { kind: "tool_call", name: "read_file", callId: "real", arguments: "{}" };
            yield { kind: "done", finishReason: "STOP" };
        },
        emitText: empty, emitToolCall: empty, emitMarker: empty, emitCompletion: empty,
        emitError(message) { throw new Error(message); },
    };
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });
    for await (const _ of runCompressLoop(stream, ctx, { contents: [] }, { model, url: origin, headers: {} }, adapter, "")) {}
    const queue = ctx.session.pendingRetrievals;
    const pages = queue.map(item => {
        const text = item.injection.text!;
        assert.ok(item.retrieveDedup);
        assert.equal(item.tokens, defaultCountTokens(text));
        return text.slice(text.indexOf("\n") + 1);
    });
    checkPages(pages, queue.flatMap(item => item.returnFeedback ?? []));
    assert.equal(contextFeedbackSummary(ctx.session.metadata)?.effectiveReads, 0);
});

test("a single Google JSON response shares one budget across all its function calls", async () => {
    const ctx = fixture("retrieve-budget-json");
    const pending: ReturnFeedback[] = [];
    const parts: GooglePart[] = slices.map(args => ({ functionCall: { name: tool, args } }));
    const body = { candidates: [{ content: { parts } }] };
    await rewriteGoogleJsonResponseAsync(body, ctx, undefined, pending);
    const note = body.candidates[0]!.content.parts[0]?.text;
    assert.ok(note);
    checkPages(note.split(/\n(?=\[acp-retrieved #)/), pending);
    assert.equal(contextFeedbackSummary(ctx.session.metadata)?.effectiveReads, 0);
});

test("a pause neither records a read nor poisons dedup, and a redirected retry fits the complete receipt", () => {
    const ctx = fixture("retrieve-budget-pause");
    const session = ctx.session;
    session.restampSuperseded = new Map([["m00099", "raw-m00001"]]);
    session.state.messageRefs.byRaw["raw-m00001"] = "m00001";
    const keys = new Set<string>();
    const pending: ReturnFeedback[] = [];
    const run = (args: Record<string, unknown>, tokens: number) =>
        executeProxyTool(tool, args, ctx, undefined, undefined, keys, pending, tokens);
    const query = { ...slices[0], ref: "m00099" };
    const paused = run(query, 1);
    assert.match(paused.text, /acp_retrieve PAUSED/);
    assert.match(run({ ref: "m00001" }, 100).text, /acp_retrieve PAUSED/);
    assert.equal(session.stats.retrieveHits ?? 0, 0);
    assert.equal(session.stats.retrieveMisses ?? 0, 0);
    assert.equal(keys.size, 0);
    assert.equal(pending.length, 0);
    const state = createTurnRetrieveBudgetState();
    const roundState = createRoundRetrieveTracking();
    recordExecutedProxyToolOutcome({
        state, roundState, result: paused, resultIndex: 0, toolName: tool, rawRetrieveRef: query.ref,
        isRetrieveCall: true, isSearchCall: false, calFactor: 1, argumentsText: JSON.stringify(query),
    });
    assert.equal(state.hits, 0);
    assert.equal(state.inlineTokens, 0);
    assert.equal(roundState.hadPausedOrSkipped, true);
    assert.match(run({ ref: "m09999" }, 1).text, /not found/);
    const page = run(query, 600).text;
    assert.match(page, /renumbered/);
    assert.match(page, /<\/acp-retrieved>$/);
    assert.ok(defaultCountTokens(page) <= 600);
    assert.equal(pending[0]?.tokens, defaultCountTokens(page));
    assert.match(run(query, 600).text, /acp_retrieve skipped/);
    assert.equal(pending.length, 1);
});

test("the argument reservation respects model, origin and text-only calibration provenance", () => {
    const { session } = fixture("retrieve-budget-route");
    const args = JSON.stringify({ ref: "m00001", pattern: "结果".repeat(30) });
    const plan = (m: string, url: string) => planInlineRetrieve(100, args, session, m, url, 1_000).replyTokens;
    const raw = 900 - defaultCountTokens(args);
    assert.equal(plan(model, origin + "/v1internal"), 600 - defaultCountTokens(args));
    assert.equal(plan("claude-other", origin), raw);
    assert.equal(plan(model, "https://other.invalid"), raw);
    delete session.stats.calibratedEstimateProvenance;
    assert.equal(plan(model, origin), raw);
});
