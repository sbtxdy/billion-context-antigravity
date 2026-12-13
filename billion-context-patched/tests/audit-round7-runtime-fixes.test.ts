import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
    assignRefs,
    createCore,
    defaultConfig,
    emptyRefMap,
    storeOriginal,
    type Config,
    type CoreMessage,
} from "acp-kernel";
import { getCacheLedger } from "../src/cache-ledger.ts";
import {
    adoptContentStore,
    contentStoreOf,
    normalizeRetrieveRef,
    retrieveCallKey,
    storeEffectiveCcr,
} from "../src/ccr-store.ts";
import { SessionStore } from "../src/persist.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import {
    runCompressLoop,
    type CompressLoopAdapter,
    type LoopCtx,
    type ParsedStreamEvent,
} from "../src/loop/core.ts";
import { createSession } from "../src/session.ts";
import { gcSessionFiles } from "../src/session-gc.ts";
import {
    hasBackgroundIntegrityInflight,
    scheduleBackgroundIntegrityCheck,
    waitForBackgroundIntegrityIdle,
} from "../src/storage/integrity-check.ts";
import { computeFoldCreditTokens } from "../src/fold-credit.ts";
import { applyRanges, type RewriteCtx } from "../src/stream.ts";
import { CALIBRATION_PROVENANCE_TEXT_ONLY } from "../src/util.ts";
import { rmrf } from "./tmp-rm.ts";

function makeText(tag: string, chars: number): string {
    const unit = `${tag}: payload line with diagnostics and metrics 0123456789\n`;
    return unit.repeat(Math.max(1, Math.ceil(chars / unit.length))).slice(0, chars);
}

function emptyStream(): ReadableStream<Uint8Array> {
    return new ReadableStream({ start(c) { c.close(); } });
}

function makeFakeLoopAdapter(rounds: ParsedStreamEvent[][]): {
    adapter: CompressLoopAdapter;
    builtRequests: Array<{ roundIdx: number; msgs: CoreMessage[] }>;
} {
    let parseIdx = 0;
    const builtRequests: Array<{ roundIdx: number; msgs: CoreMessage[] }> = [];
    const adapter: CompressLoopAdapter = {
        buildRequest(coreMessages, _systemPrompt, requestBody) {
            builtRequests.push({ roundIdx: builtRequests.length + 1, msgs: coreMessages.map((m) => ({ ...m })) });
            return { ...requestBody, _round: builtRequests.length };
        },
        async *parseStream(_upstream, _round) {
            const events = rounds[parseIdx++] ?? [];
            for (const ev of events) yield ev;
        },
        emitText: (delta) => Buffer.from(`TEXT:${delta}\n`),
        emitToolCall: (call) => Buffer.from(`TC:${call.name}:${call.callId}\n`),
        emitMarker: (toolName, result) => Buffer.from(`MARKER:${toolName}:${result}\n`),
        emitCompletion: () => Buffer.from("DONE\n"),
        emitError: (msg) => Buffer.from(`ERR:${msg}\n`),
    };
    return { adapter, builtRequests };
}

test("Fix 1: startup session-gc defers until background quick_check completes and periodic gc skips while inflight", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-r7-gc-"));
    const prevStorageUnified = process.env.BILI_STORAGE_UNIFIED;
    process.env.BILI_STORAGE_UNIFIED = "sqlite";
    try {
        // 1a. Real background quick_check worker signals waitForBackgroundIntegrityIdle cleanly.
        const dbPath = path.join(dir, "sample.db");
        const db = new DatabaseSync(dbPath);
        db.exec("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT); INSERT INTO kv VALUES ('a', '1');");
        db.close();

        assert.equal(await waitForBackgroundIntegrityIdle(100), "idle");
        let verdict: boolean | undefined;
        scheduleBackgroundIntegrityCheck(dbPath, (ok) => {
            verdict = ok;
        });
        assert.equal(hasBackgroundIntegrityInflight(), true, "background quick_check should register inflight immediately");
        const waitOutcome = await waitForBackgroundIntegrityIdle(15_000);
        assert.equal(waitOutcome, "idle", "waitForBackgroundIntegrityIdle must resolve idle once worker finishes");
        assert.equal(hasBackgroundIntegrityInflight(), false, "inflight set must clear after worker completion");
        assert.equal(verdict, true, "healthy sqlite db quick_check must report ok");

        // 1b. gcSessionFiles defers startup sweep against a real SQLite SessionStore until waitForIntegrityIdle resolves.
        const staleDir = path.join(dir, "sessions");
        mkdirSync(staleDir, { recursive: true });
        const now = Date.now();
        const oldTs = now - 40 * 86_400_000;
        let store: SessionStore | null = new SessionStore({ dir: staleDir, debounceMs: 0, enabled: true });
        try {
            const staleSess = createSession("stale-one");
            staleSess.lastSeen = oldTs;
            staleSess.meta = { protocol: "google", upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com" };
            staleSess.stats.requests = 2;
            staleSess.stats.inputTokens = 4_000;
            staleSess.stats.lastInputTokens = 2_000;
            staleSess.stats.contextTokens = 2_000;
            staleSess.state.messageRefs = assignRefs(
                [{ id: "u1", role: "user", contentType: "text", text: "stale session message" }],
                { existing: emptyRefMap(), nextIndex: 0 },
            ).map;
            await store.writeNow(staleSess);
            store.closeQuietly();
            store = null;

            const rawDb = new DatabaseSync(path.join(staleDir, "index.db"));
            try {
                rawDb.prepare("UPDATE sessions SET updated_at = ? WHERE session_id = 'stale-one'").run(oldTs);
            } finally {
                rawDb.close();
            }

            store = new SessionStore({ dir: staleDir, debounceMs: 0, enabled: true });

            // Periodic skip while quick_check is running leaves stale session untouched.
            const skipped = await gcSessionFiles({
                dir: staleDir,
                store,
                now,
                forceEnabled: true,
                maxAgeDays: 7,
                skipIfIntegrityInflight: true,
                isIntegrityInflight: () => true,
            });
            assert.equal(skipped.unifiedRemoved, 0, "periodic GC must skip when quick_check is inflight");
            assert.ok(store.loadSync("stale-one", staleSess.meta), "skipped periodic GC must not delete stale session");

            // Startup defer timeout skips safely without touching SQLite WAL.
            const timedOut = await gcSessionFiles({
                dir: staleDir,
                store,
                now,
                forceEnabled: true,
                maxAgeDays: 7,
                deferWhileIntegrityInflight: true,
                isIntegrityInflight: () => true,
                waitForIntegrityIdle: async () => "timeout",
            });
            assert.equal(timedOut.unifiedRemoved, 0, "timed-out startup GC wait must skip cleanly");
            assert.ok(store.loadSync("stale-one", staleSess.meta), "timed-out startup GC must leave session untouched");

            // Startup defer waits for idle, then executes GC cleanly.
            let releaseWait!: () => void;
            let waitStarted = false;
            let inflightFlag = true;
            const gcPromise = gcSessionFiles({
                dir: staleDir,
                store,
                now,
                forceEnabled: true,
                maxAgeDays: 7,
                deferWhileIntegrityInflight: true,
                isIntegrityInflight: () => inflightFlag,
                waitForIntegrityIdle: () =>
                    new Promise<"idle">((resolve) => {
                        waitStarted = true;
                        releaseWait = () => {
                            inflightFlag = false;
                            resolve("idle");
                        };
                    }),
            });
            await new Promise((r) => setTimeout(r, 20));
            assert.equal(waitStarted, true, "startup GC must await waitForIntegrityIdle");
            assert.ok(store.loadSync("stale-one", staleSess.meta), "stale session must NOT be deleted before quick_check completes");
            releaseWait();
            const completed = await gcPromise;
            assert.equal(completed.unifiedRemoved, 1, "startup GC must sweep stale session once quick_check finishes");
            assert.equal(store.loadSync("stale-one", staleSess.meta), null, "stale session must be removed after deferral completes");
        } finally {
            store?.closeQuietly();
        }
    } finally {
        if (prevStorageUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevStorageUnified;
        rmrf(dir);
    }
});

test("Fix 2: acp_retrieve normalizes dedup keys, warns on hitting 8/8 budget, and breaks consecutive paused-only rounds", async () => {
    // 2a. Normalization of # prefix and default maxLines=200
    assert.equal(normalizeRetrieveRef(" #m00072 "), "m00072");
    assert.equal(
        retrieveCallKey("#m00072", {}),
        retrieveCallKey("m00072", { maxLines: 200 }),
        "unsliced #m00072 and m00072 with maxLines must normalize to identical call key",
    );
    assert.equal(
        retrieveCallKey("#m00072", { lineStart: 1, lineEnd: 50 }),
        retrieveCallKey("m00072", { lineStart: 1, lineEnd: 50, maxLines: 200 }),
        "sliced default maxLines=200 must match omitted maxLines",
    );
    assert.notEqual(
        retrieveCallKey("m00072", { lineStart: 1, lineEnd: 50 }),
        retrieveCallKey("m00072", { lineStart: 51, lineEnd: 100 }),
        "distinct slices of same ref must remain distinct",
    );

    // 2b. Loop behavior: dedup '#m00001' vs 'm00001', emit BUDGET REACHED on hit #8, and break on 2nd consecutive paused-only round.
    const core = createCore();
    const cfg: Config = defaultConfig(512_000);
    const session = createSession("r7-retrieve-loop");
    storeEffectiveCcr(session, { enabled: true });
    let cs = contentStoreOf(session);
    for (let i = 1; i <= 12; i++) {
        const ref = `m${String(i).padStart(5, "0")}`;
        const text = makeText(`entry-${i}`, 600);
        cs = storeOriginal(cs, {
            ref,
            rawId: `raw_${ref}`,
            text,
            tokens: Math.ceil(text.length / 4),
            toolName: "run_command",
            kind: "command",
            head: `entry-${i}`,
        });
    }
    adoptContentStore(session, cs);

    const rounds: ParsedStreamEvent[][] = [
        // Round 1: 5 distinct refs + 1 normalized duplicate (#m00001 with maxLines:200) -> only 5 hits counted
        [
            { kind: "usage", inputTokens: 120_000, cachedTokens: 118_000, outputTokens: 50 },
            { kind: "tool_call", callId: "c1", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00001" }) },
            { kind: "tool_call", callId: "c2", name: "acp_retrieve", arguments: JSON.stringify({ ref: "#m00001", maxLines: 200 }) },
            { kind: "tool_call", callId: "c3", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00002" }) },
            { kind: "tool_call", callId: "c4", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00003" }) },
            { kind: "tool_call", callId: "c5", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00004" }) },
            { kind: "tool_call", callId: "c6", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00005" }) },
            { kind: "done", finishReason: "tool_calls" },
        ],
        // Round 2: 3 more distinct refs -> reaches 8/8 hits; 8th result must carry BUDGET REACHED notice
        [
            { kind: "usage", inputTokens: 125_000, cachedTokens: 120_000, outputTokens: 50 },
            { kind: "tool_call", callId: "c7", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00006" }) },
            { kind: "tool_call", callId: "c8", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00007" }) },
            { kind: "tool_call", callId: "c9", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00008" }) },
            { kind: "done", finishReason: "tool_calls" },
        ],
        // Round 3: stubborn model ignores BUDGET REACHED -> all paused (1st paused-only round: still re-requests once)
        [
            { kind: "usage", inputTokens: 128_000, cachedTokens: 124_000, outputTokens: 50 },
            { kind: "tool_call", callId: "c10", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00009" }) },
            { kind: "tool_call", callId: "c11", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00010" }) },
            { kind: "done", finishReason: "tool_calls" },
        ],
        // Round 4: stubborn model STILL emits paused calls -> 2nd consecutive paused-only round: must break without Round 5!
        [
            { kind: "usage", inputTokens: 129_000, cachedTokens: 127_000, outputTokens: 50 },
            { kind: "tool_call", callId: "c12", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00011" }) },
            { kind: "done", finishReason: "tool_calls" },
        ],
        // Round 5: must NEVER be reached
        [
            { kind: "text", delta: "SHOULD NOT REACH ROUND 5" },
            { kind: "done", finishReason: "stop" },
        ],
    ];

    const { adapter, builtRequests } = makeFakeLoopAdapter(rounds);
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(emptyStream(), { status: 200 })) as typeof fetch;
    const logs: string[] = [];
    const chunks: string[] = [];
    try {
        const ctx: LoopCtx = {
            core,
            config: cfg,
            messages: [{ id: "u1", role: "user", contentType: "text", text: "audit logs" }],
            session,
            log: (m) => logs.push(m),
            protocol: "google",
        };
        for await (const ch of runCompressLoop(
            emptyStream(),
            ctx,
            { contents: [] },
            { url: "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent", headers: {} },
            adapter,
            "sys",
        )) {
            chunks.push(ch.toString("utf8"));
        }

        // Round 2 request sees skipped duplicate for c2 (#m00001)
        const round2ToolResults = builtRequests[0]!.msgs.filter((m) => m.contentType === "tool-result");
        const dupSkip = round2ToolResults.find((m) => (m.text ?? "").includes("acp_retrieve skipped: #m00001"));
        assert.ok(dupSkip, "normalized duplicate #m00001 in Round 1 must be skipped cleanly");

        // Round 3 request sees BUDGET REACHED appended to the 8th hit (c9 / m00008)
        const round3ToolResults = builtRequests[1]!.msgs.filter((m) => m.contentType === "tool-result");
        const budgetReached = round3ToolResults.find((m) => (m.text ?? "").includes("BUDGET REACHED (8/8 hits this turn)"));
        assert.ok(budgetReached, "8th delivered acp_retrieve must carry BUDGET REACHED proactive notice");

        // Round 4 request happened (1st paused-only round re-requested once), but Round 5 was blocked!
        assert.equal(builtRequests.length, 3, "must build Round 2, Round 3, and Round 4 only — breaking before Round 5");
        assert.ok(
            logs.some((l) => l.includes("2 consecutive paused/skipped-only retrieve/search rounds")),
            "must log consecutive paused-only breaker",
        );
        assert.equal(chunks.join("").includes("SHOULD NOT REACH ROUND 5"), false, "Round 5 must never execute");
    } finally {
        globalThis.fetch = origFetch;
    }
});

test("Fix 3: computeFoldCreditTokens and applyRanges calibrate compressCreditTokens with conservative bounds", () => {
    const origin = "https://daily-cloudcode-pa.googleapis.com";

    // Uncalibrated / missing provenance / wrong origin / non-usage all preserve legacy raw liveTokensCompressed
    assert.equal(
        computeFoldCreditTokens({
            liveTokensCompressed: 10_000,
            viewTokens: 20_000,
            postCtx: 10_000,
            preFoldUsageTokens: 120_000,
            lastInputTokensSource: "usage",
            kFactor: undefined,
            kOrigin: origin,
            upstreamOrigin: origin,
        }),
        10_000,
    );
    assert.equal(
        computeFoldCreditTokens({
            liveTokensCompressed: 10_000,
            viewTokens: 20_000,
            postCtx: 10_000,
            preFoldUsageTokens: 120_000,
            lastInputTokensSource: "usage",
            kFactor: 1.5,
            kOrigin: "https://other.example.com",
            upstreamOrigin: origin,
        }),
        10_000,
    );
    assert.equal(
        computeFoldCreditTokens({
            liveTokensCompressed: 10_000,
            viewTokens: 20_000,
            postCtx: 10_000,
            preFoldUsageTokens: 120_000,
            lastInputTokensSource: "estimate",
            kFactor: 1.5,
            kOrigin: origin,
            upstreamOrigin: origin,
        }),
        10_000,
    );

    // Real Gemini 4 large fold (45b9ecfd): preFold=422_734, live=261_397, view=281_128, postCtx=19_731, k=1.44
    // Bounded safely by Math.round(422_734 * (261_397 / 281_128) * 0.90) = 353_758 -> post=68_976 (vs uncalibrated 161_337)
    const credit45b = computeFoldCreditTokens({
        liveTokensCompressed: 261_397,
        viewTokens: 281_128,
        postCtx: 19_731,
        preFoldUsageTokens: 422_734,
        lastInputTokensSource: "usage",
        kFactor: 1.44,
        kOrigin: origin,
        upstreamOrigin: origin,
    });
    assert.equal(credit45b, 353_758);
    assert.equal(422_734 - credit45b, 68_976);

    // Real Gemini 4 partial fold (9175a622): preFold=318_559, live=92_936, view=193_349, postCtx=100_360, k=1.45
    const creditPartial = computeFoldCreditTokens({
        liveTokensCompressed: 92_936,
        viewTokens: 193_349,
        postCtx: 100_360,
        preFoldUsageTokens: 318_559,
        lastInputTokensSource: "usage",
        kFactor: 1.45,
        kOrigin: origin,
        upstreamOrigin: origin,
    });
    assert.equal(creditPartial, Math.round(92_936 * 1.45));

    // Dense tokenizer (k < 1): scales down conservatively so post-fold usage is never underestimated
    const creditDense = computeFoldCreditTokens({
        liveTokensCompressed: 40_000,
        viewTokens: 80_000,
        postCtx: 40_000,
        preFoldUsageTokens: 60_000,
        lastInputTokensSource: "usage",
        kFactor: 0.75,
        kOrigin: origin,
        upstreamOrigin: origin,
    });
    assert.equal(creditDense, 30_000);

    // End-to-end applyRanges check: calibrated credit reduces lastInputTokens & compressCreditTokens
    // while keeping lastCompress.tokensCompressed and cache-ledger S in live-wire space.
    const core = createCore();
    const cfg: Config = defaultConfig(512_000);
    const session = createSession("r7-calibrated-credit");
    session.metadata.lastModel = "gemini-4-hydrogen-xhigh";
    session.metadata.upstreamOrigin = origin;
    session.stats.lastInputTokens = 180_000;
    session.stats.lastInputTokensSource = "usage";
    session.stats.calibratedEstimate = 1.5;
    session.stats.calibratedEstimateOrigin = origin;
    session.stats.calibratedEstimateModel = "gemini-4-hydrogen-xhigh";
    session.stats.calibratedEstimateProvenance = CALIBRATION_PROVENANCE_TEXT_ONLY;

    const msgs: CoreMessage[] = [
        { id: "m1", role: "user", contentType: "text", text: makeText("u1", 40_000) },
        { id: "m2", role: "assistant", contentType: "text", text: makeText("a1", 40_000) },
        { id: "m3", role: "user", contentType: "text", text: makeText("u2", 40_000) },
        { id: "m4", role: "assistant", contentType: "text", text: makeText("a2", 40_000) },
        { id: "m5", role: "user", contentType: "text", text: "recent user prompt" },
        { id: "m6", role: "assistant", contentType: "text", text: "recent assistant reply" },
    ];
    session.state.messageRefs = assignRefs(msgs, { existing: emptyRefMap(), nextIndex: 0 }).map;
    const logs: string[] = [];
    const ctx: RewriteCtx = {
        core,
        config: cfg,
        messages: msgs,
        compressMessages: msgs,
        session,
        log: (m) => logs.push(m),
        upstreamOrigin: origin,
    };
    const res = applyRanges(
        parseCompressInput({
            content: [{
                startId: "m00001",
                endId: "m00004",
                summary: "Concise calibrated fold summary covering m00001..m00004 user asks, assistant analysis, and verified state.",
            }],
        }),
        ctx,
    );
    assert.equal(res.outcome, "applied", res.text);
    const liveSaved = session.lastCompress!.tokensCompressed;
    assert.ok(liveSaved >= 29_000 && liveSaved <= 42_000, `expected liveSaved 30K-40K, got ${liveSaved}`);
    assert.ok(
        session.stats.compressCreditTokens > liveSaved * 1.4,
        `expected calibrated credit > 1.4x raw (${liveSaved}), got ${session.stats.compressCreditTokens}`,
    );
    assert.equal(
        session.stats.lastInputTokens,
        180_000 - session.stats.compressCreditTokens,
        "lastInputTokens must deduct the calibrated compressCreditTokens",
    );
    const ledger = getCacheLedger(session);
    assert.equal(ledger.folds[0]!.S, liveSaved, "cache-ledger S must stay in live-wire space");
    assert.ok(logs.some((l) => l.includes("[acp-compress-credit] calibrated credit=")), "must log calibrated credit line");
});
