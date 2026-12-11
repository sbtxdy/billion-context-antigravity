import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { test } from "node:test";
import {
    createCore,
    defaultConfig,
    resolvePrompts,
    type CompressionBlock,
    type Config,
} from "acp-kernel";
import {
    buildSessionCacheReport,
    getCacheLedger,
    recordCacheFoldsFromBlocks,
    recordNudgeInject,
    rollbackNudgeInject,
    settleNudgeInject,
} from "../src/cache-ledger.ts";
import { applyCompressSettings } from "../src/compress-settings.ts";
import { loadOptions, parseCompressSettings, type ProxyOptions } from "../src/config.ts";
import { METADATA_SYSTEM_FP } from "../src/fold-reconcile.ts";
import { startServer } from "../src/server.ts";
import type { Prepared } from "../src/server/prepared.ts";
import { forward } from "../src/server/relay.ts";
import { resolveUpstream } from "../src/server/routing.ts";
import { prepareGoogle } from "../src/server/prepare-google.ts";
import {
    createSession,
    getSession,
    resetSessionCompression,
    type Session,
} from "../src/session.ts";
import { contentStoreOf, storeEffectiveCcr } from "../src/ccr-store.ts";

function makeLargeText(tag: string, chars: number): string {
    const unit = `${tag}: payload line with concrete details 0123456789 abcdef\n`;
    return unit.repeat(Math.max(1, Math.ceil(chars / unit.length))).slice(0, chars);
}

function makeRichGoogleContents(turns: number, bodyChars = 8_000): Array<{ role: string; parts: Array<Record<string, unknown>> }> {
    const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [];
    for (let i = 1; i <= turns; i++) {
        contents.push({
            role: "user",
            parts: [{ text: `user-turn-${i}: analyze module_${i}\n${makeLargeText(`u${i}`, bodyChars)}` }],
        });
        contents.push({
            role: "model",
            parts: [{ text: `model-turn-${i}: completed review of module_${i}\n${makeLargeText(`m${i}`, bodyChars)}` }],
        });
    }
    contents.push({
        role: "user",
        parts: [{ text: "continue with the next verification step" }],
    });
    return contents;
}

function makeGoogleBody(systemText: string, contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>) {
    return {
        systemInstruction: { parts: [{ text: systemText }] },
        contents,
        generationConfig: { maxOutputTokens: 8192 },
    };
}

function hasNudgeMarker(bodyStr: string): boolean {
    return (
        /OVER-LIMIT|Context usage|Call `compress`|compressible range|Consider compressing|\[ACP.*nudge/i.test(bodyStr) ||
        (/compress/i.test(bodyStr) && /m0\d{4}/.test(bodyStr))
    );
}

function extractTrailingUserText(parsedBody: Record<string, unknown>): string {
    const req = (parsedBody.request as Record<string, unknown> | undefined) ?? parsedBody;
    const contents = Array.isArray(req.contents) ? req.contents as Array<{ role?: string; parts?: Array<{ text?: string }> }> : [];
    const last = contents[contents.length - 1];
    if (!last || !Array.isArray(last.parts)) return "";
    return last.parts.map((p) => (typeof p.text === "string" ? p.text : "")).join("\n");
}

function makeTestOptsAndConfig(upstreamUrl: string, extraCompress: Record<string, unknown> = {}) {
    const compress = {
        ...parseCompressSettings({
            maxContextLimit: "40%",
            emergencyThresholdPercent: "46%",
            outputHeadroomMaxPct: 0,
            nudgeMinUsage: "35%",
            nudgeIgnoredBackoff: 2,
            nudgeGrowthTokens: 180_000,
            tierNudgeTokens: { t1: 220_000 },
            ...extraCompress,
        }),
        injectTool: true,
        injectNudge: true,
    };
    const modelLimit = 1_048_576;
    const kernelConfig = applyCompressSettings(defaultConfig(modelLimit), modelLimit, compress) as Config;
    const opts = {
        ...loadOptions({}),
        port: 0,
        host: "127.0.0.1",
        upstream: upstreamUrl,
        routes: {
            [upstreamUrl]: {
                models: { "gemini-4-neon-xhigh": { context: modelLimit, output: 262_144 } },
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
    return { opts, kernelConfig, compress, modelLimit };
}

function seedUsage(session: Session, tokens: number, origin: string): void {
    session.stats.lastInputTokens = tokens;
    session.stats.lastInputTokensSource = "usage";
    session.stats.lastUsageGradeTokens = tokens;
    session.stats.lastInputTokensOrigin = origin;
    session.stats.lastInputTokensModel = "gemini-4-neon-xhigh";
    session.stats.contextTokens = tokens;
    session.stats.contextTokensSource = "usage";
}

function makeFakeReq(): http.IncomingMessage {
    return { headers: { "user-agent": "antigravity/2.38.0" }, url: "/v1internal:streamGenerateContent?alt=sse" } as unknown as http.IncomingMessage;
}

function makeV1Envelope(
    convId: string,
    systemText: string,
    contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>,
) {
    return {
        project: "test-proj",
        model: "gemini-4-neon-xhigh",
        request: {
            sessionId: convId,
            systemInstruction: { parts: [{ text: systemText }] },
            contents,
            generationConfig: { maxOutputTokens: 8192 },
        },
    };
}

function makeBlock(id: string, at: number, tokens: number): CompressionBlock {
    return {
        blockId: id,
        createdAt: at,
        compressedTokens: tokens,
        summary: "Summary of compressed range ".repeat(20),
    } as unknown as CompressionBlock;
}

test("AC-1: System Prompt change defers non-emergency OVER-LIMIT nudge for 1 turn, caps consecutive deferrals at 1, resets after stable turn, and ignores internalRebuild", async () => {
    const origin = "https://daily-cloudcode-pa.googleapis.com";
    const { opts, kernelConfig, modelLimit } = makeTestOptsAndConfig(origin);
    const core = createCore();
    const prompts = resolvePrompts();
    const contents = makeRichGoogleContents(6, 7_000);
    const req = makeFakeReq();

    // 1a. Cold start (no prior systemFp) at 42% MUST NOT defer.
    const coldSession = createSession(`ac1-cold-${Date.now()}`);
    seedUsage(coldSession, Math.round(modelLimit * 0.42), origin);
    const coldLogs: string[] = [];
    const coldPrep = await prepareGoogle(
        makeGoogleBody("System Prompt Initial A".repeat(50), contents) as never,
        opts,
        core,
        kernelConfig,
        prompts,
        {},
        (_lvl, m) => coldLogs.push(m),
        coldSession,
        false,
        modelLimit,
        "gemini-4-neon-xhigh",
        true,
        true,
        origin,
        req,
    );
    assert.equal(coldPrep.nudgeOutcome, "injected", "cold start without prior systemFp must inject normally");
    assert.equal(coldPrep.nudgeRecoveryHandle, undefined, "P0: prepareGoogle defers recovery booking to relay dispatch");
    assert.equal(getCacheLedger(coldSession).recovery, undefined, "P0: recovery ledger stays untouched until relay dispatches");
    assert.ok(!coldLogs.some((l) => l.includes("[sysprompt-nudge-defer]")), "cold start must not log deferral");

    // 1b. Established session: Turn 1 seeds systemFp at low usage (20%).
    const session = createSession(`ac1-main-${Date.now()}`);
    seedUsage(session, Math.round(modelLimit * 0.20), origin);
    const logs: string[] = [];
    const logFn = (_lvl: string, m: string) => logs.push(m);
    const promptA = "System Prompt Baseline A ".repeat(120);
    const promptB = "System Prompt Restarted B (shorter) ".repeat(70);
    const promptC = "System Prompt Mutating C (dynamic timestamp) ".repeat(85);
    const promptD = "System Prompt Post-Stable D ".repeat(60);

    const t1 = await prepareGoogle(
        makeGoogleBody(promptA, contents) as never,
        opts,
        core,
        kernelConfig,
        prompts,
        {},
        logFn,
        session,
        false,
        modelLimit,
        "gemini-4-neon-xhigh",
        true,
        true,
        origin,
        req,
    );
    assert.notEqual(t1.nudgeOutcome, "injected", "Turn 1 at 20% stays idle");
    assert.equal(session.state.nudge.lastNudgeShownTokens, 0);

    // 1c. Turn 2: jumps to 42% (OVER-LIMIT, < 46% emergency) AND changes System Prompt A -> B -> MUST defer 1 turn.
    seedUsage(session, Math.round(modelLimit * 0.42), origin);
    const t2 = await prepareGoogle(
        makeGoogleBody(promptB, contents) as never,
        opts,
        core,
        kernelConfig,
        prompts,
        {},
        logFn,
        session,
        false,
        modelLimit,
        "gemini-4-neon-xhigh",
        true,
        true,
        origin,
        req,
    );
    assert.notEqual(t2.nudgeOutcome, "injected", "Turn 2 with changed system prompt at 42% must defer nudge");
    assert.notEqual(t2.nudgeOutcome, "gated", "deferred turn must not stamp gated outcome");
    assert.equal(t2.nudgeRecoveryHandle, undefined, "deferred turn must not book recovery nudge");
    assert.equal(t2.pendingNudgeLatch, undefined, "deferred turn must not queue pendingNudgeLatch");
    assert.equal(getCacheLedger(session).recovery, undefined, "deferred turn must keep recovery ledger untouched");
    assert.equal(session.state.nudge.lastNudgeShownTokens, 0, "deferred turn must roll back lastNudgeShownTokens");
    assert.equal(session.transient?.sysPromptNudgeDeferred, true, "deferral latch armed");
    assert.ok(logs.some((l) => l.includes("[sysprompt-nudge-defer]")), "deferral logs clear reason");
    const t2Tail = extractTrailingUserText(t2.parsedBody as unknown as Record<string, unknown>);
    assert.equal(hasNudgeMarker(t2Tail), false, "outbound trailing user turn carries no nudge text");

    // 1d. Anti-starvation: Turn 3 immediately mutates System Prompt B -> C at 42% -> MUST NOT defer again!
    const t3 = await prepareGoogle(
        makeGoogleBody(promptC, contents) as never,
        opts,
        core,
        kernelConfig,
        prompts,
        {},
        logFn,
        session,
        false,
        modelLimit,
        "gemini-4-neon-xhigh",
        true,
        true,
        origin,
        req,
    );
    assert.equal(t3.nudgeOutcome, "injected", "second consecutive system prompt change must NOT starve nudge");
    assert.equal(t3.nudgeRecoveryHandle, undefined, "P0: prepareGoogle defers recovery booking to relay dispatch");
    assert.equal(session.transient?.sysPromptNudgeDeferred, true, "latch stays armed until a stable turn lands");

    // 1e. internalRebuild=true does not clear the latch or trigger deferral.
    await prepareGoogle(
        makeGoogleBody(promptC, contents) as never,
        opts,
        core,
        kernelConfig,
        prompts,
        {},
        logFn,
        session,
        false,
        modelLimit,
        "gemini-4-neon-xhigh",
        true,
        true,
        origin,
        req,
        true,
    );
    assert.equal(session.transient?.sysPromptNudgeDeferred, true, "internalRebuild must not reset deferral latch");

    // 1f. Turn 4 with STABLE Prompt C resets the latch; Turn 5 changing C -> D defers 1 turn again.
    seedUsage(session, Math.round(modelLimit * 0.25), origin);
    await prepareGoogle(
        makeGoogleBody(promptC, contents) as never,
        opts,
        core,
        kernelConfig,
        prompts,
        {},
        logFn,
        session,
        false,
        modelLimit,
        "gemini-4-neon-xhigh",
        true,
        true,
        origin,
        req,
    );
    assert.equal(session.transient?.sysPromptNudgeDeferred, undefined, "stable system prompt turn resets deferral latch");

    seedUsage(session, Math.round(modelLimit * 0.42), origin);
    const t5 = await prepareGoogle(
        makeGoogleBody(promptD, contents) as never,
        opts,
        core,
        kernelConfig,
        prompts,
        {},
        logFn,
        session,
        false,
        modelLimit,
        "gemini-4-neon-xhigh",
        true,
        true,
        origin,
        req,
    );
    assert.notEqual(t5.nudgeOutcome, "injected", "re-armed guard defers 1 turn on next fresh system prompt jump");
    assert.equal(session.transient?.sysPromptNudgeDeferred, true);

    // 1g. resetSessionCompression clears sysPromptNudgeDeferred.
    resetSessionCompression(session);
    assert.equal(session.transient?.sysPromptNudgeDeferred, undefined, "resetSessionCompression clears stale deferral latch");
});

test("AC-2: Emergency pressure (>= emergencyThresholdPercent) and lossless emergency-snip are never blocked by System Prompt change", async () => {
    const origin = "https://daily-cloudcode-pa.googleapis.com";
    const { opts, kernelConfig, modelLimit } = makeTestOptsAndConfig(origin, {
        ccr: { enabled: true, minToolTokens: 4000, exemptErrors: true },
        batchPrune: {
            enabled: true,
            snipEnabled: true,
            snipTriggerRatio: 0.44,
            snipTargetRatio: 0.36,
            snipKeepRecentMessages: 2,
            snipMinToolTokens: 250,
            idleColdMinutes: 0,
        },
    });
    const core = createCore();
    const prompts = resolvePrompts();
    const req = makeFakeReq();
    const promptA = "System Prompt A ".repeat(100);
    const promptB = "System Prompt B changed ".repeat(65);

    // Part A: At 48% (>= 46% emergencyThresholdPct), EMERGENCY nudge MUST bypass System Prompt change deferral.
    const emergSession = createSession(`ac2-emerg-${Date.now()}`);
    const contents = makeRichGoogleContents(6, 7_000);
    seedUsage(emergSession, Math.round(modelLimit * 0.20), origin);
    await prepareGoogle(
        makeGoogleBody(promptA, contents) as never,
        opts,
        core,
        kernelConfig,
        prompts,
        {},
        () => {},
        emergSession,
        false,
        modelLimit,
        "gemini-4-neon-xhigh",
        true,
        true,
        origin,
        req,
    );

    seedUsage(emergSession, Math.round(modelLimit * 0.48), origin);
    const emergPrep = await prepareGoogle(
        makeGoogleBody(promptB, contents) as never,
        opts,
        core,
        kernelConfig,
        prompts,
        {},
        () => {},
        emergSession,
        false,
        modelLimit,
        "gemini-4-neon-xhigh",
        true,
        true,
        origin,
        req,
    );
    assert.equal(emergPrep.nudgeOutcome, "injected", "EMERGENCY nudge (>= 46%) must never be deferred by system prompt change");
    assert.equal(emergSession.transient?.sysPromptNudgeDeferred, undefined, "emergency bypass does not consume deferral latch");

    // Part B: At 45% (>= 44% snipTriggerRatio, < 46% emergencyThresholdPct), non-emergency nudge defers
    // while lossless batchPrune emergency-snip still runs unhindered.
    // Tool outputs are ~3,000 tokens each (< 4,000 CCR arrival minToolTokens, > 250 snipMinToolTokens;
    // 15 items = ~45,000 tokens >> 5% prefixMinFloor ~23,600) so Turn 1 at 20% archives ZERO items
    // and Turn 2 at 45% must strictly trigger batchPrune emergency-snip commits.
    const snipSession = createSession(`ac2-snip-${Date.now()}`);
    storeEffectiveCcr(snipSession, { enabled: true, minToolTokens: 4000, exemptErrors: true });
    const snipContents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [
        { role: "user", parts: [{ text: "start task" }] },
    ];
    for (let i = 1; i <= 15; i++) {
        snipContents.push({
            role: "model",
            parts: [{ functionCall: { id: `call_${i}`, name: "run_command", args: { cmd: `echo step_${i}` } } }],
        });
        snipContents.push({
            role: "user",
            parts: [{
                functionResponse: {
                    id: `call_${i}`,
                    name: "run_command",
                    response: { output: makeLargeText(`tool_out_${i}`, 11_000) },
                },
            }],
        });
    }
    snipContents.push({ role: "model", parts: [{ text: "reviewed all tool outputs" }] });
    snipContents.push({ role: "user", parts: [{ text: "next step please" }] });

    seedUsage(snipSession, Math.round(modelLimit * 0.20), origin);
    await prepareGoogle(
        makeGoogleBody(promptA, snipContents) as never,
        opts,
        core,
        kernelConfig,
        prompts,
        {},
        () => {},
        snipSession,
        false,
        modelLimit,
        "gemini-4-neon-xhigh",
        true,
        true,
        origin,
        req,
    );
    const bpMetaBefore = snipSession.metadata.batchPrune as { commits?: number } | undefined;
    assert.equal(bpMetaBefore?.commits ?? 0, 0, "no emergency-snip commits at 20% usage");
    assert.equal(Object.keys(contentStoreOf(snipSession)?.byRef ?? {}).length, 0, "no CCR archival at 20% usage for <4000-tok tool outputs");

    seedUsage(snipSession, Math.round(modelLimit * 0.45), origin);
    const snipPrep = await prepareGoogle(
        makeGoogleBody(promptB, snipContents) as never,
        opts,
        core,
        kernelConfig,
        prompts,
        {},
        () => {},
        snipSession,
        false,
        modelLimit,
        "gemini-4-neon-xhigh",
        true,
        true,
        origin,
        req,
    );
    assert.notEqual(snipPrep.nudgeOutcome, "injected", "45% (< 46% emergency) still defers non-emergency nudge on system prompt jump");
    const bpMeta = snipSession.metadata.batchPrune as { commits?: number; totalSavedTokens?: number } | undefined;
    assert.ok(
        (bpMeta?.commits ?? 0) > 0,
        "lossless emergency-snip strictly commits on system prompt change turn (no CCR false-positive fallback)",
    );
});

test("AC-3 (unit): rollbackNudgeInject removes only its own unsettled event, restores undefined recovery on fresh ledger, stays idempotent, and protects folded or earlier turns", () => {
    const s1 = createSession(`ac3-unit-fresh-${Date.now()}`);
    const t0 = 1_796_350_000_000;
    // Prior active fold before any nudge: led.recovery starts undefined.
    recordCacheFoldsFromBlocks(s1, [makeBlock("b1", t0, 12_000)]);
    assert.equal(getCacheLedger(s1).recovery, undefined, "no recovery field before first nudge");

    const h1 = recordNudgeInject(s1, { tier: 1, breakdown: { pendingT1: 50_000 } });
    assert.ok(h1);
    assert.equal(getCacheLedger(s1).recovery?.length, 2, "backfilled active fold + booked nudge");

    assert.equal(rollbackNudgeInject(s1, h1), true, "first rollback succeeds");
    assert.equal(getCacheLedger(s1).recovery, undefined, "freshly-created recovery field deleted cleanly after rollback");
    assert.equal(rollbackNudgeInject(s1, h1), false, "second rollback is strictly idempotent no-op");

    // Two turns: earlier settled nudge must survive rollback of later aborted nudge.
    const s2 = createSession(`ac3-unit-multi-${Date.now()}`);
    const hPrev = recordNudgeInject(s2, { tier: 1, breakdown: { pendingT1: 40_000 } });
    settleNudgeInject(hPrev);
    const hAbort = recordNudgeInject(s2, { tier: 1, breakdown: { pendingT1: 60_000 } });
    assert.equal(getCacheLedger(s2).recovery?.length, 2);
    assert.equal(rollbackNudgeInject(s2, hAbort), true);
    assert.equal(getCacheLedger(s2).recovery?.length, 1, "only aborted turn's nudge removed");
    assert.equal(getCacheLedger(s2).recovery?.[0]?.p, 40_000, "earlier settled nudge intact");
    assert.equal(rollbackNudgeInject(s2, hPrev), false, "settled nudge refuses rollback");

    // Fold committed after booking: rollback MUST refuse and preserve attribution.
    const s3 = createSession(`ac3-unit-folded-${Date.now()}`);
    const hFolded = recordNudgeInject(s3, { tier: 1, breakdown: { pendingT1: 80_000 } });
    recordCacheFoldsFromBlocks(s3, [makeBlock("b1", Date.now() + 1_000, 70_000)]);
    assert.equal(rollbackNudgeInject(s3, hFolded), false, "folded nudge must never roll back");
    const rep3 = buildSessionCacheReport(s3).recovery;
    assert.equal(rep3?.summary.nudges, 1);
    assert.equal(rep3?.summary.nudgeFolds, 1);
});

test("AC-3 (e2e): 503, 400 (preserving rejectNudge hold), and mid-stream client disconnect before fold all roll back recovery nudge and stamps", async () => {
    let callCount = 0;
    let holdMidStreamRes: http.ServerResponse | null = null;
    let midStreamStarted!: () => void;
    const midStreamPromise = new Promise<void>((resolve) => { midStreamStarted = resolve; });

    const upstream = http.createServer((req, res) => {
        callCount++;
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            if (callCount === 1) {
                // Turn 1: establish 42% usage baseline (no prior nudge).
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write(`data: ${JSON.stringify({
                    response: {
                        candidates: [{ content: { role: "model", parts: [{ text: "baseline-ok" }] }, finishReason: "STOP" }],
                        usageMetadata: { promptTokenCount: 440_000, candidatesTokenCount: 20, cachedContentTokenCount: 0 },
                    },
                })}\n\n`);
                res.end();
                return;
            }
            if (callCount === 2) {
                // Turn 2: upstream 503 capacity error on nudged request.
                res.writeHead(503, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: { code: 503, message: "No capacity available", status: "UNAVAILABLE" } }));
                return;
            }
            if (callCount === 3) {
                // Turn 3: upstream 400 rejection on nudged request.
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: { code: 400, message: "Invalid argument", status: "INVALID_ARGUMENT" } }));
                return;
            }
            if (callCount === 4) {
                // Turn 4: clean 200 (nudge held after 400 reject -> clears hold).
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write(`data: ${JSON.stringify({
                    response: {
                        candidates: [{ content: { role: "model", parts: [{ text: "hold-released" }] }, finishReason: "STOP" }],
                        usageMetadata: { promptTokenCount: 442_000, candidatesTokenCount: 20, cachedContentTokenCount: 400_000 },
                    },
                })}\n\n`);
                res.end();
                return;
            }
            // Turn 5: partial stream then hang until client disconnects (ECONNRESET / cancel).
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(`data: ${JSON.stringify({
                response: {
                    candidates: [{ content: { role: "model", parts: [{ thought: true, text: "thinking about context..." }] } }],
                },
            })}\n\n`);
            holdMidStreamRes = res;
            midStreamStarted();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upPort = (upstream.address() as { port: number }).port;
    const upOrigin = `http://127.0.0.1:${upPort}`;
    const { opts } = makeTestOptsAndConfig(upOrigin);
    const proxy = await startServer(opts);

    try {
        if (!proxy.listening) await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;
        const convId = `ac3-e2e-${Date.now()}`;
        const sysPrompt = "Antigravity stable system prompt ".repeat(80);
        const contents = makeRichGoogleContents(6, 7_000);
        const sendV1 = async () => {
            const resp = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
                method: "POST",
                headers: { "content-type": "application/json", "user-agent": "antigravity/2.38.0", "x-acp-session": convId },
                body: JSON.stringify(makeV1Envelope(convId, sysPrompt, contents)),
            });
            const text = await resp.text();
            return { status: resp.status, text };
        };

        // Turn 1: baseline
        const r1 = await sendV1();
        assert.equal(r1.status, 200);
        const sess = getSession(convId);
        assert.ok(sess, "session created");
        assert.equal(getCacheLedger(sess).recovery, undefined);

        // Turn 2: 503 -> nudge rolled back, no reject hold
        const r2 = await sendV1();
        assert.equal(r2.status, 503);
        assert.equal(getCacheLedger(sess).recovery, undefined, "503 must roll back pre-booked recovery nudge");
        assert.equal(sess.state.nudge.lastNudgeShownTokens, 0, "503 must restore lastNudgeShownTokens");
        assert.equal(sess.transient?.nudgeHeldAfterReject, undefined, "503 must NOT arm 4xx nudgeHeldAfterReject");

        // Turn 3: 400 -> nudge rolled back AND rejectNudge hold armed
        const r3 = await sendV1();
        assert.equal(r3.status, 400);
        assert.equal(getCacheLedger(sess).recovery, undefined, "400 must also roll back phantom recovery nudge");
        assert.equal(sess.state.nudge.lastNudgeShownTokens, 0, "400 restores lastNudgeShownTokens");
        assert.equal(sess.transient?.nudgeHeldAfterReject, true, "400 preserves existing rejectNudge hold");

        // Turn 4: clean 200 releases 4xx hold without injecting nudge
        const r4 = await sendV1();
        assert.equal(r4.status, 200);
        assert.equal(getCacheLedger(sess).recovery, undefined, "held turn does not inject nudge");
        assert.equal(sess.transient?.nudgeHeldAfterReject, undefined, "clean 200 releases 4xx hold");

        // Turn 5: mid-stream client disconnect before completion & before any fold
        const req5 = http.request({
            host: "127.0.0.1",
            port: proxyPort,
            path: "/v1internal:streamGenerateContent?alt=sse",
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": "antigravity/2.38.0", "x-acp-session": convId },
        });
        req5.on("error", () => { /* expected ECONNRESET on destroy */ });
        req5.end(JSON.stringify(makeV1Envelope(convId, sysPrompt, contents)));
        await midStreamPromise;
        await new Promise((r) => setTimeout(r, 80));
        req5.destroy();
        await new Promise((r) => setTimeout(r, 150));

        assert.equal(getCacheLedger(sess).recovery, undefined, "mid-stream client disconnect before fold must roll back recovery nudge");
        assert.equal(sess.state.nudge.lastNudgeShownTokens, 0, "mid-stream client disconnect restores lastNudgeShownTokens");
    } finally {
        try { (holdMidStreamRes as http.ServerResponse | null)?.end(); } catch { /* ignore */ }
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
});

test("AC-4 (e2e): client disconnect in Round 2 AFTER Round 1 compress fold preserves nudge attribution and post-fold stamps", async () => {
    let callCount = 0;
    let holdRound2Res: http.ServerResponse | null = null;
    let round2Started!: () => void;
    const round2Promise = new Promise<void>((resolve) => { round2Started = resolve; });

    const upstream = http.createServer((req, res) => {
        callCount++;
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            if (callCount === 1) {
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write(`data: ${JSON.stringify({
                    response: {
                        candidates: [{ content: { role: "model", parts: [{ text: "baseline-ok" }] }, finishReason: "STOP" }],
                        usageMetadata: { promptTokenCount: 440_000, candidatesTokenCount: 20, cachedContentTokenCount: 0 },
                    },
                })}\n\n`);
                res.end();
                return;
            }
            if (callCount === 2) {
                // Round 1 of Turn 2: model invokes compress tool -> proxy executes fold!
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write(`data: ${JSON.stringify({
                    response: {
                        candidates: [{
                            content: {
                                role: "model",
                                parts: [{
                                    functionCall: {
                                        name: "compress",
                                        args: {
                                            content: "m00002–m00010 Early module analysis\nSession Intent:\n- Reviewed modules 1-5.\nFiles & Symbols Touched:\n- module_1 through module_5 verified and archived cleanly with full context preserved.",
                                        },
                                    },
                                }],
                            },
                            finishReason: "STOP",
                        }],
                        usageMetadata: { promptTokenCount: 445_000, candidatesTokenCount: 120, cachedContentTokenCount: 430_000 },
                    },
                })}\n\n`);
                res.end();
                return;
            }
            // Round 2 of Turn 2 (post-fold re-request): write partial chunk and hold until client aborts!
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(`data: ${JSON.stringify({
                response: {
                    candidates: [{ content: { role: "model", parts: [{ thought: true, text: "continuing after fold..." }] } }],
                },
            })}\n\n`);
            holdRound2Res = res;
            round2Started();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upPort = (upstream.address() as { port: number }).port;
    const upOrigin = `http://127.0.0.1:${upPort}`;
    const { opts } = makeTestOptsAndConfig(upOrigin);
    const proxy = await startServer(opts);

    try {
        if (!proxy.listening) await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;
        const convId = `ac4-e2e-${Date.now()}`;
        const sysPrompt = "Antigravity stable system prompt ".repeat(80);
        const contents = makeRichGoogleContents(6, 7_000);

        const r1 = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": "antigravity/2.38.0", "x-acp-session": convId },
            body: JSON.stringify(makeV1Envelope(convId, sysPrompt, contents)),
        });
        assert.equal(r1.status, 200);
        await r1.text();

        const req2 = http.request({
            host: "127.0.0.1",
            port: proxyPort,
            path: "/v1internal:streamGenerateContent?alt=sse",
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": "antigravity/2.38.0", "x-acp-session": convId },
        });
        req2.on("error", () => { /* expected on destroy */ });
        req2.end(JSON.stringify(makeV1Envelope(convId, sysPrompt, contents)));

        await round2Promise;
        await new Promise((r) => setTimeout(r, 80));
        req2.destroy();
        await new Promise((r) => setTimeout(r, 150));

        const sess = getSession(convId);
        assert.ok(sess, "session exists");
        assert.ok(sess.state.blocks.some((b) => b.active), "Round 1 fold committed block b1");
        const rec = buildSessionCacheReport(sess).recovery;
        assert.ok(rec, "recovery ledger must be preserved after Round 1 fold + Round 2 disconnect");
        assert.equal(rec.summary.nudges, 1, "nudge that caused the fold must remain recorded");
        assert.equal(rec.summary.nudgeFolds, 1, "fold stays attributed to that nudge");
        assert.equal(rec.events[0]?.kind, "n");
        assert.equal(rec.events[0]?.paired, true);
    } finally {
        try { (holdRound2Res as http.ServerResponse | null)?.end(); } catch { /* ignore */ }
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
});

test("AC-5 (e2e ab15c2e5 replay): 42% nudge -> mid-stream disconnect rollback -> restart replay with changed System Prompt defers 1 turn -> next stable turn compresses with exactly 1 recorded nudge", async () => {
    let callCount = 0;
    const upstreamBodies: Array<{ call: number; raw: string; parsed: Record<string, unknown> }> = [];
    let holdAbortRes: http.ServerResponse | null = null;
    let abortTurnStarted!: () => void;
    const abortTurnPromise = new Promise<void>((resolve) => { abortTurnStarted = resolve; });

    const upstream = http.createServer((req, res) => {
        callCount++;
        const thisCall = callCount;
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            upstreamBodies.push({ call: thisCall, raw, parsed: JSON.parse(raw) as Record<string, unknown> });

            if (thisCall === 1) {
                // Turn 1 (Prompt A): establish 42% usage baseline.
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write(`data: ${JSON.stringify({
                    response: {
                        candidates: [{ content: { role: "model", parts: [{ text: "turn-1-ok" }] }, finishReason: "STOP" }],
                        usageMetadata: { promptTokenCount: 440_000, candidatesTokenCount: 30, cachedContentTokenCount: 390_000 },
                    },
                })}\n\n`);
                res.end();
                return;
            }
            if (thisCall === 2) {
                // Turn 2a (Prompt A, 42% OVER-LIMIT): receives nudge, writes partial thinking, then client aborts (restart ECONNRESET).
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write(`data: ${JSON.stringify({
                    response: {
                        candidates: [{ content: { role: "model", parts: [{ thought: true, text: "preparing compression..." }] } }],
                    },
                })}\n\n`);
                holdAbortRes = res;
                abortTurnStarted();
                return;
            }
            if (thisCall === 3) {
                // Turn 2b (Prompt B, host restarted with shorter systemInstruction): NO nudge! Rebuilds cold cache cleanly.
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write(`data: ${JSON.stringify({
                    response: {
                        candidates: [{ content: { role: "model", parts: [{ text: "rebuilt-cache-reply" }] }, finishReason: "STOP" }],
                        usageMetadata: { promptTokenCount: 445_000, candidatesTokenCount: 40, cachedContentTokenCount: 0 },
                    },
                })}\n\n`);
                res.end();
                return;
            }
            if (thisCall === 4) {
                // Turn 3 Round 1 (Prompt B, stable): receives nudge against warm cache -> calls compress!
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write(`data: ${JSON.stringify({
                    response: {
                        candidates: [{
                            content: {
                                role: "model",
                                parts: [{
                                    functionCall: {
                                        name: "compress",
                                        args: {
                                            content: "m00002–m00010 Early inventory\nSession Intent:\n- Audited modules 1-5.\nFiles & Symbols Touched:\n- module_1..module_5 summarized with exact details preserved.",
                                        },
                                    },
                                }],
                            },
                            finishReason: "STOP",
                        }],
                        usageMetadata: { promptTokenCount: 448_000, candidatesTokenCount: 150, cachedContentTokenCount: 445_000 },
                    },
                })}\n\n`);
                res.end();
                return;
            }
            // Turn 3 Round 2 (post-fold continuation): clean final answer.
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(`data: ${JSON.stringify({
                response: {
                    candidates: [{ content: { role: "model", parts: [{ text: "compressed-and-continued" }] }, finishReason: "STOP" }],
                    usageMetadata: { promptTokenCount: 120_000, candidatesTokenCount: 40, cachedContentTokenCount: 30_000 },
                },
            })}\n\n`);
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upPort = (upstream.address() as { port: number }).port;
    const upOrigin = `http://127.0.0.1:${upPort}`;
    const { opts } = makeTestOptsAndConfig(upOrigin);
    const proxy = await startServer(opts);

    try {
        if (!proxy.listening) await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;
        const convId = `ac5-replay-${Date.now()}`;
        const promptA = "Antigravity Full System Prompt With All Plugins ".repeat(110);
        const promptB = "Antigravity Restarted System Prompt Missing Plugins ".repeat(65);
        const contents = makeRichGoogleContents(6, 7_000);

        // Turn 1: baseline
        const r1 = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": "antigravity/2.38.0", "x-acp-session": convId },
            body: JSON.stringify(makeV1Envelope(convId, promptA, contents)),
        });
        assert.equal(r1.status, 200);
        await r1.text();

        // Turn 2a: nudged, then aborted mid-stream by host restart (ECONNRESET)
        const req2a = http.request({
            host: "127.0.0.1",
            port: proxyPort,
            path: "/v1internal:streamGenerateContent?alt=sse",
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": "antigravity/2.38.0", "x-acp-session": convId },
        });
        req2a.on("error", () => { /* expected on destroy */ });
        req2a.end(JSON.stringify(makeV1Envelope(convId, promptA, contents)));
        await abortTurnPromise;
        await new Promise((r) => setTimeout(r, 80));
        req2a.destroy();
        await new Promise((r) => setTimeout(r, 150));

        const sess = getSession(convId);
        assert.ok(sess, "session created");
        assert.equal(hasNudgeMarker(extractTrailingUserText(upstreamBodies[1]!.parsed)), true, "Turn 2a carried OVER-LIMIT nudge before abort");
        assert.equal(getCacheLedger(sess).recovery, undefined, "aborted Turn 2a nudge cleanly rolled back");
        assert.equal(sess.state.nudge.lastNudgeShownTokens, 0, "aborted Turn 2a stamps rolled back");

        // Turn 2b: host replays with changed System Prompt B -> defers nudge 1 turn, rebuilds cache cleanly
        const r2b = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": "antigravity/2.38.0", "x-acp-session": convId },
            body: JSON.stringify(makeV1Envelope(convId, promptB, contents)),
        });
        assert.equal(r2b.status, 200);
        const r2bText = await r2b.text();
        assert.ok(r2bText.includes("rebuilt-cache-reply"));
        assert.equal(hasNudgeMarker(extractTrailingUserText(upstreamBodies[2]!.parsed)), false, "Turn 2b (System Prompt changed) deferred non-emergency nudge");
        assert.equal(getCacheLedger(sess).recovery, undefined, "Turn 2b booked 0 recovery nudges");
        assert.equal(sess.state.nudge.lastNudgeShownTokens, 0, "Turn 2b kept lastNudgeShownTokens clean");

        // Turn 3: stable System Prompt B -> fires nudge cleanly on warm cache and completes fold
        const turn3Contents = [
            ...contents,
            { role: "model", parts: [{ text: "rebuilt-cache-reply" }] },
            { role: "user", parts: [{ text: "proceed to implementation" }] },
        ];
        const r3 = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": "antigravity/2.38.0", "x-acp-session": convId },
            body: JSON.stringify(makeV1Envelope(convId, promptB, turn3Contents)),
        });
        assert.equal(r3.status, 200);
        const r3Text = await r3.text();
        assert.ok(r3Text.includes("compressed-and-continued"), "Turn 3 completed post-fold continuation");
        assert.equal(hasNudgeMarker(extractTrailingUserText(upstreamBodies[3]!.parsed)), true, "Turn 3 (stable System Prompt) injected nudge");

        const rec = buildSessionCacheReport(sess).recovery;
        assert.ok(rec, "recovery report present after Turn 3 fold");
        assert.equal(rec.summary.nudges, 1, "report counts ONLY the 1 delivered nudge (zero ghost 0% entries)");
        assert.equal(rec.summary.nudgeFolds, 1, "fold attributed cleanly to that 1 nudge");
        assert.equal(rec.events.filter((e) => e.kind === "n" && !e.paired).length, 0, "zero unpaired ghost nudges");
    } finally {
        try { (holdAbortRes as http.ServerResponse | null)?.end(); } catch { /* ignore */ }
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
});

test("Review P0/P2 (unit): prepareGoogle never pre-books ledger.recovery, regular growth-nudge defers once, and emergencyNudgeGate cooldown preserves gated without burning deferral", async () => {
    const core = createCore();
    const prompts = resolvePrompts();
    const origin = "http://127.0.0.1:19997";
    const req = { headers: {} } as http.IncomingMessage;
    const promptA = "System prompt A — ".repeat(120);
    const promptB = "System prompt B — ".repeat(100);

    // 1. Regular growth-nudge (< maxContextLimitPct, e.g. 38% with low tierNudgeTokens.t1)
    //    defers 1 turn on System Prompt change, fires on the next stable turn, and NEVER
    //    writes ledger.recovery inside prepareGoogle itself (P0 single booking chokepoint).
    const { opts: growthOpts, kernelConfig: growthCfg, modelLimit } = makeTestOptsAndConfig(origin, {
        maxContextLimit: "45%",
        emergencyThresholdPercent: "55%",
        nudgeMinUsage: "30%",
        nudgeGrowthTokens: 20_000,
        tierNudgeTokens: { t1: 10_000 },
    });
    const growthSession = createSession(`growth-defer-${Date.now()}`);
    const contents = makeRichGoogleContents(10, 12_000);

    seedUsage(growthSession, Math.round(modelLimit * 0.20), origin);
    await prepareGoogle(
        makeGoogleBody(promptA, contents) as never,
        growthOpts,
        core,
        growthCfg,
        prompts,
        {},
        () => {},
        growthSession,
        false,
        modelLimit,
        "gemini-4-neon-xhigh",
        true,
        true,
        origin,
        req,
    );

    seedUsage(growthSession, Math.round(modelLimit * 0.38), origin);
    const deferredGrowth = await prepareGoogle(
        makeGoogleBody(promptB, contents) as never,
        growthOpts,
        core,
        growthCfg,
        prompts,
        {},
        () => {},
        growthSession,
        false,
        modelLimit,
        "gemini-4-neon-xhigh",
        true,
        true,
        origin,
        req,
    );
    assert.notEqual(deferredGrowth.nudgeOutcome, "injected", "regular growth nudge (< maxContextLimitPct) deferred on System Prompt change");
    assert.equal(growthSession.transient?.sysPromptNudgeDeferred, true);
    assert.ok(deferredGrowth.sysPromptRollback, "changed-prompt turn records rollback snapshot");
    assert.equal(getCacheLedger(growthSession).recovery, undefined);

    const stableGrowth = await prepareGoogle(
        makeGoogleBody(promptB, contents) as never,
        growthOpts,
        core,
        growthCfg,
        prompts,
        {},
        () => {},
        growthSession,
        false,
        modelLimit,
        "gemini-4-neon-xhigh",
        true,
        true,
        origin,
        req,
    );
    assert.equal(stableGrowth.nudgeOutcome, "injected", "regular growth nudge fires on next stable turn");
    assert.equal(getCacheLedger(growthSession).recovery, undefined, "P0: prepareGoogle never pre-books ledger.recovery before relay dispatch");

    // 2. Standard 75%/85% preset: during emergencyEscalation (72%) while emergencyNudgeGate
    //    is in cooldown, a System Prompt change must preserve nudgeOutcome="gated" and must
    //    NOT burn the 1-turn deferral budget.
    const { opts: gateOpts, kernelConfig: gateCfg } = makeTestOptsAndConfig(origin, {
        maxContextLimit: "75%",
        emergencyThresholdPercent: "85%",
        nudgeMinUsage: "50%",
        nudgeGrowthTokens: 200_000,
        tierNudgeTokens: { t1: 500_000 },
    });
    const gateSession = createSession(`gate-cooldown-${Date.now()}`);
    seedUsage(gateSession, Math.round(modelLimit * 0.20), origin);
    await prepareGoogle(
        makeGoogleBody(promptA, contents) as never,
        gateOpts,
        core,
        gateCfg,
        prompts,
        {},
        () => {},
        gateSession,
        false,
        modelLimit,
        "gemini-4-neon-xhigh",
        true,
        true,
        origin,
        req,
    );
    // Prime emergencyNudgeGate at 72% on stable Prompt A.
    const gateTokens = Math.round(modelLimit * 0.72);
    seedUsage(gateSession, gateTokens, origin);
    const armedPrep = await prepareGoogle(
        makeGoogleBody(promptA, contents) as never,
        gateOpts,
        core,
        gateCfg,
        prompts,
        {},
        () => {},
        gateSession,
        false,
        modelLimit,
        "gemini-4-neon-xhigh",
        true,
        true,
        origin,
        req,
    );
    assert.equal(armedPrep.nudgeOutcome, "injected", "first emergencyEscalation turn arms emergencyNudgeGate");
    assert.ok(gateSession.metadata["emergencyNudgeGate"], "emergencyNudgeGate stamped");

    // Next turn: still 72% (within gate cooldown), System Prompt changes A -> B.
    const gatedPrep = await prepareGoogle(
        makeGoogleBody(promptB, contents) as never,
        gateOpts,
        core,
        gateCfg,
        prompts,
        {},
        () => {},
        gateSession,
        false,
        modelLimit,
        "gemini-4-neon-xhigh",
        true,
        true,
        origin,
        req,
    );
    assert.equal(gatedPrep.nudgeOutcome, "gated", "cooldown turn preserves gated status instead of swallowing it");
    assert.notEqual(gateSession.transient?.sysPromptNudgeDeferred, true, "cooldown turn does not waste 1-turn deferral budget");
});

test("Review P1/P2 (e2e): Round-1 acp_status then Round-2 disconnect rolls back recovery nudge and stamps", async () => {
    let roundNum = 0;
    let holdRound2Res: http.ServerResponse | null = null;
    let round2Started!: () => void;
    const round2Promise = new Promise<void>((resolve) => { round2Started = resolve; });

    const upstream = http.createServer((req, res) => {
        roundNum++;
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            if (roundNum === 1) {
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "warm" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 440_000, cachedContentTokenCount: 400_000, candidatesTokenCount: 10 } } })}\n\n`);
                res.end();
                return;
            }
            if (roundNum === 2) {
                // Round 1 of Turn 2: model calls acp_status ONLY (no compress / no fold)
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ functionCall: { id: "fc_status_1", name: "acp_status", args: {} } }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 445_000, cachedContentTokenCount: 420_000, candidatesTokenCount: 15 } } })}\n\n`);
                res.end();
                return;
            }
            // Round 2 of Turn 2: hold stream open until client disconnects
            holdRound2Res = res;
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "inspecting..." }] } }] } })}\n\n`);
            round2Started();
        });
    });

    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const { opts } = makeTestOptsAndConfig(`http://127.0.0.1:${upstreamPort}`);
    const proxy = await startServer(opts);
    if (!proxy.listening) await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    try {
        const convId = `acp-status-abort-${Date.now()}`;
        const contents = makeRichGoogleContents(6, 7_000);
        const prompt = "System prompt stable — ".repeat(100);

        const r1 = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": "antigravity/2.38.0", "x-acp-session": convId },
            body: JSON.stringify(makeV1Envelope(convId, prompt, contents)),
        });
        assert.equal(r1.status, 200);
        await r1.text();

        const req2 = http.request({
            host: "127.0.0.1",
            port: proxyPort,
            path: "/v1internal:streamGenerateContent?alt=sse",
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": "antigravity/2.38.0", "x-acp-session": convId },
        });
        req2.on("error", () => { /* expected on destroy */ });
        req2.end(JSON.stringify(makeV1Envelope(convId, prompt, contents)));

        await round2Promise;
        await new Promise((r) => setTimeout(r, 80));
        req2.destroy();
        await new Promise((r) => setTimeout(r, 150));

        const sess = getSession(convId);
        assert.ok(sess);
        assert.equal(getCacheLedger(sess).recovery, undefined, "Round-1 acp_status + Round-2 disconnect (0 folds) rolls back recovery nudge");
        assert.equal(sess.state.nudge.lastNudgeShownTokens, 0, "stamps also rolled back");
    } finally {
        try { (holdRound2Res as http.ServerResponse | null)?.end(); } catch { /* ignore */ }
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
});

test("Review P1 (e2e): streaming ERROR and MAX_TOKENS without fold roll back; clean STOP settles", async () => {
    let callNum = 0;
    const upstream = http.createServer((req, res) => {
        callNum++;
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            if (callNum === 1) {
                res.write(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "warm" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 440_000, cachedContentTokenCount: 400_000, candidatesTokenCount: 10 } } })}\n\n`);
            } else if (callNum === 2) {
                // Uppercase Google finishReason: "ERROR"
                res.write(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "partial" }] }, finishReason: "ERROR" }], usageMetadata: { promptTokenCount: 445_000, cachedContentTokenCount: 420_000, candidatesTokenCount: 5 } } })}\n\n`);
            } else if (callNum === 3) {
                // Truncated finishReason: "MAX_TOKENS"
                res.write(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "cut off" }] }, finishReason: "MAX_TOKENS" }], usageMetadata: { promptTokenCount: 445_000, cachedContentTokenCount: 420_000, candidatesTokenCount: 5 } } })}\n\n`);
            } else {
                // Clean completion
                res.write(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "clean done" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 445_000, cachedContentTokenCount: 420_000, candidatesTokenCount: 20 } } })}\n\n`);
            }
            res.end();
        });
    });

    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const { opts } = makeTestOptsAndConfig(`http://127.0.0.1:${upstreamPort}`);
    const proxy = await startServer(opts);
    if (!proxy.listening) await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    try {
        const convId = `stream-bad-finish-${Date.now()}`;
        const contents = makeRichGoogleContents(6, 7_000);
        const prompt = "System prompt stable — ".repeat(100);
        const send = () => fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": "antigravity/2.38.0", "x-acp-session": convId },
            body: JSON.stringify(makeV1Envelope(convId, prompt, contents)),
        });

        await (await send()).text(); // Turn 1 warm
        const sess = getSession(convId)!;
        assert.equal(getCacheLedger(sess).recovery, undefined);

        await (await send()).text(); // Turn 2 ERROR
        assert.equal(getCacheLedger(sess).recovery, undefined, "streaming finishReason=ERROR rolls back recovery nudge");
        assert.equal(sess.state.nudge.lastNudgeShownTokens, 0);

        await (await send()).text(); // Turn 3 MAX_TOKENS
        assert.equal(getCacheLedger(sess).recovery, undefined, "streaming finishReason=MAX_TOKENS without fold rolls back recovery nudge");
        assert.equal(sess.state.nudge.lastNudgeShownTokens, 0);

        await (await send()).text(); // Turn 4 clean STOP
        assert.equal(getCacheLedger(sess).recovery?.length, 1, "clean STOP settles booked recovery nudge");
        assert.equal(buildSessionCacheReport(sess).recovery?.summary.nudges, 1);
    } finally {
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
});

test("Review P1 (e2e): non-streaming empty body, non-JSON, 200-error, and ERROR roll back; clean STOP settles", async () => {
    let callNum = 0;
    const upstream = http.createServer((req, res) => {
        callNum++;
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            if (callNum === 1) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "warm" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 440_000, cachedContentTokenCount: 400_000, candidatesTokenCount: 10 } } }));
            } else if (callNum === 2) {
                // Empty 200 body
                res.writeHead(200, { "content-type": "text/plain" });
                res.end("");
            } else if (callNum === 3) {
                // Non-JSON HTML error page wrapped in 200
                res.writeHead(200, { "content-type": "text/html" });
                res.end("<html><body>Gateway Error</body></html>");
            } else if (callNum === 4) {
                // 200 JSON carrying error payload
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ response: { error: { code: 500, message: "internal backend fault" } } }));
            } else if (callNum === 5) {
                // 200 JSON with finishReason ERROR
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "broken" }] }, finishReason: "ERROR" }], usageMetadata: { promptTokenCount: 445_000, cachedContentTokenCount: 420_000, candidatesTokenCount: 5 } } }));
            } else {
                // Clean 200 JSON completion
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "ok-json" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 445_000, cachedContentTokenCount: 420_000, candidatesTokenCount: 10 } } }));
            }
        });
    });

    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const { opts } = makeTestOptsAndConfig(`http://127.0.0.1:${upstreamPort}`);
    const proxy = await startServer(opts);
    if (!proxy.listening) await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    try {
        const convId = `nonstream-rollback-${Date.now()}`;
        const contents = makeRichGoogleContents(6, 7_000);
        const prompt = "System prompt stable — ".repeat(100);
        const send = () => fetch(`http://127.0.0.1:${proxyPort}/v1internal:generateContent`, {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": "antigravity/2.38.0", "x-acp-session": convId },
            body: JSON.stringify(makeV1Envelope(convId, prompt, contents)),
        });

        await (await send()).text(); // Turn 1 warm
        const sess = getSession(convId)!;
        assert.equal(getCacheLedger(sess).recovery, undefined);

        await (await send()).text(); // Turn 2 empty 200
        assert.equal(getCacheLedger(sess).recovery, undefined, "non-stream empty body rolls back");

        await (await send()).text(); // Turn 3 HTML non-JSON
        assert.equal(getCacheLedger(sess).recovery, undefined, "non-stream HTML page rolls back");

        await (await send()).text(); // Turn 4 200-in-error JSON
        assert.equal(getCacheLedger(sess).recovery, undefined, "non-stream 200 error JSON rolls back");

        await (await send()).text(); // Turn 5 finishReason=ERROR
        assert.equal(getCacheLedger(sess).recovery, undefined, "non-stream finishReason=ERROR rolls back");
        assert.equal(sess.state.nudge.lastNudgeShownTokens, 0);

        await (await send()).text(); // Turn 6 clean STOP
        assert.equal(getCacheLedger(sess).recovery?.length, 1, "non-stream clean STOP settles recovery nudge");
    } finally {
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
});

test("Review P1 (e2e): non-rewriter pipeGoogleWithTagStrip (!useRewriter) rolls back truncated/ERROR stream and settles clean STOP", async () => {
    let callNum = 0;
    const upstream = http.createServer((req, res) => {
        callNum++;
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            if (callNum === 1) {
                // Silent truncation: chunk with no finishReason and no [DONE]
                res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "halfway" }] } }] })}\n\n`);
                res.end();
            } else if (callNum === 2) {
                // Error finishReason
                res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "err" }] }, finishReason: "ERROR" }] })}\n\n`);
                res.end();
            } else {
                // Clean STOP
                res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "clean-plugin" }] }, finishReason: "STOP" }] })}\n\n`);
                res.end();
            }
        });
    });

    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const upOrigin = `http://127.0.0.1:${upstreamPort}`;
    const { opts, kernelConfig } = makeTestOptsAndConfig(upOrigin);
    const core = createCore();
    const sess = createSession(`plugin-pipe-rollback-${Date.now()}`);
    const route = resolveUpstream(opts, "/v1beta/models/gemini-4-neon-xhigh:streamGenerateContent?alt=sse");

    // Lightweight HTTP shim invoking forward() directly with compressInjected=false
    // (the exact !useRewriter -> pipeGoogleWithTagStrip branch in relay.ts).
    const shim = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", async () => {
            const rawBody = Buffer.concat(chunks).toString("utf8");
            sess.state.nudge.lastNudgeShownTokens = 440_000;
            const prepared = {
                body: rawBody,
                session: sess,
                processedMessages: [],
                originalMessages: [],
                protocol: "google",
                stream: true,
                compressInjected: false,
                pluginMode: true,
                nudge: { tier: 1, shouldInject: true, contextUsage: 0.42, breakdown: { pendingT1: 50_000 } },
                nudgeOutcome: "injected",
                nudgeStampsBefore: { shown: 0, perMsg: 0 },
            } as unknown as Prepared;
            try {
                await forward({ req, res, opts, body: rawBody, prepared, core, config: kernelConfig, log: () => {}, route, instanceId: "test-inst" });
            } catch {
                if (!res.writableEnded) res.end();
            }
        });
    });

    try {
        shim.listen(0, "127.0.0.1");
        await once(shim, "listening");
        const shimPort = (shim.address() as { port: number }).port;
        const payload = JSON.stringify(makeGoogleBody("System prompt stable", [{ role: "user", parts: [{ text: "hi" }] }]));
        const send = () => fetch(`http://127.0.0.1:${shimPort}/v1beta/models/gemini-4-neon-xhigh:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: payload,
        });

        await (await send()).text(); // Turn 1 silently truncated stream
        assert.equal(getCacheLedger(sess).recovery, undefined, "!useRewriter silently truncated stream rolls back recovery nudge");
        assert.equal(sess.state.nudge.lastNudgeShownTokens, 0, "!useRewriter truncated stream restores nudge stamps");

        await (await send()).text(); // Turn 2 finishReason=ERROR
        assert.equal(getCacheLedger(sess).recovery, undefined, "!useRewriter finishReason=ERROR rolls back recovery nudge");
        assert.equal(sess.state.nudge.lastNudgeShownTokens, 0, "!useRewriter ERROR stream restores nudge stamps");

        await (await send()).text(); // Turn 3 clean STOP
        assert.equal(getCacheLedger(sess).recovery?.length, 1, "!useRewriter clean STOP settles recovery nudge");
        assert.equal(sess.state.nudge.lastNudgeShownTokens, 440_000, "!useRewriter clean STOP keeps nudge stamps");
    } finally {
        await new Promise<void>((resolve) => shim.listening ? shim.close(() => resolve()) : resolve());
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
});

test("Review P2 (e2e): System Prompt change turn failing with 503 rolls back fingerprint & deferral so client replay still defers once", async () => {
    let callNum = 0;
    const seenBodies: Record<string, unknown>[] = [];
    const upstream = http.createServer((req, res) => {
        callNum++;
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            seenBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
            if (callNum === 1) {
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "warm" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 440_000, cachedContentTokenCount: 400_000, candidatesTokenCount: 10 } } })}\n\n`);
                res.end();
            } else if (callNum === 2) {
                // Changed-prompt turn fails with 503 before rebuilding prefix cache
                res.writeHead(503, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: { code: 503, message: "service unavailable" } }));
            } else {
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "ok-after-retry" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 440_000, cachedContentTokenCount: 0, candidatesTokenCount: 10 } } })}\n\n`);
                res.end();
            }
        });
    });

    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const { opts } = makeTestOptsAndConfig(`http://127.0.0.1:${upstreamPort}`);
    const proxy = await startServer(opts);
    if (!proxy.listening) await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    try {
        const convId = `sysprompt-503-rollback-${Date.now()}`;
        const contents = makeRichGoogleContents(6, 7_000);
        const promptA = "System prompt A — ".repeat(120);
        const promptB = "System prompt B — ".repeat(100);
        const send = (p: string) => fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": "antigravity/2.38.0", "x-acp-session": convId },
            body: JSON.stringify(makeV1Envelope(convId, p, contents)),
        });

        await (await send(promptA)).text(); // Turn 1 establishes fp(A)
        const sess = getSession(convId)!;
        const fpAfterTurn1 = (sess.metadata[METADATA_SYSTEM_FP] as { fp?: string } | undefined)?.fp;
        assert.ok(fpAfterTurn1);

        // Turn 2a (Prompt B) hits 503 -> must roll back fp to fp(A) and clear sysPromptNudgeDeferred
        const r2a = await send(promptB);
        assert.equal(r2a.status, 503);
        await r2a.text();
        assert.equal((sess.metadata[METADATA_SYSTEM_FP] as { fp?: string } | undefined)?.fp, fpAfterTurn1, "503 rolled back systemFp to Prompt A");
        assert.notEqual(sess.transient?.sysPromptNudgeDeferred, true, "503 rolled back sysPromptNudgeDeferred");

        // Turn 2b: client replays Prompt B -> STILL defers nudge for 1 turn!
        const r2b = await send(promptB);
        assert.equal(r2b.status, 200);
        await r2b.text();
        assert.equal(hasNudgeMarker(extractTrailingUserText(seenBodies[2]!)), false, "replayed Prompt B turn still gets its 1-turn deferral");
        assert.equal(getCacheLedger(sess).recovery, undefined);
        assert.notEqual((sess.metadata[METADATA_SYSTEM_FP] as { fp?: string } | undefined)?.fp, fpAfterTurn1, "settled Turn 2b commits fp(B)");

        // Turn 3: stable Prompt B -> now fires nudge cleanly
        const r3 = await send(promptB);
        assert.equal(r3.status, 200);
        await r3.text();
        assert.equal(hasNudgeMarker(extractTrailingUserText(seenBodies[3]!)), true, "subsequent stable Prompt B turn fires nudge");
        assert.equal(getCacheLedger(sess).recovery?.length, 1);
    } finally {
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
});

test("Review P0/P1 (e2e): overflowRefold unchanged 400 and pre-close local 413 egress fuse leave zero phantom recovery nudges or stale stamps", async () => {
    let callNum = 0;
    const upstream = http.createServer((req, res) => {
        callNum++;
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            if (callNum === 1) {
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "warm" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 440_000, cachedContentTokenCount: 400_000, candidatesTokenCount: 10 } } })}\n\n`);
                res.end();
                return;
            }
            // Context-overflow 400 triggering overflowRefold hook (which sees unchanged body -> returns null)
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({
                error: {
                    code: 400,
                    message: "This model's maximum context length is 500000 tokens. However, your messages resulted in 520000 tokens.",
                },
            }));
        });
    });

    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const { opts } = makeTestOptsAndConfig(`http://127.0.0.1:${upstreamPort}`);
    const proxy = await startServer(opts);
    if (!proxy.listening) await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    const prevMaxMsgs = process.env.BILI_MAX_MESSAGES;
    try {
        // Part A: overflowRefold hits unchanged body -> returns null -> zero leaked recovery nudges
        const convA = `overflow-refold-null-${Date.now()}`;
        const contents = makeRichGoogleContents(6, 7_000);
        const prompt = "System prompt stable — ".repeat(100);
        const send = (cid: string) => fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": "antigravity/2.38.0", "x-acp-session": cid },
            body: JSON.stringify(makeV1Envelope(cid, prompt, contents)),
        });

        await (await send(convA)).text(); // warm
        const sessA = getSession(convA)!;
        const r400 = await send(convA);
        assert.equal(r400.status, 400);
        await r400.text();
        assert.equal(getCacheLedger(sessA).recovery, undefined, "overflowRefold unchanged-body 400 leaks zero recovery nudges");

        // Part B: local 413 egress fuse (BILI_MAX_MESSAGES) returns BEFORE res.on("close")
        const convB = `egress-fuse-413-${Date.now()}`;
        callNum = 0; // reset so first turn warms convB
        await (await send(convB)).text();
        const sessB = getSession(convB)!;
        assert.equal(getCacheLedger(sessB).recovery, undefined);
        process.env.BILI_MAX_MESSAGES = "5";
        const r413 = await send(convB);
        assert.equal(r413.status, 413, "egress fuse triggers local 413 before res.on(close)");
        await r413.text();
        assert.equal(getCacheLedger(sessB).recovery, undefined, "pre-close 413 egress fuse leaves zero recovery nudges");
        assert.equal(sessB.state.nudge.lastNudgeShownTokens, 0, "pre-close 413 egress fuse restores nudge stamps");
    } finally {
        if (prevMaxMsgs === undefined) delete process.env.BILI_MAX_MESSAGES;
        else process.env.BILI_MAX_MESSAGES = prevMaxMsgs;
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
});
