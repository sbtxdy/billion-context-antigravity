import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
import {
    adoptContentStore,
    clearSessionRetrieveLoopState,
    commitRetrievalsWithRollback,
    contentStoreOf,
    getSessionExportedRetrievePath,
    rollbackCommittedRetrievals,
    storeEffectiveCcr,
} from "../src/ccr-store.ts";
import { auditCompressedBlock } from "../src/compress-audit.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import {
    buildVisibilityMarker,
    executeProxyTool,
    runCompressLoop,
    type CompressLoopAdapter,
    type LoopCtx,
    type ParsedStreamEvent,
} from "../src/loop/core.ts";
import { consumeAcpStatusBody, STATUS_REPORT_CLOSE, STATUS_REPORT_OPEN } from "../src/marker/status-body.ts";
import { stripRawStage } from "../src/marker/engine.ts";
import { SessionStore } from "../src/persist.ts";
import { prefixAffinity } from "../src/prefix-affinity.ts";
import { createSession } from "../src/session.ts";
import { gcSessionFiles } from "../src/session-gc.ts";
import { applyRanges } from "../src/stream.ts";
import { rmrf } from "./tmp-rm.ts";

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

async function runOneTurn(
    session: ReturnType<typeof createSession>,
    core: ReturnType<typeof createCore>,
    cfg: Config,
    rounds: ParsedStreamEvent[][],
): Promise<{
    builtRequests: Array<{ roundIdx: number; msgs: CoreMessage[] }>;
    logs: string[];
    chunks: string[];
}> {
    const { adapter, builtRequests } = makeFakeLoopAdapter(rounds);
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(emptyStream(), { status: 200 })) as typeof fetch;
    const logs: string[] = [];
    const chunks: string[] = [];
    try {
        const ctx: LoopCtx = {
            core,
            config: cfg,
            messages: [{ id: "u1", role: "user", contentType: "text", text: "inspect archive" }],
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
        return { builtRequests, logs, chunks };
    } finally {
        globalThis.fetch = origFetch;
    }
}

test("R8-1: cross-turn deferred acp_retrieve dedups immediate next turn, stays rollback-safe, and reuses session exported file path", async () => {
    const stateTmp = mkdtempSync(path.join(tmpdir(), "bili-r8-retrieve-"));
    const prevXdgState = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = stateTmp;
    try {
        const core = createCore();
        const cfg: Config = defaultConfig(512_000);
        const session = createSession("r8-deferred-retrieve-guard");
        storeEffectiveCcr(session, { enabled: true, retrieveInlineTokens: 200 });
        const bigText = Array.from({ length: 120 }, (_, i) => `L-line-${i + 1}: payload content with diagnostic metrics 0123456789`).join("\n");
        let cs = contentStoreOf(session);
        cs = storeOriginal(cs, {
            ref: "m00032",
            rawId: "raw_m00032",
            text: bigText,
            tokens: Math.ceil(bigText.length / 4),
            toolName: "run_command",
            kind: "command",
            head: "big command dump",
        });
        adoptContentStore(session, cs);

        // Turn 1: parallel real tool call + sliced acp_retrieve -> deferred into pendingRetrievals with retrieveDedup
        const t1 = await runOneTurn(session, core, cfg, [[
            { kind: "usage", inputTokens: 100_000, cachedTokens: 95_000, outputTokens: 40 },
            { kind: "tool_call", callId: "r1", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00032", lineStart: 1, lineEnd: 10 }) },
            { kind: "tool_call", callId: "real1", name: "read_file", arguments: JSON.stringify({ Path: "src/app.ts" }) },
            { kind: "done", finishReason: "tool_calls" },
        ]]);
        assert.equal(t1.builtRequests.length, 0, "parallel real tool call returns directly to client");
        assert.equal(session.pendingRetrievals.length, 1);
        assert.ok(session.pendingRetrievals[0]!.retrieveDedup, "deferred acp_retrieve must carry retrieveDedup metadata");
        assert.equal(session.stats.retrieveHits, 1);

        // Commit on HTTP 2xx, then simulate 2xx stream truncation rollback -> dedup key must clear & item restored
        const rb = commitRetrievalsWithRollback(session, [session.pendingRetrievals[0]!.ref]);
        assert.ok(rb, "rollback handle returned");
        assert.equal(rollbackCommittedRetrievals(session, rb, "stream truncated"), true);
        assert.equal(session.pendingRetrievals.length, 1, "deferred item restored after 2xx failure");

        // Commit cleanly for Turn 2 delivery
        const rb2 = commitRetrievalsWithRollback(session, [session.pendingRetrievals[0]!.ref]);
        assert.ok(rb2);

        // Turn 2: immediately repeats identical slice AND requests a distinct slice -> identical slice skipped, distinct slice allowed
        const t2 = await runOneTurn(session, core, cfg, [
            [
                { kind: "usage", inputTokens: 104_000, cachedTokens: 100_000, outputTokens: 40 },
                { kind: "tool_call", callId: "r2_dup", name: "acp_retrieve", arguments: JSON.stringify({ ref: "#m00032", lineStart: 1, lineEnd: 10, maxLines: 200 }) },
                { kind: "tool_call", callId: "r2_new", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00032", lineStart: 11, lineEnd: 20 }) },
                { kind: "done", finishReason: "tool_calls" },
            ],
            [
                { kind: "text", delta: "done turn 2" },
                { kind: "done", finishReason: "stop" },
            ],
        ]);
        const r2ToolResults = t2.builtRequests[0]!.msgs.filter((m) => m.contentType === "tool-result");
        assert.ok(
            r2ToolResults.some((m) => (m.text ?? "").includes("just delivered in the preceding deferred result turn")),
            "identical deferred retrieve must be skipped in the immediately following turn",
        );
        assert.ok(
            r2ToolResults.some((m) => (m.text ?? "").includes("L11: L-line-11:")),
            "distinct slice on the same ref must still succeed",
        );
        assert.equal(session.stats.retrieveHits, 2, "only the distinct slice should increment retrieveHits");

        // Turn 3: unsliced retrieve exports full original to disk (parallel deferred path)
        await runOneTurn(session, core, cfg, [[
            { kind: "usage", inputTokens: 106_000, cachedTokens: 104_000, outputTokens: 40 },
            { kind: "tool_call", callId: "r3_full", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00032" }) },
            { kind: "tool_call", callId: "real3", name: "read_file", arguments: JSON.stringify({ Path: "src/app.ts" }) },
            { kind: "done", finishReason: "tool_calls" },
        ]]);
        const exportedPath = getSessionExportedRetrievePath(session, "m00032");
        assert.ok(exportedPath && existsSync(exportedPath), "unsliced retrieve must record verifiable session exported path");

        // Turn 4 (cross-turn): another acp_retrieve on m00032 (even with new slice) is skipped with exported file pointer
        const t4 = await runOneTurn(session, core, cfg, [
            [
                { kind: "usage", inputTokens: 108_000, cachedTokens: 106_000, outputTokens: 40 },
                { kind: "tool_call", callId: "r4_again", name: "acp_retrieve", arguments: JSON.stringify({ ref: "m00032", lineStart: 21, lineEnd: 30 }) },
                { kind: "done", finishReason: "tool_calls" },
            ],
            [
                { kind: "text", delta: "reading exported file" },
                { kind: "done", finishReason: "stop" },
            ],
        ]);
        const r4ToolResults = t4.builtRequests[0]!.msgs.filter((m) => m.contentType === "tool-result");
        assert.ok(
            r4ToolResults.some((m) => (m.text ?? "").includes("already exported in full") && (m.text ?? "").includes(exportedPath!)),
            "cross-turn retrieve on already-exported ref must point directly to disk file",
        );
        assert.equal(session.stats.retrieveHits, 3, "cross-turn skipped call must not re-fetch");

        // If the exported file is externally removed, pointer invalidates cleanly
        rmSync(exportedPath!, { force: true });
        assert.equal(getSessionExportedRetrievePath(session, "m00032"), undefined);
        clearSessionRetrieveLoopState(session);
    } finally {
        if (prevXdgState === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevXdgState;
        rmrf(stateTmp);
    }
});

test("R8-2: compress-audit suppresses broad-listing noise, merges suffix duplicates, and honors sibling blocks in multi-block compress", () => {
    const filler = "detailed code review notes and diagnostic context ".repeat(40);

    // 2a. Broad search listing (12 incidental files) must not crowd out targeted read/edit tool calls
    const msgs: CoreMessage[] = [
        {
            id: "m1",
            role: "tool",
            contentType: "tool-result",
            toolName: "mcp_agyrs_agyrs_batch_search",
            text: Array.from({ length: 12 }, (_, i) => `audit/file_${String(i).padStart(2, "0")}.rs:10: match`).join("\n") + "\n" + filler,
        },
        {
            id: "m2",
            role: "tool",
            contentType: "tool-result",
            toolName: "mcp_agyrs_agyrs_batch_search",
            text: Array.from({ length: 12 }, (_, i) => `audit/file_${String(i).padStart(2, "0")}.rs:20: match2`).join("\n"),
        },
        {
            id: "m3",
            role: "assistant",
            contentType: "tool-call",
            toolName: "read_file",
            text: JSON.stringify({ Path: "D:\\repo\\crates\\win32\\src\\iocp_reactor.rs" }),
        },
        {
            id: "m4",
            role: "assistant",
            contentType: "tool-call",
            toolName: "edit_file",
            text: JSON.stringify({ Path: "crates/shell/src/job.rs" }),
        },
        {
            id: "m5",
            role: "assistant",
            contentType: "text",
            text: "Reviewed crates/win32/src/iocp_reactor.rs and updated crates/shell/src/job.rs.",
        },
    ];
    const cleanReport = auditCompressedBlock(
        "b1",
        "Audited crates/win32/src/iocp_reactor.rs and fixed timeout handling in crates/shell/src/job.rs.",
        msgs,
        { config: { enabled: true, minSourceTokens: 100 } },
    );
    assert.equal(
        cleanReport.findings.filter((f) => f.code === "missing_paths").length,
        0,
        `broad search listings must not cause false missing_paths: ${JSON.stringify(cleanReport.findings)}`,
    );

    // 2b. Suffix duplicate merging: server/admin.ts and pkg/src/server/admin.ts count as one canonical path
    const suffixMsgs: CoreMessage[] = [
        { id: "s1", role: "assistant", contentType: "tool-call", toolName: "read_file", text: JSON.stringify({ Path: "pkg/src/server/admin.ts" }) },
        { id: "s2", role: "assistant", contentType: "text", text: `Checked server/admin.ts and pkg/src/loop/core.ts. ${filler}` },
        { id: "s3", role: "assistant", contentType: "tool-call", toolName: "read_file", text: JSON.stringify({ Path: "pkg/src/loop/core.ts" }) },
    ];
    const suffixMissing = auditCompressedBlock(
        "b-suf",
        "Reviewed internal logic without mentioning any file paths at all.",
        suffixMsgs,
        { config: { enabled: true, minSourceTokens: 100 } },
    );
    const sufDetails = suffixMissing.findings.find((f) => f.code === "missing_paths")?.details ?? [];
    assert.equal(
        sufDetails.filter((d) => d.endsWith("server/admin.ts")).length,
        1,
        `suffix duplicate paths must merge into one slot, got: ${JSON.stringify(sufDetails)}`,
    );

    // 2c. Multi-block applyRanges: path at tail of block 1 anchored in sibling block 2 passes; path missing from ALL blocks still warns
    const core = createCore();
    const cfg = defaultConfig(200_000) as Config & { compressAudit?: Record<string, unknown> };
    cfg.compressAudit = { enabled: true, mode: "warn", minSourceTokens: 100 };
    const session = createSession("r8-multi-block-audit");
    const hist: CoreMessage[] = [
        { id: "h1", role: "user", contentType: "text", text: `Audit alpha and beta modules. ${filler}` },
        { id: "h2", role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: "tc1", text: JSON.stringify({ Path: "src/alpha/core.ts" }) },
        { id: "h3", role: "tool", contentType: "tool-result", toolName: "read_file", toolCallId: "tc1", text: `src/alpha/core.ts implementation ${filler}` },
        { id: "h4", role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: "tc2", text: JSON.stringify({ Path: "src/beta/worker.ts" }) },
        { id: "h5", role: "tool", contentType: "tool-result", toolName: "read_file", toolCallId: "tc2", text: `src/beta/worker.ts implementation ${filler}` },
        { id: "h6", role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: "tc3", text: JSON.stringify({ Path: "src/beta/scheduler.ts" }) },
        { id: "h7", role: "tool", contentType: "tool-result", toolName: "read_file", toolCallId: "tc3", text: `src/beta/scheduler.ts implementation ${filler}` },
        { id: "h8", role: "assistant", contentType: "text", text: `Finished reading alpha and beta files. ${filler}` },
        { id: "h9", role: "user", contentType: "text", text: `Check gamma next. ${filler}` },
        { id: "h10", role: "assistant", contentType: "text", text: `Checking gamma module. ${filler}` },
        { id: "h11", role: "user", contentType: "text", text: `Check delta next. ${filler}` },
        { id: "h12", role: "assistant", contentType: "text", text: `Checking delta module. ${filler}` },
        { id: "h13", role: "user", contentType: "text", text: `Check epsilon next. ${filler}` },
        { id: "h14", role: "assistant", contentType: "text", text: `Checking epsilon module. ${filler}` },
        { id: "h15", role: "user", contentType: "text", text: `Now summarize. ${filler}` },
        { id: "h16", role: "assistant", contentType: "text", text: `Summarizing now. ${filler}` },
    ];
    const turn = core.processTurn({ messages: hist, state: session.state, config: cfg, tokenCount: 20_000, renderTags: "text-only" });
    session.state = turn.state;

    // Split across h1..h5 (contains beta/worker.ts at tail) and h6..h8 (mentions beta/worker.ts + beta/scheduler.ts)
    const res = applyRanges(
        parseCompressInput({
            content: [
                { startId: "m00001", endId: "m00005", topic: "Alpha", summary: "Audited src/alpha/core.ts initialization and invariants." },
                { startId: "m00006", endId: "m00008", topic: "Beta", summary: "Audited src/beta/worker.ts and src/beta/scheduler.ts retry loops." },
            ],
        }),
        { core, config: cfg, messages: turn.messages, session, log: () => {} },
    );
    assert.equal(res.outcome, "applied");
    assert.ok(res.text.includes("Compressed"), `expected real fold, got: ${res.text}`);
    assert.ok(!res.text.includes("missing_paths"), `sibling-anchored paths must not trigger missing_paths: ${res.text}`);

    // Genuine omission across ALL sibling blocks still warns
    const session2 = createSession("r8-multi-block-audit-miss");
    const turn2 = core.processTurn({ messages: hist, state: session2.state, config: cfg, tokenCount: 20_000, renderTags: "text-only" });
    session2.state = turn2.state;
    const resMiss = applyRanges(
        parseCompressInput({
            content: [
                { startId: "m00001", endId: "m00005", topic: "Part 1", summary: "Reviewed early module behavior and checked assumptions thoroughly." },
                { startId: "m00006", endId: "m00008", topic: "Part 2", summary: "Reviewed follow-up module logic and noted no critical issues." },
            ],
        }),
        { core, config: cfg, messages: turn2.messages, session: session2, log: () => {} },
    );
    assert.equal(resMiss.outcome, "applied");
    assert.ok(resMiss.text.includes("Compressed"), `expected real fold, got: ${resMiss.text}`);
    assert.ok(resMiss.text.includes("missing_paths"), `paths omitted from ALL sibling blocks must still warn: ${resMiss.text}`);
});

test("R8-3: acp_status visibility marker is compact single-line, legacy reports still strip, and identical in-turn acp_status deduplicates", () => {
    const longReport = [
        "ACTIVE SURFACE: 120 msgs · 180.5K est",
        "BILLED INPUT — 175.2K / 512.0K (34%) · cached 96%",
        "CONTEXT BREAKDOWN",
        "  tool: 140.0K",
        "  text: 35.2K",
        ...Array.from({ length: 120 }, (_, i) => `  m00${String(i + 1).padStart(3, "0")}  1.2K  tool`),
    ].join("\n");

    const marker = buildVisibilityMarker("acp_status", longReport);
    assert.equal(marker.trim().split("\n").length, 1, "acp_status visibility marker must stay single-line");
    assert.ok(marker.startsWith("\n📊 [ACP] acp_status: "), `unexpected marker format: ${marker}`);
    assert.ok(!marker.includes(STATUS_REPORT_OPEN), "must not emit multi-line [acp-status] body wrapper");
    assert.ok(!marker.includes("CONTEXT BREAKDOWN"), "must not dump report body into client chat history");

    // Replayed marker strips cleanly via #1029 without producing orphaned report body counts
    const replay = [{ role: "assistant", content: `${marker}Continuing work.` }];
    const counts = stripRawStage({ messages: replay }, "openai");
    assert.equal(counts.markerLines, 1);
    assert.equal(counts.statusBodies, 0);
    assert.equal((replay[0]!.content as string).trim(), "Continuing work.");

    // Legacy wrapped report bodies in existing sessions continue to strip cleanly
    const legacy = `Prefix.\n📊 [ACP] acp_status result:\n${STATUS_REPORT_OPEN}\nACTIVE SURFACE: 10 msgs\nCONTEXT BREAKDOWN\n  tool: 5K\n${STATUS_REPORT_CLOSE}\nAfter.`;
    const strippedLegacy = consumeAcpStatusBody(legacy);
    assert.equal(strippedLegacy.bodies, 1);
    assert.equal(strippedLegacy.text, "Prefix.\nAfter.");

    // In-turn dedup for identical acp_status at same foldEpoch
    const core = createCore();
    const cfg = defaultConfig(200_000);
    const session = createSession("r8-acp-status-dedup");
    const msgs: CoreMessage[] = [{ id: "u1", role: "user", contentType: "text", text: "check status" }];
    session.state = core.processTurn({ messages: msgs, state: session.state, config: cfg, tokenCount: 1000 }).state;
    const ctx: LoopCtx = { core, config: cfg, messages: msgs, session, log: () => {} };
    const deliveredKeys = new Set<string>();

    const first = executeProxyTool("acp_status", {}, ctx, "c1", undefined, deliveredKeys);
    assert.equal(first.outcome, "success");
    assert.ok(!first.text.startsWith("[acp_status skipped:"));

    const secondSame = executeProxyTool("acp_status", {}, ctx, "c2", undefined, deliveredKeys);
    assert.equal(secondSame.outcome, "success");
    assert.ok(secondSame.text.startsWith("[acp_status skipped:"), `identical in-turn acp_status must be skipped, got: ${secondSame.text}`);

    const diffArgs = executeProxyTool("acp_status", { view: "messages" }, ctx, "c3", undefined, deliveredKeys);
    assert.equal(diffArgs.outcome, "success");
    assert.ok(!diffArgs.text.startsWith("[acp_status skipped:"), "different args must not be skipped");

    // Advancing foldEpoch invalidates dedup key so post-compress status refresh runs normally
    session.transient = { ...(session.transient ?? {}), foldEpoch: 1 };
    const afterFold = executeProxyTool("acp_status", {}, ctx, "c4", undefined, deliveredKeys);
    assert.equal(afterFold.outcome, "success");
    assert.ok(!afterFold.text.startsWith("[acp_status skipped:"), "post-fold acp_status must execute fresh");
});

test("R8-4: unified session-gc prunes stale orphan prefix-affinity chains while preserving live and fresh entries", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-r8-orphan-aff-"));
    const prevStorageUnified = process.env.BILI_STORAGE_UNIFIED;
    process.env.BILI_STORAGE_UNIFIED = "sqlite";
    const liveId = `r8-live-${Date.now()}`;
    const staleOrphanId = `r8-stale-orphan-${Date.now()}`;
    const freshOrphanId = `r8-fresh-orphan-${Date.now()}`;
    let store: SessionStore | null = null;
    try {
        const sessDir = path.join(dir, "sessions");
        mkdirSync(sessDir, { recursive: true });
        store = new SessionStore({ dir: sessDir, debounceMs: 0, enabled: true });

        const now = Date.now();
        const oldTs = now - 10 * 86_400_000;
        const freshTs = now - 1 * 86_400_000;

        // Seed one live session in SQLite
        const liveSess = createSession(liveId);
        liveSess.lastSeen = now;
        liveSess.meta = { protocol: "google", upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com" };
        liveSess.state.messageRefs = assignRefs(
            [{ id: "u1", role: "user", contentType: "text", text: "live msg" }],
            { existing: emptyRefMap(), nextIndex: 0 },
        ).map;
        await store.writeNow(liveSess);

        prefixAffinity.importSnapshot([
            { sessionId: liveId, depth: 3, tailHash: "aa".repeat(8), itemHashes: ["11".repeat(8)], lastSeen: oldTs },
            { sessionId: staleOrphanId, depth: 2, tailHash: "bb".repeat(8), itemHashes: ["22".repeat(8)], lastSeen: oldTs },
            { sessionId: freshOrphanId, depth: 2, tailHash: "cc".repeat(8), itemHashes: ["33".repeat(8)], lastSeen: freshTs },
        ]);

        await gcSessionFiles({
            dir: sessDir,
            store,
            now,
            forceEnabled: true,
            maxAgeDays: 4,
            reconcileOrphanAffinities: true,
        });

        assert.ok(prefixAffinity.peekChain(liveId) !== undefined, "affinity chain backed by SQLite sessions row must be preserved");
        assert.ok(prefixAffinity.peekChain(freshOrphanId) !== undefined, "recent orphan affinity chain (< maxAgeDays) must be preserved");
        assert.equal(prefixAffinity.peekChain(staleOrphanId), undefined, "stale orphan affinity chain (> maxAgeDays, absent from sessions) must be pruned");
    } finally {
        prefixAffinity.forgetSessions([liveId, staleOrphanId, freshOrphanId]);
        store?.closeQuietly();
        if (prevStorageUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevStorageUnified;
        rmrf(dir);
    }
});
