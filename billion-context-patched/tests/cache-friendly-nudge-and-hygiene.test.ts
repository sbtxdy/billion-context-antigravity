import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createCore, defaultConfig, defaultPrompts, type CoreMessage } from "acp-kernel";
import { coreToGoogle, googleToCore, type GoogleContent } from "acp-kernel/wire";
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
    MAX_LATCHED_NUDGES,
    commitLatchedNudge,
    compressFoldSignature,
    findGoogleNudgeAnchorId,
    hasLatchedNudgeAt,
    pruneCoveredLatchedNudges,
    pruneLatchedNudges,
    readLatchedNudges,
    replayLatchedNudgesToMessages,
} from "../src/nudge-latch.ts";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import { prefixAffinity } from "../src/prefix-affinity.ts";
import { startServer } from "../src/server.ts";
import { prepareGoogle } from "../src/server/prepare-google.ts";
import { isNonOverflowTransient5xx, shouldArmFailureShrink } from "../src/server/relay.ts";
import { evaluateSelfHealRound, nudgeSuppressed } from "../src/session-self-heal.ts";
import { _resetSessionsForTest, closeSessionStorage, createSession, flushAllSessions, getSession, initSessions } from "../src/session.ts";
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
    extra?: { continuationToken?: string },
): Promise<{ status: number; body: string }> {
    const requestInner: Record<string, unknown> = {
        contents,
        systemInstruction: {
            parts: [{
                text: `You are a helpful coding assistant.\n<user_information>\nConversation ID: ${convId}\n</user_information>`,
            }],
        },
        tools: [{
            functionDeclarations: [{
                name: "read_file",
                description: "Read a file",
                parameters: { type: "OBJECT", properties: { path: { type: "STRING" } } },
            }],
        }],
    };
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
    const res = await fetch(
        `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1internal:streamGenerateContent?alt=sse`,
        {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "user-agent": "antigravity/2.0",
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
