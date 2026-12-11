import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { test } from "node:test";
import {
    createContentStore,
    defaultConfig,
    defaultCountTokens,
    retrieveByRef,
    type CoreMessage,
} from "acp-kernel";
import { coreToGoogle, type BiliMessage, type GoogleContent } from "acp-kernel/wire";
import {
    applyBatchPrunePass,
    createBatchPruneLedger,
    evaluateBatchCommitGate,
    normalizeBatchPruneLedger,
    type BatchPruneConfig,
} from "../src/batch-prune.ts";
import { computeSnipSawtoothPlan } from "../src/batch-prune-policy.ts";
import { settleUsageReport } from "../src/cache-ledger.ts";
import { loadOptions, type ProxyOptions } from "../src/config.ts";
import {
    canLatchNudge,
    commitLatchedNudge,
    MAX_EMERGENCY_LATCHED_NUDGES,
    MAX_LATCHED_NUDGES,
    pruneLatchedNudgesAtOrAfter,
    readLatchedNudges,
    replayLatchedNudgesToMessages,
} from "../src/nudge-latch.ts";
import { _resetStoreForTest, _setStoreForTest, SessionStore } from "../src/persist.ts";
import { startServer } from "../src/server.ts";
import { _resetSessionsForTest, getSession } from "../src/session.ts";
import {
    _resetTtlCalibrationForTest,
    getConfirmedColdThresholdMs,
    recordTtlObservation,
} from "../src/ttl-calibration.ts";

function sha256(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}

function makeGoogleToolResult(id: string, callId: string, toolName: string, text: string): BiliMessage {
    return {
        id,
        role: "tool",
        contentType: "tool-result",
        toolCallId: callId,
        toolName,
        text,
        rawGoogleParts: [
            {
                functionResponse: {
                    id: callId,
                    name: toolName,
                    response: { output: text },
                },
            },
        ],
    };
}

function makeGoogleToolCall(id: string, callId: string, toolName: string, args: Record<string, unknown>): BiliMessage {
    return {
        id,
        role: "assistant",
        contentType: "tool-call",
        toolCallId: callId,
        toolName,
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

function makeToolLoopContents(turns: number, bodyChars = 2_000): GoogleContent[] {
    const contents: GoogleContent[] = [
        { role: "user", parts: [{ text: "Start deep codebase audit across modules." }] },
    ];
    for (let i = 0; i < turns; i++) {
        contents.push({
            role: "model",
            parts: [{
                functionCall: { id: `call_init_${i}`, name: "read_file", args: { path: `src/mod_${i}.ts` } },
                thoughtSignature: `sig_init_${i}`,
            }],
        });
        contents.push({
            role: "user",
            parts: [{
                functionResponse: {
                    id: `call_init_${i}`,
                    name: "read_file",
                    response: { content: `module ${i} body ` + "x".repeat(bodyChars) },
                },
            }],
        });
    }
    return contents;
}

/** Measure true byte-level longest common prefix cache hit across Google wire messages. */
function measurePrefixCacheHit(
    prevWire: readonly string[],
    nextWire: readonly string[],
    nextMsgTokens: readonly number[],
): { cachedTokens: number; uncachedTokens: number; totalTokens: number } {
    const totalTokens = nextMsgTokens.reduce((s, n) => s + n, 0);
    let cachedTokens = 0;
    const sharedLen = Math.min(prevWire.length, nextWire.length);
    for (let i = 0; i < sharedLen; i++) {
        if (prevWire[i] === nextWire[i]) {
            cachedTokens += nextMsgTokens[i] ?? 0;
        } else {
            break;
        }
    }
    return {
        cachedTokens,
        uncachedTokens: Math.max(0, totalTokens - cachedTokens),
        totalTokens,
    };
}

test("Emergency nudge latch reserve eliminates double prefix-cache invalidation at MAX_LATCHED_NUDGES cap (unit + E2E)", async () => {
    // 1. Unit invariant: routine cap stays 8 without eviction; emergency reserve accepts up to 8 + 4 = 12
    const meta: Record<string, unknown> = {};
    for (let i = 0; i < MAX_LATCHED_NUDGES; i++) {
        assert.equal(commitLatchedNudge(meta, { anchorId: `u_${i}`, text: `routine-${i}` }, 1000 + i), true);
    }
    assert.equal(canLatchNudge(meta), false, "routine cap must stay full at 8");
    assert.equal(canLatchNudge(meta, undefined, undefined, { emergency: true }), true, "emergency reserve must have 4 slots");
    assert.equal(commitLatchedNudge(meta, { anchorId: "u_routine_overflow", text: "nope" }, 2000), false);
    assert.equal(readLatchedNudges(meta).length, MAX_LATCHED_NUDGES);

    for (let j = 0; j < MAX_EMERGENCY_LATCHED_NUDGES; j++) {
        assert.equal(
            commitLatchedNudge(meta, { anchorId: `u_emerg_${j}`, text: `emerg-${j}`, emergency: true }, 3000 + j),
            true,
        );
    }
    assert.equal(readLatchedNudges(meta).length, MAX_LATCHED_NUDGES + MAX_EMERGENCY_LATCHED_NUDGES);
    assert.equal(canLatchNudge(meta, undefined, undefined, { emergency: true }), false, "hard emergency cap at 12");
    assert.equal(
        commitLatchedNudge(meta, { anchorId: "u_emerg_overflow", text: "overflow", emergency: true }, 4000),
        false,
    );
    assert.equal(readLatchedNudges(meta)[0]!.anchorId, "u_0", "older latched entries must never be evicted on overflow");

    // 2. E2E HTTP proxy: full 8/8 session delivers true-emergency nudge on Turn T and keeps Turn T+1 byte-identical
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    const sentRequests: Array<{ contents: GoogleContent[] }> = [];
    let turnPromptTokens = 160_000;

    const upstream = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const inner = parsed.request ?? parsed;
        sentRequests.push({ contents: inner.contents });
        res.writeHead(200, { "content-type": "text/event-stream" });
        const frame = {
            response: {
                candidates: [{
                    content: { role: "model", parts: [{ text: `ack-${sentRequests.length}` }] },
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

    const sendTurn = async (convId: string, contents: GoogleContent[], proxyPort: number) => {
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
                    contents,
                    systemInstruction: {
                        parts: [{ text: `base sys\n<user_information>\nConversation ID: ${convId}\n</user_information>` }],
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

    let proxy: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
        proxy = await startServer(opts);
        if (!proxy.listening) await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;
        const convId = "99999999-1111-4111-8111-111111111111";

        let history = makeToolLoopContents(14, 8_000);
        turnPromptTokens = 40_000;
        assert.equal(await sendTurn(convId, history, proxyPort), 200);
        const session = getSession(convId)!;

        // Saturate latchedNudges to MAX_LATCHED_NUDGES (8) using user/tool anchors from history (every even index: 0, 2, 4, ...)
        const knownRawIds = Object.keys(session.state.messageRefs.byRaw);
        const anchorPool = knownRawIds.filter((_, idx) => idx % 2 === 0);
        assert.ok(anchorPool.length >= MAX_LATCHED_NUDGES);
        for (let i = 0; i < MAX_LATCHED_NUDGES; i++) {
            assert.equal(commitLatchedNudge(session.metadata, { anchorId: anchorPool[i]!, text: `stale-nudge-${i}` }, 1000 + i), true);
        }
        assert.equal(readLatchedNudges(session.metadata).length, MAX_LATCHED_NUDGES);

        // Turn T: settle real usage into true EMERGENCY (>=75% emergencyThresholdPct, below 80% lossy truncate)
        turnPromptTokens = 154_000;
        settleUsageReport(session, { total: 154_000, reportedCached: 80_000, protocol: "google", upstream: upUrl });
        const hEmerg: GoogleContent[] = [
            ...history,
            { role: "model", parts: [{ functionCall: { id: "call_em_1", name: "read_file", args: { path: "src/em_1.ts" } }, thoughtSignature: "sig_em_1" }] },
            { role: "user", parts: [{ functionResponse: { id: "call_em_1", name: "read_file", response: { content: "em-1 " + "a".repeat(8_000) } } }] },
        ];
        assert.equal(await sendTurn(convId, hEmerg, proxyPort), 200);
        assert.equal(
            readLatchedNudges(session.metadata).length,
            MAX_LATCHED_NUDGES + 1,
            "delivered true-emergency nudge MUST be latched into emergency reserve instead of silently dropped",
        );

        // Turn T+1: model ignores emergency nudge and keeps working — prefix MUST stay 100% byte-identical (0 double invalidation!)
        const hNext: GoogleContent[] = [
            ...hEmerg,
            { role: "model", parts: [{ functionCall: { id: "call_em_2", name: "read_file", args: { path: "src/em_2.ts" } }, thoughtSignature: "sig_em_2" }] },
            { role: "user", parts: [{ functionResponse: { id: "call_em_2", name: "read_file", response: { content: "em-2 " + "b".repeat(1_200) } } }] },
        ];
        assert.equal(await sendTurn(convId, hNext, proxyPort), 200);

        const wireEmerg = sentRequests[sentRequests.length - 2]!.contents;
        const wireNext = sentRequests[sentRequests.length - 1]!.contents;
        assert.deepEqual(
            wireNext.slice(0, wireEmerg.length),
            wireEmerg,
            "Turn T+1 prefix after emergency nudge at latch-cap 8 MUST remain byte-identical (zero double cache invalidation)",
        );
    } finally {
        if (proxy) {
            proxy.close();
            await once(proxy, "close").catch(() => {});
        }
        upstream.close();
        await once(upstream, "close").catch(() => {});
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

test("pruneLatchedNudgesAtOrAfter recycles stale latches behind prefix rewrite boundary while keeping earlier prefix untouched", () => {
    const messages: CoreMessage[] = Array.from({ length: 12 }, (_, i) => ({
        id: `m_${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        contentType: "text",
        text: `msg-${i}`,
    }));
    const meta: Record<string, unknown> = {};
    for (const idx of [0, 2, 4, 6, 8, 10]) {
        commitLatchedNudge(meta, { anchorId: `m_${idx}`, text: `nudge-${idx}` }, 1000 + idx);
    }
    assert.equal(readLatchedNudges(meta).length, 6);

    // Prefix rewrite starts at message index 6 -> recycle 6, 8, 10 ONLY; keep 0, 2, 4 byte-stable
    const removed = pruneLatchedNudgesAtOrAfter(meta, messages, 6);
    assert.equal(removed, 3);
    assert.deepEqual(
        readLatchedNudges(meta).map((e) => e.anchorId),
        ["m_0", "m_2", "m_4"],
    );
    assert.equal(canLatchNudge(meta), true, "recycling behind rewrite boundary unlocks routine latch slots");
});

test("Differential Billing Oracle: sawtooth deep-snip + latch recycling cuts emergency-snip breaks >=50% and lowers total billing vs legacy constant 0.74 target", () => {
    // Realistic 85-turn heavy tool loop modeled on 181f366e / 1b5c6324 (512K window, Gemini w=1 r=0.05)
    const MODEL_LIMIT = 512_000;
    const W = 1.0;
    const R = 0.05;
    const TURNS = 85;
    const CHARS_PER_TOOL = 64_000; // ~16K tokens per tool turn

    const baseCfg: Partial<BatchPruneConfig> = {
        enabled: true,
        dedupReads: true,
        dedupCommands: true,
        purgeErrorInputs: true,
        shedOldMedia: true,
        snipEnabled: true,
        snipTriggerRatio: 0.88,
        snipTargetRatio: 0.74,
        snipKeepRecentMessages: 14,
        snipMinToolTokens: 250,
        minCooldownTurns: 8,
        minSavingsTokens: 8_000,
        horizonTurns: 6,
        idleColdMinutes: 0,
    };

    const runWorkload = (mode: "legacy-constant-0.74" | "new-sawtooth-deepening") => {
        let ledger = createBatchPruneLedger();
        let store = createContentStore();
        const meta: Record<string, unknown> = {};
        const messages: BiliMessage[] = [{ id: "u_0", role: "user", contentType: "text", text: "Audit full repository" }];
        const refByRawId: Record<string, string> = { u_0: "m00001" };
        const origHashes = new Map<string, string>();
        let refSeq = 2;

        let prevWire: string[] = [];
        let snipCount = 0;
        let totalCached = 0;
        let totalUncached = 0;
        let totalBilling = 0;
        let nonSnipDoubleBreaks = 0;
        let lastTurnSnipped = false;

        for (let t = 0; t < TURNS; t++) {
            const callId = `call_${t}`;
            const toolId = `tr_${t}`;
            const callMsgId = `tc_${t}`;
            const payload = `// turn ${t} log\n` + `module_${t}_line_${String(t).padStart(3, "0")} `.repeat(Math.floor(CHARS_PER_TOOL / 24));
            const ref = `m${String(refSeq++).padStart(5, "0")}`;
            const callRef = `m${String(refSeq++).padStart(5, "0")}`;
            refByRawId[callMsgId] = callRef;
            refByRawId[toolId] = ref;
            origHashes.set(ref, sha256(payload));

            messages.push(
                makeGoogleToolCall(callMsgId, callId, "run_command", { cmd: `check_${t}` }),
                makeGoogleToolResult(toolId, callId, "run_command", payload),
            );

            // Commit one routine latched nudge on each of turns 1..8 at its live trailing anchor (saturates 8/8 naturally without retroactive prefix mutation)
            if (t >= 1 && t <= MAX_LATCHED_NUDGES) {
                commitLatchedNudge(meta, { anchorId: toolId, text: `old-nudge-${t - 1}` }, 1000 + t);
            }

            // Legacy mode simulates pre-fix constant 0.74 target (outside sawtooth window, no deepening)
            const passLedger =
                mode === "legacy-constant-0.74"
                    ? { ...ledger, lastSnipTurn: undefined, recentSnipStreak: undefined }
                    : ledger;

            const res = applyBatchPrunePass(messages, {
                config: baseCfg,
                ledger: passLedger,
                foldJustCommitted: false,
                contentStore: store,
                refByRawId,
                modelContextLimit: MODEL_LIMIT,
                priceProfile: { w: W, r: R, q: 5 },
                nowMs: 1_700_000_000_000 + t * 15_000,
            });
            ledger = res.ledger;
            if (res.contentStore) store = res.contentStore;

            if (mode === "new-sawtooth-deepening" && res.committedNow > 0 && res.firstMutatedIndex !== undefined) {
                pruneLatchedNudgesAtOrAfter(meta, res.messages, res.firstMutatedIndex);
            }

            const replayed = replayLatchedNudgesToMessages(res.messages, readLatchedNudges(meta));
            const wireContents = coreToGoogle(replayed.messages as BiliMessage[]);
            const wireStrings = wireContents.map((c) => JSON.stringify(c));
            const msgToks = replayed.messages.map((m) => defaultCountTokens(m.text ?? ""));

            const hit = measurePrefixCacheHit(prevWire, wireStrings, msgToks);
            totalCached += hit.cachedTokens;
            totalUncached += hit.uncachedTokens;
            totalBilling += hit.uncachedTokens * W + hit.cachedTokens * R;

            const snippedThisTurn = res.snipCommittedCount > 0;
            if (snippedThisTurn) {
                snipCount++;
            } else if (t > 0 && !lastTurnSnipped && hit.cachedTokens < Math.floor((prevWire.length > 0 ? hit.totalTokens * 0.5 : 0))) {
                nonSnipDoubleBreaks++;
            }
            lastTurnSnipped = snippedThisTurn;
            prevWire = wireStrings;
        }

        // Verify 100% SHA-256 lossless recovery on every archived entry
        for (const [ref, entry] of Object.entries(store.byRef)) {
            const recovered = retrieveByRef(store, ref);
            assert.equal(recovered.ok, true, `archived ref ${ref} must be recoverable`);
            if (recovered.ok) {
                assert.equal(sha256(recovered.text), origHashes.get(ref), `SHA-256 lossless parity for ${ref} (${entry.rawId})`);
            }
        }

        return {
            snipCount,
            totalCached,
            totalUncached,
            totalBilling,
            hitRatePct: (totalCached / Math.max(1, totalCached + totalUncached)) * 100,
            remainingLatches: readLatchedNudges(meta).length,
            nonSnipDoubleBreaks,
            finalStreak: ledger.recentSnipStreak ?? 0,
            archivedCount: Object.keys(store.byRef).length,
        };
    };

    const legacy = runWorkload("legacy-constant-0.74");
    const improved = runWorkload("new-sawtooth-deepening");

    assert.ok(legacy.snipCount >= 8, `expected legacy constant-0.74 sawtooth to fire >=8 snips, got ${legacy.snipCount}`);
    assert.ok(
        improved.snipCount <= Math.ceil(legacy.snipCount * 0.55),
        `sawtooth deepening must cut snip breaks >=45% (legacy=${legacy.snipCount}, improved=${improved.snipCount})`,
    );
    assert.ok(
        improved.totalUncached <= legacy.totalUncached * 0.72,
        `expected >=28% fewer uncached rewrite tokens (legacy=${legacy.totalUncached}, improved=${improved.totalUncached})`,
    );
    assert.ok(
        improved.totalBilling < legacy.totalBilling * 0.85,
        `expected strictly lower amortized billing (legacy=${Math.round(legacy.totalBilling)}, improved=${Math.round(improved.totalBilling)})`,
    );
    assert.ok(
        improved.hitRatePct > legacy.hitRatePct + 4,
        `expected higher weighted cache hit rate (legacy=${legacy.hitRatePct.toFixed(2)}%, improved=${improved.hitRatePct.toFixed(2)}%)`,
    );
    assert.equal(improved.nonSnipDoubleBreaks, 0, "zero unexpected non-snip prefix breaks");
    assert.ok(
        improved.remainingLatches < MAX_LATCHED_NUDGES,
        `latch recycling behind snip boundary must clear 8/8 deadlock (got ${improved.remainingLatches})`,
    );

    // Verify streak resets cleanly to 0 on foldJustCommitted and survives normalizeBatchPruneLedger
    const norm = normalizeBatchPruneLedger({ turnCounter: 20, lastCommitTurn: 18, commits: 2, totalSavedTokens: 100_000, committed: {}, lastSnipTurn: 18, recentSnipStreak: 3 });
    assert.equal(norm.recentSnipStreak, 3);
    const planAfterFold = computeSnipSawtoothPlan({
        baseTargetRatio: 0.74,
        triggerRatio: 0.88,
        prevStreak: 3,
        turnsSinceLastSnip: 2,
        minCooldownTurns: 8,
        freeRewrite: true,
    });
    assert.equal(planAfterFold.nextStreak, 0);
    assert.equal(planAfterFold.effectiveTargetRatio, 0.74);
});

test("Suffix-offset-aware CADOC commits profitable tail-only duplicates without mutating hot early prefix, while rejecting early prefix breaks", () => {
    const messages: BiliMessage[] = [
        { id: "u_0", role: "user", contentType: "text", text: "Begin big refactor" },
    ];
    // 1. One small early duplicate read at indices 1..4 (~3K tok)
    const smallBody = "Showing lines 1-60 of 60\n" + "early_dup_line ".repeat(750);
    messages.push(
        makeGoogleToolCall("tc_e1", "ce1", "read_file", { path: "src/early.ts", StartLine: 1, EndLine: 60 }),
        makeGoogleToolResult("tr_e1", "ce1", "read_file", smallBody),
    );
    // 2. Massive stable hot prefix (~240K tok across 20 unique tool results)
    for (let i = 0; i < 20; i++) {
        messages.push(
            makeGoogleToolCall(`tc_s_${i}`, `cs_${i}`, "run_command", { cmd: `step_${i}` }),
            makeGoogleToolResult(`tr_s_${i}`, `cs_${i}`, "run_command", `stable_prefix_${i} ` + "z".repeat(48_000)),
        );
    }
    // Refresh early.ts so tr_e1 becomes a dedup candidate at index 2 (early in history!)
    messages.push(
        makeGoogleToolCall("tc_e2", "ce2", "read_file", { path: "src/early.ts", StartLine: 1, EndLine: 60 }),
        makeGoogleToolResult("tr_e2", "ce2", "read_file", smallBody),
    );

    const stableBoundaryIndex = messages.length;
    const stablePrefixSnapshot = messages.slice(0, stableBoundaryIndex).map((m) => JSON.stringify(m));

    // 3. Repeated 5x tail reads of the same file (4 superseded copies = ~48K savings vs 1 surviving copy = ~12K rewrite)
    //    Under Gemini w=1, r=0.05, horizon=6: 48K * 0.30 = 14.4K > 12K suffix rewrite -> genuinely net-profitable!
    const bigTailBody = "Showing lines 1-300 of 300\n" + "tail_file_body_content ".repeat(2_200);
    for (let k = 0; k < 5; k++) {
        messages.push(
            makeGoogleToolCall(`tc_tail_${k}`, `ct_${k}`, "read_file", { path: "src/hot_tail.ts", StartLine: 1, EndLine: 300 }),
            makeGoogleToolResult(`tr_tail_${k}`, `ct_${k}`, "read_file", bigTailBody),
        );
    }
    // Preserve recent 1 message at very end
    messages.push({ id: "u_end", role: "user", contentType: "text", text: "Continue" });

    const res = applyBatchPrunePass(messages, {
        config: {
            enabled: true,
            dedupReads: true,
            dedupCommands: false,
            purgeErrorInputs: false,
            shedOldMedia: false,
            snipEnabled: false,
            preserveRecentMessages: 1,
            minCooldownTurns: 8,
            minSavingsTokens: 8_000,
            horizonTurns: 6,
        },
        ledger: createBatchPruneLedger(),
        foldJustCommitted: false,
        cachedPrefixTokens: 300_000,
        priceProfile: { w: 1, r: 0.05, q: 5 },
    });

    assert.equal(res.gateReason, "cadoc-profitable", "net-profitable 5x tail suffix must commit despite early candidate");
    assert.equal(res.committedNow, 4, "must commit ONLY the 4 superseded tail reads");
    assert.equal(res.pendingCount, 1, "early small duplicate must remain deferred so hot prefix stays untouched");
    assert.ok(
        res.firstMutatedIndex !== undefined && res.firstMutatedIndex >= stableBoundaryIndex,
        `firstMutatedIndex (${res.firstMutatedIndex}) must be >= stableBoundaryIndex (${stableBoundaryIndex})`,
    );
    assert.deepEqual(
        res.messages.slice(0, stableBoundaryIndex).map((m) => JSON.stringify(m)),
        stablePrefixSnapshot,
        "entire 240K early stable prefix [0..stableBoundaryIndex-1] MUST remain 100% byte-identical",
    );

    // Honest economic guardrail: a mere 2x tail duplicate (12K saved vs 12K surviving rewrite -> 3.6K < 12K) must stay deferred
    const twoCopyMsgs: BiliMessage[] = [
        ...messages.slice(0, stableBoundaryIndex),
        makeGoogleToolCall("tc_2x_0", "c2x_0", "read_file", { path: "src/two_copy.ts", StartLine: 1, EndLine: 300 }),
        makeGoogleToolResult("tr_2x_0", "c2x_0", "read_file", bigTailBody),
        makeGoogleToolCall("tc_2x_1", "c2x_1", "read_file", { path: "src/two_copy.ts", StartLine: 1, EndLine: 300 }),
        makeGoogleToolResult("tr_2x_1", "c2x_1", "read_file", bigTailBody),
        { id: "u_end_2", role: "user", contentType: "text", text: "Continue" },
    ];
    const twoCopyRes = applyBatchPrunePass(twoCopyMsgs, {
        config: {
            enabled: true,
            dedupReads: true,
            dedupCommands: false,
            purgeErrorInputs: false,
            shedOldMedia: false,
            snipEnabled: false,
            preserveRecentMessages: 1,
            minCooldownTurns: 8,
            minSavingsTokens: 8_000,
            horizonTurns: 6,
        },
        ledger: createBatchPruneLedger(),
        foldJustCommitted: false,
        cachedPrefixTokens: 300_000,
        priceProfile: { w: 1, r: 0.05, q: 5 },
    });
    assert.equal(twoCopyRes.gateReason, "cadoc-unprofitable", "2x tail duplicate losing money under r=0.05/H=6 must stay deferred");
    assert.equal(twoCopyRes.committedNow, 0);

    // Counter-guard: direct evaluateBatchCommitGate with omitted affectedPrefixTokens stays strictly full-prefix
    const fullPrefixReject = evaluateBatchCommitGate({
        foldJustCommitted: false,
        pendingSavingsTokens: 30_000,
        cachedPrefixTokens: 300_000,
        turnsSinceLastCommit: 20,
        config: { minCooldownTurns: 8, minSavingsTokens: 8_000, horizonTurns: 6 },
        priceProfile: { w: 1, r: 0.05, q: 5 },
    });
    assert.equal(fullPrefixReject.allow, false);
    assert.equal(fullPrefixReject.reason, "cadoc-unprofitable");
});

test("TTL calibration resists a single isolated sleep/wake warm outlier while still protecting corroborated multi-sample long-TTL tails", () => {
    _resetTtlCalibrationForTest();
    try {
        const origin = "https://daily-cloudcode-pa.googleapis.com";
        const min = 60_000;
        let ts = 1_700_000_000_000;

        // 1. Mature 4m-TTL bucket (12 warm <= 226s + 10 clean cold 260s..500s) hit by ONE 30m rogue warm outlier
        const hydro = "gemini-4-hydrogen-xhigh";
        for (const sec of [60, 75, 90, 105, 120, 140, 160, 175, 188, 195, 212, 226]) {
            recordTtlObservation({ upstream: origin, model: hydro, gapMs: sec * 1_000, outcome: "warm", ts: (ts += 1_000) });
        }
        for (const sec of [260, 280, 300, 320, 340, 360, 390, 420, 450, 500]) {
            recordTtlObservation({ upstream: origin, model: hydro, gapMs: sec * 1_000, outcome: "cold", ts: (ts += 1_000) });
        }
        const beforeOutlier = getConfirmedColdThresholdMs(origin, hydro);
        assert.ok(beforeOutlier, "baseline mature bucket must calibrate");
        assert.equal(beforeOutlier.warmBoundMs, 226_000);

        // Inject ONE isolated 30-min (1800s = 7.96x secondMax) sleep/wake outlier
        recordTtlObservation({ upstream: origin, model: hydro, gapMs: 1_800_000, outcome: "warm", ts: (ts += 1_000) });
        const afterOutlier = getConfirmedColdThresholdMs(origin, hydro);
        assert.ok(afterOutlier, "single isolated warm outlier must NOT blind mature TTL calibration");
        assert.equal(afterOutlier.warmBoundMs, 226_000);
        assert.equal(afterOutlier.thresholdMs, beforeOutlier.thresholdMs);

        // 2. Guardrail: real multi-sample long-TTL tail (live gemini-4-neon shape: 564s, 684s, 807s, 1109s, 1639s; ratio 1.48x < 2.5x)
        //    with early mid-window cold noise (68s..234s) MUST still return null (never prematurely prune real 27m hot cache!)
        const neon = "gemini-4-neon-xhigh";
        for (const sec of [65, 90, 120, 180, 300, 564, 684, 807, 1109, 1639]) {
            recordTtlObservation({ upstream: origin, model: neon, gapMs: sec * 1_000, outcome: "warm", ts: (ts += 1_000) });
        }
        for (const sec of [68, 128, 129, 220, 234]) {
            recordTtlObservation({ upstream: origin, model: neon, gapMs: sec * 1_000, outcome: "cold", ts: (ts += 1_000) });
        }
        assert.equal(
            getConfirmedColdThresholdMs(origin, neon),
            null,
            "corroborated multi-sample long-TTL tail with early cold noise must stay conservatively uncalibrated (null)",
        );
    } finally {
        _resetTtlCalibrationForTest();
    }
});
