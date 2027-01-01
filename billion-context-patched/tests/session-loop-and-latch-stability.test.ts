import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
    createContentStore,
    createCore,
    createInitialState,
    defaultConfig,
    defaultPrompts,
    type Config,
    type CoreMessage,
} from "acp-kernel";
import { type BiliMessage, type GoogleContent } from "acp-kernel/wire";
import { applyBatchPrunePass, createBatchPruneLedger } from "../src/batch-prune.ts";
import { currentContextObservation, withCacheCapture, settleUsageReport } from "../src/cache-ledger.ts";
import { applyCompressSettings, mergeCompress, resolveCompressSurfaceDetailed } from "../src/compress-settings.ts";
import { loadOptions, parseCompressSettings, type ProxyOptions } from "../src/config.ts";
import {
    _setInvariantJudgeForTest,
    activeCcrStoredRefs,
    activeSanctionedRewriteIds,
    maybeRunInvariantJudge,
    type JudgeVerdict,
} from "../src/invariant-judge.ts";
import { createGoogleAdapter, runCompressLoop } from "../src/loop/index.ts";
import {
    canLatchNudge,
    commitLatchedNudge,
    commitLatchedTail,
    MAX_LATCHED_NUDGES,
    readLatchedNudges,
} from "../src/nudge-latch.ts";
import { _resetStoreForTest, _setStoreForTest, SessionStore } from "../src/persist.ts";
import { estimateCoreMessages } from "../src/preflight.ts";
import { startServer } from "../src/server.ts";
import {
    canArmPressureNudge,
    canGrantSnipYieldNudge,
    clampOutgoingOutput,
    computePressureGrowthStep,
    countSystemAndToolsTokens,
    restorePressureNudgeGate,
    snapshotPressureNudgeGate,
    stampPressureNudgeGate,
} from "../src/server/budget.ts";
import { prepareGoogle } from "../src/server/prepare-google.ts";
import { evaluateSelfHealRound, nudgeSuppressed, SELF_HEAL_SUPPRESS_CAP_MS } from "../src/session-self-heal.ts";
import {
    _resetSessionsForTest,
    closeSessionStorage,
    createSession,
    getSession,
    nextSendSeq,
    resetSessionCompression,
} from "../src/session.ts";
import {
    clearSessionRetrieveLoopState,
    executeRetrieve,
    storeEffectiveCcr,
} from "../src/ccr-store.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CONFIG_JSON = path.join(REPO_ROOT, "bili-antigravity.json");

function fakeReq(): http.IncomingMessage {
    return {
        method: "POST",
        url: "/v1internal:streamGenerateContent?alt=sse",
        headers: { "user-agent": "antigravity/2.0" },
    } as unknown as http.IncomingMessage;
}

function sseStreamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
    const enc = new TextEncoder();
    return new ReadableStream<Uint8Array>({
        start(controller) {
            for (const c of chunks) controller.enqueue(enc.encode(c));
            controller.close();
        },
    });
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

function makeGoogleTestOpts(upstreamUrl: string, modelLimit = 200_000, extraCompress: Record<string, unknown> = {}) {
    const injectNudge = typeof extraCompress.injectNudge === "boolean" ? extraCompress.injectNudge : true;
    const compress = {
        ...parseCompressSettings({
            maxContextLimit: "55%",
            emergencyThresholdPercent: "75%",
            outputHeadroomMaxPct: 0,
            nudgeMinUsage: "10%",
            nudgeGrowthTokens: 20_000,
            tierNudgeTokens: { t1: 25_000 },
            ...extraCompress,
        }),
        injectTool: true,
        injectNudge,
    };
    const kernelConfig = applyCompressSettings(defaultConfig(modelLimit), modelLimit, compress) as Config;
    const opts = {
        ...loadOptions({}),
        port: 0,
        host: "127.0.0.1",
        upstream: upstreamUrl,
        routes: {
            [upstreamUrl]: {
                models: { "gemini-4-hydrogen-tiered-xhigh": { context: modelLimit, output: 65_536 } },
                compress,
            },
        },
        sessionHeader: "x-acp-session",
        modelContextLimit: modelLimit,
        kernelConfig,
        compress,
        log: false,
        logFile: "off",
        autoUpdate: false,
        autoRestartOnUpdate: false,
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    } as unknown as ProxyOptions;
    return { opts, kernelConfig };
}

test("Fix 1a: canLatchNudge enforces MAX_LATCHED_NUDGES cap while allowing exact duplicate replay", () => {
    const session = createSession("fix1a-can-latch");
    assert.equal(canLatchNudge(session.metadata), true);

    for (let i = 0; i < MAX_LATCHED_NUDGES; i++) {
        assert.equal(commitLatchedNudge(session.metadata, { anchorId: `anchor_${i}`, text: `nudge-${i}` }), true);
    }
    assert.equal(readLatchedNudges(session.metadata).length, MAX_LATCHED_NUDGES);
    assert.equal(canLatchNudge(session.metadata), false);
    assert.equal(canLatchNudge(session.metadata, "anchor_new", "nudge-new"), false);
    assert.equal(canLatchNudge(session.metadata, "anchor_3", "nudge-3"), true);
    assert.equal(canLatchNudge(session.metadata, "anchor_3", "different-text"), false);
});

test("Fix 1b: pressureNudgeGate cooldown re-arms on growth, escalation, fold, 10m cap, rollback, and reset", () => {
    const session = createSession("fix1b-pressure-gate");
    const t0 = 1_000_000;
    assert.equal(canArmPressureNudge(session, "over-limit", 120_000, 50_000, t0), true);

    const beforeFirst = snapshotPressureNudgeGate(session);
    assert.equal(beforeFirst.existed, false);
    stampPressureNudgeGate(session, "over-limit", 120_000, t0);

    // Same reductionKey, below +50k growth, same level, within 10m -> held
    assert.equal(canArmPressureNudge(session, "over-limit", 150_000, 50_000, t0 + 5_000), false);
    // Growth >= step -> re-arms
    assert.equal(canArmPressureNudge(session, "over-limit", 170_000, 50_000, t0 + 5_000), true);
    // Escalation over-limit -> emergency -> re-arms immediately
    assert.equal(canArmPressureNudge(session, "emergency", 121_000, 50_000, t0 + 1_000), true);
    // 10-minute wall-clock cap -> re-arms
    assert.equal(canArmPressureNudge(session, "over-limit", 121_000, 50_000, t0 + SELF_HEAL_SUPPRESS_CAP_MS), true);

    // Fold (reductionKeyOf changes via nextBlockId) -> re-arms immediately
    session.state = {
        ...session.state,
        nextBlockId: session.state.nextBlockId + 1,
    };
    assert.equal(canArmPressureNudge(session, "over-limit", 121_000, 50_000, t0 + 1_000), true);

    // Snapshot / stamp / restore rollback
    const snap = snapshotPressureNudgeGate(session);
    assert.equal(snap.existed, true);
    stampPressureNudgeGate(session, "emergency", 180_000, t0 + 2_000);
    assert.equal(canArmPressureNudge(session, "emergency", 181_000, 50_000, t0 + 3_000), false);
    assert.equal(restorePressureNudgeGate(session, snap), true);
    assert.equal((session.metadata.pressureNudgeGate as any).level, "over-limit");
    assert.equal((session.metadata.pressureNudgeGate as any).tokens, 120_000);

    // Reset clears gate completely
    resetSessionCompression(session);
    assert.equal(session.metadata.pressureNudgeGate, undefined);
});

test("Fix 1c: prepareGoogle gates non-emergency nudges at latch cap 8, allows first emergency escalation, and throttles repeats", async () => {
    const modelLimit = 200_000;
    const { opts, kernelConfig } = makeGoogleTestOpts("http://127.0.0.1:19999", modelLimit, {
        nudgeGrowthTokens: 20_000,
        tierNudgeTokens: { t1: 2_000 },
    });
    const core = createCore();
    const prompts = defaultPrompts;
    const surface = { toolPrompts: {}, promptSections: {}, nudgeSections: {} } as any;
    const session = createSession("fix1c-latch-cap");
    session.metadata.lastModel = "gemini-4-hydrogen-tiered-xhigh";

    const contents = makeToolLoopContents(16, 8_000);
    const body = {
        contents,
        systemInstruction: { parts: [{ text: "system base" }] },
        tools: [{
            functionDeclarations: [{
                name: "read_file",
                description: "Read a file",
                parameters: { type: "OBJECT", properties: { path: { type: "STRING" } } },
            }],
        }],
    };

    // Pre-fill latchedNudges to MAX_LATCHED_NUDGES (8)
    for (let i = 0; i < MAX_LATCHED_NUDGES; i++) {
        commitLatchedNudge(session.metadata, { anchorId: `anchor_${i}`, text: `latched-${i}` });
    }
    // Simulate changed system prompt to ensure latch-cap/cooldown do not consume sysPromptNudgeDeferred
    session.metadata.systemPromptFp = { fp: "old-fp", size: 100 };

    // 60% usage -> OVER-LIMIT (>= 55%, < 75% emergency): held by latch cap, preserves sysPromptNudgeDeferred
    settleUsageReport(session, { total: 120_000, reportedCached: 80_000, protocol: "google", upstream: "http://127.0.0.1:19999" });
    const pOver = await prepareGoogle(
        body,
        opts,
        core,
        kernelConfig,
        prompts,
        surface,
        () => {},
        session,
        false,
        modelLimit,
        "gemini-4-hydrogen-tiered-xhigh",
        true,
        false,
        "http://127.0.0.1:19999",
        fakeReq(),
    );
    assert.equal(pOver.nudgeOutcome, "gated");
    assert.equal(pOver.sanctionedTailTexts ?? undefined, undefined);
    assert.equal(session.transient?.sysPromptNudgeDeferred, undefined, "latch-cap must not burn 1-turn sysPrompt defer budget");

    // 78% usage -> true EMERGENCY (>= 75%): first escalation IS allowed even at latch cap
    settleUsageReport(session, { total: 156_000, reportedCached: 80_000, protocol: "google", upstream: "http://127.0.0.1:19999" });
    const pEmerg1 = await prepareGoogle(
        body,
        opts,
        core,
        kernelConfig,
        prompts,
        surface,
        () => {},
        session,
        false,
        modelLimit,
        "gemini-4-hydrogen-tiered-xhigh",
        true,
        false,
        "http://127.0.0.1:19999",
        fakeReq(),
    );
    assert.equal(pEmerg1.nudgeOutcome, "injected");
    assert.ok((pEmerg1.sanctionedTailTexts?.length ?? 0) > 0);

    // 80% usage (+4K < 20K growthFloor) -> held by pressure cooldown!
    settleUsageReport(session, { total: 160_000, reportedCached: 80_000, protocol: "google", upstream: "http://127.0.0.1:19999" });
    const pEmerg2 = await prepareGoogle(
        body,
        opts,
        core,
        kernelConfig,
        prompts,
        surface,
        () => {},
        session,
        false,
        modelLimit,
        "gemini-4-hydrogen-tiered-xhigh",
        true,
        false,
        "http://127.0.0.1:19999",
        fakeReq(),
    );
    assert.equal(pEmerg2.nudgeOutcome, "gated");
    assert.equal(pEmerg2.sanctionedTailTexts ?? undefined, undefined);

    // 52% usage (below 55% maxContextLimitPct, but within 5% hysteresis band > 50%): gate stays armed
    settleUsageReport(session, { total: 104_000, reportedCached: 80_000, protocol: "google", upstream: "http://127.0.0.1:19999" });
    await prepareGoogle(
        body, opts, core, kernelConfig, prompts, surface, () => {},
        session, false, modelLimit, "gemini-4-hydrogen-tiered-xhigh", true, false, "http://127.0.0.1:19999", fakeReq(),
    );
    assert.ok(session.metadata.pressureNudgeGate !== undefined, "small dip within 5% hysteresis band must keep pressureNudgeGate armed");
    settleUsageReport(session, { total: 156_000, reportedCached: 80_000, protocol: "google", upstream: "http://127.0.0.1:19999" });
    const pReenterShallow = await prepareGoogle(
        body, opts, core, kernelConfig, prompts, surface, () => {},
        session, false, modelLimit, "gemini-4-hydrogen-tiered-xhigh", true, false, "http://127.0.0.1:19999", fakeReq(),
    );
    assert.equal(pReenterShallow.nudgeOutcome, "gated", "re-entering pressure after shallow dip remains gated");

    // 48% usage (<= 50% hysteresis exit): clears pressureNudgeGate so re-entering 78% re-arms
    settleUsageReport(session, { total: 96_000, reportedCached: 80_000, protocol: "google", upstream: "http://127.0.0.1:19999" });
    await prepareGoogle(
        body, opts, core, kernelConfig, prompts, surface, () => {},
        session, false, modelLimit, "gemini-4-hydrogen-tiered-xhigh", true, false, "http://127.0.0.1:19999", fakeReq(),
    );
    assert.equal(session.metadata.pressureNudgeGate, undefined, "exiting pressure by >=5% hysteresis clears pressureNudgeGate");
    settleUsageReport(session, { total: 156_000, reportedCached: 80_000, protocol: "google", upstream: "http://127.0.0.1:19999" });
    const pReenterAfterExit = await prepareGoogle(
        body, opts, core, kernelConfig, prompts, surface, () => {},
        session, false, modelLimit, "gemini-4-hydrogen-tiered-xhigh", true, false, "http://127.0.0.1:19999", fakeReq(),
    );
    assert.equal(pReenterAfterExit.nudgeOutcome, "injected", "re-entering pressure after full exit re-arms nudge");
});

test("Fix 1d: E2E multi-turn Google proxy stays byte-stable after latch cap 8 and rolls back pressureNudgeGate on 503", async () => {
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    const sentRequests: Array<{ contents: GoogleContent[] }> = [];
    let forceError: { remaining: number; status: number; body: Record<string, unknown> } | undefined;
    let emitCompressSpec: string | undefined;
    let turnPromptTokens = 50_000;

    const upstream = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const inner = parsed.request ?? parsed;
        if (forceError && forceError.remaining > 0) {
            forceError.remaining -= 1;
            const err = forceError;
            if (forceError.remaining <= 0) forceError = undefined;
            res.writeHead(err.status, { "content-type": "application/json" });
            res.end(JSON.stringify(err.body));
            return;
        }
        sentRequests.push({ contents: inner.contents });
        res.writeHead(200, { "content-type": "text/event-stream" });
        const frame = emitCompressSpec
            ? (() => {
                const spec = emitCompressSpec;
                emitCompressSpec = undefined;
                return {
                    response: {
                        candidates: [{
                            content: {
                                role: "model",
                                parts: [{
                                    functionCall: {
                                        id: "call_cmp_mid",
                                        name: "compress",
                                        args: {
                                            content: `${spec} Summary\nCondensed early history files (src/mod_0.ts..src/mod_5.ts) while retaining active work.`,
                                        },
                                    },
                                    thoughtSignature: "sig_cmp",
                                }],
                            },
                            finishReason: "STOP",
                        }],
                        usageMetadata: {
                            promptTokenCount: turnPromptTokens,
                            candidatesTokenCount: 30,
                            cachedContentTokenCount: Math.max(0, turnPromptTokens - 2_000),
                        },
                    },
                };
            })()
            : {
                response: {
                    candidates: [{
                        content: { role: "model", parts: [{ text: `ok-${sentRequests.length}` }] },
                        finishReason: "STOP",
                    }],
                    usageMetadata: {
                        promptTokenCount: turnPromptTokens,
                        candidatesTokenCount: 10,
                        cachedContentTokenCount: Math.max(0, turnPromptTokens - 2_000),
                    },
                },
            };
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
        res.end();
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upPort = (upstream.address() as { port: number }).port;
    const upUrl = `http://127.0.0.1:${upPort}`;

    const modelLimit = 200_000;
    const kCfg = defaultConfig(modelLimit);
    kCfg.nudge.maxContextLimitPct = 0.55;
    kCfg.nudge.emergencyThresholdPct = 0.75;
    kCfg.nudge.minRoutineUsagePct = 0.10;
    kCfg.nudge.growthFloor = 1_000;
    kCfg.nudge.tierGrowthTokens = { t1: 1_000 };
    kCfg.nudge.ignoredGrowthBackoffMultiplier = 1;
    kCfg.preserveRecentMessages = 4;
    kCfg.compress.minCompressRange = 2;
    const baseOpts = loadOptions({});
    const opts: ProxyOptions = {
        ...baseOpts,
        port: 0,
        host: "127.0.0.1",
        upstream: upUrl,
        routes: {
            [upUrl]: {
                models: { "gemini-4-hydrogen-tiered-xhigh": { context: modelLimit, output: 65_536 } },
            },
        },
        modelContextLimit: modelLimit,
        kernelConfig: kCfg,
        compress: {
            ...baseOpts.compress,
            injectTool: true,
            injectNudge: true,
            maxContextLimit: "55%",
            emergencyThresholdPercent: "75%",
            outputHeadroomMaxPct: 0,
            nudgeMinUsage: "10%",
            nudgeGrowthTokens: 1_000,
            tierNudgeTokens: { t1: 1_000 },
            nudgeIgnoredBackoff: 1,
        },
        log: false,
        logFile: "off",
        autoUpdate: false,
        autoRestartOnUpdate: false,
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    };
    let proxy: Awaited<ReturnType<typeof startServer>> | undefined;

    const sendTurn = async (convId: string, contents: GoogleContent[], proxyPort: number) => {
        const r = await fetch(`http://127.0.0.1:${proxyPort}/bili/${upUrl}/v1internal:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "user-agent": "antigravity/2.0",
            },
            body: JSON.stringify({
                project: "test-project",
                requestId: `agent/${convId}`,
                model: "gemini-4-hydrogen-tiered-xhigh",
                userAgent: "antigravity",
                requestType: "agent",
                request: {
                    contents,
                    systemInstruction: {
                        parts: [{
                            text: `base sys\n<user_information>\nConversation ID: ${convId}\n</user_information>`,
                        }],
                    },
                    tools: [{
                        functionDeclarations: [{
                            name: "read_file",
                            description: "Read a file",
                            parameters: { type: "OBJECT", properties: { path: { type: "STRING" } } },
                        }],
                    }],
                },
            }),
        });
        await r.text();
        return r.status;
    };

    try {
        proxy = await startServer(opts);
        if (!proxy.listening) await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;

        const conv1 = "11111111-1111-4111-8111-111111111111";
        let history = makeToolLoopContents(16, 2_000);
        // Baseline turn
        turnPromptTokens = 30_000;
        assert.equal(await sendTurn(conv1, history, proxyPort), 200);
        const session = getSession(conv1)!;

        // Fill 4 latched nudges, compress early history (pre-anchor) to reset D1 self-heal cleanly, then fill 4 more -> 8 latched nudges
        for (let t = 0; t < MAX_LATCHED_NUDGES; t++) {
            if (t === 4) {
                const refs = Object.values(session.state.messageRefs.byRaw);
                emitCompressSpec = `${refs[1]}–${refs[15]}`;
                turnPromptTokens = 32_000 + t * 2_000;
                history = [
                    ...history,
                    { role: "model", parts: [{ functionCall: { id: "call_mid_fold", name: "read_file", args: { path: "src/mid_fold.ts" } }, thoughtSignature: "sig_mid" }] },
                    { role: "user", parts: [{ functionResponse: { id: "call_mid_fold", name: "read_file", response: { content: "mid fold ok " + "c".repeat(2_000) } } }] },
                ];
                assert.equal(await sendTurn(conv1, history, proxyPort), 200);
            }
            turnPromptTokens = 34_000 + t * 2_000;
            session.state.nudge.baselineTokens = 10_000;
            session.state.nudge.lastNudgeShownTokens = 10_000;
            session.state.nudge.lastShownByTier = { 1: 10_000 };
            history = [
                ...history,
                { role: "model", parts: [{ functionCall: { id: `call_fill_${t}`, name: "read_file", args: { path: `src/fill_${t}.ts` } }, thoughtSignature: "sig_fill" }] },
                { role: "user", parts: [{ functionResponse: { id: `call_fill_${t}`, name: "read_file", response: { content: `fill-${t} ` + "b".repeat(2_000) } } }] },
            ];
            assert.equal(await sendTurn(conv1, history, proxyPort), 200);
        }
        assert.equal(readLatchedNudges(session.metadata).length, MAX_LATCHED_NUDGES);

        // Turn 9+: raise usage to 60% (OVER-LIMIT) and verify Turn 10 keeps Turn 9 prefix byte-identical (0 unlatchable nudge injected!)
        turnPromptTokens = 120_000;
        const h9: GoogleContent[] = [
            ...history,
            { role: "model", parts: [{ functionCall: { id: "call_9", name: "read_file", args: { path: "src/t9.ts" } }, thoughtSignature: "sig_9" }] },
            { role: "user", parts: [{ functionResponse: { id: "call_9", name: "read_file", response: { content: "turn-9 tool result" } } }] },
        ];
        assert.equal(await sendTurn(conv1, h9, proxyPort), 200);
        const h10: GoogleContent[] = [
            ...h9,
            { role: "model", parts: [{ functionCall: { id: "call_10", name: "read_file", args: { path: "src/t10.ts" } }, thoughtSignature: "sig_10" }] },
            { role: "user", parts: [{ functionResponse: { id: "call_10", name: "read_file", response: { content: "turn-10 tool result" } } }] },
        ];
        assert.equal(await sendTurn(conv1, h10, proxyPort), 200);

        const wire9 = sentRequests[sentRequests.length - 2]!.contents;
        const wire10 = sentRequests[sentRequests.length - 1]!.contents;
        assert.deepEqual(wire10.slice(0, wire9.length), wire9, "Turn 10 prefix must match Turn 9 byte-identically when latchedNudges is capped at 8");

        // Verify 503 rollback on a fresh OVER-LIMIT session rolls back pressureNudgeGate
        // Turn 1 settles usage 120K (estimate-grade Turn 1 defers pressure via pressureDeferredNoSample);
        // Turn 2 sees usage-grade 120K and arms pressureNudgeGate; Turn 3 tests 503 rollback.
        const conv2 = "22222222-2222-4222-8222-222222222222";
        turnPromptTokens = 120_000;
        const hInit = makeToolLoopContents(16, 8_000);
        assert.equal(await sendTurn(conv2, hInit, proxyPort), 200);
        const hUsageTurn: GoogleContent[] = [
            ...hInit,
            { role: "model", parts: [{ functionCall: { id: "call_arm", name: "read_file", args: { path: "src/arm.ts" } }, thoughtSignature: "sig_arm" }] },
            { role: "user", parts: [{ functionResponse: { id: "call_arm", name: "read_file", response: { content: "arm " + "d".repeat(2_000) } } }] },
        ];
        assert.equal(await sendTurn(conv2, hUsageTurn, proxyPort), 200);
        const sess2 = getSession(conv2)!;
        assert.ok(sess2.metadata.pressureNudgeGate, "usage-backed 200 OVER-LIMIT turn must arm pressureNudgeGate");
        delete sess2.metadata.pressureNudgeGate;
        forceError = { remaining: 1, status: 503, body: { error: { message: "overloaded" } } };
        const hFail: GoogleContent[] = [
            ...hUsageTurn,
            { role: "model", parts: [{ functionCall: { id: "call_fail", name: "read_file", args: { path: "src/fail.ts" } }, thoughtSignature: "sig_fail" }] },
            { role: "user", parts: [{ functionResponse: { id: "call_fail", name: "read_file", response: { content: "fail tool result" } } }] },
        ];
        assert.equal(await sendTurn(conv2, hFail, proxyPort), 503);
        assert.equal(sess2.metadata.pressureNudgeGate, undefined, "503 must roll back pressureNudgeGate");

        // Preflight fail-fast (BILI_MAX_MESSAGES count gate -> 413 before forward()) must also roll back pressureNudgeGate
        const prevMaxMsgs = process.env.BILI_MAX_MESSAGES;
        process.env.BILI_MAX_MESSAGES = "10";
        try {
            assert.equal(await sendTurn(conv2, hFail, proxyPort), 413);
        } finally {
            if (prevMaxMsgs === undefined) delete process.env.BILI_MAX_MESSAGES;
            else process.env.BILI_MAX_MESSAGES = prevMaxMsgs;
        }
        assert.equal(sess2.metadata.pressureNudgeGate, undefined, "preflight fail-fast must roll back pressureNudgeGate");

        // 4xx rejection (429) uses restoreStamps: false + rejectNudge, yet must STILL roll back pressureNudgeGate
        forceError = { remaining: 1, status: 429, body: { error: { message: "rate limited" } } };
        assert.equal(await sendTurn(conv2, hFail, proxyPort), 429);
        assert.equal(sess2.metadata.pressureNudgeGate, undefined, "429 must roll back pressureNudgeGate despite restoreStamps: false");

        // 400 overflow triggering overflowRefold (with capOverflowOutput + noShrink passthrough) must not leave stale pressureNudgeGate
        delete sess2.transient?.nudgeHeldAfterReject;
        forceError = {
            remaining: Number.POSITIVE_INFINITY,
            status: 400,
            body: { error: { message: "This model's maximum context length is 500000 tokens. However, your messages resulted in 520000 tokens." } },
        };
        try {
            assert.equal(await sendTurn(conv2, hFail, proxyPort), 400);
        } finally {
            forceError = undefined;
        }
        assert.equal(sess2.metadata.pressureNudgeGate, undefined, "400 overflowRefold must roll back pressureNudgeGate");
    } finally {
        proxy?.closeAllConnections?.();
        upstream.closeAllConnections?.();
        if (proxy) await new Promise<void>((resolve) => proxy!.close(() => resolve()));
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        await closeSessionStorage();
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

test("Fix 2a: executeRetrieve warns on repeat calls (including <4k inline), hard-blocks at 5x, allows distinct slices, and resets", () => {
    const ccrCfg = applyCompressSettings(defaultConfig(200_000), 200_000, {
        ccr: { enabled: true, minToolTokens: 50, retrieveInlineTokens: 4_000 },
    });
    const core = createCore();

    const smallPayload = "alpha line\n".repeat(40);
    const bigPayload = "big payload line with tokens and content\n".repeat(800);
    const turn = core.processTurn({
        messages: [
            { id: "u1", role: "user", contentType: "text", text: "inspect" },
            { id: "c1", role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: "k1", text: JSON.stringify({ Path: "src/small.ts" }) },
            { id: "r1", role: "tool", contentType: "tool-result", toolName: "read_file", toolCallId: "k1", text: smallPayload },
            { id: "c2", role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: "k2", text: JSON.stringify({ Path: "src/big.ts", StartLine: 1, EndLine: 800 }) },
            { id: "r2", role: "tool", contentType: "tool-result", toolName: "read_file", toolCallId: "k2", text: bigPayload },
        ],
        state: createInitialState(),
        config: ccrCfg,
        tokenCount: 0,
        renderTags: "text-only",
    });
    const smallRef = turn.state.messageRefs.byRaw["r1"]!;
    const bigRef = turn.state.messageRefs.byRaw["r2"]!;
    const session = createSession("fix2a-retrieve-breaker");
    session.state = turn.state;
    session.contentStore = turn.contentStore;
    storeEffectiveCcr(session, { enabled: true, retrieveInlineTokens: 4_000 });

    // Small (<4k) identical unsliced retrieves: 1 ok, 2 note, 3 warning, 4 warning, 5 hard BLOCKED
    const s1 = executeRetrieve({ ref: smallRef }, session);
    assert.equal(s1.outcome, "success");
    assert.ok(!s1.text.includes("already been retrieved"));

    const s2 = executeRetrieve({ ref: smallRef }, session);
    assert.equal(s2.outcome, "success");
    assert.ok(s2.text.includes("already been retrieved 2×"));

    const s3 = executeRetrieve({ ref: smallRef }, session);
    assert.equal(s3.outcome, "success");
    assert.ok(s3.text.includes("WARNING:"));
    assert.ok(s3.text.includes("3×"));

    const s4 = executeRetrieve({ ref: smallRef }, session);
    assert.equal(s4.outcome, "success");

    const s5 = executeRetrieve({ ref: smallRef }, session);
    assert.equal(s5.outcome, "failure");
    assert.ok(s5.text.includes("BLOCKED:"));
    assert.ok(s5.text.includes("src/small.ts"));

    // Distinct slice on smallRef still succeeds (different retrieveCallKey)
    const sDistinct = executeRetrieve({ ref: smallRef, lineStart: 1, lineEnd: 10 }, session);
    assert.equal(sDistinct.outcome, "success");

    // Oversized identical slice hard-blocks at 5x and emits valid Exported file path
    for (let i = 1; i <= 4; i++) {
        assert.equal(executeRetrieve({ ref: bigRef, lineStart: 1, lineEnd: 20 }, session).outcome, "success");
    }
    const b5 = executeRetrieve({ ref: bigRef, lineStart: 1, lineEnd: 20 }, session);
    assert.equal(b5.outcome, "failure");
    assert.ok(b5.text.includes("BLOCKED:"));
    assert.ok(b5.text.includes("src/big.ts:1-800"));
    const exportMatch = /Exported file: ([^\]]+\.txt)\./.exec(b5.text);
    assert.ok(exportMatch?.[1], `expected exported file hint in: ${b5.text}`);
    assert.equal(existsSync(exportMatch[1]!), true);

    // Out-of-range identical slice calls still count toward the 5x session breaker
    for (let i = 1; i <= 4; i++) {
        assert.equal(executeRetrieve({ ref: smallRef, lineStart: 99_999 }, session).outcome, "success");
    }
    const oor5 = executeRetrieve({ ref: smallRef, lineStart: 99_999 }, session);
    assert.equal(oor5.outcome, "failure");
    assert.ok(oor5.text.includes("BLOCKED:"));

    // clearSessionRetrieveLoopState & resetSessionCompression clear counters cleanly
    clearSessionRetrieveLoopState(session);
    assert.equal(executeRetrieve({ ref: smallRef }, session).outcome, "success");
    resetSessionCompression(session);
    assert.equal(session.contentStore, undefined);
});

test("Fix 2b: runCompressLoop short-circuits duplicate identical acp_retrieve within the same turn", async () => {
    const cfg = applyCompressSettings(defaultConfig(200_000), 200_000, {
        ccr: { enabled: true, minToolTokens: 50 },
    });
    const core = createCore();
    const session = createSession("fix2b-in-turn-dedup");
    const big = "line of content\n".repeat(120);
    const t = core.processTurn({
        messages: [
            { id: "u1", role: "user", contentType: "text", text: "go" },
            { id: "c1", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "k1", text: JSON.stringify({ command: "echo test" }) },
            { id: "r1", role: "tool", contentType: "tool-result", toolName: "bash", toolCallId: "k1", text: big },
        ],
        state: createInitialState(),
        config: cfg,
        tokenCount: 1_000,
        renderTags: "text-only",
    });
    const ref = t.state.messageRefs.byRaw["r1"]!;
    session.state = t.state;
    session.contentStore = t.contentStore;
    storeEffectiveCcr(session, { enabled: true });

    let roundCounter = 0;
    const seenRoundBodies: any[] = [];
    const upstream = http.createServer(async (req, res) => {
        roundCounter += 1;
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        seenRoundBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.writeHead(200, { "content-type": "text/event-stream" });
        const frame = {
            candidates: [{
                content: { role: "model", parts: [{ text: "finished" }] },
                finishReason: "STOP",
            }],
            usageMetadata: { promptTokenCount: 10_000, candidatesTokenCount: 5, cachedContentTokenCount: 8_000 },
        };
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
        res.end();
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const port = (upstream.address() as { port: number }).port;

    try {
        // Round 1 invokes acp_retrieve(ref) TWICE with identical parameters in the same turn
        const r1Frame = {
            candidates: [{
                content: {
                    role: "model",
                    parts: [
                        { functionCall: { id: "ret_1", name: "acp_retrieve", args: { ref } } },
                        { functionCall: { id: "ret_2", name: "acp_retrieve", args: { ref } } },
                    ],
                },
                finishReason: "STOP",
            }],
            usageMetadata: { promptTokenCount: 5_000, candidatesTokenCount: 20, cachedContentTokenCount: 4_000 },
        };
        const reqBody = { contents: [{ role: "user", parts: [{ text: "go" }] }] };
        await withCacheCapture(session, async () => {
            const loop = runCompressLoop(
                sseStreamFromChunks([`data: ${JSON.stringify(r1Frame)}\n\n`]),
                {
                    core,
                    config: cfg,
                    messages: t.messages,
                    compressMessages: t.messages,
                    session,
                    log: () => {},
                    upstreamOrigin: `http://127.0.0.1:${port}`,
                    protocol: "google",
                    textProtocol: false,
                    debug: false,
                    visibilityMarkers: false,
                },
                reqBody,
                {
                    url: `http://127.0.0.1:${port}/v1internal:streamGenerateContent`,
                    headers: { "content-type": "application/json" },
                    model: "gemini-4-neon",
                },
                createGoogleAdapter(reqBody, undefined, undefined, "gemini-4-neon"),
                "",
            );
            for await (const _ of loop) { /* drain */ }
        });
        assert.equal(roundCounter, 1);
        assert.equal(session.stats.retrieveCalls, 1, "second identical acp_retrieve in same turn must short-circuit before executeRetrieve");
        const r2Text = JSON.stringify(seenRoundBodies[0]);
        assert.ok(r2Text.includes("acp_retrieve skipped:"));
    } finally {
        upstream.closeAllConnections?.();
        upstream.close();
    }
});

test("Fix 2c & 2d: emergency-snip prunes retrieve/text exports without creating recursive CCR entries, and bili-antigravity.json uses snipKeepRecentMessages=14", () => {
    const rawCfg = JSON.parse(readFileSync(CONFIG_JSON, "utf8")) as Record<string, any>;
    assert.equal(rawCfg.compress?.batchPrune?.snipKeepRecentMessages, 14);

    const bigExportRead = "exported original content line\n".repeat(400);
    const messages: BiliMessage[] = [
        { id: "u1", role: "user", contentType: "text", text: "analyze" },
        {
            id: "c1",
            role: "assistant",
            contentType: "tool-call",
            toolName: "read_file",
            toolCallId: "call_exp",
            text: JSON.stringify({
                Path: "C:\\Users\\test\\.local\\state\\billion-context\\retrieve\\text\\sid1\\m00161.txt",
            }),
        },
        {
            id: "r1",
            role: "tool",
            contentType: "tool-result",
            toolName: "read_file",
            toolCallId: "call_exp",
            text: bigExportRead,
        },
        { id: "u2", role: "user", contentType: "text", text: "recent question" },
        { id: "a2", role: "assistant", contentType: "text", text: "recent answer" },
    ];
    const ledger = createBatchPruneLedger();
    const ccrStore = createContentStore();
    const pruneOpts = {
        config: {
            enabled: true,
            dedupReads: false,
            purgeErrorInputs: false,
            shedOldMedia: false,
            idleColdMinutes: 0,
            preserveRecentMessages: 2,
            snipEnabled: true,
            snipTriggerRatio: 0.50,
            snipTargetRatio: 0.20,
            snipKeepRecentMessages: 2,
            snipMinToolTokens: 10,
        },
        ledger,
        foldJustCommitted: false,
        advanceTurn: true,
        cachedPrefixTokens: 800,
        modelContextLimit: 1_000,
        currentTokens: 800,
        currentTokensReflectsReplay: true,
        recoverableRefs: new Set<string>(),
        refByRawId: { u1: "m00001", c1: "m00002", r1: "m00003", u2: "m00004", a2: "m00005" },
        allowCcrArchive: true,
        contentStore: ccrStore,
        excludeTools: ["read_file"],
    };
    const res = applyBatchPrunePass(messages, pruneOpts);
    assert.equal(res.snipCommittedCount, 1);
    assert.equal(res.contentStoreChanged, false, "exported CCR file read must not create a recursive CCR store entry");
    const stub = res.messages.find((m) => m.id === "r1")?.text ?? "";
    assert.ok(stub.startsWith("[acp-pruned: file read of exported CCR payload #m00161"));

    // Idempotent replay on next turn produces same stub without re-committing
    const res2 = applyBatchPrunePass(messages, {
        ...pruneOpts,
        ledger: res.ledger,
        contentStore: res.contentStore ?? ccrStore,
    });
    assert.equal(res2.committedNow, 0);
    assert.equal(res2.replayedCount, 1);
    assert.equal(res2.messages.find((m) => m.id === "r1")?.text, stub);

    // idle-tool-fold with a non-excluded reading alias must fold normal reads while skipping retrieve/text exports
    const idleLedger = createBatchPruneLedger();
    idleLedger.lastPassAtMs = 1_000;
    const aliasMessages: BiliMessage[] = [
        ...messages.slice(0, 3).map((m) => (m.id === "c1" || m.id === "r1" ? { ...m, toolName: "read" } : m)),
        {
            id: "c_norm",
            role: "assistant",
            contentType: "tool-call",
            toolName: "read",
            toolCallId: "call_norm",
            text: JSON.stringify({ Path: "src/normal.ts" }),
        },
        {
            id: "r_norm",
            role: "tool",
            contentType: "tool-result",
            toolName: "read",
            toolCallId: "call_norm",
            text: bigExportRead,
        },
        ...messages.slice(3),
    ];
    const idleRes = applyBatchPrunePass(aliasMessages, {
        ...pruneOpts,
        config: { ...pruneOpts.config, snipEnabled: false, minSavingsTokens: 50, idleColdMinutes: 10, idleMinToolTokens: 50, idleKeepRecentTools: 0 },
        nowMs: 1_000 + 15 * 60_000,
        refByRawId: { ...pruneOpts.refByRawId, c_norm: "m00004", r_norm: "m00005", u2: "m00006", a2: "m00007" },
        ledger: idleLedger,
        contentStore: createContentStore(),
    });
    assert.equal(idleRes.committedNow, 1, "idle-tool-fold must fire on normal non-excluded read while skipping retrieve/text export");
    assert.equal(idleRes.messages.find((m) => m.id === "r1")?.text, bigExportRead, "retrieve/text export read must stay untouched by idle-tool-fold");
    assert.ok(idleRes.messages.find((m) => m.id === "r_norm")?.text?.includes("acp-stored"), "normal non-excluded read still archived by idle-tool-fold");
});

test("Fix 3a: runCompressLoop isolates ephemeral acp_retrieve rounds from persistent lastInputTokens while preserving billing & post-fold reality", async () => {
    const cfg = applyCompressSettings(defaultConfig(524_288), 524_288, {
        ccr: { enabled: true, minToolTokens: 50 },
    });
    const core = createCore();
    const rawHistory: CoreMessage[] = [
        { id: "u1", role: "user", contentType: "text", text: "msg1 " + "a".repeat(2_000) },
        { id: "a1", role: "assistant", contentType: "text", text: "msg2 " + "b".repeat(2_000) },
        { id: "c1", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "k1", text: JSON.stringify({ command: "ls" }) },
        { id: "r1", role: "tool", contentType: "tool-result", toolName: "bash", toolCallId: "k1", text: "out1\n".repeat(200) },
        { id: "c2", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "k2", text: JSON.stringify({ command: "pwd" }) },
        { id: "r2", role: "tool", contentType: "tool-result", toolName: "bash", toolCallId: "k2", text: "out2\n".repeat(200) },
        { id: "u2", role: "user", contentType: "text", text: "continue" },
    ];
    const t = core.processTurn({ messages: rawHistory, state: createInitialState(), config: cfg, tokenCount: 280_000, renderTags: "text-only" });
    const ref1 = t.state.messageRefs.byRaw["r1"]!;
    const ref2 = t.state.messageRefs.byRaw["r2"]!;

    // Scenario 1: Round 1 (280K) -> acp_retrieve (320K) -> acp_retrieve (390K) -> text finish
    {
        const session = createSession("fix3a-ephemeral");
        session.state = t.state;
        session.contentStore = t.contentStore;
        storeEffectiveCcr(session, { enabled: true });

        let reqIdx = 0;
        const upstream = http.createServer((_req, res) => {
            reqIdx += 1;
            res.writeHead(200, { "content-type": "text/event-stream" });
            const frame = reqIdx === 1
                ? {
                    candidates: [{ content: { role: "model", parts: [{ functionCall: { id: "q2", name: "acp_retrieve", args: { ref: ref2 } } }] }, finishReason: "STOP" }],
                    usageMetadata: { promptTokenCount: 320_000, candidatesTokenCount: 20, cachedContentTokenCount: 270_000 },
                }
                : {
                    candidates: [{ content: { role: "model", parts: [{ text: "done" }] }, finishReason: "STOP" }],
                    usageMetadata: { promptTokenCount: 390_000, candidatesTokenCount: 30, cachedContentTokenCount: 310_000 },
                };
            res.write(`data: ${JSON.stringify(frame)}\n\n`);
            res.end();
        });
        upstream.listen(0, "127.0.0.1");
        await once(upstream, "listening");
        const port = (upstream.address() as { port: number }).port;
        try {
            const r1Frame = {
                candidates: [{ content: { role: "model", parts: [{ functionCall: { id: "q1", name: "acp_retrieve", args: { ref: ref1 } } }] }, finishReason: "STOP" }],
                usageMetadata: { promptTokenCount: 280_000, candidatesTokenCount: 15, cachedContentTokenCount: 260_000 },
            };
            const reqBody = { contents: [{ role: "user", parts: [{ text: "go" }] }] };
            await withCacheCapture(session, async () => {
                const loop = runCompressLoop(
                    sseStreamFromChunks([`data: ${JSON.stringify(r1Frame)}\n\n`]),
                    {
                        core, config: cfg, messages: t.messages, compressMessages: t.messages, session, log: () => {},
                        upstreamOrigin: `http://127.0.0.1:${port}`, protocol: "google", textProtocol: false, debug: false, visibilityMarkers: false,
                    },
                    reqBody,
                    { url: `http://127.0.0.1:${port}/v1internal:streamGenerateContent`, headers: { "content-type": "application/json" }, model: "gemini-4-neon" },
                    createGoogleAdapter(reqBody, undefined, undefined, "gemini-4-neon"),
                    "",
                );
                for await (const _ of loop) { /* drain */ }
            });
            assert.equal(session.stats.inputTokens, 280_000 + 320_000 + 390_000);
            assert.equal(session.stats.lastInputTokens, 280_000);
            assert.equal(session.stats.contextTokens, 280_000);
            assert.equal(currentContextObservation(session)?.tokens, 280_000);
        } finally {
            upstream.closeAllConnections?.();
            upstream.close();
        }
    }

    // Scenario 2: Round 1 (350K) -> compress+refreshFolded -> Round 2 (150K) -> acp_retrieve -> Round 3 (185K)
    {
        const foldCfg = applyCompressSettings(defaultConfig(524_288), 524_288, {
            ccr: { enabled: true, minToolTokens: 50 },
        });
        foldCfg.preserveRecentMessages = 2;
        foldCfg.compress.minCompressRange = 0;
        const foldCore = createCore();
        const foldHistory: CoreMessage[] = [
            { id: "fu0", role: "user", contentType: "text", text: "msg0 " + "a".repeat(2_000) },
            ...Array.from({ length: 12 }, (_, idx): CoreMessage => ({
                id: `fmid_${idx}`,
                role: idx % 2 === 0 ? "assistant" : "user",
                contentType: "text",
                text: `turn-${idx} ` + "x".repeat(2_000),
            })),
            { id: "c1", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "k1", text: JSON.stringify({ command: "ls" }) },
            { id: "r1", role: "tool", contentType: "tool-result", toolName: "bash", toolCallId: "k1", text: "out1\n".repeat(200) },
            { id: "u2", role: "user", contentType: "text", text: "continue" },
        ];
        const ft = foldCore.processTurn({ messages: foldHistory, state: createInitialState(), config: foldCfg, tokenCount: 350_000, renderTags: "text-only" });
        const session = createSession("fix3a-postfold-ephemeral");
        session.state = ft.state;
        session.contentStore = ft.contentStore;
        storeEffectiveCcr(session, { enabled: true });
        const fRef1 = ft.state.messageRefs.byRaw["r1"]!;
        const mStart = ft.state.messageRefs.byRaw["fmid_0"]!;
        const mEnd = ft.state.messageRefs.byRaw["fmid_9"]!;

        let reqIdx = 0;
        const upstream = http.createServer((_req, res) => {
            reqIdx += 1;
            res.writeHead(200, { "content-type": "text/event-stream" });
            const frame = reqIdx === 1
                ? {
                    candidates: [{ content: { role: "model", parts: [{ functionCall: { id: "q1", name: "acp_retrieve", args: { ref: fRef1 } } }] }, finishReason: "STOP" }],
                    usageMetadata: { promptTokenCount: 150_000, candidatesTokenCount: 20, cachedContentTokenCount: 100_000 },
                }
                : {
                    candidates: [{ content: { role: "model", parts: [{ text: "done post fold" }] }, finishReason: "STOP" }],
                    usageMetadata: { promptTokenCount: 185_000, candidatesTokenCount: 25, cachedContentTokenCount: 145_000 },
                };
            res.write(`data: ${JSON.stringify(frame)}\n\n`);
            res.end();
        });
        upstream.listen(0, "127.0.0.1");
        await once(upstream, "listening");
        const port = (upstream.address() as { port: number }).port;
        const foldLogs: string[] = [];
        try {
            const r1Frame = {
                candidates: [{
                    content: {
                        role: "model",
                        parts: [{
                            functionCall: {
                                id: "cmp1",
                                name: "compress",
                                args: { content: `${mStart}–${mEnd} Summary\nCondensed early history (msg2 aaaa, msg3 cccc, msg4 dddd) with all exact references.` },
                            },
                        }],
                    },
                    finishReason: "STOP",
                }],
                usageMetadata: { promptTokenCount: 350_000, candidatesTokenCount: 40, cachedContentTokenCount: 330_000 },
            };
            const reqBody = { contents: [{ role: "user", parts: [{ text: "go" }] }] };
            await withCacheCapture(session, async () => {
                const loop = runCompressLoop(
                    sseStreamFromChunks([`data: ${JSON.stringify(r1Frame)}\n\n`]),
                    {
                        core: foldCore, config: foldCfg, messages: ft.messages, compressMessages: ft.messages, session, log: (m) => foldLogs.push(m),
                        upstreamOrigin: `http://127.0.0.1:${port}`, protocol: "google", textProtocol: false, debug: false, visibilityMarkers: false,
                        refreshFolded: async (cur) => cur.slice(-3),
                    },
                    reqBody,
                    { url: `http://127.0.0.1:${port}/v1internal:streamGenerateContent`, headers: { "content-type": "application/json" }, model: "gemini-4-neon" },
                    createGoogleAdapter(reqBody, undefined, undefined, "gemini-4-neon"),
                    "",
                );
                for await (const _ of loop) { /* drain */ }
            });
            assert.ok(session.state.blocks.length >= 1, `Scenario 2 must commit a real fold block; logs:\n${foldLogs.join("\n")}`);
            assert.equal(session.stats.inputTokens, 350_000 + 150_000 + 185_000);
            assert.equal(session.stats.lastInputTokens, 150_000);
            assert.equal(session.stats.contextTokens, 150_000);
            assert.equal(currentContextObservation(session)?.tokens, 150_000);
        } finally {
            upstream.closeAllConnections?.();
            upstream.close();
        }
    }

    // Scenario 3: Abort/upstream failure in Round 3 after ephemeral Round 2 still restores persistent baseline (280K)
    {
        const session = createSession("fix3a-ephemeral-abort");
        session.state = t.state;
        session.contentStore = t.contentStore;
        storeEffectiveCcr(session, { enabled: true });

        let reqIdx = 0;
        const upstream = http.createServer((_req, res) => {
            reqIdx += 1;
            if (reqIdx === 1) {
                res.writeHead(200, { "content-type": "text/event-stream" });
                const frame = {
                    candidates: [{ content: { role: "model", parts: [{ functionCall: { id: "q2", name: "acp_retrieve", args: { ref: ref2 } } }] }, finishReason: "STOP" }],
                    usageMetadata: { promptTokenCount: 320_000, candidatesTokenCount: 20, cachedContentTokenCount: 270_000 },
                };
                res.write(`data: ${JSON.stringify(frame)}\n\n`);
                res.end();
            } else {
                res.writeHead(503, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: { message: "transient 503" } }));
            }
        });
        upstream.listen(0, "127.0.0.1");
        await once(upstream, "listening");
        const port = (upstream.address() as { port: number }).port;
        try {
            const r1Frame = {
                candidates: [{ content: { role: "model", parts: [{ functionCall: { id: "q1", name: "acp_retrieve", args: { ref: ref1 } } }] }, finishReason: "STOP" }],
                usageMetadata: { promptTokenCount: 280_000, candidatesTokenCount: 15, cachedContentTokenCount: 260_000 },
            };
            const reqBody = { contents: [{ role: "user", parts: [{ text: "go" }] }] };
            await withCacheCapture(session, async () => {
                const loop = runCompressLoop(
                    sseStreamFromChunks([`data: ${JSON.stringify(r1Frame)}\n\n`]),
                    {
                        core, config: cfg, messages: t.messages, compressMessages: t.messages, session, log: () => {},
                        upstreamOrigin: `http://127.0.0.1:${port}`, protocol: "google", textProtocol: false, debug: false, visibilityMarkers: false,
                    },
                    reqBody,
                    { url: `http://127.0.0.1:${port}/v1internal:streamGenerateContent`, headers: { "content-type": "application/json" }, model: "gemini-4-neon" },
                    createGoogleAdapter(reqBody, undefined, undefined, "gemini-4-neon"),
                    "",
                );
                for await (const _ of loop) { /* drain */ }
            });
            assert.equal(session.stats.lastInputTokens, 280_000);
            assert.equal(session.stats.contextTokens, 280_000);
            assert.equal(currentContextObservation(session)?.tokens, 280_000);
        } finally {
            upstream.closeAllConnections?.();
            upstream.close();
        }
    }
});

test("Fix 3b: prepareGoogle includes latchedNudges, latchedTails, and appended tail in lastLocalTextEstimate, clampOutgoingOutput, and snipSizing without polluting processedMessages", async () => {
    const modelLimit = 20_000;
    // Part 1: lastLocalTextEstimate & clampOutgoingOutput account for latched/tail text
    const { opts: noSnipOpts, kernelConfig: noSnipCfg } = makeGoogleTestOpts("http://127.0.0.1:19998", modelLimit, {
        injectNudge: false,
        outputHeadroomMaxPct: 100,
        batchPrune: { enabled: false },
        ccr: { enabled: true, minToolTokens: 50 },
    });
    const core = createCore();
    const prompts = defaultPrompts;
    const surface = { toolPrompts: {}, promptSections: {}, nudgeSections: {} } as any;

    const contents = makeToolLoopContents(3, 600);
    const body = {
        contents,
        systemInstruction: { parts: [{ text: "system base" }] },
        generationConfig: { maxOutputTokens: 16_000 },
    };

    // Baseline run without latches/tails
    const sBase = createSession("fix3b-base");
    const pBase = await prepareGoogle(
        body,
        noSnipOpts,
        core,
        noSnipCfg,
        prompts,
        surface,
        () => {},
        sBase,
        false,
        modelLimit,
        "gemini-4-hydrogen-tiered-xhigh",
        true,
        false,
        "http://127.0.0.1:19998",
        fakeReq(),
    );

    // Run with big latched nudge, latched tail, and a newly attached pending retrieval tail
    const sLatched = createSession("fix3b-latched");
    const pSeed = await prepareGoogle(
        body,
        noSnipOpts,
        core,
        noSnipCfg,
        prompts,
        surface,
        () => {},
        sLatched,
        false,
        modelLimit,
        "gemini-4-hydrogen-tiered-xhigh",
        true,
        false,
        "http://127.0.0.1:19998",
        fakeReq(),
    );
    const anchorId = pSeed.processedMessages[pSeed.processedMessages.length - 1]!.id;
    const bigLatchText = "LATCHED_NUDGE_AND_TAIL_PADDING ".repeat(250);
    commitLatchedNudge(sLatched.metadata, { anchorId, text: bigLatchText });
    commitLatchedTail(sLatched.metadata, { anchorId, text: bigLatchText });
    sLatched.pendingRetrievals.push({
        ref: "m00001",
        tokens: 825,
        chars: 3_300,
        queuedAt: Date.now(),
        injection: { id: "ret_tail", role: "user", contentType: "text", text: "DEFERRED_TAIL_PADDING ".repeat(150) },
        deferredProxy: true,
    });

    delete sLatched.stats.lastInputTokensSource;
    sLatched.stats.lastInputTokens = 0;

    const pLatched = await prepareGoogle(
        body,
        noSnipOpts,
        core,
        noSnipCfg,
        prompts,
        surface,
        () => {},
        sLatched,
        false,
        modelLimit,
        "gemini-4-hydrogen-tiered-xhigh",
        true,
        false,
        "http://127.0.0.1:19998",
        fakeReq(),
    );

    const procJoined = pLatched.processedMessages.map((m) => m.text ?? "").join("\n");
    assert.ok(!procJoined.includes("LATCHED_NUDGE_AND_TAIL_PADDING"));
    assert.ok(!procJoined.includes("DEFERRED_TAIL_PADDING"));

    const plainEstimate =
        estimateCoreMessages(pLatched.processedMessages) +
        countSystemAndToolsTokens((pLatched.google?.system ?? ""), pLatched.parsedBody && (pLatched.parsedBody as any).tools);
    assert.ok(
        (sLatched.stats.lastLocalTextEstimate ?? 0) > plainEstimate + 2_000,
        `expected lastLocalTextEstimate (${sLatched.stats.lastLocalTextEstimate}) to include latched/tail mass above plain (${plainEstimate})`,
    );
    assert.ok((sLatched.stats.lastLocalTextEstimate ?? 0) > (sBase.stats.lastLocalTextEstimate ?? 0) + 2_000);

    const baseMaxOut = (pBase.parsedBody as any).generationConfig.maxOutputTokens as number;
    const latchedMaxOut = (pLatched.parsedBody as any).generationConfig.maxOutputTokens as number;
    assert.ok(latchedMaxOut < baseMaxOut, `expected clampOutgoingOutput (${latchedMaxOut}) < baseline (${baseMaxOut})`);

    // Part 2: estimate-grade snipSizing counts live latchedNudges/latchedTails
    // Base payload (~2.1K tokens) is below 25% of 20K (5K), whereas adding ~4.2K latched mass crosses 25% and triggers snip
    const { opts: snipOpts, kernelConfig: snipCfg } = makeGoogleTestOpts("http://127.0.0.1:19998", modelLimit, {
        injectNudge: false,
        outputHeadroomMaxPct: 0,
        batchPrune: {
            enabled: true,
            snipEnabled: true,
            idleColdMinutes: 0,
            minSavingsTokens: 50,
            snipTriggerRatio: 0.25,
            snipTargetRatio: 0.12,
            snipKeepRecentMessages: 2,
            snipMinToolTokens: 10,
        },
        ccr: { enabled: true, minToolTokens: 5_000 },
    });
    const snipBody = {
        contents: makeToolLoopContents(5, 1_600),
        systemInstruction: { parts: [{ text: "system base" }] },
        generationConfig: { maxOutputTokens: 16_000 },
    };
    const snipCore = createCore();
    const sSnipBase = createSession("fix3b-snip-base");
    sSnipBase.metadata.anonymousPrefixAffinity = true;
    storeEffectiveCcr(sSnipBase, { enabled: true, minToolTokens: 5_000 });
    const pSnipBase = await prepareGoogle(
        snipBody, snipOpts, snipCore, snipCfg, prompts, surface, () => {},
        sSnipBase, false, modelLimit, "gemini-4-hydrogen-tiered-xhigh", true, false, "http://127.0.0.1:19998", fakeReq(),
    );
    assert.equal((sSnipBase.metadata.batchPrune as any)?.commits ?? 0, 0, "unlatched baseline stays below 25% trigger");
    assert.equal(pSnipBase.processedMessages.length, 11);

    const sSnipLatched = createSession("fix3b-snip-latched");
    sSnipLatched.metadata.anonymousPrefixAffinity = true;
    storeEffectiveCcr(sSnipLatched, { enabled: true, minToolTokens: 5_000 });
    await prepareGoogle(
        snipBody, snipOpts, snipCore, snipCfg, prompts, surface, () => {},
        sSnipLatched, false, modelLimit, "gemini-4-hydrogen-tiered-xhigh", true, false, "http://127.0.0.1:19998", fakeReq(),
    );
    const snipAnchor = pSnipBase.processedMessages[pSnipBase.processedMessages.length - 1]!.id;
    commitLatchedNudge(sSnipLatched.metadata, { anchorId: snipAnchor, text: "LATCHED_SNIP_TRIGGER ".repeat(800) });
    delete sSnipLatched.stats.lastInputTokensSource;
    sSnipLatched.stats.lastInputTokens = 0;
    const snipLogs: string[] = [];
    await prepareGoogle(
        snipBody, snipOpts, snipCore, snipCfg, prompts, surface, (_lvl, msg) => snipLogs.push(msg),
        sSnipLatched, false, modelLimit, "gemini-4-hydrogen-tiered-xhigh", true, false, "http://127.0.0.1:19998", fakeReq(),
    );
    assert.ok(
        ((sSnipLatched.metadata.batchPrune as any)?.commits ?? 0) > 0,
        `estimate-grade snipSizing must include latched nudge mass and fire emergency-snip; ledger=${JSON.stringify(sSnipLatched.metadata.batchPrune)} logs=\n${snipLogs.join("\n")}`,
    );
});

test("Google slim nudge: omits duplicate 7.6KB philosophy/how-to-compress rules when standing systemInstruction carries them, while honoring explicit pack overrides", async () => {
    const modelLimit = 20_000;
    const { opts, kernelConfig } = makeGoogleTestOpts("http://127.0.0.1:19998", modelLimit, {
        injectNudge: true,
        outputHeadroomMaxPct: 0,
        maxContextLimit: "50%",
        emergencyThresholdPercent: "85%",
        nudgeMinUsage: "10%",
        nudgeGrowthTokens: 200,
        tierNudgeTokens: { t1: 200 },
        batchPrune: { enabled: false },
        ccr: { enabled: false },
    });
    const core = createCore();
    const prompts = defaultPrompts;
    const contents = makeToolLoopContents(14, 3_000);
    const body = {
        contents,
        systemInstruction: { parts: [{ text: "system base" }] },
    };

    // 1. Default surface: standing systemInstruction carries full rules -> nudge is slim (<2.5KB)
    const sSlim = createSession("google-slim-nudge-default");
    sSlim.stats.requests = 1;
    sSlim.stats.lastInputTokens = 12_000;
    sSlim.stats.lastInputTokensSource = "usage";
    sSlim.state.nudge.lastPerMessageNudgeTokens = 1_000;
    const pSlim = await prepareGoogle(
        body, opts, core, kernelConfig, prompts, { toolPrompts: {}, promptSections: {}, nudgeSections: {} } as any,
        () => {}, sSlim, false, modelLimit, "gemini-4-neon-xhigh", true, false, "http://127.0.0.1:19998", fakeReq(),
    );
    const slimNudge = pSlim.pendingNudgeLatch?.text ?? "";
    assert.ok(slimNudge.length > 0, `nudge must be delivered and pending latch (outcome=${pSlim.nudgeOutcome})`);
    assert.ok(slimNudge.length < 2_500, `slim Google nudge must stay compact (<2500 chars), got ${slimNudge.length}`);
    assert.ok(slimNudge.includes("Context limit reached"), "emergency header retained");
    assert.ok(slimNudge.includes("Follow the Compression Philosophy & HOW TO COMPRESS rules in the system prompt."), "points back to standing system prompt");
    assert.ok(slimNudge.includes("[ACP marker integrity:"), "preserves marker-integrity anchor for isNudgeEchoText");
    assert.ok(!slimNudge.includes("KEEP VERBATIM"), "must not duplicate 6.5KB HOW TO COMPRESS body");
    assert.ok(!slimNudge.includes("Compression Philosophy:\n"), "must not duplicate 1.2KB Compression Philosophy body");
    const sysText = JSON.stringify((pSlim.parsedBody as any).systemInstruction);
    assert.ok(sysText.includes("KEEP VERBATIM") && sysText.includes("Compression Philosophy:"), "full rules remain standing in systemInstruction");

    // 2. Explicit surface.nudgeSections override still wins over slim defaults
    const sCustom = createSession("google-slim-nudge-override");
    sCustom.stats.requests = 1;
    sCustom.stats.lastInputTokens = 12_000;
    sCustom.stats.lastInputTokensSource = "usage";
    sCustom.state.nudge.lastPerMessageNudgeTokens = 1_000;
    const pCustom = await prepareGoogle(
        body, opts, core, kernelConfig, prompts,
        { toolPrompts: {}, promptSections: {}, nudgeSections: { howToCompress: "CUSTOM-PACK-HOWTO" } } as any,
        () => {}, sCustom, false, modelLimit, "gemini-4-neon-xhigh", true, false, "http://127.0.0.1:19998", fakeReq(),
    );
    const customNudge = pCustom.pendingNudgeLatch?.text ?? "";
    assert.ok(customNudge.includes("CUSTOM-PACK-HOWTO"), "explicit surface.nudgeSections.howToCompress must override slim default");
});

test("compactPrompt: parses/merges cleanly, cuts Google standing system+tools by >50% without Pi inline:true drift, and is enabled in bili-antigravity.json", async () => {
    const rawCfg = JSON.parse(readFileSync(CONFIG_JSON, "utf8")) as Record<string, any>;
    const parsedGlobal = parseCompressSettings(rawCfg.compress);
    assert.ok(parsedGlobal);
    assert.equal(parsedGlobal.compactPrompt, true, "bili-antigravity.json must enable compactPrompt");
    assert.equal(parseCompressSettings({ compactPrompt: "yes" as any }), undefined, "non-boolean compactPrompt must fail validation");
    assert.equal(mergeCompress({ compactPrompt: true }, { compactPrompt: false }, undefined).compactPrompt, false);

    const compRes = resolveCompressSurfaceDetailed({ compactPrompt: true, anchoredSummary: true, selfCompactRubric: true });
    assert.equal(compRes.packName, "compact");

    const modelLimit = 200_000;
    const { opts, kernelConfig } = makeGoogleTestOpts("http://127.0.0.1:19998", modelLimit, {
        injectNudge: false,
        batchPrune: { enabled: false },
        ccr: { enabled: true, minToolTokens: 24_000 },
    });
    const core = createCore();
    const prompts = defaultPrompts;
    const body = {
        contents: makeToolLoopContents(3, 400),
        systemInstruction: { parts: [{ text: "client base system" }] },
    };

    const sDef = createSession("compact-prompt-default");
    storeEffectiveCcr(sDef, { enabled: true, minToolTokens: 24_000 });
    const pDef = await prepareGoogle(
        body, opts, core, kernelConfig, prompts, {} as any,
        () => {}, sDef, false, modelLimit, "gemini-4-neon-xhigh", true, false, "http://127.0.0.1:19998", fakeReq(),
    );

    const sComp = createSession("compact-prompt-enabled");
    storeEffectiveCcr(sComp, { enabled: true, minToolTokens: 24_000 });
    const pComp = await prepareGoogle(
        body, opts, core, kernelConfig, prompts, compRes.surface,
        () => {}, sComp, false, modelLimit, "gemini-4-neon-xhigh", true, false, "http://127.0.0.1:19998", fakeReq(),
    );

    const defSys = JSON.stringify((pDef.parsedBody as any).systemInstruction);
    const defTools = JSON.stringify((pDef.parsedBody as any).tools);
    const compSys = JSON.stringify((pComp.parsedBody as any).systemInstruction);
    const compTools = JSON.stringify((pComp.parsedBody as any).tools);
    const defTotal = defSys.length + defTools.length;
    const compTotal = compSys.length + compTools.length;

    assert.ok(compTotal < defTotal * 0.52, `compactPrompt must cut standing system+tools by ~50%+, got ${compTotal} vs ${defTotal}`);
    assert.ok(!compSys.includes("inline: true") && !compTools.includes("inline: true"), "proxy compact surface must never advertise Pi-only inline:true");
    assert.ok(compSys.includes("KEEP VERBATIM"), "load-bearing verbatim rules preserved");
    assert.ok(compSys.includes("ANCHORED SUMMARY STRUCTURE"), "anchoredSummary slot preserved");
    assert.ok(compSys.includes("Self-Compact Trigger Rubric"), "selfCompactRubric preserved");
    assert.ok(compSys.includes("prefix cache"), "compactPrompt carries cache-rebill pricing (#8218)");
    assert.ok(compSys.includes("fold its consumed whole, not a sliver"), "compactPrompt carries whole-range nudge guidance (#8218)");
    assert.ok(compSys.includes("User status stays historical"), "compactPrompt carries user-status historical guidance (#8325)");
    assert.ok(compSys.includes("MEDIA REFS"), "media re-access handle preservation rule kept");
    assert.ok(compTools.includes("toFile"), "proxy decompress toFile param preserved");
    assert.ok(compTools.includes("acp_retrieve"), "CCR retrieve tool preserved with compact schema");
});

test("separateOutputBudget: skips window-subtraction clamp for outputHeadroomMaxPct=0 / bare v1internal (prevents 420K-444K xhigh MAX_TOKENS starvation), enforces ceiling, and re-engages on provenCompletionWall", async () => {
    const WINDOW = 524_288;
    const CEILING = 262_144;
    const USAGE_84PCT = 440_562; // exact 5c4a2b33 incident point (previously crushed 262144 -> 6186)

    // 1. Unit: clampOutgoingOutput with separateOutputBudget=true leaves <= ceiling untouched
    {
        const body: Record<string, unknown> = { generationConfig: { maxOutputTokens: CEILING } };
        const clampedEvents: Array<{ raw: number; capped: number }> = [];
        clampOutgoingOutput(
            body,
            "generationConfig.maxOutputTokens",
            {
                systemText: "",
                tools: [],
                processedMessages: [],
                lastInputTokens: USAGE_84PCT,
                lastInputTokensSource: "usage",
                nativeWindow: WINDOW,
                imageTokens: 0,
                knownOutputCeiling: CEILING,
                separateOutputBudget: true,
            },
            "unit-sep-untouched",
            () => {},
            (c) => clampedEvents.push({ raw: c.raw, capped: c.capped }),
        );
        assert.equal((body.generationConfig as any).maxOutputTokens, CEILING, "separate output budget must not crush 262K at 84% soft window");
        assert.equal(clampedEvents.length, 0);
    }

    // 2. Unit: separateOutputBudget=true still enforces hard knownOutputCeiling (#3833)
    {
        const body: Record<string, unknown> = { generationConfig: { maxOutputTokens: 300_000 } };
        const clampedEvents: Array<{ raw: number; capped: number; planningInput: number }> = [];
        clampOutgoingOutput(
            body,
            "generationConfig.maxOutputTokens",
            {
                systemText: "",
                tools: [],
                processedMessages: [],
                lastInputTokens: USAGE_84PCT,
                lastInputTokensSource: "usage",
                nativeWindow: WINDOW,
                imageTokens: 0,
                knownOutputCeiling: CEILING,
                separateOutputBudget: true,
            },
            "unit-sep-ceiling",
            () => {},
            (c) => clampedEvents.push({ raw: c.raw, capped: c.capped, planningInput: c.planningInput }),
        );
        assert.equal((body.generationConfig as any).maxOutputTokens, CEILING, "hard model output ceiling still binds");
        assert.deepEqual(clampedEvents, [{ raw: 300_000, capped: CEILING, planningInput: USAGE_84PCT }]);
    }

    // 3. prepareGoogle: outputHeadroomMaxPct=0 skips window clamp; provenCompletionWall re-engages it
    {
        const origin = "http://127.0.0.1:19997";
        const { opts: rawOpts, kernelConfig } = makeGoogleTestOpts(origin, WINDOW, {
            injectNudge: false,
            outputHeadroomMaxPct: 0,
            batchPrune: { enabled: false },
            ccr: { enabled: false },
        });
        const opts: ProxyOptions = {
            ...rawOpts,
            routes: {
                ...rawOpts.routes,
                [origin]: {
                    ...(rawOpts.routes[origin] ?? {}),
                    models: { "gemini-4-hydrogen-tiered-xhigh": { context: WINDOW, output: CEILING } },
                },
            },
        };
        const core = createCore();
        const body = {
            contents: makeToolLoopContents(4, 400),
            systemInstruction: { parts: [{ text: "sys" }] },
            generationConfig: { maxOutputTokens: CEILING },
        };
        const s = createSession("prep-sep-output");
        s.stats.lastInputTokens = USAGE_84PCT;
        s.stats.lastInputTokensSource = "usage";

        const pSep = await prepareGoogle(
            body, opts, core, kernelConfig, defaultPrompts, {} as any,
            () => {}, s, false, WINDOW, "gemini-4-hydrogen-tiered-xhigh", true, false, origin, fakeReq(),
        );
        assert.equal((pSep.parsedBody as any).generationConfig.maxOutputTokens, CEILING, "outputHeadroomMaxPct=0 keeps full 262K maxOutputTokens at 440K/524K");

        // Upstream 400 proves a combined input+output wall -> window clamp re-engages immediately
        s.stats.provenCompletionWall = 64_000;
        s.stats.provenCompletionWallOrigin = origin;
        s.stats.provenCompletionWallModel = "gemini-4-hydrogen-tiered-xhigh";
        const pProven = await prepareGoogle(
            body, opts, core, kernelConfig, defaultPrompts, {} as any,
            () => {}, s, false, WINDOW, "gemini-4-hydrogen-tiered-xhigh", true, false, origin, fakeReq(),
        );
        assert.ok(
            ((pProven.parsedBody as any).generationConfig.maxOutputTokens as number) < CEILING,
            `provenCompletionWall must re-engage window clamp, got ${(pProven.parsedBody as any).generationConfig.maxOutputTokens}`,
        );
    }

    // 4. Live HTTP v1internal: bare v1internal (no explicit outputHeadroomMaxPct) keeps 262K at 84%; explicit outputHeadroomMaxPct=0.25 clamps
    const seenMaxOut: number[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as any;
            seenMaxOut.push(parsed.request?.generationConfig?.maxOutputTokens);
            res.writeHead(200, { "content-type": "text/event-stream" });
            const frame = {
                response: {
                    candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
                    usageMetadata: { promptTokenCount: USAGE_84PCT, candidatesTokenCount: 10, cachedContentTokenCount: 420_000 },
                },
            };
            res.write(`data: ${JSON.stringify(frame)}\n\n`);
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upPort = (upstream.address() as { port: number }).port;
    const upUrl = `http://127.0.0.1:${upPort}`;

    const runLiveCheck = async (explicitHeadroomPct: number | undefined, convId: string): Promise<number> => {
        _resetSessionsForTest();
        _setStoreForTest(new SessionStore({ enabled: false }));
        const baseOpts = loadOptions({});
        const kCfg = applyCompressSettings(defaultConfig(WINDOW), WINDOW, { modelContextLimit: WINDOW });
        const opts: ProxyOptions = {
            ...baseOpts,
            host: "127.0.0.1",
            port: 0,
            upstream: upUrl,
            routes: {
                [upUrl]: {
                    compress: {
                        modelContextLimit: WINDOW,
                        ...(explicitHeadroomPct !== undefined ? { outputHeadroomMaxPct: explicitHeadroomPct } : {}),
                    },
                    models: {
                        "gemini-4-hydrogen-tiered-xhigh": { context: WINDOW, output: CEILING },
                    },
                },
            },
            kernelConfig: kCfg,
            compress: {
                ...baseOpts.compress,
                injectTool: true,
                injectNudge: false,
                batchPrune: { enabled: false },
            },
            log: false,
            logFile: "off",
            autoUpdate: false,
            autoRestartOnUpdate: false,
            advisoryCheck: false,
            releaseNotesCheck: false,
            mitm: { enabled: false, domains: [] },
        };
        const proxy = await startServer(opts);
        if (!proxy.listening) await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;
        try {
            const payload = (extraMsg?: string) => ({
                project: "test-project",
                requestId: `agent/${convId}`,
                model: "gemini-4-hydrogen-tiered-xhigh",
                userAgent: "antigravity",
                requestType: "agent",
                request: {
                    contents: extraMsg
                        ? [...makeToolLoopContents(2, 400), { role: "model", parts: [{ text: "ok" }] }, { role: "user", parts: [{ text: extraMsg }] }]
                        : makeToolLoopContents(2, 400),
                    systemInstruction: { parts: [{ text: `sys\n<user_information>\nConversation ID: ${convId}\n</user_information>` }] },
                    generationConfig: { maxOutputTokens: CEILING },
                    tools: [{ functionDeclarations: [{ name: "read_file", description: "r", parameters: { type: "OBJECT", properties: {} } }] }],
                },
            });
            const url = `http://127.0.0.1:${proxyPort}/bili/${upUrl}/v1internal:streamGenerateContent?alt=sse`;
            // Turn 1 seeds lastInputTokens = 440,562 (usage)
            const r1 = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "user-agent": "antigravity/2.0" }, body: JSON.stringify(payload()) });
            await r1.text();
            assert.equal(r1.status, 200);
            // Turn 2 runs with lastInputTokens = 440,562 / 524,288
            const before = seenMaxOut.length;
            const r2 = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "user-agent": "antigravity/2.0" }, body: JSON.stringify(payload("next")) });
            await r2.text();
            assert.equal(r2.status, 200);
            return seenMaxOut[before]!;
        } finally {
            proxy.closeAllConnections?.();
            await new Promise<void>((resolve) => proxy.close(() => resolve()));
            await closeSessionStorage();
            _resetStoreForTest();
            _resetSessionsForTest();
        }
    };

    try {
        const bareMaxOut = await runLiveCheck(undefined, "22222222-2222-4222-8222-222222222221");
        assert.equal(bareMaxOut, CEILING, `bare v1internal at 440K/524K must preserve maxOutputTokens=${CEILING}, got ${bareMaxOut}`);

        const explicitReserveMaxOut = await runLiveCheck(0.25, "22222222-2222-4222-8222-222222222222");
        assert.ok(explicitReserveMaxOut < CEILING, `explicit outputHeadroomMaxPct=0.25 must still clamp maxOutputTokens, got ${explicitReserveMaxOut}`);
    } finally {
        upstream.closeAllConnections?.();
        upstream.close();
    }
});

test("self-heal nudge-idle: proxy-gated pressure-nudge-gate rounds do not prematurely arm suppress-nudge over live v1internal HTTP", async () => {
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    const WINDOW = 524_288;
    let promptTok = 400_000;
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            const frame = {
                response: {
                    candidates: [{ content: { role: "model", parts: [{ text: "working..." }] }, finishReason: "STOP" }],
                    usageMetadata: { promptTokenCount: promptTok, candidatesTokenCount: 20, cachedContentTokenCount: promptTok - 1000 },
                },
            };
            res.write(`data: ${JSON.stringify(frame)}\n\n`);
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upPort = (upstream.address() as { port: number }).port;
    const upUrl = `http://127.0.0.1:${upPort}`;

    const baseOpts = loadOptions({});
    const kCfg = applyCompressSettings(defaultConfig(WINDOW), WINDOW, {
        modelContextLimit: WINDOW,
        maxContextLimit: "78%",
        emergencyThresholdPercent: "90%",
        nudgeMinUsage: "62%",
        nudgeGrowthTokens: 180_000,
        tierNudgeTokens: { t1: 1_000 },
    }) as Config;
    kCfg.preserveRecentMessages = 4;
    kCfg.compress.minCompressRange = 2;
    const opts: ProxyOptions = {
        ...baseOpts,
        host: "127.0.0.1",
        port: 0,
        upstream: upUrl,
        routes: {
            [upUrl]: {
                compress: {
                    modelContextLimit: WINDOW,
                    maxContextLimit: "78%",
                    emergencyThresholdPercent: "90%",
                    outputHeadroomMaxPct: 0,
                    nudgeMinUsage: "62%",
                    nudgeGrowthTokens: 180_000,
                    tierNudgeTokens: { t1: 1_000 },
                    batchPrune: { enabled: false },
                },
                models: {
                    "gemini-4-hydrogen-tiered-xhigh": { context: WINDOW, output: 262_144 },
                },
            },
        },
        modelContextLimit: WINDOW,
        kernelConfig: kCfg,
        compress: {
            ...baseOpts.compress,
            injectTool: true,
            injectNudge: true,
            maxContextLimit: "78%",
            emergencyThresholdPercent: "90%",
            outputHeadroomMaxPct: 0,
            nudgeMinUsage: "62%",
            nudgeGrowthTokens: 180_000,
            tierNudgeTokens: { t1: 1_000 },
            batchPrune: { enabled: false },
        },
        log: false,
        logFile: "off",
        autoUpdate: false,
        autoRestartOnUpdate: false,
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    };

    let proxy: Awaited<ReturnType<typeof startServer>> | undefined;
    const convId = "33333333-3333-4333-8333-333333333333";

    try {
        proxy = await startServer(opts);
        if (!proxy.listening) await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;
        let history = makeToolLoopContents(16, 8_000);
        const send = async (label: string, nextPromptTok: number) => {
            promptTok = nextPromptTok;
            history = [
                ...history,
                { role: "model", parts: [{ functionCall: { id: `call_${label}`, name: "read_file", args: { path: `src/${label}.ts` } }, thoughtSignature: `sig_${label}` }] },
                { role: "user", parts: [{ functionResponse: { id: `call_${label}`, name: "read_file", response: { content: `out ${label} ` + "x".repeat(1_500) } } }] },
            ];
            const r = await fetch(`http://127.0.0.1:${proxyPort}/bili/${upUrl}/v1internal:streamGenerateContent?alt=sse`, {
                method: "POST",
                headers: { "content-type": "application/json", "user-agent": "antigravity/2.0" },
                body: JSON.stringify({
                    project: "test-project",
                    requestId: `agent/${convId}`,
                    model: "gemini-4-hydrogen-tiered-xhigh",
                    userAgent: "antigravity",
                    requestType: "agent",
                    request: {
                        contents: history,
                        systemInstruction: { parts: [{ text: `sys\n<user_information>\nConversation ID: ${convId}\n</user_information>` }] },
                        generationConfig: { maxOutputTokens: 262_144 },
                        tools: [{ functionDeclarations: [{ name: "read_file", description: "r", parameters: { type: "OBJECT", properties: { path: { type: "STRING" } } } }] }],
                    },
                }),
            });
            await r.text();
            assert.equal(r.status, 200);
        };

        // Turn 1: seed baseline at 418K (79.7%, over maxContextLimit 78%) -> Turn 2 injects 1st over-limit nudge and arms pressure-nudge-gate (+180K)
        await send("t1", 418_000);
        await send("t2", 422_000);
        const session = getSession(convId)!;
        assert.equal(readLatchedNudges(session.metadata).length, 1, "Turn 2 should inject & latch the 1st over-limit nudge");
        assert.ok(session.metadata.pressureNudgeGate, "pressure-nudge-gate must be armed after Turn 2");

        // Turns 3..7: 5 consecutive turns at 81%-84% (+3K..+15K, below the ~31.5K band-capped step) held by pressure-nudge-gate
        for (let i = 3; i <= 7; i++) {
            await send(`t${i}`, 422_000 + (i - 2) * 3_000);
        }
        assert.equal(readLatchedNudges(session.metadata).length, 1, "pressure-nudge-gate must hold all 5 repeat turns without injecting new nudges");
        assert.equal(nudgeSuppressed(session), false, "5 proxy-gated rounds must NOT arm self-heal suppress-nudge");
        assert.equal(session.metadata.selfHeal, undefined, "selfHeal metadata must remain unarmed after gated-only streak");

        // Turn 8 settles 456K (+38K over Turn 2's 418K baseline >= 31,457 band-capped step, still 87% < 90% emergency);
        // Turn 9 prepares with that 456K baseline and re-arms a 2nd OVER-LIMIT nudge instead of deadlocking until +180K (598K > 100%).
        await send("t8", 456_000);
        await send("t9", 458_000);
        assert.equal(readLatchedNudges(session.metadata).length, 2, "band-capped pressure-nudge-gate must re-arm a 2nd over-limit nudge after >=31.5K growth");
    } finally {
        proxy?.closeAllConnections?.();
        upstream.closeAllConnections?.();
        if (proxy) await new Promise<void>((resolve) => proxy!.close(() => resolve()));
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        await closeSessionStorage();
        _resetStoreForTest();
        _resetSessionsForTest();
    }
});

test("ephemeral baseline restore log: routes >=10K delta to ctx.log once and keeps <10K delta off ctx.log", async () => {
    const core = createCore();
    const baseCfg = defaultConfig(500_000);
    const cfg: Config = {
        ...baseCfg,
        ccr: { ...baseCfg.ccr, enabled: true, toolName: "acp_retrieve", minToolTokens: 50, maxHeadChars: 80, maxPreviewChars: 80, exemptErrors: true, excludeTools: [] },
    };
    const bigTool = "LOG_DEDUP_DATA ".repeat(200);
    const msgs: CoreMessage[] = [
        { id: "u0", role: "user", contentType: "text", text: "inspect" },
        { id: "a0", role: "assistant", contentType: "tool-call", text: "read_file", toolName: "read_file", toolCallId: "c0" },
        { id: "t0", role: "tool", contentType: "tool-result", text: bigTool, toolName: "read_file", toolCallId: "c0" },
        { id: "a1", role: "assistant", contentType: "text", text: "ok" },
    ];
    const t = core.processTurn({ messages: msgs, state: createInitialState(), config: cfg, tokenCount: 10_000, renderTags: "text-only" });
    const ref0 = t.state.messageRefs.byRaw["t0"]!;

    const runScenario = async (r1Prompt: number, r2Prompt: number, mode: "normal" | "missing" | "overtaken" = "normal"): Promise<string[]> => {
        const newer = mode === "overtaken" ? 345_000 : 0;
        const session = createSession(`baseline-log-${r2Prompt - r1Prompt}`);
        session.state = t.state;
        session.contentStore = t.contentStore;
        storeEffectiveCcr(session, { enabled: true });

        const upstream = http.createServer((_req, res) => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            const frame = {
                candidates: [{ content: { role: "model", parts: [{ text: "done" }] }, finishReason: "STOP" }],
                usageMetadata: mode === "missing" ? undefined : { promptTokenCount: r2Prompt, candidatesTokenCount: 20, cachedContentTokenCount: r1Prompt },
            };
            res.write(`data: ${JSON.stringify(frame)}\n\n`);
            res.end();
        });
        upstream.listen(0, "127.0.0.1");
        await once(upstream, "listening");
        const port = (upstream.address() as { port: number }).port;
        const logs: string[] = [];
        try {
            const r1Frame = {
                candidates: [{ content: { role: "model", parts: [{ functionCall: { id: "q1", name: "acp_retrieve", args: { ref: ref0 } } }] }, finishReason: "STOP" }],
                usageMetadata: { promptTokenCount: r1Prompt, candidatesTokenCount: 15, cachedContentTokenCount: r1Prompt - 1_000 },
            };
            const reqBody = { contents: [{ role: "user", parts: [{ text: "go" }] }] };
            await withCacheCapture(session, async () => {
                const loop = runCompressLoop(
                    sseStreamFromChunks([`data: ${JSON.stringify(r1Frame)}\n\n`]),
                    {
                        core, config: cfg, messages: t.messages, compressMessages: t.messages, session, log: (m) => logs.push(m),
                        onTurnCleanComplete: () => {
                            if (!newer) return;
                            nextSendSeq(session);
                            settleUsageReport(session, { total: newer, reportedCached: 100_000 });
                        },
                        upstreamOrigin: `http://127.0.0.1:${port}`, protocol: "google", textProtocol: false, debug: false, visibilityMarkers: false,
                    },
                    reqBody,
                    { url: `http://127.0.0.1:${port}/v1internal:streamGenerateContent`, headers: { "content-type": "application/json" }, model: "gemini-4-neon" },
                    createGoogleAdapter(reqBody, undefined, undefined, "gemini-4-neon"),
                    "",
                );
                for await (const _ of loop) { /* drain */ }
            });
            assert.equal(session.stats.lastInputTokens, newer || r1Prompt);
            assert.equal(session.stats.contextTokensSource, "usage");
            assert.equal(currentContextObservation(session)?.source, "usage");
            assert.equal(currentContextObservation(session)?.tokens, newer || r1Prompt);
            assert.equal(session.stats.inputTokens, r1Prompt + (mode === "missing" ? 0 : r2Prompt) + newer);
            return logs;
        } finally {
            upstream.closeAllConnections?.();
            upstream.close();
        }
    };

    await runScenario(300_000, 0, "missing");
    await runScenario(300_000, 320_000, "overtaken");
    const bigDeltaLogs = await runScenario(300_000, 325_000);
    assert.equal(
        bigDeltaLogs.filter((l) => l.includes("restored persistent baseline")).length,
        1,
        `delta>=10K must emit exactly one ctx.log line, got: ${JSON.stringify(bigDeltaLogs)}`,
    );

    const smallDeltaLogs = await runScenario(300_000, 302_000);
    assert.equal(
        smallDeltaLogs.filter((l) => l.includes("restored persistent baseline")).length,
        0,
        `delta<10K must stay at debug logger only (not info ctx.log), got: ${JSON.stringify(smallDeltaLogs)}`,
    );
});

test("computePressureGrowthStep: caps large growthFloor to half the maxContextLimit->emergency band without raising small floors", () => {
    // Gemini 524K (78% -> 90%, growthFloor=180K): half-band = round(524288 * 0.12 * 0.5) = 31,457
    assert.equal(computePressureGrowthStep(524_288, 0.78, 0.90, 180_000), 31_457);
    // Claude 840K (72% -> 88%, growthFloor=200K): half-band = round(840000 * 0.16 * 0.5) = 67,200
    assert.equal(computePressureGrowthStep(840_000, 0.72, 0.88, 200_000), 67_200);
    // Small window 200K (75% -> 90%, growthFloor=180K): half-band 15K floored at 30K
    assert.equal(computePressureGrowthStep(200_000, 0.75, 0.90, 180_000), 30_000);
    // Explicit small growthFloor is never increased by the 30K band floor
    assert.equal(computePressureGrowthStep(524_288, 0.78, 0.90, 15_000), 15_000);
    // Collapsed/invalid band falls back cleanly to configured growthFloor (or 50K default)
    assert.equal(computePressureGrowthStep(524_288, 0.90, 0.90, 120_000), 120_000);
    assert.equal(computePressureGrowthStep(0, 0.78, 0.90, 0), 50_000);
});

test("resetSessionCompression clears stale foldAnchors, foldAnchorOrder, and foldPositions", async () => {
    const { createSession, resetSessionCompression } = await import("../src/session.ts");
    const s = createSession("fold-anchor-reset-test");
    settleUsageReport(s, { total: 135_000, reportedCached: 80_000 });
    s.metadata.foldAnchors = { m1: { r: "user", b: 10 } };
    s.metadata.foldAnchorOrder = ["m1"];
    s.metadata.foldPositions = { ids: ["m1"], canon: ["x"] };
    resetSessionCompression(s);
    assert.equal(s.metadata.foldAnchors, undefined);
    assert.equal(currentContextObservation(s), undefined, "saving a reset session must not revive the old context");
    assert.equal(s.metadata.contextTokensAt, undefined);
    assert.equal(s.metadata.foldAnchorOrder, undefined);
    assert.equal(s.metadata.foldPositions, undefined);
});

test("canGrantSnipYieldNudge and stampPressureNudgeGate enforce one-shot pre-snip yield per reduction epoch and restore cleanly", () => {
    const s = createSession("snip-yield-gate-unit");
    const t0 = 2_000_000;
    assert.equal(canGrantSnipYieldNudge(s), true);

    stampPressureNudgeGate(s, "over-limit", 448_000, t0);
    assert.equal((s.metadata.pressureNudgeGate as Record<string, unknown>).snipYieldGranted, undefined);
    assert.equal(canGrantSnipYieldNudge(s), true);

    const beforeGrant = snapshotPressureNudgeGate(s);
    stampPressureNudgeGate(s, "over-limit", 469_000, t0 + 1_000, { snipYieldGranted: true });
    assert.equal((s.metadata.pressureNudgeGate as Record<string, unknown>).snipYieldGranted, true);
    assert.equal(canGrantSnipYieldNudge(s), false);

    // Subsequent stamp under the same reductionKey preserves snipYieldGranted
    stampPressureNudgeGate(s, "over-limit", 470_500, t0 + 2_000);
    assert.equal((s.metadata.pressureNudgeGate as Record<string, unknown>).snipYieldGranted, true);
    assert.equal(canGrantSnipYieldNudge(s), false);

    // Restore rolls back snipYieldGranted cleanly
    assert.equal(restorePressureNudgeGate(s, beforeGrant), true);
    assert.equal(canGrantSnipYieldNudge(s), true);

    // Grant again, then advance reductionKey via nextBlockId -> resets eligibility
    stampPressureNudgeGate(s, "over-limit", 469_000, t0 + 3_000, { snipYieldGranted: true });
    assert.equal(canGrantSnipYieldNudge(s), false);
    s.state = { ...s.state, nextBlockId: s.state.nextBlockId + 1 };
    assert.equal(canGrantSnipYieldNudge(s), true);
});

test("prepareGoogle coordinates pressure-nudge-gate cooldown with snipYieldToCompress for one-shot pre-snip compress yield", async () => {
    const modelLimit = 524_288;
    const { opts, kernelConfig } = makeGoogleTestOpts("http://127.0.0.1:19999", modelLimit, {
        maxContextLimit: "78%",
        emergencyThresholdPercent: "90%",
        nudgeMinUsage: "62%",
        nudgeGrowthTokens: 180_000,
        tierNudgeTokens: { t1: 1_000 },
        ccr: { enabled: true, minToolTokens: 10_000, excludeTools: [] },
        batchPrune: {
            enabled: true,
            snipEnabled: true,
            snipTriggerRatio: 0.88,
            snipTargetRatio: 0.74,
            snipKeepRecentMessages: 2,
            snipMinToolTokens: 200,
            snipYieldToCompress: true,
            minSavingsTokens: 2_000,
        },
    });
    const core = createCore();
    const prompts = defaultPrompts;
    const surface = { toolPrompts: {}, promptSections: {}, nudgeSections: {} } as any;
    const session = createSession("pre-snip-yield-coord");
    session.metadata.lastModel = "gemini-4-hydrogen-tiered-xhigh";
    storeEffectiveCcr(session, { enabled: true, minToolTokens: 10_000, excludeTools: [] });

    const baseContents = makeToolLoopContents(16, 10_000);
    const makeBody = (extra: number) => {
        const contents = [...baseContents];
        for (let i = 0; i < extra; i++) {
            contents.push(
                { role: "model", parts: [{ functionCall: { id: `ex_${i}`, name: "read_file", args: { path: `src/ex_${i}.ts` } }, thoughtSignature: "sig_ex" }] },
                { role: "user", parts: [{ functionResponse: { id: `ex_${i}`, name: "read_file", response: { content: `ex-${i} ` + "b".repeat(1_200) } } }] },
            );
        }
        return {
            contents,
            systemInstruction: { parts: [{ text: "system base" }] },
            tools: [{
                functionDeclarations: [{
                    name: "read_file",
                    description: "Read a file",
                    parameters: { type: "OBJECT", properties: { path: { type: "STRING" } } },
                }],
            }],
        };
    };

    const verdicts: JudgeVerdict[] = [];
    _setInvariantJudgeForTest(true, (v) => verdicts.push(v));
    try {
    // Turn 1: 448K (85.4% >= 78%, < 88% snipTrigger) -> injects 1st over-limit nudge and arms pressure-nudge-gate
    const logs1: string[] = [];
    settleUsageReport(session, { total: 448_000, reportedCached: 440_000, protocol: "google", upstream: "http://127.0.0.1:19999" });
    const runJudge = (prep: Awaited<ReturnType<typeof prepareGoogle>>) => {
        maybeRunInvariantJudge({
            parsed: prep.parsedBody as Record<string, unknown>,
            originalMessages: prep.judgeBaseline ?? prep.originalMessages,
            body: prep.body,
            protocol: "google",
            sessionId: session.id,
            coveredIds: new Set(session.state.blocks.filter((b) => b.active).flatMap((b) => b.effectiveMessageIds)),
            storedCcrRefs: activeCcrStoredRefs(session.contentStore),
            sanctionedRewrittenIds: new Set([
                ...(activeSanctionedRewriteIds(session.metadata) ?? []),
                ...(prep.sanctionedRewrittenIds ?? []),
            ]),
            ...(prep.sanctionedTailTexts?.length ? { sanctionedTailTexts: new Set(prep.sanctionedTailTexts) } : {}),
            ...(prep.sanctionedLatchedTexts?.length ? { sanctionedLatchedTexts: prep.sanctionedLatchedTexts } : {}),
        });
    };
    const t1 = await prepareGoogle(
        makeBody(0),
        opts,
        core,
        kernelConfig,
        prompts,
        surface,
        (_lvl, msg) => logs1.push(msg),
        session,
        false,
        modelLimit,
        "gemini-4-hydrogen-tiered-xhigh",
        true,
        false,
        "http://127.0.0.1:19999",
        fakeReq(),
    );
    runJudge(t1);
    assert.equal(t1.nudgeOutcome, "injected");
    assert.equal(t1.snipYieldGranted, undefined);
    assert.equal((session.metadata.pressureNudgeGate as Record<string, unknown>).snipYieldGranted, undefined);
    assert.equal(((session.metadata.batchPrune as { commits?: number } | undefined)?.commits ?? 0), 0);

    // Turn 2: 469K (89.45% in [0.88, 0.92), +21K < 31.5K band step) -> bypasses cooldown ONCE, delivers nudge, and defers emergency-snip
    const logs2: string[] = [];
    settleUsageReport(session, { total: 469_000, reportedCached: 460_000, protocol: "google", upstream: "http://127.0.0.1:19999" });
    const t2 = await prepareGoogle(
        makeBody(1),
        opts,
        core,
        kernelConfig,
        prompts,
        surface,
        (_lvl, msg) => logs2.push(msg),
        session,
        false,
        modelLimit,
        "gemini-4-hydrogen-tiered-xhigh",
        true,
        false,
        "http://127.0.0.1:19999",
        fakeReq(),
    );
    runJudge(t2);
    assert.equal(t2.nudgeOutcome, "injected", "pre-snip band must bypass pressure cooldown once so model sees compress nudge");
    assert.equal(t2.snipYieldGranted, true, "one-shot pre-snip yield must flag snipYieldGranted for self-heal deferral");
    assert.ok((t2.sanctionedTailTexts?.length ?? 0) > 0);
    assert.ok(logs2.some((l) => l.includes("[pressure-nudge-gate] bypassing cooldown once for pre-snip compress yield")));
    assert.equal((session.metadata.pressureNudgeGate as Record<string, unknown>).snipYieldGranted, true);
    assert.equal(((session.metadata.batchPrune as { commits?: number } | undefined)?.commits ?? 0), 0, "emergency-snip must defer once while compress nudge is delivered");

    // Turn 3: no fold occurred, stays in [0.88, 0.90) at 470.5K (89.74%) -> NO second bypass and emergency-snip fires as safety net
    const logs3: string[] = [];
    settleUsageReport(session, { total: 470_500, reportedCached: 465_000, protocol: "google", upstream: "http://127.0.0.1:19999" });
    const t3 = await prepareGoogle(
        makeBody(2),
        opts,
        core,
        kernelConfig,
        prompts,
        surface,
        (_lvl, msg) => logs3.push(msg),
        session,
        false,
        modelLimit,
        "gemini-4-hydrogen-tiered-xhigh",
        true,
        false,
        "http://127.0.0.1:19999",
        fakeReq(),
    );
    runJudge(t3);
    assert.equal(t3.nudgeOutcome, "gated", "without a fold, second turn must stay gated rather than bypassing cooldown repeatedly");
    assert.equal(t3.snipYieldGranted, undefined);
    assert.ok(logs3.some((l) => l.includes("gate=emergency-snip")), "emergency-snip must fire as safety net once one-shot yield is spent");
    assert.ok(((session.metadata.batchPrune as { commits?: number } | undefined)?.commits ?? 0) >= 1);
    assert.ok(verdicts.length >= 3, `expected >=3 invariant-judge verdicts across 3 turns, got ${verdicts.length}`);
    for (const v of verdicts) {
        assert.equal(v.ok, true, `unexpected invariant-judge violation across pre-snip/snip turns: ${JSON.stringify(v.violations)}`);
    }
    } finally {
        _setInvariantJudgeForTest(false);
    }
});

test("prepareGoogle coordinates snipYieldGranted with self-heal and skips stale pre-snip nudge when same-turn emergency-snip drops usage below maxContextLimitPct", async () => {
    const modelLimit = 524_288;
    const { opts, kernelConfig } = makeGoogleTestOpts("http://127.0.0.1:19999", modelLimit, {
        maxContextLimit: "78%",
        emergencyThresholdPercent: "90%",
        nudgeMinUsage: "62%",
        nudgeGrowthTokens: 180_000,
        tierNudgeTokens: { t1: 1_000 },
        ccr: { enabled: true, minToolTokens: 100_000, excludeTools: [] },
        batchPrune: {
            enabled: true,
            snipEnabled: true,
            snipTriggerRatio: 0.88,
            snipTargetRatio: 0.74,
            snipKeepRecentMessages: 2,
            snipMinToolTokens: 200,
            snipYieldToCompress: true,
            minSavingsTokens: 2_000,
        },
    });
    const core = createCore();
    const prompts = defaultPrompts;
    const surface = { toolPrompts: {}, promptSections: {}, nudgeSections: {} } as any;

    // Part A: pre-snip yield turn at idleStreak=4 sets snipYieldGranted=true so self-heal stays unarmed
    const sYield = createSession("snip-yield-self-heal-defer");
    sYield.metadata.lastModel = "gemini-4-hydrogen-tiered-xhigh";
    storeEffectiveCcr(sYield, { enabled: true, minToolTokens: 100_000, excludeTools: [] });
    const yieldBody = {
        contents: makeToolLoopContents(16, 10_000),
        systemInstruction: { parts: [{ text: "system base" }] },
    };
    settleUsageReport(sYield, { total: 465_000, reportedCached: 455_000, protocol: "google", upstream: "http://127.0.0.1:19999" });
    for (let i = 0; i < 4; i++) {
        evaluateSelfHealRound(sYield, {
            pluginHeaderPresent: false,
            biliToolsDeclared: false,
            nudgeActive: true,
            biliToolUses: 0,
            degradeAvailable: true,
        }, () => {});
    }
    const prepYield = await prepareGoogle(
        yieldBody,
        opts,
        core,
        kernelConfig,
        prompts,
        surface,
        () => {},
        sYield,
        false,
        modelLimit,
        "gemini-4-hydrogen-tiered-xhigh",
        true,
        false,
        "http://127.0.0.1:19999",
        fakeReq(),
    );
    assert.equal(prepYield.nudgeOutcome, "injected");
    assert.equal(prepYield.snipYieldGranted, true);
    evaluateSelfHealRound(sYield, {
        pluginHeaderPresent: false,
        biliToolsDeclared: false,
        nudgeActive: prepYield.nudgeOutcome === "injected",
        biliToolUses: 0,
        degradeAvailable: true,
        deferIdleSuppress: prepYield.snipYieldGranted === true,
    }, () => {});
    assert.equal(nudgeSuppressed(sYield), false, "feeding snipYieldGranted=true must prevent self-heal suppress-nudge at streak=4");
    evaluateSelfHealRound(sYield, {
        pluginHeaderPresent: false,
        biliToolsDeclared: false,
        nudgeActive: true,
        biliToolUses: 0,
        degradeAvailable: true,
    }, () => {});
    assert.equal(nudgeSuppressed(sYield), true, "next non-yield ignored nudge completes streak=5 and suppresses");

    // Part B1: hardCliff same-turn emergency-snip drops usage from 92.5% to <78% -> stale pre-snip nudge skipped ("gated")
    const sRelieved = createSession("hardcliff-snip-relieves-nudge");
    sRelieved.metadata.lastModel = "gemini-4-hydrogen-tiered-xhigh";
    storeEffectiveCcr(sRelieved, { enabled: true, minToolTokens: 100_000, excludeTools: [] });
    settleUsageReport(sRelieved, { total: 485_000, reportedCached: 470_000, protocol: "google", upstream: "http://127.0.0.1:19999" });
    const logsRelieved: string[] = [];
    const prepRelieved = await prepareGoogle(
        {
            contents: makeToolLoopContents(16, 40_000),
            systemInstruction: { parts: [{ text: "system base" }] },
        },
        opts,
        core,
        kernelConfig,
        prompts,
        surface,
        (_lvl, msg) => logsRelieved.push(msg),
        sRelieved,
        false,
        modelLimit,
        "gemini-4-hydrogen-tiered-xhigh",
        true,
        false,
        "http://127.0.0.1:19999",
        fakeReq(),
    );
    assert.equal(prepRelieved.nudgeOutcome, "gated", "stale pre-snip nudge must be gated when same-turn emergency-snip lowers usage below maxContextLimitPct");
    assert.equal(prepRelieved.sanctionedTailTexts?.length ?? 0, 0, "no nudge text may be appended after same-turn snip relief");
    assert.equal(sRelieved.state.nudge.lastNudgeShownTokens, 0, "lastNudgeShownTokens must roll back when pre-snip nudge is skipped");
    assert.ok(logsRelieved.some((l) => l.includes("skipping stale pre-snip nudge")));

    // Part B2: hardCliff same-turn emergency-snip with small savings leaves post-snip usage >= 78% -> nudge STILL delivered
    const sStillHigh = createSession("hardcliff-snip-still-high");
    sStillHigh.metadata.lastModel = "gemini-4-hydrogen-tiered-xhigh";
    storeEffectiveCcr(sStillHigh, { enabled: true, minToolTokens: 100_000, excludeTools: [] });
    settleUsageReport(sStillHigh, { total: 485_000, reportedCached: 470_000, protocol: "google", upstream: "http://127.0.0.1:19999" });
    const prepStillHigh = await prepareGoogle(
        {
            contents: [
                ...makeToolLoopContents(3, 16_000),
                { role: "user", parts: [{ text: "heavy user prompt " + "x".repeat(20_000) }] },
            ],
            systemInstruction: { parts: [{ text: "system base" }] },
        },
        opts,
        core,
        kernelConfig,
        prompts,
        surface,
        () => {},
        sStillHigh,
        false,
        modelLimit,
        "gemini-4-hydrogen-tiered-xhigh",
        true,
        false,
        "http://127.0.0.1:19999",
        fakeReq(),
    );
    assert.equal(prepStillHigh.nudgeOutcome, "injected", "emergency nudge must still inject when post-snip usage remains >= maxContextLimitPct");
    assert.ok((prepStillHigh.sanctionedTailTexts?.length ?? 0) > 0);
});

test("prepareGoogle yields once across 88%-92% jump (8e7139dd repro) and keeps compress nudge when hardCliff emergency-snip archives excludeTools", async () => {
    const modelLimit = 512_000;
    const { opts, kernelConfig } = makeGoogleTestOpts("http://127.0.0.1:19999", modelLimit, {
        maxContextLimit: "78%",
        emergencyThresholdPercent: "90%",
        nudgeMinUsage: "62%",
        nudgeGrowthTokens: 180_000,
        tierNudgeTokens: { t1: 1_000 },
        ccr: { enabled: true, minToolTokens: 100_000, excludeTools: ["read_file"] },
        batchPrune: {
            enabled: true,
            snipEnabled: true,
            snipTriggerRatio: 0.88,
            snipTargetRatio: 0.74,
            snipKeepRecentMessages: 2,
            snipMinToolTokens: 200,
            snipYieldToCompress: true,
            minSavingsTokens: 2_000,
        },
    });
    const core = createCore();
    const prompts = defaultPrompts;
    const surface = { toolPrompts: {}, promptSections: {}, nudgeSections: {} } as any;

    // 1. Repro 8e7139dd: jump straight to 90.1% (461_167 / 512_000) above truncate.threshold=0.90 but below yieldCliff=0.92.
    //    Turn 1 yields once (no emergency-snip, no lossy emergency-truncate, injects compress nudge);
    //    Turn 2 without fold at 90.5% fires emergency-snip as safety net.
    const sJump = createSession("jump-90pct-yield-once");
    sJump.metadata.lastModel = "gemini-4-hydrogen-tiered-xhigh";
    storeEffectiveCcr(sJump, { enabled: true, minToolTokens: 100_000, excludeTools: ["read_file"] });
    const jumpLogs1: string[] = [];
    settleUsageReport(sJump, { total: 461_167, reportedCached: 398_000, protocol: "google", upstream: "http://127.0.0.1:19999" });
    const p1 = await prepareGoogle(
        {
            contents: makeToolLoopContents(16, 12_000),
            systemInstruction: { parts: [{ text: "system base" }] },
        },
        opts,
        core,
        kernelConfig,
        prompts,
        surface,
        (_lvl, msg) => jumpLogs1.push(msg),
        sJump,
        false,
        modelLimit,
        "gemini-4-hydrogen-tiered-xhigh",
        true,
        false,
        "http://127.0.0.1:19999",
        fakeReq(),
    );
    assert.equal(p1.nudgeOutcome, "injected", "90.1% jump must deliver one-shot pre-snip compress nudge");
    assert.equal(p1.snipYieldGranted, true);
    assert.equal(((sJump.metadata.batchPrune as { commits?: number } | undefined)?.commits ?? 0), 0, "must defer emergency-snip below 92% yieldCliff on Turn 1");
    assert.equal(sJump.state.emergencyTruncateLatch, undefined, "must not lossy-truncate on one-shot yield turn");

    const jumpLogs2: string[] = [];
    settleUsageReport(sJump, { total: 463_500, reportedCached: 455_000, protocol: "google", upstream: "http://127.0.0.1:19999" });
    const p2 = await prepareGoogle(
        {
            contents: [
                ...makeToolLoopContents(16, 12_000),
                { role: "model", parts: [{ functionCall: { id: "ex_j", name: "read_file", args: { path: "src/ex_j.ts" } }, thoughtSignature: "sig_ex_j" }] },
                { role: "user", parts: [{ functionResponse: { id: "ex_j", name: "read_file", response: { content: "more " + "b".repeat(1_200) } } }] },
            ],
            systemInstruction: { parts: [{ text: "system base" }] },
        },
        opts,
        core,
        kernelConfig,
        prompts,
        surface,
        (_lvl, msg) => jumpLogs2.push(msg),
        sJump,
        false,
        modelLimit,
        "gemini-4-hydrogen-tiered-xhigh",
        true,
        false,
        "http://127.0.0.1:19999",
        fakeReq(),
    );
    assert.equal(p2.nudgeOutcome, "gated");
    assert.ok(jumpLogs2.some((l) => l.includes("gate=emergency-snip")), "Turn 2 without fold must fire emergency-snip");
    assert.ok(((sJump.metadata.batchPrune as { commits?: number } | undefined)?.commits ?? 0) >= 1);

    // 2. HardCliff (>= 92%) snip archiving excludeTools (read_file) drops usage < 78%:
    //    must keep the compress nudge so the model folds cleanly instead of triggering
    //    an acp_retrieve storm on the archived code-reading results.
    const sExcl = createSession("hardcliff-snip-exclude-tools-keeps-nudge");
    sExcl.metadata.lastModel = "gemini-4-hydrogen-tiered-xhigh";
    storeEffectiveCcr(sExcl, { enabled: true, minToolTokens: 100_000, excludeTools: ["read_file"] });
    settleUsageReport(sExcl, { total: 475_000, reportedCached: 460_000, protocol: "google", upstream: "http://127.0.0.1:19999" });
    const exclLogs: string[] = [];
    const pExcl = await prepareGoogle(
        {
            contents: makeToolLoopContents(16, 40_000),
            systemInstruction: { parts: [{ text: "system base" }] },
        },
        opts,
        core,
        kernelConfig,
        prompts,
        surface,
        (_lvl, msg) => exclLogs.push(msg),
        sExcl,
        false,
        modelLimit,
        "gemini-4-hydrogen-tiered-xhigh",
        true,
        false,
        "http://127.0.0.1:19999",
        fakeReq(),
    );
    assert.equal(pExcl.nudgeOutcome, "injected", "compress nudge must NOT be suppressed when emergency-snip archived excludeTools");
    assert.ok((pExcl.sanctionedTailTexts?.length ?? 0) > 0);
    assert.ok(exclLogs.some((l) => l.includes("keeping compress nudge so the model folds cleanly")));
    assert.equal(exclLogs.some((l) => l.includes("skipping stale pre-snip nudge")), false);

    // 3. Deferred proxy tool result (e.g. compress receipt) logs under [acp] rather than [ccr] deferred retrieval.
    const sDeferred = createSession("deferred-proxy-log-distinction");
    sDeferred.pendingRetrievals.push({
        ref: "acp_deferred_compress_1",
        tokens: 20,
        chars: 80,
        queuedAt: Date.now(),
        ccr: false,
        deferredProxy: true,
        injection: { id: "acp_deferred_compress_1", role: "user", contentType: "text", toolName: "compress", text: "[bili · compress result]\n[Compressed m00001–m00004]" },
    });
    const deferredLogs: string[] = [];
    await prepareGoogle(
        { contents: [{ role: "user", parts: [{ text: "continue" }] }] },
        opts,
        core,
        kernelConfig,
        prompts,
        surface,
        (_lvl, msg) => deferredLogs.push(msg),
        sDeferred,
        false,
        modelLimit,
        "gemini-4-hydrogen-tiered-xhigh",
        true,
        false,
        "http://127.0.0.1:19999",
        fakeReq(),
    );
    assert.ok(deferredLogs.some((l) => l.includes("[acp] attached 1 deferred proxy tool result(s) to trailing user turn")));
    assert.equal(deferredLogs.some((l) => l.includes("deferred retrieval(s)")), false);
});
