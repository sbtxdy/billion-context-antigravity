import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createCore, defaultConfig, defaultPrompts, type CoreMessage } from "acp-kernel";
import { coreToGoogle, googleToCore, type BiliMessage, type GoogleContent } from "acp-kernel/wire";
import {
    _resetAffinityPersistForTest,
    flushPrefixAffinity,
    hydrateAffinityUnified,
    hydratePrefixAffinity,
} from "../src/affinity-persist.ts";
import { loadOptions } from "../src/config.ts";
import { _setInvariantJudgeForTest, judgeInboundOutbound, type JudgeVerdict } from "../src/invariant-judge.ts";
import { setLogCapture } from "../src/logger.ts";
import {
    MAX_LATCHED_MEDIA_TAIL_BYTES,
    MAX_LATCHED_MEDIA_TAILS,
    MAX_LATCHED_NUDGES,
    MAX_LATCHED_TAILS,
    MAX_LATCHED_TAIL_CHARS,
    commitLatchedMediaTail,
    commitLatchedNudge,
    commitLatchedTail,
    compressFoldSignature,
    findGoogleNudgeAnchorId,
    hasLatchedMediaTailAt,
    hasLatchedNudgeAt,
    hasLatchedTailAt,
    pruneCoveredLatchedMediaTails,
    pruneCoveredLatchedNudges,
    pruneCoveredLatchedTails,
    pruneLatchedMediaTails,
    pruneLatchedNudges,
    pruneLatchedTails,
    readAllLatchedEntries,
    readLatchedMediaTails,
    readLatchedNudges,
    readLatchedTails,
    replayLatchedNudgesToMessages,
} from "../src/nudge-latch.ts";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import { prefixAffinity } from "../src/prefix-affinity.ts";
import { startServer } from "../src/server.ts";
import { prepareGoogle } from "../src/server/prepare-google.ts";
import { isNonOverflowTransient5xx, isPrePayloadNetworkFailure, shouldArmFailureShrink } from "../src/server/relay.ts";
import { evaluateSelfHealRound, nudgeSuppressed } from "../src/session-self-heal.ts";
import { _resetSessionsForTest, closeSessionStorage, createSession, flushAllSessions, getSession, initSessions, resetSessionCompression } from "../src/session.ts";
import { dropRetrievals } from "../src/ccr-store.ts";
import { rewriteGoogleJsonResponseAsync } from "../src/stream-google.ts";
import { _resetUpstreamCircuitsForTest } from "../src/upstream-alerts.ts";
import { rmrf } from "./tmp-rm.ts";

process.env.BILI_STORAGE_UNIFIED = "sqlite";

async function freePort(): Promise<number> {
    const s = http.createServer();
    s.listen(0, "127.0.0.1");
    await once(s, "listening");
    const port = (s.address() as { port: number }).port;
    await new Promise<void>((resolve) => s.close(() => resolve()));
    return port;
}

function makeToolLoopContents(turns: number, padChars = 1_200): GoogleContent[] {
    const out: GoogleContent[] = [
        { role: "user", parts: [{ text: "Start investigating the codebase." }] },
    ];
    for (let i = 0; i < turns; i++) {
        out.push({
            role: "model",
            parts: [{
                functionCall: {
                    id: `call_${i}`,
                    name: "read_file",
                    args: { path: `src/mod_${i}.ts` },
                },
                thoughtSignature: "sig_tok",
            }],
        });
        out.push({
            role: "user",
            parts: [{
                functionResponse: {
                    id: `call_${i}`,
                    name: "read_file",
                    response: { content: `file-${i} ` + "a".repeat(padChars) },
                },
            }],
        });
    }
    return out;
}

function fakeReq(): http.IncomingMessage {
    return {
        method: "POST",
        url: "/v1internal:streamGenerateContent?alt=sse",
        headers: { "user-agent": "antigravity/2.0" },
    } as unknown as http.IncomingMessage;
}

function googleSseFrame(body: Record<string, unknown>, wrappedV1 = true): string {
    const payload = wrappedV1 ? { response: body } : body;
    return `data: ${JSON.stringify(payload)}\n\n`;
}

async function postV1Sse(
    proxyPort: number,
    upstreamPort: number,
    convId: string,
    model: string,
    contents: GoogleContent[],
    extra?: {
        continuationToken?: string;
        stream?: boolean;
        headers?: Record<string, string>;
        omitTools?: boolean;
        generationConfig?: Record<string, unknown>;
    },
): Promise<{ status: number; body: string }> {
    const requestInner: Record<string, unknown> = {
        contents,
        systemInstruction: {
            parts: [{
                text: `You are a helpful coding assistant.\n<user_information>\nConversation ID: ${convId}\n</user_information>`,
            }],
        },
    };
    if (!extra?.omitTools) {
        requestInner.tools = [{
            functionDeclarations: [{
                name: "read_file",
                description: "Read a file",
                parameters: { type: "OBJECT", properties: { path: { type: "STRING" } } },
            }],
        }];
    }
    if (extra?.generationConfig) {
        requestInner.generationConfig = extra.generationConfig;
    }
    if (extra?.continuationToken) {
        requestInner.continuationToken = extra.continuationToken;
    }
    const envelope = {
        project: "test-project",
        requestId: `agent/${convId}`,
        model,
        request: requestInner,
        userAgent: "antigravity",
        requestType: "agent",
    };
    const isStream = extra?.stream !== false;
    const endpoint = isStream ? "v1internal:streamGenerateContent?alt=sse" : "v1internal:generateContent";
    const res = await fetch(
        `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/${endpoint}`,
        {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "user-agent": "antigravity/2.0",
                ...(extra?.headers ?? {}),
            },
            body: JSON.stringify(envelope),
        },
    );
    const text = await res.text();
    return { status: res.status, body: text };
}

test("AC-1: Google latched nudge preserves byte-identical prefix across ignored-nudge turns for both Gemini and Claude part orders", async () => {
    for (const model of ["gemini-4-hydrogen-tiered-xhigh", "claude-opus-5-5-high"]) {
        const core = createCore({});
        const cfg = defaultConfig(1_048_576);
        // Trigger a T1 routine nudge cleanly on Turn 1.
        cfg.nudge.growthFloor = 2_000;
        cfg.nudge.tierGrowthTokens = { t1: 2_000 };
        cfg.nudge.minRoutineUsagePct = 0.30;
        cfg.nudge.ignoredGrowthBackoffMultiplier = 2;
        const baseOpts = loadOptions({});
        const opts = {
            ...baseOpts,
            compress: { ...baseOpts.compress, injectTool: true, injectNudge: true },
        };
        const session = createSession(`ac1-byte-parity-${model}`);
        session.metadata.effectiveContextLimit = 1_048_576;
        // Seed usage-grade baseline above minRoutineUsagePct (35%) with prior growth.
        session.state.nudge.baselineTokens = 200_000;
        session.state.nudge.lastNudgeShownTokens = 200_000;
        session.state.nudge.lastShownByTier = { 1: 200_000 };
        session.stats.lastInputTokens = 380_000;
        session.stats.lastInputTokensSource = "usage";
        session.stats.lastUsageGradeTokens = 380_000;
        session.stats.contextTokens = 380_000;
        session.stats.contextTokensSource = "usage";

        const turn1Contents = makeToolLoopContents(16, 2_000);
        const prep1 = await prepareGoogle(
            { contents: turn1Contents, systemInstruction: { parts: [{ text: "sys" }] } },
            opts,
            core,
            cfg,
            defaultPrompts,
            {},
            () => {},
            session,
            false,
            1_048_576,
            model,
            true,
            true,
            "https://daily-cloudcode-pa.googleapis.com",
            fakeReq(),
        );
        assert.equal(prep1.nudgeOutcome, "injected", `${model}: Turn 1 should inject nudge`);
        assert.ok(prep1.pendingNudgeLatch, `${model}: Turn 1 should record pendingNudgeLatch`);
        assert.ok(
            !prep1.processedMessages.some((m) => m.id.startsWith("acp_latched_nudge_")),
            `${model}: processedMessages must stay clean`,
        );

        // Simulate Turn 1 clean completion (model ignored the nudge, no fold).
        assert.equal(commitLatchedNudge(session.metadata, prep1.pendingNudgeLatch!), true);

        // Turn 2: model issued another tool call and client returned tool response (nudge now idle via backoff).
        session.stats.lastInputTokens = 390_000;
        session.stats.lastUsageGradeTokens = 390_000;
        session.stats.contextTokens = 390_000;
        const turn2Contents: GoogleContent[] = [
            ...turn1Contents,
            {
                role: "model",
                parts: [{
                    functionCall: { id: "call_next", name: "read_file", args: { path: "src/next.ts" } },
                    thoughtSignature: "sig_next",
                }],
            },
            {
                role: "user",
                parts: [{
                    functionResponse: {
                        id: "call_next",
                        name: "read_file",
                        response: { content: "next tool result" },
                    },
                }],
            },
        ];

        const prep2 = await prepareGoogle(
            { contents: turn2Contents, systemInstruction: { parts: [{ text: "sys" }] } },
            opts,
            core,
            cfg,
            defaultPrompts,
            {},
            () => {},
            session,
            false,
            1_048_576,
            model,
            true,
            true,
            "https://daily-cloudcode-pa.googleapis.com",
            fakeReq(),
        );
        assert.equal(prep2.nudgeOutcome, undefined, `${model}: Turn 2 should be nudge-idle under backoff`);
        assert.ok(prep2.sanctionedLatchedTexts && prep2.sanctionedLatchedTexts.length === 1);

        const body1 = JSON.parse(prep1.body as string) as { contents: GoogleContent[] };
        const body2 = JSON.parse(prep2.body as string) as { contents: GoogleContent[] };
        assert.equal(body2.contents.length, body1.contents.length + 2);
        assert.equal(
            JSON.stringify(body2.contents.slice(0, body1.contents.length)),
            JSON.stringify(body1.contents),
            `${model}: Turn 2 prefix contents[0..prevLast] must be byte-identical to Turn 1`,
        );

        // Verify part-order convention on the latched content itself.
        const latchedParts = body2.contents[body1.contents.length - 1]!.parts;
        if (model.startsWith("gemini-")) {
            assert.ok(typeof latchedParts[0]?.text === "string", "Gemini keeps plain text before functionResponse (WC-018)");
            assert.ok(latchedParts[1]?.functionResponse !== undefined);
        } else {
            assert.ok(latchedParts[0]?.functionResponse !== undefined, "Claude keeps functionResponse before text (#5390)");
            assert.ok(typeof latchedParts[1]?.text === "string");
        }

        // Invariant-judge must report clean growth verdict with zero violations.
        const exit2 = googleToCore(body2).msgs;
        const verdict = judgeInboundOutbound(prep2.judgeBaseline ?? prep2.originalMessages, exit2, {
            sanctionedLatchedTexts: prep2.sanctionedLatchedTexts,
        });
        assert.equal(verdict.ok, true, `${model}: invariant-judge must pass cleanly: ${JSON.stringify(verdict.violations)}`);
    }

    // Verify invariant-judge separates sanctionedLatchedTexts from sanctionedTailTexts before a fold carrier,
    // AND enforces count-budgeted occurrence limits (duplicate latched text must fail).
    const entry: CoreMessage[] = [
        { id: "u1", role: "user", contentType: "text", text: "first question" },
        { id: "a1", role: "assistant", contentType: "text", text: "first answer" },
        { id: "u2", role: "user", contentType: "text", text: "second question" },
    ];
    const foldCarrier: CoreMessage = {
        id: "acp_summary_b1",
        role: "user",
        contentType: "text",
        text: "[Compressed conversation section] — summary",
    };
    const exitWithLatchedBeforeCarrier: CoreMessage[] = [
        entry[0]!,
        { id: "acp_latched_nudge_0", role: "user", contentType: "text", text: "historical latched nudge" },
        foldCarrier,
    ];
    const allowedLatched = judgeInboundOutbound(entry, exitWithLatchedBeforeCarrier, {
        coveredIds: new Set(["a1", "u2"]),
        sanctionedLatchedTexts: ["historical latched nudge"],
    });
    assert.equal(allowedLatched.ok, true, `latched nudge ahead of fold carrier must pass: ${JSON.stringify(allowedLatched.violations)}`);

    const exitWithDuplicateLatched: CoreMessage[] = [
        entry[0]!,
        { id: "acp_latched_nudge_0", role: "user", contentType: "text", text: "historical latched nudge" },
        { id: "acp_latched_nudge_dup", role: "user", contentType: "text", text: "historical latched nudge" },
        foldCarrier,
    ];
    const rejectedDupLatched = judgeInboundOutbound(entry, exitWithDuplicateLatched, {
        coveredIds: new Set(["a1", "u2"]),
        sanctionedLatchedTexts: ["historical latched nudge"],
    });
    assert.equal(rejectedDupLatched.ok, false, "duplicate latched nudge exceeding count budget must fail");
    assert.equal(rejectedDupLatched.violations[0]?.kind, "carrier-drift");

    const rejectedTail = judgeInboundOutbound(entry, exitWithLatchedBeforeCarrier, {
        coveredIds: new Set(["a1", "u2"]),
        sanctionedTailTexts: new Set(["historical latched nudge"]),
    });
    assert.equal(rejectedTail.ok, false, "misplaced current-turn tail ahead of fold carrier must still fail");
    assert.equal(rejectedTail.violations[0]?.kind, "carrier-drift");
});

test("AC-1 & AC-2 & AC-4: end-to-end v1internal flow skips latch/shrink on 503 No capacity, latches ignored nudge with byte-exact Turn 2, skips latch on immediate compress, and prunes on later fold", async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "bili-nudge-latch-e2e-"));
    const prevXdgState = process.env.XDG_STATE_HOME;
    const prevXdgData = process.env.XDG_DATA_HOME;
    const prevSessDir = process.env.BILI_SESSIONS_DIR;
    process.env.XDG_STATE_HOME = tmpDir;
    process.env.XDG_DATA_HOME = tmpDir;
    process.env.BILI_SESSIONS_DIR = path.join(tmpDir, "sessions");

    const judgeVerdicts: JudgeVerdict[] = [];
    _setInvariantJudgeForTest(true, (v) => judgeVerdicts.push(v));
    _resetUpstreamCircuitsForTest();

    const receivedBodies: Array<{ contents: GoogleContent[] }> = [];
    let nextResponseMode:
        | "ok-baseline"
        | "503-capacity"
        | "ok-ignore"
        | "ok-compress-r1"
        | "ok-compress-noop-r1"
        | "ok-after-fold"
        | "ok-acp-status-r1"
        | "ok-after-status"
        | "ok-max-tokens-leg1"
        | "sse-truncated-error" = "ok-baseline";
    let compressRangeHint: { startRef: string; endRef: string } | null = null;
    let promptTok = 380_000;

    const upstream = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { request?: { contents?: GoogleContent[] } };
        const contents = parsed.request?.contents ?? [];
        receivedBodies.push({ contents });

        if (nextResponseMode === "503-capacity") {
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({
                error: {
                    code: 503,
                    message: "No capacity available for model gemini-4-hydrogen-tiered-xhigh on the server",
                    status: "UNAVAILABLE",
                },
            }));
            return;
        }
        if (nextResponseMode === "ok-compress-r1") {
            nextResponseMode = "ok-after-fold";
            const r = compressRangeHint!;
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(googleSseFrame({
                candidates: [{
                    content: {
                        role: "model",
                        parts: [{
                            functionCall: {
                                name: "compress",
                                args: { content: `${r.startRef}–${r.endRef} Early investigation\nSummary of src/mod_0.ts through src/mod_15.ts with complete findings and decisions.` },
                            },
                            thoughtSignature: "sig_comp",
                        }],
                    },
                    finishReason: "STOP",
                }],
                usageMetadata: { promptTokenCount: promptTok, cachedContentTokenCount: promptTok - 5_000, candidatesTokenCount: 40 },
            }));
            res.end();
            return;
        }
        if (nextResponseMode === "ok-compress-noop-r1") {
            nextResponseMode = "ok-after-status";
            const r = compressRangeHint!;
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(googleSseFrame({
                candidates: [{
                    content: {
                        role: "model",
                        parts: [{
                            functionCall: {
                                name: "compress",
                                // Target only protected-recent messages -> triggers [Compression no-op]
                                args: { content: `${r.startRef}–${r.endRef} Protected tail\nAttempted compression of recent messages that are protected and should no-op cleanly.` },
                            },
                            thoughtSignature: "sig_noop",
                        }],
                    },
                    finishReason: "STOP",
                }],
                usageMetadata: { promptTokenCount: promptTok, cachedContentTokenCount: promptTok - 5_000, candidatesTokenCount: 25 },
            }));
            res.end();
            return;
        }
        if (nextResponseMode === "ok-max-tokens-leg1") {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(googleSseFrame({
                candidates: [{
                    content: { role: "model", parts: [{ text: "first leg output cut by MAX_TOKENS" }] },
                    finishReason: "MAX_TOKENS",
                }],
                continuationToken: "cont-tok-leg1",
                usageMetadata: { promptTokenCount: promptTok, cachedContentTokenCount: promptTok - 5_000, candidatesTokenCount: 100 },
            }));
            res.end();
            return;
        }
        if (nextResponseMode === "ok-acp-status-r1") {
            nextResponseMode = "ok-after-status";
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(googleSseFrame({
                candidates: [{
                    content: {
                        role: "model",
                        parts: [{
                            functionCall: {
                                name: "acp_status",
                                args: {},
                            },
                            thoughtSignature: "sig_stat",
                        }],
                    },
                    finishReason: "STOP",
                }],
                usageMetadata: { promptTokenCount: promptTok, cachedContentTokenCount: promptTok - 5_000, candidatesTokenCount: 15 },
            }));
            res.end();
            return;
        }
        if (nextResponseMode === "ok-after-status") {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(googleSseFrame({
                candidates: [{ content: { role: "model", parts: [{ text: "decided to keep going for now" }] }, finishReason: "STOP" }],
                usageMetadata: { promptTokenCount: promptTok + 400, cachedContentTokenCount: promptTok, candidatesTokenCount: 12 },
            }));
            res.end();
            return;
        }
        if (nextResponseMode === "sse-truncated-error") {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(googleSseFrame({
                candidates: [{ content: { role: "model", parts: [{ text: "partial chunk before upstream drop" }] } }],
            }));
            res.end();
            return;
        }
        if (nextResponseMode === "ok-after-fold") {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(googleSseFrame({
                candidates: [{ content: { role: "model", parts: [{ text: "done after compress" }] }, finishReason: "STOP" }],
                usageMetadata: { promptTokenCount: 55_000, cachedContentTokenCount: 22_000, candidatesTokenCount: 10 },
            }));
            res.end();
            return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(googleSseFrame({
            candidates: [{ content: { role: "model", parts: [{ text: "continuing work" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: promptTok, cachedContentTokenCount: promptTok - 10_000, candidatesTokenCount: 12 },
        }));
        res.end();
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    const upUrl = `http://127.0.0.1:${upstreamPort}`;
    const kCfg = defaultConfig(1_048_576);
    kCfg.nudge.growthFloor = 2_000;
    kCfg.nudge.tierGrowthTokens = { t1: 2_000 };
    kCfg.nudge.minRoutineUsagePct = 0.30;
    kCfg.nudge.ignoredGrowthBackoffMultiplier = 2;
    const baseOpts = loadOptions({});
    const opts = {
        ...baseOpts,
        host: "127.0.0.1",
        port: 0,
        upstream: upUrl,
        routes: {
            [upUrl]: {
                models: {
                    "gemini-4-hydrogen-tiered-xhigh": { context: 1_048_576, output: 65536 },
                },
            },
        },
        compress: {
            ...baseOpts.compress,
            injectTool: true,
            injectNudge: true,
        },
        modelContextLimit: 1_048_576,
        kernelConfig: kCfg,
        log: false,
        logFile: "off",
        autoUpdate: false,
        autoRestartOnUpdate: false,
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    };
    let proxy: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
        _resetSessionsForTest();
        _setStoreForTest(new SessionStore({ enabled: false }));
        proxy = await startServer(opts);
        if (!proxy.listening) await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;

        const baseContents = makeToolLoopContents(16, 2_000);
        const turn2Contents: GoogleContent[] = [
            ...baseContents,
            { role: "model", parts: [{ functionCall: { id: "call_16", name: "read_file", args: { path: "src/mod_16.ts" } }, thoughtSignature: "sig_16" }] },
            { role: "user", parts: [{ functionResponse: { id: "call_16", name: "read_file", response: { content: "x".repeat(2_000) } } }] },
        ];

        // --- Scenario A: ignored nudge latches, next turn is byte-identical, subsequent fold prunes ---
        const convA = "11111111-2222-4333-8444-555555555555";
        nextResponseMode = "ok-baseline";
        promptTok = 380_000;
        const r1 = await postV1Sse(proxyPort, upstreamPort, convA, "gemini-4-hydrogen-tiered-xhigh", baseContents);
        assert.equal(r1.status, 200);
        const sessA = getSession(convA);
        assert.ok(sessA);
        assert.equal(sessA.metadata.latchedNudges, undefined, "no nudge latched on baseline turn");
        sessA.state.nudge.baselineTokens = 200_000;
        sessA.state.nudge.lastNudgeShownTokens = 200_000;
        sessA.state.nudge.lastShownByTier = { 1: 200_000 };

        // Turn 2: nudge injects, model ignores it -> latches on clean 200!
        nextResponseMode = "ok-ignore";
        promptTok = 392_000;
        const idxTurn2 = receivedBodies.length;
        const r2 = await postV1Sse(proxyPort, upstreamPort, convA, "gemini-4-hydrogen-tiered-xhigh", turn2Contents);
        assert.equal(r2.status, 200);
        const latchedAfter2 = readLatchedNudges(sessA.metadata);
        assert.equal(latchedAfter2.length, 1, "ignored nudge on clean 200 turn must latch");

        // Turn 3: next turn (nudge idle under backoff) -> upstream contents[0..prevLast] must be byte-identical to Turn 2!
        const turn3Contents: GoogleContent[] = [
            ...turn2Contents,
            { role: "model", parts: [{ functionCall: { id: "call_17", name: "read_file", args: { path: "src/mod_17.ts" } }, thoughtSignature: "sig_17" }] },
            { role: "user", parts: [{ functionResponse: { id: "call_17", name: "read_file", response: { content: "y".repeat(600) } } }] },
        ];
        promptTok = 395_000;
        const idxTurn3 = receivedBodies.length;
        const r3 = await postV1Sse(proxyPort, upstreamPort, convA, "gemini-4-hydrogen-tiered-xhigh", turn3Contents);
        assert.equal(r3.status, 200);
        const sentTurn2 = receivedBodies[idxTurn2]!.contents;
        const sentTurn3 = receivedBodies[idxTurn3]!.contents;
        assert.equal(
            JSON.stringify(sentTurn3.slice(0, sentTurn2.length)),
            JSON.stringify(sentTurn2),
            "AC-1 E2E: Turn 3 outbound prefix must be byte-identical to Turn 2 (ignored nudge)",
        );

        // Turn 4: add enough follow-up turns so anchorRef sits outside protectedRecent,
        // then compress covering the anchored message -> latchedNudges pruned to undefined!
        const refs = Object.values(sessA.state.messageRefs.byRaw);
        const anchorRef = sessA.state.messageRefs.byRaw[latchedAfter2[0]!.anchorId]!;
        compressRangeHint = { startRef: refs[1]!, endRef: anchorRef };
        nextResponseMode = "ok-compress-r1";
        promptTok = 400_000;
        const turn4Contents: GoogleContent[] = [
            ...turn3Contents,
            { role: "model", parts: [{ text: "step 1 analysis " + "m".repeat(7_000) }] },
            { role: "user", parts: [{ text: "continue step 2 " + "u".repeat(7_000) }] },
            { role: "model", parts: [{ text: "step 2 analysis " + "m".repeat(7_000) }] },
            { role: "user", parts: [{ text: "please continue and wrap up " + "u".repeat(7_000) }] },
        ];
        const idxTurn4R1 = receivedBodies.length;
        const r4 = await postV1Sse(proxyPort, upstreamPort, convA, "gemini-4-hydrogen-tiered-xhigh", turn4Contents);
        assert.equal(r4.status, 200);
        assert.ok(sessA.state.blocks.length >= 1, "Turn 4 compress must create a real fold block");
        assert.equal(sessA.metadata.latchedNudges, undefined, "AC-2 E2E: folding over anchor must prune latchedNudges sparsely");
        const sentTurn4R2Str = JSON.stringify(receivedBodies[idxTurn4R1 + 1]!.contents);
        assert.ok(!sentTurn4R2Str.includes(latchedAfter2[0]!.text), "folded latched nudge must not leak into Round 2");

        // --- Scenario B: model immediately obeys nudge with compress in SAME turn -> never latches ---
        const convB = "22222222-3333-4444-8555-666666666666";
        nextResponseMode = "ok-baseline";
        promptTok = 380_000;
        const rb1 = await postV1Sse(proxyPort, upstreamPort, convB, "gemini-4-hydrogen-tiered-xhigh", baseContents);
        assert.equal(rb1.status, 200);
        const sessB = getSession(convB)!;
        sessB.state.nudge.baselineTokens = 200_000;
        sessB.state.nudge.lastNudgeShownTokens = 200_000;
        sessB.state.nudge.lastShownByTier = { 1: 200_000 };
        const bRefs = Object.values(sessB.state.messageRefs.byRaw);
        compressRangeHint = { startRef: bRefs[1]!, endRef: bRefs[12]! };
        nextResponseMode = "ok-compress-r1";
        promptTok = 392_000;
        const rb2 = await postV1Sse(proxyPort, upstreamPort, convB, "gemini-4-hydrogen-tiered-xhigh", turn2Contents);
        assert.equal(rb2.status, 200);
        assert.ok(sessB.state.blocks.length >= 1, "Scenario B immediate compress must create a real fold block");
        assert.equal(sessB.metadata.latchedNudges, undefined, "AC-2 E2E: immediate same-turn compress must NOT latch nudge");

        // --- Scenario C: upstream 503 No capacity neither latches nudge nor arms emergencyShrink ---
        const convC = "33333333-4444-4555-8666-777777777777";
        nextResponseMode = "ok-baseline";
        promptTok = 380_000;
        const rc1 = await postV1Sse(proxyPort, upstreamPort, convC, "gemini-4-hydrogen-tiered-xhigh", baseContents);
        assert.equal(rc1.status, 200);
        const sessC = getSession(convC)!;
        sessC.state.nudge.baselineTokens = 200_000;
        sessC.state.nudge.lastNudgeShownTokens = 200_000;
        sessC.state.nudge.lastShownByTier = { 1: 200_000 };
        nextResponseMode = "503-capacity";
        const rc2 = await postV1Sse(proxyPort, upstreamPort, convC, "gemini-4-hydrogen-tiered-xhigh", turn2Contents);
        assert.equal(rc2.status, 503);
        assert.equal(sessC.metadata.latchedNudges, undefined, "AC-2 E2E: 503 must NOT commit latchedNudges");
        assert.equal(sessC.stats.emergencyShrinkAt, undefined, "AC-4 E2E: 503 No capacity must NOT arm emergencyShrink");

        // --- Scenario D: in-loop acp_status (non-fold Round 2) keeps Round 2 prefix byte-identical & latches cleanly ---
        const convD = "44444444-5555-4666-8777-888888888888";
        nextResponseMode = "ok-baseline";
        promptTok = 380_000;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convD, "gemini-4-hydrogen-tiered-xhigh", baseContents)).status, 200);
        const sessD = getSession(convD)!;
        sessD.state.nudge.baselineTokens = 200_000;
        sessD.state.nudge.lastNudgeShownTokens = 200_000;
        sessD.state.nudge.lastShownByTier = { 1: 200_000 };
        nextResponseMode = "ok-acp-status-r1";
        promptTok = 392_000;
        const idxDR1 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convD, "gemini-4-hydrogen-tiered-xhigh", turn2Contents)).status, 200);
        const sentDR1 = receivedBodies[idxDR1]!.contents;
        const sentDR2 = receivedBodies[idxDR1 + 1]!.contents;
        assert.equal(
            JSON.stringify(sentDR2.slice(0, sentDR1.length)),
            JSON.stringify(sentDR1),
            "AC-1 E2E: in-loop Round 2 after acp_status must keep Round 1 prefix byte-identical",
        );
        assert.equal(readLatchedNudges(sessD.metadata).length, 1, "clean completion after non-fold acp_status must latch");

        // --- Scenario E: truncated SSE stream (no finishReason) must NOT commit latchedNudges ---
        const convE = "55555555-6666-4777-8888-999999999999";
        nextResponseMode = "ok-baseline";
        promptTok = 380_000;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convE, "gemini-4-hydrogen-tiered-xhigh", baseContents)).status, 200);
        const sessE = getSession(convE)!;
        sessE.state.nudge.baselineTokens = 200_000;
        sessE.state.nudge.lastNudgeShownTokens = 200_000;
        sessE.state.nudge.lastShownByTier = { 1: 200_000 };
        nextResponseMode = "sse-truncated-error";
        const re2 = await postV1Sse(proxyPort, upstreamPort, convE, "gemini-4-hydrogen-tiered-xhigh", turn2Contents);
        assert.equal(re2.status, 200);
        assert.equal(sessE.metadata.latchedNudges, undefined, "AC-2 E2E: truncated stream must NOT commit latchedNudges");

        // --- Scenario F (P1 #1): MAX_TOKENS continuation leg1 -> leg2 preserves pendingNudgeLatch and commits on leg2 STOP ---
        const convF = "66666666-7777-4888-8999-aaaaaaaaaaaa";
        nextResponseMode = "ok-baseline";
        promptTok = 380_000;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convF, "gemini-4-hydrogen-tiered-xhigh", baseContents)).status, 200);
        const sessF = getSession(convF)!;
        sessF.state.nudge.baselineTokens = 200_000;
        sessF.state.nudge.lastNudgeShownTokens = 200_000;
        sessF.state.nudge.lastShownByTier = { 1: 200_000 };
        nextResponseMode = "ok-max-tokens-leg1";
        promptTok = 392_000;
        const idxFLeg1 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convF, "gemini-4-hydrogen-tiered-xhigh", turn2Contents)).status, 200);
        assert.equal(sessF.metadata.latchedNudges, undefined, "MAX_TOKENS leg 1 must not commit yet");
        assert.ok(sessF.transient?.v1ContinuationReplay?.pendingNudgeLatch, "leg 1 must stash pendingNudgeLatch on v1ContinuationReplay");

        // Leg 2 carries continuationToken -> replays leg 1 body and finishes cleanly with STOP -> commits latch!
        nextResponseMode = "ok-ignore";
        promptTok = 392_200;
        assert.equal(
            (await postV1Sse(proxyPort, upstreamPort, convF, "gemini-4-hydrogen-tiered-xhigh", turn2Contents, { continuationToken: "cont-tok-leg1" })).status,
            200,
        );
        assert.equal(readLatchedNudges(sessF.metadata).length, 1, "MAX_TOKENS leg 2 STOP must commit pendingNudgeLatch");
        assert.equal(sessF.transient?.v1ContinuationReplay?.pendingNudgeLatch, undefined, "consumed pendingNudgeLatch cleared from v1ContinuationReplay");

        // Follow-up Turn after leg 2 must remain byte-identical to leg 1 prefix.
        const idxFNext = receivedBodies.length;
        promptTok = 395_000;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convF, "gemini-4-hydrogen-tiered-xhigh", turn3Contents)).status, 200);
        assert.equal(
            JSON.stringify(receivedBodies[idxFNext]!.contents.slice(0, receivedBodies[idxFLeg1]!.contents.length)),
            JSON.stringify(receivedBodies[idxFLeg1]!.contents),
            "P1 #1 E2E: turn after MAX_TOKENS continuation must stay byte-identical to leg 1 prefix",
        );

        // --- Scenario G (P1 #2): [Compression no-op] must NOT count as foldCommitted; Round 2 keeps nudge and commits on clean completion ---
        const convG = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
        nextResponseMode = "ok-baseline";
        promptTok = 380_000;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convG, "gemini-4-hydrogen-tiered-xhigh", baseContents)).status, 200);
        const sessG = getSession(convG)!;
        sessG.state.nudge.baselineTokens = 200_000;
        sessG.state.nudge.lastNudgeShownTokens = 200_000;
        sessG.state.nudge.lastShownByTier = { 1: 200_000 };
        const gRefs = Object.values(sessG.state.messageRefs.byRaw);
        // Pick the last 2 refs (protected recent) so executeCompress returns [Compression no-op]
        compressRangeHint = { startRef: gRefs[gRefs.length - 2]!, endRef: gRefs[gRefs.length - 1]! };
        nextResponseMode = "ok-compress-noop-r1";
        promptTok = 392_000;
        const idxGR1 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convG, "gemini-4-hydrogen-tiered-xhigh", turn2Contents)).status, 200);
        assert.equal(sessG.state.blocks.length, 0, "no-op compress must create 0 blocks");
        const sentGR1 = receivedBodies[idxGR1]!.contents;
        const sentGR2 = receivedBodies[idxGR1 + 1]!.contents;
        assert.equal(
            JSON.stringify(sentGR2.slice(0, sentGR1.length)),
            JSON.stringify(sentGR1),
            "P1 #2 E2E: Round 2 after [Compression no-op] must preserve Round 1 prefix including pending nudge",
        );
        assert.equal(readLatchedNudges(sessG.metadata).length, 1, "P1 #2 E2E: clean completion after no-op compress must still commit latched nudge");

        // All invariant-judge verdicts across the entire E2E run must be clean.
        const mainViolations = judgeVerdicts.filter((v) => !v.ok);
        assert.equal(
            mainViolations.length,
            0,
            `invariant-judge should have zero violations: ${JSON.stringify(mainViolations)}`,
        );
    } finally {
        _setInvariantJudgeForTest(false);
        if (proxy) await new Promise<void>((resolve) => proxy!.close(() => resolve()));
        await closeSessionStorage();
        _resetSessionsForTest();
        _resetStoreForTest();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        if (prevXdgState === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevXdgState;
        if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = prevXdgData;
        if (prevSessDir === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = prevSessDir;
        rmrf(tmpDir);
    }
});

test("AC-2: latched nudges enforce MAX_LATCHED_NUDGES cap without evicting old entries, stay idempotent, and prune on rewind", () => {
    const meta: Record<string, unknown> = {};
    // Cap at MAX_LATCHED_NUDGES without deleting older entries.
    for (let i = 0; i < MAX_LATCHED_NUDGES + 3; i++) {
        const committed = commitLatchedNudge(meta, { anchorId: `u_${i}`, text: `nudge-${i}` }, 1000 + i);
        assert.equal(committed, i < MAX_LATCHED_NUDGES);
    }
    const entries = readLatchedNudges(meta);
    assert.equal(entries.length, MAX_LATCHED_NUDGES);
    assert.equal(entries[0]!.anchorId, "u_0", "oldest entry must never be evicted mid-history");
    assert.equal(entries[MAX_LATCHED_NUDGES - 1]!.anchorId, `u_${MAX_LATCHED_NUDGES - 1}`);

    // Idempotency on same (anchorId, text).
    const meta2: Record<string, unknown> = {};
    assert.equal(commitLatchedNudge(meta2, { anchorId: "u_1", text: "hello nudge" }, 10), true);
    assert.equal(commitLatchedNudge(meta2, { anchorId: "u_1", text: "hello nudge" }, 20), false);
    assert.equal(hasLatchedNudgeAt(meta2, "u_1", "hello nudge"), true);
    assert.equal(hasLatchedNudgeAt(meta2, "u_1", "other"), false);

    // Assistant-ending messages return no anchorId.
    const assistantEnd: CoreMessage[] = [
        { id: "u_1", role: "user", contentType: "text", text: "hi" },
        { id: "a_1", role: "assistant", contentType: "text", text: "hello" },
    ];
    assert.equal(findGoogleNudgeAnchorId(assistantEnd), undefined);

    // Replay onto contiguous tool run + client rewind drop + sparse prune.
    const msgs: CoreMessage[] = [
        { id: "u_1", role: "user", contentType: "text", text: "start" },
        { id: "a_1", role: "assistant", contentType: "tool-call", text: "call", toolCallId: "c1", toolName: "read_file" },
        { id: "t_1", role: "tool", contentType: "tool-result", text: "res1", toolCallId: "c1", toolName: "read_file" },
        { id: "a_2", role: "assistant", contentType: "text", text: "done" },
    ];
    commitLatchedNudge(meta2, { anchorId: "t_1", text: "tool nudge" }, 30);
    const rep = replayLatchedNudgesToMessages(msgs, readLatchedNudges(meta2));
    assert.equal(rep.replayedTexts.length, 2);
    assert.equal(rep.droppedCount, 0);
    // Double replay must be idempotent.
    const rep2 = replayLatchedNudgesToMessages(rep.messages, readLatchedNudges(meta2));
    assert.equal(rep2.messages.length, rep.messages.length);

    // Covered prune + rewind prune back to sparse undefined.
    assert.equal(pruneCoveredLatchedNudges(meta2, new Set(["u_1"])), 1);
    assert.equal(readLatchedNudges(meta2).length, 1);
    assert.equal(pruneLatchedNudges(meta2, new Set(["u_999"])), 1);
    assert.equal("latchedNudges" in meta2, false, "empty latchedNudges key must be deleted sparsely");

    // Verify compressFoldSignature detects both new blocks and in-place applyRefolds
    // while ignoring pure decompress mutations (which keep blockId/runId unchanged).
    const sig1 = compressFoldSignature({
        blocks: [{ blockId: "b1", runId: "r1" }],
    });
    const sigDecompressSameRun = compressFoldSignature({
        blocks: [{ blockId: "b1", runId: "r1" }],
    });
    const sigRefold = compressFoldSignature({
        blocks: [{ blockId: "b1", runId: "r2" }],
    });
    assert.equal(sig1, sigDecompressSameRun, "pure decompress (same blockId/runId) must not change compressFoldSignature");
    assert.notEqual(sig1, sigRefold, "in-place applyRefolds (new runId) must change compressFoldSignature");

    // Verify coreToGoogle output for multi-part user run with latched nudge.
    const gOut = coreToGoogle(rep.messages as Parameters<typeof coreToGoogle>[0], { model: "gemini-4-neon-xhigh" });
    assert.equal(gOut[2]?.role, "user");
    assert.equal(gOut[2]?.parts[0]?.text, "tool nudge");
});

test("AC-3: prefix-affinity unified and legacy writes suppress single-instance same-depth fork noise while detecting real external-process forks", async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "bili-affinity-fork-"));
    const prevXdgState = process.env.XDG_STATE_HOME;
    const prevXdgData = process.env.XDG_DATA_HOME;
    const prevSessDir = process.env.BILI_SESSIONS_DIR;
    process.env.XDG_STATE_HOME = tmpDir;
    process.env.XDG_DATA_HOME = tmpDir;
    process.env.BILI_SESSIONS_DIR = path.join(tmpDir, "sessions");

    const captured: string[] = [];
    setLogCapture((_lvl, msg) => captured.push(msg));
    const sid = "sess-single-inst-1";
    const sidLegacy = "sess-legacy-inst-1";
    let store: SessionStore | null = null;
    try {
        // --- Part 1: Unified SQLite kv_store path ---
        _resetSessionsForTest();
        _resetAffinityPersistForTest();
        prefixAffinity.forget(sid);
        prefixAffinity.forget(sidLegacy);
        const sessDir = path.join(tmpDir, "sessions");
        mkdirSync(sessDir, { recursive: true });
        store = new SessionStore({ dir: sessDir, enabled: true, debounceMs: 0 });
        _setStoreForTest(store);
        await initSessions();
        await hydrateAffinityUnified();

        prefixAffinity.note(sid, 12, "hash_v1", ["a", "b"], false);
        await flushPrefixAffinity();
        // Same instance updates tailHash at the SAME depth twice: must report 0 forks!
        prefixAffinity.note(sid, 12, "hash_v2", ["a", "b2"], false);
        await flushPrefixAffinity();
        prefixAffinity.note(sid, 12, "hash_v3", ["a", "b3"], false);
        await flushPrefixAffinity();

        const singleInstForkLogs = captured.filter((m) => m.includes("same-depth fork"));
        assert.equal(singleInstForkLogs.length, 0, `single instance must log 0 forks, got: ${JSON.stringify(singleInstForkLogs)}`);

        // Simulate ANOTHER process modifying the kv_store row at the same depth with a different tailHash.
        const rawKv = (await store.getKvAsync("prefix-affinity", "v1")) as { version: number; entries: Array<Record<string, unknown>> };
        const mutatedEntries = rawKv.entries.map((e) =>
            e.sessionId === sid ? { ...e, tailHash: "hash_other_proc", lastSeen: Date.now() - 10_000 } : e,
        );
        await store.setKvAsync("prefix-affinity", "v1", { version: 1, entries: mutatedEntries });

        prefixAffinity.note(sid, 12, "hash_v4", ["a", "b4"], false);
        await flushPrefixAffinity();

        const crossInstForkLogs = captured.filter((m) => m.includes("same-depth fork"));
        assert.equal(crossInstForkLogs.length, 1, `true cross-instance fork must be detected and logged once, got: ${JSON.stringify(crossInstForkLogs)}`);

        await flushAllSessions({ closeStorage: false });
        closeSessionStorage();
        store.closeQuietly();
        store = null;
        _resetStoreForTest();
        _resetSessionsForTest();

        // --- Part 2: Legacy file path ---
        captured.length = 0;
        _resetAffinityPersistForTest();
        prefixAffinity.forget(sid);
        prefixAffinity.forget(sidLegacy);
        hydratePrefixAffinity();

        prefixAffinity.note(sidLegacy, 8, "lh_1", ["x"], false);
        await flushPrefixAffinity();
        prefixAffinity.note(sidLegacy, 8, "lh_2", ["x2"], false);
        await flushPrefixAffinity();
        assert.equal(
            captured.filter((m) => m.includes("same-depth fork")).length,
            0,
            "legacy single-instance same-depth refresh must log 0 forks",
        );

        // External process edits prefix-affinity.json directly.
        const affPath = path.join(tmpDir, "billion-context", "prefix-affinity.json");
        const onDisk = JSON.parse(readFileSync(affPath, "utf8")) as { version: number; entries: Array<Record<string, unknown>> };
        onDisk.entries = onDisk.entries.map((e) =>
            e.sessionId === sidLegacy ? { ...e, tailHash: "lh_external", lastSeen: Date.now() - 5_000 } : e,
        );
        writeFileSync(affPath, JSON.stringify(onDisk));

        prefixAffinity.note(sidLegacy, 8, "lh_3", ["x3"], false);
        await flushPrefixAffinity();
        assert.equal(
            captured.filter((m) => m.includes("same-depth fork")).length,
            1,
            "legacy cross-instance fork must still be detected and logged",
        );
    } finally {
        setLogCapture(null);
        _resetAffinityPersistForTest();
        prefixAffinity.forget(sid);
        prefixAffinity.forget(sidLegacy);
        closeSessionStorage();
        store?.closeQuietly();
        _resetStoreForTest();
        _resetSessionsForTest();
        if (prevXdgState === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevXdgState;
        if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = prevXdgData;
        if (prevSessDir === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = prevSessDir;
        rmrf(tmpDir);
    }
});

test("AC-4: shouldArmFailureShrink skips transient capacity 503/529 and low-water (<50%) failures while keeping high-water and overflow-5xx self-heal", () => {
    const win = 1_048_576;
    const google503 = JSON.stringify({
        error: {
            code: 503,
            message: "No capacity available for model gemini-4-hydrogen-tiered-xhigh on the server",
            status: "UNAVAILABLE",
        },
    });
    const anthropic529 = JSON.stringify({
        error: { type: "overloaded_error", message: "Overloaded" },
    });

    // Explicit transient capacity/overloaded 503/529 never arms even at high token counts.
    assert.equal(isNonOverflowTransient5xx(503, google503), true);
    assert.equal(isNonOverflowTransient5xx(529, anthropic529), true);
    assert.equal(isNonOverflowTransient5xx(503, "服务暂时不可用，请稍后重试"), true);
    assert.deepEqual(
        shouldArmFailureShrink({ est: 700_000, window: win, status: 503, bodyText: google503 }),
        { arm: false, skipReason: "transient-capacity-5xx" },
    );
    assert.deepEqual(
        shouldArmFailureShrink({ est: 373_945, window: win, status: 529, bodyText: anthropic529 }),
        { arm: false, skipReason: "transient-capacity-5xx" },
    );

    // Explicit overflow body under 503/502 ALWAYS arms regardless of low estimate.
    assert.equal(isNonOverflowTransient5xx(503, "上游返回：上下文超限"), false);
    assert.deepEqual(
        shouldArmFailureShrink({ est: 120_000, window: win, status: 503, bodyText: "上游返回：上下文超限" }),
        { arm: true },
    );

    // Low-water (<50% window) network failure / circuit open / generic 502 never arms.
    assert.deepEqual(
        shouldArmFailureShrink({ est: 68_103, window: win }),
        { arm: false, skipReason: "below-half-window" },
    );
    assert.deepEqual(
        shouldArmFailureShrink({ est: 524_287, window: win, status: 502, bodyText: "Bad Gateway" }),
        { arm: false, skipReason: "below-half-window" },
    );

    // High-water (>=50% window) generic 502 / network failure keeps #604 self-heal armed.
    assert.deepEqual(
        shouldArmFailureShrink({ est: 524_288, window: win, status: 502, bodyText: "Bad Gateway" }),
        { arm: true },
    );
    assert.deepEqual(
        shouldArmFailureShrink({ est: 650_000, window: win }),
        { arm: true },
    );

    // Unknown window falls back conservatively to arming generic failures.
    assert.deepEqual(
        shouldArmFailureShrink({ est: 68_103, status: 502, bodyText: "" }),
        { arm: true },
    );

    // Pre-payload network failures (DNS / connect / TLS / pre-TLS reset) never arm
    // even when local estimates look high.
    const preTlsErr = Object.assign(new Error("fetch failed"), {
        cause: Object.assign(new Error("Client network socket disconnected before secure TLS connection was established"), { code: "ECONNRESET" }),
    });
    assert.equal(isPrePayloadNetworkFailure("dns"), true);
    assert.equal(isPrePayloadNetworkFailure("connect-refused"), true);
    assert.equal(isPrePayloadNetworkFailure("connect-timeout"), true);
    assert.equal(isPrePayloadNetworkFailure("upstream-unreachable"), true);
    assert.equal(isPrePayloadNetworkFailure("tls"), true);
    assert.equal(isPrePayloadNetworkFailure("upstream-reset", preTlsErr), true);
    const aggPreTlsErr = new AggregateError([new Error("Client network socket disconnected before secure TLS connection was established")], "aggregate");
    assert.equal(isPrePayloadNetworkFailure("unknown", aggPreTlsErr), true);
    assert.equal(isPrePayloadNetworkFailure("upstream-reset", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })), false);
    assert.deepEqual(
        shouldArmFailureShrink({ est: 800_000, payloadEst: 650_000, window: win, failureKind: "upstream-reset", error: preTlsErr }),
        { arm: false, skipReason: "pre-payload-network-failure" },
    );
    assert.deepEqual(
        shouldArmFailureShrink({ est: 800_000, payloadEst: 650_000, window: win, failureKind: "connect-refused" }),
        { arm: false, skipReason: "pre-payload-network-failure" },
    );

    // Post-connect ECONNRESET at high water keeps #604 self-heal armed.
    assert.deepEqual(
        shouldArmFailureShrink({
            est: 800_000,
            payloadEst: 600_000,
            window: win,
            failureKind: "upstream-reset",
            error: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
        }),
        { arm: true },
    );

    // Low-water payloadEst (<50% window) blocks false arming even if 1-char=1-token
    // armEstimate exceeds 50% of the window (e.g. 218K real tokens vs 560K char bound).
    assert.deepEqual(
        shouldArmFailureShrink({ est: 560_000, payloadEst: 218_000, window: win, status: 502, bodyText: "Bad Gateway" }),
        { arm: false, skipReason: "below-half-window" },
    );
    assert.deepEqual(
        shouldArmFailureShrink({ est: 700_000, payloadEst: 540_000, window: win, status: 502, bodyText: "Bad Gateway" }),
        { arm: true },
    );
});

test("AC-R2-5: self-heal resets idleStreak across healthy fold->idle(<35%) cycles, and suppress-nudge blocks routine nudges while allowing OVER-LIMIT/EMERGENCY nudges", async () => {
    const core = createCore({});
    const cfg = defaultConfig(1_048_576);
    cfg.nudge.growthFloor = 2_000;
    cfg.nudge.tierGrowthTokens = { t1: 2_000 };
    cfg.nudge.minRoutineUsagePct = 0.35;
    cfg.nudge.ignoredGrowthBackoffMultiplier = 1;
    const baseOpts = loadOptions({});
    const opts = {
        ...baseOpts,
        compress: { ...baseOpts.compress, injectTool: true, injectNudge: true },
    };

    // Part 1: 6 consecutive healthy cycles of "nudge injected -> folded this turn -> next turn usage<35% idle (nudgeActive=false)".
    // Before AC-R2-5, the idle round consumed lastReductionKey without resetting idleStreak, falsely arming suppress-nudge on cycle 5.
    const healthy = createSession("ac-r2-5-self-heal-healthy-cycles");
    const healthyLogs: string[] = [];
    for (let cycle = 1; cycle <= 6; cycle++) {
        evaluateSelfHealRound(
            healthy,
            {
                pluginHeaderPresent: false,
                biliToolsDeclared: false,
                nudgeActive: true,
                biliToolUses: 0,
                degradeAvailable: true,
            },
            (_lvl, msg) => healthyLogs.push(msg),
        );
        assert.equal(nudgeSuppressed(healthy), false, `cycle ${cycle} nudged round must not suppress healthy session`);

        // Model obeyed the nudge and folded -> nextBlockId & lastCompress advance; next turn drops <35% (nudgeActive=false).
        healthy.state.nextBlockId += 1;
        healthy.lastCompress = { at: Date.now() + cycle * 1_000, shrinkRatio: 0.5, foldPoint: "m00001", blocks: 1, tokensCompressed: 60_000 };
        evaluateSelfHealRound(
            healthy,
            {
                pluginHeaderPresent: false,
                biliToolsDeclared: false,
                nudgeActive: false,
                biliToolUses: 0,
                degradeAvailable: true,
            },
            (_lvl, msg) => healthyLogs.push(msg),
        );
        assert.equal(nudgeSuppressed(healthy), false, `cycle ${cycle} post-fold idle round must reset idleStreak and never suppress`);
    }
    assert.equal(healthy.metadata.selfHeal, undefined, "6 healthy fold->idle cycles must leave selfHeal unarmed");
    assert.equal(healthyLogs.length, 0, `expected zero self-heal warnings on healthy session, got: ${JSON.stringify(healthyLogs)}`);

    // Part 2: 5 genuinely ignored nudged rounds arm suppress-nudge -> routine nudge suppressed, OVER-LIMIT/EMERGENCY still passes through!
    const stuck = createSession("ac-r2-5-self-heal-emergency-bypass");
    stuck.metadata.effectiveContextLimit = 1_048_576;
    const stuckLogs: string[] = [];
    for (let round = 1; round <= 5; round++) {
        evaluateSelfHealRound(
            stuck,
            {
                pluginHeaderPresent: false,
                biliToolsDeclared: false,
                nudgeActive: true,
                biliToolUses: 0,
                degradeAvailable: true,
            },
            (_lvl, msg) => stuckLogs.push(msg),
        );
    }
    assert.equal(nudgeSuppressed(stuck), true, "5 consecutive ignored nudged rounds must arm suppress-nudge");
    assert.ok(stuckLogs.some((m) => m.includes("nudge suppressed")), "self-heal must log suppression arm");

    const contents = makeToolLoopContents(16, 8_000);
    // Routine pressure (~40% usage, above 35% minRoutineUsagePct, well below emergency/maxContextLimitPct) -> MUST be suppressed!
    stuck.state.nudge.baselineTokens = 200_000;
    stuck.state.nudge.lastNudgeShownTokens = 200_000;
    stuck.state.nudge.lastShownByTier = { 1: 200_000 };
    stuck.stats.lastInputTokens = 420_000;
    stuck.stats.lastInputTokensSource = "usage";
    stuck.stats.lastUsageGradeTokens = 420_000;
    stuck.stats.contextTokens = 420_000;
    stuck.stats.contextTokensSource = "usage";

    const prepRoutine = await prepareGoogle(
        { contents, systemInstruction: { parts: [{ text: "sys" }] } },
        opts,
        core,
        cfg,
        defaultPrompts,
        {},
        () => {},
        stuck,
        false,
        1_048_576,
        "gemini-4-hydrogen-tiered-xhigh",
        true,
        true,
        "https://daily-cloudcode-pa.googleapis.com",
        fakeReq(),
    );
    assert.notEqual(prepRoutine.nudgeOutcome, "injected", "routine nudge must stay suppressed while self-heal suppress-nudge is active");

    // Emergency / OVER-LIMIT pressure (~92% usage, >= maxContextLimitPct / emergencyThresholdPct) -> MUST bypass suppression!
    stuck.stats.lastInputTokens = 960_000;
    stuck.stats.lastInputTokensSource = "usage";
    stuck.stats.lastUsageGradeTokens = 960_000;
    stuck.stats.contextTokens = 960_000;
    stuck.stats.contextTokensSource = "usage";

    const prepEmergency = await prepareGoogle(
        { contents, systemInstruction: { parts: [{ text: "sys" }] } },
        opts,
        core,
        cfg,
        defaultPrompts,
        {},
        () => {},
        stuck,
        false,
        1_048_576,
        "gemini-4-hydrogen-tiered-xhigh",
        true,
        true,
        "https://daily-cloudcode-pa.googleapis.com",
        fakeReq(),
    );
    assert.equal(nudgeSuppressed(stuck), true, "suppression flag stays armed until real compression lands");
    assert.equal(prepEmergency.nudgeOutcome, "injected", "OVER-LIMIT / EMERGENCY nudge must bypass self-heal suppression");

    // Once real compression lands, even an idle post-fold round lifts suppression cleanly.
    stuck.state.nextBlockId += 1;
    stuck.lastCompress = { at: Date.now() + 9_000, shrinkRatio: 0.6, foldPoint: "m00001", blocks: 1, tokensCompressed: 300_000 };
    evaluateSelfHealRound(
        stuck,
        {
            pluginHeaderPresent: false,
            biliToolsDeclared: false,
            nudgeActive: false,
            biliToolUses: 0,
            degradeAvailable: true,
        },
        () => {},
    );
    assert.equal(nudgeSuppressed(stuck), false, "evidence of compression must lift suppress-nudge even on an idle round");
});

test("self-heal deferIdleSuppress prevents pre-snip yield offer round from tripping suppress-nudge at idleStreak=4", () => {
    const s = createSession("self-heal-defer-idle-suppress");
    const logs: string[] = [];
    for (let i = 0; i < 4; i++) {
        evaluateSelfHealRound(
            s,
            {
                pluginHeaderPresent: false,
                biliToolsDeclared: false,
                nudgeActive: true,
                biliToolUses: 0,
                degradeAvailable: true,
            },
            (_lvl, msg) => logs.push(msg),
        );
    }
    assert.equal(nudgeSuppressed(s), false, "4 idle rounds must stay one step short of SELF_HEAL_WINDOW");

    // 5th nudged round is a pre-snip yield offer -> deferIdleSuppress holds idleStreak at 4
    evaluateSelfHealRound(
        s,
        {
            pluginHeaderPresent: false,
            biliToolsDeclared: false,
            nudgeActive: true,
            biliToolUses: 0,
            degradeAvailable: true,
            deferIdleSuppress: true,
        },
        (_lvl, msg) => logs.push(msg),
    );
    assert.equal(nudgeSuppressed(s), false, "pre-snip yield round must not trip suppress-nudge");

    // Next non-deferred ignored nudge completes the 5th real idle round and arms suppress-nudge
    evaluateSelfHealRound(
        s,
        {
            pluginHeaderPresent: false,
            biliToolsDeclared: false,
            nudgeActive: true,
            biliToolUses: 0,
            degradeAvailable: true,
        },
        (_lvl, msg) => logs.push(msg),
    );
    assert.equal(nudgeSuppressed(s), true, "subsequent non-deferred ignored nudge must arm suppress-nudge");
    assert.ok(logs.some((m) => m.includes("nudge suppressed")));
});

test("latchedTails enforces count/char caps without eviction, preserves tail-before-nudge order, and prunes sparsely", () => {
    const meta: Record<string, unknown> = {};
    for (let i = 0; i < MAX_LATCHED_TAILS + 3; i++) {
        const committed = commitLatchedTail(meta, { anchorId: `u_${i}`, text: `tail-${i}` }, 1000 + i);
        assert.equal(committed, i < MAX_LATCHED_TAILS);
    }
    const entries = readLatchedTails(meta);
    assert.equal(entries.length, MAX_LATCHED_TAILS);
    assert.equal(entries[0]!.anchorId, "u_0", "oldest latched tail must never be evicted");
    assert.equal(entries[MAX_LATCHED_TAILS - 1]!.anchorId, `u_${MAX_LATCHED_TAILS - 1}`);

    // Combined char cap (MAX_LATCHED_TAIL_CHARS) without evicting older entries.
    const charMeta: Record<string, unknown> = {};
    const big1 = "A".repeat(250_000);
    const big2 = "B".repeat(250_000);
    const bigOver = "C".repeat(20_000);
    assert.equal(commitLatchedTail(charMeta, { anchorId: "u_a", text: big1 }, 10), true);
    assert.equal(commitLatchedTail(charMeta, { anchorId: "u_b", text: big2 }, 20), true);
    assert.equal(commitLatchedTail(charMeta, { anchorId: "u_c", text: bigOver }, 30), false);
    assert.equal(readLatchedTails(charMeta).length, 2);
    assert.equal(readLatchedTails(charMeta)[0]!.text.length, 250_000);

    // Idempotency + hasLatchedTailAt + combined tail-before-nudge replay order on same anchorId.
    const orderMeta: Record<string, unknown> = {};
    assert.equal(commitLatchedNudge(orderMeta, { anchorId: "t_1", text: "nudge-last" }, 10), true);
    assert.equal(commitLatchedTail(orderMeta, { anchorId: "t_1", text: "tail-first" }, 20), true);
    assert.equal(commitLatchedTail(orderMeta, { anchorId: "t_1", text: "tail-first" }, 30), false);
    assert.equal(hasLatchedTailAt(orderMeta, "t_1", "tail-first"), true);
    assert.equal(hasLatchedTailAt(orderMeta, "t_1", "other"), false);

    const combined = readAllLatchedEntries(orderMeta);
    assert.deepEqual(
        combined.map((e) => e.text),
        ["tail-first", "nudge-last"],
        "readAllLatchedEntries must place deferred tails before nudges",
    );

    const msgs: CoreMessage[] = [
        { id: "u_0", role: "user", contentType: "text", text: "start" },
        { id: "a_1", role: "assistant", contentType: "tool-call", text: "{}", toolCallId: "c1", toolName: "read_file" },
        { id: "t_1", role: "tool", contentType: "tool-result", text: "{\"output\":\"ok\"}", toolCallId: "c1", toolName: "read_file" },
        { id: "a_2", role: "assistant", contentType: "text", text: "done" },
    ];
    const replayed = replayLatchedNudgesToMessages(msgs, combined);
    assert.deepEqual(replayed.replayedTexts, ["tail-first", "nudge-last"]);

    const geminiOut = coreToGoogle(replayed.messages as Parameters<typeof coreToGoogle>[0], { model: "gemini-4-hydrogen-tiered-xhigh" });
    assert.deepEqual(
        geminiOut[2]?.parts.map((p) => p.text ?? "FR"),
        ["tail-first", "nudge-last", "FR"],
    );
    const claudeOut = coreToGoogle(replayed.messages as Parameters<typeof coreToGoogle>[0], { model: "claude-opus-5-5-high" });
    assert.deepEqual(
        claudeOut[2]?.parts.map((p) => p.text ?? "FR"),
        ["FR", "tail-first", "nudge-last"],
    );

    // Sparse prune on covered fold and client rewind.
    assert.equal(commitLatchedTail(orderMeta, { anchorId: "u_0", text: "tail-early" }, 40), true);
    assert.equal(pruneCoveredLatchedTails(orderMeta, new Set(["u_0"])), 1);
    assert.equal(readLatchedTails(orderMeta).length, 1);
    assert.equal(pruneLatchedTails(orderMeta, new Set(["u_999"])), 1);
    assert.equal("latchedTails" in orderMeta, false, "empty latchedTails key must be deleted sparsely");
});

test("E2E (9c17caf2): deferred acp_retrieve latches on Turn 2, stays byte-identical on Turn 3, and prunes on fold covering anchor", async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "bili-tail-latch-e2e-"));
    const prevXdgState = process.env.XDG_STATE_HOME;
    const prevXdgData = process.env.XDG_DATA_HOME;
    const prevSessDir = process.env.BILI_SESSIONS_DIR;
    process.env.XDG_STATE_HOME = tmpDir;
    process.env.XDG_DATA_HOME = tmpDir;
    process.env.BILI_SESSIONS_DIR = path.join(tmpDir, "sessions");

    const judgeVerdicts: JudgeVerdict[] = [];
    _setInvariantJudgeForTest(true, (v) => judgeVerdicts.push(v));
    _resetUpstreamCircuitsForTest();

    const receivedBodies: Array<{ contents: GoogleContent[] }> = [];
    let phase: "turn1-ret" | "turn2-deliver" | "turn3-follow" | "turn4-compress" | "turn4-r2" = "turn1-ret";
    let archivedRefHint = "m00003";
    let compressRangeHint: { startRef: string; endRef: string } | null = null;

    const upstream = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { request?: { contents?: GoogleContent[] } };
        const contents = parsed.request?.contents ?? [];
        receivedBodies.push({ contents });

        res.writeHead(200, { "content-type": "text/event-stream" });
        if (phase === "turn1-ret") {
            const outText = String((contents[2]?.parts?.[0] as { functionResponse?: { response?: { output?: unknown } } } | undefined)?.functionResponse?.response?.output ?? "");
            const m = /#(m\d+)/.exec(outText);
            if (m?.[1]) archivedRefHint = m[1];
            res.write(googleSseFrame({
                candidates: [{
                    content: {
                        role: "model",
                        parts: [
                            { functionCall: { id: "call_ret_1", name: "acp_retrieve", args: { ref: archivedRefHint } }, thoughtSignature: "sig_ret1" },
                            { functionCall: { id: "call_read_1", name: "read_file", args: { path: "src/a.ts" } } },
                        ],
                    },
                    finishReason: "STOP",
                }],
                usageMetadata: { promptTokenCount: 25_000, cachedContentTokenCount: 20_000, candidatesTokenCount: 30 },
            }));
        } else if (phase === "turn4-compress") {
            phase = "turn4-r2";
            const r = compressRangeHint!;
            res.write(googleSseFrame({
                candidates: [{
                    content: {
                        role: "model",
                        parts: [{
                            functionCall: {
                                name: "compress",
                                args: { content: `${r.startRef}–${r.endRef} Archived phase\nSummary covering archived tool run and retrieved anchor turn with exact details.` },
                            },
                            thoughtSignature: "sig_cmp_e2e",
                        }],
                    },
                    finishReason: "STOP",
                }],
                usageMetadata: { promptTokenCount: 32_000, cachedContentTokenCount: 28_000, candidatesTokenCount: 35 },
            }));
        } else {
            res.write(googleSseFrame({
                candidates: [{
                    content: { role: "model", parts: [{ text: `ack-${phase}` }] },
                    finishReason: "STOP",
                }],
                usageMetadata: { promptTokenCount: 28_000, cachedContentTokenCount: 25_000, candidatesTokenCount: 15 },
            }));
        }
        res.end();
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const upUrl = `http://127.0.0.1:${upstreamPort}`;
    const kCfg = defaultConfig(1_048_576);
    assert.ok(kCfg.ccr);
    kCfg.ccr.enabled = true;
    kCfg.ccr.minToolTokens = 500;
    const baseOpts = loadOptions({});
    const opts = {
        ...baseOpts,
        host: "127.0.0.1",
        port: 0,
        upstream: upUrl,
        routes: { [upUrl]: { models: { "gemini-4-hydrogen-tiered-xhigh": { context: 1_048_576, output: 65536 } } } },
        compress: {
            ...baseOpts.compress,
            injectTool: true,
            injectNudge: false,
            ccr: { enabled: true, minToolTokens: 500, previewMode: "structured" as const },
        },
        modelContextLimit: 1_048_576,
        kernelConfig: kCfg,
        log: false,
        logFile: "off" as const,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    };

    let proxy: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
        _resetSessionsForTest();
        _setStoreForTest(new SessionStore({ enabled: false }));
        proxy = await startServer(opts);
        if (!proxy.listening) await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;

        const convId = "9c17caf2-1111-4222-8333-444444444444";
        const bigOutput = "NEEDLE_M147_EXACT_TEXT\n" + "trace line ".repeat(600);
        const turn1Contents: GoogleContent[] = [
            { role: "user", parts: [{ text: "check the supervisor log" }] },
            { role: "model", parts: [{ functionCall: { id: "c_big", name: "read_file", args: { path: "big.log" } }, thoughtSignature: "sig_big" }] },
            { role: "user", parts: [{ functionResponse: { id: "c_big", name: "read_file", response: { output: bigOutput } } }] },
            { role: "model", parts: [{ text: "I see it was archived." }] },
            { role: "user", parts: [{ text: "fetch m00003 and read src/a.ts" }] },
        ];
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convId, "gemini-4-hydrogen-tiered-xhigh", turn1Contents)).status, 200);
        const sess = getSession(convId)!;
        assert.equal(sess.pendingRetrievals.length, 1);

        // Turn 2: deliver deferred retrieval and commit latchedTails on STOP.
        phase = "turn2-deliver";
        const turn2Contents: GoogleContent[] = [
            ...turn1Contents,
            { role: "model", parts: [{ functionCall: { id: "call_read_1", name: "read_file", args: { path: "src/a.ts" } }, thoughtSignature: "sig_ret1" }] },
            { role: "user", parts: [{ functionResponse: { id: "call_read_1", name: "read_file", response: { output: "a.ts content" } } }] },
        ];
        const idxTurn2 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convId, "gemini-4-hydrogen-tiered-xhigh", turn2Contents)).status, 200);
        assert.equal(sess.pendingRetrievals.length, 0);
        const latchedAfter2 = readLatchedTails(sess.metadata);
        assert.equal(latchedAfter2.length, 1, "clean completion must latch deferred retrieval into latchedTails");
        assert.ok(latchedAfter2[0]!.text.includes("NEEDLE_M147_EXACT_TEXT"));

        // Turn 3: prefix up to Turn 2 last content must stay byte-identical and keep NEEDLE_M147_EXACT_TEXT visible!
        phase = "turn3-follow";
        const turn3Contents: GoogleContent[] = [
            ...turn2Contents,
            { role: "model", parts: [{ text: "Now continuing with another file." }] },
            { role: "user", parts: [{ text: "proceed to step 2" }] },
        ];
        const idxTurn3 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convId, "gemini-4-hydrogen-tiered-xhigh", turn3Contents)).status, 200);
        const sent2 = receivedBodies[idxTurn2]!.contents;
        const sent3 = receivedBodies[idxTurn3]!.contents;
        assert.equal(
            JSON.stringify(sent3.slice(0, sent2.length)),
            JSON.stringify(sent2),
            "Turn 3 prefix must stay byte-identical to Turn 2 via latchedTails",
        );
        assert.equal(
            JSON.stringify(sent3[sent3.length - 1]).includes("[bili · acp_retrieve result]"),
            false,
            "Turn 3 new trailing user turn must not duplicate deferred retrieval",
        );

        // Turn 4: add enough follow-up messages so the Turn 2 anchor is outside protectedRecent, then compress over it.
        const refs = Object.values(sess.state.messageRefs.byRaw);
        const anchorRef = sess.state.messageRefs.byRaw[latchedAfter2[0]!.anchorId]!;
        compressRangeHint = { startRef: refs[1]!, endRef: anchorRef };
        phase = "turn4-compress";
        const turn4Contents: GoogleContent[] = [
            ...turn3Contents,
            { role: "model", parts: [{ text: "step 2 analysis " + "m".repeat(7_000) }] },
            { role: "user", parts: [{ text: "step 3 prompt " + "u".repeat(7_000) }] },
            { role: "model", parts: [{ text: "step 3 analysis " + "m".repeat(7_000) }] },
            { role: "user", parts: [{ text: "step 4 prompt " + "u".repeat(7_000) }] },
        ];
        const idxTurn4R1 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convId, "gemini-4-hydrogen-tiered-xhigh", turn4Contents)).status, 200);
        assert.ok(sess.state.blocks.length >= 1, "Turn 4 must commit fold block");
        assert.equal(sess.metadata.latchedTails, undefined, "folding over anchor must sparsely prune latchedTails");
        assert.equal(
            JSON.stringify(receivedBodies[idxTurn4R1 + 1]!.contents).includes("NEEDLE_M147_EXACT_TEXT"),
            false,
            "Round 2 after fold over anchor must not leak pruned latched tail",
        );
        assert.deepEqual(judgeVerdicts.filter((v) => !v.ok), []);
    } finally {
        _setInvariantJudgeForTest(false);
        if (proxy) await new Promise<void>((resolve) => proxy!.close(() => resolve()));
        await closeSessionStorage();
        _resetSessionsForTest();
        _resetStoreForTest();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        if (prevXdgState === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevXdgState;
        if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = prevXdgData;
        if (prevSessDir === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = prevSessDir;
        rmrf(tmpDir);
    }
});

test("E2E: co-occurring deferred retrieval + nudge (Gemini & Claude), non-covering fold preservation, failure gates, MAX_TOKENS, and image exemption", async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "bili-tail-latch-matrix-"));
    const prevXdgState = process.env.XDG_STATE_HOME;
    const prevXdgData = process.env.XDG_DATA_HOME;
    const prevSessDir = process.env.BILI_SESSIONS_DIR;
    process.env.XDG_STATE_HOME = tmpDir;
    process.env.XDG_DATA_HOME = tmpDir;
    process.env.BILI_SESSIONS_DIR = path.join(tmpDir, "sessions");

    const judgeVerdicts: JudgeVerdict[] = [];
    _setInvariantJudgeForTest(true, (v) => judgeVerdicts.push(v));
    _resetUpstreamCircuitsForTest();

    const receivedBodies: Array<{ contents: GoogleContent[] }> = [];
    let mode:
        | "ok-par-status"
        | "ok-ignore"
        | "ok-fold-early"
        | "ok-after-fold"
        | "503-capacity"
        | "sse-truncated"
        | "max-tokens-leg1"
        | "max-tokens-no-cont"
        | "ok-loop-status-once"
        | "loop-status-forever"
        | "json-stop"
        | "json-malformed" = "ok-ignore";
    let compressRangeHint: { startRef: string; endRef: string } | null = null;
    let promptTok = 380_000;

    const upstream = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { request?: { contents?: GoogleContent[] } };
        receivedBodies.push({ contents: parsed.request?.contents ?? [] });

        if (mode === "503-capacity") {
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({
                error: { code: 503, message: "No capacity available for model", status: "UNAVAILABLE" },
            }));
            return;
        }
        if (mode === "json-stop") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                response: {
                    candidates: [{ content: { role: "model", parts: [{ text: "json-ok" }] }, finishReason: "STOP" }],
                    usageMetadata: { promptTokenCount: promptTok, cachedContentTokenCount: promptTok - 5_000, candidatesTokenCount: 15 },
                },
            }));
            return;
        }
        if (mode === "json-malformed") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                response: {
                    candidates: [{ content: { role: "model", parts: [{ text: "bad-call" }] }, finishReason: "MALFORMED_FUNCTION_CALL" }],
                    usageMetadata: { promptTokenCount: promptTok, cachedContentTokenCount: promptTok - 5_000, candidatesTokenCount: 5 },
                },
            }));
            return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (mode === "ok-par-status") {
            res.write(googleSseFrame({
                candidates: [{
                    content: {
                        role: "model",
                        parts: [
                            { functionCall: { id: "c_stat", name: "acp_status", args: {} }, thoughtSignature: "sig_s" },
                            { functionCall: { id: "c_read_p", name: "read_file", args: { path: "src/mod_16.ts" } } },
                        ],
                    },
                    finishReason: "STOP",
                }],
                usageMetadata: { promptTokenCount: promptTok, cachedContentTokenCount: promptTok - 5_000, candidatesTokenCount: 20 },
            }));
        } else if (mode === "ok-fold-early") {
            mode = "ok-after-fold";
            const r = compressRangeHint!;
            res.write(googleSseFrame({
                candidates: [{
                    content: {
                        role: "model",
                        parts: [{
                            functionCall: {
                                name: "compress",
                                args: { content: `${r.startRef}–${r.endRef} Early reads\nCompressed early src/mod_0.ts through src/mod_4.ts with complete file lists and decisions.` },
                            },
                            thoughtSignature: "sig_early",
                        }],
                    },
                    finishReason: "STOP",
                }],
                usageMetadata: { promptTokenCount: promptTok, cachedContentTokenCount: promptTok - 5_000, candidatesTokenCount: 30 },
            }));
        } else if (mode === "ok-loop-status-once") {
            mode = "ok-ignore";
            res.write(googleSseFrame({
                candidates: [{
                    content: {
                        role: "model",
                        parts: [{ functionCall: { id: "c_leg2_stat", name: "acp_status", args: {} }, thoughtSignature: "sig_leg2" }],
                    },
                    finishReason: "STOP",
                }],
                usageMetadata: { promptTokenCount: promptTok, cachedContentTokenCount: promptTok - 5_000, candidatesTokenCount: 15 },
            }));
        } else if (mode === "loop-status-forever") {
            res.write(googleSseFrame({
                candidates: [{
                    content: {
                        role: "model",
                        parts: [{ functionCall: { id: "c_loop_stat", name: "acp_status", args: {} }, thoughtSignature: "sig_loop" }],
                    },
                    finishReason: "STOP",
                }],
                usageMetadata: { promptTokenCount: promptTok, cachedContentTokenCount: promptTok - 5_000, candidatesTokenCount: 15 },
            }));
        } else if (mode === "max-tokens-leg1") {
            res.write(googleSseFrame({
                candidates: [{
                    content: { role: "model", parts: [{ text: "partial leg 1" }] },
                    finishReason: "MAX_TOKENS",
                }],
                continuationToken: "cont-tail-leg1",
                usageMetadata: { promptTokenCount: promptTok, cachedContentTokenCount: promptTok - 5_000, candidatesTokenCount: 50 },
            }));
        } else if (mode === "max-tokens-no-cont") {
            res.write(googleSseFrame({
                candidates: [{
                    content: { role: "model", parts: [{ text: "partial no-cont output" }] },
                    finishReason: "MAX_TOKENS",
                }],
                usageMetadata: { promptTokenCount: promptTok, cachedContentTokenCount: promptTok - 5_000, candidatesTokenCount: 50 },
            }));
        } else if (mode === "sse-truncated") {
            res.write(googleSseFrame({
                candidates: [{ content: { role: "model", parts: [{ text: "truncated" }] } }],
            }));
        } else {
            res.write(googleSseFrame({
                candidates: [{ content: { role: "model", parts: [{ text: `reply-${mode}` }] }, finishReason: "STOP" }],
                usageMetadata: { promptTokenCount: promptTok, cachedContentTokenCount: promptTok - 5_000, candidatesTokenCount: 15 },
            }));
        }
        res.end();
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const upUrl = `http://127.0.0.1:${upstreamPort}`;
    const kCfg = defaultConfig(1_048_576);
    kCfg.nudge.growthFloor = 2_000;
    kCfg.nudge.tierGrowthTokens = { t1: 2_000 };
    kCfg.nudge.minRoutineUsagePct = 0.30;
    kCfg.nudge.ignoredGrowthBackoffMultiplier = 2;
    const baseOpts = loadOptions({});
    const opts = {
        ...baseOpts,
        host: "127.0.0.1",
        port: 0,
        upstream: upUrl,
        routes: {
            [upUrl]: {
                models: {
                    "gemini-4-hydrogen-tiered-xhigh": { context: 1_048_576, output: 65536 },
                    "claude-opus-5-5-high": { context: 1_048_576, output: 65536 },
                },
            },
        },
        compress: { ...baseOpts.compress, injectTool: true, injectNudge: true, ccr: { enabled: true } },
        modelContextLimit: 1_048_576,
        kernelConfig: kCfg,
        log: false,
        logFile: "off" as const,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    };

    let proxy: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
        _resetSessionsForTest();
        _setStoreForTest(new SessionStore({ enabled: false }));
        proxy = await startServer(opts);
        if (!proxy.listening) await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;

        const baseContents = makeToolLoopContents(16, 2_000);
        const turn2Contents: GoogleContent[] = [
            ...baseContents,
            { role: "model", parts: [{ functionCall: { id: "c_read_p", name: "read_file", args: { path: "src/mod_16.ts" } }, thoughtSignature: "sig_s" }] },
            { role: "user", parts: [{ functionResponse: { id: "c_read_p", name: "read_file", response: { content: "mod16 " + "x".repeat(1_500) } } }] },
        ];
        const turn3Contents: GoogleContent[] = [
            ...turn2Contents,
            { role: "model", parts: [{ text: "continuing" }] },
            { role: "user", parts: [{ text: "next step" }] },
        ];

        // 1. Co-occurring deferred retrieval + T1 nudge across both Gemini and Claude-on-Vertex.
        for (const model of ["gemini-4-hydrogen-tiered-xhigh", "claude-opus-5-5-high"] as const) {
            const convId = model.startsWith("gemini-")
                ? "aaaaaaaa-1111-4222-8333-000000000001"
                : "aaaaaaaa-1111-4222-8333-000000000002";
            mode = "ok-par-status";
            promptTok = 380_000;
            assert.equal((await postV1Sse(proxyPort, upstreamPort, convId, model, baseContents)).status, 200);
            const sess = getSession(convId)!;
            assert.equal(sess.pendingRetrievals.length, 1);
            sess.state.nudge.baselineTokens = 200_000;
            sess.state.nudge.lastNudgeShownTokens = 200_000;
            sess.state.nudge.lastShownByTier = { 1: 200_000 };

            mode = "ok-ignore";
            promptTok = 392_000;
            const idxT2 = receivedBodies.length;
            assert.equal((await postV1Sse(proxyPort, upstreamPort, convId, model, turn2Contents)).status, 200);
            assert.equal(readLatchedTails(sess.metadata).length, 1, `${model}: latchedTails must commit`);
            assert.equal(readLatchedNudges(sess.metadata).length, 1, `${model}: latchedNudges must commit`);

            const tailParts = receivedBodies[idxT2]!.contents[receivedBodies[idxT2]!.contents.length - 1]!.parts;
            if (model.startsWith("gemini-")) {
                assert.ok(tailParts[0]?.text?.includes("[bili · acp_status result]"));
                assert.ok(typeof tailParts[1]?.text === "string" && !tailParts[1]?.text?.includes("[bili · acp_status result]"));
                assert.ok(tailParts[2]?.functionResponse !== undefined);
            } else {
                assert.ok(tailParts[0]?.functionResponse !== undefined);
                assert.ok(tailParts[1]?.text?.includes("[bili · acp_status result]"));
                assert.ok(typeof tailParts[2]?.text === "string" && !tailParts[2]?.text?.includes("[bili · acp_status result]"));
            }

            promptTok = 395_000;
            const idxT3 = receivedBodies.length;
            assert.equal((await postV1Sse(proxyPort, upstreamPort, convId, model, turn3Contents)).status, 200);
            assert.equal(
                JSON.stringify(receivedBodies[idxT3]!.contents.slice(0, receivedBodies[idxT2]!.contents.length)),
                JSON.stringify(receivedBodies[idxT2]!.contents),
                `${model}: Turn 3 prefix with both latched tail and latched nudge must be byte-identical to Turn 2`,
            );
        }

        // 2. Deferred retrieval + same-turn fold NOT covering anchor -> commits latchedTails, skips latchedNudges, byte-identical Turn 3!
        const convFold = "bbbbbbbb-1111-4222-8333-000000000003";
        mode = "ok-par-status";
        promptTok = 380_000;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convFold, "gemini-4-hydrogen-tiered-xhigh", baseContents)).status, 200);
        const sessFold = getSession(convFold)!;
        sessFold.state.nudge.baselineTokens = 200_000;
        sessFold.state.nudge.lastNudgeShownTokens = 200_000;
        sessFold.state.nudge.lastShownByTier = { 1: 200_000 };
        const foldRefs = Object.values(sessFold.state.messageRefs.byRaw);
        compressRangeHint = { startRef: foldRefs[1]!, endRef: foldRefs[8]! };
        mode = "ok-fold-early";
        promptTok = 392_000;
        const idxFoldR1 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convFold, "gemini-4-hydrogen-tiered-xhigh", turn2Contents)).status, 200);
        assert.equal(readLatchedTails(sessFold.metadata).length, 1, "non-covering fold must still commit latchedTails");
        assert.equal(sessFold.metadata.latchedNudges, undefined, "same-turn fold must NOT commit latchedNudges");

        const sentFoldR2 = receivedBodies[idxFoldR1 + 1]!.contents;
        const r2AnchorIdx = sentFoldR2.findIndex((c) => JSON.stringify(c).includes("[bili · acp_status result]"));
        assert.ok(r2AnchorIdx >= 0, "Round 2 refreshFolded must preserve deferred retrieval on anchor");

        mode = "ok-ignore";
        promptTok = 300_000;
        const idxFoldT3 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convFold, "gemini-4-hydrogen-tiered-xhigh", turn3Contents)).status, 200);
        assert.equal(
            JSON.stringify(receivedBodies[idxFoldT3]!.contents.slice(0, r2AnchorIdx + 1)),
            JSON.stringify(sentFoldR2.slice(0, r2AnchorIdx + 1)),
            "Turn 3 prefix up through non-folded anchor must stay byte-identical to Turn 2 Round 2",
        );

        // 3. Failure gates (503 + truncated SSE) do NOT commit latchedTails; MAX_TOKENS leg1 -> leg2 commits on STOP.
        const convGate = "cccccccc-1111-4222-8333-000000000004";
        mode = "ok-par-status";
        promptTok = 20_000;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convGate, "gemini-4-hydrogen-tiered-xhigh", baseContents)).status, 200);
        const sessGate = getSession(convGate)!;

        mode = "503-capacity";
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convGate, "gemini-4-hydrogen-tiered-xhigh", turn2Contents)).status, 503);
        assert.equal(sessGate.metadata.latchedTails, undefined, "503 must not commit latchedTails");
        assert.equal(sessGate.pendingRetrievals.length, 1, "503 must preserve deferredProxy item for retry");

        mode = "sse-truncated";
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convGate, "gemini-4-hydrogen-tiered-xhigh", turn2Contents)).status, 200);
        assert.equal(sessGate.metadata.latchedTails, undefined, "truncated SSE must not commit latchedTails");
        assert.equal(sessGate.pendingRetrievals.length, 1, "200 truncated SSE must roll back deferredProxy item for retry");

        mode = "max-tokens-leg1";
        const idxLeg1 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convGate, "gemini-4-hydrogen-tiered-xhigh", turn2Contents)).status, 200);
        assert.equal(readLatchedTails(sessGate.metadata).length, 1, "MAX_TOKENS leg 1 must commit latchedTails immediately");
        assert.equal(sessGate.transient?.v1ContinuationReplay?.pendingTailLatches, undefined, "committed tail latch clears from replay");

        mode = "ok-ignore";
        assert.equal(
            (await postV1Sse(proxyPort, upstreamPort, convGate, "gemini-4-hydrogen-tiered-xhigh", turn2Contents, { continuationToken: "cont-tail-leg1" })).status,
            200,
        );
        assert.equal(readLatchedTails(sessGate.metadata).length, 1);

        const idxLegNext = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convGate, "gemini-4-hydrogen-tiered-xhigh", turn3Contents)).status, 200);
        assert.equal(
            JSON.stringify(receivedBodies[idxLegNext]!.contents.slice(0, receivedBodies[idxLeg1]!.contents.length)),
            JSON.stringify(receivedBodies[idxLeg1]!.contents),
            "Turn after MAX_TOKENS continuation must stay byte-identical to leg 1 prefix",
        );

        // 4. Inline-media deferred retrieval (acp_read_original_image) must NOT latch into metadata.latchedTails.
        const convImg = "dddddddd-1111-4222-8333-000000000005";
        mode = "ok-ignore";
        promptTok = 20_000;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convImg, "gemini-4-hydrogen-tiered-xhigh", baseContents)).status, 200);
        const sessImg = getSession(convImg)!;
        sessImg.pendingRetrievals.push({
            ref: "acp_deferred_img_1",
            tokens: 50,
            chars: 40,
            queuedAt: Date.now(),
            ccr: false,
            deferredProxy: true,
            injection: {
                id: "acp_deferred_img_1",
                role: "user",
                contentType: "text",
                text: "[bili · acp_read_original_image result]\nrestored image",
                toolName: "acp_read_original_image",
                imageBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
                imageMediaType: "image/png",
            } as BiliMessage,
        });
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convImg, "gemini-4-hydrogen-tiered-xhigh", turn2Contents)).status, 200);
        assert.equal(sessImg.pendingRetrievals.length, 0);
        assert.equal(sessImg.metadata.latchedTails, undefined, "inline-media deferred retrievals must be exempt from latchedTails");

        // 5. MAX_TOKENS Leg 1 (tail + nudge) -> Leg 2 enters refreshFolded (acp_status) without duplicating tail -> commits nudge on Leg 2 STOP.
        const convLeg2Loop = "eeeeeeee-1111-4222-8333-000000000006";
        mode = "ok-par-status";
        promptTok = 380_000;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convLeg2Loop, "gemini-4-hydrogen-tiered-xhigh", baseContents)).status, 200);
        const sessLeg2Loop = getSession(convLeg2Loop)!;
        sessLeg2Loop.state.nudge.baselineTokens = 200_000;
        sessLeg2Loop.state.nudge.lastNudgeShownTokens = 200_000;
        sessLeg2Loop.state.nudge.lastShownByTier = { 1: 200_000 };
        mode = "max-tokens-leg1";
        promptTok = 392_000;
        const idxL2L1 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convLeg2Loop, "gemini-4-hydrogen-tiered-xhigh", turn2Contents)).status, 200);
        assert.equal(readLatchedTails(sessLeg2Loop.metadata).length, 1);
        assert.equal(sessLeg2Loop.metadata.latchedNudges, undefined, "nudge stays uncommitted on MAX_TOKENS leg 1");
        mode = "ok-loop-status-once";
        const idxL2R1 = receivedBodies.length;
        assert.equal(
            (await postV1Sse(proxyPort, upstreamPort, convLeg2Loop, "gemini-4-hydrogen-tiered-xhigh", turn2Contents, { continuationToken: "cont-tail-leg1" })).status,
            200,
        );
        const leg2R2AnchorJson = JSON.stringify(receivedBodies[idxL2R1 + 1]!.contents[receivedBodies[idxL2L1]!.contents.length - 1]);
        assert.equal(leg2R2AnchorJson.split("[bili · acp_status result]").length - 1, 1, "Leg 2 Round 2 must NOT duplicate already-latched tail");
        assert.equal(readLatchedNudges(sessLeg2Loop.metadata).length, 1, "Leg 2 STOP commits pending nudge");
        const idxL2Next = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convLeg2Loop, "gemini-4-hydrogen-tiered-xhigh", turn3Contents)).status, 200);
        assert.equal(
            JSON.stringify(receivedBodies[idxL2Next]!.contents.slice(0, receivedBodies[idxL2L1]!.contents.length)),
            JSON.stringify(receivedBodies[idxL2L1]!.contents),
            "Turn after Leg 2 refreshFolded must stay byte-identical to Leg 1 prefix",
        );

        // 6. MAX_TOKENS WITHOUT continuationToken -> still commits latchedTails so manual "continue" preserves prefix cache.
        const convNoCont = "ffffffff-1111-4222-8333-000000000007";
        mode = "ok-par-status";
        promptTok = 20_000;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convNoCont, "gemini-4-hydrogen-tiered-xhigh", baseContents)).status, 200);
        const sessNoCont = getSession(convNoCont)!;
        mode = "max-tokens-no-cont";
        const idxNoCont2 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convNoCont, "gemini-4-hydrogen-tiered-xhigh", turn2Contents)).status, 200);
        assert.equal(readLatchedTails(sessNoCont.metadata).length, 1, "uncontinued MAX_TOKENS must latch tail");
        assert.equal(sessNoCont.metadata.latchedNudges, undefined, "uncontinued MAX_TOKENS must NOT latch nudge");
        mode = "ok-ignore";
        const idxNoCont3 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convNoCont, "gemini-4-hydrogen-tiered-xhigh", turn3Contents)).status, 200);
        assert.equal(
            JSON.stringify(receivedBodies[idxNoCont3]!.contents.slice(0, receivedBodies[idxNoCont2]!.contents.length)),
            JSON.stringify(receivedBodies[idxNoCont2]!.contents),
            "follow-up user turn after uncontinued MAX_TOKENS must stay byte-identical to Turn 2 tail",
        );

        // 7. !useRewriter (x-bili-zed-lane) path: 200 truncated rolls back pendingRetrievals + ccrDropNotes; STOP commits latchedTails.
        const convZed = "11111111-2222-4333-8444-000000000008";
        mode = "ok-ignore";
        promptTok = 20_000;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convZed, "gemini-4-hydrogen-tiered-xhigh", baseContents)).status, 200);
        const sessZed = getSession(convZed)!;
        sessZed.pendingRetrievals.push({
            ref: "acp_deferred_zed_1",
            tokens: 20,
            chars: 80,
            queuedAt: Date.now(),
            ccr: false,
            deferredProxy: true,
            injection: { id: "acp_deferred_zed_1", role: "user", contentType: "text", text: "[bili · acp_status result]\nzed_tail" },
        });
        sessZed.metadata.ccrDropNotes = [{ id: "zed-note-1", refs: ["m00002"], reason: "upstream HTTP 400", createdAt: Date.now() }];
        mode = "sse-truncated";
        assert.equal(
            (await postV1Sse(proxyPort, upstreamPort, convZed, "gemini-4-hydrogen-tiered-xhigh", turn2Contents, { headers: { "x-bili-zed-lane": "1" } })).status,
            200,
        );
        assert.equal(sessZed.pendingRetrievals.length, 1, "!useRewriter truncated SSE must restore deferred retrieval");
        assert.equal((sessZed.metadata.ccrDropNotes as unknown[]).length, 1, "!useRewriter truncated SSE must restore ccrDropNotes");
        assert.equal(sessZed.metadata.latchedTails, undefined);

        mode = "ok-ignore";
        const idxZed2 = receivedBodies.length;
        assert.equal(
            (await postV1Sse(proxyPort, upstreamPort, convZed, "gemini-4-hydrogen-tiered-xhigh", turn2Contents, { headers: { "x-bili-zed-lane": "1" } })).status,
            200,
        );
        assert.equal(sessZed.pendingRetrievals.length, 0);
        assert.equal(sessZed.metadata.ccrDropNotes, undefined);
        assert.equal(readLatchedTails(sessZed.metadata).length, 2, "!useRewriter clean STOP must commit both deferred retrieval and drop note into latchedTails");
        const idxZed3 = receivedBodies.length;
        assert.equal(
            (await postV1Sse(proxyPort, upstreamPort, convZed, "gemini-4-hydrogen-tiered-xhigh", turn3Contents, { headers: { "x-bili-zed-lane": "1" } })).status,
            200,
        );
        assert.equal(
            JSON.stringify(receivedBodies[idxZed3]!.contents.slice(0, receivedBodies[idxZed2]!.contents.length)),
            JSON.stringify(receivedBodies[idxZed2]!.contents),
            "!useRewriter Turn 3 prefix must stay byte-identical to Turn 2",
        );

        // 8. Non-stream Google JSON path + rewriteGoogleJsonResponseAsync(!converted) concurrency safety.
        const convJson = "22222222-3333-4444-8555-000000000009";
        mode = "json-stop";
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convJson, "gemini-4-hydrogen-tiered-xhigh", baseContents, { stream: false })).status, 200);
        const sessJson = getSession(convJson)!;
        sessJson.pendingRetrievals.push({
            ref: "acp_deferred_json_1",
            tokens: 20,
            chars: 80,
            queuedAt: Date.now(),
            ccr: false,
            deferredProxy: true,
            injection: { id: "acp_deferred_json_1", role: "user", contentType: "text", text: "[bili · acp_status result]\njson_tail" },
        });
        sessJson.metadata.ccrDropNotes = [{ id: "json-note-1", refs: ["m00005"], reason: "earlier error", createdAt: Date.now() }];
        mode = "json-malformed";
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convJson, "gemini-4-hydrogen-tiered-xhigh", turn2Contents, { stream: false })).status, 200);
        assert.equal(sessJson.pendingRetrievals.length, 1, "non-stream MALFORMED_FUNCTION_CALL must roll back pendingRetrievals");
        assert.equal((sessJson.metadata.ccrDropNotes as unknown[]).length, 1, "non-stream MALFORMED_FUNCTION_CALL must roll back ccrDropNotes");
        assert.equal(sessJson.metadata.latchedTails, undefined);

        mode = "json-stop";
        const idxJson2 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convJson, "gemini-4-hydrogen-tiered-xhigh", turn2Contents, { stream: false })).status, 200);
        assert.equal(readLatchedTails(sessJson.metadata).length, 2, "non-stream STOP must commit latchedTails");
        const idxJson3 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convJson, "gemini-4-hydrogen-tiered-xhigh", turn3Contents, { stream: false })).status, 200);
        assert.equal(
            JSON.stringify(receivedBodies[idxJson3]!.contents.slice(0, receivedBodies[idxJson2]!.contents.length)),
            JSON.stringify(receivedBodies[idxJson2]!.contents),
            "non-stream Turn 3 prefix must stay byte-identical to Turn 2",
        );

        sessJson.pendingRetrievals.push({
            ref: "acp_deferred_concurrent",
            tokens: 10,
            chars: 40,
            queuedAt: Date.now(),
            ccr: false,
            deferredProxy: true,
            injection: { id: "acp_deferred_concurrent", role: "user", contentType: "text", text: "concurrent item" },
        });
        await rewriteGoogleJsonResponseAsync(
            { candidates: [{ content: { role: "model", parts: [{ text: "plain reply" }] }, finishReason: "STOP" }] },
            { core: createCore({}), config: kCfg, messages: [], session: sessJson, log: () => {}, absorbViewMode: "inline-summary" },
        );
        assert.equal(sessJson.pendingRetrievals.length, 1, "!converted JSON response must preserve concurrent pendingRetrievals");

        // 9. MAX_LOOP_ROUNDS (onTurnDelivered) commits latchedTails without committing latchedNudges.
        const convLoopMax = "33333333-4444-4555-8666-000000000010";
        mode = "ok-par-status";
        promptTok = 380_000;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convLoopMax, "gemini-4-hydrogen-tiered-xhigh", baseContents)).status, 200);
        const sessLoopMax = getSession(convLoopMax)!;
        sessLoopMax.state.nudge.baselineTokens = 200_000;
        sessLoopMax.state.nudge.lastNudgeShownTokens = 200_000;
        sessLoopMax.state.nudge.lastShownByTier = { 1: 200_000 };
        mode = "loop-status-forever";
        promptTok = 392_000;
        const idxLoopMax2 = receivedBodies.length;
        const loopMaxRes = await postV1Sse(proxyPort, upstreamPort, convLoopMax, "gemini-4-hydrogen-tiered-xhigh", turn2Contents);
        assert.equal(loopMaxRes.status, 200);
        assert.equal(readLatchedTails(sessLoopMax.metadata).length, 1, "MAX_LOOP_ROUNDS must commit latchedTails");
        assert.equal(sessLoopMax.metadata.latchedNudges, undefined, "MAX_LOOP_ROUNDS must NOT commit latchedNudges");
        mode = "ok-ignore";
        const idxLoopMax3 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convLoopMax, "gemini-4-hydrogen-tiered-xhigh", turn3Contents)).status, 200);
        const loopMaxTurn2AnchorParts = receivedBodies[idxLoopMax3]!.contents[receivedBodies[idxLoopMax2]!.contents.length - 1]!.parts.map((p) => p.text ?? "");
        assert.ok(
            loopMaxTurn2AnchorParts.some((t) => t.includes("[bili · acp_status result]")),
            "Turn after MAX_LOOP_ROUNDS must still replay deferred tail on Turn 2 anchor",
        );
        assert.equal(
            loopMaxTurn2AnchorParts.some((t) => t.includes("efficiency nudge")),
            false,
            "Turn after MAX_LOOP_ROUNDS must NOT replay uncommitted nudge on Turn 2 anchor",
        );

        // 10. Multi-item co-occurrence (2 pendingRetrievals + ccrDropNotes + nudge): truncated rolls all back; STOP preserves exact tail-before-nudge order.
        const convMulti = "44444444-5555-4666-8777-000000000011";
        mode = "ok-ignore";
        promptTok = 380_000;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convMulti, "gemini-4-hydrogen-tiered-xhigh", baseContents)).status, 200);
        const sessMulti = getSession(convMulti)!;
        sessMulti.pendingRetrievals.push(
            { ref: "acp_deferred_m1", tokens: 15, chars: 60, queuedAt: Date.now(), ccr: false, deferredProxy: true, injection: { id: "acp_deferred_m1", role: "user", contentType: "text", text: "[bili · acp_status result]\nMULTI_TAIL_1" } },
            { ref: "acp_deferred_m2", tokens: 15, chars: 60, queuedAt: Date.now(), ccr: false, deferredProxy: true, injection: { id: "acp_deferred_m2", role: "user", contentType: "text", text: "[bili · search_context result]\nMULTI_TAIL_2" } },
        );
        sessMulti.metadata.ccrDropNotes = [{ id: "multi-note-1", refs: ["m00009"], reason: "proxy restarted", createdAt: Date.now() }];
        mode = "sse-truncated";
        promptTok = 392_000;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convMulti, "gemini-4-hydrogen-tiered-xhigh", turn2Contents)).status, 200);
        assert.equal(sessMulti.pendingRetrievals.length, 2, "truncated SSE must restore both deferred items");
        assert.equal((sessMulti.metadata.ccrDropNotes as unknown[]).length, 1, "truncated SSE must restore drop notes");
        assert.equal(sessMulti.metadata.latchedTails, undefined);

        mode = "ok-ignore";
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convMulti, "gemini-4-hydrogen-tiered-xhigh", turn2Contents)).status, 200);
        const latchedMulti1 = readLatchedTails(sessMulti.metadata);
        assert.equal(latchedMulti1.length, 2, "2 same-turn text deferred items must merge into 1 latch + 1 drop note after retry");
        assert.ok(
            latchedMulti1[0]!.text.includes("MULTI_TAIL_1") &&
            latchedMulti1[0]!.text.includes("MULTI_TAIL_2") &&
            latchedMulti1[0]!.text.indexOf("MULTI_TAIL_1") < latchedMulti1[0]!.text.indexOf("MULTI_TAIL_2"),
            `expected merged deferred tail preserving order, got: ${latchedMulti1[0]?.text}`,
        );

        // Co-occurring multi tails + drop note + armed T1 nudge on Turn 3 -> exact order + byte-identical Turn 4.
        sessMulti.state.nudge.baselineTokens = 200_000;
        sessMulti.state.nudge.lastNudgeShownTokens = 200_000;
        sessMulti.state.nudge.lastShownByTier = { 1: 200_000 };
        sessMulti.pendingRetrievals.push(
            { ref: "acp_deferred_m3", tokens: 15, chars: 60, queuedAt: Date.now(), ccr: false, deferredProxy: true, injection: { id: "acp_deferred_m3", role: "user", contentType: "text", text: "[bili · acp_status result]\nMULTI_TAIL_3" } },
            { ref: "acp_deferred_m4", tokens: 15, chars: 60, queuedAt: Date.now(), ccr: false, deferredProxy: true, injection: { id: "acp_deferred_m4", role: "user", contentType: "text", text: "[bili · search_context result]\nMULTI_TAIL_4" } },
        );
        sessMulti.metadata.ccrDropNotes = [{ id: "multi-note-2", refs: ["m00010"], reason: "upstream HTTP 400", createdAt: Date.now() }];
        const idxMulti3 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convMulti, "gemini-4-hydrogen-tiered-xhigh", turn3Contents)).status, 200);
        assert.equal(readLatchedTails(sessMulti.metadata).length, 4);
        assert.equal(readLatchedNudges(sessMulti.metadata).length, 1);
        const multiTailParts = receivedBodies[idxMulti3]!.contents[receivedBodies[idxMulti3]!.contents.length - 1]!.parts.map((p) => p.text ?? "");
        const iM = multiTailParts.findIndex((t) => t.includes("MULTI_TAIL_3") && t.includes("MULTI_TAIL_4"));
        const iNote = multiTailParts.findIndex((t) => t.includes("m00010"));
        const iNudge = multiTailParts.findIndex((t) => t.includes("efficiency nudge"));
        assert.ok(
            iM >= 0 &&
            multiTailParts[iM]!.indexOf("MULTI_TAIL_3") < multiTailParts[iM]!.indexOf("MULTI_TAIL_4") &&
            iM < iNote &&
            iNote < iNudge,
            `unexpected multi-tail order: ${JSON.stringify(multiTailParts)}`,
        );

        const turn4Contents: GoogleContent[] = [
            ...turn3Contents,
            { role: "model", parts: [{ text: "reply-4" }] },
            { role: "user", parts: [{ text: "step 4" }] },
        ];
        const idxMulti4 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convMulti, "gemini-4-hydrogen-tiered-xhigh", turn4Contents)).status, 200);
        assert.equal(
            JSON.stringify(receivedBodies[idxMulti4]!.contents.slice(0, receivedBodies[idxMulti3]!.contents.length)),
            JSON.stringify(receivedBodies[idxMulti3]!.contents),
            "Turn 4 with multi tails + drop note + nudge must stay byte-identical to Turn 3",
        );

        // 11. resetSessionCompression clears latchedNudges, latchedTails, and v1ContinuationReplay.
        resetSessionCompression(sessMulti);
        assert.equal(sessMulti.metadata.latchedTails, undefined);
        assert.equal(sessMulti.metadata.latchedNudges, undefined);
        assert.equal(sessMulti.transient?.v1ContinuationReplay, undefined);

        dropRetrievals(sessMulti, [], "noop");

        assert.deepEqual(judgeVerdicts.filter((v) => !v.ok), []);
    } finally {
        _setInvariantJudgeForTest(false);
        if (proxy) await new Promise<void>((resolve) => proxy!.close(() => resolve()));
        await closeSessionStorage();
        _resetSessionsForTest();
        _resetStoreForTest();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        if (prevXdgState === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevXdgState;
        if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = prevXdgData;
        if (prevSessDir === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = prevSessDir;
        rmrf(tmpDir);
    }
});

test("E2E: compressAudit.redactSecrets (with ingestClean off) redacts deferred tails on wire and latchedTails byte-identically", async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "bili-tail-redact-"));
    const prevXdgState = process.env.XDG_STATE_HOME;
    const prevXdgData = process.env.XDG_DATA_HOME;
    const prevSessDir = process.env.BILI_SESSIONS_DIR;
    process.env.XDG_STATE_HOME = tmpDir;
    process.env.XDG_DATA_HOME = tmpDir;
    process.env.BILI_SESSIONS_DIR = path.join(tmpDir, "sessions");
    _resetUpstreamCircuitsForTest();

    const receivedBodies: Array<{ contents: GoogleContent[] }> = [];
    const upstream = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { request?: { contents?: GoogleContent[] } };
        receivedBodies.push({ contents: parsed.request?.contents ?? [] });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(googleSseFrame({
            candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 25_000, cachedContentTokenCount: 20_000, candidatesTokenCount: 10 },
        }));
        res.end();
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const upUrl = `http://127.0.0.1:${upstreamPort}`;
    const baseOpts = loadOptions({});
    const opts = {
        ...baseOpts,
        host: "127.0.0.1",
        port: 0,
        upstream: upUrl,
        routes: { [upUrl]: { models: { "gemini-4-hydrogen-tiered-xhigh": { context: 1_048_576, output: 65536 } } } },
        compress: {
            ...baseOpts.compress,
            injectTool: true,
            injectNudge: false,
            ccr: { enabled: true },
            ingestClean: { enabled: false, redactSecrets: false },
            compressAudit: { enabled: true, mode: "warn" as const, dateGrounding: false, redactSecrets: true },
        },
        modelContextLimit: 1_048_576,
        log: false,
        logFile: "off" as const,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    };

    let proxy: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
        _resetSessionsForTest();
        _setStoreForTest(new SessionStore({ enabled: false }));
        proxy = await startServer(opts);
        if (!proxy.listening) await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;

        const convId = "55555555-6666-4777-8888-000000000012";
        const baseContents = makeToolLoopContents(4, 200);
        const turn2Contents: GoogleContent[] = [
            ...baseContents,
            { role: "model", parts: [{ functionCall: { id: "c_read_p", name: "read_file", args: { path: "src/mod_4.ts" } }, thoughtSignature: "sig_s" }] },
            { role: "user", parts: [{ functionResponse: { id: "c_read_p", name: "read_file", response: { content: "ok" } } }] },
        ];
        const turn3Contents: GoogleContent[] = [
            ...turn2Contents,
            { role: "model", parts: [{ text: "next" }] },
            { role: "user", parts: [{ text: "done" }] },
        ];

        assert.equal((await postV1Sse(proxyPort, upstreamPort, convId, "gemini-4-hydrogen-tiered-xhigh", baseContents)).status, 200);
        const sess = getSession(convId)!;
        const rawSecret = "sk-proj-TestRealSecretKey1234567890abcd";
        sess.pendingRetrievals.push({
            ref: "acp_deferred_sec_1",
            tokens: 20,
            chars: 80,
            queuedAt: Date.now(),
            ccr: false,
            deferredProxy: true,
            injection: {
                id: "acp_deferred_sec_1",
                role: "user",
                contentType: "text",
                text: `[bili · search_context result]\ntoken=${rawSecret}`,
            },
        });

        assert.equal((await postV1Sse(proxyPort, upstreamPort, convId, "gemini-4-hydrogen-tiered-xhigh", turn2Contents)).status, 200);
        const wire2 = JSON.stringify(receivedBodies[1]!.contents);
        assert.equal(wire2.includes(rawSecret), false, "raw secret must be redacted on Turn 2 wire");
        assert.ok(wire2.includes("[REDACTED:openai_key"), "Turn 2 wire must show deterministic redaction tag");
        const latched = readLatchedTails(sess.metadata);
        assert.equal(latched.length, 1);
        assert.equal(latched[0]!.text.includes(rawSecret), false, "raw secret must NOT persist in metadata.latchedTails");
        assert.ok(latched[0]!.text.includes("[REDACTED:openai_key"));

        assert.equal((await postV1Sse(proxyPort, upstreamPort, convId, "gemini-4-hydrogen-tiered-xhigh", turn3Contents)).status, 200);
        assert.equal(
            JSON.stringify(receivedBodies[2]!.contents.slice(0, receivedBodies[1]!.contents.length)),
            JSON.stringify(receivedBodies[1]!.contents),
            "Turn 3 with redacted latchedTails must stay byte-identical to Turn 2",
        );
    } finally {
        if (proxy) await new Promise<void>((resolve) => proxy!.close(() => resolve()));
        await closeSessionStorage();
        _resetSessionsForTest();
        _resetStoreForTest();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        if (prevXdgState === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevXdgState;
        if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = prevXdgData;
        if (prevSessDir === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = prevSessDir;
        rmrf(tmpDir);
    }
});

test("E2E: !receiptable early exit (visibilityMarkers: false) settles onTurnDelivered without rolling back tails", async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "bili-tail-nonreceiptable-"));
    const prevXdgState = process.env.XDG_STATE_HOME;
    const prevXdgData = process.env.XDG_DATA_HOME;
    const prevSessDir = process.env.BILI_SESSIONS_DIR;
    process.env.XDG_STATE_HOME = tmpDir;
    process.env.XDG_DATA_HOME = tmpDir;
    process.env.BILI_SESSIONS_DIR = path.join(tmpDir, "sessions");
    _resetUpstreamCircuitsForTest();

    const receivedBodies: Array<{ contents: GoogleContent[] }> = [];
    let failCompressNext = false;
    const upstream = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { request?: { contents?: GoogleContent[] } };
        receivedBodies.push({ contents: parsed.request?.contents ?? [] });
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (failCompressNext) {
            failCompressNext = false;
            res.write(googleSseFrame({
                candidates: [{
                    content: {
                        role: "model",
                        parts: [{
                            functionCall: {
                                id: "c_bad_cmp",
                                name: "compress",
                                args: { content: "m00099–m00100 Bad range\nInvalid range should trigger !receiptable early return." },
                            },
                            thoughtSignature: "sig_bad_cmp",
                        }],
                    },
                    finishReason: "STOP",
                }],
                usageMetadata: { promptTokenCount: 25_000, cachedContentTokenCount: 20_000, candidatesTokenCount: 20 },
            }));
        } else {
            res.write(googleSseFrame({
                candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
                usageMetadata: { promptTokenCount: 25_000, cachedContentTokenCount: 20_000, candidatesTokenCount: 10 },
            }));
        }
        res.end();
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const upUrl = `http://127.0.0.1:${upstreamPort}`;
    const baseOpts = loadOptions({});
    const opts = {
        ...baseOpts,
        host: "127.0.0.1",
        port: 0,
        upstream: upUrl,
        routes: { [upUrl]: { models: { "gemini-4-hydrogen-tiered-xhigh": { context: 1_048_576, output: 65536 } } } },
        compress: {
            ...baseOpts.compress,
            injectTool: true,
            injectNudge: false,
            visibilityMarkers: false,
            ccr: { enabled: true },
        },
        modelContextLimit: 1_048_576,
        log: false,
        logFile: "off" as const,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    };

    let proxy: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
        _resetSessionsForTest();
        _setStoreForTest(new SessionStore({ enabled: false }));
        proxy = await startServer(opts);
        if (!proxy.listening) await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;

        const convId = "66666666-7777-4888-8999-000000000013";
        const baseContents = makeToolLoopContents(4, 200);
        const turn2Contents: GoogleContent[] = [
            ...baseContents,
            { role: "model", parts: [{ functionCall: { id: "c_read_nr", name: "read_file", args: { path: "src/mod_4.ts" } }, thoughtSignature: "sig_nr" }] },
            { role: "user", parts: [{ functionResponse: { id: "c_read_nr", name: "read_file", response: { content: "ok" } } }] },
        ];
        const turn3Contents: GoogleContent[] = [
            ...turn2Contents,
            { role: "model", parts: [{ text: "retry without compress" }] },
            { role: "user", parts: [{ text: "continue" }] },
        ];

        assert.equal((await postV1Sse(proxyPort, upstreamPort, convId, "gemini-4-hydrogen-tiered-xhigh", baseContents)).status, 200);
        const sess = getSession(convId)!;
        sess.pendingRetrievals.push({
            ref: "acp_deferred_vis_1",
            tokens: 20,
            chars: 80,
            queuedAt: Date.now(),
            ccr: false,
            deferredProxy: true,
            injection: {
                id: "acp_deferred_vis_1",
                role: "user",
                contentType: "text",
                text: "[bili · acp_status result]\nvis_tail_1",
            },
        });
        sess.metadata.ccrDropNotes = [{ id: "vis-note-1", refs: ["m00001"], reason: "earlier error", createdAt: Date.now() }];

        failCompressNext = true;
        const reqsBeforeT2 = receivedBodies.length;
        const t2Res = await postV1Sse(proxyPort, upstreamPort, convId, "gemini-4-hydrogen-tiered-xhigh", turn2Contents);
        assert.equal(t2Res.status, 200);
        assert.equal(receivedBodies.length - reqsBeforeT2, 1, "!receiptable must exit without issuing a Round 2 re-request");
        assert.equal(sess.pendingRetrievals.length, 0, "!receiptable delivery must NOT roll back delivered pendingRetrievals");
        assert.equal(sess.metadata.ccrDropNotes, undefined, "!receiptable delivery must NOT roll back delivered ccrDropNotes");
        assert.equal(readLatchedTails(sess.metadata).length, 2, "!receiptable delivery must commit latchedTails");

        const idxT2 = reqsBeforeT2;
        const idxT3 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convId, "gemini-4-hydrogen-tiered-xhigh", turn3Contents)).status, 200);
        assert.equal(
            JSON.stringify(receivedBodies[idxT3]!.contents.slice(0, receivedBodies[idxT2]!.contents.length)),
            JSON.stringify(receivedBodies[idxT2]!.contents),
            "Turn 3 after !receiptable early exit must preserve Turn 2 prefix byte-identically",
        );
        const t3NewTail = JSON.stringify(receivedBodies[idxT3]!.contents[receivedBodies[idxT3]!.contents.length - 1]);
        assert.equal(t3NewTail.includes("[bili · acp_status result]"), false, "Turn 3 new tail must not duplicate deferred tail");
        assert.equal(t3NewTail.includes("vis-note-1"), false, "Turn 3 new tail must not duplicate drop note");
    } finally {
        if (proxy) await new Promise<void>((resolve) => proxy!.close(() => resolve()));
        await closeSessionStorage();
        _resetSessionsForTest();
        _resetStoreForTest();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        if (prevXdgState === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevXdgState;
        if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = prevXdgData;
        if (prevSessDir === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = prevSessDir;
        rmrf(tmpDir);
    }
});

test("E2E: Google sidePassthrough during MAX_TOKENS Leg 1 -> Leg 2 does not clobber pendingNudgeLatch", async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "bili-side-passthrough-cont-"));
    const prevXdgState = process.env.XDG_STATE_HOME;
    const prevXdgData = process.env.XDG_DATA_HOME;
    const prevSessDir = process.env.BILI_SESSIONS_DIR;
    process.env.XDG_STATE_HOME = tmpDir;
    process.env.XDG_DATA_HOME = tmpDir;
    process.env.BILI_SESSIONS_DIR = path.join(tmpDir, "sessions");
    _resetUpstreamCircuitsForTest();

    const receivedBodies: Array<{ contents: GoogleContent[]; tools?: unknown[] }> = [];
    let upstreamMode: "ok" | "max-tokens-leg1" = "ok";
    let promptTok = 380_000;
    const upstream = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            request?: { contents?: GoogleContent[]; tools?: unknown[] };
        };
        receivedBodies.push({ contents: parsed.request?.contents ?? [], tools: parsed.request?.tools });
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (upstreamMode === "max-tokens-leg1") {
            upstreamMode = "ok";
            res.write(googleSseFrame({
                candidates: [{ content: { role: "model", parts: [{ text: "cut at MAX_TOKENS" }] }, finishReason: "MAX_TOKENS" }],
                continuationToken: "cont-side-leg1",
                usageMetadata: { promptTokenCount: promptTok, cachedContentTokenCount: promptTok - 5_000, candidatesTokenCount: 50 },
            }));
        } else {
            res.write(googleSseFrame({
                candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
                usageMetadata: { promptTokenCount: promptTok, cachedContentTokenCount: promptTok - 5_000, candidatesTokenCount: 15 },
            }));
        }
        res.end();
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const upUrl = `http://127.0.0.1:${upstreamPort}`;
    const kCfg = defaultConfig(1_048_576);
    kCfg.nudge.growthFloor = 2_000;
    kCfg.nudge.tierGrowthTokens = { t1: 2_000 };
    kCfg.nudge.minRoutineUsagePct = 0.30;
    kCfg.nudge.ignoredGrowthBackoffMultiplier = 2;
    const baseOpts = loadOptions({});
    const opts = {
        ...baseOpts,
        host: "127.0.0.1",
        port: 0,
        upstream: upUrl,
        routes: { [upUrl]: { models: { "gemini-4-hydrogen-tiered-xhigh": { context: 1_048_576, output: 65536 } } } },
        compress: { ...baseOpts.compress, injectTool: true, injectNudge: true, ccr: { enabled: true } },
        modelContextLimit: 1_048_576,
        kernelConfig: kCfg,
        log: false,
        logFile: "off" as const,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    };

    let proxy: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
        _resetSessionsForTest();
        _setStoreForTest(new SessionStore({ enabled: false }));
        proxy = await startServer(opts);
        if (!proxy.listening) await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;

        const convId = "77777777-8888-4999-8aaa-000000000014";
        const baseContents = makeToolLoopContents(16, 2_000);
        const turn2Contents: GoogleContent[] = [
            ...baseContents,
            { role: "model", parts: [{ functionCall: { id: "c_read_sp", name: "read_file", args: { path: "src/mod_16.ts" } }, thoughtSignature: "sig_sp" }] },
            { role: "user", parts: [{ functionResponse: { id: "c_read_sp", name: "read_file", response: { content: "ok" } } }] },
        ];
        const turn3Contents: GoogleContent[] = [
            ...turn2Contents,
            { role: "model", parts: [{ text: "ok" }] },
            { role: "user", parts: [{ text: "step 3" }] },
        ];

        assert.equal((await postV1Sse(proxyPort, upstreamPort, convId, "gemini-4-hydrogen-tiered-xhigh", baseContents)).status, 200);
        const sess = getSession(convId)!;
        sess.state.nudge.baselineTokens = 200_000;
        sess.state.nudge.lastNudgeShownTokens = 200_000;
        sess.state.nudge.lastShownByTier = { 1: 200_000 };

        upstreamMode = "max-tokens-leg1";
        promptTok = 392_000;
        const idxLeg1 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convId, "gemini-4-hydrogen-tiered-xhigh", turn2Contents)).status, 200);
        assert.equal(sess.metadata.latchedNudges, undefined, "Leg 1 MAX_TOKENS must defer nudge commit");
        const leg1ReplayNudge = sess.transient?.v1ContinuationReplay?.pendingNudgeLatch;
        assert.ok(leg1ReplayNudge, "Leg 1 MAX_TOKENS must stage pendingNudgeLatch in v1ContinuationReplay");

        // Interleaved sidePassthrough request on the SAME session (toolless + maxOutputTokens: 128).
        const idxSide = receivedBodies.length;
        assert.equal(
            (await postV1Sse(
                proxyPort,
                upstreamPort,
                convId,
                "gemini-4-hydrogen-tiered-xhigh",
                [{ role: "user", parts: [{ text: "Summarize this chat in 5 words." }] }],
                { omitTools: true, generationConfig: { maxOutputTokens: 128 } },
            )).status,
            200,
        );
        assert.equal(receivedBodies[idxSide]!.tools, undefined, "sidePassthrough must bypass compress tool injection");
        assert.deepEqual(
            sess.transient?.v1ContinuationReplay?.pendingNudgeLatch,
            leg1ReplayNudge,
            "sidePassthrough STOP must NOT wipe v1ContinuationReplay.pendingNudgeLatch",
        );
        assert.equal(sess.metadata.latchedNudges, undefined);

        // Leg 2 arrives -> replays Leg 1 + finishes with STOP -> commits pendingNudgeLatch!
        assert.equal(
            (await postV1Sse(proxyPort, upstreamPort, convId, "gemini-4-hydrogen-tiered-xhigh", turn2Contents, { continuationToken: "cont-side-leg1" })).status,
            200,
        );
        assert.equal(readLatchedNudges(sess.metadata).length, 1, "Leg 2 STOP after sidePassthrough must commit latchedNudges");
        assert.equal(sess.transient?.v1ContinuationReplay?.pendingNudgeLatch, undefined);

        const idxT3 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convId, "gemini-4-hydrogen-tiered-xhigh", turn3Contents)).status, 200);
        assert.equal(
            JSON.stringify(receivedBodies[idxT3]!.contents.slice(0, receivedBodies[idxLeg1]!.contents.length)),
            JSON.stringify(receivedBodies[idxLeg1]!.contents),
            "Turn 3 after sidePassthrough + Leg 2 continuation must stay byte-identical to Leg 1 prefix",
        );
    } finally {
        if (proxy) await new Promise<void>((resolve) => proxy!.close(() => resolve()));
        await closeSessionStorage();
        _resetSessionsForTest();
        _resetStoreForTest();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        if (prevXdgState === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevXdgState;
        if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = prevXdgData;
        if (prevSessDir === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = prevSessDir;
        rmrf(tmpDir);
    }
});

test("deferred retrieval merge: 6 text items consume 1 latch slot with byte-identical replay, mixed text+image keeps order, and cap overflow warns", async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "bili-tail-merge-cap-"));
    const prevXdgState = process.env.XDG_STATE_HOME;
    const prevXdgData = process.env.XDG_DATA_HOME;
    const prevSessDir = process.env.BILI_SESSIONS_DIR;
    process.env.XDG_STATE_HOME = tmpDir;
    process.env.XDG_DATA_HOME = tmpDir;
    process.env.BILI_SESSIONS_DIR = path.join(tmpDir, "sessions");
    _resetUpstreamCircuitsForTest();

    const receivedBodies: Array<{ contents: GoogleContent[] }> = [];
    const upstream = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { request?: { contents?: GoogleContent[] } };
        receivedBodies.push({ contents: parsed.request?.contents ?? [] });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(googleSseFrame({
            candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 25_000, cachedContentTokenCount: 20_000, candidatesTokenCount: 10 },
        }));
        res.end();
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const upUrl = `http://127.0.0.1:${upstreamPort}`;
    const baseOpts = loadOptions({});
    const opts = {
        ...baseOpts,
        host: "127.0.0.1",
        port: 0,
        upstream: upUrl,
        routes: { [upUrl]: { models: { "gemini-4-hydrogen-tiered-xhigh": { context: 1_048_576, output: 65536 } } } },
        compress: { ...baseOpts.compress, injectTool: true, injectNudge: false, ccr: { enabled: true } },
        modelContextLimit: 1_048_576,
        log: false,
        logFile: "off" as const,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    };

    const warnLogs: string[] = [];
    let proxy: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
        _resetSessionsForTest();
        _setStoreForTest(new SessionStore({ enabled: false }));
        proxy = await startServer(opts);
        if (!proxy.listening) await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;

        // 1. Six same-turn pure-text deferred retrievals merge into 1 latchedTails slot & replay byte-identically.
        const convMerge = "88888888-1111-4222-8333-000000000015";
        const baseContents = makeToolLoopContents(4, 200);
        const turn2Contents: GoogleContent[] = [
            ...baseContents,
            { role: "model", parts: [{ functionCall: { id: "c_read_p", name: "read_file", args: { path: "src/mod_4.ts" } }, thoughtSignature: "sig_s" }] },
            { role: "user", parts: [{ functionResponse: { id: "c_read_p", name: "read_file", response: { content: "ok" } } }] },
        ];
        const turn3Contents: GoogleContent[] = [
            ...turn2Contents,
            { role: "model", parts: [{ text: "reply-2" }] },
            { role: "user", parts: [{ text: "step 3" }] },
        ];

        assert.equal((await postV1Sse(proxyPort, upstreamPort, convMerge, "gemini-4-hydrogen-tiered-xhigh", baseContents)).status, 200);
        const sessMerge = getSession(convMerge)!;
        for (let i = 0; i < 6; i++) {
            sessMerge.pendingRetrievals.push({
                ref: `acp_deferred_batch_${i}`,
                tokens: 15,
                chars: 50,
                queuedAt: Date.now() + i,
                ccr: false,
                deferredProxy: true,
                injection: {
                    id: `acp_deferred_batch_${i}`,
                    role: "user",
                    contentType: "text",
                    text: `[bili · acp_retrieve result]\nBATCH_ITEM_${i}`,
                    toolName: "acp_retrieve",
                },
            });
        }
        const idxMerge2 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convMerge, "gemini-4-hydrogen-tiered-xhigh", turn2Contents)).status, 200);
        const latchedMerge = readLatchedTails(sessMerge.metadata);
        assert.equal(latchedMerge.length, 1, "6 same-turn pure-text deferred retrievals must merge into 1 latch slot");
        let lastPos = -1;
        for (let i = 0; i < 6; i++) {
            const pos = latchedMerge[0]!.text.indexOf(`BATCH_ITEM_${i}`);
            assert.ok(pos > lastPos, `BATCH_ITEM_${i} out of order in merged latch`);
            lastPos = pos;
        }
        const idxMerge3 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convMerge, "gemini-4-hydrogen-tiered-xhigh", turn3Contents)).status, 200);
        assert.equal(
            JSON.stringify(receivedBodies[idxMerge3]!.contents.slice(0, receivedBodies[idxMerge2]!.contents.length)),
            JSON.stringify(receivedBodies[idxMerge2]!.contents),
            "Turn 3 prefix after merged 6-item tail must stay byte-identical to Turn 2",
        );

        // 2. Direct prepareGoogle check: 6 text items -> 1 pendingTailLatches & 1 attachedTailMessages; mixed text+image+text preserves order and exempts image.
        const core = createCore({});
        const kCfg = defaultConfig(1_048_576);
        const prepSess = createSession("prep-merge-mixed");
        prepSess.metadata.effectiveContextLimit = 1_048_576;
        const plainReqBody = {
            contents: [{ role: "user", parts: [{ text: "plain user turn" }] }],
            systemInstruction: { parts: [{ text: "sys" }] },
        };
        for (let i = 0; i < 6; i++) {
            prepSess.pendingRetrievals.push({
                ref: `r_${i}`,
                tokens: 10,
                chars: 30,
                queuedAt: Date.now() + i,
                ccr: false,
                deferredProxy: true,
                injection: { id: `r_${i}`, role: "user", contentType: "text", text: `TEXT_${i}`, toolName: "acp_retrieve" },
            });
        }
        const prepMerged = await prepareGoogle(
            plainReqBody,
            opts,
            core,
            kCfg,
            defaultPrompts,
            {},
            () => {},
            prepSess,
            false,
            1_048_576,
            "gemini-4-hydrogen-tiered-xhigh",
            true,
            false,
            upUrl,
            fakeReq(),
        );
        assert.equal(prepMerged.pendingTailLatches?.length, 1);
        assert.equal(prepMerged.attachedTailMessages?.length, 1);
        assert.equal(prepMerged.pendingTailLatches?.[0]?.text, ["TEXT_0", "TEXT_1", "TEXT_2", "TEXT_3", "TEXT_4", "TEXT_5"].join("\n\n"));

        const mixedSess = createSession("prep-merge-with-img");
        mixedSess.metadata.effectiveContextLimit = 1_048_576;
        const mixedNow = Date.now();
        mixedSess.pendingRetrievals.push(
            { ref: "m_t1", tokens: 10, chars: 20, queuedAt: mixedNow + 1, ccr: false, deferredProxy: true, injection: { id: "m_t1", role: "user", contentType: "text", text: "BEFORE_IMG_1", toolName: "acp_retrieve" } },
            { ref: "m_t2", tokens: 10, chars: 20, queuedAt: mixedNow + 2, ccr: false, deferredProxy: true, injection: { id: "m_t2", role: "user", contentType: "text", text: "BEFORE_IMG_2", toolName: "acp_retrieve" } },
            {
                ref: "m_img",
                tokens: 50,
                chars: 40,
                queuedAt: mixedNow + 3,
                ccr: false,
                deferredProxy: true,
                injection: {
                    id: "m_img",
                    role: "user",
                    contentType: "text",
                    text: "IMG_CAPTION",
                    toolName: "acp_read_original_image",
                    imageBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
                    imageMediaType: "image/png",
                } as BiliMessage,
            },
            { ref: "m_t3", tokens: 10, chars: 20, queuedAt: mixedNow + 4, ccr: false, deferredProxy: true, injection: { id: "m_t3", role: "user", contentType: "text", text: "AFTER_IMG_3", toolName: "acp_retrieve" } },
        );
        const prepMixed = await prepareGoogle(
            plainReqBody,
            opts,
            core,
            kCfg,
            defaultPrompts,
            {},
            () => {},
            mixedSess,
            false,
            1_048_576,
            "gemini-4-hydrogen-tiered-xhigh",
            true,
            false,
            upUrl,
            fakeReq(),
        );
        assert.equal(prepMixed.pendingTailLatches?.length, 2, "only the two pure-text groups should enter pendingTailLatches");
        assert.equal(prepMixed.pendingTailLatches?.[0]?.text, "BEFORE_IMG_1\n\nBEFORE_IMG_2");
        assert.equal(prepMixed.pendingTailLatches?.[1]?.text, "AFTER_IMG_3");
        const mixedOutParts = ((JSON.parse(prepMixed.body as string) as { contents: GoogleContent[] }).contents[0]?.parts ?? []);
        assert.ok(mixedOutParts[0]?.text?.includes("plain user turn"));
        assert.deepEqual(
            mixedOutParts.slice(1).map((p) => (p.inlineData ? "INLINE_IMG" : (p.text ?? ""))),
            ["BEFORE_IMG_1\n\nBEFORE_IMG_2", "IMG_CAPTION", "INLINE_IMG", "AFTER_IMG_3"],
        );

        // 3. Cap overflow on relay commit emits [nudge-latch] tail latch cap reached warn log instead of dropping silently.
        const convCap = "99999999-1111-4222-8333-000000000016";
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convCap, "gemini-4-hydrogen-tiered-xhigh", baseContents)).status, 200);
        const sessCap = getSession(convCap)!;
        const liveCapAnchor = Object.keys(sessCap.state.messageRefs.byRaw)[0]!;
        for (let i = 0; i < MAX_LATCHED_TAILS; i++) {
            assert.equal(commitLatchedTail(sessCap.metadata, { anchorId: liveCapAnchor, text: `cap_${i}` }, 1000 + i), true);
        }
        sessCap.pendingRetrievals.push({
            ref: "acp_deferred_cap_overflow",
            tokens: 15,
            chars: 40,
            queuedAt: Date.now(),
            ccr: false,
            deferredProxy: true,
            injection: {
                id: "acp_deferred_cap_overflow",
                role: "user",
                contentType: "text",
                text: "[bili · acp_retrieve result]\nCAP_OVERFLOW_TAIL",
                toolName: "acp_retrieve",
            },
        });
        setLogCapture((lvl, msg) => {
            if (lvl === "warn") warnLogs.push(msg);
        });
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convCap, "gemini-4-hydrogen-tiered-xhigh", turn2Contents)).status, 200);
        setLogCapture(null);
        assert.equal(readLatchedTails(sessCap.metadata).length, MAX_LATCHED_TAILS);
        assert.ok(
            warnLogs.some((m) => m.includes("[nudge-latch] tail latch cap reached") && m.includes(`${MAX_LATCHED_TAILS}/${MAX_LATCHED_TAILS}`)),
            `expected cap overflow warn log, got: ${JSON.stringify(warnLogs)}`,
        );
    } finally {
        setLogCapture(null);
        if (proxy) await new Promise<void>((resolve) => proxy!.close(() => resolve()));
        await closeSessionStorage();
        _resetSessionsForTest();
        _resetStoreForTest();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        if (prevXdgState === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevXdgState;
        if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = prevXdgData;
        if (prevSessDir === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = prevSessDir;
        rmrf(tmpDir);
    }
});

test("deferred acp_read_original_image latches transiently in-memory, replays mixed order byte-identically, and passes invariant-judge", async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "bili-media-tail-latch-"));
    const prevXdgState = process.env.XDG_STATE_HOME;
    const prevXdgData = process.env.XDG_DATA_HOME;
    const prevSessDir = process.env.BILI_SESSIONS_DIR;
    process.env.XDG_STATE_HOME = tmpDir;
    process.env.XDG_DATA_HOME = tmpDir;
    process.env.BILI_SESSIONS_DIR = path.join(tmpDir, "sessions");
    _resetUpstreamCircuitsForTest();

    const IMG_ORIG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    const IMG_CLIENT_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAQAAADYv83bAAAADUlEQVR42mNk+M9QzwAEjAGJAQ3b/gAAAABJRU5ErkJggg==";

    const receivedBodies: Array<{ contents: GoogleContent[] }> = [];
    const upstream = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { request?: { contents?: GoogleContent[] } };
        receivedBodies.push({ contents: parsed.request?.contents ?? [] });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(googleSseFrame({
            candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 25_000, cachedContentTokenCount: 20_000, candidatesTokenCount: 10 },
        }));
        res.end();
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const upUrl = `http://127.0.0.1:${upstreamPort}`;
    const baseOpts = loadOptions({});
    const opts = {
        ...baseOpts,
        host: "127.0.0.1",
        port: 0,
        upstream: upUrl,
        routes: { [upUrl]: { models: { "gemini-4-hydrogen-tiered-xhigh": { context: 1_048_576, output: 65536 } } } },
        compress: { ...baseOpts.compress, injectTool: true, injectNudge: false, ccr: { enabled: true } },
        modelContextLimit: 1_048_576,
        log: false,
        logFile: "off" as const,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    };

    const verdicts: JudgeVerdict[] = [];
    let proxy: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
        _resetSessionsForTest();
        _setStoreForTest(new SessionStore({ enabled: false }));
        _setInvariantJudgeForTest(true, (v) => verdicts.push(v));
        proxy = await startServer(opts);
        if (!proxy.listening) await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;

        // 1. Pure deferred acp_read_original_image latches into session.transient.latchedMediaTails,
        //    replays Turn 2 prefix byte-identical on Turn 3 (even alongside a new client image!),
        //    and passes invariant-judge with zero violations.
        const convPure = "77777777-1111-4222-8333-000000000021";
        const baseContents: GoogleContent[] = [
            { role: "user", parts: [{ text: "check screenshot" }] },
            { role: "model", parts: [{ functionCall: { id: "c_img_1", name: "acp_read_original_image", args: { ref: "m00001" } }, thoughtSignature: "sig_1" }] },
            { role: "user", parts: [{ functionResponse: { id: "c_img_1", name: "acp_read_original_image", response: { ok: true } } }] },
        ];
        const turn2Contents: GoogleContent[] = [
            ...baseContents,
            { role: "model", parts: [{ text: "I requested original image" }] },
            { role: "user", parts: [{ text: "look at this too" }, { inlineData: { mimeType: "image/png", data: IMG_CLIENT_B64 } }] },
        ];
        const turn3Contents: GoogleContent[] = [
            ...turn2Contents,
            { role: "model", parts: [{ text: "reply-2" }] },
            { role: "user", parts: [{ text: "next turn" }] },
        ];

        assert.equal((await postV1Sse(proxyPort, upstreamPort, convPure, "gemini-4-hydrogen-tiered-xhigh", baseContents)).status, 200);
        const sessPure = getSession(convPure)!;
        sessPure.pendingRetrievals.push({
            ref: "acp_deferred_orig_1",
            tokens: 40,
            chars: 80,
            queuedAt: Date.now(),
            ccr: false,
            deferredProxy: true,
            injection: {
                id: "acp_deferred_orig_1",
                role: "user",
                contentType: "text",
                text: "[bili · acp_read_original_image result]\n[bili] 原图已读取,完整分辨率的原始图片如下。",
                toolName: "acp_read_original_image",
                imageBase64: IMG_ORIG_B64,
                imageMediaType: "image/png",
            } as BiliMessage,
        });

        const idxPure2 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convPure, "gemini-4-hydrogen-tiered-xhigh", turn2Contents)).status, 200);
        assert.equal(readLatchedTails(sessPure.metadata).length, 0, "media tail must NOT be persisted in session.metadata.latchedTails");
        assert.equal(readLatchedMediaTails(sessPure.transient).length, 1, "media tail must commit into transient.latchedMediaTails");
        const pureAnchor = readLatchedMediaTails(sessPure.transient)[0]!.anchorId;
        assert.equal(hasLatchedMediaTailAt(sessPure.transient, pureAnchor, "[bili · acp_read_original_image result]\n[bili] 原图已读取,完整分辨率的原始图片如下。", IMG_ORIG_B64), true);

        const idxPure3 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convPure, "gemini-4-hydrogen-tiered-xhigh", turn3Contents)).status, 200);
        assert.equal(
            JSON.stringify(receivedBodies[idxPure3]!.contents.slice(0, receivedBodies[idxPure2]!.contents.length)),
            JSON.stringify(receivedBodies[idxPure2]!.contents),
            "Turn 3 prefix after deferred original image must stay byte-identical to Turn 2",
        );

        // 2. Mixed text + image + text deferred retrievals preserve exact Turn 2 part order on Turn 3.
        const convMixed = "77777777-1111-4222-8333-000000000022";
        const mixedTurn1: GoogleContent[] = [{ role: "user", parts: [{ text: "plain start" }] }];
        const mixedTurn2: GoogleContent[] = [
            ...mixedTurn1,
            { role: "model", parts: [{ text: "ack 1" }] },
            { role: "user", parts: [{ text: "plain user turn" }] },
        ];
        const mixedTurn3: GoogleContent[] = [
            ...mixedTurn2,
            { role: "model", parts: [{ text: "ack 2" }] },
            { role: "user", parts: [{ text: "follow up" }] },
        ];
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convMixed, "gemini-4-hydrogen-tiered-xhigh", mixedTurn1)).status, 200);
        const sessMixed = getSession(convMixed)!;
        const tNow = Date.now();
        sessMixed.pendingRetrievals.push(
            { ref: "mx_1", tokens: 10, chars: 20, queuedAt: tNow + 1, ccr: false, deferredProxy: true, injection: { id: "mx_1", role: "user", contentType: "text", text: "BEFORE_IMG_1", toolName: "acp_retrieve" } },
            { ref: "mx_2", tokens: 10, chars: 20, queuedAt: tNow + 2, ccr: false, deferredProxy: true, injection: { id: "mx_2", role: "user", contentType: "text", text: "BEFORE_IMG_2", toolName: "acp_retrieve" } },
            {
                ref: "mx_img",
                tokens: 50,
                chars: 40,
                queuedAt: tNow + 3,
                ccr: false,
                deferredProxy: true,
                injection: {
                    id: "mx_img",
                    role: "user",
                    contentType: "text",
                    text: "IMG_CAPTION",
                    toolName: "acp_read_original_image",
                    imageBase64: IMG_ORIG_B64,
                    imageMediaType: "image/png",
                } as BiliMessage,
            },
            { ref: "mx_3", tokens: 10, chars: 20, queuedAt: tNow + 4, ccr: false, deferredProxy: true, injection: { id: "mx_3", role: "user", contentType: "text", text: "AFTER_IMG_3", toolName: "acp_retrieve" } },
        );
        const idxMixed2 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convMixed, "gemini-4-hydrogen-tiered-xhigh", mixedTurn2)).status, 200);
        assert.equal(readLatchedTails(sessMixed.metadata).length, 2, "only pure-text groups persist in metadata.latchedTails");
        assert.equal(readLatchedMediaTails(sessMixed.transient).length, 1, "inline image commits to transient.latchedMediaTails");

        const idxMixed3 = receivedBodies.length;
        assert.equal((await postV1Sse(proxyPort, upstreamPort, convMixed, "gemini-4-hydrogen-tiered-xhigh", mixedTurn3)).status, 200);
        assert.equal(
            JSON.stringify(receivedBodies[idxMixed3]!.contents.slice(0, receivedBodies[idxMixed2]!.contents.length)),
            JSON.stringify(receivedBodies[idxMixed2]!.contents),
            "Turn 3 prefix after mixed text+image+text tail must stay byte-identical to Turn 2",
        );

        assert.ok(verdicts.length >= 6, `expected invariant-judge verdicts across turns, got ${verdicts.length}`);
        for (const v of verdicts) {
            assert.equal(v.ok, true, `expected clean invariant-judge verdict, got violations: ${JSON.stringify(v.violations)}`);
        }

        // 3. Cap & prune semantics on transient latchedMediaTails
        const capStore: { latchedMediaTails?: ReturnType<typeof readLatchedMediaTails> } = {};
        for (let i = 0; i < MAX_LATCHED_MEDIA_TAILS + 2; i++) {
            const added = commitLatchedMediaTail(
                capStore,
                { anchorId: `a_${i}`, text: `cap_${i}`, imageBase64: `b64_${i}_${"x".repeat(8)}`, imageMediaType: "image/png" },
                1000 + i,
            );
            assert.equal(added, i < MAX_LATCHED_MEDIA_TAILS);
        }
        assert.equal(readLatchedMediaTails(capStore).length, MAX_LATCHED_MEDIA_TAILS);
        // Byte cap check
        const byteCapStore: { latchedMediaTails?: ReturnType<typeof readLatchedMediaTails> } = {};
        assert.equal(
            commitLatchedMediaTail(
                byteCapStore,
                { anchorId: "a_big", text: "big", imageBase64: "A".repeat(MAX_LATCHED_MEDIA_TAIL_BYTES + 1), imageMediaType: "image/png" },
                2000,
            ),
            false,
            "oversized single image exceeding MAX_LATCHED_MEDIA_TAIL_BYTES must not latch",
        );
        // Fold cover & liveIds prune remove sparse key
        assert.equal(pruneCoveredLatchedMediaTails(capStore, new Set(["a_0", "a_1"])), 2);
        assert.equal(readLatchedMediaTails(capStore).length, MAX_LATCHED_MEDIA_TAILS - 2);
        assert.equal(pruneLatchedMediaTails(capStore, new Set()), MAX_LATCHED_MEDIA_TAILS - 2);
        assert.equal("latchedMediaTails" in capStore, false, "empty latchedMediaTails must delete key");
    } finally {
        _setInvariantJudgeForTest(false);
        setLogCapture(null);
        if (proxy) await new Promise<void>((resolve) => proxy!.close(() => resolve()));
        await closeSessionStorage();
        _resetSessionsForTest();
        _resetStoreForTest();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        if (prevXdgState === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevXdgState;
        if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = prevXdgData;
        if (prevSessDir === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = prevSessDir;
        rmrf(tmpDir);
    }
});
