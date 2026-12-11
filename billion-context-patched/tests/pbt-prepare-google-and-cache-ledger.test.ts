import assert from "node:assert/strict";
import type http from "node:http";
import { test } from "node:test";
import {
    createCore,
    defaultConfig,
    resolvePrompts,
    type Config,
    type CoreMessage,
} from "acp-kernel";
import { googleToCore, type GoogleContent, type GoogleRequestBody } from "acp-kernel/wire";
import {
    buildSessionCacheReport,
    noteForwardedBody,
    noteInboundMessages,
    recordCacheFoldsFromBlocks,
    settleUsageReport,
    withCacheCapture,
} from "../src/cache-ledger.ts";
import { applyCompressSettings } from "../src/compress-settings.ts";
import { loadOptions, type ProxyOptions } from "../src/config.ts";
import { noteSystemPromptFingerprint } from "../src/fold-reconcile.ts";
import {
    _setInvariantJudgeForTest,
    activeCcrStoredRefs,
    activeSanctionedRewriteIds,
    maybeRunInvariantJudge,
    type JudgeVerdict,
} from "../src/invariant-judge.ts";
import { measureGoogleRebuild } from "../src/server/token-estimate.ts";
import { prepareGoogle } from "../src/server/prepare-google.ts";
import { _resetSessionsForTest, createSession, getSession } from "../src/session.ts";

function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

test("rebuild size probes preserve nudge stamps, pruning ledger, content store and request count", () => {
    const core = createCore();
    const rng = mulberry32(190341);
    for (let trial = 0; trial < 18; trial++) {
        const window = 7000 + Math.floor(rng() * 1000);
        const config = applyCompressSettings(defaultConfig(window), window, {
            batchPrune: { enabled: true, snipEnabled: true },
            ccr: { enabled: true, minToolTokens: 100 },
        }) as Config;
        const session = createSession("size-probe-" + trial);
        session.contentStore = { version: 1, byRef: {}, byHash: {} };
        session.stats.lastInputTokens = window + 1;
        session.stats.lastInputTokensSource = "usage";
        const parsed: GoogleRequestBody = { contents: [
            { role: "user", parts: [{ text: "begin" }] },
            { role: "model", parts: [{ functionCall: { name: "read_file", args: { path: "/fixture" } } }] },
            { role: "user", parts: [{ functionResponse: { name: "read_file", response: { output: "fixture ".repeat(9000 + trial) } } }] },
        ] };
        const snapshot = () => JSON.stringify([session.state, session.metadata, session.contentStore, session.stats]);
        const before = snapshot();
        assert.ok(measureGoogleRebuild(parsed, core, config, session) > 0);
        assert.equal(snapshot(), before);
    }
});

test("PBT: prepareGoogle recovers trailing turns swallowed by stale blocks without model:model pairs or judge violations", async () => {
    _resetSessionsForTest();
    const rng = mulberry32(0x9a11b001);
    const verdicts: JudgeVerdict[] = [];
    _setInvariantJudgeForTest(true, (v) => verdicts.push(v));

    const limit = 200_000;
    const compress = {
        injectTool: true,
        injectNudge: false,
        maxContextLimit: "60%",
        emergencyThresholdPercent: "85%",
        outputHeadroomMaxPct: 0,
        batchPrune: { enabled: false },
        ccr: { enabled: false },
        reconcile: "off" as const,
    };
    const kernelConfig = applyCompressSettings(defaultConfig(limit), limit, compress) as Config;
    const opts = {
        ...loadOptions({}),
        upstream: "http://127.0.0.1:19998",
        compress,
        modelContextLimit: limit,
        kernelConfig,
    } as unknown as ProxyOptions;
    const reqStub = { headers: {} } as unknown as http.IncomingMessage;

    let userTrailHits = 0;
    let partialToolHits = 0;
    let fullToolHits = 0;

    try {
        for (let trial = 0; trial < 36; trial++) {
            const s = getSession(`pbt-pg-rec-${trial}`);
            s.stats.requests = 1;
            s.stats.lastInputTokens = 1_500;
            s.stats.lastInputTokensSource = "usage";

            const mode = trial % 3;
            const nCalls = 1 + Math.floor(rng() * 3);
            const prefix: GoogleContent[] = [
                { role: "user", parts: [{ text: `open-${trial}` }] },
                { role: "model", parts: [{ text: `ack-${trial}` }] },
                { role: "user", parts: [{ text: `topic-${trial}` }] },
                { role: "model", parts: [{ text: `reply-${trial}` }] },
            ];
            let contents: GoogleContent[];
            if (mode === 0) {
                contents = [...prefix, { role: "user", parts: [{ text: `trailing-user-${trial}` }] }];
                userTrailHits++;
            } else {
                const fcParts = Array.from({ length: nCalls }, (_, k) => ({
                    functionCall: { id: `call_${trial}_${k}`, name: "read_file", args: { Path: `f_${k}.ts` } },
                }));
                const frParts = Array.from({ length: nCalls }, (_, k) => ({
                    functionResponse: { id: `call_${trial}_${k}`, name: "read_file", response: { output: `ok-${k}` } },
                }));
                contents = [
                    ...prefix,
                    { role: "user", parts: [{ text: `inspect-${trial}` }] },
                    {
                        role: "model",
                        parts: [
                            { thought: true, thoughtSignature: `sig_${trial}`, text: "thinking" },
                            ...fcParts,
                        ],
                    },
                    { role: "user", parts: frParts },
                ];
                if (mode === 1) partialToolHits++;
                else fullToolHits++;
            }

            const body: GoogleRequestBody = { contents };
            const coreMsgs = googleToCore(body).msgs;
            s.state.lastPassIds = coreMsgs.map((m) => m.id);
            const anchorId = coreMsgs[2]!.id;
            const tailIds = mode === 0
                ? [coreMsgs[coreMsgs.length - 1]!.id]
                : mode === 1
                    ? [coreMsgs[4]!.id, ...coreMsgs.slice(-2).map((m) => m.id)]
                    : coreMsgs.slice(4).map((m) => m.id);

            s.state.blocks.push({
                blockId: "b1",
                runId: "r1",
                tier: 1,
                summary: `[Compressed conversation section]\nFolded ${trial}`,
                directMessageIds: [anchorId, ...tailIds],
                effectiveMessageIds: [anchorId, ...tailIds],
                directBlockIds: [],
                compressedTokens: 60,
                createdAt: 1000,
                survivedCount: 0,
                generation: "young",
                active: true,
            });

            const prep = await prepareGoogle(
                body,
                opts,
                createCore(),
                kernelConfig,
                resolvePrompts(),
                { toolPrompts: {}, promptSections: {}, nudgeSections: {} } as never,
                () => {},
                s,
                false,
                limit,
                "gemini-4-neon-xhigh",
                true,
                false,
                "http://127.0.0.1:19998",
                reqStub,
            );
            const outContents = (prep.parsedBody as GoogleRequestBody).contents ?? [];
            maybeRunInvariantJudge({
                parsed: prep.parsedBody as Record<string, unknown>,
                originalMessages: prep.judgeBaseline ?? prep.originalMessages,
                body: prep.body,
                protocol: "google",
                sessionId: s.id,
                coveredIds: new Set(s.state.blocks.filter((b) => b.active).flatMap((b) => b.effectiveMessageIds)),
                storedCcrRefs: activeCcrStoredRefs(s.contentStore),
                sanctionedRewrittenIds: new Set([
                    ...(activeSanctionedRewriteIds(s.metadata) ?? []),
                    ...(prep.sanctionedRewrittenIds ?? []),
                ]),
                ...(prep.sanctionedTailTexts?.length ? { sanctionedTailTexts: new Set(prep.sanctionedTailTexts) } : {}),
                ...(prep.sanctionedLatchedTexts?.length ? { sanctionedLatchedTexts: prep.sanctionedLatchedTexts } : {}),
            });
            assert.equal(outContents[outContents.length - 1]?.role, "user", `trial=${trial}: trailing turn must end with user`);
            for (let i = 1; i < outContents.length; i++) {
                assert.notEqual(
                    `${outContents[i - 1]!.role}:${outContents[i]!.role}`,
                    "model:model",
                    `trial=${trial}: consecutive model turns at ${i - 1}..${i}`,
                );
            }
            if (mode !== 0) {
                const lastModel = outContents[outContents.length - 2]!;
                const lastUser = outContents[outContents.length - 1]!;
                const fcIds = lastModel.parts.map((p) => p.functionCall?.id).filter(Boolean);
                const frIds = lastUser.parts.map((p) => p.functionResponse?.id).filter(Boolean);
                assert.deepEqual(fcIds, frIds, `trial=${trial}: restored call/result ids must pair in order`);
                assert.ok(lastModel.parts.some((p) => p.thoughtSignature === `sig_${trial}`), `trial=${trial}: thoughtSignature lost`);
            }
        }
        assert.equal(userTrailHits, 12);
        assert.equal(partialToolHits, 12);
        assert.equal(fullToolHits, 12);
        assert.ok(verdicts.length >= 36, `expected >=36 judge verdicts, got ${verdicts.length}`);
        for (const v of verdicts) {
            assert.equal(v.ok, true, `judge violation: ${JSON.stringify(v.violations)}`);
        }
    } finally {
        _setInvariantJudgeForTest(false);
        _resetSessionsForTest();
    }
});

test("PBT: cache-ledger conserves totals.balanced=true and suppresses phantom seams across ephemeral loop rollbacks, folds, and key flips", async () => {
    _resetSessionsForTest();
    const rng = mulberry32(0x9a11c002);
    let ephemeralLoopHits = 0;
    let foldHits = 0;
    let largeBodyHits = 0;
    let sysFlipHits = 0;

    try {
        for (let trial = 0; trial < 45; trial++) {
            const s = createSession(`pbt-ledger-${trial}`);
            const preLen = 11 + Math.floor(rng() * 14) * 2; // odd length -> ends on user
            const baseMsgs = Array.from({ length: preLen }, (_, i) => ({
                role: i % 2 === 0 ? "user" : "model",
                parts: [{ text: `turn-${trial}-${i} ` + "p".repeat(i === preLen - 1 && rng() < 0.35 ? 2500 : 32) }],
            }));
            const inboundBase: CoreMessage[] = baseMsgs.map((m, i) => ({
                id: `m_${trial}_${i}`,
                role: m.role === "model" ? "assistant" : "user",
                contentType: "text",
                text: m.parts[0]!.text,
            }));

            let sysVer = 1;
            const padHuge = rng() < 0.25 ? "H".repeat(520_000) : "";
            if (padHuge) largeBodyHits++;

            let curMsgs = baseMsgs;
            if (rng() < 0.7) {
                // One client request whose internal loop runs Round 1 -> Round 2 (loop frames)
                const loopPairs = 2 + Math.floor(rng() * 6);
                const loopTail = Array.from({ length: loopPairs }, (_, k) => [
                    { role: "model", parts: [{ functionCall: { id: `lc_${k}`, name: "acp_retrieve", args: { ref: `m0000${k + 1}` } } }] },
                    { role: "user", parts: [{ functionResponse: { id: `lc_${k}`, name: "acp_retrieve", response: { output: "ok" } } }] },
                ]).flat();
                const loopMsgs = [...curMsgs, ...loopTail];
                await withCacheCapture(s, async () => {
                    noteSystemPromptFingerprint(s, `sys-${sysVer}${padHuge}`, { sessionId: s.id, log: () => {} });
                    const p1 = { contents: baseMsgs, systemInstruction: { parts: [{ text: `sys-${sysVer}${padHuge}` }] } };
                    noteForwardedBody(s, JSON.stringify(p1), baseMsgs.length, `k_${trial}`, undefined, p1);
                    noteInboundMessages(s, inboundBase);
                    settleUsageReport(s, { total: 120_000, reportedCached: 110_000, output: 30, protocol: "google", upstream: "http://u" });

                    const pLoop = { contents: loopMsgs, systemInstruction: { parts: [{ text: `sys-${sysVer}${padHuge}` }] } };
                    noteForwardedBody(s, JSON.stringify(pLoop), loopMsgs.length, `k_${trial}`, undefined, pLoop);
                    settleUsageReport(s, { total: 145_000, reportedCached: 132_000, output: 20, protocol: "google", upstream: "http://u" });
                });

                const followUpText = "continue " + "q".repeat(rng() < 0.5 ? 20 : 180);
                const nextMsgs = [
                    ...curMsgs.slice(0, preLen - 1),
                    { role: "user", parts: [{ text: curMsgs[preLen - 1]!.parts[0]!.text }, { text: followUpText }] },
                ];
                await withCacheCapture(s, async () => {
                    const pNext = { contents: nextMsgs, systemInstruction: { parts: [{ text: `sys-${sysVer}${padHuge}` }] } };
                    noteForwardedBody(s, JSON.stringify(pNext), nextMsgs.length, `k_${trial}`, undefined, pNext);
                    noteInboundMessages(s, [
                        ...inboundBase,
                        { id: `mark_${trial}`, role: "assistant", contentType: "text", text: "[marker]" },
                        { id: `fu_${trial}`, role: "user", contentType: "text", text: followUpText },
                    ]);
                    settleUsageReport(s, { total: 120_800, reportedCached: 8_000, output: 25, protocol: "google", upstream: "http://u" });
                });
                curMsgs = nextMsgs;
                ephemeralLoopHits++;
            } else {
                await withCacheCapture(s, async () => {
                    noteSystemPromptFingerprint(s, `sys-${sysVer}${padHuge}`, { sessionId: s.id, log: () => {} });
                    const p1 = { contents: baseMsgs, systemInstruction: { parts: [{ text: `sys-${sysVer}${padHuge}` }] } };
                    noteForwardedBody(s, JSON.stringify(p1), baseMsgs.length, `k_${trial}`, undefined, p1);
                    noteInboundMessages(s, inboundBase);
                    settleUsageReport(s, { total: 120_000, reportedCached: 110_000, output: 30, protocol: "google", upstream: "http://u" });
                });
            }

            // Optional fold step
            if (rng() < 0.6) {
                foldHits++;
                const blk = {
                    blockId: "b1",
                    runId: "r1",
                    tier: 1 as const,
                    summary: "Folded earlier turns",
                    directMessageIds: inboundBase.slice(2, 6).map((m) => m.id),
                    effectiveMessageIds: inboundBase.slice(2, 6).map((m) => m.id),
                    directBlockIds: [],
                    compressedTokens: 120,
                    createdAt: Date.now(),
                    survivedCount: 0,
                    generation: "young" as const,
                    active: true,
                };
                recordCacheFoldsFromBlocks(s, [blk]);
                curMsgs = [...curMsgs.slice(0, 2), { role: "user", parts: [{ text: "[Compressed conversation section]\nFolded earlier turns" }] }, ...curMsgs.slice(6)];
                await withCacheCapture(s, async () => {
                    const pFold = { contents: curMsgs, systemInstruction: { parts: [{ text: `sys-${sysVer}${padHuge}` }] } };
                    noteForwardedBody(s, JSON.stringify(pFold), curMsgs.length, `k_${trial}`, undefined, pFold);
                    settleUsageReport(s, { total: 115_000, reportedCached: 9_000, output: 20, protocol: "google", upstream: "http://u" });
                });
            }

            // Optional system prompt flip
            if (rng() < 0.45) {
                sysVer++;
                sysFlipHits++;
                await withCacheCapture(s, async () => {
                    noteSystemPromptFingerprint(s, `sys-${sysVer}${padHuge}`, { sessionId: s.id, log: () => {} });
                    const next = [...curMsgs, { role: "model", parts: [{ text: "ok" }] }, { role: "user", parts: [{ text: "after sys flip" }] }];
                    const pSys = { contents: next, systemInstruction: { parts: [{ text: `sys-${sysVer}${padHuge}` }] } };
                    noteForwardedBody(s, JSON.stringify(pSys), next.length, `k_${trial}`, undefined, pSys);
                    settleUsageReport(s, { total: 125_000, reportedCached: 10_000, output: 15, protocol: "google", upstream: "http://u" });
                });
            }

            const rep = buildSessionCacheReport(s);
            assert.equal(rep.totals.balanced, true, `trial=${trial}: ledger totals must stay balanced`);
            assert.equal(rep.seam.suspects, 0, `trial=${trial}: explained transitions must not register as phantom seam suspects`);
        }

        assert.ok(ephemeralLoopHits >= 20);
        assert.ok(foldHits >= 15);
        assert.ok(largeBodyHits >= 5);
        assert.ok(sysFlipHits >= 10);
    } finally {
        _resetSessionsForTest();
    }
});
