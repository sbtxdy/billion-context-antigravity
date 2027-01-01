import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { Writable } from "node:stream";
import { test } from "node:test";
import { createContentStore, createCore, defaultConfig, defaultCountTokens, storeOriginal, type CoreMessage } from "acp-kernel";
import { adoptContentStore, storeEffectiveCcr } from "../src/ccr-store.ts";
import { contextFeedbackSummary } from "../src/context-feedback.ts";
import { createNudgeBookingTracker } from "../src/server/relay-egress.ts";
import { installV1ResponseFramer } from "../src/server/relay-google-wire.ts";
import { handleNonStreamingRewrite } from "../src/server/relay-response.ts";
import { createSession } from "../src/session.ts";

const zero = { reads: 0, ccr: 0, fold: 0 };
type Input = Parameters<typeof handleNonStreamingRewrite>[0];

function fixture(finishReason?: string, error?: object, range = false) {
    const session = createSession("json-feedback");
    storeEffectiveCcr(session, { enabled: true, retrieveInlineTokens: 5000 });
    const text = "original shell output";
    const ref = "m00002";
    adoptContentStore(session, storeOriginal(createContentStore(), {
        ref, rawId: "source", kind: "shell output", toolName: "run_command", head: text, text, tokens: defaultCountTokens(text),
    }));
    session.state.messageRefs = { byRef: { [ref]: "source" }, byRaw: { source: ref } };
    session.state.blocks.push({
        blockId: "b1", runId: "r1", tier: 1, summary: "summary", active: true,
        directMessageIds: ["source"], effectiveMessageIds: ["source"], directBlockIds: [],
        compressedTokens: 100, createdAt: Date.now(), survivedCount: 0, generation: "young",
    });
    session.blockContents.set("b1", { one: null, full: { text: "cached whole block", count: 1 } });
    const messages: CoreMessage[] = [{ id: "turn", role: "user", contentType: "text", text: "Read the saved output." }];
    const parts = [
        { functionCall: { name: "acp_retrieve", args: { ref } } },
        { functionCall: { name: "decompress", args: { blockId: "b1", ...(range ? { startId: ref, endId: ref } : {}) } } },
    ];
    const responseBody = Response.json({ candidates: [{ content: { parts }, finishReason }], error }).body!;
    const clientAbort = new AbortController();
    const run = (res: http.ServerResponse) => handleNonStreamingRewrite({
        res, clientAbort, responseBody, core: createCore(), config: defaultConfig(200_000), opts: { debug: false } as Input["opts"],
        prepared: {
            session, protocol: "google", stream: false, body: "{}", compressInjected: true,
            processedMessages: messages, originalMessages: messages,
        },
        wireBody: "{}", foldEpochAtStart: 0, mySendSeq: 1, nudgeTracker: createNudgeBookingTracker(), log: () => {},
        finalizeAttachedRetrievals: () => {}, rollbackAttachedRetrievals: () => {}, clearUpstreamTimer: () => {},
    });
    const counts = () => {
        const summary = contextFeedbackSummary(session.metadata)!;
        return { reads: summary.effectiveReads, ccr: summary.layers.ccr.returned, fold: summary.layers.fold.returned };
    };
    return { session, clientAbort, run, counts };
}

async function deliver(input: ReturnType<typeof fixture>, abort = false) {
    let before: ReturnType<typeof input.counts> | undefined;
    const server = http.createServer((_req, res) => {
        installV1ResponseFramer(res);
        res.once("prefinish", () => {
            before = input.counts();
            if (abort) input.clientAbort.abort();
        });
        input.run(res).catch(err => res.destroy(err));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        const reply = await fetch("http://127.0.0.1:" + address.port, { method: "POST" });
        const { response } = await reply.json() as { response: { candidates: { finishReason: string; content: { parts: { text: string }[] } }[] } };
        assert.deepEqual(before, zero, "no return feedback before the v1 envelope finishes");
        assert.equal(response.candidates[0]!.finishReason, "STOP", "proxy-only rewrites keep the wire behavior");
        const note = response.candidates[0]!.content.parts[0]!.text;
        assert.match(note, /original shell output/);
        assert.equal(input.session.stats.retrieveHits, 1);
        return note;
    } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
}

test("JSON acknowledges CCR and whole-block content when the v1 response finishes", async () => {
    const input = fixture("STOP");
    const note = await deliver(input);
    assert.match(note, /cached whole block/);
    const split = note.indexOf("\n[Block b1");
    assert.ok(split > 0);
    assert.deepEqual(input.counts(), {
        reads: 1, ccr: defaultCountTokens(note.slice(0, split)), fold: defaultCountTokens(note.slice(split + 1)),
    });
});

test("MAX_TOKENS with a delivered JSON range charges the drained body once", async () => {
    const input = fixture("MAX_TOKENS", undefined, true);
    const note = await deliver(input);
    const body = note.slice(note.indexOf("[Block b1"));
    assert.match(body, /original shell output/);
    assert.equal(input.counts().reads, 1);
    assert.equal(input.counts().fold, defaultCountTokens(body));
});

test("a synthesized STOP cannot acknowledge malformed, missing or error terminals", async () => {
    for (const input of [fixture("MALFORMED_FUNCTION_CALL"), fixture(), fixture("STOP", { code: 500 }, true)]) {
        await deliver(input);
        assert.deepEqual(input.counts(), zero);
    }
});

test("client abort or failed writes discard pending JSON returns and preserve raw hits", async () => {
    const aborted = fixture("STOP");
    await deliver(aborted, true);
    assert.deepEqual(aborted.counts(), zero);
    const failed = fixture("STOP", undefined, true);
    const broken = new Writable({ write(_chunk, _encoding, done) { done(new Error("write failed")); } });
    const error = once(broken, "error");
    await failed.run(broken as http.ServerResponse);
    assert.equal((await error)[0].message, "write failed");
    assert.equal(failed.session.stats.retrieveHits, 1);
    assert.equal(failed.session.stats.rangeRestores, 1);
    assert.deepEqual(failed.counts(), zero);
});
