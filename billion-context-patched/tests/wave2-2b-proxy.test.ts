import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
    createCore,
    defaultConfig,
    defaultPrompts,
    renderNudgeText,
    TIER2_COMPACT_RULES,
    TIER3_COMPACT_RULES,
    type CompressionBlock,
    type Config,
    type CoreMessage,
    type NudgeDecision,
} from "acp-kernel";
import { googleToCore, type BiliMessage, type GoogleContent, type GooglePart } from "acp-kernel/wire";
import { normalizeFilePath, pathCompareKey } from "../src/path-normalize.ts";
import {
    extractAntigravityMutationPaths,
    isAntigravityMutationTool,
    isAntigravityReadTool,
    isAntigravityShellTool,
    normalizeAntigravityToolName,
} from "../src/antigravity-tools.ts";
import { loadOptions, parseCompressSettings } from "../src/config.ts";
import {
    applyCompressSettings,
    GOOGLE_SLIM_NUDGE_DEFAULTS,
    mergeCompress,
} from "../src/compress-settings.ts";
import {
    applyBatchPrunePass,
    createBatchPruneLedger,
    READ_FILE_TOOL_BASENAMES,
    toolBasename,
} from "../src/batch-prune.ts";
import { analyzeCrossFoldRereads } from "../src/cross-fold-reread.ts";
import { groundRelativeDates } from "../src/compress-audit.ts";
import {
    extractTopSourcePaths,
    isNonVerifyingTool,
    normalizeBareToolName,
    summaryMentionsPath,
} from "../src/compress-audit-paths.ts";
import { countSystemAndToolsTokens, estimateWireOverhead } from "../src/server/budget.ts";
import { imageReserveFor } from "../src/server/image-budget.ts";
import {
    generationParamFp,
    getCacheLedger,
    learnedImageReserve,
    noteForwardedBody,
    noteForwardedImageFacts,
    settleUsageReport,
    withCacheCapture,
} from "../src/cache-ledger.ts";
import { createSession } from "../src/session.ts";
import { commitLatchedNudge, MAX_LATCHED_NUDGES, readLatchedNudges } from "../src/nudge-latch.ts";
import { prepareGoogle } from "../src/server/prepare-google.ts";
import type { ProxyOptions } from "../src/server.ts";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const CONFIG_JSON = path.join(REPO_ROOT, "bili-antigravity.json");

const countTokens = (text: string) => Math.ceil(text.length / 4);

function makeText(tag: string, chars: number): string {
    const unit = `${tag}: deterministic line 0123456789abcdef\n`;
    return unit.repeat(Math.max(1, Math.ceil(chars / unit.length))).slice(0, chars);
}

function makeCall(id: string, callId: string, toolName: string, args: Record<string, unknown>): BiliMessage {
    return {
        id,
        role: "assistant",
        contentType: "tool-call",
        toolName,
        toolCallId: callId,
        text: JSON.stringify(args),
        rawGoogleParts: [{ functionCall: { id: callId, name: toolName, args } }],
    };
}

function makeRes(id: string, callId: string, toolName: string, output: string, isError = false): BiliMessage {
    return {
        id,
        role: "tool",
        contentType: "tool-result",
        toolName,
        toolCallId: callId,
        toolIsError: isError || undefined,
        text: output,
        rawGoogleParts: [
            { functionResponse: { id: callId, name: toolName, response: isError ? { error: output } : { output } } },
        ],
    };
}

function makeUser(id: string, text: string): BiliMessage {
    return { id, role: "user", contentType: "text", text };
}

test("path-normalize: strips file:/// URIs, folds dot segments without losing drive/UNC roots, and case-folds Windows/UNC keys", () => {
    assert.equal(normalizeFilePath("file:///C%3A/Users/Demo/repo/src/../app.ts"), "c:/Users/Demo/repo/app.ts");
    assert.equal(normalizeFilePath("file:///D:/Work/./sub/../a.ts"), "d:/Work/a.ts");
    assert.equal(normalizeFilePath("file://localhost/E:/proj/src/index.ts"), "e:/proj/src/index.ts");
    assert.equal(normalizeFilePath("D:\\Repo\\Sub\\..\\File.TS"), "d:/Repo/File.TS");
    assert.equal(normalizeFilePath("d:/../escape.ts"), "d:/escape.ts");
    assert.equal(normalizeFilePath("\\\\Server\\Share\\dir\\..\\x.ts"), "//Server/Share/x.ts");
    assert.equal(normalizeFilePath("file://Server/Share/a/../b.ts"), "//Server/Share/b.ts");
    assert.equal(normalizeFilePath("./src/a/../b.ts"), "src/b.ts");

    assert.equal(pathCompareKey(normalizeFilePath("D:\\Repo\\Src\\Foo.ts")), "d:/repo/src/foo.ts");
    assert.equal(pathCompareKey(normalizeFilePath("d:/repo/src/foo.ts")), "d:/repo/src/foo.ts");
    assert.equal(pathCompareKey(normalizeFilePath("\\\\NAS\\Share\\Doc.MD")), "//nas/share/doc.md");
    assert.equal(pathCompareKey(normalizeFilePath("/home/User/File.ts")), "/home/User/File.ts");
});

test("antigravity-tools: normalizes prefixed MCP/namespaced names, classifies read/shell/mutation tools, and extracts multi-file mutation paths", () => {
    assert.equal(normalizeAntigravityToolName("mcp_agyrs_agyrs_read_slices"), "read_slices");
    assert.equal(normalizeAntigravityToolName("mcp_agyrs_apply_edits"), "apply_edits");
    assert.equal(normalizeAntigravityToolName("default_api:mcp_agyrs_agyrs_exec_batch"), "exec_batch");
    assert.equal(normalizeAntigravityToolName("mcp_win-explorer_explorer_show_files_inline"), "explorer_show_files_inline");
    assert.equal(normalizeAntigravityToolName("mcp_basic-memory_bm_read"), "bm_read");
    assert.equal(normalizeAntigravityToolName("mcp_basic_memory_bm_write"), "bm_write");
    assert.equal(normalizeAntigravityToolName("mcp_qmd_query"), "query");
    assert.equal(normalizeAntigravityToolName("agyrs_batch_search"), "batch_search");

    assert.equal(isAntigravityReadTool("mcp_agyrs_agyrs_read_slices"), true);
    assert.equal(isAntigravityReadTool("view_file_outline"), true);
    assert.equal(isAntigravityReadTool("view_code_item"), true);
    assert.equal(isAntigravityReadTool("open_file"), true);
    assert.equal(isAntigravityReadTool("run_command"), false);

    assert.equal(isAntigravityShellTool("mcp_agyrs_agyrs_exec_batch"), true);
    assert.equal(isAntigravityShellTool("mcp_agyrs_agyrs_exec"), true);
    assert.equal(isAntigravityShellTool("run_command"), true);
    assert.equal(isAntigravityShellTool("read_file"), false);

    for (const tool of [
        "edit_file",
        "replace_file_content",
        "multi_replace_file_content",
        "multi_edit",
        "patch_file",
        "mcp_agyrs_agyrs_apply_edits",
        "mcp_agyrs_agyrs_rename_symbol",
        "delete_file",
        "move_file",
        "rename_file",
        "write_file",
        "write_to_file",
    ]) {
        assert.equal(isAntigravityMutationTool(tool), true, `expected mutation tool: ${tool}`);
    }

    const extracted = extractAntigravityMutationPaths({
        cwd: "D:\\Repo",
        edits: [
            { path: "src\\a.ts", rename_to: "src\\b.ts" },
            { path: "file:///D%3A/Repo/src/./c.ts" },
        ],
    });
    assert.deepEqual(extracted.map(pathCompareKey), ["d:/repo/src/a.ts", "d:/repo/src/b.ts", "d:/repo/src/c.ts"]);

    assert.equal(READ_FILE_TOOL_BASENAMES.has("read_slices"), true);
    assert.equal(READ_FILE_TOOL_BASENAMES.has("view_file_outline"), true);
    assert.equal(READ_FILE_TOOL_BASENAMES.has("view_code_item"), true);
    assert.equal(READ_FILE_TOOL_BASENAMES.has("open_file"), true);
    assert.equal(toolBasename("mcp_agyrs_agyrs_read_slices"), "read_slices");
});

test("config plumbing: bili-antigravity.json, parseCompressSettings, mergeCompress, and applyCompressSettings wire cjkWeightedGates & partialPrefixCommit", () => {
    const raw = JSON.parse(readFileSync(CONFIG_JSON, "utf8")) as Record<string, any>;
    assert.equal(raw.compress.cjkWeightedGates, true);
    assert.equal(raw.compress.partialPrefixCommit, true);
    const excludeTools: string[] = raw.compress.ccr.excludeTools;
    for (const tool of [
        "mcp_agyrs_agyrs_inspect",
        "mcp_agyrs_agyrs_trace",
        "mcp_agyrs_agyrs_analyze",
        "mcp_agyrs_agyrs_changes",
        "mcp_agyrs_agyrs_code_actions",
        "mcp_agyrs_agyrs_verify_delta",
        "mcp_agyrs_agyrs_checkpoint",
        "mcp_agyrs_agyrs_rename_symbol",
        "invoke_subagent",
        "send_message",
        "view_file_outline",
        "view_code_item",
        "list_dir",
        "mcp_win-explorer_explorer_show_files_inline",
        "notify_user",
    ]) {
        assert.ok(excludeTools.includes(tool), `expected ${tool} in ccr.excludeTools`);
    }
    const agyProtected: string[] = raw.providers["https://daily-cloudcode-pa.googleapis.com"].compress.protectedLatestTools;
    assert.ok(agyProtected.includes("mcp_win-explorer_explorer_show_files_inline"));
    assert.ok(agyProtected.includes("notify_user"));

    assert.deepEqual(
        parseCompressSettings({ cjkWeightedGates: true, partialPrefixCommit: false }),
        { cjkWeightedGates: true, partialPrefixCommit: false },
    );
    assert.equal(parseCompressSettings({ cjkWeightedGates: "true" }), undefined);
    assert.equal(parseCompressSettings({ partialPrefixCommit: 1 }), undefined);

    const merged = mergeCompress(
        { cjkWeightedGates: true, partialPrefixCommit: true },
        { partialPrefixCommit: false },
        undefined,
    );
    assert.equal(merged.cjkWeightedGates, true);
    assert.equal(merged.partialPrefixCommit, false);

    const applied = applyCompressSettings(defaultConfig(200_000), 200_000, {
        cjkWeightedGates: true,
        partialPrefixCommit: true,
    });
    assert.equal(applied.compress.cjkWeightedGates, true);
    assert.equal(applied.compress.partialPrefixCommit, true);
});

test("batch-prune dedupReads: blocks dedup across intervening edits/renames/deletes (including Windows case variants) while allowing post-edit dedup", () => {
    const v1 = makeText("before-edit", 1400);
    const v2 = makeText("after-edit-read1", 1400);
    const v3 = makeText("after-edit-read2", 1400);
    const outline = makeText("outline-only", 900);

    const messages: BiliMessage[] = [
        makeUser("u1", "inspect and edit"),
        // File A: read1 -> edit_file (different case/slashes) -> read2 -> read3
        // read1 MUST stay (intervening edit), read2 CAN be deduped by read3
        makeCall("ca1", "call_a1", "read_file", { Path: "D:\\Repo\\Src\\Alpha.ts" }),
        makeRes("ra1", "call_a1", "read_file", v1),
        makeCall("ce1", "call_e1", "edit_file", { Path: "d:/repo/src/alpha.ts", Target: "x", Replacement: "y" }),
        makeRes("re1", "call_e1", "edit_file", "Edited"),
        makeCall("ca2", "call_a2", "read_file", { Path: "file:///d%3A/repo/src/./alpha.ts" }),
        makeRes("ra2", "call_a2", "read_file", v2),
        makeCall("ca3", "call_a3", "read_file", { Path: "d:\\repo\\src\\alpha.ts" }),
        makeRes("ra3", "call_a3", "read_file", v3),
        // File B: read1 -> apply_edits (non-overwrite patch) -> read2 => read1 MUST stay
        makeCall("cb1", "call_b1", "read_file", { Path: "d:\\repo\\src\\beta.ts" }),
        makeRes("rb1", "call_b1", "read_file", v1),
        makeCall("ceb", "call_eb", "mcp_agyrs_agyrs_apply_edits", {
            cwd: "D:\\Repo",
            edits: [{ path: "src/beta.ts", target: "a", replacement: "b" }],
        }),
        makeRes("reb", "call_eb", "mcp_agyrs_agyrs_apply_edits", "Applied 1 edit"),
        makeCall("cb2", "call_b2", "read_file", { Path: "d:/repo/src/beta.ts" }),
        makeRes("rb2", "call_b2", "read_file", v2),
        // File C: read1 -> rename_symbol -> read2 => read1 MUST stay
        makeCall("cc1", "call_c1", "read_file", { Path: "d:\\repo\\src\\gamma.ts" }),
        makeRes("rc1", "call_c1", "read_file", v1),
        makeCall("cec", "call_ec", "mcp_agyrs_agyrs_rename_symbol", { path: "d:/repo/src/gamma.ts", new_name: "foo" }),
        makeRes("rec", "call_ec", "mcp_agyrs_agyrs_rename_symbol", "Renamed"),
        makeCall("cc2", "call_c2", "read_file", { Path: "d:/repo/src/gamma.ts" }),
        makeRes("rc2", "call_c2", "read_file", v2),
        // File D: full read_file -> view_file_outline => outline MUST NOT supersede full read_file
        makeCall("cd1", "call_d1", "read_file", { Path: "d:\\repo\\src\\delta.ts" }),
        makeRes("rd1", "call_d1", "read_file", v1),
        makeCall("cd2", "call_d2", "view_file_outline", { AbsolutePath: "d:\\repo\\src\\delta.ts" }),
        makeRes("rd2", "call_d2", "view_file_outline", outline),
        makeUser("u2", "tail"),
    ];

    const res = applyBatchPrunePass(messages, {
        config: {
            enabled: true,
            dedupReads: true,
            dedupCommands: false,
            purgeErrorInputs: false,
            shedOldMedia: false,
            preserveRecentMessages: 1,
            minSavingsTokens: 100,
        },
        ledger: createBatchPruneLedger(),
        foldJustCommitted: true,
        nowMs: 1_700_000_000_000,
        countTokens,
    });

    const byId = new Map(res.messages.map((m) => [m.id, m.text ?? ""]));
    assert.equal(byId.get("ra1"), v1, "read before edit_file must NOT be deduped");
    assert.ok(byId.get("ra2")!.startsWith("[acp-pruned: superseded read of"), "post-edit read2 should be deduped by read3");
    assert.equal(byId.get("ra3"), v3, "latest read3 stays verbatim");
    assert.equal(byId.get("rb1"), v1, "read before apply_edits must NOT be deduped");
    assert.equal(byId.get("rc1"), v1, "read before rename_symbol must NOT be deduped");
    assert.equal(byId.get("rd1"), v1, "full read_file must NOT be superseded by view_file_outline");
});

test("cross-fold-reread: normalizes Windows case/URI paths and invalidates prior folded reads on apply_edits rename_to & rename_symbol", () => {
    const bodyA = makeText("alpha_body", 800);
    const bodyB = makeText("beta_body", 800);
    const msgs: BiliMessage[] = [
        makeCall("fc1", "c1", "read_file", { Path: "D:\\Repo\\Src\\Alpha.ts" }),
        makeRes("fr1", "c1", "read_file", bodyA),
        makeCall("fc2", "c2", "read_file", { Path: "D:\\Repo\\Src\\Beta.ts" }),
        makeRes("fr2", "c2", "read_file", bodyB),
        // Intervening rename_symbol on Alpha.ts (lowercase path) invalidates folded Alpha read
        makeCall("em1", "m1", "mcp_agyrs_agyrs_rename_symbol", { path: "d:/repo/src/alpha.ts", new_name: "alpha2" }),
        makeRes("er1", "m1", "mcp_agyrs_agyrs_rename_symbol", "OK"),
        // Re-read Alpha (must NOT flag) and Beta via file:/// URI with different casing (MUST flag)
        makeCall("lc1", "c3", "read_file", { Path: "d:/repo/src/alpha.ts" }),
        makeRes("lr1", "c3", "read_file", bodyA),
        makeCall("lc2", "c4", "read_file", { Path: "file:///d%3A/repo/src/./beta.ts" }),
        makeRes("lr2", "c4", "read_file", bodyB),
    ];
    const blocks: CompressionBlock[] = [
        {
            blockId: "b1",
            runId: "r1",
            tier: 1,
            active: true,
            summary: "folded reads",
            directMessageIds: ["fc1", "fr1", "fc2", "fr2"],
            effectiveMessageIds: ["fc1", "fr1", "fc2", "fr2"],
            directBlockIds: [],
            compressedTokens: 5000,
            createdAt: 1,
            survivedCount: 0,
            generation: "young",
        },
    ];
    const analysis = analyzeCrossFoldRereads({
        originalMessages: msgs,
        blocks,
        foldSig: "b1:r1",
    });
    assert.ok(analysis);
    assert.equal(analysis.liveHitCount, 1);
    assert.deepEqual(analysis.distinctPaths.map(pathCompareKey), ["d:/repo/src/beta.ts"]);
});

test("compress-audit: local timezone ISO grounding, ZH proper-noun / hyphen / TTL / quote guards, and path/generic-basename precision", () => {
    // 1. Local timezone ISO string parses via Date local calendar (eliminates UTC+8 midnight-to-08:00 off-by-one)
    const localMorning = new Date(2026, 11, 2, 1, 30, 0);
    const pad2 = (n: number) => (n < 10 ? `0${n}` : String(n));
    const expectedLocalYmd = `${localMorning.getFullYear()}-${pad2(localMorning.getMonth() + 1)}-${pad2(localMorning.getDate())}`;
    const tzRes = groundRelativeDates("今天完成了回归测试。", localMorning.toISOString());
    assert.equal(tzRes.text, `今天 (${expectedLocalYmd})完成了回归测试。`);

    // Pure YYYY-MM-DD without timezone still takes literal date
    const plainRes = groundRelativeDates("今天完成了回归测试。", "2026-12-02");
    assert.equal(plainRes.text, "今天 (2026-12-02)完成了回归测试。");

    // 2. False-positive guards: proper nouns, hyphenated identifiers, TTL policies, ZH/EN quoted speech
    const guardedCases = [
        "正在调研明日方舟和今日头条的缓存策略，听着昨日重现。",
        "检查 today-report 和 last-week-metrics 以及 pre-yesterday 配置。",
        "策略：闲置 7 天后清理会话，空闲14天后自动删除，过期 30 天后淘汰。",
        "Policy: idle 7 days later cleanup; TTL in 7 days expire; retention 14 days ago archive.",
        "用户说“明天再发版”，角色说「昨天已经提交」，日志打印 \"today is healthy\"。",
    ];
    for (const phrase of guardedCases) {
        const res = groundRelativeDates(phrase, "2026-12-02");
        assert.equal(res.changed, false, `must NOT rewrite guarded text: "${phrase}", got: "${res.text}"`);
    }

    // Genuine phrases outside guards still ground
    const genuine = groundRelativeDates("今日修完，明日发布，昨日复现。", "2026-12-02");
    assert.equal(genuine.text, "今日 (2026-12-02)修完，明日 (2026-12-03)发布，昨日 (2026-12-01)复现。");

    // 3. compress-audit-paths tool normalization, verifying vs non-verifying, CJK/quoted/Windows paths, generic basename blacklist
    assert.equal(normalizeBareToolName("mcp_win-explorer_explorer_show_files_inline"), "explorer_show_files_inline");
    assert.equal(normalizeBareToolName("mcp_agyrs_agyrs_inspect"), "inspect");
    assert.equal(isNonVerifyingTool("mcp_win-explorer_explorer_show_files_inline"), true);
    assert.equal(isNonVerifyingTool("mcp_agyrs_agyrs_inspect"), true);
    assert.equal(isNonVerifyingTool("mcp_agyrs_agyrs_rename_symbol"), true);
    assert.equal(isNonVerifyingTool("mcp_agyrs_agyrs_verify_delta"), false);
    assert.equal(isNonVerifyingTool("mcp_agyrs_agyrs_exec"), false);

    const pathMsgs: CoreMessage[] = [
        {
            id: "p1",
            role: "assistant",
            contentType: "tool-call",
            toolName: "read_file",
            text: [
                "D:/repo/scripts/deploy.ps1",
                "D:\\repo\\bin\\start.cmd",
                "docs/设计稿/架构方案.md",
                "`C:\\My Docs\\config.json`",
                "src/core/module.mts",
            ].join(" "),
        },
    ];
    const extracted = extractTopSourcePaths(pathMsgs);
    assert.ok(extracted.includes("repo/scripts/deploy.ps1"), `got: ${JSON.stringify(extracted)}`);
    assert.ok(extracted.includes("repo/bin/start.cmd"), `got: ${JSON.stringify(extracted)}`);
    assert.ok(extracted.includes("docs/设计稿/架构方案.md"), `got: ${JSON.stringify(extracted)}`);
    assert.ok(extracted.includes("My Docs/config.json"), `got: ${JSON.stringify(extracted)}`);
    assert.ok(extracted.includes("src/core/module.mts"), `got: ${JSON.stringify(extracted)}`);

    // Generic basename blacklist: bare generic name must NOT satisfy summaryMentionsPath
    for (const fullPath of [
        "src/server/index.ts",
        "kernel/package.json",
        "docs/README.md",
        "src/config/types.ts",
        "src/shared/utils.ts",
        "src/core/constants.ts",
    ]) {
        const bare = fullPath.split("/").pop()!.toLowerCase();
        const parentAndBase = fullPath.split("/").slice(-2).join("/").toLowerCase();
        assert.equal(summaryMentionsPath(`updated ${bare} cleanly`, fullPath), false, `bare ${bare} must not pass`);
        assert.equal(summaryMentionsPath(`updated ${parentAndBase} cleanly`, fullPath), true, `${parentAndBase} must pass`);
    }
});

test("prepare-google: GOOGLE_SLIM_NUDGE_DEFAULTS wires compact T2/T3 rules and highPressure 78%-89% unlocks +2 bonus latch slots (cap 10)", async () => {
    assert.equal(
        GOOGLE_SLIM_NUDGE_DEFAULTS.howToCompress,
        "Follow the Compression Philosophy & HOW TO COMPRESS rules in the system prompt.",
    );
    assert.equal(GOOGLE_SLIM_NUDGE_DEFAULTS.t2Rules, TIER2_COMPACT_RULES);
    assert.equal(GOOGLE_SLIM_NUDGE_DEFAULTS.t3Rules, TIER3_COMPACT_RULES);

    const t2Decision = {
        shouldInject: true,
        tier: 2,
        reason: "tier2",
        contextUsage: 0.6,
        compressibleRanges: [],
        protectedRanges: [],
        targetBlocks: [],
    } as unknown as NudgeDecision;
    const t2Default = renderNudgeText(t2Decision, defaultPrompts, undefined, "google");
    const t2Slim = renderNudgeText(t2Decision, defaultPrompts, GOOGLE_SLIM_NUDGE_DEFAULTS, "google");
    assert.ok(t2Slim.text.includes(TIER2_COMPACT_RULES));
    assert.ok(t2Slim.text.length < t2Default.text.length, "compact T2 nudge must be shorter than default");

    // End-to-end highPressure latch slot test via prepareGoogle
    const modelLimit = 200_000;
    const compress = {
        ...parseCompressSettings({
            outputHeadroomMaxPct: 0,
            maxContextLimit: "78%",
            emergencyThresholdPercent: "92%",
            nudgeMinUsage: "50%",
            nudgeGrowthTokens: 200,
            tierNudgeTokens: { t1: 200 },
            batchPrune: { enabled: false },
            ccr: { enabled: false },
        }),
        injectTool: true,
        injectNudge: true,
    };
    const kernelConfig = applyCompressSettings(defaultConfig(modelLimit), modelLimit, compress) as Config;
    const upstream = "http://127.0.0.1:19997";
    const opts = {
        ...loadOptions({}),
        port: 0,
        host: "127.0.0.1",
        upstream,
        routes: { [upstream]: { models: { "gemini-4-neon-xhigh": { context: modelLimit, output: 65_536 } }, compress } },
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

    const contents: GoogleContent[] = [];
    for (let i = 0; i < 12; i++) {
        contents.push({ role: "user", parts: [{ text: `user turn ${i} ` + "x".repeat(2500) }] });
        contents.push({ role: "model", parts: [{ text: `model reply ${i} ` + "y".repeat(2500) }] });
    }
    contents.push({ role: "user", parts: [{ text: "current turn" }] });
    const body = { contents, systemInstruction: { parts: [{ text: "sys" }] } };
    const fakeReq = { method: "POST", url: "/v1internal:streamGenerateContent?alt=sse", headers: {} } as unknown as IncomingMessage;
    const core = createCore();

    const userAnchorIds = googleToCore(body).msgs
        .filter((m) => m.role === "user" && typeof m.id === "string" && !m.id.startsWith("acp_"))
        .map((m) => m.id);
    assert.ok(userAnchorIds.length >= 10, `need >=10 live user anchors, got ${userAnchorIds.length}`);

    const session = createSession("wave2-high-pressure-slots");
    session.stats.requests = 1;
    session.stats.lastInputTokensSource = "usage";
    session.state.nudge.lastPerMessageNudgeTokens = 1_000;
    for (let i = 0; i < MAX_LATCHED_NUDGES; i++) {
        commitLatchedNudge(session.metadata, { anchorId: userAnchorIds[i]!, text: `latched_${i}` });
    }
    assert.equal(readLatchedNudges(session.metadata).length, 8);

    // At 70% (< 78%): held at routine cap 8
    session.stats.lastInputTokens = 140_000;
    const pRoutine = await prepareGoogle(
        body, opts, core, kernelConfig, defaultPrompts, {} as any,
        () => {}, session, false, modelLimit, "gemini-4-neon-xhigh", true, false, upstream, fakeReq,
    );
    assert.equal(pRoutine.nudgeOutcome, "gated");
    assert.equal(pRoutine.pendingNudgeLatch, undefined);

    // At 82% (inside 78%-89% highPressure band, < 92% emergency): allowed into slot 9 with highPressure:true
    session.stats.lastInputTokens = 164_000;
    const pHigh = await prepareGoogle(
        body, opts, core, kernelConfig, defaultPrompts, {} as any,
        () => {}, session, false, modelLimit, "gemini-4-neon-xhigh", true, false, upstream, fakeReq,
    );
    assert.equal(pHigh.nudgeOutcome, "injected");
    assert.equal(pHigh.pendingNudgeLatch?.highPressure, true);
    assert.equal(pHigh.pendingNudgeLatch?.emergency, undefined);
    assert.equal(commitLatchedNudge(session.metadata, pHigh.pendingNudgeLatch!), true);
    assert.equal(readLatchedNudges(session.metadata).length, 9);

    // Fill slot 10 with a live anchor, then slot 11 at 85% must be gated
    assert.equal(commitLatchedNudge(session.metadata, { anchorId: userAnchorIds[8]!, text: "latched_9", highPressure: true }), true);
    assert.equal(readLatchedNudges(session.metadata).length, 10);
    session.stats.lastInputTokens = 170_000;
    const pHighFull = await prepareGoogle(
        body, opts, core, kernelConfig, defaultPrompts, {} as any,
        () => {}, session, false, modelLimit, "gemini-4-neon-xhigh", true, false, upstream, fakeReq,
    );
    assert.equal(pHighFull.nudgeOutcome, "gated");
});

test("budget: WeakMap caches tools token count across repeated calls and invalidates on new array reference", () => {
    let reads = 0;
    const toolObj = {
        get name() {
            reads += 1;
            return "read_file";
        },
        description: "Read a file",
    };
    const toolsA = [toolObj];
    const t1 = countSystemAndToolsTokens("sys", toolsA);
    assert.equal(reads, 1);
    const t2 = countSystemAndToolsTokens("sys", toolsA);
    assert.equal(t2, t1);
    assert.equal(reads, 1, "second call with same tools ref must hit WeakMap cache");

    // Different array reference recomputes
    const toolsB = [toolObj, { name: "write_file", description: "Write a file" }];
    const t3 = countSystemAndToolsTokens("sys", toolsB);
    assert.equal(reads, 2, "new tools array ref must recompute");
    assert.ok(t3 > t1);

    // estimateWireOverhead also caches raw tools array
    const body = { systemInstruction: { parts: [{ text: "sys" }] }, tools: toolsA };
    const w1 = estimateWireOverhead("google", body);
    const w2 = estimateWireOverhead("google", body);
    assert.equal(w1, w2);
    assert.equal(reads, 3, "estimateWireOverhead caches raw tools array after first stringify");
});

test("cache-ledger & image-budget: learnedImageCosts isolates by host::modelFamily with legacy host fallback, generationParamFp reads v1internal body.request, and detectSeam skips JSON.parse when capped", async () => {
    const host = "daily-cloudcode-pa.googleapis.com";
    const origin = `https://${host}`;
    const s = createSession("wave2-img-family");

    await withCacheCapture(s, async () => {
        noteForwardedImageFacts(s, { nImages: 1, textSide: 10_000, host, fp: "pixels:0" });
        settleUsageReport(s, { total: 12_500, reportedCached: 0, output: 10, protocol: "google", upstream: origin, model: "gemini-4-neon-xhigh" });
    });
    await withCacheCapture(s, async () => {
        noteForwardedImageFacts(s, { nImages: 1, textSide: 10_000, host, fp: "pixels:0" });
        settleUsageReport(s, { total: 16_000, reportedCached: 0, output: 10, protocol: "google", upstream: origin, model: "claude-opus-4-6" });
    });

    const store = s.metadata.learnedImageCosts as Record<string, { cost: number }>;
    assert.equal(store[`${host}::gemini-4`]?.cost, 2_500);
    assert.equal(store[`${host}::claude-4`]?.cost, 6_000);
    assert.equal(learnedImageReserve(s, host, 2, "pixels:0", 0, 2_000 * 2, "gemini-4-hydrogen-high"), 5_000);
    assert.equal(learnedImageReserve(s, host, 2, "pixels:0", 0, 2_000 * 2, "claude-sonnet-4-6"), 12_000);
    assert.equal(learnedImageReserve(s, host, 2, "pixels:0", 0, 2_000 * 2, "gemini-3-pro"), undefined);

    // Fallback to legacy bare host entry when modelFamily entry is absent
    const sLegacy = createSession("wave2-img-legacy");
    sLegacy.metadata.learnedImageCosts = {
        [host]: { cost: 3_000, seen: 2, ts: Date.now(), fp: "pixels:0" },
    };
    assert.equal(learnedImageReserve(sLegacy, host, 1, "pixels:0", 0, 2_000, "gemini-4-neon-xhigh"), 3_000);
    const dummyOpts = { ...loadOptions({}), routes: {} } as unknown as ProxyOptions;
    const tinyPngB64 =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    const googleImgBody = {
        contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: tinyPngB64 } }] }],
    };
    const resImg = imageReserveFor(s, "google", googleImgBody, dummyOpts, origin, "claude-sonnet-4-6");
    assert.equal(resImg, 6_000, "claude-sonnet-4-6 must read host::claude-4 bucket (6000)");
    const resGemini = imageReserveFor(s, "google", googleImgBody, dummyOpts, origin, "gemini-4-hydrogen-xhigh");
    assert.equal(resGemini, 2_500, "gemini-4-hydrogen-xhigh must read host::gemini-4 bucket (2500)");

    // generationParamFp reads v1internal body.request.generationConfig.thinkingConfig
    const fpTop = generationParamFp({ generationConfig: { thinkingConfig: { thinkingBudget: 8192 } } });
    const fpWrapped = generationParamFp({
        model: "gemini-4-neon-xhigh",
        request: { contents: [], generationConfig: { thinkingConfig: { thinkingBudget: 8192 } } },
    });
    const fpWrappedDiff = generationParamFp({
        model: "gemini-4-neon-xhigh",
        request: { contents: [], generationConfig: { thinkingConfig: { thinkingBudget: 16384 } } },
    });
    assert.ok(fpTop && fpTop.startsWith("sha256:"));
    assert.equal(fpWrapped, fpTop);
    assert.notEqual(fpWrappedDiff, fpTop);

    // detectSeam skips JSON.parse when bodies exceed SEAM_BODY_CAP (512 KiB)
    const sCap = createSession("wave2-capped-seam");
    const bigA = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "A".repeat(600_000) }] }] });
    const bigB = JSON.stringify({
        contents: [
            { role: "user", parts: [{ text: "A".repeat(600_000) }] },
            { role: "model", parts: [{ text: "ok" }] },
            { role: "user", parts: [{ text: "next" }] },
        ],
    });
    noteForwardedBody(sCap, bigA, 1);
    settleUsageReport(sCap, { total: 150_000, reportedCached: 140_000, output: 10, protocol: "google", upstream: origin });

    let parseCallsDuringDetect = 0;
    const origParse = JSON.parse;
    noteForwardedBody(sCap, bigB, 3);
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
        parseCallsDuringDetect += 1;
        return origParse(...args);
    }) as typeof JSON.parse;
    try {
        settleUsageReport(sCap, { total: 155_000, reportedCached: 0, output: 10, protocol: "google", upstream: origin });
    } finally {
        JSON.parse = origParse;
    }
    assert.equal(parseCallsDuringDetect, 0, "detectSeam must NOT invoke JSON.parse on >512KiB capped buffers");
    const lastLine = getCacheLedger(sCap).lines.at(-1);
    assert.equal(lastLine?.prov, "side");
});
