import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { Prepared } from "../src/server/prepared.ts";
import { createNudgeBookingTracker, createV1EgressHelpers, prepareOutboundEgress, recordMainSendForensics } from "../src/server/relay-egress.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import {
    V1_CONTINUATION_REPLAY_MAX_TOKENS_TTL_MS,
    _resetSessionsForTest,
    acquireInFlight,
    armV1ContinuationReplayExpiry,
    createSession,
    getSession,
    markDirty,
    memoryReport,
    peekSession,
    readLiveV1ContinuationReplay,
    releaseInFlight,
    sessionWeight,
} from "../src/session.ts";

const MODEL = "gemini-4-neon-xhigh";

function sseFrame(data: unknown): string {
    return `data: ${JSON.stringify(data)}\n\n`;
}

function v1Env(
    convId: string,
    text: string,
    opts?: { tools?: boolean; maxOutputTokens?: number; continuationToken?: string },
): Record<string, unknown> {
    const inner: Record<string, unknown> = {
        contents: [
            { role: "user", parts: [{ text }] },
            { role: "model", parts: [{ text: "ack" }] },
            { role: "user", parts: [{ text: `${text}-follow` }] },
        ],
        systemInstruction: { parts: [{ text: `<user_information>\nConversation ID: ${convId}\n</user_information>` }] },
        generationConfig: { maxOutputTokens: opts?.maxOutputTokens ?? 4096 },
    };
    if (opts?.tools !== false) {
        inner.tools = [{ functionDeclarations: [{ name: "bash", description: "run" }] }];
    }
    if (opts?.continuationToken) {
        (inner.generationConfig as Record<string, unknown>).continuationToken = opts.continuationToken;
    }
    return {
        project: "proj",
        requestId: `agent/${convId}`,
        model: MODEL,
        userAgent: "antigravity",
        requestType: "agent",
        request: inner,
    };
}

test("v1internal egress reuses the prepared object until the wire changes and isolates retries", (context) => {
    const parser = context.mock.method(JSON, "parse");
    const upstreamUrl = "http://127.0.0.1/v1internal:generateContent";
    const opts = { upstream: upstreamUrl, debug: true, routes: {} } as ProxyOptions;
    for (const text of ["unmodified", "scrub\ud800"]) {
        const session = createSession("egress-reuse");
        const parsedBody = { contents: [{ role: "user", parts: [{ text }] }] };
        const body = JSON.stringify(parsedBody);
        const prepared: Prepared = {
            session, body, parsedBody, protocol: "google", stream: false, compressInjected: false,
            processedMessages: [], originalMessages: [], model: MODEL,
        };
        const state = { prepared, wireBody: body, foldEpochAtStart: 0, clientDisconnected: false, preSendEstimateSnapshot: undefined, overflowArmed: false };
        const v1Helpers = createV1EgressHelpers({
            v1Active: true, v1Meta: { model: MODEL }, v1CountTokensEgress: false, isCountTokensReq: false,
            mySendSeq: 1, getPrepared: () => prepared,
        });
        const outbound = prepareOutboundEgress({
            req: { method: "POST", headers: {} } as http.IncomingMessage, res: {} as http.ServerResponse,
            state, opts, upstreamUrl, headers: {}, v1Helpers, nudgeTracker: createNudgeBookingTracker(), log: () => {},
        });
        assert.ok(outbound);
        recordMainSendForensics({ prepared, wireBody: state.wireBody, sentParsed: outbound.sentParsed, opts, upstreamUrl, headers: {}, mySendSeq: 1 });
        const fullParses = parser.mock.calls.filter(call => call.arguments[0] === state.wireBody);
        assert.equal(fullParses.length, text === "unmodified" ? 0 : 1);
        if (text === "unmodified") assert.equal(outbound.sentParsed, parsedBody);
        const expected = { contents: [{ role: "user", parts: [{ text: text.replace("\ud800", "\ufffd") }] }] };
        assert.deepEqual(outbound.sentParsed, expected);
        assert.equal(outbound.init.body, JSON.stringify({ model: MODEL, request: expected }));
        const retry = { ...expected, generationConfig: { maxOutputTokens: 512 } };
        assert.equal(v1Helpers.finalizeEgress(JSON.stringify(retry)), JSON.stringify({ model: MODEL, request: retry }));
        assert.equal(session.transient?.v1ContinuationReplay?.body, JSON.stringify(retry));
    }
});

test("v1ContinuationReplay TTL: clean vs truncated expiry, sendSeq guard, and inFlight protection", () => {
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    try {
        const sess = getSession("ttl-unit-1");
        const bigBody = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "x".repeat(120_000) }] }] });
        const t0 = 1_700_000_000_000;
        sess.transient = {
            v1ContinuationReplay: {
                body: bigBody,
                at: t0,
                expiresAt: t0 + V1_CONTINUATION_REPLAY_MAX_TOKENS_TTL_MS,
                sendSeq: 5,
            },
        };
        markDirty(sess);

        // Older sendSeq must NOT shorten a newer replay entry.
        assert.equal(armV1ContinuationReplayExpiry(sess, "clean", 4, t0 + 1_000), false);
        assert.equal(armV1ContinuationReplayExpiry(sess, "clean", 0, t0 + 1_000), false);
        assert.equal(armV1ContinuationReplayExpiry(sess, "truncated", 6, t0 + 1_000), false);
        assert.equal(sess.transient.v1ContinuationReplay?.expiresAt, t0 + V1_CONTINUATION_REPLAY_MAX_TOKENS_TTL_MS);

        // Matching sendSeq shrinks clean turn TTL to the short grace window.
        assert.equal(armV1ContinuationReplayExpiry(sess, "clean", 5, t0 + 1_000), true);
        const cleanExp = sess.transient.v1ContinuationReplay!.expiresAt!;
        assert.ok(cleanExp > t0 + 1_000 && cleanExp <= t0 + 61_000, `expected short clean TTL, got ${cleanExp - (t0 + 1_000)}ms`);

        // Truncated (MAX_TOKENS) extends back to the full continuation window.
        assert.equal(armV1ContinuationReplayExpiry(sess, "truncated", 5, t0 + 2_000), true);
        assert.equal(sess.transient.v1ContinuationReplay?.expiresAt, t0 + 2_000 + V1_CONTINUATION_REPLAY_MAX_TOKENS_TTL_MS);

        // Expired replay must NOT be reclaimed while inFlight > 0.
        sess.transient.v1ContinuationReplay!.expiresAt = Date.now() - 5_000;
        acquireInFlight(sess);
        const beforeReport = memoryReport();
        assert.ok(sess.transient.v1ContinuationReplay, "in-flight session must keep replay until releaseInFlight");
        const inFlightRow = beforeReport.sessions.find((r) => r.id === "ttl-unit-1")!;
        assert.ok(inFlightRow.fields.other > 200_000, `expected large replay in other bucket, got ${inFlightRow.fields.other}`);

        // Releasing inFlight immediately reclaims the expired replay and drops resident weight.
        releaseInFlight(sess);
        assert.equal(sess.transient.v1ContinuationReplay, undefined);
        const afterReport = memoryReport();
        const idleRow = afterReport.sessions.find((r) => r.id === "ttl-unit-1")!;
        assert.ok(idleRow.fields.other < 20_000, `expected other bucket to drop sharply, got ${idleRow.fields.other}`);
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

test("v1ContinuationReplay TTL: long turns get a full clean grace period from completion", () => {
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    try {
        const session = getSession("ttl-long-turn");
        const completedAt = Date.now();
        const startedAt = completedAt - V1_CONTINUATION_REPLAY_MAX_TOKENS_TTL_MS - 1_000;
        acquireInFlight(session);
        session.transient = {
            sendSeq: 1,
            v1ContinuationReplay: { body: "{}", at: startedAt, expiresAt: completedAt - 1_000, sendSeq: 1 },
        };
        assert.equal(armV1ContinuationReplayExpiry(session, "clean", 1, completedAt), true);
        releaseInFlight(session);
        assert.ok(readLiveV1ContinuationReplay(session, completedAt + 29_999).replay);
        assert.equal(readLiveV1ContinuationReplay(session, completedAt + 30_000).replay, undefined);
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

test("v1ContinuationReplay TTL: sweep follows the earliest idle deadline and re-arms for peers", (context) => {
    context.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_800_000_000_000 });
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    try {
        const sess = getSession("ttl-timer-1");
        const bigBody = JSON.stringify({ payload: "\u754c".repeat(150_000) });
        const now = Date.now();
        sess.transient = {
            v1ContinuationReplay: {
                body: bigBody,
                at: now,
                expiresAt: now + 60,
            },
        };
        markDirty(sess);
        const heavyWeight = sessionWeight(sess);
        assert.ok(heavyWeight > 250_000);

        acquireInFlight(sess);
        releaseInFlight(sess);
        const peer = getSession("ttl-timer-2");
        peer.transient = { v1ContinuationReplay: { body: "{}", at: now, expiresAt: now + 30 } };
        acquireInFlight(peer);
        releaseInFlight(peer);
        const report = memoryReport();
        assert.deepEqual(report.replay, {
            replayCount: 2, replayBodyBytes: Buffer.byteLength(bigBody) + 2, replayHits: 0, replayMisses: 0, replayExpired: 0,
        });
        assert.equal(report.sessions.find(row => row.id === sess.id)?.replayBodyBytes, Buffer.byteLength(bigBody));
        assert.equal(report.pool.residentBytes, heavyWeight + sessionWeight(peer));
        context.mock.timers.tick(29);
        assert.ok(peer.transient.v1ContinuationReplay);
        context.mock.timers.tick(1);
        assert.equal(peer.transient.v1ContinuationReplay, undefined);
        context.mock.timers.tick(29);
        assert.ok(sess.transient.v1ContinuationReplay, "must remain live before expiresAt");
        context.mock.timers.tick(1);
        assert.equal(sess.transient.v1ContinuationReplay, undefined, "background sweep must delete expired idle replay");
        assert.ok(sessionWeight(sess) < heavyWeight - 200_000, "resident weight must drop after sweep");
        assert.deepEqual(memoryReport().replay, {
            replayCount: 0, replayBodyBytes: 0, replayHits: 0, replayMisses: 0, replayExpired: 2,
        });
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

test("v1ContinuationReplay TTL: expired replays are reclaimed before evicting peer sessions", () => {
    const { maxSessions, budgetBytes } = memoryReport().pool;
    _resetSessionsForTest(16, 350_000);
    _setStoreForTest(new SessionStore({ enabled: false }));
    try {
        const sessA = getSession("ttl-pool-a");
        sessA.persisted = true;
        sessA.transient = {
            v1ContinuationReplay: {
                body: "z".repeat(160_000), // ~320 KB UTF-16
                at: Date.now() - 60_000,
                expiresAt: Date.now() - 1_000,
            },
        };
        markDirty(sessA);
        // Populate weight cache while heavy.
        assert.ok(sessionWeight(sessA) > 300_000);

        // Creating sessB triggers makeResidentRoom; reclaiming sessA's expired replay avoids evicting sessA.
        const sessB = getSession("ttl-pool-b");
        assert.ok(sessB);
        assert.equal(sessA.transient.v1ContinuationReplay, undefined);
        assert.ok(peekSession("ttl-pool-a"), "sessA must stay resident once its expired replay is reclaimed");
    } finally {
        _resetSessionsForTest(maxSessions, budgetBytes);
        _resetStoreForTest();
    }
});

test("readLiveV1ContinuationReplay honors legacy entries without expiresAt and drops expired ones", () => {
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    try {
        const sess = getSession("ttl-legacy-1");
        const now = Date.now();
        sess.transient = {
            v1ContinuationReplay: {
                body: '{"contents":[]}',
                at: now - 5_000,
            },
        };
        const live = readLiveV1ContinuationReplay(sess, now);
        assert.ok(live.replay);
        assert.equal(live.expiredAgeMs, undefined);

        const expired = readLiveV1ContinuationReplay(sess, now + V1_CONTINUATION_REPLAY_MAX_TOKENS_TTL_MS);
        assert.equal(expired.replay, undefined);
        assert.ok((expired.expiredAgeMs ?? 0) >= V1_CONTINUATION_REPLAY_MAX_TOKENS_TTL_MS);
        assert.equal(sess.transient.v1ContinuationReplay, undefined);
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

test("v1ContinuationReplay TTL E2E: completion windows, concurrent sends, side/countTokens isolation, and expired fallback", async () => {
    let mode: "stop" | "max-tokens" = "stop";
    let beforeReply: (() => Promise<void>) | undefined;
    const upstreamBodies: Array<{ path: string; parsed: Record<string, unknown> }> = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", async () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const path = req.url ?? "";
            upstreamBodies.push({ path, parsed: JSON.parse(raw) as Record<string, unknown> });
            if (path.includes(":countTokens")) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ response: { totalTokens: 42 } }));
                return;
            }
            const finishReason = mode === "max-tokens" ? "MAX_TOKENS" : "STOP";
            await beforeReply?.();
            const respObj = {
                response: {
                    candidates: [{ index: 0, content: { role: "model", parts: [{ text: "ok" }] }, finishReason }],
                    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5, totalTokenCount: 105 },
                },
            };
            if (path.includes(":streamGenerateContent")) {
                res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
                res.write(sseFrame(respObj));
                res.end();
            } else {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify(respObj));
            }
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { [MODEL]: { context: 100_000 } } } },
        modelContextLimit: 100_000,
        kernelConfig: defaultConfig(100_000),
        compress: { injectTool: true, injectNudge: true },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    } as unknown as ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    const post = async (path: string, body: Record<string, unknown>) => {
        const resp = await fetch(`http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}${path}`, {
            method: "POST",
            signal: AbortSignal.timeout(15_000),
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
        });
        assert.equal(resp.status, 200);
        await resp.text();
    };

    try {
        const convClean = "11111111-aaaa-4bbb-8ccc-000000000001";
        mode = "stop";
        const tBeforeStop = Date.now();
        await post("/v1internal:streamGenerateContent?alt=sse", v1Env(convClean, "clean-turn-1"));
        const sessClean = peekSession(convClean)!;
        assert.ok(sessClean.transient?.v1ContinuationReplay?.expiresAt);
        const stopTtl = sessClean.transient!.v1ContinuationReplay!.expiresAt! - tBeforeStop;
        assert.ok(stopTtl > 0 && stopTtl < 60_000, `STOP stream must arm short clean TTL, got ${stopTtl}ms`);

        // Non-streaming generateContent STOP also arms short clean TTL.
        const convNonStream = "11111111-aaaa-4bbb-8ccc-000000000002";
        const tBeforeJson = Date.now();
        await post("/v1internal:generateContent", v1Env(convNonStream, "json-turn-1\ud800"));
        const sessJson = peekSession(convNonStream)!;
        const jsonTtl = sessJson.transient!.v1ContinuationReplay!.expiresAt! - tBeforeJson;
        assert.ok(jsonTtl > 0 && jsonTtl < 60_000, `STOP non-stream must arm short clean TTL, got ${jsonTtl}ms`);
        const jsonInner = upstreamBodies.at(-1)!.parsed.request;
        assert.ok(JSON.stringify(jsonInner).includes("json-turn-1\ufffd"));
        assert.deepEqual(JSON.parse(sessJson.transient!.v1ContinuationReplay!.body), jsonInner);

        // MAX_TOKENS keeps the full 5-minute window; sidePassthrough & countTokens must NOT shorten or wipe it.
        const convMax = "11111111-aaaa-4bbb-8ccc-000000000003";
        mode = "max-tokens";
        const tBeforeMax = Date.now();
        await post("/v1internal:streamGenerateContent?alt=sse", v1Env(convMax, "max-turn-1"));
        const sessMax = peekSession(convMax)!;
        const maxExp = sessMax.transient!.v1ContinuationReplay!.expiresAt!;
        assert.ok(maxExp - tBeforeMax >= V1_CONTINUATION_REPLAY_MAX_TOKENS_TTL_MS - 5_000);

        mode = "stop";
        await post(
            "/v1internal:streamGenerateContent?alt=sse",
            v1Env(convMax, "side-title-gen", { tools: false, maxOutputTokens: 128 }),
        );
        await post("/v1internal:countTokens", v1Env(convMax, "probe-count", { tools: false }));
        assert.equal(sessMax.transient!.v1ContinuationReplay!.expiresAt, maxExp, "sidePassthrough/countTokens must not shorten MAX_TOKENS TTL");

        // Once expired, a continuation leg must drop the stale entry and fall through to the fresh pipeline.
        sessMax.transient!.v1ContinuationReplay!.expiresAt = Date.now() - 1_000;
        const beforeIdx = upstreamBodies.length;
        await post(
            "/v1internal:streamGenerateContent?alt=sse",
            v1Env(convMax, "FRESH_AFTER_EXPIRY_MARKER", { continuationToken: "tok-expired-1" }),
        );
        const sentText = JSON.stringify(upstreamBodies[beforeIdx]!.parsed);
        assert.ok(sentText.includes("FRESH_AFTER_EXPIRY_MARKER"), "expired replay must fall through to full pipeline");
        assert.ok(!sentText.includes("max-turn-1"), "expired cached body must NOT be replayed");

        await post("/v1internal:streamGenerateContent?alt=sse", v1Env(convMax, "unused", { continuationToken: "leg-next" }));
        assert.ok(JSON.stringify(upstreamBodies.at(-1)!.parsed).includes("FRESH_AFTER_EXPIRY_MARKER"));
        const memory = await fetch(`http://127.0.0.1:${proxyPort}/__bili/memory`);
        assert.equal(memory.status, 200);
        const diagnostic = await memory.text();
        assert.doesNotMatch(diagnostic, /FRESH_AFTER_EXPIRY_MARKER|leg-next/);
        const replayStats = JSON.parse(diagnostic).replay;
        assert.deepEqual(replayStats, {
            replayCount: 3,
            replayBodyBytes: [sessClean, sessJson, sessMax].reduce((sum, session) => sum + Buffer.byteLength(session.transient!.v1ContinuationReplay!.body), 0),
            replayHits: 1, replayMisses: 1, replayExpired: 1,
        });

        const convConcurrent = "11111111-aaaa-4bbb-8ccc-000000000004";
        const holdTurn = (text: string) => {
            const arrived = Promise.withResolvers<void>();
            const resume = Promise.withResolvers<void>();
            beforeReply = () => {
                arrived.resolve();
                return resume.promise;
            };
            const done = post("/v1internal:streamGenerateContent?alt=sse", v1Env(convConcurrent, text));
            return { arrived: Promise.race([arrived.promise, done]), resume: resume.resolve, done };
        };
        const first = holdTurn("earlier");
        await first.arrived;
        const second = holdTurn("later");
        let third: ReturnType<typeof holdTurn> | undefined;
        try {
            await second.arrived;
            third = holdTurn("latest");
            await third.arrived;
            const session = peekSession(convConcurrent)!;
            assert.equal(session.inFlight, 3);
            const replay = session.transient!.v1ContinuationReplay!;
            assert.ok(replay.body.includes("latest"));
            replay.pendingNudgeLatch = { anchorId: "later", text: "nudge" };
            replay.pendingTailLatches = [{ anchorId: "later", text: "tail" }];
            replay.pendingMediaTailLatches = [{ anchorId: "later", text: "media", imageBase64: "YQ==", imageMediaType: "image/png" }];
            const snapshot = { ...replay };
            second.resume();
            await second.done;
            assert.deepEqual(session.transient!.v1ContinuationReplay, snapshot, "middle STOP must not mutate the latest replay");
            first.resume();
            await first.done;
            assert.deepEqual(session.transient!.v1ContinuationReplay, snapshot, "older STOP must not mutate the newer replay");
        } finally {
            first.resume();
            second.resume();
            third?.resume();
            await Promise.all([first.done, second.done, third?.done]);
        }
        const settled = peekSession(convConcurrent)!.transient!.v1ContinuationReplay!;
        assert.equal(settled.pendingNudgeLatch, undefined);
        assert.equal(settled.pendingTailLatches, undefined);
        assert.equal(settled.pendingMediaTailLatches, undefined);
    } finally {
        proxy.close();
        upstream.close();
        _resetSessionsForTest();
        _resetStoreForTest();
        setRegistryForTest({});
    }
});
