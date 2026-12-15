import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
    createCore,
    createInitialState,
    defaultConfig,
    assignRefs,
    emptyRefMap,
    type CompressionBlock,
    type CoreMessage,
} from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import {
    ANTIGRAVITY_INGEST_EXCLUDE_TOOLS,
    IngestCleanLruCache,
    buildRawQuickKey,
    isStep3GainWorthwhile,
    shouldSkipStep3Cleaning,
} from "../src/ingest-clean-cache.ts";
import { applyLiveZoneIngestClean, createIngestCleanLedger } from "../src/ingest-clean.ts";
import {
    METADATA_EXPECTED_REBASE,
    positionalFingerprint,
    positionalFingerprintWorkCount,
    reconcileFoldCoverage,
    resetPositionalFingerprintWork,
} from "../src/fold-reconcile.ts";
import { readThoughtSignature, truncateV1ContentsForBudget } from "../src/v1internal.ts";
import { pipeGoogleWithTagStrip } from "../src/server/relay-google-wire.ts";
import { createV1EgressHelpers } from "../src/server/relay-egress.ts";
import { createGoogleAdapter } from "../src/loop/adapter-google.ts";
import { runCompressLoop } from "../src/loop/core.ts";
import {
    _setInvariantJudgeForTest,
    judgeInboundOutbound,
    maybeJudgeContinuity,
    type JudgeVerdict,
} from "../src/invariant-judge.ts";
import { neutralTurns } from "../src/affinity-neutral.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import {
    LazyBlockContents,
    _resetSessionsForTest,
    getSession,
    isDroppedMetadata,
    peekSession,
    recordV1CheckpointWitness,
    type Session,
} from "../src/session.ts";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { rmrf } from "./tmp-rm.ts";

// ─── 1. ingest-clean-cache & ingest-clean ──────────────────────────────────

test("2C-1: ANTIGRAVITY_INGEST_EXCLUDE_TOOLS covers new Antigravity tools and preserves outputs while still redacting secrets", () => {
    const requiredNew = [
        "read_slices", "quick_outline", "inspect", "trace",
        "view_file_outline", "view_code_item", "list_dir",
        "update_steps", "update_focus", "manage_task", "manage_subagents",
        "invoke_subagent", "send_message", "ask_question", "notify_user",
        "enter_plan_mode", "exit_plan_mode", "explorer_ask_card", "explorer_show_files_inline",
    ];
    for (const tool of requiredNew) {
        assert.ok(ANTIGRAVITY_INGEST_EXCLUDE_TOOLS.includes(tool), `missing excluded tool: ${tool}`);
    }

    const noisy = "const dup = 1;\r\n".repeat(45) + "\r\n\r\n\r\n\r\n" + "p".repeat(1200);
    for (const toolName of ["mcp_agyrs_agyrs_read_slices", "mcp_agyrs_agyrs_quick_outline", "update_steps", "mcp_win-explorer_explorer_ask_card"]) {
        const msg: BiliMessage = { id: `m_${toolName}`, role: "tool", contentType: "tool-result", toolName, text: noisy };
        const res = applyLiveZoneIngestClean([msg], { config: { enabled: true, redactSecrets: true } });
        assert.equal(res.cleanedCount, 0, `${toolName} must skip noise cleaning`);
        assert.equal(res.messages[0]!.text, noisy);
    }

    const fakeAws = "AKIA" + "IOSFODNN7EXAMPLE";
    const secretMsg: BiliMessage = {
        id: "m_sec_slices",
        role: "tool",
        contentType: "tool-result",
        toolName: "mcp_agyrs_agyrs_read_slices",
        text: `key=${fakeAws}\r\n${noisy}`,
    };
    const secRes = applyLiveZoneIngestClean([secretMsg], { config: { enabled: true, redactSecrets: true } });
    assert.equal(secRes.cleanedCount, 1);
    assert.equal(secRes.redactedCount, 1);
    assert.ok(!secRes.messages[0]!.text!.includes("IOSFODNN7EXAMPLE"));
    assert.ok(secRes.messages[0]!.text!.includes("const dup = 1;\r\nconst dup = 1;\r\n"));
});

test("2C-1: shouldSkipStep3Cleaning, isStep3GainWorthwhile, multi-CR \\r+\\n normalization, LRU cache, and seenIds gating", () => {
    // shouldSkipStep3Cleaning
    const gitDiff = "diff --git a/a.ts b/a.ts\n@@ -1,20 +1,20 @@\n" + " unchanged context line padding\n".repeat(50);
    const hunkOnly = "@@ -10,5 +10,5 @@\n" + " context\n".repeat(20);
    const validJsonObj = JSON.stringify({ rows: Array.from({ length: 60 }, () => ({ x: 1, y: "same" })) }, null, 2);
    const validJsonArr = JSON.stringify(Array.from({ length: 60 }, () => ({ k: "v" })), null, 2);
    const invalidJson = "{ not valid json\n" + "same line\n".repeat(20) + "}";
    assert.equal(shouldSkipStep3Cleaning(gitDiff), true);
    assert.equal(shouldSkipStep3Cleaning(hunkOnly), true);
    assert.equal(shouldSkipStep3Cleaning(validJsonObj), true);
    assert.equal(shouldSkipStep3Cleaning(validJsonArr), true);
    assert.equal(shouldSkipStep3Cleaning(invalidJson), false);
    assert.equal(shouldSkipStep3Cleaning("plain log output\n"), false);

    // Integration: git diff & valid JSON are not corrupted by Step 3 repeat folding
    const diffMsg: BiliMessage = { id: "m_diff", role: "tool", contentType: "tool-result", toolName: "run_command", text: gitDiff };
    const jsonMsg: BiliMessage = { id: "m_json", role: "tool", contentType: "tool-result", toolName: "run_command", text: validJsonObj };
    const skipRes = applyLiveZoneIngestClean([diffMsg, jsonMsg], { config: { enabled: true } });
    assert.equal(skipRes.cleanedCount, 0);
    assert.equal(skipRes.messages[0]!.text, gitDiff);
    assert.equal(skipRes.messages[1]!.text, validJsonObj);

    // isStep3GainWorthwhile
    assert.equal(isStep3GainWorthwhile(1000, 1020), false, "inflation rejected");
    assert.equal(isStep3GainWorthwhile(1000, 937), false, "<64 chars saved rejected");
    assert.equal(isStep3GainWorthwhile(3000, 2930), false, "cleanedLen >= 0.97*rawLen rejected");
    assert.equal(isStep3GainWorthwhile(1000, 936), true, "64 saved and <0.97 accepted");
    assert.equal(isStep3GainWorthwhile(3000, 2900), true, "100 saved and <0.97 accepted");

    // Step 3 inflation prevention alongside ANSI strip + pwsh multi-CR \r\r\n
    const pwshOut =
        "\x1b[33m" + "a".repeat(250) + "\x1b[0m\r\r\n" +
        "}\r\r\n".repeat(5) +
        "done " + "x".repeat(1200);
    const pwshMsg: BiliMessage = { id: "m_pwsh", role: "tool", contentType: "tool-result", toolName: "run_command", text: pwshOut };
    const pwshRes = applyLiveZoneIngestClean([pwshMsg], {
        config: { enabled: true, minSavedChars: 10, minSavedRatio: 0.005 },
    });
    assert.equal(pwshRes.cleanedCount, 1);
    assert.ok(!pwshRes.messages[0]!.text!.includes("\r"), "multi-CR \\r+\\n must normalize to LF");
    assert.ok(!pwshRes.messages[0]!.text!.includes("[repeated"), "short repeated '}' lines must NOT inflate via Step 3");
    assert.ok(pwshRes.messages[0]!.text!.includes("}\n}\n}\n}\n}"));

    // LRU bounded eviction + defensive clone + collision resistance on middle edit
    const lru = new IngestCleanLruCache<{ text: string }>((v) => ({ ...v }), 2);
    const k1 = buildRawQuickKey("A".repeat(4000) + "MID_1" + "B".repeat(4000));
    const k2 = buildRawQuickKey("A".repeat(4000) + "MID_2" + "B".repeat(4000));
    assert.notEqual(k1, k2, "middle single-char diff must yield distinct rawQuickKey");
    lru.set(k1, "r1", { text: "v1" });
    lru.set(k2, "r1", { text: "v2" });
    const hit1 = lru.get(k1, "r1")!;
    assert.equal(hit1.text, "v1");
    hit1.text = "MUTATED";
    assert.equal(lru.get(k1, "r1")?.text, "v1", "returned clone must isolate cached value");
    const k3 = buildRawQuickKey("C".repeat(5000));
    lru.set(k3, "r1", { text: "v3" }); // evicts k2 (LRU), keeps k1 (MRU)
    assert.equal(lru.size, 2);
    assert.equal(lru.get(k2, "r1"), undefined);
    assert.equal(lru.get(k1, "r1")?.text, "v1");

    // seenIds only registers eligible tool messages (never user/assistant/synthetic)
    const userMsg: BiliMessage = { id: "u_1", role: "user", contentType: "text", text: "hello" };
    const asstMsg: BiliMessage = { id: "a_1", role: "assistant", contentType: "text", text: "hi" };
    const synthMsg: BiliMessage = { id: "acp_summary_b1", role: "tool", contentType: "text", text: "sum", summaryOfBlockId: "b1" };
    const realTool: BiliMessage = { id: "t_1", role: "tool", contentType: "tool-result", toolName: "run_command", text: "ok" };
    const seenRes = applyLiveZoneIngestClean([userMsg, asstMsg, synthMsg, realTool], {
        config: { enabled: true },
        ledger: createIngestCleanLedger(),
    });
    assert.deepEqual(seenRes.ledger.seenIds, ["t_1"]);
});

// ─── 2. fold-reconcile fast path unlocked with expected rebases ────────────

test("2C-2: fold-reconcile fast path stays active when foldExpectedRebase has retired image-offload entries", () => {
    const mk = (id: string, role: string, text: string): CoreMessage => ({ id, role, contentType: "text", text } as CoreMessage);
    const turn1: CoreMessage[] = Array.from({ length: 14 }, (_, i) => mk(`m${i}`, i % 2 === 0 ? "user" : "assistant", `msg-${i}`));
    const session = {
        id: "s-expected-fast",
        state: {
            blocks: [{
                active: true,
                blockId: "b1",
                effectiveMessageIds: ["m0", "m1", "img_retired_1"],
                directMessageIds: ["m0", "m1", "img_retired_1"],
            }],
            messageRefs: { byRaw: {}, byRef: {} },
        },
        metadata: {
            [METADATA_EXPECTED_REBASE]: { img_retired_1: "image-offload" },
        } as Record<string, unknown>,
    } as unknown as Session;

    // Turn 1: full pass seeds metadata (excluding img_retired_1 from foldAbsentCovered and cov.t)
    const r1 = reconcileFoldCoverage(session, turn1, { mode: "repair", sessionId: "s-expected-fast", log: () => {} });
    assert.equal(r1.kind, "resend");
    assert.equal(r1.expectedRetired, 1);
    assert.equal(session.metadata.foldCleanPass, true);
    assert.equal(session.metadata.foldAbsentCovered, undefined);
    const covBefore = session.metadata.foldCoverageByBlock;

    // Turn 2: append 2 messages -> MUST take fast path (fingerprintWork === 2) despite expectedSize === 1
    const turn2 = [...turn1, mk("n0", "user", "new 0"), mk("n1", "assistant", "new 1")];
    resetPositionalFingerprintWork();
    const r2 = reconcileFoldCoverage(session, turn2, { mode: "repair", sessionId: "s-expected-fast", log: () => {} });
    const work2 = positionalFingerprintWorkCount();
    assert.equal(r2.kind, "resend");
    assert.equal(r2.expectedRetired, 1);
    assert.equal(work2, 2, "fast path must fingerprint ONLY the 2 appended messages even with expectedSize > 0");
    assert.strictEqual(session.metadata.foldCoverageByBlock, covBefore, "fast path preserves coverage reference");

    // Turn 3: 1:1 replacement of an expected entry inside oldOrder still stays on fast path
    session.metadata[METADATA_EXPECTED_REBASE] = { img_retired_1: "image-offload", m5: "image-offload" };
    const turn3 = [...turn2];
    turn3[5] = mk("m5_offloaded_text", "assistant", "image offloaded to disk");
    turn3.push(mk("n2", "user", "new 2"));
    // Keep cov.t aligned for m5 (m5 is not in b1.effectiveMessageIds, so cov stays valid)
    resetPositionalFingerprintWork();
    const r3 = reconcileFoldCoverage(session, turn3, { mode: "repair", sessionId: "s-expected-fast", log: () => {} });
    const work3 = positionalFingerprintWorkCount();
    assert.equal(r3.kind, "resend");
    assert.equal(r3.expectedRetired, 2);
    assert.equal(work3, 2, "only the 1 swapped expected slot + 1 appended message are fingerprinted");
    assert.equal((session.metadata.foldAnchorOrder as string[])[5], "m5_offloaded_text");
    assert.equal((session.metadata.foldPositions as { canon: string[] }).canon[5], positionalFingerprint(turn3[5]!));
});

// ─── 3. v1internal SSE direct passthrough & tag-echo in-place rewrite ──────

test("2C-3: v1Active && !useRewriter preserves upstream traceId/metadata verbatim on clean frames and in-place on tag strip", async () => {
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            res.write(
                `data: ${JSON.stringify({
                    response: { candidates: [{ index: 0, content: { role: "model", parts: [{ text: "Clean hello " }] } }] },
                    traceId: "trace-keep-777",
                    metadata: { customKey: "upstream-meta" },
                })}\n\n`,
            );
            res.write(
                `data: ${JSON.stringify({
                    response: {
                        candidates: [{
                            index: 0,
                            content: {
                                role: "model",
                                parts: [
                                    { text: 'Echo <acp tokens="12">m00001</acp> stripped' },
                                    { text: 'Signed <acp tokens="5">m00002</acp> kept', thought_signature: "snake_sig_1" },
                                ],
                            },
                            finishReason: "STOP",
                        }],
                    },
                    traceId: "trace-strip-888",
                    metadata: { customKey: "strip-meta" },
                })}\n\n`,
            );
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upPort = (upstream.address() as { port: number }).port;

    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upPort}`]: { models: { "gemini-4-neon": { context: 200_000 } } } },
        modelContextLimit: 200_000,
        kernelConfig: defaultConfig(200_000),
        compress: { injectTool: false, injectNudge: false }, // !useRewriter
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

    try {
        const reqBody = {
            project: "proj-1",
            requestId: "req-1",
            model: "gemini-4-neon",
            requestType: "agent",
            request: {
                systemInstruction: { parts: [{ text: "Conversation ID: 12345678-1234-4123-8123-123456789abc" }] },
                contents: [{ role: "user", parts: [{ text: "say hi" }] }],
                tools: [{ functionDeclarations: [{ name: "read_file", description: "read" }] }],
            },
        };
        const resp = await fetch(
            `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upPort}/v1internal:streamGenerateContent?alt=sse`,
            { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(reqBody) },
        );
        assert.equal(resp.status, 200);
        const rawText = await resp.text();
        const frames = rawText
            .split("\n\n")
            .map((f) => f.trim())
            .filter((f) => f.startsWith("data:"))
            .map((f) => JSON.parse(f.slice(5).trim()) as Record<string, unknown>);
        assert.equal(frames.length, 2);
        assert.equal(frames[0]!.traceId, "trace-keep-777", "clean frame keeps original traceId verbatim");
        assert.deepEqual(frames[0]!.metadata, { customKey: "upstream-meta" });
        assert.equal(frames[1]!.traceId, "trace-strip-888", "tag-stripped frame keeps original traceId in place");
        assert.deepEqual(frames[1]!.metadata, { customKey: "strip-meta" });
        const parts = (((frames[1]!.response as Record<string, unknown>).candidates as Array<{ content: { parts: Array<{ text: string }> } }>)[0]!.content.parts);
        assert.equal(parts[0]!.text, "Echo  stripped", "unsigned <acp> tag stripped in place");
        assert.equal(parts[1]!.text, 'Signed <acp tokens="5">m00002</acp> kept', "snake_case thought_signature part left untouched");
    } finally {
        proxy.close();
        upstream.close();
    }
});

// ─── 4. Round 2+ serialization reuse & v1Wrap ──────────────────────────────

test("2C-4: createV1EgressHelpers wireTransform & v1Wrap reuse single serialization without re-stringifying inner", () => {
    let stringifyHits = 0;
    const inner: Record<string, unknown> = {
        contents: [{
            role: "user",
            parts: [{
                text: "hello",
                toJSON() {
                    stringifyHits++;
                    return { text: "hello" };
                },
            }],
        }],
    };
    const meta = { project: "p1", model: "gemini-4-neon", requestType: "agent" };
    const helpers = createV1EgressHelpers({
        v1Active: true,
        v1Meta: meta,
        v1CountTokensEgress: false,
        isCountTokensReq: false,
        mySendSeq: 1,
        getPrepared: () => null,
    });
    const out: { wireBodyStr?: string; innerBodyStr?: string } = {};
    const wrapped = helpers.wireTransform!(inner, undefined, false, out);
    assert.equal(stringifyHits, 1, "inner payload must be JSON.stringified exactly ONCE");
    assert.ok(out.wireBodyStr && out.innerBodyStr);
    assert.deepEqual(JSON.parse(out.wireBodyStr), JSON.parse(JSON.stringify(wrapped)));
    assert.deepEqual(JSON.parse(out.innerBodyStr), { contents: [{ role: "user", parts: [{ text: "hello" }] }] });

    const preSerializedInner = out.innerBodyStr;
    const beforeWrapHits = stringifyHits;
    const wrappedR1 = helpers.v1Wrap(preSerializedInner, inner) as string;
    assert.equal(stringifyHits, beforeWrapHits, "v1Wrap with pre-serialized string must NOT re-stringify inner");
    assert.deepEqual(JSON.parse(wrappedR1), JSON.parse(out.wireBodyStr));
});

// ─── 5. readThoughtSignature, adapter-google snake_case + lazy requestText, core.ts inheritance ─

test("2C-5: readThoughtSignature & adapter-google handle snake_case thought_signature and lazy requestText", async () => {
    assert.equal(readThoughtSignature({ thoughtSignature: "cam" }), "cam");
    assert.equal(readThoughtSignature({ thought_signature: "snk" }), "snk");
    assert.equal(readThoughtSignature({ thoughtSignature: "", thought_signature: "snk" }), "snk");
    assert.equal(readThoughtSignature({}), undefined);
    assert.equal(readThoughtSignature(null), undefined);

    // Lazy requestText: toJSON MUST NOT fire when absorbName is undefined
    let serializedBody = 0;
    const trackedReqBody = {
        contents: [],
        toJSON() {
            serializedBody++;
            return { contents: [] };
        },
    };
    const adapterNoAbsorb = createGoogleAdapter(trackedReqBody, undefined, undefined, "gemini-4-neon");
    const sse = [
        `data: ${JSON.stringify({
            candidates: [{
                index: 0,
                content: {
                    role: "model",
                    parts: [
                        { text: "thinking...", thought: true, thought_signature: "sig_thought_snk" },
                        { functionCall: { id: "fc1", name: "read_file", args: { p: "a.ts" } }, thought_signature: "sig_fc_snk" },
                    ],
                },
                finishReason: "STOP",
            }],
        })}\n\n`,
    ].join("");
    const makeStream = () => new ReadableStream<Uint8Array>({
        start(c) {
            c.enqueue(new TextEncoder().encode(sse));
            c.close();
        },
    });
    const events: Array<Record<string, unknown>> = [];
    for await (const ev of adapterNoAbsorb.parseStream(makeStream(), 1)) {
        events.push(ev as unknown as Record<string, unknown>);
    }
    assert.equal(serializedBody, 0, "requestBody must NOT be JSON.stringified when absorbName is undefined");
    const reasoningEv = events.find((e) => e.kind === "reasoning");
    const fcEv = events.find((e) => e.kind === "tool_call");
    assert.equal(reasoningEv?.signature, "sig_thought_snk");
    assert.equal(fcEv?.signature, "sig_fc_snk");

    // When absorbName IS defined, requestText is materialized
    const adapterWithAbsorb = createGoogleAdapter(trackedReqBody, undefined, "absorb", "gemini-4-neon");
    for await (const _ev of adapterWithAbsorb.parseStream(makeStream(), 1)) { /* drain */ }
    assert.equal(serializedBody, 1, "requestBody must serialize once when absorbName is armed");
});

test("2C-5b: loop/core inherits thoughtSignature onto surviving parallel tool-call after hideConsumedCompressCalls hides leading compress", async () => {
    const sentRound2Bodies: Array<Record<string, unknown>> = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            sentRound2Bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(
                `data: ${JSON.stringify({
                    candidates: [{ index: 0, content: { role: "model", parts: [{ text: "Round 2 done" }] }, finishReason: "STOP" }],
                })}\n\n`,
            );
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upPort = (upstream.address() as { port: number }).port;

    _setStoreForTest(new SessionStore({ enabled: false }));
    _resetSessionsForTest();
    try {
        const core = createCore();
        const cfg = defaultConfig(200_000, {
            preserveRecentMessages: 1,
            preserveRecentTokens: 10,
            compress: {
                minCompressRange: 100,
                maxSummaryLength: 20000,
                minSummaryLength: 10,
                cjkWeightedGates: false,
                partialPrefixCommit: false,
            },
        });
        const session = getSession("s-sig-inherit", { protocol: "google" });
        // Inactive prior compress block whose leading compress call carries a snake_case
        // thought_signature in rawGoogleParts and shares a parallel turn with an unsigned search_context.
        // hideConsumedCompressCalls hides the inactive compress call; core.ts must inherit its signature
        // onto the surviving search_context call so Round 2 Google replay stays valid.
        const oldCompCall: BiliMessage = {
            id: "m_old_comp_tc",
            role: "assistant",
            contentType: "tool-call",
            toolName: "compress",
            toolCallId: "fc_old_comp",
            text: JSON.stringify({ ranges: [{ startId: "m00001", endId: "m00002", summary: "old" }] }),
            rawGoogleParts: [{
                functionCall: { id: "fc_old_comp", name: "compress", args: { ranges: [{ startId: "m00001", endId: "m00002", summary: "old" }] } },
                thought_signature: "SIG_LEADING_R1",
            } as unknown as Record<string, unknown>],
        };
        const oldSearchCall: BiliMessage = {
            id: "m_old_search_tc",
            role: "assistant",
            contentType: "tool-call",
            toolName: "search_context",
            toolCallId: "fc_old_search",
            text: JSON.stringify({ query: "early" }),
        };
        const initMsgs: CoreMessage[] = [
            { id: "m1", role: "user", contentType: "text", text: "first user message " + "alpha ".repeat(120) },
            { id: "m2", role: "assistant", contentType: "text", text: "first assistant reply " + "beta ".repeat(120) },
            oldCompCall,
            oldSearchCall,
            { id: "m_old_comp_tr", role: "tool", contentType: "tool-result", toolName: "compress", toolCallId: "fc_old_comp", text: "[Compressed m00001-m00002]" },
            { id: "m_old_search_tr", role: "tool", contentType: "tool-result", toolName: "search_context", toolCallId: "fc_old_search", text: "no hits" },
            { id: "m5", role: "user", contentType: "text", text: "latest prompt" },
        ];
        session.state.blocks.push({
            blockId: "b0",
            runId: "r0",
            tier: 1,
            summary: "superseded",
            directMessageIds: ["m1", "m2"],
            effectiveMessageIds: ["m1", "m2"],
            directBlockIds: [],
            compressedTokens: 10,
            createdAt: 1,
            survivedCount: 0,
            generation: "young",
            active: false,
            compressCallId: "fc_old_comp",
        });
        session.state.nextBlockId = 2;

        const r1Sse = `data: ${JSON.stringify({
            candidates: [{
                index: 0,
                content: {
                    role: "model",
                    parts: [{
                        functionCall: { id: "fc_status", name: "acp_status", args: {} },
                        thoughtSignature: "SIG_STATUS_R1",
                    }],
                },
                finishReason: "STOP",
            }],
        })}\n\n`;
        const r1Stream = new ReadableStream<Uint8Array>({
            start(c) {
                c.enqueue(new TextEncoder().encode(r1Sse));
                c.close();
            },
        });
        const adapter = createGoogleAdapter({ contents: [] }, undefined, undefined, "gemini-4-neon");
        const loop = runCompressLoop(
            r1Stream,
            {
                session,
                core,
                config: cfg,
                protocol: "google",
                messages: initMsgs.slice(),
                log: () => {},
            },
            { contents: [] },
            { url: `http://127.0.0.1:${upPort}/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`, headers: {}, model: "gemini-4-neon" },
            adapter,
            "",
        );
        for await (const _chunk of loop) { /* drain */ }

        assert.equal(sentRound2Bodies.length, 1, "Round 2 re-request must be sent");
        const contents = sentRound2Bodies[0]!.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
        const compressModelTurn = contents.find(
            (c) => c.role === "model" && c.parts.some((p) => (p.functionCall as { name?: string } | undefined)?.name === "compress"),
        );
        assert.equal(compressModelTurn, undefined, "inactive compress call must be hidden on Round 2");
        const searchModelTurn = contents.find(
            (c) => c.role === "model" && c.parts.some((p) => (p.functionCall as { name?: string } | undefined)?.name === "search_context"),
        );
        assert.ok(searchModelTurn, "surviving search_context model turn must be present on Round 2");
        const searchFcPart = searchModelTurn!.parts.find((p) => (p.functionCall as { name?: string } | undefined)?.name === "search_context");
        assert.equal(
            searchFcPart?.thoughtSignature,
            "SIG_LEADING_R1",
            "surviving search_context must inherit dropped leading compress thoughtSignature",
        );
    } finally {
        upstream.close();
        _resetSessionsForTest();
    }
});

// ─── 6. truncateV1ContentsForBudget ────────────────────────────────────────

test("2C-6: truncateV1ContentsForBudget skips pure SessionStart <SYSTEM_MESSAGE> anchor and head-truncates oversized tail", () => {
    const sysStart = {
        role: "user",
        parts: [{
            text: "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\nSessionStart hook snapshot\n</SYSTEM_MESSAGE>",
        }],
    };
    const realAnchor = { role: "user", parts: [{ text: "REAL-USER-INTENT: fix hotpath" }] };
    const midTurns = Array.from({ length: 12 }, (_, i) => ({
        role: i % 2 === 0 ? "model" : "user",
        parts: [{ text: `MID-${i} ` + "m".repeat(1600) }],
    }));
    const res1 = truncateV1ContentsForBudget([sysStart, { role: "model", parts: [{ text: "ack" }] }, realAnchor, ...midTurns], 1800);
    assert.equal(res1.truncated, true);
    assert.equal(res1.fits, true);
    assert.equal((res1.contents[0]!.parts as Array<{ text: string }>)[0]!.text, "REAL-USER-INTENT: fix hotpath");

    // Oversized latest model message -> head-truncated preserving high-signal suffix
    const giantTail = "HEAD_NOISE ".repeat(2000) + "HIGH_SIGNAL_END_MARKER_42";
    const res2 = truncateV1ContentsForBudget(
        [realAnchor, { role: "model", parts: [{ text: giantTail }] }],
        800,
    );
    assert.equal(res2.truncated, true);
    assert.equal(res2.fits, true);
    assert.equal(res2.contents.length, 2);
    const tailText2 = (res2.contents[1]!.parts as Array<{ text: string }>)[0]!.text;
    assert.ok(tailText2.startsWith("[...truncated...]\n"));
    assert.ok(tailText2.endsWith("HIGH_SIGNAL_END_MARKER_42"), "high-signal tail suffix preserved");

    // Oversized latest user message with model bridge -> preserves role alternation + suffix
    const res3 = truncateV1ContentsForBudget(
        [realAnchor, { role: "model", parts: [{ text: "short reply" }] }, { role: "user", parts: [{ text: giantTail }] }],
        800,
    );
    assert.equal(res3.truncated, true);
    assert.equal(res3.fits, true);
    assert.equal(res3.contents.length, 3);
    assert.deepEqual(res3.contents.map((c) => c.role), ["user", "model", "user"]);
    const tailText3 = (res3.contents[2]!.parts as Array<{ text: string }>)[0]!.text;
    assert.ok(tailText3.endsWith("HIGH_SIGNAL_END_MARKER_42"));
});

// ─── 7. invariant-judge bodyArr reuse & stableEqual shortcut ───────────────

test("2C-7: maybeJudgeContinuity reuses pre-parsed bodyArr without JSON.parse and stableEqual short-circuits identity", () => {
    const verdicts: JudgeVerdict[] = [];
    _setInvariantJudgeForTest(true, (v) => verdicts.push(v));
    try {
        const prev = JSON.stringify({
            contents: [
                { role: "user", parts: [{ text: "hello world" }] },
                { role: "model", parts: [{ text: "hi there" }] },
            ],
        });
        const nextArr = [
            { role: "user", parts: [{ text: "hello world" }] },
            { role: "model", parts: [{ text: "hi there" }] },
            { role: "user", parts: [{ text: "next turn" }] },
        ];
        // Pass unparseable body string: if maybeJudgeContinuity tried JSON.parse(body), it would return early without verdict!
        maybeJudgeContinuity(prev, "<<<INVALID_JSON_MUST_NOT_BE_PARSED>>>", "google", "s-judge-arr", undefined, nextArr);
        assert.equal(verdicts.length, 1, "verdict must be produced from pre-parsed bodyArr");
        assert.equal(verdicts[0]!.ok, true);

        const sameMsg: CoreMessage = { id: "m_same", role: "user", contentType: "text", text: "identical ref" };
        const vSame = judgeInboundOutbound([sameMsg], [sameMsg]);
        assert.equal(vSame.ok, true);
        assert.equal(vSame.matched, 1);
    } finally {
        _setInvariantJudgeForTest(false);
    }
});

// ─── 8. pure-sqlite zero-envelope passthrough (P0 audit invariants) ────────

test("2C-8: pure-sqlite writerOff skips boundedFoldedSnapshot while preserving lazy hydration, stats, refs, and metadata", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-2c-sqlite-"));
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    process.env.BILI_STORAGE_UNIFIED = "full";
    delete process.env.BILI_STORAGE_JSON_WRITER;
    const store1 = new SessionStore({ dir, enabled: true, debounceMs: 60_000 });
    let store2: SessionStore | undefined;
    try {
        const block: CompressionBlock = {
            blockId: "b1",
            runId: "r0",
            tier: 1,
            summary: "folded block",
            directMessageIds: ["m1"],
            effectiveMessageIds: ["m1"],
            directBlockIds: [],
            compressedTokens: 10,
            createdAt: 1,
            survivedCount: 0,
            generation: "young",
            active: true,
        };
        const session: Session = {
            id: "s-pure-sqlite",
            meta: { protocol: "google", upstreamOrigin: "http://up:1", label: "s-pure-sqlite" },
            stats: {
                requests: 2, tokensSaved: 0, inputTokens: 100, cachedTokens: 0, outputTokens: 20,
                cacheSamples: 0, lastInputTokens: 4321, lastInputTokensSource: "usage", contextTokens: 0,
                compressCreditTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0,
                storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0,
            },
            metadata: {
                customTag: "keep-me",
                publicContextObservation: {
                    sessionId: "s-pure-sqlite",
                    tokens: 4321,
                    source: "usage",
                    at: 200,
                    generation: "g1",
                },
            },
            state: {
                ...createInitialState(),
                blocks: [block],
                nextBlockId: 2,
                messageRefs: { byRaw: { m1: "m00001", snap1: "m00002" }, byRef: { m00001: "m1", m00002: "snap1" } },
            },
            createdAt: 100,
            lastSeen: 200,
            inFlight: 0,
            persisted: false,
            pendingRetrievals: [],
            blockContents: new Map([["b1", { one: null, full: { text: "original b1", count: 1 } }]]),
            lastMessages: [
                { id: "m1", role: "user", contentType: "text", text: "raw msg 1" },
                { id: "m2", role: "assistant", contentType: "text", text: "raw msg 2" },
            ],
            lastMessagesFolded: false,
            pluginSnapshot: [{ id: "snap1", role: "tool", contentType: "tool-result", text: "stored" }],
            contentStore: { version: 1, byRef: { m00002: { hash: "h1", rawId: "snap1", kind: "tool output", tokens: 10, chars: 4, head: "full" } }, byHash: { h1: "full" } },
        };

        await store1.writeNow(session);
        // After full-mode writeNow, resident metadata & blockContents are dropped to lazy proxies
        assert.equal(isDroppedMetadata(session.metadata), true);
        assert.ok(session.blockContents instanceof LazyBlockContents && session.blockContents.isDropped);

        // Open pure-sqlite store (writerOffActive() === true) while BOTH are dropped + fresh raw tail:
        process.env.BILI_STORAGE_JSON_WRITER = "off";
        store2 = new SessionStore({ dir, enabled: true, debounceMs: 60_000 });
        session.stats.requests = 3;
        session.lastMessages = [
            { id: "m1", role: "user", contentType: "text", text: "raw msg 1" },
            { id: "m2", role: "assistant", contentType: "text", text: "raw msg 2" },
            { id: "m3", role: "user", contentType: "text", text: "raw msg 3" },
        ];
        session.lastMessagesFolded = false;

        const host = (store2 as unknown as { host: { guardedBuild: (s: Session, o?: { requireShadowSuccess?: boolean }) => () => Record<string, unknown>; shadow?: { viewFor: (id: string) => { lastMessages?: CoreMessage[]; metadata?: Record<string, unknown>; stats?: Record<string, unknown>; blockContents?: Map<string, unknown> } | null } } }).host;
        const built = host.guardedBuild(session, { requireShadowSuccess: true })();
        // 1. boundedFoldedSnapshot skipped on pure-sqlite raw-tail save:
        assert.equal(built.messages, undefined, "pure-sqlite writerOff must skip boundedFoldedSnapshot");
        assert.equal(built.messagesFolded, undefined);
        // 2. lazy hydration preserved custom metadata & blockContents:
        const meta = built.metadata as Record<string, unknown>;
        assert.equal(meta.customTag, "keep-me", "lazy dropped metadata must survive pure-sqlite build");
        assert.equal(typeof meta.biliVersion, "string", "biliVersion stamped");
        assert.equal(meta.storageMode, "full", "storageMode stamped");
        assert.deepEqual(meta.publicSnapshotStoredRefs, ["m00002"], "publicSnapshotStoredRefs maintained");
        const bc = built.blockContents as Record<string, { full?: { text?: string } }>;
        assert.equal(bc.b1?.full?.text, "original b1", "lazy dropped blockContents must survive pure-sqlite build");
        // 3. currentContextObservation stats injected:
        assert.equal((built.stats as Record<string, unknown>).contextTokens, 4321);
        assert.equal((built.stats as Record<string, unknown>).contextTokensSource, "usage");
        // 4. SQLite holds the complete raw tail:
        const view = host.shadow!.viewFor("s-pure-sqlite");
        assert.ok(view);
        assert.equal(view!.lastMessages?.length, 3);
        assert.equal(view!.lastMessages?.[2]?.text, "raw msg 3");
    } finally {
        store2?.closeQuietly();
        store1.closeQuietly();
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevWriter;
        rmrf(dir);
    }
});

// ─── 9. affinity-neutral Google thought filter & pure-image placeholder ────

test("2C-9: neutralTurns filters Google thought parts and emits stable [image] for pure-image parts", () => {
    const turns = neutralTurns([
        { role: "user", parts: [{ inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } }] },
        { role: "model", parts: [{ thought: true, text: "private chain of thought" }] },
        { role: "model", parts: [{ thought: true, text: "more reasoning" }, { text: "visible answer" }] },
        { role: "user", parts: [{ text: "" }, { file_data: { mime_type: "image/jpeg", file_uri: "gs://bucket/a.jpg" } }] },
    ]);
    assert.deepEqual(
        turns.map((t) => [t.kind, t.text]),
        [
            ["user", "[image]"],
            ["assistant", "visible answer"],
            ["user", "[image]"],
        ],
    );
});

// ─── 10. session.ts recordV1CheckpointWitness no cold disk wakeup ──────────

test("2C-10: recordV1CheckpointWitness updates only memory-resident sessions and never cold-loads from disk", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-2c-ckpt-"));
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    process.env.BILI_STORAGE_UNIFIED = "legacy";
    const store = new SessionStore({ dir, enabled: true, debounceMs: 60_000 });
    _setStoreForTest(store);
    _resetSessionsForTest();
    try {
        const sid = "11111111-2222-4333-8444-555555555555";
        const s = getSession(sid, { protocol: "google", upstreamOrigin: "http://up:1" });
        s.stats.requests = 3;
        s.state.messageRefs = assignRefs(
            [{ id: "r1", role: "user", contentType: "text", text: "hi" }],
            { existing: emptyRefMap(), nextIndex: 1 },
        ).map;
        await store.writeNow(s);
        // Resident -> records witness
        assert.equal(recordV1CheckpointWitness(sid, { model: "gemini-4-neon", now: 1000 }), true);

        // Clear memory map (session remains persisted on disk!) -> MUST NOT cold-load
        _resetSessionsForTest();
        assert.equal(peekSession(sid), undefined);
        assert.equal(recordV1CheckpointWitness(sid, { model: "gemini-4-neon", now: 2000 }), false);
        assert.equal(peekSession(sid), undefined, "cold persisted session must NOT be woken from disk");
    } finally {
        _resetSessionsForTest();
        store.closeQuietly();
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        rmrf(dir);
    }
});

// Also smoke-test pipeGoogleWithTagStrip non-stream v1Wrapped preservation directly
test("2C-3b: pipeGoogleWithTagStrip non-stream preserves v1 envelope metadata verbatim when clean", async () => {
    const payload = JSON.stringify({
        response: { candidates: [{ index: 0, content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] },
        traceId: "nonstream-trace-99",
        metadata: { region: "us" },
    });
    const body = new ReadableStream<Uint8Array>({
        start(c) {
            c.enqueue(new TextEncoder().encode(payload));
            c.close();
        },
    });
    let written = "";
    const fakeResObj = {
        writableEnded: false,
        destroyed: false,
        end(chunk?: string | Buffer) {
            if (chunk !== undefined) written += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
            fakeResObj.writableEnded = true;
        },
    };
    const fakeRes = fakeResObj as unknown as http.ServerResponse;
    const outcome = await pipeGoogleWithTagStrip(body, fakeRes, false, () => {}, { v1Wrapped: true });
    assert.equal(outcome, "clean");
    assert.equal(written, payload, "clean non-stream v1 response must pass through byte-verbatim");
});
