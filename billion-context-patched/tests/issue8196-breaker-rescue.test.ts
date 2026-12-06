import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { test } from "node:test";
import { assignRefs, createCore, createInitialState, defaultConfig, emptyRefMap, resolvePrompts, type Config, type CoreMessage } from "acp-kernel";
import { applyCompressSettings } from "../src/compress-settings.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import { loadOptions, parseCompressSettings, type ProxyOptions } from "../src/config.ts";
import { closeLogger } from "../src/logger.ts";
import { MAX_LATCHED_NUDGES } from "../src/nudge-latch.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _resetForTest as resetRegistryForTest, _setForTest as setRegistryForTest } from "../src/registry.ts";
import { startServer } from "../src/server.ts";
import { nudgeOn, type NudgeGateInputs } from "../src/server/lane-decisions.ts";
import { stampPressureNudgeGate } from "../src/server/budget.ts";
import { prepareGoogle } from "../src/server/prepare-google.ts";
import { createSession, getSession, type Session } from "../src/session.ts";
import {
    applyRanges,
    breakerRescueAvailable,
    breakerRescueGrant,
    compressBreakerArmed,
    markBreakerRescued,
    rollbackBreakerRescued,
    withBreakerRescueSuffix,
    type RewriteCtx,
} from "../src/stream.ts";

_setStoreForTest(new SessionStore({ enabled: false }));

const SUMMARY = "summary ".repeat(20);
const MODEL = "gemini-4-neon-xhigh";
const ORIGIN = "https://daily-cloudcode-pa.googleapis.com";

function textMsg(id: string, role: "user" | "assistant", text: string): CoreMessage {
    return { id, role, contentType: "text", text };
}

function makeBreakerSession(): Session {
    return {
        id: `issue8196-${randomUUID()}`,
        meta: {},
        stats: {
            requests: 0,
            tokensSaved: 0,
            inputTokens: 0,
            cachedTokens: 0,
            outputTokens: 0,
            cacheSamples: 0,
            lastInputTokens: 15_000,
            compressCreditTokens: 0,
            contextTokens: 0,
            retrieveCalls: 0,
            retrieveHits: 0,
            retrieveMisses: 0,
            storedBytes: 0,
            storeBytesSaved: 0,
            rangeRestores: 0,
        },
        metadata: {},
        state: createInitialState(),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
        pendingRetrievals: [],
    };
}

function fixtureMessages(): CoreMessage[] {
    const msgs: CoreMessage[] = [
        textMsg("raw_1", "assistant", "a".repeat(800)),
        textMsg("raw_2", "assistant", "b".repeat(800)),
    ];
    for (let i = 3; i <= 8; i++) msgs.push(textMsg(`raw_${i}`, "assistant", "x".repeat(5_000)));
    return msgs;
}

function makeCtx(messages: CoreMessage[], session = makeBreakerSession(), logs?: string[]): RewriteCtx & { session: Session; config: Config } {
    const res = assignRefs(messages, { existing: emptyRefMap(), nextIndex: 0 });
    session.state.messageRefs = res.map;
    return {
        core: createCore(),
        config: defaultConfig(200_000),
        messages,
        session,
        log: logs ? (m) => logs.push(m) : () => {},
    };
}

function compressArgs(startId: string, endId: string) {
    return JSON.parse(JSON.stringify({ content: [{ startId, endId, summary: SUMMARY }] }));
}

function armBreaker(session: Session): void {
    const ctx = makeCtx(fixtureMessages(), session);
    applyRanges(parseCompressInput(compressArgs("m00001", "m00001")), ctx);
    applyRanges(parseCompressInput(compressArgs("m00002", "m00002")), ctx);
    const armed = applyRanges(parseCompressInput(compressArgs("m00001", "m00002")), ctx).text;
    assert.match(armed, /COMPRESS CIRCUIT BREAKER: 3 consecutive/, "precondition: breaker armed at n=3");
    assert.equal(compressBreakerArmed(session), true);
}

function makeLargeText(tag: string, chars: number): string {
    const unit = `${tag}: payload line with concrete details 0123456789 abcdef\n`;
    return unit.repeat(Math.max(1, Math.ceil(chars / unit.length))).slice(0, chars);
}

function makeRichGoogleContents(turns = 6, bodyChars = 7_000): Array<{ role: string; parts: Array<Record<string, unknown>> }> {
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

function extractTrailingUserText(bodyStr: string): string {
    const parsedBody = JSON.parse(bodyStr) as Record<string, unknown>;
    const req = (parsedBody.request as Record<string, unknown> | undefined) ?? parsedBody;
    const contents = Array.isArray(req.contents) ? (req.contents as Array<{ parts?: Array<{ text?: string }> }>) : [];
    const last = contents[contents.length - 1];
    if (!last || !Array.isArray(last.parts)) return "";
    return last.parts.map((p) => (typeof p.text === "string" ? p.text : "")).join("\n");
}

function makeTestOptsAndConfig(modelLimit = 1_048_576, extraCompress: Record<string, unknown> = {}) {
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
    const kernelConfig = applyCompressSettings(defaultConfig(modelLimit), modelLimit, compress) as Config;
    const opts = {
        ...loadOptions({}),
        port: 0,
        host: "127.0.0.1",
        upstream: ORIGIN,
        routes: {
            [ORIGIN]: {
                models: { [MODEL]: { context: modelLimit, output: 262_144 } },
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
    return { opts, kernelConfig, modelLimit };
}

function seedUsage(session: Session, tokens: number): void {
    session.stats.lastInputTokens = tokens;
    session.stats.lastInputTokensSource = "usage";
    session.stats.lastUsageGradeTokens = tokens;
    session.stats.lastInputTokensOrigin = ORIGIN;
    session.stats.lastInputTokensModel = MODEL;
    session.stats.contextTokens = tokens;
    session.stats.contextTokensSource = "usage";
}

function makeFakeReq(): http.IncomingMessage {
    return { headers: { "user-agent": "antigravity/2.38.0" }, url: "/v1internal:streamGenerateContent?alt=sse" } as unknown as http.IncomingMessage;
}

test("#8196: n === 3 keeps full arm receipt; n > 3 gate-rejected failure collapses to short refusal; substrate-destruction stays full", () => {
    const logs: string[] = [];
    const ctx = makeCtx(fixtureMessages(), makeBreakerSession(), logs);

    const f1 = applyRanges(parseCompressInput(compressArgs("m00001", "m00001")), ctx).text;
    assert.ok(f1.startsWith("[Compression FAILED:"));
    const f2 = applyRanges(parseCompressInput(compressArgs("m00002", "m00002")), ctx).text;
    assert.ok(f2.startsWith("[Compression FAILED:"));

    // Arm moment (n === 3): keeps full #4812/#2146 receipt paragraph.
    const f3 = applyRanges(parseCompressInput(compressArgs("m00001", "m00002")), ctx).text;
    assert.ok(f3.startsWith("[Compression FAILED:"), "n === 3 stays [Compression FAILED:");
    assert.match(f3, /COMPRESS CIRCUIT BREAKER: 3 consecutive/);
    assert.match(f3, /STOP calling compress/);

    // Past arm moment (n === 4): gate-rejected call collapses to armedGateRefusalReceipt.
    const f4 = applyRanges(parseCompressInput(compressArgs("m00001", "m00002")), ctx).text;
    assert.ok(f4.startsWith("[Compression refused: the compress circuit breaker is still armed (4 consecutive failures) and this range folded nothing"), `expected short gate refusal, got: ${f4}`);
    assert.ok(!f4.includes("STOP calling compress"), "short refusal omits full arm-moment STOP lecture");
    assert.ok(!f4.includes("[cause:"), "short refusal strips per-spec diagnostics");
    assert.ok(logs.some((l) => l.includes("gate-rejected receipt collapsed to short refusal (breaker armed, n=4")));

    // Parse failure at n === 5 keeps armedRefusalReceipt (different short wording).
    const f5 = applyRanges(parseCompressInput(undefined), ctx).text;
    assert.ok(f5.startsWith("[Compression refused: this call carried no usable ranges and the compress circuit breaker is still armed (5 consecutive failures)"));

    // Substrate-destruction never collapses (#2432).
    const sdCtx = makeCtx(fixtureMessages(), makeBreakerSession());
    sdCtx.session.metadata["compressFailStreak"] = {
        n: 3,
        lastAt: Date.now(),
        cause: "substrate-destruction — host-native compaction or bulk client-side history rewrite landed outside bili's knowledge (#1729/#2193); structural, report it",
    };
    const sd4 = applyRanges(parseCompressInput(compressArgs("m00001", "m00002")), sdCtx).text;
    assert.ok(sd4.startsWith("[Compression FAILED:"), `substrate-destruction must never collapse, got: ${sd4.slice(0, 140)}`);
});

test("#8196/#8207: rescue helpers and nudgeOn gate truth table", () => {
    const base: NudgeGateInputs = {
        injectNudge: true,
        hasNudgePlan: true,
        compressSurfaceOn: true,
        compactionTrigger: false,
        suppressionBypassed: true,
        breakerArmed: true,
        autoFoldEngaged: false,
        growthFoldingArmed: false,
        modelWantsIt: true,
    };
    assert.equal(nudgeOn(base), false, "armed without rescue stays gated");
    assert.equal(nudgeOn({ ...base, breakerRescue: false }), false, "armed with breakerRescue=false stays gated");
    assert.equal(nudgeOn({ ...base, breakerRescue: true }), true, "armed with breakerRescue=true and modelWantsIt=true passes");
    assert.equal(nudgeOn({ ...base, breakerRescue: true, modelWantsIt: false }), false, "rescue without modelWantsIt stays off");
    assert.equal(nudgeOn({ ...base, breakerRescue: true, compactionTrigger: true }), false, "compactionTrigger still gates");

    const session = makeBreakerSession();
    assert.equal(breakerRescueAvailable(session), false, "unarmed has no rescue");
    assert.equal(breakerRescueGrant(session, true), false);
    assert.equal(withBreakerRescueSuffix(session, "NUDGE"), "NUDGE", "unarmed leaves text untouched");

    armBreaker(session);
    assert.equal(breakerRescueAvailable(session), true);
    assert.equal(breakerRescueGrant(session, false), false, "modelWantsIt=false denies grant");
    assert.equal(breakerRescueGrant(session, true), true, "modelWantsIt=true grants rescue once");

    const wired = withBreakerRescueSuffix(session, "NUDGE");
    assert.ok(wired.startsWith("NUDGE [BREAKER RESCUE:"), `rescue suffix appended (got: ${wired})`);
    assert.equal(breakerRescueAvailable(session), false, "rescue consumed");
    assert.equal(breakerRescueGrant(session, true), false, "second grant denied while armed");
    assert.equal(withBreakerRescueSuffix(session, "NUDGE"), "NUDGE", "subsequent calls leave text untouched");

    // markBreakerRescued is safe/idempotent and ignores expired streaks.
    markBreakerRescued(session);
    const stale = makeBreakerSession();
    stale.metadata["compressFailStreak"] = { n: 3, lastAt: Date.now() - 11 * 60_000 };
    markBreakerRescued(stale);
    assert.equal((stale.metadata["compressFailStreak"] as { rescued?: boolean }).rescued, undefined);

    // substrate-destruction denies rescue grant even before consumption.
    const sdSession = makeBreakerSession();
    sdSession.metadata["compressFailStreak"] = {
        n: 3,
        lastAt: Date.now(),
        cause: "substrate-destruction — host-native compaction",
    };
    assert.equal(breakerRescueAvailable(sdSession), true);
    assert.equal(breakerRescueGrant(sdSession, true), false, "substrate-destruction refuses rescue");

    // Substantial fold disarms streak; subsequent re-arm gets a fresh one-shot rescue.
    const ctx = makeCtx(fixtureMessages(), session);
    const ok = applyRanges(parseCompressInput(compressArgs("m00003", "m00008")), ctx).text;
    assert.ok(ok.startsWith("[Compressed "));
    assert.equal(compressBreakerArmed(session), false);
    armBreaker(session);
    assert.equal(breakerRescueAvailable(session), true, "new armed streak gets fresh rescue");

    // rollbackBreakerRescued restores one-shot rescue when an unsettled turn aborts before upstream.
    const rbSession = makeBreakerSession();
    armBreaker(rbSession);
    withBreakerRescueSuffix(rbSession, "NUDGE");
    assert.equal(breakerRescueAvailable(rbSession), false);
    assert.equal(rollbackBreakerRescued(rbSession), true);
    assert.equal(breakerRescueAvailable(rbSession), true, "rollback restores rescue availability");
    assert.equal(rollbackBreakerRescued(rbSession), false, "second rollback is a no-op");
    delete rbSession.metadata["compressFailStreak"];
    assert.equal(rollbackBreakerRescued(rbSession), false, "cleared streak does not rollback");
});

test("#8196/#8207 prepareGoogle: one-shot rescue fires once for shouldInject=true then stays suppressed", async () => {
    const { opts, kernelConfig, modelLimit } = makeTestOptsAndConfig();
    const core = createCore();
    const prompts = resolvePrompts();
    const req = makeFakeReq();
    const session = createSession(`rescue-should-inject-${Date.now()}`);
    const contents = makeRichGoogleContents();
    const systemPrompt = "Stable System Prompt ".repeat(80);

    armBreaker(session);
    seedUsage(session, Math.round(modelLimit * 0.42));

    const t1 = await prepareGoogle(
        makeGoogleBody(systemPrompt, contents) as never,
        opts,
        core,
        kernelConfig,
        prompts,
        {},
        () => {},
        session,
        false,
        modelLimit,
        MODEL,
        true,
        true,
        ORIGIN,
        req,
    );
    assert.equal(t1.nudgeOutcome, "injected", "one-shot rescue punches through armed breaker on shouldInject=true");
    assert.ok(extractTrailingUserText(String(t1.body)).includes("[BREAKER RESCUE:"), "injected wire carries [BREAKER RESCUE:");
    assert.equal((session.metadata["compressFailStreak"] as { rescued?: boolean }).rescued, true);

    // Clear local pressure gate so suppression on turn 2 comes strictly from the spent rescue.
    delete session.metadata["pressureNudgeGate"];
    seedUsage(session, Math.round(modelLimit * 0.44));

    const t2 = await prepareGoogle(
        makeGoogleBody(systemPrompt, contents) as never,
        opts,
        core,
        kernelConfig,
        prompts,
        {},
        () => {},
        session,
        false,
        modelLimit,
        MODEL,
        true,
        true,
        ORIGIN,
        req,
    );
    assert.notEqual(t2.nudgeOutcome, "injected", "second turn while still armed and rescued must stay suppressed");
    assert.ok(!extractTrailingUserText(String(t2.body)).includes("[BREAKER RESCUE:"), "no second rescue framing");
});

test("#8196/#8207 prepareGoogle: one-shot rescue fires once for nudgeEmergency=true (shouldInject=false) then stays suppressed", async () => {
    const modelLimit = 2_000_000;
    const { opts, kernelConfig } = makeTestOptsAndConfig(modelLimit, {
        maxContextLimit: "75%",
        emergencyThresholdPercent: "85%",
        nudgeMinUsage: "60%",
        nudgeGrowthTokens: 200_000,
        tierNudgeTokens: { t1: 500_000 },
    });
    const core = createCore();
    const prompts = resolvePrompts();
    const req = makeFakeReq();
    const session = createSession(`rescue-emergency-${Date.now()}`);
    const contents = makeRichGoogleContents(10, 10_000);
    const systemPrompt = "Stable Emergency System Prompt ".repeat(80);

    armBreaker(session);
    // 71% >= 70% emergency escalation line (maxContextLimit 75% - 5%), < 75% maxContextLimit -> shouldInject=false, nudgeEmergency=true
    seedUsage(session, Math.round(modelLimit * 0.71));

    const t1 = await prepareGoogle(
        makeGoogleBody(systemPrompt, contents) as never,
        opts,
        core,
        kernelConfig,
        prompts,
        {},
        () => {},
        session,
        false,
        modelLimit,
        MODEL,
        true,
        true,
        ORIGIN,
        req,
    );
    assert.equal(t1.nudge?.shouldInject, false, "kernel decision is idle below 75% maxContextLimit");
    assert.equal(t1.nudgeOutcome, "injected", "one-shot rescue fires on host nudgeEmergency=true");
    assert.ok(extractTrailingUserText(String(t1.body)).includes("[BREAKER RESCUE:"), "wire carries [BREAKER RESCUE:");
    assert.equal((session.metadata["compressFailStreak"] as { rescued?: boolean }).rescued, true);
    assert.notEqual(session.metadata["emergencyNudgeGate"], undefined, "emergencyNudgeGate stamped on delivered rescue");

    // Advance +60,000 tokens (>= 50K growthFloor) while staying < 75% so emergencyNudgeArmed would re-arm,
    // verifying the spent rescue keeps turn 2 suppressed while the breaker remains armed.
    seedUsage(session, Math.round(modelLimit * 0.74));
    const t2 = await prepareGoogle(
        makeGoogleBody(systemPrompt, contents) as never,
        opts,
        core,
        kernelConfig,
        prompts,
        {},
        () => {},
        session,
        false,
        modelLimit,
        MODEL,
        true,
        true,
        ORIGIN,
        req,
    );
    assert.notEqual(t2.nudgeOutcome, "injected", "second emergency turn while still armed stays suppressed");
    assert.ok(!extractTrailingUserText(String(t2.body)).includes("[BREAKER RESCUE:"));
});

test("#8196/#8207 prepareGoogle: all 4 local defer/hold guards hold delivery WITHOUT burning one-shot rescue", async () => {
    const core = createCore();
    const prompts = resolvePrompts();
    const req = makeFakeReq();
    const contents = makeRichGoogleContents();
    const promptA = "System Prompt A ".repeat(90);
    const promptB = "System Prompt B changed ".repeat(65);

    // 1. deferredForSysPromptChange (shouldInject=true path)
    {
        const { opts, kernelConfig, modelLimit } = makeTestOptsAndConfig();
        const session = createSession(`defer-sysprompt-${Date.now()}`);
        seedUsage(session, Math.round(modelLimit * 0.20));
        await prepareGoogle(makeGoogleBody(promptA, contents) as never, opts, core, kernelConfig, prompts, {}, () => {}, session, false, modelLimit, MODEL, true, true, ORIGIN, req);

        armBreaker(session);
        seedUsage(session, Math.round(modelLimit * 0.42));
        const deferred = await prepareGoogle(makeGoogleBody(promptB, contents) as never, opts, core, kernelConfig, prompts, {}, () => {}, session, false, modelLimit, MODEL, true, true, ORIGIN, req);
        assert.notEqual(deferred.nudgeOutcome, "injected", "sysprompt change defers rescue");
        assert.equal((session.metadata["compressFailStreak"] as { rescued?: boolean }).rescued, undefined, "defer must NOT consume rescued");
        assert.ok(!extractTrailingUserText(String(deferred.body)).includes("[BREAKER RESCUE:"));

        const delivered = await prepareGoogle(makeGoogleBody(promptB, contents) as never, opts, core, kernelConfig, prompts, {}, () => {}, session, false, modelLimit, MODEL, true, true, ORIGIN, req);
        assert.equal(delivered.nudgeOutcome, "injected", "next stable turn uses the preserved one-shot rescue");
        assert.ok(extractTrailingUserText(String(delivered.body)).includes("[BREAKER RESCUE:"));
        assert.equal((session.metadata["compressFailStreak"] as { rescued?: boolean }).rescued, true);
    }

    // 2. heldByLatchCap
    {
        const { opts, kernelConfig, modelLimit } = makeTestOptsAndConfig();
        const session = createSession(`defer-latch-${Date.now()}`);
        session.metadata["latchedNudges"] = Array.from({ length: MAX_LATCHED_NUDGES }, (_, i) => ({
            anchorId: `a${i}`,
            text: `latched nudge ${i}`,
            latchedAt: Date.now(),
        }));
        armBreaker(session);
        seedUsage(session, Math.round(modelLimit * 0.42));

        const held = await prepareGoogle(makeGoogleBody(promptA, contents) as never, opts, core, kernelConfig, prompts, {}, () => {}, session, false, modelLimit, MODEL, true, true, ORIGIN, req);
        assert.equal(held.nudgeOutcome, "gated", "latch cap holds rescue");
        assert.equal((session.metadata["compressFailStreak"] as { rescued?: boolean }).rescued, undefined, "latch cap must NOT consume rescued");
        assert.ok(!extractTrailingUserText(String(held.body)).includes("[BREAKER RESCUE:"));

        delete session.metadata["latchedNudges"];
        const delivered = await prepareGoogle(makeGoogleBody(promptA, contents) as never, opts, core, kernelConfig, prompts, {}, () => {}, session, false, modelLimit, MODEL, true, true, ORIGIN, req);
        assert.equal(delivered.nudgeOutcome, "injected", "preserved rescue fires once latch clears");
        assert.ok(extractTrailingUserText(String(delivered.body)).includes("[BREAKER RESCUE:"));
        assert.equal((session.metadata["compressFailStreak"] as { rescued?: boolean }).rescued, true);
    }

    // 3. heldByPressureCooldown
    {
        const { opts, kernelConfig, modelLimit } = makeTestOptsAndConfig();
        const session = createSession(`defer-cooldown-${Date.now()}`);
        const usageTokens = Math.round(modelLimit * 0.42);
        stampPressureNudgeGate(session, "over-limit", usageTokens);
        armBreaker(session);
        seedUsage(session, usageTokens);

        const held = await prepareGoogle(makeGoogleBody(promptA, contents) as never, opts, core, kernelConfig, prompts, {}, () => {}, session, false, modelLimit, MODEL, true, true, ORIGIN, req);
        assert.equal(held.nudgeOutcome, "gated", "pressure cooldown holds rescue");
        assert.equal((session.metadata["compressFailStreak"] as { rescued?: boolean }).rescued, undefined, "pressure cooldown must NOT consume rescued");
        assert.ok(!extractTrailingUserText(String(held.body)).includes("[BREAKER RESCUE:"));

        delete session.metadata["pressureNudgeGate"];
        const delivered = await prepareGoogle(makeGoogleBody(promptA, contents) as never, opts, core, kernelConfig, prompts, {}, () => {}, session, false, modelLimit, MODEL, true, true, ORIGIN, req);
        assert.equal(delivered.nudgeOutcome, "injected", "preserved rescue fires once cooldown clears");
        assert.ok(extractTrailingUserText(String(delivered.body)).includes("[BREAKER RESCUE:"));
        assert.equal((session.metadata["compressFailStreak"] as { rescued?: boolean }).rescued, true);
    }

    // 4. nudgeHeldAfterReject
    {
        const { opts, kernelConfig, modelLimit } = makeTestOptsAndConfig();
        const session = createSession(`defer-reject-${Date.now()}`);
        (session.transient ??= {}).nudgeHeldAfterReject = true;
        armBreaker(session);
        seedUsage(session, Math.round(modelLimit * 0.42));

        const held = await prepareGoogle(makeGoogleBody(promptA, contents) as never, opts, core, kernelConfig, prompts, {}, () => {}, session, false, modelLimit, MODEL, true, true, ORIGIN, req);
        assert.notEqual(held.nudgeOutcome, "injected", "nudgeHeldAfterReject holds rescue");
        assert.equal((session.metadata["compressFailStreak"] as { rescued?: boolean }).rescued, undefined, "reject hold must NOT consume rescued");
        assert.ok(!extractTrailingUserText(String(held.body)).includes("[BREAKER RESCUE:"));

        session.transient.nudgeHeldAfterReject = false;
        const delivered = await prepareGoogle(makeGoogleBody(promptA, contents) as never, opts, core, kernelConfig, prompts, {}, () => {}, session, false, modelLimit, MODEL, true, true, ORIGIN, req);
        assert.equal(delivered.nudgeOutcome, "injected", "preserved rescue fires after reject hold clears");
        assert.ok(extractTrailingUserText(String(delivered.body)).includes("[BREAKER RESCUE:"));
        assert.equal((session.metadata["compressFailStreak"] as { rescued?: boolean }).rescued, true);
    }

    // 5. deferredForSysPromptChange on nudgeEmergency=true path must neither stamp emergencyNudgeGate nor consume rescued
    {
        const modelLimit = 2_000_000;
        const { opts, kernelConfig } = makeTestOptsAndConfig(modelLimit, {
            maxContextLimit: "75%",
            emergencyThresholdPercent: "85%",
            nudgeMinUsage: "60%",
            nudgeGrowthTokens: 200_000,
            tierNudgeTokens: { t1: 500_000 },
        });
        const emergContents = makeRichGoogleContents(10, 10_000);
        const session = createSession(`defer-sysprompt-emerg-${Date.now()}`);
        seedUsage(session, Math.round(modelLimit * 0.20));
        await prepareGoogle(makeGoogleBody(promptA, emergContents) as never, opts, core, kernelConfig, prompts, {}, () => {}, session, false, modelLimit, MODEL, true, true, ORIGIN, req);

        armBreaker(session);
        seedUsage(session, Math.round(modelLimit * 0.71));
        const deferred = await prepareGoogle(makeGoogleBody(promptB, emergContents) as never, opts, core, kernelConfig, prompts, {}, () => {}, session, false, modelLimit, MODEL, true, true, ORIGIN, req);
        assert.notEqual(deferred.nudgeOutcome, "injected", "sysprompt change defers emergency rescue below 85%");
        assert.equal(session.metadata["emergencyNudgeGate"], undefined, "deferred emergency turn must NOT stamp emergencyNudgeGate");
        assert.equal((session.metadata["compressFailStreak"] as { rescued?: boolean }).rescued, undefined, "deferred emergency turn must NOT consume rescued");

        const delivered = await prepareGoogle(makeGoogleBody(promptB, emergContents) as never, opts, core, kernelConfig, prompts, {}, () => {}, session, false, modelLimit, MODEL, true, true, ORIGIN, req);
        assert.equal(delivered.nudgeOutcome, "injected");
        assert.ok(extractTrailingUserText(String(delivered.body)).includes("[BREAKER RESCUE:"));
        assert.equal((session.metadata["compressFailStreak"] as { rescued?: boolean }).rescued, true);
    }
});

test("prepareGoogle: escalationBand === 1 bypasses nudgeSuppressed", async () => {
    const modelLimit = 1_000_000;
    const { opts, kernelConfig } = makeTestOptsAndConfig(modelLimit, {
        maxContextLimit: "40%",
        emergencyThresholdPercent: "50%",
        nudgeMinUsage: "20%",
        nudgeGrowthTokens: 10_000,
        tierNudgeTokens: { t1: 10_000, t2: 50_000, t3: 100_000 },
    });
    const core = createCore();
    const prompts = resolvePrompts();
    const req = makeFakeReq();
    const session = createSession(`esc-band-suppress-${Date.now()}`);
    // 8 turns = 17 messages (~1,000 tok/msg). Compressing 3 spans of 4 msgs leaves ~5,000 tok (< t1 10,000).
    const contents = makeRichGoogleContents(8, 4_000);
    const systemPrompt = "Stable Escalation Band Prompt ".repeat(60);

    // Turn 1: assign refs and establish system prompt fingerprint below escalation band.
    seedUsage(session, Math.round(modelLimit * 0.15));
    const turn1 = await prepareGoogle(makeGoogleBody(systemPrompt, contents) as never, opts, core, kernelConfig, prompts, {}, () => {}, session, false, modelLimit, MODEL, true, true, ORIGIN, req);

    // Create 3 genuine T1 folds (each summary ~2,500 tok < 4,000 tok source; total ~7,500 tok >= halfT1 5,000, < t2 50,000).
    const folded = core.applyCompression({
        ranges: [
            { startRef: "m00001", endRef: "m00004", summary: "s".repeat(10_000) },
            { startRef: "m00005", endRef: "m00008", summary: "s".repeat(10_000) },
            { startRef: "m00009", endRef: "m00012", summary: "s".repeat(10_000) },
        ],
        messages: turn1.processedMessages,
        state: session.state,
        config: kernelConfig,
    });
    assert.equal(folded.state.blocks.length, 3, "three T1 blocks created");
    session.state = folded.state;

    // Arm suppress-nudge, then enter [35%, 40%) escalation band: escalationBand=1 must bypass suppression.
    session.metadata["selfHeal"] = { detected: "nudge-idle", action: "suppress-nudge", since: Date.now() };
    seedUsage(session, Math.round(modelLimit * 0.37));
    const turn2 = await prepareGoogle(makeGoogleBody(systemPrompt, contents) as never, opts, core, kernelConfig, prompts, {}, () => {}, session, false, modelLimit, MODEL, true, true, ORIGIN, req);
    assert.equal(turn2.nudge?.breakdown?.escalationBand, 1, `kernel armed escalationBand=1 (reason: ${turn2.nudge?.reason ?? "none"})`);
    assert.equal(turn2.nudgeOutcome, "injected", "escalationBand=1 must bypass nudgeSuppressed");
});

test("#8196 server pipeline: preflight fail-fast and overflow 400 rollback preserve one-shot breaker rescue", async () => {
    setRegistryForTest({});
    // Mock upstream returning 400 context overflow on generateContent (and 500 if called as summary)
    let upstreamHits = 0;
    const mockUpstream = http.createServer((_req, res) => {
        upstreamHits++;
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({
            error: { message: "The input token count exceeds the maximum number of tokens allowed (100)." },
        }));
    });
    mockUpstream.listen(0, "127.0.0.1");
    await once(mockUpstream, "listening");
    const upPort = (mockUpstream.address() as { port: number }).port;
    const upOrigin = `http://127.0.0.1:${upPort}`;

    const modelLimit = 100_000;
    const compress = {
        ...parseCompressSettings({
            maxContextLimit: "40%",
            emergencyThresholdPercent: "50%",
            outputHeadroomMaxPct: 0,
            nudgeMinUsage: "30%",
            nudgeGrowthTokens: 1000,
            tierNudgeTokens: { t1: 1000 },
            externalSummary: { enabled: false },
        }),
        injectTool: true,
        injectNudge: true,
    };
    const kernelConfig = applyCompressSettings(defaultConfig(modelLimit), modelLimit, compress) as Config;
    const opts = {
        ...loadOptions({}),
        port: 0,
        host: "127.0.0.1",
        upstream: upOrigin,
        routes: {
            [upOrigin]: {
                models: { [MODEL]: { context: modelLimit, output: 8192 } },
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

    const proxy = await startServer(opts);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    try {
        const sid = `http-rb-${Date.now()}`;
        const sess = getSession(sid, { protocol: "google", upstreamOrigin: upOrigin });
        armBreaker(sess);
        // Seed usage in emergency rescue window (42% > 40% maxContextLimit) and no usage-grade ceiling
        // so forward happens and hits upstream 400 overflow -> relay overflowRefold cannot fold (no ext summary) -> passes 400 back.
        sess.stats.lastInputTokens = Math.round(modelLimit * 0.42);
        sess.stats.lastInputTokensSource = "usage";
        sess.stats.lastUsageGradeTokens = sess.stats.lastInputTokens;
        sess.stats.lastInputTokensOrigin = upOrigin;
        sess.stats.lastInputTokensModel = MODEL;
        sess.stats.contextTokens = sess.stats.lastInputTokens;
        sess.stats.contextTokensSource = "usage";

        const bodyStr = JSON.stringify(makeGoogleBody("System ".repeat(30), makeRichGoogleContents(2, 200)));
        const resp = await fetch(`http://127.0.0.1:${proxyPort}/v1beta/models/${MODEL}:generateContent`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": sid },
            body: bodyStr,
        });
        assert.equal(resp.status, 400);
        assert.ok(upstreamHits >= 1);
        assert.equal(
            (sess.metadata["compressFailStreak"] as { rescued?: boolean }).rescued,
            undefined,
            "upstream 400 + overflowRefold failure must rollback one-shot rescue",
        );
        assert.equal(breakerRescueAvailable(sess), true, "rescue remains available after rejected turn");
    } finally {
        proxy.close();
        proxy.closeAllConnections();
        await once(proxy, "close");
        mockUpstream.close();
        mockUpstream.closeAllConnections();
        await once(mockUpstream, "close");
        await closeLogger();
        resetRegistryForTest();
    }
});
