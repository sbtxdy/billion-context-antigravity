import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import {
    ABSORBED_SUMMARY_PREFIX,
    ABSORB_PROMPT_MARKER,
    createCore,
    createInitialState,
    defaultConfig,
    DEFAULT_ABSORB_CONFIG,
    type AbsorbConfig,
    type AbsorbRecord,
    type Config,
    type CoreMessage,
} from "acp-kernel";
import { type BiliMessage, type GoogleContent } from "acp-kernel/wire";
import {
    applyAbsorbView,
    absorbEnabled,
    absorbToolName,
    effectiveAbsorbConfig,
    executeAbsorb,
    isProxyToolFor,
    storeEffectiveAbsorb,
} from "../src/absorb.ts";
import { applyBatchPrunePass, createBatchPruneLedger, replayBatchPruneCommitted } from "../src/batch-prune.ts";
import { mergeCompress, applyCompressSettings } from "../src/compress-settings.ts";
import { loadOptions, parseCompressSettings } from "../src/config.ts";
import { applyLiveZoneIngestClean, createIngestCleanLedger } from "../src/ingest-clean.ts";
import { _setInvariantJudgeForTest, judgeInboundOutbound, maybeJudgeContinuity, type JudgeVerdict } from "../src/invariant-judge.ts";
import { liveCompressionRanges } from "../src/live-ranges.ts";
import { uncoveredAudit } from "../src/uncovered.ts";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import { startServer } from "../src/server.ts";
import { _resetSessionsForTest, closeSessionStorage, getSession, type Session } from "../src/session.ts";
import { _resetUpstreamCircuitsForTest } from "../src/upstream-alerts.ts";
import { rmrf } from "./tmp-rm.ts";

const BIG_TEXT = "line of build output ".repeat(700); // ~3.7K tokens

function freshMsgs(): CoreMessage[] {
    return [
        { id: "u1", role: "user", contentType: "text", text: "run a big build" },
        { id: "a-tc", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "call_1", text: JSON.stringify({ command: "npm test" }) },
        { id: "t-res", role: "tool", contentType: "tool-result", toolCallId: "call_1", text: BIG_TEXT },
    ];
}

function makeTurn() {
    const core = createCore();
    const msgs = freshMsgs();
    // mediaOnly off: these host-plumbing tests exercise the credit/view
    // mechanism over a TEXT result; the #3402 media-scope gate is covered separately.
    const config: Config = { ...defaultConfig(200000), absorb: { ...DEFAULT_ABSORB_CONFIG, enabled: true, minToolTokens: 100, mediaOnly: false } };
    const turn = core.processTurn({ messages: msgs, state: createInitialState(), config, tokenCount: 0, renderTags: "text-only" });
    const byRef = Object.entries(turn.state.messageRefs.byRef ?? {});
    const refFor = (rawId: string): string => byRef.find(([, raw]) => raw === rawId)?.[0] ?? "";
    return { core, turn, config, refFor };
}

function makeSession(): Session {
    const session = getSession(`t-absorb-${Math.random().toString(36).slice(2)}`);
    session.stats.lastInputTokens = 100_000;
    return session;
}

test("absorbEnabled / absorbToolName respect config", () => {
    assert.equal(absorbEnabled(defaultConfig(200000)), false);
    assert.equal(absorbEnabled({ ...defaultConfig(200000), absorb: { ...DEFAULT_ABSORB_CONFIG, enabled: true } }), true);
    assert.equal(absorbToolName({ ...defaultConfig(200000), absorb: { ...DEFAULT_ABSORB_CONFIG, enabled: true, toolName: "acp_absorb" } }), "acp_absorb");
    assert.equal(absorbToolName(defaultConfig(200000)), "absorb");
});

test("isProxyToolFor: static ACP names always proxy; absorb only when effectively enabled", () => {
    const base = defaultConfig(200000);
    assert.equal(isProxyToolFor("compress", undefined, base), true);
    assert.equal(isProxyToolFor("absorb", undefined, base), false);
    assert.equal(isProxyToolFor("bash", undefined, base), false);

    const on: Config = { ...base, absorb: { ...DEFAULT_ABSORB_CONFIG, enabled: true } };
    assert.equal(isProxyToolFor("absorb", undefined, on), true);

    const session = getSession(`t-absorb-adjudicate-${Math.random().toString(36).slice(2)}`);
    storeEffectiveAbsorb(session, on);
    // Plugin tool API reads the per-session stored block even when the fallback
    // (base kernel config) has the feature off.
    assert.equal(isProxyToolFor("absorb", session, base), true);
    assert.equal(isProxyToolFor("compress", session, base), true);

    storeEffectiveAbsorb(session, base);
    assert.equal(isProxyToolFor("absorb", session, on), false);

    const renamed: Config = { ...base, absorb: { ...DEFAULT_ABSORB_CONFIG, enabled: true, toolName: "acp_absorb" } };
    assert.equal(isProxyToolFor("acp_absorb", undefined, renamed), true);
    assert.equal(isProxyToolFor("absorb", undefined, renamed), false);
});

test("effectiveAbsorbConfig: session metadata wins over fallback", () => {
    const on: AbsorbConfig = { ...DEFAULT_ABSORB_CONFIG, enabled: true, minToolTokens: 555 };
    const session = getSession(`t-absorb-meta-${Math.random().toString(36).slice(2)}`);
    storeEffectiveAbsorb(session, { ...defaultConfig(200000), absorb: on });
    assert.deepEqual(effectiveAbsorbConfig(session, defaultConfig(200000)), on);
    // defaultConfig() ships the kernel-default (disabled) block, so storing a
    // plain base config records "absorb off" for this session and shadows a
    // more permissive fallback.
    storeEffectiveAbsorb(session, defaultConfig(200000));
    const eff = effectiveAbsorbConfig(session, { ...defaultConfig(200000), absorb: on });
    assert.equal(eff?.enabled, false);
});

test("executeAbsorb: success records absorption, credits net exactly once", () => {
    const { turn, config, refFor } = makeTurn();
    const ref = refFor("t-res");
    assert.ok(ref, "tool result must have a ref");
    const session = makeSession();
    session.state = turn.state;
    const before = session.stats.compressCreditTokens ?? 0;
    const result = executeAbsorb({ ref, summary: "Build passed; 42 tests ok." }, "call_x", config.absorb!, {
        config,
        messages: turn.messages,
        session,
    }).text;
    assert.ok(!result.includes("FAILED"), result);
    assert.match(result, /^absorbed m\d+/);
    assert.equal(session.state.absorbed?.length, 1);
    const record = session.state.absorbed![0];
    assert.ok(record.tokensReclaimed > 0);
    assert.equal(session.state.stats.absorbedTokens, record.tokensReclaimed);
    assert.equal(session.stats.compressCreditTokens, before + record.tokensReclaimed);
    assert.equal(session.stats.lastInputTokens, 100_000 - record.tokensReclaimed);

    // Re-absorbing the same ref is an ok=true no-op and must NOT credit again.
    const again = executeAbsorb({ ref, summary: "retry" }, "call_y", config.absorb!, { config, messages: turn.messages, session }).text;
    assert.ok(!again.includes("FAILED"), again);
    assert.match(again, /already absorbed/);
    assert.equal(session.state.absorbed?.length, 1);
    assert.equal(session.stats.compressCreditTokens, before + record.tokensReclaimed);
});

test("executeAbsorb: bad ref and invalid input fail with FAILED marker", () => {
    const { turn, config } = makeTurn();
    const session = makeSession();
    session.state = turn.state;
    const badRef = executeAbsorb({ ref: "m99999", summary: "x" }, undefined, config.absorb!, { config, messages: turn.messages, session }).text;
    assert.match(badRef, /absorb failed: ref m99999/);
    assert.doesNotMatch(badRef, /\[absorb FAILED:\s*absorb failed/i, "double prefix must stay gone (#5555): " + badRef);
    const badInput = executeAbsorb({ summary: "no ref" }, undefined, config.absorb!, { config, messages: turn.messages, session }).text;
    assert.match(badInput, /\[absorb FAILED: invalid input/);
    assert.equal((session.state.absorbed ?? []).length, 0);
});

test("kernel gating: prompts honor minToolTokens/contextThresholdPct at processTurn time", () => {
    // Gates are evaluated when processTurn renders the turn, so each scenario
    // needs its own turn computed under that config (reusing one rendered view
    // across configs would see markers already baked in).
    const run = (absorb: AbsorbConfig, tokenCount = 100_000): boolean => {
        const core = createCore();
        const cfg: Config = { ...defaultConfig(200000), absorb };
        const turn = core.processTurn({ messages: freshMsgs(), state: createInitialState(), config: cfg, tokenCount, renderTags: "text-only" });
        return turn.messages.some((m) => (m.text ?? "").includes("[ACP absorb]"));
    };
    // mediaOnly pinned off: these scenarios isolate the token/context gates;
    // the #3402 media-scope gate is covered separately in the kernel suite.
    const A = { ...DEFAULT_ABSORB_CONFIG, mediaOnly: false };
    assert.equal(run({ ...A, enabled: true, minToolTokens: 100 }), true, "large eligible result is prompted");
    assert.equal(run({ ...A, enabled: true, minToolTokens: 100_000 }), false, "minToolTokens gate");
    assert.equal(run({ ...A, enabled: true, minToolTokens: 100, contextThresholdPct: 0.8 }), false, "below context threshold (50% usage)");
    assert.equal(run({ ...A, enabled: true, minToolTokens: 100, contextThresholdPct: 0.8 }, 180_000), true, "above context threshold (90% usage)");
    // excludeTools is a known no-op on tool RESULTS: the wire projections build
    // result CoreMessages without toolName, so isAbsorbCandidate's name guard
    // never fires (ranxianglei/acp-kernel#213). Asserting current behavior so a
    // kernel fix flips this line red instead of silently changing semantics.
    assert.equal(run({ ...A, enabled: true, minToolTokens: 100, excludeTools: ["bash"] }), true, "excluded tool name (kernel limitation)");
    assert.equal(run({ ...A, enabled: false, minToolTokens: 100 }), false, "feature disabled");
});

test("applyAbsorbView: hides recorded pairs even after the feature is disabled", () => {
    const { turn, config, refFor } = makeTurn();
    const session = makeSession();
    session.state = turn.state;
    const ref = refFor("t-res");
    const result = executeAbsorb({ ref, summary: "short" }, undefined, config.absorb!, { config, messages: turn.messages, session }).text;
    assert.ok(!result.includes("FAILED"), result);
    const hidden = applyAbsorbView(turn.messages, session.state, defaultConfig(200000), 100_000);
    assert.deepEqual(hidden.map((m) => m.id), ["u1"], "both halves of the absorbed pair are hidden");
    assert.ok(!hidden.some((m) => (m.text ?? "").includes("[ACP absorb]")));
});

test("mergeCompress: absorb sub-fields merge deepest-wins like other nested fields", () => {
    const merged = mergeCompress(
        { absorb: { enabled: true, minToolTokens: 500 } },
        { absorb: { contextThresholdPct: "75%" } },
        { absorb: { excludeTools: ["bash"] } },
    );
    assert.deepEqual(merged.absorb, { enabled: true, minToolTokens: 500, contextThresholdPct: "75%", excludeTools: ["bash"] });
    const partial = mergeCompress({ absorb: { enabled: true } }, undefined, { absorb: { toolName: "x" } });
    assert.deepEqual(partial.absorb, { enabled: true, toolName: "x" });
    assert.equal(mergeCompress(undefined, undefined, undefined).absorb, undefined);
});

test("applyCompressSettings: maps settings absorb onto kernel AbsorbConfig with defaults + percent parse", () => {
    const base = defaultConfig(200000);
    const out = applyCompressSettings(base, 200_000, { absorb: { enabled: true, contextThresholdPct: "80%" } });
    assert.deepEqual(out.absorb, {
        enabled: true,
        toolName: "absorb",
        minToolTokens: 4000,
        contextThresholdPct: 0.8,
        excludeTools: [],
        mediaOnly: true,
    });
    const numeric = applyCompressSettings(base, 200_000, { absorb: { enabled: false, minToolTokens: 250, contextThresholdPct: 0.5 } });
    assert.equal(numeric.absorb?.enabled, false);
    assert.equal(numeric.absorb?.minToolTokens, 250);
    assert.equal(numeric.absorb?.contextThresholdPct, 0.5);
    const absent = applyCompressSettings(base, 200_000, {});
    assert.deepEqual(absent.absorb, base.absorb, "absent settings leave the base absorb block untouched");
});

test("parseCompressSettings: validates absorb sub-object field-by-field, rejects whole block on any bad field", () => {
    const good = parseCompressSettings({ absorb: { enabled: true, minToolTokens: 100, contextThresholdPct: "75%", excludeTools: ["bash"], toolName: "abs" } });
    assert.deepEqual(good?.absorb, { enabled: true, minToolTokens: 100, contextThresholdPct: "75%", excludeTools: ["bash"], toolName: "abs" });
    assert.equal(parseCompressSettings({ absorb: { enabled: "yes" } }), undefined);
    assert.equal(parseCompressSettings({ absorb: { minToolTokens: "big" } }), undefined);
    assert.equal(parseCompressSettings({ absorb: { contextThresholdPct: "abc" } }), undefined);
    assert.equal(parseCompressSettings({ absorb: { excludeTools: "bash" } }), undefined);
    assert.equal(parseCompressSettings({ absorb: { toolName: "" } }), undefined);
    assert.equal(parseCompressSettings({ absorb: { mediaOnly: false } })?.absorb?.mediaOnly, false);
    assert.equal(parseCompressSettings({ absorb: { mediaOnly: "yes" } }), undefined);
    assert.equal(parseCompressSettings({ absorb: [] }), undefined);
    // A bad absorb field rejects sibling fields too (whole-block convention).
    assert.equal(parseCompressSettings({ tiers: false, absorb: { enabled: 1 } }), undefined);
});

test("persist round-trip: absorbed records and absorbedTokens survive save/load", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-absorb-"));
    const store = new SessionStore({ dir, debounceMs: 0 });
    const session = getSession(`t-absorb-persist-${Math.random().toString(36).slice(2)}`, { protocol: "anthropic" });
    const record: AbsorbRecord = {
        toolCallId: "call_1",
        callMessageId: "a-tc",
        resultMessageId: "t-res",
        summary: "Build passed.",
        tokensReclaimed: 4321,
        createdAt: Date.now(),
    };
    session.state.absorbed = [record];
    session.state.stats.absorbedTokens = 4321;
    assert.equal(store.flushSync(session), true);
    const loaded = store.loadSync(session.id, { protocol: "anthropic" });
    assert.ok(loaded, "session must reload");
    assert.deepEqual(loaded!.state.absorbed, [record], "absorbed records must survive restart");
    assert.equal(loaded!.state.stats.absorbedTokens, 4321);
});

test("AC-2 & AC-3: proxy inline-summary executeAbsorb credits net media savings without false warning and survives ingestClean/batchPrune", () => {
    const core = createCore();
    const imgMsg = Object.assign(
        {
            id: "t-img",
            role: "tool" as const,
            contentType: "tool-result" as const,
            toolName: "read_file",
            toolCallId: "call_img",
            text: "Created At: 2026-12-03\nShowing preview-inline-light.png",
        },
        {
            rawGoogleParts: [
                {
                    functionResponse: {
                        id: "call_img",
                        name: "read_file",
                        response: { output: "Created At: 2026-12-03\nShowing preview-inline-light.png" },
                        parts: [{ inlineData: { mimeType: "image/png", data: "D".repeat(200_000) } }],
                    },
                },
            ],
        },
    ) as BiliMessage;
    const msgs: BiliMessage[] = [
        { id: "u1", role: "user", contentType: "text", text: "inspect light preview" },
        { id: "a-tc", role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: "call_img", text: '{"Path":"preview.png"}' },
        imgMsg,
    ];
    const cfg: Config = {
        ...defaultConfig(200000),
        absorb: { ...DEFAULT_ABSORB_CONFIG, enabled: true, mediaOnly: true },
    };
    const turn = core.processTurn({
        messages: msgs,
        state: createInitialState(),
        config: cfg,
        tokenCount: 5000,
        renderTags: "text-only",
        absorbViewMode: "inline-summary",
    });
    const ref = turn.state.messageRefs.byRaw["t-img"]!;
    assert.ok(ref);

    const session = makeSession();
    session.state = turn.state;
    const summary = "Light preview shows blue primary button and competing green row action pill.";
    const receipt = executeAbsorb({ ref, summary }, "abs_call_1", cfg.absorb!, {
        config: cfg,
        messages: turn.messages,
        session,
        viewMode: "inline-summary",
    }).text;
    assert.match(receipt, /^absorbed m\d+/);
    assert.ok(!receipt.includes("distill harder"), `concise media summary must not trigger false bloat warning: ${receipt}`);
    assert.ok(session.state.absorbed![0]!.tokensReclaimed >= 1000, "net media savings credited");

    const view1 = applyAbsorbView(msgs, session.state, defaultConfig(200000), 100_000, "inline-summary") as BiliMessage[];
    assert.deepEqual(view1.map((m) => m.id), ["u1", "a-tc", "t-img"], "call and result slots preserved");
    assert.ok(view1[2]!.text!.startsWith(ABSORBED_SUMMARY_PREFIX));
    assert.ok(view1[2]!.text!.includes(summary));

    // ingestClean with a stale pre-absorb cleanedById entry (real __acpIngestCleanV1 schema) must NOT overwrite the absorbed summary
    const cleanLedger = createIngestCleanLedger();
    cleanLedger.cleanedById["t-img"] = JSON.stringify({
        __acpIngestCleanV1: "google-fr",
        parts: { "0": { output: "stale pre-absorb text" } },
        text: "stale pre-absorb text",
    });
    const cleaned = applyLiveZoneIngestClean(view1, { config: { enabled: true, redactSecrets: true }, ledger: cleanLedger });
    assert.equal(cleaned.messages[2]!.text, view1[2]!.text, "ingestClean must not overwrite absorbed summary");

    // batchPrune replay with a stale committed entry must NOT overwrite the absorbed summary
    const bpLedger = createBatchPruneLedger();
    bpLedger.committed["t-img"] = { kind: "shed-old-media", stubText: "[acp-pruned: stale]", savedTokens: 100, committedAtTurn: 1 };
    const replayed = replayBatchPruneCommitted(view1, bpLedger);
    assert.equal(replayed.messages[2]!.text, view1[2]!.text, "batchPrune replay must not overwrite absorbed summary");
    const bpPass = applyBatchPrunePass(view1, {
        config: { enabled: true, snipEnabled: false, idleColdMinutes: 0 },
        ledger: createBatchPruneLedger(),
    });
    assert.equal(bpPass.messages[2]!.text, view1[2]!.text);
});

test("AC-4: end-to-end Google v1internal proxy absorb keeps signed tool-call, retains summary on Round 2 and Turn 2+, and passes invariant-judge cleanly", async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "bili-absorb-e2e-"));
    const prevXdgState = process.env.XDG_STATE_HOME;
    const prevXdgData = process.env.XDG_DATA_HOME;
    const prevSessDir = process.env.BILI_SESSIONS_DIR;
    process.env.XDG_STATE_HOME = tmpDir;
    process.env.XDG_DATA_HOME = tmpDir;
    process.env.BILI_SESSIONS_DIR = path.join(tmpDir, "sessions");

    const verdicts: JudgeVerdict[] = [];
    _setInvariantJudgeForTest(true, (v) => verdicts.push(v));
    _resetUpstreamCircuitsForTest();

    const receivedBodies: Array<{ contents: GoogleContent[] }> = [];
    let callIdx = 0;
    const sse = (body: Record<string, unknown>) => `data: ${JSON.stringify({ response: body })}\n\n`;
    const summaryText = "Preview shows light card with green+blue button clash and 12px outer radius.";

    const upstream = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { request?: { contents?: GoogleContent[] } };
        const contents = parsed.request?.contents ?? [];
        receivedBodies.push({ contents });
        callIdx++;

        res.writeHead(200, { "content-type": "text/event-stream" });
        if (callIdx === 1) {
            // Round 1 of Turn 1: locate the [ACP absorb] ref from the projected functionResponse
            const imgFr = contents[2]?.parts?.find((p) => p.functionResponse?.id === "call_img_1")?.functionResponse;
            const outText = String((imgFr?.response as { output?: string } | undefined)?.output ?? "");
            const m = /call absorb\(\{ ref: "(m\d+)"/.exec(outText);
            if (!m) {
                res.writeHead(500);
                res.end(`Missing [ACP absorb] directive on functionResponse: ${outText}`);
                return;
            }
            assert.match(outText, /~1\.0K tokens/, `prompt must advertise bounded media tokens, got: ${outText}`);
            res.write(sse({
                candidates: [{
                    content: {
                        role: "model",
                        parts: [{
                            functionCall: {
                                id: "call_abs_1",
                                name: "absorb",
                                args: { ref: m[1], summary: summaryText },
                            },
                            thoughtSignature: "sig_abs_r1",
                        }],
                    },
                    finishReason: "STOP",
                }],
                usageMetadata: { promptTokenCount: 25_000, cachedContentTokenCount: 20_000, candidatesTokenCount: 40 },
            }));
        } else if (callIdx === 2) {
            // Round 2 of Turn 1: continue normal answer after absorb
            res.write(sse({
                candidates: [{
                    content: { role: "model", parts: [{ text: "Audit noted." }] },
                    finishReason: "STOP",
                }],
                usageMetadata: { promptTokenCount: 24_000, cachedContentTokenCount: 20_000, candidatesTokenCount: 12 },
            }));
        } else {
            // Turn 2: model sees retained summary and answers
            res.write(sse({
                candidates: [{
                    content: { role: "model", parts: [{ text: "Using retained preview summary." }] },
                    finishReason: "STOP",
                }],
                usageMetadata: { promptTokenCount: 24_200, cachedContentTokenCount: 23_800, candidatesTokenCount: 15 },
            }));
        }
        res.end();
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const upUrl = `http://127.0.0.1:${upstreamPort}`;

    const baseOpts = loadOptions({});
    const kCfg = {
        ...defaultConfig(1_048_576),
        absorb: { ...DEFAULT_ABSORB_CONFIG, enabled: true, mediaOnly: true },
    };
    const opts = {
        ...baseOpts,
        host: "127.0.0.1",
        port: 0,
        upstream: upUrl,
        compress: {
            ...baseOpts.compress,
            injectTool: true,
            injectNudge: false,
            absorb: { enabled: true, mediaOnly: true },
            ingestClean: { enabled: true, redactSecrets: true },
            batchPrune: { enabled: true, shedOldMedia: true, snipEnabled: false, idleColdMinutes: 0 },
        },
        routes: {
            [upUrl]: {
                models: { "gemini-4-neon-xhigh": { context: 1_048_576, output: 65536 } },
            },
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
    const convId = "88888888-4444-4555-8666-777777777777";
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

    try {
        _resetSessionsForTest();
        _setStoreForTest(new SessionStore({ enabled: false }));
        proxy = await startServer(opts);
        if (!proxy.listening) await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;

        const sendV1 = async (contents: GoogleContent[]) => {
            const res = await fetch(
                `http://127.0.0.1:${proxyPort}/bili/${upUrl}/v1internal:streamGenerateContent?alt=sse`,
                {
                    method: "POST",
                    headers: { "content-type": "application/json", "user-agent": "antigravity/2.0" },
                    body: JSON.stringify({
                        project: "test-proj",
                        requestId: `agent/${convId}`,
                        model: "gemini-4-neon-xhigh",
                        userAgent: "antigravity",
                        requestType: "agent",
                        request: {
                            contents,
                            systemInstruction: {
                                parts: [{ text: `System.\n<user_information>\nConversation ID: ${convId}\n</user_information>` }],
                            },
                            tools: [{
                                functionDeclarations: [{
                                    name: "read_file",
                                    description: "Read a file",
                                    parameters: { type: "OBJECT", properties: { Path: { type: "STRING" } } },
                                }],
                            }],
                        },
                    }),
                },
            );
            return { status: res.status, body: await res.text() };
        };

        // Parallel Gemini model turn: signed PNG read_file + unsigned sibling text read_file
        const turn1Contents: GoogleContent[] = [
            { role: "user", parts: [{ text: "Audit the light card preview and theme.css." }] },
            {
                role: "model",
                parts: [
                    {
                        functionCall: { id: "call_img_1", name: "read_file", args: { Path: "docs/preview-inline-light.png" } },
                        thoughtSignature: "sig_parallel_lead",
                    },
                    {
                        functionCall: { id: "call_css_1", name: "read_file", args: { Path: "ui/shared/theme.css" } },
                    },
                ],
            },
            {
                role: "user",
                parts: [
                    {
                        functionResponse: {
                            id: "call_img_1",
                            name: "read_file",
                            response: { output: "Created At: 2026-12-03\nShowing image preview-inline-light.png" },
                            parts: [{ inlineData: { mimeType: "image/png", data: pngBase64 } }],
                        },
                    },
                    {
                        functionResponse: {
                            id: "call_css_1",
                            name: "read_file",
                            response: { output: ":root { --accent: #0071e3; }" },
                        },
                    },
                ],
            },
        ];

        const r1 = await sendV1(turn1Contents);
        assert.equal(r1.status, 200);
        assert.ok(!r1.body.includes("distill harder"), `no false bloat warning in streamed marker: ${r1.body}`);
        assert.equal(receivedBodies.length, 2, "Turn 1 should execute Round 1 (absorb) + Round 2 (answer)");

        // Inspect Round 2 body: signed leading call intact, inlineData gone, summary retained in place
        const r2ModelParts = receivedBodies[1]!.contents[1]!.parts!;
        assert.equal(r2ModelParts.length, 2, "Round 2 keeps both parallel functionCalls");
        assert.equal(r2ModelParts[0]!.functionCall?.id, "call_img_1");
        assert.equal(r2ModelParts[0]!.thoughtSignature, "sig_parallel_lead", "leading thoughtSignature preserved");
        const r2ImgFr = receivedBodies[1]!.contents[2]!.parts!.find((p) => p.functionResponse?.id === "call_img_1")!.functionResponse!;
        assert.equal(r2ImgFr.parts, undefined, "Round 2 strips nested PNG inlineData");
        assert.ok(String((r2ImgFr.response as { output?: string }).output ?? "").includes(summaryText), "Round 2 retains distilled summary");

        // Turn 2: Client resends raw history + echoed 🫧 marker WITHOUT any absorb tool call
        const turn2Contents: GoogleContent[] = [
            ...turn1Contents,
            {
                role: "model",
                parts: [{ text: "\n🫧 [ACP] absorbed m00004 (~1.0K tokens → summary ~16). The original tool output is now hidden; your summary is the durable record.\nAudit noted." }],
            },
            { role: "user", parts: [{ text: "What issues did you see in the light preview?" }] },
        ];
        const r2 = await sendV1(turn2Contents);
        assert.equal(r2.status, 200);
        assert.equal(receivedBodies.length, 3, "Turn 2 completes in a single round without re-prompting absorb");

        const t2ModelParts = receivedBodies[2]!.contents[1]!.parts!;
        assert.deepEqual(t2ModelParts, r2ModelParts, "Turn 2 parallel calls + thoughtSignature byte-identical to Round 2");
        const t2ImgFr = receivedBodies[2]!.contents[2]!.parts!.find((p) => p.functionResponse?.id === "call_img_1")!.functionResponse!;
        assert.equal(t2ImgFr.parts, undefined, "Turn 2 strips nested PNG inlineData");
        assert.equal(
            (t2ImgFr.response as { output?: string }).output,
            (r2ImgFr.response as { output?: string }).output,
            "Turn 2 absorbed summary is byte-identical to Round 2",
        );
        assert.ok(!JSON.stringify(receivedBodies[2]!.contents).includes(ABSORB_PROMPT_MARKER), "Turn 2 does not re-prompt absorb");

        // Every invariant-judge verdict across Turn 1 main, Turn 1 loop Round 2, and Turn 2 main must be ok
        assert.ok(verdicts.length >= 2, `expected main + loop/turn2 judge verdicts, got ${verdicts.length}`);
        for (const v of verdicts) {
            assert.equal(v.ok, true, `invariant-judge (${v.lane}) must pass cleanly: ${JSON.stringify(v.violations)}`);
        }

        // Negative guard: an unsanctioned rewrite of a non-absorbed sibling result MUST still fail invariant-judge
        const entryNeg: CoreMessage[] = [
            { id: "c_sib", role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: "call_css_1", text: "{}" },
            { id: "r_sib", role: "tool", contentType: "tool-result", toolName: "read_file", toolCallId: "call_css_1", text: ":root { --accent: #0071e3; }" },
        ];
        const exitNeg: CoreMessage[] = [
            entryNeg[0]!,
            { ...entryNeg[1]!, text: "corrupted unauthorized rewrite" },
        ];
        const negVerdict = judgeInboundOutbound(entryNeg, exitNeg, {
            sanctionedAbsorbedToolCallIds: new Set(["call_img_1"]),
        });
        assert.equal(negVerdict.ok, false, "unsanctioned rewrite of non-absorbed sibling must still trip invariant-judge");
        assert.equal(negVerdict.violations[0]?.kind, "mid-history-rewrite");
    } finally {
        _setInvariantJudgeForTest(false);
        if (proxy) {
            proxy.closeAllConnections?.();
            await new Promise<void>((resolve) => proxy!.close(() => resolve()));
        }
        await closeSessionStorage();
        _resetSessionsForTest();
        _resetStoreForTest();
        upstream.closeAllConnections?.();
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

test("Review regressions: ingestClean preserves [ACP absorb], inline-summary status/uncovered stays aligned, rescale-note continuity passes, secret summary redacts, and strict absorbed judge enforces media strip", () => {
    // P1-1: Turn-1 ingestClean (redactSecrets) on a prompted Google media tool-result keeps [ACP absorb] intact
    // and never bakes the ephemeral [ACP absorb] directive into ledger.cleanedById.
    const fakeGhToken = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
    const secretOutput = `Preview token=${fakeGhToken} loaded`;
    const promptTail = '\n\n[ACP absorb] This tool result (~1.6K tokens) is large — call absorb({ ref: "m00003", summary: "..." }) immediately.';
    const mediaMsg: BiliMessage = {
        id: "t-secret-img",
        role: "tool",
        contentType: "tool-result",
        toolName: "read_file",
        toolCallId: "call_sec_1",
        text: `${secretOutput}${promptTail}`,
        rawGoogleParts: [{
            functionResponse: {
                id: "call_sec_1",
                name: "read_file",
                response: { output: secretOutput },
                parts: [{ inlineData: { mimeType: "image/png", data: "A".repeat(4000) } }],
            },
        }],
    };
    const icTurn1 = applyLiveZoneIngestClean([mediaMsg], {
        config: { enabled: true, redactSecrets: true },
        ledger: createIngestCleanLedger(),
    });
    assert.equal(icTurn1.cleanedCount, 1);
    assert.ok(!icTurn1.messages[0]!.text!.includes("ghp_1234567890"), "secret must be redacted");
    assert.ok(icTurn1.messages[0]!.text!.includes(ABSORB_PROMPT_MARKER), "Turn-1 ingestClean must preserve trailing [ACP absorb] prompt");
    const storedPatch = icTurn1.ledger.cleanedById["t-secret-img"]!;
    assert.ok(!storedPatch.includes(ABSORB_PROMPT_MARKER), "cleanedById must NOT bake ephemeral [ACP absorb] prompt");
    // Turn-2 replay with [ACP absorb] re-injected still preserves [ACP absorb]
    const icTurn2 = applyLiveZoneIngestClean([mediaMsg], {
        config: { enabled: true, redactSecrets: true },
        ledger: icTurn1.ledger,
    });
    assert.equal(icTurn2.replayedCount, 1);
    assert.ok(icTurn2.messages[0]!.text!.includes(ABSORB_PROMPT_MARKER), "Turn-2 replay must preserve re-injected [ACP absorb]");

    // P2-1: executeAbsorb redacts secrets in summary when compressAudit/ingestClean redactSecrets is enabled
    const core = createCore();
    const cfgRedact = applyCompressSettings(
        defaultConfig(200_000),
        200_000,
        { absorb: { enabled: true, mediaOnly: true }, compressAudit: { redactSecrets: true } },
    );
    const msgs: BiliMessage[] = [
        { id: "u1", role: "user", contentType: "text", text: "check screenshot" },
        { id: "c1", role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: "call_sec_1", text: "{}" },
        {
            ...mediaMsg,
            text: "Showing screenshot",
            rawGoogleParts: [{
                functionResponse: {
                    id: "call_sec_1",
                    name: "read_file",
                    response: { output: "Showing screenshot" },
                    parts: [{ inlineData: { mimeType: "image/png", data: "A".repeat(4000) } }],
                },
            }],
        },
        { id: "a1", role: "assistant", contentType: "text", text: "ok".repeat(300) },
        { id: "u2", role: "user", contentType: "text", text: "continue" },
        { id: "a2", role: "assistant", contentType: "text", text: "working" },
        { id: "u3", role: "user", contentType: "text", text: "latest" },
    ];
    const t1 = core.processTurn({ messages: msgs, state: createInitialState(), config: cfgRedact, tokenCount: 50_000, absorbViewMode: "inline-summary" });
    const session = makeSession();
    session.state = t1.state;
    const ref = session.state.messageRefs.byRaw["t-secret-img"]!;
    const absRes = executeAbsorb(
        { ref, summary: `Screenshot displays token ${fakeGhToken} in sidebar` },
        "abs_sec_1",
        cfgRedact.absorb!,
        { config: cfgRedact, messages: t1.messages, session, viewMode: "inline-summary" },
    );
    assert.match(absRes.text, /^absorbed m\d+/);
    const storedSummary = session.state.absorbed![0]!.summary;
    assert.ok(!storedSummary.includes("ghp_1234567890"), `absorbed summary must redact secret: ${storedSummary}`);
    assert.ok(storedSummary.includes("[REDACTED:"), `absorbed summary must record redaction marker: ${storedSummary}`);

    // P1-2: liveCompressionRanges & uncoveredAudit with absorbViewMode="inline-summary" do not misreport absorbed pairs as UNCOVERED
    const t2 = core.processTurn({ messages: msgs, state: session.state, config: cfgRedact, tokenCount: 50_000, absorbViewMode: "inline-summary" });
    session.state = t2.state;
    const statusCfg = { ...cfgRedact, preserveRecentMessages: 1, preserveRecentTokens: 10, compress: { ...cfgRedact.compress, minCompressRange: 50 } };
    const live = liveCompressionRanges({
        core,
        config: statusCfg,
        messages: t2.messages,
        compressMessages: msgs,
        session,
        absorbViewMode: "inline-summary",
    });
    const audit = uncoveredAudit({
        core,
        messages: t2.messages,
        state: session.state,
        config: statusCfg,
        tokenCount: 50_000,
        applyView: msgs,
        absorbViewMode: "inline-summary",
        normalRanges: live?.ranges,
        actionableSpans: live?.ranges ?? [],
    });
    const uncoveredContainsAbsorbed = audit.runs.some((r) => r.startRef === ref || r.endRef === ref);
    assert.equal(uncoveredContainsAbsorbed, false, `inline-summary uncoveredAudit must not misclassify absorbed ref ${ref} as structurally uncovered`);

    // P1-3: Round 1→2 continuity skips Round 1 [bili][resized] side-note once Round 2 absorbs the image
    const prevBody = JSON.stringify({
        contents: [
            { role: "user", parts: [{ text: "check image" }] },
            { role: "model", parts: [{ functionCall: { id: "call_r1", name: "read_file", args: {} } }] },
            {
                role: "user",
                parts: [
                    { text: "[bili][resized] 本图已降采样/downsampled: now 1280×720 (88KB), original 2560×1440 (640KB) — ref m00003" },
                    {
                        functionResponse: {
                            id: "call_r1",
                            name: "read_file",
                            response: { output: "Showing img.png\n\n[ACP absorb] This tool result (~1.6K tokens)..." },
                            parts: [{ inlineData: { mimeType: "image/png", data: "AAAA" } }],
                        },
                    },
                ],
            },
        ],
    });
    const nextBody = JSON.stringify({
        contents: [
            { role: "user", parts: [{ text: "check image" }] },
            { role: "model", parts: [{ functionCall: { id: "call_r1", name: "read_file", args: {} } }] },
            {
                role: "user",
                parts: [
                    {
                        functionResponse: {
                            id: "call_r1",
                            name: "read_file",
                            response: { output: "[ACP absorbed m00003]\nConcise summary of chart." },
                        },
                    },
                ],
            },
        ],
    });
    const contVerdicts: JudgeVerdict[] = [];
    _setInvariantJudgeForTest(true, (v) => contVerdicts.push(v));
    try {
        maybeJudgeContinuity(prevBody, nextBody, "google", "sess-rescale-absorb", undefined, undefined, undefined, new Set(["call_r1"]));
        assert.equal(contVerdicts.length, 1);
        assert.equal(contVerdicts[0]!.ok, true, `Round 1 rescale note dropped after absorb must judge clean: ${JSON.stringify(contVerdicts[0]!.violations)}`);
    } finally {
        _setInvariantJudgeForTest(false);
    }

    // P2-2: sanctionedAbsorbedResultIds MUST reject if raw media wasn't stripped or text lacks ABSORBED_SUMMARY_PREFIX
    const entryStrict: BiliMessage[] = [
        { id: "c_s", role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: "call_s", text: "{}" },
        { id: "r_s", role: "tool", contentType: "tool-result", toolName: "read_file", toolCallId: "call_s", text: "Showing img.png", imageBase64: "AAAA" },
    ];
    const exitStillHasMedia: BiliMessage[] = [
        entryStrict[0]!,
        { id: "r_s", role: "tool", contentType: "tool-result", toolName: "read_file", toolCallId: "call_s", text: `${ABSORBED_SUMMARY_PREFIX} m00002]\nsummary`, imageBase64: "AAAA" },
    ];
    const exitBadPrefix: BiliMessage[] = [
        entryStrict[0]!,
        { id: "r_s", role: "tool", contentType: "tool-result", toolName: "read_file", toolCallId: "call_s", text: "unexpected non-absorbed rewrite" },
    ];
    const vMedia = judgeInboundOutbound(entryStrict, exitStillHasMedia, { sanctionedAbsorbedResultIds: new Set(["r_s"]) });
    assert.equal(vMedia.ok, false, "sanctionedAbsorbedResultIds must reject when raw media was NOT stripped");
    const vPrefix = judgeInboundOutbound(entryStrict, exitBadPrefix, { sanctionedAbsorbedResultIds: new Set(["r_s"]) });
    assert.equal(vPrefix.ok, false, "sanctionedAbsorbedResultIds must reject when text lacks ABSORBED_SUMMARY_PREFIX");
});

test("AC-R3-K2: host processTurn + executeAbsorb matrix across mediaOnly true/false, short-text screenshot, plain text, and CCR placeholder with inline screenshot", () => {
    const core = createCore();
    const bigDom = "<div>snapshot line content</div>\n".repeat(450);
    const pngB64 = "A".repeat(8000);

    const buildMsgs = (): BiliMessage[] => [
        { id: "u1", role: "user", contentType: "text", text: "audit page and logs" },
        { id: "c-small", role: "assistant", contentType: "tool-call", toolName: "echo", toolCallId: "call_small", text: "{}" },
        { id: "r-small", role: "tool", contentType: "tool-result", toolName: "echo", toolCallId: "call_small", text: "ok" },
        { id: "c-big", role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: "call_big", text: "{}" },
        { id: "r-big", role: "tool", contentType: "tool-result", toolName: "read_file", toolCallId: "call_big", text: BIG_TEXT },
        { id: "c-shot", role: "assistant", contentType: "tool-call", toolName: "screenshot", toolCallId: "call_shot", text: "{}" },
        {
            id: "r-shot",
            role: "tool",
            contentType: "tool-result",
            toolName: "screenshot",
            toolCallId: "call_shot",
            text: "Showing shot.png",
            rawGoogleParts: [{
                functionResponse: {
                    id: "call_shot",
                    name: "screenshot",
                    response: { output: "Showing shot.png" },
                    parts: [{ inlineData: { mimeType: "image/png", data: pngB64 } }],
                },
            }],
        },
        { id: "c-ccr-img", role: "assistant", contentType: "tool-call", toolName: "browser_snapshot", toolCallId: "call_ccr_img", text: "{}" },
        {
            id: "r-ccr-img",
            role: "tool",
            contentType: "tool-result",
            toolName: "browser_snapshot",
            toolCallId: "call_ccr_img",
            text: bigDom,
            rawGoogleParts: [{
                functionResponse: {
                    id: "call_ccr_img",
                    name: "browser_snapshot",
                    response: { output: bigDom },
                    parts: [{ inlineData: { mimeType: "image/png", data: pngB64 } }],
                },
            }],
        },
        { id: "u2", role: "user", contentType: "text", text: "continue" },
    ];

    for (const mediaOnly of [true, false]) {
        const cfg = applyCompressSettings(defaultConfig(200_000), 200_000, {
            ccr: { enabled: true, minToolTokens: 1000, excludeTools: ["read_file"] },
            absorb: { enabled: true, mediaOnly, minToolTokens: 2000 },
        });
        const t1 = core.processTurn({
            messages: buildMsgs(),
            state: createInitialState(),
            config: cfg,
            tokenCount: 50_000,
            absorbViewMode: "inline-summary",
        });
        const hasPrompt = (id: string) => t1.messages.find((m) => m.id === id)!.text!.includes(ABSORB_PROMPT_MARKER);

        assert.equal(hasPrompt("r-small"), false, `mediaOnly=${mediaOnly}: small plain text unmarked`);
        assert.equal(hasPrompt("r-big"), !mediaOnly, `mediaOnly=${mediaOnly}: large plain text marked iff !mediaOnly`);
        assert.equal(hasPrompt("r-shot"), true, `mediaOnly=${mediaOnly}: short-text screenshot always marked`);
        assert.equal(hasPrompt("r-ccr-img"), true, `mediaOnly=${mediaOnly}: CCR-stored output with inline screenshot always marked`);

        // Execute absorb on the CCR-stored + inline-screenshot message through host executeAbsorb
        const session = makeSession();
        session.state = t1.state;
        const ccrImgRef = session.state.messageRefs.byRaw["r-ccr-img"]!;
        const absRes = executeAbsorb(
            { ref: ccrImgRef, summary: "Snapshot shows clean layout with login button." },
            `abs_ccr_${String(mediaOnly)}`,
            cfg.absorb!,
            { config: cfg, messages: t1.messages, session, viewMode: "inline-summary" },
        );
        assert.match(absRes.text, /^absorbed m\d+/);

        const t2 = core.processTurn({
            messages: buildMsgs(),
            state: session.state,
            config: cfg,
            tokenCount: 50_000,
            contentStore: t1.contentStore,
            absorbViewMode: "inline-summary",
        });
        const rCcrAfter = t2.messages.find((m) => m.id === "r-ccr-img") as BiliMessage;
        assert.ok(rCcrAfter.text!.includes(`${ABSORBED_SUMMARY_PREFIX} ${ccrImgRef}]`), `expected absorbed summary prefix in: ${rCcrAfter.text}`);
        assert.ok(rCcrAfter.text!.includes("login button"), "distilled visual summary retained");
        assert.ok(rCcrAfter.text!.includes(`acp_retrieve("${ccrImgRef}")`), "CCR retrieve handle retained alongside absorbed summary");
        const firstPart = (rCcrAfter.rawGoogleParts as Array<{ functionResponse?: { parts?: unknown[] } }> | undefined)?.[0];
        assert.equal(firstPart?.functionResponse?.parts, undefined, "inline screenshot stripped on Turn 2");
    }
});
