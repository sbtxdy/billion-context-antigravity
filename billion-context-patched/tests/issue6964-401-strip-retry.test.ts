import { test } from "node:test";
import assert from "node:assert/strict";
import type { Config, CoreMessage } from "acp-kernel";
import { createCore, createInitialState } from "acp-kernel";
import type { Session } from "../src/session.ts";
import { runCompressLoop, createGoogleAdapter } from "../src/loop/index.ts";
import { buildCompressSystemPrompt } from "../src/compress-tool.ts";

// #6964: a 401 on an [acp-loop] round-1 re-request (an expired OAuth Bearer
// mid-turn, the Antigravity/agy v1internal case) must NOT trigger the
// thinking-strip retry — the strip-retry recovers a 400 that rejected the
// replayed thinking, and nothing else. Re-sending the SAME expired credentials
// after stripping is a doomed second request that only delays the same error.
// These tests pin: a 401 propagates (one re-request, no strip-retry), while a
// neutral 400 still gets the degraded strip-retry (the gate is scoped to 400,
// not blanket-disabled).

function makeCtx(id: string): {
    core: ReturnType<typeof createCore>;
    config: Config;
    messages: CoreMessage[];
    session: Session;
    log: (m: string) => void;
} {
    return {
        core: createCore(),
        config: { modelContextLimit: 200000 } as Config,
        messages: [],
        session: {
            id,
            meta: {},
            stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, contextTokens: 0, compressCreditTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
            metadata: {},
            state: createInitialState(),
            createdAt: Date.now(),
            lastSeen: Date.now(),
            blockContents: new Map(),
            inFlight: 0,
            persisted: false,
            pendingRetrievals: [],
        },
        log: () => {},
    };
}

function sse(obj: unknown): string {
    return `data: ${JSON.stringify(obj)}\n\n`;
}

function streamOf(text: string): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(new TextEncoder().encode(text));
            controller.close();
        },
    });
}

function candidateFrame(parts: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { candidates: [{ content: { role: "model", parts }, index: 0, ...extra }] };
}

const GOOGLE_BODY: Record<string, unknown> = {
    contents: [{ role: "user", parts: [{ text: "orig" }] }],
    tools: [{ functionDeclarations: [{ name: "acp_status", description: "status" }] }],
    generationConfig: { maxOutputTokens: 8192 },
};

// A round-1 stream with a thought (thinking) block + a proxy tool call: the
// loop records the thinking as an acp_loop_ reasoning message, so the
// strip-retry gate's coreMessages.some(isLoopThinking) precondition is met.
const round1WithThinking = [
    sse(candidateFrame([{ thought: true, text: "loop reasoning" }])),
    sse(candidateFrame([{ functionCall: { id: "call_6964", name: "acp_status", args: {} } }])),
    sse(candidateFrame([], { finishReason: "STOP" })),
].join("");

async function drainGoogleWithStatus(
    first: string,
    attempts: { body: string; status: number }[],
    id: string,
): Promise<{ out: string; calls: number; bodies: string[] }> {
    let n = 0;
    const bodies: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_input: unknown, init?: { body?: unknown }) => {
        n += 1;
        if (typeof init?.body === "string") bodies.push(init.body);
        const a = attempts[n - 1] ?? { body: "", status: 200 };
        return new Response(a.body, { status: a.status });
    }) as typeof fetch;
    const chunks: Buffer[] = [];
    const ctx = makeCtx(id);
    (ctx as Record<string, unknown>).protocol = "google";
    try {
        for await (const c of runCompressLoop(
            streamOf(first),
            ctx,
            GOOGLE_BODY,
            { url: "http://mock", headers: {} },
            createGoogleAdapter(GOOGLE_BODY, undefined, undefined, "gemini-3-pro-preview"),
            buildCompressSystemPrompt(),
        )) {
            chunks.push(c);
        }
    } finally {
        globalThis.fetch = orig;
    }
    return { out: Buffer.concat(chunks).toString("utf8"), calls: n, bodies };
}

test("#6964 a: a 401 on the re-request propagates — no doomed strip-retry", async () => {
    const authError = JSON.stringify({ error: { code: 401, message: "Request had invalid authentication credentials.", status: "UNAUTHENTICATED" } });
    const { out, calls } = await drainGoogleWithStatus(round1WithThinking, [{ body: authError, status: 401 }], "i6964-a");
    assert.equal(calls, 1, "exactly one re-request — the 401 must not trigger a strip-retry");
    assert.ok(out.includes("401"), `the 401 error surfaced to the client (got ${out.slice(0, 200)})`);
});

test("#6964 b: a neutral 400 on the re-request still gets the degraded strip-retry (gate scoped to 400)", async () => {
    const round2 = [
        sse(candidateFrame([{ text: "loop answer b" }])),
        sse(candidateFrame([], { finishReason: "STOP" })),
    ].join("");
    const neutral400 = JSON.stringify({ error: { message: "thinking block rejected" } });
    const { out, calls } = await drainGoogleWithStatus(
        round1WithThinking,
        [{ body: neutral400, status: 400 }, { body: round2, status: 200 }],
        "i6964-b",
    );
    assert.equal(calls, 2, "the neutral 400 still triggers the strip-retry (one re-request + one stripped retry)");
    assert.ok(out.includes("loop answer b"), "the stripped retry's answer reached the client");
});

test("#6964 c (AC-P4): status-code matrix (401/403/429/500/503/overflow-400) never strip-retries, and double-400 degrades at most once", async () => {
    // Hard auth/permission errors: exactly 1 re-request (never strip-retry and never backoff-retry)
    const hardNoRetryCases: Array<{ name: string; status: number; body: string }> = [
        { name: "403", status: 403, body: JSON.stringify({ error: { code: 403, message: "PERMISSION_DENIED" } }) },
    ];
    for (const tc of hardNoRetryCases) {
        const { calls } = await drainGoogleWithStatus(round1WithThinking, [{ status: tc.status, body: tc.body }], `i6964-${tc.name}`);
        assert.equal(calls, 1, `${tc.name} must NOT trigger thinking-strip retry`);
    }

    // Transient 429/500/503 and overflow-400 have their own retry/shrink lanes,
    // and MUST NEVER enter the thinking-strip retry lane (thinking stays intact).
    const nonStripCases: Array<{ name: string; status: number; body: string }> = [
        { name: "429", status: 429, body: JSON.stringify({ error: { code: 429, message: "RESOURCE_EXHAUSTED" } }) },
        { name: "500", status: 500, body: JSON.stringify({ error: { code: 500, message: "INTERNAL" } }) },
        { name: "503", status: 503, body: JSON.stringify({ error: { code: 503, message: "UNAVAILABLE" } }) },
        {
            name: "overflow-400",
            status: 400,
            body: JSON.stringify({ error: { code: 400, message: "input token count exceeds the maximum number of tokens (200000)" } }),
        },
    ];
    for (const tc of nonStripCases) {
        const { bodies } = await drainGoogleWithStatus(
            round1WithThinking,
            [
                { status: tc.status, body: tc.body },
                { status: tc.status, body: tc.body },
                { status: tc.status, body: tc.body },
            ],
            `i6964-${tc.name}`,
        );
        assert.ok(bodies.length >= 1);
        for (const b of bodies) {
            assert.ok(b.includes("loop reasoning"), `${tc.name} must NEVER strip thinking blocks`);
        }
    }

    // Double neutral 400: degrades ONCE (calls === 2) and never loops further
    const neutral400 = JSON.stringify({ error: { message: "thinking block rejected" } });
    const dbl = await drainGoogleWithStatus(
        round1WithThinking,
        [{ status: 400, body: neutral400 }, { status: 400, body: neutral400 }, { status: 200, body: "" }],
        "i6964-double-400",
    );
    assert.equal(dbl.calls, 2, "degraded strip-retry must run at most once");
});

test("AC-P1: concurrent proxy tool calls in one round aggregate into a single model turn + single user turn with unique callIds", async () => {
    // Round 1 emits thought + THREE concurrent proxy tool calls (duplicate + omitted id to verify dedup/synthesis)
    const round1Multi = [
        sse(candidateFrame([{ thought: true, text: "check status thrice", thoughtSignature: "sig-multi-1" }])),
        sse(candidateFrame([
            { functionCall: { id: "call_same", name: "acp_status", args: {} } },
            { functionCall: { id: "call_same", name: "acp_status", args: { scope: "compressed" } } },
            { functionCall: { name: "acp_status", args: { scope: "uncompressed" } } },
        ])),
        sse(candidateFrame([], { finishReason: "STOP" })),
    ].join("");
    const round2Final = [
        sse(candidateFrame([{ text: "all three statuses inspected" }])),
        sse(candidateFrame([], { finishReason: "STOP" })),
    ].join("");

    const { out, calls, bodies } = await drainGoogleWithStatus(
        round1Multi,
        [{ status: 200, body: round2Final }],
        "ac-p1-multi-proxy",
    );
    assert.equal(calls, 1, "single Round 2 follow-up after executing all 3 concurrent proxy tools");
    assert.ok(out.includes("all three statuses inspected"));
    const sent = JSON.parse(bodies[0]!) as { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> };
    const modelTurns = sent.contents.filter((c) => c.role === "model");
    const userTurns = sent.contents.filter((c) => c.role === "user");
    assert.equal(modelTurns.length, 1, `all concurrent proxy calls must share ONE model turn, got ${modelTurns.length}`);
    assert.equal(userTurns.length, 1, `all concurrent proxy results must share ONE user turn, got ${userTurns.length}`);
    const fcParts = modelTurns[0]!.parts.filter((p) => p.functionCall !== undefined);
    assert.equal(fcParts.length, 3, "all 3 proxy tool calls must sit in ONE model turn");
    const callIds = fcParts.map((p) => (p.functionCall as { id?: string }).id);
    assert.equal(new Set(callIds.filter(Boolean)).size, 3, `callIds must be non-empty and unique, got ${JSON.stringify(callIds)}`);

    const frParts = userTurns[0]!.parts.filter((p) => p.functionResponse !== undefined);
    assert.equal(frParts.length, 3, "all 3 proxy tool results must sit in ONE user turn");
    const respIds = frParts.map((p) => (p.functionResponse as { id?: string }).id);
    assert.deepEqual(respIds, callIds, "each functionResponse id must match its paired functionCall id");
});

test("AC-P1: failed-only id-less mutating compress call strips ephemeral noid_0 frames on Round 2 retry", async () => {
    const round1FailedCompress = [
        sse(candidateFrame([
            { functionCall: { name: "compress", args: { content: "m99990-m99999 invalid\nbad range" } }, thoughtSignature: "sig-bad-1" },
        ])),
        sse(candidateFrame([], { finishReason: "STOP" })),
    ].join("");
    const round2Final = [
        sse(candidateFrame([{ text: "recovered after failed compress" }])),
        sse(candidateFrame([], { finishReason: "STOP" })),
    ].join("");
    const { out, calls, bodies } = await drainGoogleWithStatus(
        round1FailedCompress,
        [{ status: 200, body: round2Final }],
        "ac-p1-failed-idless",
    );
    assert.equal(calls, 1, "should issue one Round 2 recovery request");
    assert.ok(out.includes("recovered after failed compress"));
    const sent = JSON.parse(bodies[0]!) as { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> };
    const leakedFc = sent.contents.flatMap((c) => c.parts).filter((p) => p.functionCall !== undefined);
    const leakedFr = sent.contents.flatMap((c) => c.parts).filter((p) => p.functionResponse !== undefined);
    assert.equal(leakedFc.length, 0, "failed id-less compress functionCall must be stripped from Round 2");
    assert.equal(leakedFr.length, 0, "failed id-less compress functionResponse must be stripped from Round 2");
    assert.equal(sent.contents.at(-1)?.role, "user", "Round 2 recovery request must end with role=user, never role=model");
});

test("AC-H1: Google/Vertex Round 2 recovery never ends with role=model (failed compress, failed decompress, signed reasoning + failed compress)", async () => {
    type SentBody = { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> };

    async function runRecoveryCase(
        id: string,
        initialMessages: CoreMessage[],
        round1Sse: string,
    ): Promise<{ out: string; calls: number; sent: SentBody }> {
        const round2Final = [
            sse(candidateFrame([{ text: `recovered-${id}` }])),
            sse(candidateFrame([], { finishReason: "STOP" })),
        ].join("");
        let n = 0;
        const bodies: string[] = [];
        const orig = globalThis.fetch;
        globalThis.fetch = (async (_input: unknown, init?: { body?: unknown }) => {
            n += 1;
            if (typeof init?.body === "string") bodies.push(init.body);
            return new Response(round2Final, { status: 200 });
        }) as typeof fetch;
        const chunks: Buffer[] = [];
        const ctx = makeCtx(id);
        ctx.messages = initialMessages;
        (ctx as Record<string, unknown>).protocol = "google";
        try {
            for await (const c of runCompressLoop(
                streamOf(round1Sse),
                ctx,
                GOOGLE_BODY,
                { url: "http://mock", headers: {} },
                createGoogleAdapter(GOOGLE_BODY, undefined, undefined, "gemini-3-pro-preview"),
                buildCompressSystemPrompt(),
            )) {
                chunks.push(c);
            }
        } finally {
            globalThis.fetch = orig;
        }
        assert.equal(n, 1, `${id}: expected exactly 1 Round 2 recovery request`);
        const sent = JSON.parse(bodies[0]!) as SentBody;
        return { out: Buffer.concat(chunks).toString("utf8"), calls: n, sent };
    }

    const assertStrictAlternatingUserEnd = (label: string, sent: SentBody): void => {
        assert.ok(sent.contents.length > 0, `${label}: contents must be non-empty`);
        assert.equal(
            sent.contents.at(-1)?.role,
            "user",
            `${label}: Round 2 recovery must end with role=user, got ${sent.contents.at(-1)?.role}`,
        );
        for (let i = 1; i < sent.contents.length; i++) {
            assert.notEqual(
                sent.contents[i]!.role,
                sent.contents[i - 1]!.role,
                `${label}: adjacent roles must strictly alternate at index ${i} (${JSON.stringify(sent.contents.map((c) => c.role))})`,
            );
        }
        const allParts = sent.contents.flatMap((c) => c.parts);
        assert.equal(
            allParts.filter((p) => p.functionCall !== undefined).length,
            0,
            `${label}: no orphaned functionCall may leak into Round 2`,
        );
        assert.equal(
            allParts.filter((p) => p.functionResponse !== undefined).length,
            0,
            `${label}: no orphaned functionResponse may leak into Round 2`,
        );
    };

    const userHistory: CoreMessage[] = [
        { id: "h1_u1", role: "user", contentType: "text", text: "Please inspect the repo and continue." },
    ];

    // 1. Empty history + failed compress (explicit callId)
    const emptyRes = await runRecoveryCase(
        "ac-h1-empty-compress",
        [],
        [
            sse(candidateFrame([
                { functionCall: { id: "call_cmp_bad", name: "compress", args: { content: "m99990-m99999 invalid\nbad range" } }, thoughtSignature: "sig-h1-empty" },
            ])),
            sse(candidateFrame([], { finishReason: "STOP" })),
        ].join(""),
    );
    assert.ok(emptyRes.out.includes("recovered-ac-h1-empty-compress"));
    assertStrictAlternatingUserEnd("empty-history failed compress", emptyRes.sent);

    // 2. Signed reasoning + failed compress with existing user history
    const signedReasoningRes = await runRecoveryCase(
        "ac-h1-signed-reasoning-compress",
        userHistory,
        [
            sse(candidateFrame([
                { thought: true, text: "thinking about compression range", thoughtSignature: "sig-h1-thought" },
            ])),
            sse(candidateFrame([
                { functionCall: { name: "compress", args: { content: "m99990-m99999 invalid\nbad range" } }, thoughtSignature: "sig-h1-fc" },
            ])),
            sse(candidateFrame([], { finishReason: "STOP" })),
        ].join(""),
    );
    assert.ok(signedReasoningRes.out.includes("recovered-ac-h1-signed-reasoning-compress"));
    assertStrictAlternatingUserEnd("signed-reasoning failed compress", signedReasoningRes.sent);
    assert.equal(signedReasoningRes.sent.contents.length, 3, "expected user -> model(thought+receipt) -> user(continuation)");
    const modelParts = signedReasoningRes.sent.contents[1]!.parts;
    assert.ok(
        modelParts.some((p) => p.thought === true && p.thoughtSignature === "sig-h1-thought"),
        "signed reasoning must stay intact on the model turn",
    );
    assert.equal(
        signedReasoningRes.sent.contents[2]!.parts[0]?.text,
        "Continue your task without retrying the failed compression.",
    );

    // 3. Failed decompress (missing blockId -> "[decompress FAILED: blockId is required]")
    const failedDecompressRes = await runRecoveryCase(
        "ac-h1-failed-decompress",
        userHistory,
        [
            sse(candidateFrame([
                { functionCall: { id: "call_dec_bad", name: "decompress", args: {} }, thoughtSignature: "sig-h1-dec" },
            ])),
            sse(candidateFrame([], { finishReason: "STOP" })),
        ].join(""),
    );
    assert.ok(failedDecompressRes.out.includes("recovered-ac-h1-failed-decompress"));
    assertStrictAlternatingUserEnd("failed decompress", failedDecompressRes.sent);

    // 4. Protocol-level structural guard in createGoogleAdapter.buildRequest
    const adapter = createGoogleAdapter(GOOGLE_BODY, undefined, undefined, "gemini-3-pro-preview");
    const built = adapter.buildRequest(
        [
            { id: "g_u1", role: "user", contentType: "text", text: "hi" },
            { id: "g_a1", role: "assistant", contentType: "text", text: "partial model turn" },
        ],
        "",
        GOOGLE_BODY,
    ) as SentBody;
    assertStrictAlternatingUserEnd("adapter.buildRequest trailing-model guard", built);
    assert.equal(built.contents.at(-1)?.parts[0]?.text, "Continue.");
});
