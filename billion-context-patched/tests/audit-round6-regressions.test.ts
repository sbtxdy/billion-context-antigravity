import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import {
    buildStoredPlaceholder,
    createCore,
    defaultConfig,
    isStoredPlaceholderText,
    resolvePrompts,
    type Config,
    type CoreMessage,
} from "acp-kernel";
import { type BiliMessage } from "acp-kernel/wire";
import {
    applyBatchPrunePass,
    createBatchPruneLedger,
    replayBatchPruneCommitted,
} from "../src/batch-prune.ts";
import {
    noteOutboundContextEstimates,
    restoreOutboundContextEstimatesOnAbort,
    snapshotOutboundContextEstimates,
    withCacheCapture,
} from "../src/cache-ledger.ts";
import { applyCompressSettings, mergeCompress } from "../src/compress-settings.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import {
    captureRestartConfigValues,
    parseRouteEntry,
    resolveModelEntryOnRoute,
    diffRestartRequiredKeys,
    loadOptions,
    parseCompressSettings,
    RESTART_REQUIRED_CONFIG_KEYS,
    resolveContextLimit,
    type ProviderRoutes,
    type ProxyOptions,
} from "../src/config.ts";
import {
    detectGenerationBoundary,
    readGenerationBoundary,
} from "../src/generation-boundary.ts";
import { createGoogleAdapter, runCompressLoop } from "../src/loop/index.ts";
import {
    _resetStoreForTest,
    _setStoreForTest,
    relPathFor,
    SessionStore,
} from "../src/persist.ts";
import {
    _resetForTest as resetRegistryForTest,
    _setForTest as setRegistryForTest,
    peekRegistryContext,
    peekRegistryCostRow,
} from "../src/registry.ts";
import { redactSecretsInText } from "../src/secret-redact.ts";
import { startServer } from "../src/server.ts";
import { preflightCompressIfNeeded } from "../src/server/preflight-gate.ts";
import type { Prepared } from "../src/server/prepared.ts";
import { prepareGoogle, prepareGoogleCountTokens } from "../src/server/prepare-google.ts";
import {
    _resetSessionsForTest,
    bumpFoldEpoch,
    createSession,
    getSession,
    memoryReport,
    nextSendSeq,
    peekSession,
    totalInFlight,
    type Session,
} from "../src/session.ts";
import { applyRanges, type RewriteCtx } from "../src/stream.ts";
import { renderPage } from "../src/web/page.ts";
import { rmrf } from "./tmp-rm.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const FAKE_TINY_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
).toString("base64");

function makeText(tag: string, chars: number): string {
    const unit = `${tag}: payload line with diagnostics and metrics 0123456789\n`;
    return unit.repeat(Math.max(1, Math.ceil(chars / unit.length))).slice(0, chars);
}

async function freePort(): Promise<number> {
    const s = http.createServer();
    s.listen(0, "127.0.0.1");
    await once(s, "listening");
    const port = (s.address() as { port: number }).port;
    await new Promise<void>((resolve) => s.close(() => resolve()));
    return port;
}

function rawHttpRequest(opts: {
    port: number;
    method: string;
    path: string;
    hostHeader: string;
    body?: string;
}): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        const payload = opts.body ?? "";
        const req = http.request(
            {
                hostname: "127.0.0.1",
                port: opts.port,
                method: opts.method,
                path: opts.path,
                headers: {
                    host: opts.hostHeader,
                    "content-type": "application/json",
                    "content-length": Buffer.byteLength(payload, "utf8"),
                },
            },
            (res) => {
                let data = "";
                res.setEncoding("utf8");
                res.on("data", (chunk) => { data += chunk; });
                res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
            },
        );
        req.on("error", reject);
        if (payload) req.write(payload);
        req.end();
    });
}

// ---------------------------------------------------------------------------
// R6-1: url_password redaction matrix + host:port,email guard
// ---------------------------------------------------------------------------

test("R6-1: url_password redacts @/:/short/empty-userinfo passwords while guarding port+comma email lists", () => {
    const mk = (scheme: string, user: string, pass: string, host: string) => `${scheme}://${user}:${pass}@${host}`;
    const secretCases = [
        mk("postgres", "app", ["Pass", "With", "At99"].join("@"), "db.internal:5432/app"),
        mk("https", "svc", ["k1", "k2", "k3"].join(":"), "api.example.com:8443/v1/@me"),
        mk("redis", "", ["R3d", "s", "99"].join("@"), "127.0.0.1:6379/0"),
        mk("http", "u", "abc", "[::1]:8080/health"),
    ];
    for (const url of secretCases) {
        const res = redactSecretsInText(url);
        assert.equal(res.changed, true, `must redact ${url.slice(0, 20)}...`);
        assert.ok(res.text.includes("[REDACTED:url_password]@"), `expected redaction tag in ${res.text}`);
        assert.ok(!res.text.includes("At99"), `password tail leaked past '@': ${res.text}`);
        assert.ok(!res.text.includes(":k2:k3"), `colon tail leaked: ${res.text}`);
        assert.ok(!res.text.includes(":abc@"), `short password leaked: ${res.text}`);
        assert.equal(redactSecretsInText(res.text).changed, false, `must be idempotent: ${res.text}`);
    }

    const escapedCases = [
        `\"${mk("postgres", "app", "Secr3tPass", "db.internal:5432")}\"`,
        `{${mk("postgres", "app", "Secr3tPass", "db.internal")}}`,
    ];
    for (const raw of escapedCases) {
        const res = redactSecretsInText(raw);
        assert.equal(res.changed, true, `must redact escaped/braced credential in ${raw}`);
        assert.ok(res.text.includes("[REDACTED:url_password]@"));
        assert.ok(!res.text.includes("Secr3tPass"));
    }

    const safeCases = [
        "https://api.example.com:8443/v1/users/alice@example.com",
        "https://docs.example.com:443?email=foo@bar.com",
        "https://host:8080,alice@example.com",
        "http://host:8080;alice@example.com",
        "https://host:8080)alice@example.com",
    ];
    for (const safe of safeCases) {
        const res = redactSecretsInText(safe);
        assert.equal(res.changed, false, `safe URL/email pair must stay untouched: ${res.text}`);
        assert.equal(res.text, safe);
    }
});

// ---------------------------------------------------------------------------
// R6-2: detectGenerationBoundary active-block gate + pre-turn reconcile & token refresh
// ---------------------------------------------------------------------------

test("R6-2: detectGenerationBoundary arms pendingRebase only when active blocks exist and prepareGoogle refreshes post-rebase state", async () => {
    const fresh = createSession(`r6-2-fresh-${Date.now()}`);
    const detectedFresh = detectGenerationBoundary(fresh, [
        { id: "u1", role: "user", contentType: "text", text: "Earlier refs m05001 and m05002 were archived." },
    ]);
    assert.equal(detectedFresh, true);
    assert.ok(readGenerationBoundary(fresh), "generationBoundary metadata recorded");
    assert.notEqual(
        (fresh.metadata.nativeCompactionBoundary as { pendingRebase?: boolean } | undefined)?.pendingRebase,
        true,
        "fresh session with 0 active blocks must not leave pendingRebase=true",
    );

    const core = createCore({});
    const cfg = applyCompressSettings(defaultConfig(200_000), 200_000, {
        ccr: { enabled: false },
    }) as Config;
    cfg.preserveRecentMessages = 2;
    cfg.preserveRecentTokens = 50;

    const withBlock = createSession(`r6-2-block-${Date.now()}`);
    const oldHistory: CoreMessage[] = [
        { id: "h1", role: "user", contentType: "text", text: "Old turn 1 " + makeText("h1", 4000) },
        { id: "h2", role: "assistant", contentType: "text", text: "Old ack 1 " + makeText("h2", 4000) },
        { id: "h3", role: "user", contentType: "text", text: "Old turn 2" },
        { id: "h4", role: "assistant", contentType: "text", text: "Old ack 2" },
    ];
    const t1 = core.processTurn({ messages: oldHistory, state: withBlock.state, config: cfg, tokenCount: 25_000, renderTags: "none" });
    withBlock.state = t1.state;
    const ctx: RewriteCtx = {
        core,
        config: cfg,
        messages: t1.messages,
        compressMessages: oldHistory,
        session: withBlock,
        log: () => {},
    };
    const folded = applyRanges(
        parseCompressInput({
            content: [{
                startId: "m00001",
                endId: "m00002",
                summary: "Archived previous generation exploration, diagnostics, and verified tool outputs cleanly.",
            }],
        }),
        ctx,
    );
    assert.equal(folded.outcome, "applied", folded.text);
    assert.equal(withBlock.state.blocks.some((b) => b.active), true);

    // Reset requests <= 1 as seen after a fresh model/upstream switch on the same session wrapper
    withBlock.stats.requests = 1;
    const detectedActive = detectGenerationBoundary(withBlock, [
        { id: "u_new", role: "user", contentType: "text", text: "Previous generation cited m08001 and m08002." },
    ]);
    assert.equal(detectedActive, true);
    assert.equal(
        (withBlock.metadata.nativeCompactionBoundary as { pendingRebase?: boolean } | undefined)?.pendingRebase,
        true,
        "active block must arm pendingRebase",
    );

    // Pre-turn reconcile in prepareGoogle clears pendingRebase, retires stale blocks, and refreshes token estimate
    withBlock.stats.lastInputTokens = 180_000;
    withBlock.stats.lastInputTokensSource = "usage";
    withBlock.stats.contextTokens = 180_000;
    withBlock.stats.contextTokensSource = "usage";
    const prep = await prepareGoogle(
        { contents: [{ role: "user", parts: [{ text: "short post-switch prompt" }] }] },
        loadOptions({}),
        core,
        cfg,
        resolvePrompts({}),
        {},
        () => {},
        withBlock,
        false,
        200_000,
        "gemini-4-neon-xhigh",
        true,
        false,
        "http://127.0.0.1:9999",
        { headers: {} } as unknown as http.IncomingMessage,
    );
    assert.equal(
        (withBlock.metadata.nativeCompactionBoundary as { pendingRebase?: boolean } | undefined)?.pendingRebase,
        false,
        "prepareGoogle must reconcile pre-turn",
    );
    assert.equal(withBlock.state.blocks.some((b) => b.active), false, "stale blocks deactivated on pre-turn boundary rebase");
    assert.ok(prep.body.includes("short post-switch prompt"));
});

// ---------------------------------------------------------------------------
// R6-3: :countTokens probe isolation + overflowRefold one-shot bypass / no-shrink rollback
// ---------------------------------------------------------------------------

test("R6-3: :countTokens probe isolates session caches and overflowRefold bypasses one-shot gate while guarding against no-shrink", async () => {
    const core = createCore({});
    const cfg = defaultConfig(100_000);
    const probeSession = createSession(`r6-3-probe-${Date.now()}`);
    const countPrep = prepareGoogleCountTokens(
        { contents: [{ role: "user", parts: [{ text: "count me" }] }] },
        core,
        cfg,
        () => {},
        probeSession,
        "gemini-4-neon-xhigh",
    );
    assert.equal(countPrep.countTokensProbe, true);

    // Direct unit check on preflightCompressIfNeeded one-shot bypass for isOverflowRefold
    const pfUpstream = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
            id: "resp_pf",
            status: "completed",
            output: [{
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "Archived diagnostic filler block with preserved key details and findings." }],
            }],
        }));
    });
    pfUpstream.listen(0, "127.0.0.1");
    await once(pfUpstream, "listening");
    const pfPort = (pfUpstream.address() as { port: number }).port;
    const pfUrl = `http://127.0.0.1:${pfPort}`;
    try {
        const pfWindow = 4_000;
        const pfCfg = defaultConfig(pfWindow, { preserveRecentMessages: 0, preserveRecentTokens: 0 });
        const pfCore = createCore({});
        const pfMsgs: CoreMessage[] = [
            { id: "pf0", role: "user", contentType: "text", text: "Keep goal." },
            { id: "pf1", role: "assistant", contentType: "text", text: makeText("pf-filler", 24_000) },
            { id: "pf2", role: "user", contentType: "text", text: "Continue." },
        ];
        const pfTurn = pfCore.processTurn({ messages: pfMsgs, state: createSession("tmp").state, config: pfCfg, tokenCount: 10_000, renderTags: "text-only" });
        const mkPfFixture = () => {
            const s = createSession(`r6-3-pf-${Date.now()}-${Math.random().toString(36).slice(2)}`);
            s.stats.preflightRuns = 1;
            s.stats.lastInputTokens = 10_000;
            s.stats.lastInputTokensSource = "overflow-arm";
            const t = pfCore.processTurn({ messages: pfMsgs, state: s.state, config: pfCfg, tokenCount: 10_000, renderTags: "text-only" });
            s.state = t.state;
            const prepared: Prepared = {
                body: JSON.stringify({ model: "test-model", stream: true, input: t.messages.map((m) => ({ role: m.role, content: m.text })) }),
                session: s,
                processedMessages: t.messages,
                originalMessages: pfMsgs,
                protocol: "responses",
                stream: true,
                compressInjected: false,
                nudge: t.nudge,
            };
            const req = new http.IncomingMessage(new net.Socket());
            req.method = "POST";
            req.url = "/responses";
            req.headers = { "content-type": "application/json" };
            const res = new http.ServerResponse(req);
            const opts = {
                ...loadOptions({}),
                host: "127.0.0.1",
                port: 0,
                upstream: pfUrl,
                modelContextLimit: pfWindow,
                kernelConfig: pfCfg,
                log: false,
                logFile: "off",
                mitm: { enabled: false, domains: [] },
            } as unknown as ProxyOptions;
            const logs: string[] = [];
            const rebuild = async () => {
                const nt = pfCore.processTurn({ messages: pfMsgs, state: s.state, config: pfCfg, tokenCount: s.stats.lastInputTokens, renderTags: "text-only" });
                s.stats.requests++;
                return {
                    ...prepared,
                    processedMessages: nt.messages,
                    body: JSON.stringify({ model: "test-model", stream: true, input: nt.messages.map((m) => ({ role: m.role, content: m.text })) }),
                };
            };
            return { s, prepared, rebuild, req, res, opts, logs };
        };
        assert.ok((pfTurn.nudge?.compressibleRanges ?? []).length > 0);

        const blocked = mkPfFixture();
        const blockedRes = await preflightCompressIfNeeded(
            blocked.prepared, blocked.rebuild, blocked.req, Buffer.from(blocked.prepared.body), blocked.res,
            blocked.opts, pfCore, pfCfg, pfWindow, "test-model", undefined, undefined, undefined, undefined, false,
            (_lvl, msg) => blocked.logs.push(msg), "r6-3-test", undefined, false,
        );
        assert.equal(blockedRes, blocked.prepared, "normal preflight must skip once preflightRuns > 0");
        assert.ok(blocked.logs.some((l) => l.includes("one-shot fold is already spent")));

        const bypassed = mkPfFixture();
        const bypassedRes = await preflightCompressIfNeeded(
            bypassed.prepared, bypassed.rebuild, bypassed.req, Buffer.from(bypassed.prepared.body), bypassed.res,
            bypassed.opts, pfCore, pfCfg, pfWindow, "test-model", undefined, undefined, undefined, undefined, false,
            (_lvl, msg) => bypassed.logs.push(msg), "r6-3-test", undefined, true,
        );
        assert.ok(!("failFast" in bypassedRes && bypassedRes.failFast), "isOverflowRefold=true must bypass spent one-shot gate");
        assert.ok(!bypassed.logs.some((l) => l.includes("one-shot fold is already spent")));
        assert.ok(bypassedRes !== bypassed.prepared, `isOverflowRefold=true must shrink via preflight; logs=${bypassed.logs.join(" | ")}`);
    } finally {
        await new Promise<void>((resolve) => pfUpstream.close(() => resolve()));
    }

    const seenMainBodies: string[] = [];
    let attemptMode: "seed-turn" | "overflow-shrink" | "overflow-noshrink" = "seed-turn";
    let mainTurnCalls = 0;

    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            const bodyStr = Buffer.concat(chunks).toString("utf8");
            if ((req.url ?? "").includes(":countTokens")) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ totalTokens: 42 }));
                return;
            }
            const parsedReq = JSON.parse(bodyStr) as {
                request?: { tools?: unknown[] };
            };
            const isMainClientReq = Array.isArray(parsedReq.request?.tools) && parsedReq.request!.tools!.length > 0;
            // Preflight self-summarization calls omit client tools
            if (!isMainClientReq) {
                const summaryPayload = {
                    response: {
                        candidates: [{ content: { role: "model", parts: [{ text: "Concise summary of archived huge tool logs and verified diagnostic facts." }] }, finishReason: "STOP" }],
                    },
                };
                if ((req.url ?? "").includes("alt=sse")) {
                    res.writeHead(200, { "content-type": "text/event-stream" });
                    res.write(`data: ${JSON.stringify(summaryPayload)}\n\n`);
                    res.end();
                } else {
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(JSON.stringify(summaryPayload));
                }
                return;
            }
            seenMainBodies.push(bodyStr);
            mainTurnCalls++;
            if (attemptMode === "overflow-shrink" && mainTurnCalls === 1) {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    error: {
                        code: 400,
                        message: "The input token count (28000) exceeds the maximum number of tokens allowed (10000).",
                        status: "INVALID_ARGUMENT",
                    },
                }));
                return;
            }
            if (attemptMode === "overflow-noshrink") {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    error: {
                        code: 400,
                        message: "The input token count (15000) exceeds the maximum number of tokens allowed (10000).",
                        status: "INVALID_ARGUMENT",
                    },
                }));
                return;
            }
            const payload = {
                response: {
                    candidates: [{ content: { role: "model", parts: [{ text: "recovered-ok" }] }, finishReason: "STOP" }],
                    usageMetadata: { promptTokenCount: 3000, candidatesTokenCount: 12, cachedContentTokenCount: 1000 },
                },
            };
            if ((req.url ?? "").includes("alt=sse")) {
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write(`data: ${JSON.stringify(payload)}\n\n`);
                res.end();
            } else {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify(payload));
            }
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upPort = (upstream.address() as { port: number }).port;

    const compress = {
        ...parseCompressSettings({
            maxContextLimit: "40%",
            emergencyThresholdPercent: "50%",
            outputHeadroomMaxPct: 0,
            ccr: { enabled: true, minToolTokens: 1_000, excludeTools: [] },
            batchPrune: { enabled: true, snipEnabled: true, idleColdMinutes: 0, snipTriggerRatio: 0.45, snipTargetRatio: 0.30, snipKeepRecentMessages: 2, protectRecentTokens: 200 },
        }),
        injectTool: true,
        injectNudge: true,
    };
    const opts = {
        ...loadOptions({}),
        port: 0,
        host: "127.0.0.1",
        upstream: `http://127.0.0.1:${upPort}`,
        routes: {
            [`http://127.0.0.1:${upPort}`]: {
                models: { "gemini-4-neon-xhigh": { context: 100_000, output: 16_384 } },
                compress,
            },
        },
        sessionHeader: "x-acp-session",
        modelContextLimit: 100_000,
        kernelConfig: applyCompressSettings(defaultConfig(100_000), 100_000, compress) as Config,
        compress,
        log: false,
        logFile: "off",
        autoUpdate: false,
        autoRestartOnUpdate: false,
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    } as unknown as ProxyOptions;

    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    const proxy = await startServer(opts);
    try {
        if (!proxy.listening) await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;

        // 1. Seed session Turn 1 + metadata, then send :countTokens and verify zero pollution
        const sid = "r6-3-http-session";
        const hugeToolOut = makeText("overflow-shrink-tool", 44_000);
        const turn1Contents = [
            { role: "user", parts: [{ text: "seed-turn-q: run diagnostic" }] },
            { role: "model", parts: [{ functionCall: { id: "c1", name: "bash", args: { cmd: "cat big.log" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "c1", name: "bash", response: { output: hugeToolOut } } }] },
            { role: "model", parts: [{ text: "ack" }] },
            { role: "user", parts: [{ text: "noted" }] },
        ];
        const t1Res = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": sid },
            body: JSON.stringify({
                project: "test-proj",
                model: "gemini-4-neon-xhigh",
                request: { sessionId: sid, tools: [{ functionDeclarations: [{ name: "bash", description: "run" }] }], contents: turn1Contents },
            }),
        });
        assert.equal(t1Res.status, 200);
        await t1Res.text();

        const seedSess = getSession(sid);
        seedSess.incomingImageIndex = new Map([["m00001", [{ mediaType: "image/png", bytes: 256, width: 16, height: 16, path: "m1.png" }]]]);
        seedSess.stats.lastCalibrationPolicy = { max: 2.0 };
        seedSess.stats.lastCalibrationPolicyOrigin = `http://127.0.0.1:${upPort}`;
        seedSess.transient = {
            ...(seedSess.transient ?? {}),
            v1ContinuationReplay: {
                body: '{"contents":[]}',
                at: Date.now(),
            },
        };
        seedSess.stats.preflightRuns = 1;

        const ctRes = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:countTokens`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": sid },
            body: JSON.stringify({
                project: "test-proj",
                model: "gemini-4-neon-xhigh",
                request: {
                    sessionId: sid,
                    contents: [{ role: "user", parts: [{ text: "probe countTokens" }] }],
                },
            }),
        });
        assert.equal(ctRes.status, 200);
        await ctRes.text();
        assert.ok(seedSess.incomingImageIndex?.has("m00001"), ":countTokens must not wipe incomingImageIndex");
        assert.equal(seedSess.stats.lastCalibrationPolicy?.max, 2.0, ":countTokens must not clear calibration policy");
        assert.ok(seedSess.transient?.v1ContinuationReplay, ":countTokens must not wipe v1ContinuationReplay");
        assert.equal(seedSess.stats.preflightRuns, 1, ":countTokens must not touch preflight one-shot gate");

        // 2. overflowRefold bypasses spent preflightRuns one-shot gate when refold shrinks payload
        attemptMode = "overflow-shrink";
        mainTurnCalls = 0;
        seenMainBodies.length = 0;
        const shrinkRes = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": sid },
            body: JSON.stringify({
                project: "test-proj",
                model: "gemini-4-neon-xhigh",
                request: {
                    sessionId: sid,
                    tools: [{ functionDeclarations: [{ name: "bash", description: "run" }] }],
                    contents: [
                        ...turn1Contents,
                        { role: "model", parts: [{ text: "ready" }] },
                        { role: "user", parts: [{ text: "continue" }] },
                    ],
                },
            }),
        });
        assert.equal(shrinkRes.status, 200, "overflowRefold must recover despite pre-armed preflightRuns");
        const shrinkBody = await shrinkRes.text();
        assert.ok(shrinkBody.includes("recovered-ok"));
        assert.equal(mainTurnCalls, 2, "upstream must see initial 400 + refolded retry");
        assert.ok(
            seenMainBodies[1]!.length < seenMainBodies[0]!.length,
            `refolded retry must be strictly smaller (${seenMainBodies[1]!.length} < ${seenMainBodies[0]!.length})`,
        );

        // 3. No-shrink overflowRefold guard refuses non-shrinking rebuild and returns original 400
        const sidNoShrink = "r6-3-noshrink";
        attemptMode = "overflow-noshrink";
        mainTurnCalls = 0;
        seenMainBodies.length = 0;
        const noShrinkRes = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": sidNoShrink },
            body: JSON.stringify({
                project: "test-proj",
                model: "gemini-4-neon-xhigh",
                request: {
                    sessionId: sidNoShrink,
                    tools: [{ functionDeclarations: [{ name: "bash", description: "run" }] }],
                    contents: [{ role: "user", parts: [{ text: makeText("unshrinkable-single-turn", 6_000) }] }],
                },
            }),
        });
        assert.equal(noShrinkRes.status, 400, "non-shrinkable overflow must pass upstream 400 through");
        await noShrinkRes.text();
        assert.equal(mainTurnCalls, 1, "no-shrink overflowRefold must NOT resend an unshrunk/inflated payload");

        // 4. Non-streaming overflowRefold updates foldEpochAtStart so pendingFoldUsage is cleared on 200
        const sidNonStream = "r6-3-nonstream-overflow";
        const nsHist = [
            { role: "user", parts: [{ text: "seed-turn-q: " + makeText("ns-u", 16_000) }] },
            { role: "model", parts: [{ text: makeText("ns-m", 16_000) }] },
            { role: "user", parts: [{ text: "ns-q2" }] },
            { role: "model", parts: [{ text: "ns-a2" }] },
        ];
        attemptMode = "seed-turn";
        mainTurnCalls = 0;
        const nsT1 = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:generateContent`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": sidNonStream },
            body: JSON.stringify({
                project: "test-proj",
                model: "gemini-4-neon-xhigh",
                request: {
                    sessionId: sidNonStream,
                    tools: [{ functionDeclarations: [{ name: "bash", description: "run" }] }],
                    contents: nsHist,
                },
            }),
        });
        assert.equal(nsT1.status, 200);
        await nsT1.text();

        attemptMode = "overflow-shrink";
        mainTurnCalls = 0;
        const nsT2 = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:generateContent`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": sidNonStream },
            body: JSON.stringify({
                project: "test-proj",
                model: "gemini-4-neon-xhigh",
                request: {
                    sessionId: sidNonStream,
                    tools: [{ functionDeclarations: [{ name: "bash", description: "run" }] }],
                    contents: [
                        ...nsHist,
                        { role: "user", parts: [{ text: "continue non-streaming" }] },
                    ],
                },
            }),
        });
        assert.equal(nsT2.status, 200);
        await nsT2.text();
        assert.equal(mainTurnCalls, 2);
        const nsSess = getSession(sidNonStream);
        assert.notEqual(nsSess.stats.pendingFoldUsage, true, "non-streaming overflowRefold must settle pendingFoldUsage on 200");
    } finally {
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

// ---------------------------------------------------------------------------
// R6-4: Concurrency isolation (sendSeq, foldEpoch, sideLane inFlight, firstTurnInitDone)
// ---------------------------------------------------------------------------

test("R6-4: sendSeq and foldEpoch prevent stale concurrent requests from clobbering newer state", async () => {
    // Part A: sendSeq guards restoreOutboundContextEstimatesOnAbort
    const sess = createSession(`r6-4-seq-${Date.now()}`);
    sess.stats.contextTokens = 50_000;
    sess.stats.contextTokensSource = "usage";
    sess.stats.inputTokens = 50_000;
    const seqA = nextSendSeq(sess);
    const snapA = snapshotOutboundContextEstimates(sess, seqA);
    noteOutboundContextEstimates(sess, { upperBound: 62_000, scaledText: 55_000, imageTokens: 0, calibrated: true });

    const seqB = nextSendSeq(sess);
    const snapB = { ...snapA, sendSeq: seqB };
    noteOutboundContextEstimates(sess, { upperBound: 74_000, scaledText: 68_000, imageTokens: 0, calibrated: true });

    assert.equal(
        restoreOutboundContextEstimatesOnAbort(sess, snapA),
        false,
        "stale request A snapshot must not overwrite request B estimates",
    );
    assert.equal(sess.stats.contextTokens, 74_000);
    assert.equal(sess.stats.contextTokensSource, "estimate");
    assert.equal(
        restoreOutboundContextEstimatesOnAbort(sess, snapB),
        true,
        "matching request B sendSeq restores usage anchor",
    );
    assert.equal(sess.stats.contextTokens, 50_000);
    assert.equal(sess.stats.contextTokensSource, "usage");

    // Part B: foldEpoch prevents older runCompressLoop from clearing newer request pendingFold* / credit
    const core = createCore({});
    const cfg = defaultConfig(200_000);
    const loopSess = createSession(`r6-4-epoch-${Date.now()}`);
    loopSess.metadata.lastModel = "gemini-4-neon-xhigh";
    const msgs: CoreMessage[] = [
        { id: "m0", role: "user", contentType: "text", text: "turn 0" },
        { id: "m1", role: "assistant", contentType: "text", text: "ack" },
    ];
    const t = core.processTurn({ messages: msgs, state: loopSess.state, config: cfg, tokenCount: 12_000 });
    loopSess.state = t.state;
    const startEpoch = bumpFoldEpoch(loopSess);
    assert.equal(loopSess.transient?.foldEpoch, startEpoch);
    loopSess.stats.pendingFoldUsage = true;
    loopSess.stats.pendingFoldPrune = true;
    loopSess.stats.compressCreditTokens = 4321;

    // Mock upstream: round 2 answers after we advance foldEpoch mid-flight, simulating a newer overlapping turn
    const upstream = http.createServer((_req, res) => {
        bumpFoldEpoch(loopSess);
        loopSess.stats.pendingFoldUsage = true;
        loopSess.stats.pendingFoldPrune = true;
        loopSess.stats.compressCreditTokens = 9999;
        res.writeHead(200, { "content-type": "text/event-stream" });
        const r2Frame = {
            candidates: [{ content: { role: "model", parts: [{ text: "done" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 12_000, candidatesTokenCount: 10, cachedContentTokenCount: 10_000 },
        };
        res.write(`data: ${JSON.stringify(r2Frame)}\n\n`);
        res.end();
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upPort = (upstream.address() as { port: number }).port;
    try {
        const enc = new TextEncoder();
        const r1Frame = {
            candidates: [{
                content: { role: "model", parts: [{ functionCall: { id: "c1", name: "acp_status", args: {} } }] },
                finishReason: "STOP",
            }],
            usageMetadata: { promptTokenCount: 12_000, candidatesTokenCount: 10, cachedContentTokenCount: 10_000 },
        };
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(enc.encode(`data: ${JSON.stringify(r1Frame)}\n\n`));
                controller.close();
            },
        });
        const reqBody = { contents: [{ role: "user", parts: [{ text: "check" }] }] };
        await withCacheCapture(loopSess, async () => {
            const loop = runCompressLoop(
                stream,
                {
                    core,
                    config: cfg,
                    messages: [...msgs],
                    compressMessages: msgs,
                    session: loopSess,
                    log: () => {},
                    upstreamOrigin: `http://127.0.0.1:${upPort}`,
                    protocol: "google",
                    textProtocol: false,
                    debug: false,
                    visibilityMarkers: false,
                },
                reqBody,
                { url: `http://127.0.0.1:${upPort}/v1beta/models/gemini-4-neon-xhigh:streamGenerateContent?alt=sse`, headers: {} },
                createGoogleAdapter(reqBody, undefined, undefined, "gemini-4-neon-xhigh"),
                "sys",
            );
            for await (const _chunk of loop) { /* drain */ }
        });

        assert.equal(loopSess.stats.pendingFoldUsage, true, "older loop must not clear newer epoch pendingFoldUsage");
        assert.equal(loopSess.stats.pendingFoldPrune, true, "older loop must not clear newer epoch pendingFoldPrune");
        assert.equal(loopSess.stats.compressCreditTokens, 9999, "older loop must not zero newer epoch compressCreditTokens");
    } finally {
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
});

test("R6-4b: proxy requests pin their sessions and concurrent first turns serialize adoption", async (t) => {
    let releaseSide!: () => void;
    const sideGate = new Promise<void>((resolve) => { releaseSide = resolve; });
    let sideEntered = false;
    let notifySideEntered!: () => void;
    const sideEnteredPromise = new Promise<void>((resolve) => { notifySideEntered = resolve; });

    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", async () => {
            const body = Buffer.concat(chunks).toString("utf8");
            if (body.includes("side-hold-check")) {
                sideEntered = true;
                notifySideEntered();
                await sideGate;
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "title" }] }, finishReason: "STOP" }] } }));
                return;
            }
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(
                `data: ${JSON.stringify({
                    response: {
                        candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
                        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5 },
                    },
                })}\n\n`,
            );
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upPort = (upstream.address() as { port: number }).port;

    const opts = {
        ...loadOptions({}),
        port: 0,
        host: "127.0.0.1",
        upstream: `http://127.0.0.1:${upPort}`,
        routes: {
            [`http://127.0.0.1:${upPort}`]: {
                models: { "gemini-4-neon-xhigh": { context: 200_000, output: 16_384 } },
            },
        },
        sessionHeader: "x-acp-session",
        modelContextLimit: 200_000,
        kernelConfig: defaultConfig(200_000),
        resumeInheritance: true,
        log: false,
        logFile: "off",
        autoUpdate: false,
        autoRestartOnUpdate: false,
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    } as unknown as ProxyOptions;

    _resetSessionsForTest();
    const store = new SessionStore({ enabled: false });
    _setStoreForTest(store);
    const proxy = await startServer(opts);
    try {
        if (!proxy.listening) await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;

        await t.test("a cold session waiting on its first-turn lock keeps the only pool slot", async (t) => {
            const capacity = memoryReport().pool.maxSessions;
            _resetSessionsForTest(1);
            const session = createSession("pool-first", { protocol: "google" });
            const loaded = Promise.withResolvers<void>();
            const gate = Promise.withResolvers<void>();
            session.lockChain = gate.promise;
            t.mock.method(store, "loadSync", (id: string) => {
                if (id !== session.id) return null;
                loaded.resolve();
                return session;
            });
            const post = (id: string) => fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
                method: "POST",
                signal: AbortSignal.timeout(10_000),
                headers: { "content-type": "application/json", "x-acp-session": id },
                body: JSON.stringify({
                    project: "p",
                    model: "gemini-4-neon-xhigh",
                    request: { sessionId: id, contents: [{ role: "user", parts: [{ text: id }] }] },
                }),
            });
            const first = post(session.id).then(async response => {
                await response.text();
                return response.status;
            });
            try {
                await Promise.race([loaded.promise, first.then(() => assert.fail("first request skipped session load"))]);
                const second = await post("pool-second");
                assert.equal(second.status, 502);
                assert.match(await second.text(), /session pool exhausted/);
                assert.equal(peekSession(session.id), session);
                assert.equal(peekSession("pool-second"), undefined);
                assert.equal(totalInFlight(), 1);

                gate.resolve();
                assert.equal(await first, 200);
                assert.equal(totalInFlight(), 0);
                const retried = await post("pool-second");
                await retried.text();
                assert.equal(retried.status, 200);
            } finally {
                gate.resolve();
                await first.catch(() => {});
                _resetSessionsForTest(capacity);
            }
        });
        // 1. sideLane holds session.inFlight > 0 while forwarding, then releases to 0
        const sideSid = "r6-4b-side-inflight";
        const postSide = (text: string) => fetch(`http://127.0.0.1:${proxyPort}/v1internal:generateContent`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": sideSid },
            body: JSON.stringify({
                project: "p",
                model: "gemini-4-neon-xhigh",
                request: {
                    sessionId: sideSid,
                    generationConfig: { maxOutputTokens: 100 },
                    contents: [{ role: "user", parts: [{ text }] }],
                },
            }),
        });
        const sideReqPromise = postSide("side-hold-check");
        await sideEnteredPromise;
        assert.equal(sideEntered, true);
        const sideSession = getSession(sideSid);
        assert.equal(sideSession.inFlight, 1, "sideLane must hold inFlight=1 during upstream call");
        sideSession.stats.overflowArmTokens = 1;
        const blocked = await postSide("over the armed window");
        assert.equal(blocked.status, 413);
        assert.match(await blocked.text(), /side_request_payload_too_large/);
        assert.equal(sideSession.inFlight, 1, "side guard must release only its own request");
        releaseSide();
        const sideResp = await sideReqPromise;
        assert.equal(sideResp.status, 200);
        await sideResp.text();
        assert.equal(getSession(sideSid).inFlight, 0, "sideLane must release inFlight back to 0");

        // 2. Concurrent first turns for a resumed session serialize adoption once via firstTurnInitDone
        const parentSid = "r6-4b-parent";
        const sharedTurn = [
            { role: "user", parts: [{ text: "shared turn one " + makeText("p1", 3_000) }] },
            { role: "model", parts: [{ text: "shared reply one " + makeText("r1", 3_000) }] },
            { role: "user", parts: [{ text: "shared turn two " + makeText("p2", 600) }] },
            { role: "model", parts: [{ text: "shared reply two" }] },
            { role: "user", parts: [{ text: "shared turn three " + makeText("p3", 600) }] },
            { role: "model", parts: [{ text: "shared reply three" }] },
            { role: "user", parts: [{ text: "shared turn four " + makeText("p4", 600) }] },
            { role: "model", parts: [{ text: "shared reply four" }] },
        ];
        // Prime parent chain through real HTTP path so affinityMessageList() fingerprints identically
        const pResp = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": parentSid },
            body: JSON.stringify({
                project: "p",
                model: "gemini-4-neon-xhigh",
                request: { sessionId: parentSid, contents: sharedTurn },
            }),
        });
        assert.equal(pResp.status, 200);
        await pResp.text();

        const parentSess = getSession(parentSid);
        const core = createCore({});
        const cfg = defaultConfig(200_000);
        cfg.preserveRecentMessages = 1;
        cfg.preserveRecentTokens = 50;
        const parentCoreMsgs: CoreMessage[] = sharedTurn.map((turn, i) => {
            const ref = `m${String(i + 1).padStart(5, "0")}`;
            const rawId = parentSess.state.messageRefs.byRef[ref]!;
            assert.ok(rawId, `expected minted ref ${ref}`);
            return {
                id: rawId,
                role: turn.role === "model" ? "assistant" : "user",
                contentType: "text",
                text: turn.parts[0]!.text!,
            };
        });
        const pt = core.processTurn({ messages: parentCoreMsgs, state: parentSess.state, config: cfg, tokenCount: 2_000, renderTags: "none" });
        parentSess.state = pt.state;
        const pFold = applyRanges(
            parseCompressInput({
                content: [{
                    startId: "m00001",
                    endId: "m00002",
                    summary: "Parent session completed initial exploration and verified baseline module interfaces.",
                }],
            }),
            { core, config: cfg, messages: pt.messages, compressMessages: parentCoreMsgs, session: parentSess, log: () => {} },
        );
        assert.equal(pFold.outcome, "applied", pFold.text);

        const childSid = `r6-4b-child-${Date.now()}`;
        const childBody = JSON.stringify({
            project: "p",
            model: "gemini-4-neon-xhigh",
            request: {
                sessionId: childSid,
                contents: [
                    ...sharedTurn,
                    { role: "user", parts: [{ text: "child next prompt" }] },
                    { role: "model", parts: [{ text: "child ack" }] },
                ],
            },
        });
        const [rA, rB] = await Promise.all([
            fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-acp-session": childSid },
                body: childBody,
            }),
            fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-acp-session": childSid },
                body: childBody,
            }),
        ]);
        assert.equal(rA.status, 200);
        assert.equal(rB.status, 200);
        await Promise.all([rA.text(), rB.text()]);
        const childSess = getSession(childSid);
        assert.equal(childSess.transient?.firstTurnInitDone, true, "firstTurnInitDone must latch after serialized first-turn init");
        assert.equal(childSess.metadata.derivedFromSessionId, parentSid, "child inherits parent lineage once");
        assert.equal(childSess.state.blocks.length, 1, "concurrent first turns must not duplicate adopted parent blocks");
        assert.equal(childSess.inFlight, 0);
    } finally {
        releaseSide();
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

// ---------------------------------------------------------------------------
// R6-5: SessionStore saveWritesInFlight ref-counting + writeNow/writerOff drainFlushWaiters
// ---------------------------------------------------------------------------

test("R6-5: SessionStore saveWritesInFlight ref-counts overlapping writes and drains afterNextFlush on writeNow errors and writerOff", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-r6-5-store-"));
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    try {
        // Part A: legacy/dual mode with real write failure via directory obstruction on envelope target
        process.env.BILI_STORAGE_UNIFIED = "off";
        delete process.env.BILI_STORAGE_JSON_WRITER;
        const store = new SessionStore({ dir, debounceMs: 30, enabled: true, log: () => {} });
        try {
            const s1 = createSession("r6-5-err-session", { protocol: "google", upstreamOrigin: "http://127.0.0.1:9999" });
            const targetFile = path.join(dir, relPathFor(s1.id, s1.meta.protocol, s1.meta.upstreamOrigin));
            // Obstruct the envelope path with a directory so store.writeNow rejects inside try/catch
            mkdirSync(targetFile, { recursive: true });
            await assert.rejects(() => store.writeNow(s1));
            assert.equal(store.hasPending(s1.id), false, "failed writeNow must decrement saveWritesInFlight to 0");

            // Arm debounce then trigger failing writeNow concurrently -> afterNextFlush must settle with false (no hang)
            const s2 = createSession("r6-5-overlap-err", { protocol: "google", upstreamOrigin: "http://127.0.0.1:9999" });
            const targetFile2 = path.join(dir, relPathFor(s2.id, s2.meta.protocol, s2.meta.upstreamOrigin));
            mkdirSync(targetFile2, { recursive: true });
            store.scheduleSave(s2);
            const flushVerdict = store.afterNextFlush(s2.id);
            await assert.rejects(() => store.writeNow(s2));
            const settled = await Promise.race([
                flushVerdict,
                new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 1000)),
            ]);
            assert.equal(settled, false, "writeNow failure must drain pending flushWaiters with false instead of hanging");
            // Wait for the still-armed 30ms debounce retry to settle, then verify saveWritesInFlight + timers drain to 0
            await new Promise((resolve) => setTimeout(resolve, 120));
            assert.equal(store.hasPending(s2.id), false, "no leaked saveWritesInFlight entry after debounce retry settles");

            // Healthy overlapping scheduleSave + writeNow settles flushWaiters with true and leaves hasPending=false
            const s3 = createSession("r6-5-healthy-overlap", { protocol: "google", upstreamOrigin: "http://127.0.0.1:9999" });
            store.scheduleSave(s3);
            const healthyVerdict = store.afterNextFlush(s3.id);
            await store.writeNow(s3);
            const healthyOk = await Promise.race([
                healthyVerdict,
                new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 1000)),
            ]);
            assert.equal(healthyOk, true, "overlapping writeNow must settle afterNextFlush with true");
            await new Promise((resolve) => setTimeout(resolve, 80));
            assert.equal(store.hasPending(s3.id), false);

            // flushSync (non-writerOff) drains pending afterNextFlush waiters with true
            const sSync = createSession("r6-5-flush-sync", { protocol: "google", upstreamOrigin: "http://127.0.0.1:9999" });
            store.scheduleSave(sSync);
            const syncWaiter = store.afterNextFlush(sSync.id);
            assert.equal(store.flushSync(sSync), true);
            const syncSettled = await Promise.race([
                syncWaiter,
                new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 1000)),
            ]);
            assert.equal(syncSettled, true, "non-writerOff flushSync must drain pending flushWaiters with true");

            // cancelAll drains pending afterNextFlush waiters with false instead of hanging
            const sCancel = createSession("r6-5-cancel-all", { protocol: "google", upstreamOrigin: "http://127.0.0.1:9999" });
            store.scheduleSave(sCancel);
            const cancelWaiter = store.afterNextFlush(sCancel.id);
            store.cancelAll();
            const cancelSettled = await Promise.race([
                cancelWaiter,
                new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 1000)),
            ]);
            assert.equal(cancelSettled, false, "cancelAll must drain pending flushWaiters with false");
        } finally {
            store.closeQuietly();
        }

        // Part B: writerOff (pure-sqlite default) mode drains flush waiters cleanly on writeNow
        const dirOff = path.join(dir, "writer-off");
        mkdirSync(dirOff, { recursive: true });
        process.env.BILI_STORAGE_UNIFIED = "full";
        process.env.BILI_STORAGE_JSON_WRITER = "off";
        const offStore = new SessionStore({ dir: dirOff, debounceMs: 50, enabled: true, log: () => {} });
        try {
            const sOff = createSession("r6-5-writer-off", { protocol: "google", upstreamOrigin: "http://127.0.0.1:9999" });
            offStore.scheduleSave(sOff);
            const waiter = offStore.afterNextFlush(sOff.id);
            await offStore.writeNow(sOff);
            const landed = await Promise.race([
                waiter,
                new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 1000)),
            ]);
            assert.equal(landed, true, "writerOff writeNow must drain afterNextFlush waiters with true");
            assert.equal(offStore.hasPending(sOff.id), false);
        } finally {
            offStore.closeQuietly();
        }
    } finally {
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevWriter;
        rmrf(dir);
    }
});

// ---------------------------------------------------------------------------
// R6-6: Config hot-reload / restart-required symmetry & dashboard messageTimestamps
// ---------------------------------------------------------------------------

test("R6-6: RESTART_REQUIRED_CONFIG_KEYS + diffRestartRequiredKeys + POST /reload + dashboard quick-message-ts stay symmetric", async () => {
    assert.equal(RESTART_REQUIRED_CONFIG_KEYS.length, 7);
    assert.ok(RESTART_REQUIRED_CONFIG_KEYS.includes("port"));
    assert.ok(RESTART_REQUIRED_CONFIG_KEYS.includes("logFile"));
    assert.ok(!RESTART_REQUIRED_CONFIG_KEYS.includes("modelContextLimit" as never));
    assert.ok(!RESTART_REQUIRED_CONFIG_KEYS.includes("streamErrorShape" as never));
    assert.ok(!RESTART_REQUIRED_CONFIG_KEYS.includes("degenerateTurn" as never));

    const snap = captureRestartConfigValues(
        { port: 8787, modelContextLimit: 512_000, compress: { messageTimestamps: false } },
        {},
    );
    assert.equal(snap["port"], "8787");
    assert.equal(snap["modelContextLimit"], undefined);
    assert.equal(snap["compress.messageTimestamps"], "false");

    const diff = diffRestartRequiredKeys(
        { port: 8787, modelContextLimit: 512_000, compat: { streamErrorShape: "error", degenerateTurn: "reject" }, dumpSse: undefined, compress: { messageTimestamps: false } },
        { port: 8788, modelContextLimit: 256_000, compat: { streamErrorShape: "completion", degenerateTurn: "passthrough" }, dumpSse: "/tmp/sse", compress: { messageTimestamps: true } },
        {},
    );
    assert.deepEqual(diff.sort(), ["compress.messageTimestamps", "port"]);

    // Live POST /__bili/config/reload hot-reloads compat.* & dumpSse without flagging restartRequired
    const dir = mkdtempSync(path.join(tmpdir(), "bili-r6-6-reload-"));
    const cfgPath = path.join(dir, "bili-cfg.json");
    writeFileSync(cfgPath, JSON.stringify({ debug: false }, null, 2), "utf8");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    const prevMsgTs = process.env.BILI_MESSAGE_TIMESTAMPS;
    let proxy: http.Server | null = null;
    try {
        process.env.BILI_CONFIG_FILE = cfgPath;
        delete process.env.BILI_MESSAGE_TIMESTAMPS;
        const upstreamPort = await freePort();
        const liveOpts = {
            ...loadOptions({}),
            port: 0,
            host: "127.0.0.1",
            upstream: `http://127.0.0.1:${upstreamPort}`,
            log: false,
            logFile: "off",
            autoUpdate: false,
            autoRestartOnUpdate: false,
            advisoryCheck: false,
            releaseNotesCheck: false,
            mitm: { enabled: false, domains: [] },
        };
        proxy = await startServer(liveOpts);
        await once(proxy, "listening");
        const port = (proxy.address() as { port: number }).port;

        writeFileSync(
            cfgPath,
            JSON.stringify({
                debug: false,
                compat: { streamErrorShape: "completion", degenerateTurn: "passthrough" },
                dumpSse: path.join(dir, "sse-out"),
            }, null, 2),
            "utf8",
        );
        const reloadRes = await rawHttpRequest({
            port,
            method: "POST",
            path: "/__bili/config/reload",
            hostHeader: `127.0.0.1:${port}`,
            body: "{}",
        });
        assert.equal(reloadRes.status, 200);
        assert.equal(liveOpts.streamErrorShape, "completion");
        assert.equal(liveOpts.degenerateTurn, "passthrough");
        assert.equal(liveOpts.dumpSse, path.join(dir, "sse-out"));

        const hRes = await rawHttpRequest({
            port,
            method: "GET",
            path: "/__bili/health",
            hostHeader: `127.0.0.1:${port}`,
        });
        const health = JSON.parse(hRes.body) as { configRestartRequired?: boolean };
        assert.equal(health.configRestartRequired, false);

        // Structured PUT /__bili/config surfaces restartRequired + restartKeys symmetrically
        const structPut = await rawHttpRequest({
            port,
            method: "PUT",
            path: "/__bili/config",
            hostHeader: `127.0.0.1:${port}`,
            body: JSON.stringify({ compress: { messageTimestamps: false } }),
        });
        assert.equal(structPut.status, 200);
        const structJson = JSON.parse(structPut.body) as { ok?: boolean; restartRequired?: boolean; restartKeys?: string[] };
        assert.equal(structJson.ok, true);
        assert.equal(structJson.restartRequired, true);
        assert.ok(structJson.restartKeys?.includes("compress.messageTimestamps"));

        // Quick Config quick-message-ts writes top-level compress.messageTimestamps and strips provider copy
        const html = renderPage("http://127.0.0.1:8787", "0.1.218");
        const m = /<script>([\s\S]*?)<\/script>/.exec(html);
        assert.ok(m, "renderPage must include inline script");
        class MockEl {
            private _id = "";
            get id(): string { return this._id; }
            set id(v: string) {
                this._id = String(v);
                if (this._id) elements.set(this._id, this);
            }
            tagName: string;
            hidden = false;
            disabled = false;
            checked = false;
            value = "";
            type = "";
            textContent = "";
            innerHTML = "";
            className = "";
            style: Record<string, string> = {};
            dataset: Record<string, string> = {};
            children: MockEl[] = [];
            listeners = new Map<string, Array<(ev: unknown) => void>>();
            parentElement: MockEl | null = null;
            classList = {
                set: new Set<string>(),
                add: (...cls: string[]) => cls.forEach((c) => this.classList.set.add(c)),
                remove: (...cls: string[]) => cls.forEach((c) => this.classList.set.delete(c)),
                toggle: (c: string, force?: boolean) => {
                    if (force === undefined) {
                        if (this.classList.set.has(c)) this.classList.set.delete(c);
                        else this.classList.set.add(c);
                    } else if (force) this.classList.set.add(c);
                    else this.classList.set.delete(c);
                },
                contains: (c: string) => this.classList.set.has(c),
            };
            constructor(tag = "div") { this.tagName = tag.toUpperCase(); }
            setAttribute(k: string, v: string) { if (k === "id") this.id = String(v); }
            getAttribute() { return null; }
            removeAttribute() {}
            appendChild(child: MockEl) {
                child.parentElement = this;
                this.children.push(child);
                if (child.id) elements.set(child.id, child);
                return child;
            }
            get options(): MockEl[] { return this.children; }
            get lastChild(): MockEl | null { return this.children[this.children.length - 1] ?? null; }
            removeChild(child: MockEl | null) {
                if (!child) return null;
                const idx = this.children.indexOf(child);
                if (idx >= 0) this.children.splice(idx, 1);
                return child;
            }
            append(...nodes: Array<MockEl | string>) {
                for (const n of nodes) {
                    if (typeof n === "string") {
                        const t = new MockEl("#text");
                        t.textContent = n;
                        this.appendChild(t);
                    } else {
                        this.appendChild(n);
                    }
                }
            }
            replaceChildren(...nodes: MockEl[]) {
                this.children = [];
                for (const n of nodes) this.appendChild(n);
            }
            addEventListener(type: string, fn: (ev: unknown) => void) {
                const list = this.listeners.get(type) ?? [];
                list.push(fn);
                this.listeners.set(type, list);
            }
            dispatchEvent(ev: { type: string }) {
                const eventObj = { target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...ev };
                for (const fn of this.listeners.get(ev.type) ?? []) fn(eventObj);
            }
            querySelector(sel: string) { return sel.startsWith("#") ? elements.get(sel.slice(1)) ?? null : null; }
            querySelectorAll(sel: string) {
                if (sel.startsWith("#")) {
                    const el = elements.get(sel.slice(1));
                    return el ? [el] : [];
                }
                return [];
            }
            closest() { return null; }
            focus() {}
            blur() {}
        }
        const elements = new Map<string, MockEl>();
        for (const idMatch of html.matchAll(/\bid="([^"]+)"/g)) {
            const el = new MockEl();
            el.id = idMatch[1]!;
            elements.set(el.id, el);
        }
        const cfgDoc = {
            compress: { messageTimestamps: false },
            providers: { "https://daily-cloudcode-pa.googleapis.com": { compress: { messageTimestamps: true } } },
        };
        const cfgPayload = {
            path: "D:\\demo\\bili-antigravity.json",
            raw: JSON.stringify(cfgDoc, null, 2),
            passthrough: { enabled: false, source: null },
            compress: cfgDoc.compress,
            providers: cfgDoc.providers,
        };
        const storage = new Map<string, string>();
        const mockDoc = {
            hidden: false,
            documentElement: new MockEl("html"),
            body: new MockEl("body"),
            getElementById: (id: string) => elements.get(id) ?? null,
            createElement: (tag: string) => new MockEl(tag),
            createTextNode: (text: string) => { const e = new MockEl("#text"); e.textContent = text; return e; },
            querySelector: (sel: string) => (sel.startsWith("#") ? elements.get(sel.slice(1)) ?? null : null),
            querySelectorAll: () => [],
            addEventListener: () => {},
        };
        const mockWin: Record<string, unknown> = {
            document: mockDoc,
            location: { hash: "#/config", href: "http://127.0.0.1:8787/#/config", origin: "http://127.0.0.1:8787", pathname: "/" },
            navigator: { language: "zh-CN", clipboard: { writeText: async () => {} } },
            localStorage: {
                getItem: (k: string) => storage.get(k) ?? null,
                setItem: (k: string, v: string) => { storage.set(k, String(v)); },
                removeItem: (k: string) => { storage.delete(k); },
            },
            addEventListener: () => {},
            history: { replaceState: () => {}, pushState: () => {} },
            matchMedia: () => ({ matches: false, addEventListener: () => {} }),
            requestAnimationFrame: (fn: () => void) => { fn(); return 1; },
            setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {},
            fetch: async (url: string) => {
                if (url.endsWith("/config")) {
                    return { ok: true, status: 200, json: async () => cfgPayload, text: async () => JSON.stringify(cfgPayload) };
                }
                if (url.endsWith("/pricing")) {
                    return { ok: true, status: 200, json: async () => ({ models: [] }), text: async () => '{"models":[]}' };
                }
                return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
            },
            URLSearchParams, AbortController, Event: class { type: string; constructor(t: string) { this.type = t; } },
            console, Date, Math, JSON, Promise, Set, Map, RegExp, Error, Object, Array, Number, String, Boolean, encodeURIComponent, decodeURIComponent,
        };
        mockWin.window = mockWin; mockWin.self = mockWin; mockWin.globalThis = mockWin;
        vm.runInNewContext(m[1]!, mockWin, { timeout: 5000 });
        for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
        const tsEl = elements.get("quick-message-ts")!;
        assert.equal(tsEl.checked, false, "must read top-level messageTimestamps=false");
        tsEl.checked = true;
        tsEl.dispatchEvent({ type: "change" });
        const written = JSON.parse(elements.get("cfg-file-edit")!.value) as {
            compress?: { messageTimestamps?: boolean };
            providers: Record<string, { compress?: Record<string, unknown> }>;
        };
        assert.equal(written.compress?.messageTimestamps, undefined, "enabling default-on messageTimestamps omits override");
        assert.equal(written.providers["https://daily-cloudcode-pa.googleapis.com"]?.compress?.messageTimestamps, undefined);
        assert.equal(mergeCompress((written.compress ?? {}) as never, {}).messageTimestamps, undefined);
        assert.deepEqual(diffRestartRequiredKeys(cfgDoc, written, {}), ["compress.messageTimestamps"]);
    } finally {
        if (proxy) await new Promise<void>((resolve) => proxy!.close(() => resolve()));
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        if (prevMsgTs === undefined) delete process.env.BILI_MESSAGE_TIMESTAMPS;
        else process.env.BILI_MESSAGE_TIMESTAMPS = prevMsgTs;
        rmrf(dir);
    }
});

// ---------------------------------------------------------------------------
// R6-7: shedOldMedia CCR placeholder + rawGoogleParts sync without raw text resurrection
// ---------------------------------------------------------------------------

test("R6-7: shedOldMedia syncs rawGoogleParts.functionResponse.response when CCR already replaced m.text and imagePart is top-level", () => {
    const placeholder = buildStoredPlaceholder({
        ref: "m00001",
        kind: "tool output",
        tokens: 8_000,
        head: "Showing lines 1-50",
        command: "read_file src/huge.ts",
        retrieveToolName: "acp_retrieve",
    });
    assert.equal(isStoredPlaceholderText(placeholder), true);

    const msgs: BiliMessage[] = [
        {
            id: "raw_call_1",
            role: "assistant",
            contentType: "tool-call",
            toolName: "read_file",
            toolCallId: "rf_1",
            text: '{"Path":"src/huge.ts"}',
        },
        {
            id: "raw_res_1",
            role: "tool",
            contentType: "tool-result",
            toolName: "read_file",
            toolCallId: "rf_1",
            text: placeholder,
            imagePart: true,
            imageBase64: FAKE_TINY_PNG,
            imageMediaType: "image/png",
            rawGoogleParts: [
                {
                    functionResponse: {
                        id: "rf_1",
                        name: "read_file",
                        response: { output: "SENSITIVE_UNARCHIVED_RAW_TEXT_DO_NOT_RESURRECT" },
                    },
                },
            ],
        },
        { id: "u_tail", role: "user", contentType: "text", text: "latest turn" },
    ];

    const pass = applyBatchPrunePass(msgs, {
        config: {
            enabled: true,
            dedupReads: false,
            purgeErrorInputs: false,
            shedOldMedia: true,
            preserveRecentMessages: 1,
            keepRecentMediaTurns: 0,
            minSavingsTokens: 1,
        },
        ledger: createBatchPruneLedger(),
        refByRawId: { raw_res_1: "m00001" },
        recoverableRefs: new Set(["m00001"]),
        countTokens: (s) => Math.ceil(s.length / 4),
    });

    assert.equal(pass.committedNow, 1);
    const updated = pass.messages[1]!;
    assert.equal(updated.imageBase64, undefined);
    assert.equal(updated.imagePart, undefined);
    assert.ok(typeof updated.text === "string");
    assert.ok(updated.text.includes(placeholder), "must preserve CCR placeholder");
    assert.ok(updated.text.includes("aged image"), "must append aged media stub");
    assert.equal(updated.text.includes("SENSITIVE_UNARCHIVED_RAW_TEXT_DO_NOT_RESURRECT"), false);

    const fr = (updated.rawGoogleParts?.[0] as { functionResponse?: { response?: { output?: string } } } | undefined)?.functionResponse;
    assert.ok(fr?.response?.output?.includes(placeholder), "rawGoogleParts functionResponse must keep CCR placeholder");
    assert.ok(fr?.response?.output?.includes("aged image"), "rawGoogleParts functionResponse must receive aged media stub");
    assert.equal(fr?.response?.output?.includes("SENSITIVE_UNARCHIVED_RAW_TEXT_DO_NOT_RESURRECT"), false);

    const replayed = replayBatchPruneCommitted(msgs, pass.ledger);
    assert.deepEqual(replayed.messages[1], updated, "replay must reproduce identical rawGoogleParts and text");
});

// ---------------------------------------------------------------------------
// R6-8: Model variant suffix stripping (-sonar, -100k, [1m], [200k]) & Claude 5.5 config
// ---------------------------------------------------------------------------

test("R6-8: config and registry strip -sonar, -Nk, [1m]/[200k] suffixes and bili-antigravity.json defines Claude 5.5 baseline limits", () => {
    const routes: ProviderRoutes = {
        "https://api.example.com": {
            models: {
                "sonar-pro": { context: 200_000, output: 8_192 },
                "claude-sonnet-4-6": { context: 840_000, output: 128_000 },
                "gemini-4-pro": { context: 512_000, output: 65_536 },
            },
        },
    };
    assert.equal(resolveContextLimit(routes, "https://api.example.com", "sonar-pro-sonar"), 200_000);
    assert.equal(resolveContextLimit(routes, "https://api.example.com", "claude-sonnet-4-6[1m]"), 840_000);
    assert.equal(resolveContextLimit(routes, "https://api.example.com", "claude-sonnet-4-6[200k]"), 840_000);
    assert.equal(resolveContextLimit(routes, "https://api.example.com", "gemini-4-pro-100k"), 512_000);

    try {
        setRegistryForTest(
            {
                "test-provider/test-base-model": { limit: { context: 300_000, output: 32_000 } },
            },
            {
                "test-provider/test-base-model": { input: 3, output: 15 },
            },
        );
        for (const variant of ["test-base-model-sonar", "test-base-model-100k", "test-base-model[1m]", "test-base-model[200k]"]) {
            assert.equal(peekRegistryContext(variant), 300_000, `registry context for ${variant}`);
            assert.equal(peekRegistryCostRow(variant)?.input, 3, `registry cost row for ${variant}`);
        }
    } finally {
        resetRegistryForTest();
    }

    const rootCfg = JSON.parse(readFileSync(path.join(REPO_ROOT, "bili-antigravity.json"), "utf8")) as {
        providers?: Record<string, unknown>;
    };
    const agRoute = parseRouteEntry(rootCfg.providers?.["https://daily-cloudcode-pa.googleapis.com"]);
    assert.ok(agRoute, "Antigravity route must parse");
    assert.ok((resolveModelEntryOnRoute(agRoute, "claude-sonnet-5-5").entry?.context ?? 0) >= 840_000);
    assert.equal(resolveModelEntryOnRoute(agRoute, "claude-haiku-5-5").entry?.context, 840_000);
    assert.equal(resolveModelEntryOnRoute(agRoute, "claude-haiku-5-5").entry?.output, 64_000);
    assert.equal(resolveModelEntryOnRoute(agRoute, "claude-fable-5-2").entry?.context, 840_000);
    assert.equal(resolveModelEntryOnRoute(agRoute, "claude-fable-5-2").entry?.output, 128_000);
});
