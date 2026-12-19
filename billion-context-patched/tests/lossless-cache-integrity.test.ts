import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import {
    applyRetrieve,
    createContentStore,
    defaultConfig,
    isStoredPlaceholderText,
    type CoreMessage,
} from "acp-kernel";
import { googleToCore, type BiliMessage, type GooglePart } from "acp-kernel/wire";
import { startServer } from "../src/server.ts";
import type { CompressSettings, ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { createSession, dropSessionForGc, peekSession } from "../src/session.ts";
import {
    applyBatchPrunePass,
    createBatchPruneLedger,
} from "../src/batch-prune.ts";
import {
    buildSessionCacheReport,
    getCacheLedger,
    lastForwardedBody,
    noteForwardedBody,
    noteInboundMessages,
    settleUsageReport,
    withCacheCapture,
} from "../src/cache-ledger.ts";
import {
    activeSanctionedRewriteIds,
    judgeInboundOutbound,
    maybeJudgeContinuity,
    _setInvariantJudgeForTest,
    type JudgeVerdict,
} from "../src/invariant-judge.ts";
import { applyCompressSettings } from "../src/compress-settings.ts";
import { dropRetrievals, pruneExpiredRetrievals, snapshotPendingRetrievals, snapshotRetrievalNotes } from "../src/ccr-store.ts";

const MODEL = "gemini-4-argon-high";
const countTokens = (text: string) => Math.ceil(text.length / 4);

function sse(data: unknown): string {
    return `data: ${JSON.stringify(data)}\n\n`;
}

function envelope(resp: Record<string, unknown>): Record<string, unknown> {
    return { response: resp, traceId: "trace-lci", metadata: {} };
}

function makeText(tag: string, chars: number): string {
    const unit = `${tag}: payload line with details and metrics 0123456789\n`;
    return unit.repeat(Math.max(1, Math.ceil(chars / unit.length))).slice(0, chars);
}

function makeGoogleToolResult(
    id: string,
    callId: string,
    toolName: string,
    output: string,
    isError = false,
): BiliMessage {
    return {
        id,
        role: "tool",
        contentType: "tool-result",
        toolName,
        toolCallId: callId,
        toolIsError: isError || undefined,
        text: output,
        rawGoogleParts: [
            {
                functionResponse: {
                    id: callId,
                    name: toolName,
                    response: isError ? { error: output } : { output },
                },
            },
        ],
    };
}

function makeGoogleAssistantCall(
    id: string,
    callId: string,
    toolName: string,
    args: Record<string, unknown>,
): BiliMessage {
    return {
        id,
        role: "assistant",
        contentType: "tool-call",
        toolName,
        toolCallId: callId,
        text: JSON.stringify(args),
        rawGoogleParts: [
            {
                functionCall: {
                    id: callId,
                    name: toolName,
                    args,
                },
            },
        ],
    };
}

function makeUserMsg(id: string, text: string): BiliMessage {
    return { id, role: "user", contentType: "text", text };
}

function v1SystemInstruction(convId: string): Record<string, unknown> {
    return {
        parts: [
            {
                text: `<user_information>\nCurrent Date: 2026-12-02\nOperating System: Windows 11\nConversation ID: ${convId}\n</user_information>`,
            },
        ],
    };
}

async function startV1Proxy(upstreamPort: number, compressSettings: CompressSettings & { injectTool?: boolean; injectNudge?: boolean }): Promise<http.Server> {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const kernelConfig = applyCompressSettings(defaultConfig(1_000_000), 1_000_000, compressSettings);
    const srv = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { [MODEL]: { context: 1_000_000 } } } },
        modelContextLimit: 1_000_000,
        kernelConfig,
        compress: { injectTool: true, injectNudge: false, ...compressSettings },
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
    if (!srv.listening) await once(srv, "listening");
    return srv;
}

async function closeServer(srv: http.Server): Promise<void> {
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
}

async function postV1(proxyPort: number, upstreamPort: number, payload: Record<string, unknown>): Promise<{ status: number; body: string }> {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1internal:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
    });
    return { status: res.status, body: await res.text() };
}

// ---------------------------------------------------------------------------
// AC-1: Google Round 1 vs Round 2+ systemInstruction byte-exact parity +
//       v1internal forensics unwrap (no lcpBytes=2 / curMsgs=0 / effFp loss)
// ---------------------------------------------------------------------------
test("AC-1: v1internal Round 2 re-request keeps systemInstruction byte-identical to Round 1 and records unwrapped forensics", async () => {
    const convId = "11111111-2222-4333-8444-555555555551";
    const upstreamBodies: Record<string, unknown>[] = [];
    let callNum = 0;
    const hugeToolOutput = makeText("stored-shell-output", 4_000);

    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
            upstreamBodies.push(parsed);
            callNum += 1;
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            if (callNum === 1) {
                // Round 1: model calls acp_retrieve alone -> triggers Round 2 re-request inside proxy loop
                // Extract the stored ref from the outbound CCR placeholder!
                const inner = parsed.request as { contents?: Array<{ parts?: Array<{ functionResponse?: { response?: { output?: string } } }> }> };
                const placeholderText = inner.contents?.[2]?.parts?.[0]?.functionResponse?.response?.output ?? "";
                const refMatch = /#(m\d+)/.exec(placeholderText);
                const ref = refMatch?.[1] ?? "m00003";
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: {
                            role: "model",
                            parts: [{
                                functionCall: { id: "call_ret_1", name: "acp_retrieve", args: { ref } },
                                thoughtSignature: "sig_r1",
                            }],
                        },
                        finishReason: "STOP",
                    }],
                    usageMetadata: { promptTokenCount: 20_000, cachedContentTokenCount: 19_000, candidatesTokenCount: 30, totalTokenCount: 20_030 },
                })));
            } else {
                // Round 2: model returns final text
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: { role: "model", parts: [{ text: "Retrieved and verified." }] },
                        finishReason: "STOP",
                    }],
                    usageMetadata: { promptTokenCount: 24_000, cachedContentTokenCount: 20_000, candidatesTokenCount: 20, totalTokenCount: 24_020 },
                })));
            }
            res.end();
        });
    });

    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upPort = (upstream.address() as { port: number }).port;
    const proxy = await startV1Proxy(upPort, {
        ccr: { enabled: true, minToolTokens: 500, previewMode: "structured" },
        absorb: { enabled: true },
    });
    const proxyPort = (proxy.address() as { port: number }).port;

    try {
        const payload = {
            project: "aicode-consumers",
            requestId: `agent/${convId}`,
            model: MODEL,
            userAgent: "antigravity",
            requestType: "agent",
            request: {
                contents: [
                    { role: "user", parts: [{ text: "run a check" }] },
                    { role: "model", parts: [{ functionCall: { id: "c_bash", name: "run_command", args: { CommandLine: "npm test" } } }] },
                    { role: "user", parts: [{ functionResponse: { id: "c_bash", name: "run_command", response: { output: hugeToolOutput } } }] },
                    { role: "model", parts: [{ text: "checking next" }] },
                    { role: "user", parts: [{ text: "inspect the stored output" }] },
                ],
                systemInstruction: v1SystemInstruction(convId),
                tools: [{ functionDeclarations: [{ name: "run_command", description: "run cmd" }] }],
                generationConfig: { maxOutputTokens: 4096, thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" } },
                sessionId: -3750763034362895579,
            },
        };

        const resp = await postV1(proxyPort, upPort, payload);
        assert.equal(resp.status, 200);
        assert.equal(upstreamBodies.length, 2, "must execute Round 1 + Round 2 re-request");

        const r1Inner = upstreamBodies[0]!.request as Record<string, unknown>;
        const r2Inner = upstreamBodies[1]!.request as Record<string, unknown>;

        // Byte-exact systemInstruction parity across Round 1 and Round 2 (multi-part preserved!)
        const r1Sys = r1Inner.systemInstruction as { parts: Array<{ text: string }> };
        const r2Sys = r2Inner.systemInstruction as { parts: Array<{ text: string }> };
        assert.ok(r1Sys.parts.length >= 3, `expected >=3 systemInstruction parts (client + compress + absorb), got ${r1Sys.parts.length}`);
        assert.equal(JSON.stringify(r2Sys), JSON.stringify(r1Sys), "Round 2 systemInstruction must match Round 1 byte-for-byte");

        // Unwrapped forensics recorded on session: exact message count, effFp, msgFps, and NOT v1internal-wrapped
        const sess = peekSession(convId);
        assert.ok(sess, "session must exist under Conversation ID");
        const slot = lastForwardedBody(sess) ?? sess.transient?.settledBody;
        assert.ok(slot, "settled Round-2 body forensics slot must be captured");
        assert.ok((slot.msgs ?? 0) >= 6, `Round 2 curMsgs must reflect unwrapped contents (>=6), got ${slot.msgs}`);
        assert.ok(slot.effFp && slot.effFp.startsWith("sha256:"), "Round 2 effFp must preserve thinkingConfig fingerprint");
        assert.ok(Array.isArray(slot.msgFps) && slot.msgFps.length === slot.msgs, "Round 2 msgFps must match message count");
        assert.equal(slot.head.toString("utf8").includes('"project":"aicode-consumers"'), false, "forensics slot must store unwrapped inner Google JSON, not v1internal outer envelope");

        const report = buildSessionCacheReport(sess);
        assert.equal(report.seam.suspects, 0, "Round 2 must not trigger false seam suspects");
    } finally {
        await closeServer(proxy);
        await closeServer(upstream);
        dropSessionForGc(convId);
    }
});

// ---------------------------------------------------------------------------
// AC-2: Parallel real tool call + acp_retrieve does NOT drop retrieved content
//       and delivers it at trailing user turn on next turn (WC-018 + 0 judge warnings)
// ---------------------------------------------------------------------------
test("AC-2: parallel real tool + acp_retrieve defers retrieved content to next turn with WC-018 order and zero invariant-judge warnings", async () => {
    const convId = "22222222-3333-4444-8555-666666666662";
    const upstreamBodies: Record<string, unknown>[] = [];
    const judgeVerdicts: JudgeVerdict[] = [];
    _setInvariantJudgeForTest(true, (v) => judgeVerdicts.push(v));

    let callNum = 0;
    const hugeToolOutput = "EXACT_SECRET_NEEDLE_LINE_999\n" + makeText("stored-log", 3_500);

    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
            upstreamBodies.push(parsed);
            callNum += 1;
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            if (callNum === 1) {
                const inner = parsed.request as { contents?: Array<{ parts?: Array<{ functionResponse?: { response?: { output?: string } } }> }> };
                const placeholderText = inner.contents?.[2]?.parts?.[0]?.functionResponse?.response?.output ?? "";
                const ref = /#(m\d+)/.exec(placeholderText)?.[1] ?? "m00003";
                // Parallel real tool call (read_file) + proxy tool call (acp_retrieve)
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: {
                            role: "model",
                            parts: [
                                { functionCall: { id: "call_ret_par", name: "acp_retrieve", args: { ref } }, thoughtSignature: "sig_par" },
                                { functionCall: { id: "call_read_1", name: "read_file", args: { Path: "a.ts" } } },
                            ],
                        },
                        finishReason: "STOP",
                    }],
                    usageMetadata: { promptTokenCount: 20_000, cachedContentTokenCount: 19_000, candidatesTokenCount: 40, totalTokenCount: 20_040 },
                })));
            } else {
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: { role: "model", parts: [{ text: "Got both read_file and retrieved original." }] },
                        finishReason: "STOP",
                    }],
                    usageMetadata: { promptTokenCount: 22_000, cachedContentTokenCount: 19_500, candidatesTokenCount: 20, totalTokenCount: 22_020 },
                })));
            }
            res.end();
        });
    });

    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upPort = (upstream.address() as { port: number }).port;
    const proxy = await startV1Proxy(upPort, {
        ccr: { enabled: true, minToolTokens: 500, previewMode: "structured" },
    });
    const proxyPort = (proxy.address() as { port: number }).port;

    try {
        const baseContents = [
            { role: "user", parts: [{ text: "run a check" }] },
            { role: "model", parts: [{ functionCall: { id: "c_bash", name: "run_command", args: { CommandLine: "npm test" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "c_bash", name: "run_command", response: { output: hugeToolOutput } } }] },
            { role: "model", parts: [{ text: "checking next" }] },
            { role: "user", parts: [{ text: "read a.ts and inspect stored output" }] },
        ];
        const mkPayload = (contents: unknown[]) => ({
            project: "aicode-consumers",
            requestId: `agent/${convId}`,
            model: MODEL,
            userAgent: "antigravity",
            requestType: "agent",
            request: {
                contents,
                systemInstruction: v1SystemInstruction(convId),
                tools: [{ functionDeclarations: [{ name: "run_command", description: "run" }, { name: "read_file", description: "read" }] }],
                generationConfig: { maxOutputTokens: 4096 },
                sessionId: -3750763034362895579,
            },
        });

        // Turn 1: model emits parallel read_file + acp_retrieve
        const t1 = await postV1(proxyPort, upPort, mkPayload(baseContents));
        assert.equal(t1.status, 200);
        assert.equal(upstreamBodies.length, 1, "must NOT re-request when real tool call is present");
        assert.ok(t1.body.includes('"read_file"'), "real tool call must stream to client");
        assert.equal(t1.body.includes('"acp_retrieve"'), false, "proxy tool call must be stripped from client stream");

        const sess = peekSession(convId);
        assert.ok(sess);
        assert.equal(sess.pendingRetrievals.length, 1, "retrieved result must be queued in pendingRetrievals (not dropped)");
        assert.ok(sess.pendingRetrievals[0]!.injection.text?.includes("EXACT_SECRET_NEEDLE_LINE_999"));

        // Turn 2: client returns functionResponse(read_file)
        const turn2Contents = [
            ...baseContents,
            { role: "model", parts: [{ functionCall: { id: "call_read_1", name: "read_file", args: { Path: "a.ts" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "call_read_1", name: "read_file", response: { output: "file content a.ts" } } }] },
        ];
        const t2 = await postV1(proxyPort, upPort, mkPayload(turn2Contents));
        assert.equal(t2.status, 200);
        assert.equal(upstreamBodies.length, 2);

        const t1OutContents = (upstreamBodies[0]!.request as { contents: unknown[] }).contents;
        const t2OutContents = (upstreamBodies[1]!.request as { contents: Array<{ role: string; parts: GooglePart[] }> }).contents;

        // Frozen prefix byte-identical to Turn 1!
        for (let i = 0; i < t1OutContents.length; i++) {
            assert.equal(JSON.stringify(t2OutContents[i]), JSON.stringify(t1OutContents[i]), `prefix contents[${i}] must stay byte-identical`);
        }

        // Trailing user turn carries retrieved original BEFORE functionResponse (WC-018)
        const tailParts = t2OutContents[t2OutContents.length - 1]!.parts;
        const textIdx = tailParts.findIndex((p) => typeof p.text === "string" && p.text.includes("EXACT_SECRET_NEEDLE_LINE_999"));
        const frIdx = tailParts.findIndex((p) => p.functionResponse !== undefined);
        assert.ok(textIdx >= 0, "deferred retrieval text must be delivered on Turn 2");
        assert.ok(frIdx >= 0, "real functionResponse must still be present");
        assert.ok(textIdx < frIdx, "WC-018: text part must precede functionResponse on Gemini models");

        // Confirmed 2xx cleared pendingRetrievals so Turn 3 will NOT re-send it
        assert.equal(sess.pendingRetrievals.length, 0, "commitRetrievals must clear queue after 2xx");

        // Turn 3: latchedTails preserves [bili · acp_retrieve result] in place on Turn 2's
        // trailing user/tool turn so Turn 3 prefix stays byte-identical (no cache seam break),
        // while Turn 3's NEW trailing user turn does NOT re-deliver the deferred retrieval.
        const turn3Contents = [
            ...turn2Contents,
            { role: "model", parts: [{ text: "Got both read_file and retrieved original." }] },
            { role: "user", parts: [{ text: "continue" }] },
        ];
        const t3 = await postV1(proxyPort, upPort, mkPayload(turn3Contents));
        assert.equal(t3.status, 200);
        const t3OutContents = (upstreamBodies[2]!.request as { contents: Array<{ role: string; parts: GooglePart[] }> }).contents;
        assert.equal(
            JSON.stringify(t3OutContents.slice(0, t2OutContents.length)),
            JSON.stringify(t2OutContents),
            "Turn 3 prefix contents[0..t2Last] must stay byte-identical to Turn 2 via latchedTails",
        );
        const t3NewTail = t3OutContents[t3OutContents.length - 1]!;
        assert.equal(
            JSON.stringify(t3NewTail).includes("[bili · acp_retrieve result]"),
            false,
            "Turn 3 new trailing user turn must not re-deliver deferred retrieval",
        );
        assert.ok(judgeVerdicts.length >= 3, `expected >=3 invariant-judge verdicts across 3 turns, got ${judgeVerdicts.length}`);
        for (const v of judgeVerdicts) {
            assert.equal(v.ok, true, `unexpected invariant-judge violation after Turn 3: ${JSON.stringify(v.violations)}`);
        }
    } finally {
        _setInvariantJudgeForTest(false);
        await closeServer(proxy);
        await closeServer(upstream);
        dropSessionForGc(convId);
    }
});

// ---------------------------------------------------------------------------
// AC-3a: Emergency snip economic floor & post-snip cooldown (sess=e356fcd3 replay)
// ---------------------------------------------------------------------------
test("AC-3a: emergency-snip refuses unprofitable hot-cache break (e356fcd3 replay), enforces cooldown, and allows hard-cliff rescue", () => {
    const t0 = 1_700_000_000_000;
    const smallOut1 = makeText("small-bash-1", 10_000); // ~2500 tok
    const smallOut2 = makeText("small-bash-2", 10_000); // ~2500 tok (total ~5000 tok vs 464k hot cache!)
    const bigOut1 = makeText("big-bash-1", 120_000); // ~30,000 tok (>= 5% of 464k = 23.2k!)
    const bigOut2 = makeText("big-bash-2", 100_000); // ~25,000 tok (< 15% cooldown break = 69.6k)

    const antigravityConfig = {
        enabled: true,
        minCooldownTurns: 8,
        minSavingsTokens: 8_000,
        snipEnabled: true,
        snipTriggerRatio: 0.44,
        snipTargetRatio: 0.36,
        snipKeepRecentMessages: 2,
        snipMinToolTokens: 250,
    };

    // 1. Exact sess=e356fcd3 scenario: 464k hot cache, only ~5k snippable -> MUST REFUSE!
    const msgsSmall: BiliMessage[] = [
        makeUserMsg("u1", "start"),
        makeGoogleAssistantCall("c1", "id1", "bash", { command: "cmd1" }),
        makeGoogleToolResult("r1", "id1", "bash", smallOut1),
        makeGoogleAssistantCall("c2", "id2", "bash", { command: "cmd2" }),
        makeGoogleToolResult("r2", "id2", "bash", smallOut2),
        makeUserMsg("u_tail", "tail"),
        makeGoogleToolResult("r_tail", "id_tail", "bash", "ok"),
    ];
    const smallRes = applyBatchPrunePass(msgsSmall, {
        config: antigravityConfig,
        ledger: createBatchPruneLedger(),
        nowMs: t0,
        cachedPrefixTokens: 464_218,
        modelContextLimit: 1_048_576,
        currentTokens: 464_218,
        contentStore: createContentStore(),
        refByRawId: { r1: "m00003", r2: "m00005" },
        countTokens,
    });
    assert.equal(smallRes.snipCommittedCount, 0, "must NOT nuke 464k hot cache for ~5k savings");
    assert.equal(smallRes.gateReason, "below-min-savings");
    assert.equal(smallRes.messages[2]!.text, smallOut1, "history must stay byte-untouched");

    // 2. Substantial savings (~30k >= 5% floor = 23.2k) -> fires once and records lastSnipTurn
    const msgsBig: BiliMessage[] = [
        makeUserMsg("u1", "start"),
        makeGoogleAssistantCall("c1", "id1", "bash", { command: "big1" }),
        makeGoogleToolResult("r_big1", "id1", "bash", bigOut1),
        makeUserMsg("u_tail", "tail"),
        makeGoogleToolResult("r_tail", "id_tail", "bash", "ok"),
    ];
    const bigRes1 = applyBatchPrunePass(msgsBig, {
        config: antigravityConfig,
        ledger: createBatchPruneLedger(),
        nowMs: t0,
        cachedPrefixTokens: 464_218,
        modelContextLimit: 1_048_576,
        currentTokens: 464_218,
        contentStore: createContentStore(),
        refByRawId: { r_big1: "m00003" },
        countTokens,
    });
    assert.equal(bigRes1.snipCommittedCount, 1);
    assert.equal(bigRes1.gateReason, "emergency-snip");
    assert.equal(bigRes1.ledger.lastSnipTurn, 1);
    assert.ok(isStoredPlaceholderText(bigRes1.messages[2]!.text!));
    // Verify lossless recovery
    const rec = applyRetrieve({ store: bigRes1.contentStore!, ref: "m00003" });
    assert.equal(rec.ok, true);
    if (rec.ok) assert.equal(rec.text, bigOut1);

    // 3. Next turn still above 44% with another 25k output -> post-snip cooldown MUST block repeat nuking!
    const msgsBig2: BiliMessage[] = [
        ...msgsBig.slice(0, 3),
        makeGoogleAssistantCall("c2", "id2", "bash", { command: "big2" }),
        makeGoogleToolResult("r_big2", "id2", "bash", bigOut2),
        makeUserMsg("u_tail", "tail"),
        makeGoogleToolResult("r_tail", "id_tail", "bash", "ok"),
    ];
    const cooldownRes = applyBatchPrunePass(msgsBig2, {
        config: antigravityConfig,
        ledger: bigRes1.ledger,
        nowMs: t0 + 30_000,
        cachedPrefixTokens: 464_218,
        modelContextLimit: 1_048_576,
        currentTokens: 470_000,
        currentTokensReflectsReplay: true,
        contentStore: bigRes1.contentStore,
        refByRawId: { r_big1: "m00003", r_big2: "m00005" },
        countTokens,
    });
    assert.equal(cooldownRes.snipCommittedCount, 0, "cooldown must prevent consecutive repeat snips");
    assert.equal(cooldownRes.gateReason, "cooldown");
    assert.equal(cooldownRes.messages[4]!.text, bigOut2);

    // 4. Hard cliff (>= 92% of window) bypasses cooldown to prevent overflow
    const cliffRes = applyBatchPrunePass(msgsBig2, {
        config: antigravityConfig,
        ledger: cooldownRes.ledger,
        nowMs: t0 + 60_000,
        cachedPrefixTokens: 970_000,
        modelContextLimit: 1_048_576,
        currentTokens: 970_000,
        currentTokensReflectsReplay: true,
        contentStore: cooldownRes.contentStore,
        refByRawId: { r_big1: "m00003", r_big2: "m00005" },
        countTokens,
    });
    assert.equal(cliffRes.snipCommittedCount, 1, "hard cliff (>=92%) must rescue despite cooldown");
    assert.equal(cliffRes.gateReason, "emergency-snip");
});

// ---------------------------------------------------------------------------
// AC-3b: In-loop compress piggybacks pending batch-prune dedup-read candidates
// ---------------------------------------------------------------------------
test("AC-3b: in-loop compress refreshes view and commits pending dedup-read via fold-piggyback", async () => {
    const convId = "33333333-4444-4555-8666-777777777773";
    const upstreamBodies: Record<string, unknown>[] = [];

    let callNum = 0;
    // Keep r1 + r2 above default preserveRecentTokens (5,000 tok) so m00001-m00004 sits outside the protected recent zone and genuinely folds.
    const fileContent = makeText("dup-file-body", 12_000);

    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
            upstreamBodies.push(parsed);
            callNum += 1;
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            if (callNum === 1) {
                // Compress early non-duplicate messages (m00001-m00004), leaving duplicate reads in live zone!
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: {
                            role: "model",
                            parts: [{
                                functionCall: {
                                    id: "call_cmp_1",
                                    name: "compress",
                                    args: { content: "m00001–m00004 Intro\nUser asked to inspect app.ts across two turns; assistant acknowledged." },
                                },
                                thoughtSignature: "sig_cmp",
                            }],
                        },
                        finishReason: "STOP",
                    }],
                    usageMetadata: { promptTokenCount: 15_000, cachedContentTokenCount: 14_000, candidatesTokenCount: 40, totalTokenCount: 15_040 },
                })));
            } else {
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: { role: "model", parts: [{ text: "Compressed and continued." }] },
                        finishReason: "STOP",
                    }],
                    usageMetadata: { promptTokenCount: 10_000, cachedContentTokenCount: 4_000, candidatesTokenCount: 20, totalTokenCount: 10_020 },
                })));
            }
            res.end();
        });
    });

    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upPort = (upstream.address() as { port: number }).port;
    const proxy = await startV1Proxy(upPort, {
        batchPrune: {
            enabled: true,
            dedupReads: true,
            minCooldownTurns: 20,
            minSavingsTokens: 50_000, // high so Round 1 defers dedup-read instead of committing standalone
            preserveRecentMessages: 2,
            snipEnabled: false,
            idleColdMinutes: 0,
        },
        ccr: { enabled: false },
    });
    const proxyPort = (proxy.address() as { port: number }).port;

    try {
        const payload = {
            project: "aicode-consumers",
            requestId: `agent/${convId}`,
            model: MODEL,
            userAgent: "antigravity",
            requestType: "agent",
            request: {
                contents: [
                    { role: "user", parts: [{ text: makeText("intro-q1", 2000) }] },
                    { role: "model", parts: [{ text: makeText("intro-a1", 2000) }] },
                    { role: "user", parts: [{ text: makeText("intro-q2", 2000) }] },
                    { role: "model", parts: [{ text: makeText("intro-a2", 2000) }] },
                    { role: "user", parts: [{ text: "now read src/app.ts" }] },
                    { role: "model", parts: [{ functionCall: { id: "r1", name: "read_file", args: { Path: "src/app.ts" } } }] },
                    { role: "user", parts: [{ functionResponse: { id: "r1", name: "read_file", response: { output: fileContent } } }] },
                    { role: "model", parts: [{ functionCall: { id: "r2", name: "read_file", args: { Path: "src/app.ts" } } }] },
                    { role: "user", parts: [{ functionResponse: { id: "r2", name: "read_file", response: { output: fileContent } } }] },
                    { role: "model", parts: [{ text: makeText("ready to continue", 12_000) }] },
                    { role: "user", parts: [{ text: makeText("please compress early turns", 12_000) }] },
                ],
                systemInstruction: v1SystemInstruction(convId),
                tools: [{ functionDeclarations: [{ name: "read_file", description: "read" }] }],
                generationConfig: { maxOutputTokens: 4096 },
                sessionId: -3750763034362895579,
            },
        };

        const resp = await postV1(proxyPort, upPort, payload);
        assert.equal(resp.status, 200);
        assert.equal(upstreamBodies.length, 2);

        // Round 1 had dedup-read deferred (both reads verbatim); Round 2 piggybacked on compress!
        const r1Json = JSON.stringify(upstreamBodies[0]!);
        const r2Json = JSON.stringify(upstreamBodies[1]!);
        assert.equal(r1Json.includes("[acp-pruned: superseded read"), false, "Round 1 must defer dedup-read while cache is hot");
        assert.equal(r2Json.includes("[acp-pruned: superseded read"), true, "Round 2 in-loop fold refresh must commit deferred dedup-read via fold-piggyback");
        assert.equal(peekSession(convId)?.state.blocks.some((b) => b.active), true, "compress must genuinely commit an active block before fold-piggyback");
        const bpMeta = peekSession(convId)?.metadata.batchPrune as { commits?: number; committed?: Record<string, { kind?: string }> } | undefined;
        assert.equal(bpMeta?.commits, 1, "in-loop fold-piggyback must record commit in batchPrune ledger");
        assert.ok(Object.values(bpMeta?.committed ?? {}).some((e) => e.kind === "dedup-read"), "committed entry must be dedup-read");
    } finally {
        await closeServer(proxy);
        await closeServer(upstream);
        dropSessionForGc(convId);
    }
});

// ---------------------------------------------------------------------------
// AC-4a: >512KB per-message fingerprints, v1internal unwrap, & batch-prune attribution
// ---------------------------------------------------------------------------
test("AC-4a: cache-ledger catches >512KB mid-history rewrites with exact msgIndex, proves >512KB tail appends, and attributes batch-prune", () => {
    const bigPad = "P".repeat(200_000); // 3 messages = ~600KB (> 512KB SEAM_BODY_CAP)
    const settle = (session: ReturnType<typeof createSession>, input: number, cached: number) =>
        settleUsageReport(session, { total: input, reportedCached: cached, output: 0, protocol: "google", upstream: "http://u" });

    // 1. Mid-history rewrite PAST 512KB (at contents[3]) -> MUST NOT misclassify as providerSide!
    const sMid = createSession("lci-big-mid");
    const bodyA = {
        contents: [
            { role: "user", parts: [{ text: bigPad + "-0" }] },
            { role: "model", parts: [{ text: bigPad + "-1" }] },
            { role: "user", parts: [{ text: bigPad + "-2" }] },
            { role: "model", parts: [{ text: "stable-msg-3-past-512kb" }] },
            { role: "user", parts: [{ text: "tail-4" }] },
        ],
        systemInstruction: { parts: [{ text: "sys" }] },
    };
    const bodyB = {
        ...bodyA,
        contents: [
            ...bodyA.contents.slice(0, 3),
            { role: "model", parts: [{ text: "MUTATED-msg-3-past-512kb" }] },
            { role: "user", parts: [{ text: "tail-4" }] },
            { role: "model", parts: [{ text: "new-5" }] },
        ],
    };
    const strA = JSON.stringify(bodyA);
    const strB = JSON.stringify(bodyB);
    assert.ok(Buffer.byteLength(strA, "utf8") > 512 * 1024);

    noteForwardedBody(sMid, strA, bodyA.contents.length, undefined, undefined, bodyA);
    settle(sMid, 180_000, 175_000);
    noteForwardedBody(sMid, strB, bodyB.contents.length, undefined, undefined, bodyB);
    settle(sMid, 182_000, 100_000);

    const ledMid = getCacheLedger(sMid);
    assert.equal(ledMid.agg.providerSideMisses, 0, "mid-rewrite past 512KB must NOT be misclassified as provider-side");
    assert.equal(ledMid.agg.seamSuspects, 1);
    assert.equal(ledMid.seamEvents?.[0]?.msgIndex, 3, "exact divergent msgIndex past 512KB must be 3");
    assert.ok((ledMid.seamEvents?.[0]?.lcpBytes ?? 0) > 512 * 1024, "exact lcpBytes past 512KB must exceed SEAM_BODY_CAP");

    // 2. Pure tail append PAST 512KB -> accurately proven provider-side!
    const sAppend = createSession("lci-big-append");
    const bodyC = {
        ...bodyA,
        contents: [
            ...bodyA.contents,
            { role: "model", parts: [{ text: "pure-tail-append-5" }] },
        ],
    };
    noteForwardedBody(sAppend, strA, bodyA.contents.length, undefined, undefined, bodyA);
    settle(sAppend, 180_000, 175_000);
    noteForwardedBody(sAppend, JSON.stringify(bodyC), bodyC.contents.length, undefined, undefined, bodyC);
    settle(sAppend, 182_000, 20_000);

    const ledApp = getCacheLedger(sAppend);
    assert.equal(ledApp.agg.providerSideMisses, 1, "pure tail append past 512KB must be attributed to provider-side");
    assert.equal(ledApp.agg.seamSuspects, 0);

    // 3. v1internal-wrapped payload unwraps request.contents properly
    const sV1 = createSession("lci-v1-wrap");
    const v1A = { project: "p", model: MODEL, request: { contents: [{ role: "user", parts: [{ text: "m0" }] }, { role: "model", parts: [{ text: "m1" }] }] } };
    const v1B = { project: "p", model: MODEL, request: { contents: [{ role: "user", parts: [{ text: "m0" }] }, { role: "model", parts: [{ text: "m1-changed" }] }] } };
    noteForwardedBody(sV1, JSON.stringify(v1A), 2, undefined, undefined, v1A);
    settle(sV1, 100_000, 95_000);
    noteForwardedBody(sV1, JSON.stringify(v1B), 2, undefined, undefined, v1B);
    settle(sV1, 100_000, 20_000);
    assert.equal(getCacheLedger(sV1).seamEvents?.[0]?.msgIndex, 1, "v1internal envelope must resolve exact msgIndex=1");

    // 4. Standalone batch-prune commit attributes break to prov="batch-prune" (0 seamSuspects)
    const sBp = createSession("lci-bp-attr");
    sBp.metadata.batchPrune = { turnCounter: 1, lastCommitTurn: -1, commits: 0, totalSavedTokens: 0, committed: {} };
    noteForwardedBody(sBp, JSON.stringify({ contents: [{ role: "user", parts: [{ text: "a" }] }, { role: "model", parts: [{ text: "b" }] }] }), 2);
    settle(sBp, 200_000, 190_000);
    // Now batch-prune commits (commits: 0 -> 1) and mutates message 1
    sBp.metadata.batchPrune = { turnCounter: 2, lastCommitTurn: 2, commits: 1, totalSavedTokens: 25_000, committed: { m2: { kind: "emergency-snip", savedTokens: 25_000, committedAtTurn: 2, committedAt: Date.now() + 1000 } } };
    noteForwardedBody(sBp, JSON.stringify({ contents: [{ role: "user", parts: [{ text: "a" }] }, { role: "model", parts: [{ text: "pruned" }] }] }), 2);
    settle(sBp, 175_000, 10_000);

    const repBp = buildSessionCacheReport(sBp);
    assert.equal(repBp.seam.batchPrune.count, 1, "batch-prune commit must be attributed to seam.batchPrune");
    assert.ok(repBp.seam.batchPrune.missed > 0);
    assert.equal(repBp.seam.suspects, 0, "sanctioned batch-prune must NOT increment seamSuspects");
    assert.equal(repBp.lines[repBp.lines.length - 1]?.prov, "batch-prune");
});

// ---------------------------------------------------------------------------
// AC-4b: invariant-judge sanctioned transforms, carrier-drift cursor fix,
//        AND negative controls proving real bugs still go red!
// ---------------------------------------------------------------------------
test("AC-4b: invariant-judge eliminates false positives while keeping real defects red", () => {
    const mk = (id: string, role: CoreMessage["role"], contentType: CoreMessage["contentType"], text: string, extra: Partial<CoreMessage> = {}): CoreMessage => ({
        id,
        role,
        contentType,
        text,
        ...extra,
    });

    // 1. Producer-proven ingestClean / batchPrune rewrites -> GREEN; unregistered rewrite -> RED
    const entry1 = [
        mk("m1", "user", "text", "secret token ghp_1234567890abcdef"),
        mk("m2", "assistant", "text", "ok"),
        mk("m3", "user", "text", "next"),
    ];
    const exit1Clean = [
        mk("m1", "user", "text", "secret token [REDACTED:github-token]"),
        mk("m2", "assistant", "text", "ok"),
        mk("m3", "user", "text", "next"),
    ];
    const sanctioned = activeSanctionedRewriteIds({
        ingestClean: { cleanedById: { m1: { kind: "secret" } } },
    });
    assert.equal(judgeInboundOutbound(entry1, exit1Clean, { sanctionedRewrittenIds: sanctioned }).ok, true);

    // Negative control: mutating m2 (NOT in ledger) MUST stay RED!
    const exit1Rogue = [
        exit1Clean[0]!,
        mk("m2", "assistant", "text", "CORRUPTED"),
        exit1Clean[2]!,
    ];
    const rogueRes = judgeInboundOutbound(entry1, exit1Rogue, { sanctionedRewrittenIds: sanctioned });
    assert.equal(rogueRes.ok, false);
    assert.ok(rogueRes.violations.some((v) => v.kind === "mid-history-rewrite"));

    // 2. [bili][resized] standalone caption & user-text suffix -> GREEN; arbitrary insertion -> RED
    const rescaleLine = "[bili][resized] 本图已降采样/downsampled: now 1536×864 (140KB), original 2560×1440 (620KB). (≈4.4×) Call acp_read_original_image(\"m00002\") to read the original when full-resolution detail matters.";
    const entryImg = [
        mk("u1", "user", "text", "look at this screenshot"),
        mk("t1", "tool", "tool-result", "screenshot ok", { toolName: "view_img", toolCallId: "c1" }),
    ];
    const exitImg = [
        mk("u1", "user", "text", `look at this screenshot\n\n${rescaleLine}`),
        mk("note", "user", "text", rescaleLine),
        mk("t1", "tool", "tool-result", "screenshot ok", { toolName: "view_img", toolCallId: "c1" }),
    ];
    assert.equal(judgeInboundOutbound(entryImg, exitImg).ok, true, "legitimate [bili][resized] annotations must pass");

    // Negative control: arbitrary injected text before t1 MUST stay RED!
    const exitRogueInsert = [
        entryImg[0]!,
        mk("rogue", "user", "text", "[bili][resized] fake unformatted text"),
        entryImg[1]!,
    ];
    assert.equal(judgeInboundOutbound(entryImg, exitRogueInsert).ok, false);

    // 3. I2 carrier-drift cursor bug with reasoning messages in frozen prefix -> GREEN; real drift -> RED
    const entryFold = [
        mk("f0", "user", "text", "question"),
        mk("f1", "assistant", "reasoning", "deep thought"),
        mk("f2", "assistant", "text", "answer"),
        mk("f3", "user", "text", "old turn 1"),
        mk("f4", "assistant", "text", "old turn 2"),
    ];
    const exitFoldClean = [
        mk("f0", "user", "text", "question"),
        mk("f1", "assistant", "reasoning", "deep thought"),
        mk("f2", "assistant", "text", "answer"),
        mk("sum", "user", "text", "[Compressed conversation section]\nold turns summarized", { summaryOfBlockId: "b1" }),
    ];
    const foldVerdict = judgeInboundOutbound(entryFold, exitFoldClean);
    assert.equal(foldVerdict.ok, true, `reasoning in frozen prefix must not trigger false carrier-drift: ${JSON.stringify(foldVerdict.violations)}`);

    // Negative control: real rogue element sitting between last matched entry and summary MUST trigger carrier-drift!
    const entryFoldPrefixOnly = entryFold.slice(0, 3);
    const exitFoldDrift = [
        ...exitFoldClean.slice(0, 3),
        mk("rogue", "user", "text", "unexplained rogue element before summary"),
        exitFoldClean[3]!,
    ];
    const driftVerdict = judgeInboundOutbound(entryFoldPrefixOnly, exitFoldDrift);
    assert.equal(driftVerdict.ok, false);
    assert.ok(driftVerdict.violations.some((v) => v.kind === "carrier-drift"));

    // 3b. Deferred in-loop fold (deferInLoopFoldRefresh): newly appended assistant text +
    //     compress tool-call/receipt at the loop tail is NOT an I2 fold boundary -> GREEN,
    //     while omitting deferredLoopFold, mid-history insertion, or rogue before explicit
    //     acp_summary anchor MUST stay RED!
    const exitDeferredLoopTail = [
        ...entryFoldPrefixOnly,
        mk("r1_text", "assistant", "text", "文件见上方卡片。"),
        mk("r1_tc", "assistant", "tool-call", "{\"content\":\"m00001-m00002 Summary\"}", { toolName: "compress", toolCallId: "cmp_defer_1" }),
        mk("r1_tr", "tool", "tool-result", "[Compressed m00001–m00002 → b1 (2 msgs)]", { toolName: "compress", toolCallId: "cmp_defer_1" }),
    ];
    const deferredLoopVerdict = judgeInboundOutbound(entryFoldPrefixOnly, exitDeferredLoopTail, { deferredLoopFold: true });
    assert.equal(deferredLoopVerdict.ok, true, `deferred loop compress tail must not trigger false carrier-drift: ${JSON.stringify(deferredLoopVerdict.violations)}`);
    assert.equal(deferredLoopVerdict.folded, false, "deferred loop tail without explicit summary anchor stays in I1 growth regime");

    const nonDeferredVerdict = judgeInboundOutbound(entryFoldPrefixOnly, exitDeferredLoopTail);
    assert.equal(nonDeferredVerdict.ok, false, "without deferredLoopFold, element before compress receipt must still flag carrier-drift");
    assert.ok(nonDeferredVerdict.violations.some((v) => v.kind === "carrier-drift"));

    const deferredMidRogue = [
        entryFoldPrefixOnly[0]!,
        mk("mid_rogue", "assistant", "text", "corrupted mid-history insertion"),
        ...entryFoldPrefixOnly.slice(1),
        ...exitDeferredLoopTail.slice(entryFoldPrefixOnly.length),
    ];
    const deferredMidVerdict = judgeInboundOutbound(entryFoldPrefixOnly, deferredMidRogue, { deferredLoopFold: true });
    assert.equal(deferredMidVerdict.ok, false, "deferredLoopFold must keep I1 mid-insertion check armed");
    assert.ok(deferredMidVerdict.violations.some((v) => v.kind === "mid-insertion"));

    const deferredExplicitAnchorDrift = judgeInboundOutbound(entryFoldPrefixOnly, exitFoldDrift, { deferredLoopFold: true });
    assert.equal(deferredExplicitAnchorDrift.ok, false, "deferredLoopFold must still flag carrier-drift before explicit acp_summary anchor");
    assert.ok(deferredExplicitAnchorDrift.violations.some((v) => v.kind === "carrier-drift"));

    // 4. P1 #3: sanctionedTailTexts normalizes <acp> tags identically to normText,
    //    AND must NEVER exempt a misplaced tail injection sitting BEFORE sumIdx!
    const rawTail = "<acp tokens=\"10\" type=\"text\">m00099</acp>\n[bili · acp_retrieve result]\nrestored secret";
    const entryTailNorm = [
        mk("tn1", "user", "text", "first"),
        mk("tn2", "tool", "tool-result", "tool out", { toolName: "read_file", toolCallId: "rc1" }),
    ];
    const exitTailNorm = [
        mk("tn1", "user", "text", "first"),
        mk("tail_inj", "user", "text", "[bili · acp_retrieve result]\nrestored secret"),
        mk("tn2", "tool", "tool-result", "tool out", { toolName: "read_file", toolCallId: "rc1" }),
    ];
    assert.equal(
        judgeInboundOutbound(entryTailNorm, exitTailNorm, { sanctionedTailTexts: new Set([rawTail]) }).ok,
        true,
        "sanctionedTailTexts must normalize <acp> tags identically to normText",
    );
    const exitMisplacedBeforeFold = [
        ...exitFoldClean.slice(0, 3),
        mk("bad_tail", "user", "text", "[bili · acp_retrieve result]\nrestored secret"),
        exitFoldClean[3]!,
    ];
    const misplacedVerdict = judgeInboundOutbound(entryFoldPrefixOnly, exitMisplacedBeforeFold, {
        sanctionedTailTexts: new Set([rawTail]),
    });
    assert.equal(misplacedVerdict.ok, false, "sanctioned tail misplaced before fold carrier must still flag carrier-drift");
    assert.ok(misplacedVerdict.violations.some((v) => v.kind === "carrier-drift"));

    // 5. P1 #4: Gemini purge-error-input re-hashes synthetic toolCallId (toolCallId === id) -> GREEN;
    //    wiping a sanctioned message to empty string -> RED!
    const entryPurge = [
        mk("fc_hash_old", "assistant", "tool-call", "{\"content\":\"huge failed payload\"}", {
            toolName: "write_file",
            toolCallId: "fc_hash_old",
        }),
    ];
    const exitPurge = [
        mk("fc_hash_new", "assistant", "tool-call", "{\"content\":\"[acp-pruned: failed tool input]\"}", {
            toolName: "write_file",
            toolCallId: "fc_hash_new",
        }),
    ];
    const purgeSanctioned = activeSanctionedRewriteIds({
        batchPrune: { committed: { fc_hash_old: { kind: "purge-error-input" } } },
    });
    assert.equal(
        judgeInboundOutbound(entryPurge, exitPurge, { sanctionedRewrittenIds: purgeSanctioned }).ok,
        true,
        "Gemini synthetic arg-hashed toolCallId rewrite under purge-error-input must pass",
    );
    const exitWiped = [
        mk("fc_hash_new", "assistant", "tool-call", "", {
            toolName: "write_file",
            toolCallId: "fc_hash_new",
        }),
    ];
    assert.equal(
        judgeInboundOutbound(entryPurge, exitWiped, { sanctionedRewrittenIds: purgeSanctioned }).ok,
        false,
        "empty wiped payload must NOT pass even when id is in sanctionedRewrittenIds",
    );
});

// ---------------------------------------------------------------------------
// Regression tests for adversarial review P0 & P1 findings:
// - P0 #1: deferred retrieval survives Turn 2 Round 1 compress -> Round 2 refreshFolded
// - P0 #2: deferredProxy survives retryable 503 and drops loudly with corrective note on 400 / TTL
// - P1 #5: pre-upgrade batchPrune (committed without committedAt) does not mask unrelated seam
// - P1 #7: reachesTarget with tiny savings (<5% of cachedPrefix) is still refused on hot cache
// ---------------------------------------------------------------------------
test("P0 #1: deferred retrieval survives Turn 2 in-loop compress + refreshFolded into Round 2", async () => {
    const convId = "44444444-5555-4666-8777-888888888884";
    const upstreamBodies: Record<string, unknown>[] = [];
    const hugeToolOutput = "SURVIVED_COMPRESS_NEEDLE_777\n" + "data line ".repeat(600);

    let callNum = 0;
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c as Buffer));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            upstreamBodies.push(JSON.parse(raw) as Record<string, unknown>);
            callNum += 1;
            res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
            if (callNum === 1) {
                // Turn 1: model calls real tool + acp_retrieve(m00003) in parallel
                res.end(
                    sse({
                        response: {
                            candidates: [{
                                content: {
                                    role: "model",
                                    parts: [
                                        { functionCall: { id: "real_p0", name: "read_file", args: { path: "x.ts" } } },
                                        { functionCall: { id: "ret_p0", name: "acp_retrieve", args: { ref: "m00007" } } },
                                    ],
                                },
                                finishReason: "STOP",
                            }],
                            usageMetadata: { promptTokenCount: 2500, cachedContentTokenCount: 2000, candidatesTokenCount: 20 },
                        },
                    }),
                );
            } else if (callNum === 2) {
                // Turn 2 Round 1: receives deferred retrieval AND immediately invokes compress -> triggers refreshFolded!
                res.end(
                    sse({
                        response: {
                            candidates: [{
                                content: {
                                    role: "model",
                                    parts: [{
                                        functionCall: {
                                            id: "cmp_p0",
                                            name: "compress",
                                            args: { content: "m00001–m00004 Early\nEarly turn summary capturing the two initial user questions and detailed assistant answers." },
                                        },
                                    }],
                                },
                                finishReason: "STOP",
                            }],
                            usageMetadata: { promptTokenCount: 3000, cachedContentTokenCount: 2000, candidatesTokenCount: 25 },
                        },
                    }),
                );
            } else {
                // Turn 2 Round 2: after refreshFolded
                res.end(
                    sse({
                        response: {
                            candidates: [{
                                content: { role: "model", parts: [{ text: "Saw both summary and SURVIVED_COMPRESS_NEEDLE_777" }] },
                                finishReason: "STOP",
                            }],
                            usageMetadata: { promptTokenCount: 1800, cachedContentTokenCount: 0, candidatesTokenCount: 15 },
                        },
                    }),
                );
            }
        });
    });

    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upPort = (upstream.address() as { port: number }).port;
    const proxy = await startV1Proxy(upPort, {
        ccr: { enabled: true, minToolTokens: 500, previewMode: "structured" },
    });
    const proxyPort = (proxy.address() as { port: number }).port;
    try {
        const turn1Contents = [
            { role: "user", parts: [{ text: makeText("p0-intro-q1", 2000) }] },
            { role: "model", parts: [{ text: makeText("p0-intro-a1", 2000) }] },
            { role: "user", parts: [{ text: makeText("p0-intro-q2", 2000) }] },
            { role: "model", parts: [{ text: makeText("p0-intro-a2", 2000) }] },
            { role: "user", parts: [{ text: "Now run the big command." }] },
            { role: "model", parts: [{ functionCall: { id: "old_c1", name: "run_cmd", args: { cmd: "cat big" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "old_c1", name: "run_cmd", response: { output: hugeToolOutput } } }] },
            { role: "model", parts: [{ text: "I see the placeholder." }] },
            { role: "user", parts: [{ text: "Keep going turn a." }] },
            { role: "model", parts: [{ text: "Continuing turn a." }] },
            { role: "user", parts: [{ text: "Fetch it while reading x.ts." }] },
        ];
        const mkPayload = (contents: unknown[]) => ({
            project: "proj-p0",
            model: MODEL,
            request: {
                sessionId: convId,
                systemInstruction: v1SystemInstruction(convId),
                contents,
            },
        });
        assert.equal((await postV1(proxyPort, upPort, mkPayload(turn1Contents))).status, 200);
        const turn2Contents = [
            ...turn1Contents,
            { role: "model", parts: [{ functionCall: { id: "real_p0", name: "read_file", args: { path: "x.ts" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "real_p0", name: "read_file", response: { content: "x content" } } }] },
        ];
        assert.equal((await postV1(proxyPort, upPort, mkPayload(turn2Contents))).status, 200);
        assert.equal(upstreamBodies.length, 3, "Turn 1 + Turn 2 Round 1 + Turn 2 Round 2 after compress");
        const r2Req = upstreamBodies[2]!.request as { contents: Array<{ role?: string; parts?: GooglePart[] }> };
        const r2Json = JSON.stringify(r2Req.contents);
        assert.ok(
            r2Json.includes("Early turn summary capturing"),
            `Round 2 must have refreshed fold summary; tail=${JSON.stringify(r2Req.contents.slice(-3))}`,
        );
        assert.ok(r2Json.includes("SURVIVED_COMPRESS_NEEDLE_777"), "Round 2 after refreshFolded MUST preserve deferred retrieval content");
        assert.ok(r2Json.includes("[bili · acp_retrieve result]"), "Round 2 must retain deferred retrieval header");
    } finally {
        await closeServer(proxy);
        await closeServer(upstream);
        dropSessionForGc(convId);
    }
});

test("P0 #2 & P1 #5/#7: deferredProxy retry/drop observability, pre-upgrade batchPrune baseline, and reachesTarget floor", () => {
    // 1. P0 #2: retryable 503 preserves deferredProxy; non-retryable 400 drops loudly + queues drop note; TTL drops loudly
    const s = createSession("p0-2-deferred-lifecycle");
    s.pendingRetrievals.push({
        ref: "acp_deferred_c1",
        tokens: 120,
        chars: 480,
        queuedAt: Date.now(),
        ccr: false,
        deferredProxy: true,
        injection: { id: "acp_deferred_c1", role: "user", contentType: "text", text: "retrieved body" },
    });
    dropRetrievals(s, ["acp_deferred_c1"], "upstream HTTP 503");
    assert.equal(snapshotPendingRetrievals(s).length, 1, "retryable 503 must KEEP deferredProxy queued for retry");
    assert.equal(s.stats.retrieveDropped ?? 0, 0, "retryable 503 must not mark as dropped");

    dropRetrievals(s, ["acp_deferred_c1"], "upstream HTTP 400");
    assert.equal(snapshotPendingRetrievals(s).length, 0, "non-retryable 400 must remove deferredProxy");
    assert.equal(s.stats.retrieveDropped, 1, "non-retryable 400 must bump retrieveDropped");
    assert.equal(snapshotRetrievalNotes(s).length, 1, "non-retryable 400 must emit a corrective drop note");

    // TTL expiry on deferredProxy
    s.pendingRetrievals.push({
        ref: "acp_deferred_ttl",
        tokens: 50,
        chars: 200,
        queuedAt: Date.now() - 3_600_000,
        ccr: false,
        deferredProxy: true,
        injection: { id: "acp_deferred_ttl", role: "user", contentType: "text", text: "expired body" },
    });
    pruneExpiredRetrievals(s, Date.now());
    assert.equal(snapshotPendingRetrievals(s).length, 0, "expired deferredProxy must be pruned by TTL");
    assert.equal(s.stats.retrieveDropped, 2, "TTL expiry on deferredProxy must bump retrieveDropped");

    // 2. P1 #5: pre-upgrade batchPrune session (committed entries WITHOUT committedAt) must baseline, NOT mask unrelated seam
    const sUp = createSession("p1-5-preupgrade-bp");
    const p1 = { contents: [{ role: "user", parts: [{ text: "hello" }] }, { role: "model", parts: [{ text: "world" }] }] };
    const p2 = { contents: [{ role: "user", parts: [{ text: "hello" }] }, { role: "model", parts: [{ text: "MUTATED" }] }] };
    // Simulate pre-upgrade session: already has 1 ledger line AND pre-existing batchPrune commits WITHOUT committedAt
    noteForwardedBody(sUp, JSON.stringify(p1), 2, undefined, undefined, p1);
    settleUsageReport(sUp, { total: 100_000, reportedCached: 95_000, output: 100, protocol: "google", upstream: "http://u" });
    sUp.metadata.batchPrune = {
        turnCounter: 10,
        lastCommitTurn: 5,
        commits: 2,
        totalSavedTokens: 4000,
        committed: { old_msg: { kind: "dedup-read", savedTokens: 4000, committedAtTurn: 5 } },
    };
    // Reset lastBatchPruneCommits to simulate loading a pre-upgrade ledger
    delete getCacheLedger(sUp).lastBatchPruneCommits;
    noteForwardedBody(sUp, JSON.stringify(p2), 2, undefined, undefined, p2);
    settleUsageReport(sUp, { total: 100_000, reportedCached: 10_000, output: 100, protocol: "google", upstream: "http://u" });
    const repUp = buildSessionCacheReport(sUp);
    assert.equal(repUp.seam.batchPrune.count, 0, "pre-upgrade committed entry without committedAt must NOT mask an unrelated seam");
    assert.equal(repUp.seam.suspects, 1, "unrelated mid-history rewrite must remain a seam suspect");

    // 3. P1 #7: reachesTarget with tiny savings (<5% of cachedPrefixTokens) is still refused on hot cache
    const tinySnipMsgs: BiliMessage[] = [
        { id: "u0", role: "user", contentType: "text", text: "start" },
        { id: "c1", role: "assistant", contentType: "tool-call", text: "{\"path\":\"a.ts\"}", toolName: "read_file", toolCallId: "c1" },
        { id: "r1", role: "tool", contentType: "tool-result", text: "z".repeat(4800), toolName: "read_file", toolCallId: "c1" },
        ...Array.from({ length: 10 }, (_, k) => ({
            id: `recent_${k}`,
            role: (k % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
            contentType: "text" as const,
            text: `turn ${k}`,
        })),
    ];
    const tinyRes = applyBatchPrunePass(tinySnipMsgs, {
        config: {
            enabled: true,
            snipEnabled: true,
            snipTriggerRatio: 0.72,
            snipTargetRatio: 0.719, // tiny needToShed so 1 small item satisfies reachesTarget
            minSavingsTokens: 500,
            preserveRecentMessages: 4,
            idleColdMinutes: 0,
        },
        ledger: createBatchPruneLedger(),
        foldJustCommitted: false,
        cachedPrefixTokens: 300_000, // 5% floor = 15,000 tok >> ~1,100 tok savings
        modelContextLimit: 500_000,
        currentTokens: 360_100, // 72.02% -> target 359,500 -> needToShed=600, reachesTarget=true!
        refByRawId: { r1: "m00003" },
        contentStore: createContentStore(),
        allowCcrArchive: true,
        countTokens,
    });
    assert.equal(tinyRes.snipCommittedCount, 0, "even when reachesTarget is true, tiny snip <5% of hot prefix must be refused");
    assert.equal(tinyRes.gateReason, "below-min-savings");
});

// ---------------------------------------------------------------------------
// AC-H1: Round 2 continuity judge exempts refreshFolded piggyback batch-prune
//        rewrites positioned BEFORE the fold summary anchor (no false I2)
// ---------------------------------------------------------------------------
test("AC-H1: Round 2 continuity judge exempts refreshFolded piggyback batch-prune rewrites before summary anchor", async () => {
    const convId = "55555555-6666-4777-8888-999999999995";
    const upstreamBodies: Record<string, unknown>[] = [];
    const judgeVerdicts: JudgeVerdict[] = [];
    _setInvariantJudgeForTest(true, (v) => judgeVerdicts.push(v));

    let callNum = 0;
    const fileContentV1 = makeText("pre-anchor-dup-v1", 12_000);
    const fileContentV2 = makeText("pre-anchor-dup-v2", 12_000);

    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
            upstreamBodies.push(parsed);
            callNum += 1;
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            if (callNum === 1) {
                // Fold m00001-m00004 (located BEFORE duplicate read_file calls r1/r2 at m00006-m00009),
                // so refreshFolded piggyback dedup-read rides the single fold cache-break safely after sumIdx.
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: {
                            role: "model",
                            parts: [{
                                functionCall: {
                                    id: "call_cmp_h1",
                                    name: "compress",
                                    args: {
                                        content: "m00001–m00004 Mid analysis\nEarly session analysis reviewed setup context across two exchanges before src/app.ts reads.",
                                    },
                                },
                                thoughtSignature: "sig_cmp_h1",
                            }],
                        },
                        finishReason: "STOP",
                    }],
                    usageMetadata: { promptTokenCount: 18_000, cachedContentTokenCount: 16_000, candidatesTokenCount: 40, totalTokenCount: 18_040 },
                })));
            } else {
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: { role: "model", parts: [{ text: "Compressed with pre-anchor dedup clean." }] },
                        finishReason: "STOP",
                    }],
                    usageMetadata: { promptTokenCount: 12_000, cachedContentTokenCount: 4_000, candidatesTokenCount: 20, totalTokenCount: 12_020 },
                })));
            }
            res.end();
        });
    });

    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upPort = (upstream.address() as { port: number }).port;
    const proxy = await startV1Proxy(upPort, {
        batchPrune: {
            enabled: true,
            dedupReads: true,
            minCooldownTurns: 20,
            minSavingsTokens: 50_000, // defer on Round 1, commit via fold-piggyback in refreshFolded
            preserveRecentMessages: 2,
            snipEnabled: false,
            idleColdMinutes: 0,
        },
        ccr: { enabled: false },
    });
    const proxyPort = (proxy.address() as { port: number }).port;

    try {
        const payload = {
            project: "aicode-consumers",
            requestId: `agent/${convId}`,
            model: MODEL,
            userAgent: "antigravity",
            requestType: "agent",
            request: {
                contents: [
                    { role: "user", parts: [{ text: makeText("mid-question-1", 2000) }] },
                    { role: "model", parts: [{ text: makeText("mid-analysis-1", 2000) }] },
                    { role: "user", parts: [{ text: makeText("mid-question-2", 2000) }] },
                    { role: "model", parts: [{ text: makeText("mid-analysis-2", 2000) }] },
                    { role: "user", parts: [{ text: "inspect src/app.ts twice now" }] },
                    { role: "model", parts: [{ functionCall: { id: "r1", name: "read_file", args: { Path: "src/app.ts" } } }] },
                    { role: "user", parts: [{ functionResponse: { id: "r1", name: "read_file", response: { output: fileContentV1 } } }] },
                    { role: "model", parts: [{ functionCall: { id: "r2", name: "read_file", args: { Path: "src/app.ts" } } }] },
                    { role: "user", parts: [{ functionResponse: { id: "r2", name: "read_file", response: { output: fileContentV2 } } }] },
                    { role: "model", parts: [{ text: makeText("recent-tail-a", 12_000) }] },
                    { role: "user", parts: [{ text: makeText("recent-tail-q", 12_000) }] },
                ],
                systemInstruction: v1SystemInstruction(convId),
                tools: [{ functionDeclarations: [{ name: "read_file", description: "read" }] }],
                generationConfig: { maxOutputTokens: 4096 },
                sessionId: -3750763034362895579,
            },
        };

        const resp = await postV1(proxyPort, upPort, payload);
        assert.equal(resp.status, 200);
        assert.equal(upstreamBodies.length, 2, "must execute Round 1 + Round 2 after compress");

        const r1Inner = upstreamBodies[0]!.request as Record<string, unknown>;
        const r2Inner = upstreamBodies[1]!.request as Record<string, unknown>;
        const r1Json = JSON.stringify(r1Inner.contents);
        const r2Json = JSON.stringify(r2Inner.contents);

        assert.equal(r1Json.includes("[acp-pruned: superseded read"), false, "Round 1 must defer dedup-read");
        const prunedIdx = r2Json.indexOf("[acp-pruned: superseded read");
        const summaryIdx = r2Json.indexOf("[Compressed conversation section]");
        assert.ok(prunedIdx >= 0, "Round 2 must commit dedup-read via fold-piggyback");
        assert.ok(summaryIdx >= 0 && prunedIdx > summaryIdx, "dedup-read piggyback must occur AFTER the fold summary anchor to preserve hot prefix");

        const loopVerdicts = judgeVerdicts.filter((v) => v.lane === "loop");
        assert.equal(loopVerdicts.length, 1, "Round 2 must execute loop continuity judge");
        assert.equal(loopVerdicts[0]!.folded, true, "Round 2 continuity judge must run in folded (I2) regime");
        assert.equal(
            loopVerdicts[0]!.ok,
            true,
            `Round 2 continuity judge must pass on fold-piggyback rewrite, got: ${JSON.stringify(loopVerdicts[0]!.violations)}`,
        );
        for (const v of judgeVerdicts) {
            assert.equal(v.ok, true, `unexpected invariant-judge violation: ${JSON.stringify(v.violations)}`);
        }

        // Pre-anchor I2 exemption & negative control: sanctioned batch-prune rewrite BEFORE sumIdx passes,
        // while omitting sanctionedRewrittenIds on the exact same pair still trips I2!
        const preAnchorR1 = JSON.stringify({
            contents: [
                { role: "user", parts: [{ text: "inspect src/app.ts twice" }] },
                { role: "model", parts: [{ functionCall: { id: "r1", name: "read_file", args: { Path: "src/app.ts" } } }] },
                { role: "user", parts: [{ functionResponse: { id: "r1", name: "read_file", response: { output: fileContentV1 } } }] },
                { role: "model", parts: [{ text: makeText("mid-a", 2000) }] },
                { role: "user", parts: [{ text: makeText("mid-q", 2000) }] },
            ],
        });
        const preAnchorR2 = JSON.stringify({
            contents: [
                { role: "user", parts: [{ text: "inspect src/app.ts twice" }] },
                { role: "model", parts: [{ functionCall: { id: "r1", name: "read_file", args: { Path: "src/app.ts" } } }] },
                { role: "user", parts: [{ functionResponse: { id: "r1", name: "read_file", response: { output: "[acp-pruned: superseded read of src/app.ts]" } } }] },
                { role: "user", parts: [{ text: "[Compressed conversation section]\nSummary of mid-a..mid-q" }] },
            ],
        });
        const posVerdicts: JudgeVerdict[] = [];
        _setInvariantJudgeForTest(true, (v) => posVerdicts.push(v));
        const preAnchorCores = googleToCore(JSON.parse(preAnchorR1) as Parameters<typeof googleToCore>[0]).msgs;
        const preAnchorResultId = preAnchorCores.find((m) => m.contentType === "tool-result" && m.toolCallId === "r1")?.id;
        assert.ok(preAnchorResultId, "preAnchorR1 must project tool-result id for r1");
        maybeJudgeContinuity(preAnchorR1, preAnchorR2, "google", "pos-sanctioned", undefined, undefined, undefined, undefined, new Set([preAnchorResultId]));
        assert.equal(posVerdicts.length, 1);
        assert.equal(posVerdicts[0]!.ok, true, `sanctioned pre-anchor rewrite must pass I2: ${JSON.stringify(posVerdicts[0]!.violations)}`);
        const negVerdicts: JudgeVerdict[] = [];
        _setInvariantJudgeForTest(true, (v) => negVerdicts.push(v));
        maybeJudgeContinuity(preAnchorR1, preAnchorR2, "google", "neg-unsanctioned");
        assert.equal(negVerdicts.length, 1);
        assert.equal(negVerdicts[0]!.ok, false, "without sanctionedRewrittenIds, pre-anchor rewrite must still trip I2");
        assert.ok(negVerdicts[0]!.violations.some((v) => v.kind === "mid-history-rewrite"));
    } finally {
        _setInvariantJudgeForTest(false);
        await closeServer(proxy);
        await closeServer(upstream);
        dropSessionForGc(convId);
    }
});

// ---------------------------------------------------------------------------
// AC-H3 (relay/loop): stale pendingFoldUsage / pendingFoldPrune cleanup across
//        Round 2 failure, non-streaming, and !useRewriter bypass (countTokens intact)
// ---------------------------------------------------------------------------
test("AC-H3 (relay/loop): Round 2 upstream error, non-streaming, and non-rewriter bypass clear stale pendingFold flags while countTokens preserves them", async () => {
    const convId = "66666666-7777-4888-8999-aaaaaaaaaaa6";
    let mode: "fail-r2" | "non-stream" | "bypass" = "fail-r2";
    let callNum = 0;

    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const url = req.url ?? "";
            if (url.includes(":countTokens")) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify(envelope({ totalTokens: 123 })));
                return;
            }
            callNum += 1;
            if (mode === "fail-r2") {
                if (callNum === 1) {
                    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
                    res.write(sse(envelope({
                        candidates: [{
                            index: 0,
                            content: {
                                role: "model",
                                parts: [{
                                    functionCall: {
                                        id: "call_cmp_failr2",
                                        name: "compress",
                                        args: {
                                            content: "m00001–m00004 Early\nSummary of the early discussion turns prior to recent work.",
                                        },
                                    },
                                    thoughtSignature: "sig_failr2",
                                }],
                            },
                            finishReason: "STOP",
                        }],
                        usageMetadata: { promptTokenCount: 8000, candidatesTokenCount: 30, totalTokenCount: 8030 },
                    })));
                    res.end();
                    return;
                }
                // Round 2 fails immediately with 403 (no backoff retries, no recordUsage!)
                res.writeHead(403, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: { code: 403, message: "PERMISSION_DENIED" } }));
                return;
            }
            if (mode === "non-stream") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify(envelope({
                    candidates: [{
                        index: 0,
                        content: { role: "model", parts: [{ text: "non-stream plain reply" }] },
                        finishReason: "STOP",
                    }],
                    usageMetadata: { promptTokenCount: 4000, cachedContentTokenCount: 2000, candidatesTokenCount: 15, totalTokenCount: 4015 },
                })));
                return;
            }
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            res.write(sse(envelope({
                candidates: [{
                    index: 0,
                    content: { role: "model", parts: [{ text: "bypass plain reply" }] },
                    finishReason: "STOP",
                }],
            })));
            res.end();
        });
    });

    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upPort = (upstream.address() as { port: number }).port;
    const proxy = await startV1Proxy(upPort, {
        preserveRecentMessages: 2,
        preserveRecentTokens: 200,
        batchPrune: { enabled: true, dedupReads: true, snipEnabled: false, idleColdMinutes: 0 },
        ccr: { enabled: false },
    });
    const proxyPort = (proxy.address() as { port: number }).port;

    const proxyNoInject = await startV1Proxy(upPort, {
        injectTool: false,
        ccr: { enabled: false },
    });
    const proxyNoInjectPort = (proxyNoInject.address() as { port: number }).port;

    const mkPayload = (id: string) => ({
        project: "aicode-consumers",
        requestId: `agent/${id}`,
        model: MODEL,
        userAgent: "antigravity",
        requestType: "agent",
        request: {
            contents: [
                { role: "user", parts: [{ text: makeText("f-q1", 2000) }] },
                { role: "model", parts: [{ text: makeText("f-a1", 2000) }] },
                { role: "user", parts: [{ text: makeText("f-q2", 2000) }] },
                { role: "model", parts: [{ text: makeText("f-a2", 2000) }] },
                { role: "user", parts: [{ text: makeText("f-recent-q", 1200) }] },
                { role: "model", parts: [{ text: makeText("f-recent-a", 1200) }] },
                { role: "user", parts: [{ text: makeText("f-latest", 1200) }] },
            ],
            systemInstruction: v1SystemInstruction(id),
            tools: [{ functionDeclarations: [{ name: "read_file", description: "read" }] }],
            generationConfig: { maxOutputTokens: 4096 },
            sessionId: -3750763034362895579,
        },
    });

    try {
        // 1. Round 1 compress -> Round 2 fails with 403 -> pendingFoldUsage & pendingFoldPrune must be cleared!
        const r1 = await postV1(proxyPort, upPort, mkPayload(convId));
        assert.equal(r1.status, 200);
        const sess = peekSession(convId);
        assert.ok(sess, "session must exist");
        assert.equal(sess.state.blocks.some((b) => b.active), true, "compress must have committed in Round 1");
        assert.equal(sess.stats.pendingFoldUsage, false, "Round 2 error must clear pendingFoldUsage");
        assert.notEqual(sess.stats.pendingFoldPrune, true, "Round 2 error must clear pendingFoldPrune");

        // 2. countTokens side request must NOT clear legitimate pending fold flags
        sess.stats.pendingFoldUsage = true;
        sess.stats.pendingFoldPrune = true;
        const ctRes = await fetch(`http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upPort}/v1internal:countTokens`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(mkPayload(convId)),
        });
        assert.equal(ctRes.status, 200);
        assert.equal(sess.stats.pendingFoldUsage, true, "countTokens must preserve pendingFoldUsage");
        assert.equal(sess.stats.pendingFoldPrune, true, "countTokens must preserve pendingFoldPrune");

        // 3. Non-streaming :generateContent must clear stale pendingFoldUsage & pendingFoldPrune
        mode = "non-stream";
        const nsRes = await fetch(`http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upPort}/v1internal:generateContent`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(mkPayload(convId)),
        });
        assert.equal(nsRes.status, 200);
        assert.equal(sess.stats.pendingFoldUsage, false, "non-streaming path must clear stale pendingFoldUsage");
        assert.equal(sess.stats.pendingFoldPrune, false, "non-streaming path must clear stale pendingFoldPrune");

        // 4. !useRewriter bypass (injectTool: false) must clear stale pendingFoldUsage & pendingFoldPrune
        mode = "bypass";
        sess.stats.pendingFoldUsage = true;
        sess.stats.pendingFoldPrune = true;
        const bpRes = await postV1(proxyNoInjectPort, upPort, mkPayload(convId));
        assert.equal(bpRes.status, 200);
        assert.equal(sess.stats.pendingFoldUsage, false, "!useRewriter bypass must clear stale pendingFoldUsage");
        assert.equal(sess.stats.pendingFoldPrune, false, "!useRewriter bypass must clear stale pendingFoldPrune");
    } finally {
        await closeServer(proxy);
        await closeServer(proxyNoInject);
        await closeServer(upstream);
        dropSessionForGc(convId);
    }
});

// ---------------------------------------------------------------------------
// AC-R2-6: Loop Round 2 equal-length replacement (9->9) suppresses false
//          [cache-seam], preserves #3023 client baseline across Round 2, and
//          still flags genuine mid-history rewrites inside Round 1's prefix.
// ---------------------------------------------------------------------------
test("AC-R2-6: R1 acp_retrieve -> R2 parallel real+deferred acp_retrieve -> Turn 2 equal-length 9->9 produces 0 seam suspects, keeps #3023 baseline, and catches real mid-history rewrites", async () => {
    const convNormal = "77777777-1111-4222-8333-000000000001";
    const convClientRewrite = "77777777-1111-4222-8333-000000000002";
    const hugeOut1 = "NEEDLE_R1_RETRIEVE_AAA\n" + makeText("stored-out-1", 3_600);
    const hugeOut2 = "NEEDLE_R2_DEFERRED_BBB\n" + makeText("stored-out-2", 3_600);

    const upstreamBodies = new Map<string, Array<Record<string, unknown>>>();
    const callCounter = new Map<string, number>();

    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
            const inner = parsed.request as {
                contents?: Array<{ parts?: Array<{ functionResponse?: { response?: { output?: string } } }> }>;
                systemInstruction?: { parts?: Array<{ text?: string }> };
            };
            const sysText = (inner.systemInstruction?.parts ?? []).map((p) => p.text ?? "").join("\n");
            const conv = sysText.includes(convClientRewrite) ? convClientRewrite : convNormal;
            const list = upstreamBodies.get(conv) ?? [];
            list.push(parsed);
            upstreamBodies.set(conv, list);
            const n = (callCounter.get(conv) ?? 0) + 1;
            callCounter.set(conv, n);

            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            if (n === 1) {
                // Turn 1 Round 1 (7 contents): pure acp_retrieve(ref1) -> triggers in-loop Round 2 (9 contents)
                const ph1 = inner.contents?.[2]?.parts?.[0]?.functionResponse?.response?.output ?? "";
                const ref1 = /#(m\d+)/.exec(ph1)?.[1] ?? "m00003";
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: {
                            role: "model",
                            parts: [{ functionCall: { id: "call_ret_r1", name: "acp_retrieve", args: { ref: ref1 } }, thoughtSignature: "sig_r1" }],
                        },
                        finishReason: "STOP",
                    }],
                    usageMetadata: { promptTokenCount: 100_000, cachedContentTokenCount: 95_000, candidatesTokenCount: 25 },
                })));
            } else if (n === 2) {
                // Turn 1 Round 2 (9 contents): parallel real read_file + deferred acp_retrieve(ref2)
                const ph2 = inner.contents?.[4]?.parts?.[0]?.functionResponse?.response?.output ?? "";
                const ref2 = /#(m\d+)/.exec(ph2)?.[1] ?? "m00005";
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: {
                            role: "model",
                            parts: [
                                { functionCall: { id: "call_ret_r2_def", name: "acp_retrieve", args: { ref: ref2 } }, thoughtSignature: "sig_r2" },
                                { functionCall: { id: "call_real_read", name: "read_file", args: { Path: "src/app.ts" } } },
                            ],
                        },
                        finishReason: "STOP",
                    }],
                    usageMetadata: { promptTokenCount: 120_000, cachedContentTokenCount: 100_000, candidatesTokenCount: 30 },
                })));
            } else {
                // Turn 2 (9 contents -> equal-length 9->9 replacement!) with large unexplained miss (>30% & >8192) so detectSeam runs
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: { role: "model", parts: [{ text: "Turn 2 complete." }] },
                        finishReason: "STOP",
                    }],
                    usageMetadata: { promptTokenCount: 120_000, cachedContentTokenCount: 55_000, candidatesTokenCount: 20 },
                })));
            }
            res.end();
        });
    });

    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upPort = (upstream.address() as { port: number }).port;
    const proxy = await startV1Proxy(upPort, {
        ccr: { enabled: true, minToolTokens: 500, previewMode: "structured" },
    });
    const proxyPort = (proxy.address() as { port: number }).port;

    const makeBase7 = (firstText: string) => [
        { role: "user", parts: [{ text: firstText }] },
        { role: "model", parts: [{ functionCall: { id: "c1", name: "run_command", args: { CommandLine: "cmd1" } } }] },
        { role: "user", parts: [{ functionResponse: { id: "c1", name: "run_command", response: { output: hugeOut1 } } }] },
        { role: "model", parts: [{ functionCall: { id: "c2", name: "run_command", args: { CommandLine: "cmd2" } } }] },
        { role: "user", parts: [{ functionResponse: { id: "c2", name: "run_command", response: { output: hugeOut2 } } }] },
        { role: "model", parts: [{ text: "both commands finished" }] },
        { role: "user", parts: [{ text: "inspect both outputs and read src/app.ts" }] },
    ];
    const mkPayload = (convId: string, contents: unknown[]) => ({
        project: "aicode-consumers",
        requestId: `agent/${convId}`,
        model: MODEL,
        userAgent: "antigravity",
        requestType: "agent",
        request: {
            contents,
            systemInstruction: v1SystemInstruction(convId),
            tools: [{ functionDeclarations: [{ name: "run_command", description: "run" }, { name: "read_file", description: "read" }] }],
            generationConfig: { maxOutputTokens: 4096 },
            sessionId: -3750763034362895579,
        },
    });

    try {
        // --- Case 1: Normal Turn 1 (R1=7 -> R2=9) -> Turn 2 (9->9 equal-length replacement) ---
        const base7 = makeBase7("run two diagnostic commands");
        assert.equal((await postV1(proxyPort, upPort, mkPayload(convNormal, base7))).status, 200);
        const sessNormal = peekSession(convNormal)!;
        assert.ok(sessNormal, "session must exist after Turn 1");
        assert.equal(sessNormal.transient?.settledBody?.endedWithLoopFrames, true, "Round 2 settle must mark endedWithLoopFrames");
        assert.equal(sessNormal.transient?.settledBody?.preLoopMsgs, 7, "Round 2 settle must record preLoopMsgs=7");
        assert.ok(
            sessNormal.transient?.settledInBody ?? sessNormal.transient?.settledBody?.carriedInBody,
            "Round 2 settle must preserve #3023 client inbound baseline for next turn",
        );

        const turn2Normal = [
            ...base7,
            { role: "model", parts: [{ functionCall: { id: "call_real_read", name: "read_file", args: { Path: "src/app.ts" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "call_real_read", name: "read_file", response: { output: "export const ok = true;" } } }] },
        ];
        assert.equal((await postV1(proxyPort, upPort, mkPayload(convNormal, turn2Normal))).status, 200);

        const bodiesNormal = upstreamBodies.get(convNormal) ?? [];
        assert.equal(bodiesNormal.length, 3, "Turn 1 R1 + Turn 1 R2 + Turn 2");
        assert.equal(((bodiesNormal[0]!.request as { contents: unknown[] }).contents).length, 7, "Turn 1 R1 = 7 msgs");
        assert.equal(((bodiesNormal[1]!.request as { contents: unknown[] }).contents).length, 9, "Turn 1 R2 = 9 msgs");
        assert.equal(((bodiesNormal[2]!.request as { contents: unknown[] }).contents).length, 9, "Turn 2 = 9 msgs (equal-length 9->9)");
        assert.ok(JSON.stringify(bodiesNormal[2]!).includes("NEEDLE_R2_DEFERRED_BBB"), "Turn 2 must deliver deferred R2 retrieval");

        const repNormal = buildSessionCacheReport(sessNormal);
        assert.equal(repNormal.seam.suspects, 0, "equal-length 9->9 loop-frame replacement must produce 0 seam suspects");

        // --- Case 2: Client mid-history rewrite right after Turn 1 Round 2 still attributes to #3023 client ---
        const base7Client = makeBase7("original client prompt");
        assert.equal((await postV1(proxyPort, upPort, mkPayload(convClientRewrite, base7Client))).status, 200);
        const turn2ClientMutated = [
            ...makeBase7("CLIENT MUTATED FIRST MESSAGE MID-HISTORY"),
            { role: "model", parts: [{ functionCall: { id: "call_real_read", name: "read_file", args: { Path: "src/app.ts" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "call_real_read", name: "read_file", response: { output: "export const ok = true;" } } }] },
        ];
        assert.equal((await postV1(proxyPort, upPort, mkPayload(convClientRewrite, turn2ClientMutated))).status, 200);
        const sessClient = peekSession(convClientRewrite)!;
        const repClient = buildSessionCacheReport(sessClient);
        assert.equal(repClient.seam.client.count, 1, "Turn 2 client mid-history rewrite after Round 2 must still attribute to #3023 client");
        assert.equal(repClient.seam.suspects, 0, "client-owned rewrite must not increment seamSuspects");

        // --- Case 3: Negative control — genuine proxy-side mid-history rewrite (< preLoopMsgs) STILL triggers seamSuspects > 0 ---
        const sNeg = createSession("lci-r2-neg-mid-break");
        const r1Msgs = Array.from({ length: 7 }, (_, i) => ({
            role: i % 2 === 0 ? "user" : "model",
            parts: [{ text: `prefix-${i}` }],
        }));
        const r2Msgs = [
            ...r1Msgs,
            { role: "model", parts: [{ functionCall: { id: "lp1", name: "acp_retrieve", args: { ref: "m00003" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "lp1", name: "acp_retrieve", response: { output: "retrieved" } } }] },
        ];
        const t2MutatedMsgs = [
            r1Msgs[0]!,
            r1Msgs[1]!,
            { role: "user", parts: [{ text: "PROXY-CORRUPTED-PREFIX-2" }] }, // index 2 < preLoopMsgs (7)
            ...r1Msgs.slice(3),
            { role: "model", parts: [{ functionCall: { id: "real1", name: "read_file", args: { Path: "a.ts" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "real1", name: "read_file", response: { output: "ok" } } }] },
        ];
        const inboundBase = Array.from({ length: 7 }, (_, i) => ({
            id: `in_${i}`,
            role: i % 2 === 0 ? "user" : "assistant",
            contentType: "text",
            text: `prefix-${i}`,
        })) as CoreMessage[];
        const inboundTurn2 = [
            ...inboundBase,
            { id: "in_7", role: "assistant", contentType: "text", text: "real call" },
            { id: "in_8", role: "user", contentType: "text", text: "real result" },
        ] as CoreMessage[];

        await withCacheCapture(sNeg, async () => {
            const p1 = { contents: r1Msgs };
            noteForwardedBody(sNeg, JSON.stringify(p1), 7, undefined, undefined, p1);
            noteInboundMessages(sNeg, inboundBase);
            settleUsageReport(sNeg, { total: 100_000, reportedCached: 95_000, output: 20, protocol: "google", upstream: "http://u" });
            const p2 = { contents: r2Msgs };
            noteForwardedBody(sNeg, JSON.stringify(p2), 9, undefined, undefined, p2);
            settleUsageReport(sNeg, { total: 120_000, reportedCached: 100_000, output: 20, protocol: "google", upstream: "http://u" });
        });
        await withCacheCapture(sNeg, async () => {
            const p3 = { contents: t2MutatedMsgs };
            noteForwardedBody(sNeg, JSON.stringify(p3), 9, undefined, undefined, p3);
            noteInboundMessages(sNeg, inboundTurn2); // client inbound 0..6 unchanged!
            settleUsageReport(sNeg, { total: 120_000, reportedCached: 20_000, output: 20, protocol: "google", upstream: "http://u" });
        });
        const repNeg = buildSessionCacheReport(sNeg);
        assert.equal(repNeg.seam.suspects, 1, "genuine mid-history break inside preLoopMsgs must still trip seamSuspects");
        assert.equal(getCacheLedger(sNeg).seamEvents?.[0]?.msgIndex, 2, "must pinpoint exact mid-history divergence index 2");
    } finally {
        await closeServer(proxy);
        await closeServer(upstream);
        dropSessionForGc(convNormal);
        dropSessionForGc(convClientRewrite);
    }
});

// ---------------------------------------------------------------------------
// AC-R2-3: Google streaming runCompressLoop receives prepared.nudge as lastNudge
//          so postCompressTail lists remaining prepare-time offered ranges
//          (instead of falling back to post-fold zero-growth live recompute)
// ---------------------------------------------------------------------------
test("AC-R2-3: Google streaming loopCtx passes lastNudge: prepared.nudge to postCompressTail", async () => {
    const convId = "77777777-2222-4333-8444-000000000003";
    const upstreamBodies: Array<Record<string, unknown>> = [];
    let callNum = 0;

    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
            upstreamBodies.push(parsed);
            callNum += 1;
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            if (callNum === 1) {
                // Turn 1 Round 1: compress middle m00004-m00005 so Turn 2's offer has TWO separate ranges (m00001-m00003 and m00006-m00008).
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: {
                            role: "model",
                            parts: [{
                                functionCall: {
                                    id: "call_cmp_mid",
                                    name: "compress",
                                    args: {
                                        content: "m00004–m00005 Mid split\nMiddle discussion summarized to split early and late ranges.",
                                    },
                                },
                                thoughtSignature: "sig_mid",
                            }],
                        },
                        finishReason: "STOP",
                    }],
                    usageMetadata: { promptTokenCount: 400_000, cachedContentTokenCount: 350_000, candidatesTokenCount: 25 },
                })));
            } else if (callNum === 2) {
                res.write(sse(envelope({
                    candidates: [{ index: 0, content: { role: "model", parts: [{ text: "turn 1 done" }] }, finishReason: "STOP" }],
                    usageMetadata: { promptTokenCount: 390_000, cachedContentTokenCount: 200_000, candidatesTokenCount: 15 },
                })));
            } else if (callNum === 3) {
                // Turn 2 Round 1: compress ONLY the first offered range (m00001-m00003), leaving the second range (m00006-m00008) in prepared.nudge.
                res.write(sse(envelope({
                    candidates: [{
                        index: 0,
                        content: {
                            role: "model",
                            parts: [{
                                functionCall: {
                                    id: "call_cmp_first_half",
                                    name: "compress",
                                    args: {
                                        content: "m00001–m00003 First half\nCondensed summary of the first three messages before later work.",
                                    },
                                },
                                thoughtSignature: "sig_first_half",
                            }],
                        },
                        finishReason: "STOP",
                    }],
                    usageMetadata: { promptTokenCount: 420_000, cachedContentTokenCount: 380_000, candidatesTokenCount: 30 },
                })));
            } else {
                res.write(sse(envelope({
                    candidates: [{ index: 0, content: { role: "model", parts: [{ text: "done after partial fold" }] }, finishReason: "STOP" }],
                    usageMetadata: { promptTokenCount: 410_000, cachedContentTokenCount: 200_000, candidatesTokenCount: 15 },
                })));
            }
            res.end();
        });
    });

    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upPort = (upstream.address() as { port: number }).port;
    const proxy = await startV1Proxy(upPort, {
        injectNudge: true,
        postComPressTail: true,
        preserveRecentMessages: 2,
        preserveRecentTokens: 200,
        ccr: { enabled: false },
    });
    const proxyPort = (proxy.address() as { port: number }).port;

    const mkContents = (count: number) =>
        Array.from({ length: count }, (_, i) => ({
            role: i % 2 === 0 ? "user" : "model",
            parts: [{ text: makeText(`turn-${i}`, 3_000) }],
        }));

    const mkPayload = (contents: unknown[]) => ({
        project: "aicode-consumers",
        requestId: `agent/${convId}`,
        model: MODEL,
        userAgent: "antigravity",
        requestType: "agent",
        request: {
            contents,
            systemInstruction: v1SystemInstruction(convId),
            tools: [{ functionDeclarations: [{ name: "read_file", description: "read" }] }],
            generationConfig: { maxOutputTokens: 4096 },
            sessionId: -3750763034362895579,
        },
    });

    try {
        // Turn 1: create middle block b1 covering m00004-m00005.
        assert.equal((await postV1(proxyPort, upPort, mkPayload(mkContents(11)))).status, 200);
        const sess = peekSession(convId)!;
        assert.ok(sess && sess.state.blocks.some((b) => b.active), "Turn 1 must create active middle block");
        sess.state.nudge.baselineTokens = 200_000;
        sess.state.nudge.lastNudgeShownTokens = 0;

        // Turn 2: fires T1 nudge offering [m00001-m00003] and [m00006-m00009]; model compresses only m00001-m00003.
        assert.equal((await postV1(proxyPort, upPort, mkPayload(mkContents(11)))).status, 200);
        assert.equal(upstreamBodies.length, 4, "Turn 1 (2 rounds) + Turn 2 (2 rounds)");
        const r2Contents = (upstreamBodies[3]!.request as { contents: Array<{ role?: string; parts?: GooglePart[] }> }).contents;
        const compressReceipt = r2Contents
            .flatMap((c) => c.parts ?? [])
            .map((p) => (p.functionResponse?.response as { result?: string; output?: string } | undefined))
            .filter(Boolean)
            .map((r) => String(r?.result ?? r?.output ?? ""))
            .join("\n");
        assert.ok(compressReceipt.includes("[Compressed m00001"), `expected compress success receipt, got: ${compressReceipt}`);
        // Without loopCtx.lastNudge, postCompressTail falls back to live processTurn which sees zero growth
        // post-fold (baselineTokens just reset) and wrongly claims "No more compressible ranges remain"!
        assert.ok(
            compressReceipt.includes("Current compressible ranges (use these refs exactly as listed):") && compressReceipt.includes("m00007–m00009"),
            `compress receipt must advertise remaining prepare-time range m00007–m00009 via loopCtx.lastNudge, got: ${compressReceipt}`,
        );
    } finally {
        await closeServer(proxy);
        await closeServer(upstream);
        dropSessionForGc(convId);
    }
});

// ---------------------------------------------------------------------------
// AC-R3-H1: refreshFolded fold-piggyback matrix across dedup-read,
//           purge-error-input (with & without wire id), and shed-old-media
// ---------------------------------------------------------------------------
test("AC-R3-H1: refreshFolded fold-piggyback matrix across dedup-read, purge-error-input (with & without wire id), and shed-old-media passes Round 2 continuity judge", async () => {
    const makeSmallPngBase64 = (width: number, height: number, totalBytes = 16 * 1024): string => {
        const buf = Buffer.alloc(Math.max(32, totalBytes));
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
        buf.writeUInt32BE(13, 8);
        buf.write("IHDR", 12, "ascii");
        buf.writeUInt32BE(width, 16);
        buf.writeUInt32BE(height, 20);
        return buf.toString("base64");
    };

    const pngB64 = makeSmallPngBase64(640, 480, 16 * 1024);
    const introFoldContents = [
        { role: "user", parts: [{ text: makeText("intro-question-1", 2_000) }] },
        { role: "model", parts: [{ text: makeText("intro-analysis-1", 2_000) }] },
        { role: "user", parts: [{ text: makeText("intro-question-2", 2_000) }] },
        { role: "model", parts: [{ text: makeText("intro-analysis-2", 2_000) }] },
    ];
    const recentTailContents = [
        { role: "model", parts: [{ text: makeText("recent-tail-a", 12_000) }] },
        { role: "user", parts: [{ text: makeText("recent-tail-q", 12_000) }] },
    ];

    const arms: Array<{
        name: string;
        convId: string;
        expectedKind: "dedup-read" | "purge-error-input" | "shed-old-media";
        expectedStubMarker: string;
        prefixContents: Array<Record<string, unknown>>;
        tools: Array<Record<string, unknown>>;
    }> = [
        {
            name: "dedup-read",
            convId: "a1111111-2222-4333-8444-555555555501",
            expectedKind: "dedup-read",
            expectedStubMarker: "[acp-pruned: superseded read",
            prefixContents: [
                { role: "user", parts: [{ text: "inspect src/matrix.ts twice" }] },
                { role: "model", parts: [{ functionCall: { id: "dr1", name: "read_file", args: { Path: "src/matrix.ts" } } }] },
                { role: "user", parts: [{ functionResponse: { id: "dr1", name: "read_file", response: { output: makeText("matrix-v1", 12_000) } } }] },
                { role: "model", parts: [{ functionCall: { id: "dr2", name: "read_file", args: { Path: "src/matrix.ts" } } }] },
                { role: "user", parts: [{ functionResponse: { id: "dr2", name: "read_file", response: { output: makeText("matrix-v2", 12_000) } } }] },
            ],
            tools: [{ functionDeclarations: [{ name: "read_file", description: "read" }] }],
        },
        {
            name: "purge-error-input (with wire id)",
            convId: "a1111111-2222-4333-8444-555555555502",
            expectedKind: "purge-error-input",
            expectedStubMarker: "[acp-pruned: oversized input field",
            prefixContents: [
                { role: "user", parts: [{ text: "write src/broken-id.ts" }] },
                {
                    role: "model",
                    parts: [{
                        functionCall: {
                            id: "err_w_id",
                            name: "write_file",
                            args: { Path: "src/broken-id.ts", Content: makeText("oversized-failed-write-id", 12_000) },
                        },
                    }],
                },
                {
                    role: "user",
                    parts: [{
                        functionResponse: {
                            id: "err_w_id",
                            name: "write_file",
                            response: { error: "Permission denied: EACCES writing src/broken-id.ts" },
                        },
                    }],
                },
                { role: "model", parts: [{ text: "noted failed write with wire id" }] },
                { role: "user", parts: [{ text: "continue analysis after error" }] },
            ],
            tools: [{ functionDeclarations: [{ name: "write_file", description: "write" }] }],
        },
        {
            name: "purge-error-input (without wire id)",
            convId: "a1111111-2222-4333-8444-555555555503",
            expectedKind: "purge-error-input",
            expectedStubMarker: "[acp-pruned: oversized input field",
            prefixContents: [
                { role: "user", parts: [{ text: "write src/broken-noid.ts" }] },
                {
                    role: "model",
                    parts: [{
                        functionCall: {
                            name: "write_file",
                            args: { Path: "src/broken-noid.ts", Content: makeText("oversized-failed-write-noid", 12_000) },
                        },
                    }],
                },
                {
                    role: "user",
                    parts: [{
                        functionResponse: {
                            name: "write_file",
                            response: { error: "Permission denied: EACCES writing src/broken-noid.ts" },
                        },
                    }],
                },
                { role: "model", parts: [{ text: "noted failed write without wire id" }] },
                { role: "user", parts: [{ text: "continue analysis after no-id error" }] },
            ],
            tools: [{ functionDeclarations: [{ name: "write_file", description: "write" }] }],
        },
        {
            name: "shed-old-media",
            convId: "a1111111-2222-4333-8444-555555555504",
            expectedKind: "shed-old-media",
            expectedStubMarker: "[acp-pruned: aged image",
            prefixContents: [
                {
                    role: "user",
                    parts: [
                        { text: "inspect earlier screenshot" },
                        { inlineData: { mimeType: "image/png", data: pngB64 } },
                    ],
                },
                { role: "model", parts: [{ text: "reviewed screenshot details" }] },
                { role: "user", parts: [{ text: "follow up turn 1" }] },
                { role: "model", parts: [{ text: "reply turn 1" }] },
                { role: "user", parts: [{ text: "follow up turn 2" }] },
            ],
            tools: [{ functionDeclarations: [{ name: "read_file", description: "read" }] }],
        },
    ];

    for (const arm of arms) {
        const upstreamBodies: Record<string, unknown>[] = [];
        const judgeVerdicts: JudgeVerdict[] = [];
        _setInvariantJudgeForTest(true, (v) => judgeVerdicts.push(v));

        let callNum = 0;
        const upstream = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on("data", (c: Buffer) => chunks.push(c));
            req.on("end", () => {
                const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
                upstreamBodies.push(parsed);
                callNum += 1;
                res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
                if (callNum === 1) {
                    // Fold m00001–m00004 (strictly BEFORE the candidate at m00005..m00009 so piggyback rides the fold safely)
                    res.write(sse(envelope({
                        candidates: [{
                            index: 0,
                            content: {
                                role: "model",
                                parts: [{
                                    functionCall: {
                                        id: `call_cmp_${arm.expectedKind}`,
                                        name: "compress",
                                        args: {
                                            content: `m00001–m00004 Early analysis (${arm.name})\nSummarized early-session analysis across two exchanges before subsequent tool work.`,
                                        },
                                    },
                                    thoughtSignature: `sig_cmp_${arm.expectedKind}`,
                                }],
                            },
                            finishReason: "STOP",
                        }],
                        usageMetadata: { promptTokenCount: 18_000, cachedContentTokenCount: 16_000, candidatesTokenCount: 40, totalTokenCount: 18_040 },
                    })));
                } else {
                    res.write(sse(envelope({
                        candidates: [{
                            index: 0,
                            content: { role: "model", parts: [{ text: `Completed ${arm.name}.` }] },
                            finishReason: "STOP",
                        }],
                        usageMetadata: { promptTokenCount: 12_000, cachedContentTokenCount: 4_000, candidatesTokenCount: 20, totalTokenCount: 12_020 },
                    })));
                }
                res.end();
            });
        });

        await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
        const upPort = (upstream.address() as { port: number }).port;
        const proxy = await startV1Proxy(upPort, {
            batchPrune: {
                enabled: true,
                dedupReads: arm.expectedKind === "dedup-read",
                purgeErrorInputs: arm.expectedKind === "purge-error-input",
                shedOldMedia: arm.expectedKind === "shed-old-media",
                errorMinAgeTurns: 2,
                errorInputMinChars: 500,
                keepRecentMediaTurns: 2,
                minCooldownTurns: 20,
                minSavingsTokens: 50_000, // defer on Round 1; commit via fold-piggyback in refreshFolded
                preserveRecentMessages: 2,
                snipEnabled: false,
                idleColdMinutes: 0,
            },
            ccr: { enabled: false },
        });
        const proxyPort = (proxy.address() as { port: number }).port;

        try {
            const payload = {
                project: "aicode-consumers",
                requestId: `agent/${arm.convId}`,
                model: MODEL,
                userAgent: "antigravity",
                requestType: "agent",
                request: {
                    contents: [...introFoldContents, ...arm.prefixContents, ...recentTailContents],
                    systemInstruction: v1SystemInstruction(arm.convId),
                    tools: arm.tools,
                    generationConfig: { maxOutputTokens: 4096 },
                    sessionId: -3750763034362895579,
                },
            };

            const resp = await postV1(proxyPort, upPort, payload);
            assert.equal(resp.status, 200, `${arm.name}: expected HTTP 200`);
            assert.equal(upstreamBodies.length, 2, `${arm.name}: must run Round 1 + Round 2`);

            const r1Inner = upstreamBodies[0]!.request as Record<string, unknown>;
            const r2Inner = upstreamBodies[1]!.request as Record<string, unknown>;
            const r1Json = JSON.stringify(r1Inner.contents);
            const r2Json = JSON.stringify(r2Inner.contents);

            assert.equal(r1Json.includes(arm.expectedStubMarker), false, `${arm.name}: Round 1 must defer rewrite while hot`);
            const prunedIdx = r2Json.indexOf(arm.expectedStubMarker);
            const summaryIdx = r2Json.indexOf("[Compressed conversation section]");
            assert.ok(prunedIdx >= 0, `${arm.name}: Round 2 refreshFolded must commit ${arm.expectedKind} via fold-piggyback`);
            assert.ok(summaryIdx >= 0 && prunedIdx > summaryIdx, `${arm.name}: piggyback rewrite must occur AFTER fold summary anchor to preserve hot prefix`);

            const bpMeta = peekSession(arm.convId)?.metadata.batchPrune as { commits?: number; committed?: Record<string, { kind?: string }> } | undefined;
            assert.equal(bpMeta?.commits, 1, `${arm.name}: batchPrune ledger must record 1 commit`);
            assert.ok(
                Object.values(bpMeta?.committed ?? {}).some((e) => e.kind === arm.expectedKind),
                `${arm.name}: committed entry must have kind=${arm.expectedKind}`,
            );

            const loopVerdicts = judgeVerdicts.filter((v) => v.lane === "loop");
            assert.equal(loopVerdicts.length, 1, `${arm.name}: Round 2 must run loop continuity judge`);
            assert.equal(loopVerdicts[0]!.folded, true, `${arm.name}: loop judge must run in folded (I2) regime`);
            assert.equal(
                loopVerdicts[0]!.ok,
                true,
                `${arm.name}: Round 2 continuity judge must pass on piggyback ${arm.expectedKind}, got: ${JSON.stringify(loopVerdicts[0]!.violations)}`,
            );
            for (const v of judgeVerdicts) {
                assert.equal(v.ok, true, `${arm.name}: unexpected invariant-judge violation: ${JSON.stringify(v.violations)}`);
            }
        } finally {
            _setInvariantJudgeForTest(false);
            await closeServer(proxy);
            await closeServer(upstream);
            dropSessionForGc(arm.convId);
        }
    }
});
