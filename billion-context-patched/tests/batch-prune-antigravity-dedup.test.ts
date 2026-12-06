import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
    createContentStore,
    restampContentStore,
    retrieveByRef,
} from "acp-kernel";
import type { BiliMessage, GooglePart } from "acp-kernel/wire";
import {
    applyBatchPrunePass,
    createBatchPruneLedger,
    replayBatchPruneCommitted,
} from "../src/batch-prune.js";
import { mergeCompress } from "../src/compress-settings.js";
import { parseCompressSettings, type CompressSettings } from "../src/config.js";

const countTokens = (text: string) => Math.ceil(text.length / 4);

function makeText(tag: string, chars: number): string {
    const unit = `${tag}: deterministic output line 0123456789abcdef\n`;
    return unit.repeat(Math.max(1, Math.ceil(chars / unit.length))).slice(0, chars);
}

function makeUserMsg(id: string, text: string): BiliMessage {
    return { id, role: "user", contentType: "text", text };
}

function makeGoogleAssistantCall(
    id: string,
    callId: string,
    toolName: string,
    args: Record<string, unknown>,
    thoughtSignature?: string,
): BiliMessage {
    const callPart: GooglePart = {
        functionCall: { id: callId, name: toolName, args },
        ...(thoughtSignature ? { thoughtSignature } : {}),
    };
    return {
        id,
        role: "assistant",
        contentType: "tool-call",
        toolName,
        toolCallId: callId,
        text: JSON.stringify(args),
        rawGoogleParts: [
            ...(thoughtSignature ? [{ thought: true, text: "internal reasoning", thoughtSignature }] : []),
            callPart,
        ],
    };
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

test("dedupCommands supersedes older idempotent run_command/agyrs_exec results, archives to CCR, preserves thoughtSignature, and updates on restamp", () => {
    const t0 = 1_700_000_000_000;
    const oldStatusOut = makeText("git-status-old", 1400);
    const newStatusOut = makeText("git-status-new", 1400);
    const oldExecOut = makeText("typecheck-old", 1600);
    const newExecOut = makeText("typecheck-new", 1600);

    const messages: BiliMessage[] = [
        makeUserMsg("u1", "check status and typecheck"),
        makeGoogleAssistantCall("c1", "call_1", "run_command", { CommandLine: "git status", Cwd: "d:\\billion-context" }, "sig_fc_1"),
        makeGoogleToolResult("r1", "call_1", "run_command", oldStatusOut),
        makeGoogleAssistantCall("c2", "call_2", "mcp_agyrs_agyrs_exec", { command: "npm run typecheck", cwd: "d:\\billion-context\\billion-context-patched", shell: "pwsh" }, "sig_fc_2"),
        makeGoogleToolResult("r2", "call_2", "mcp_agyrs_agyrs_exec", oldExecOut),
        makeUserMsg("u2", "re-check after edits"),
        makeGoogleAssistantCall("c3", "call_3", "run_command", { CommandLine: "cd d:\\billion-context && git status" }, "sig_fc_3"),
        makeGoogleToolResult("r3", "call_3", "run_command", newStatusOut),
        makeGoogleAssistantCall("c4", "call_4", "mcp_agyrs_agyrs_exec", { command: "cd billion-context-patched && npm run typecheck", cwd: "d:\\billion-context", shell: "pwsh" }, "sig_fc_4"),
        makeGoogleToolResult("r4", "call_4", "mcp_agyrs_agyrs_exec", newExecOut),
        makeUserMsg("u3", "tail"),
    ];

    const originalCall1Parts = JSON.stringify(messages[1]!.rawGoogleParts);
    const originalCall2Parts = JSON.stringify(messages[3]!.rawGoogleParts);

    const res = applyBatchPrunePass(messages, {
        config: {
            enabled: true,
            dedupReads: false,
            dedupCommands: true,
            purgeErrorInputs: false,
            shedOldMedia: false,
            preserveRecentMessages: 1,
            minSavingsTokens: 100,
        },
        ledger: createBatchPruneLedger(),
        foldJustCommitted: true,
        nowMs: t0,
        contentStore: createContentStore(),
        allowCcrArchive: true,
        refByRawId: { r1: "m00003", r2: "m00005", r3: "m00008", r4: "m00010" },
        countTokens,
    });

    assert.equal(res.committedNow, 2);
    assert.equal(res.contentStoreChanged, true);
    assert.ok(res.messages[2]!.text!.includes("[acp-pruned: superseded read-only command `git status`"));
    assert.ok(res.messages[2]!.text!.includes('archived at #m00003, call acp_retrieve("m00003")'));
    assert.ok(res.messages[4]!.text!.includes("[acp-pruned: superseded read-only command `npm run typecheck`"));
    assert.ok(res.messages[4]!.text!.includes('archived at #m00005, call acp_retrieve("m00005")'));
    assert.equal(res.messages[7]!.text, newStatusOut, "newer git status stays verbatim");
    assert.equal(res.messages[9]!.text, newExecOut, "newer typecheck stays verbatim");

    // Assistant functionCall + thoughtSignature must remain byte-identical
    assert.equal(JSON.stringify(res.messages[1]!.rawGoogleParts), originalCall1Parts);
    assert.equal(JSON.stringify(res.messages[3]!.rawGoogleParts), originalCall2Parts);

    // Originals must be losslessly retrievable from contentStore
    const got1 = retrieveByRef(res.contentStore!, "m00003");
    assert.equal(got1.ok, true);
    if (got1.ok) assert.equal(got1.text, oldStatusOut);
    const got2 = retrieveByRef(res.contentStore!, "m00005");
    assert.equal(got2.ok, true);
    if (got2.ok) assert.equal(got2.text, oldExecOut);

    // Deterministic replay + restamp ref reconciliation
    const restamped = restampContentStore(res.contentStore!, { r1: "m00033", r2: "m00035" });
    const replayed = replayBatchPruneCommitted(messages, res.ledger, {
        refByRawId: { r1: "m00033", r2: "m00035" },
        contentStore: restamped,
    });
    assert.ok(replayed.messages[2]!.text!.includes('archived at #m00033, call acp_retrieve("m00033")'));
    assert.ok(replayed.messages[4]!.text!.includes('archived at #m00035, call acp_retrieve("m00035")'));
});

test("dedupCommands negative safety matrix: different cwd/shell, mutating commands, pipes, errors, daemon, and async TaskId handoffs are NEVER pruned", () => {
    const out = makeText("cmd-out", 1200);
    const messages: BiliMessage[] = [
        makeUserMsg("u1", "turn 1"),
        // 1. Different Cwd -> must NOT collide
        makeGoogleAssistantCall("c_cwd1", "call_cwd1", "run_command", { CommandLine: "git status", Cwd: "d:\\repo-a" }),
        makeGoogleToolResult("r_cwd1", "call_cwd1", "run_command", out),
        makeGoogleAssistantCall("c_cwd2", "call_cwd2", "run_command", { CommandLine: "git status", Cwd: "d:\\repo-b" }),
        makeGoogleToolResult("r_cwd2", "call_cwd2", "run_command", out),
        // 2. Different shell -> must NOT collide
        makeGoogleAssistantCall("c_sh1", "call_sh1", "mcp_agyrs_agyrs_exec", { command: "git diff", cwd: "d:\\repo", shell: "pwsh" }),
        makeGoogleToolResult("r_sh1", "call_sh1", "mcp_agyrs_agyrs_exec", out),
        makeGoogleAssistantCall("c_sh2", "call_sh2", "mcp_agyrs_agyrs_exec", { command: "git diff", cwd: "d:\\repo", shell: "bash" }),
        makeGoogleToolResult("r_sh2", "call_sh2", "mcp_agyrs_agyrs_exec", out),
        // 3. Mutating command / pipeline / redirection -> must NOT prune
        makeGoogleAssistantCall("c_mut1", "call_mut1", "run_command", { CommandLine: "npm install", Cwd: "d:\\repo" }),
        makeGoogleToolResult("r_mut1", "call_mut1", "run_command", out),
        makeGoogleAssistantCall("c_mut2", "call_mut2", "run_command", { CommandLine: "npm install", Cwd: "d:\\repo" }),
        makeGoogleToolResult("r_mut2", "call_mut2", "run_command", out),
        makeGoogleAssistantCall("c_pipe1", "call_pipe1", "run_command", { CommandLine: "git log | head -n 5", Cwd: "d:\\repo" }),
        makeGoogleToolResult("r_pipe1", "call_pipe1", "run_command", out),
        makeGoogleAssistantCall("c_pipe2", "call_pipe2", "run_command", { CommandLine: "git log | head -n 5", Cwd: "d:\\repo" }),
        makeGoogleToolResult("r_pipe2", "call_pipe2", "run_command", out),
        // 4. Error run cannot be superseded AND cannot supersede an earlier baseline
        makeGoogleAssistantCall("c_ok_base", "call_ok_base", "run_command", { CommandLine: "npm test", Cwd: "d:\\repo" }),
        makeGoogleToolResult("r_ok_base", "call_ok_base", "run_command", out),
        makeGoogleAssistantCall("c_fail_test", "call_fail_test", "run_command", { CommandLine: "npm test", Cwd: "d:\\repo" }),
        makeGoogleToolResult("r_fail_test", "call_fail_test", "run_command", out, true),
        // 5. Async backgrounded handoff (TaskId) & IsDaemon:true -> must NOT prune
        makeGoogleAssistantCall("c_bg1", "call_bg1", "run_command", { CommandLine: "cargo test", Cwd: "d:\\repo" }),
        makeGoogleToolResult("r_bg1", "call_bg1", "run_command", `TaskId: bg-123\nStatus: running in the background\n${out}`),
        makeGoogleAssistantCall("c_bg2", "call_bg2", "run_command", { CommandLine: "cargo test", Cwd: "d:\\repo" }),
        makeGoogleToolResult("r_bg2", "call_bg2", "run_command", out),
        makeGoogleAssistantCall("c_dm1", "call_dm1", "run_command", { CommandLine: "npm run lint", Cwd: "d:\\repo", IsDaemon: true }),
        makeGoogleToolResult("r_dm1", "call_dm1", "run_command", out),
        makeGoogleAssistantCall("c_dm2", "call_dm2", "run_command", { CommandLine: "npm run lint", Cwd: "d:\\repo", IsDaemon: true }),
        makeGoogleToolResult("r_dm2", "call_dm2", "run_command", out),
        makeUserMsg("u2", "tail"),
    ];

    const res = applyBatchPrunePass(messages, {
        config: {
            enabled: true,
            dedupReads: false,
            dedupCommands: true,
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

    assert.equal(res.committedNow, 0, "none of the safety matrix cases may be pruned");
    assert.equal(res.messages[2]!.text, out);
    assert.equal(res.messages[6]!.text, out);
    assert.equal(res.messages[10]!.text, out);
    assert.equal(res.messages[14]!.text, out);
    assert.equal(res.messages[18]!.text, out);
    assert.ok(res.messages[22]!.text!.includes("TaskId: bg-123"));
    assert.equal(res.messages[26]!.text, out);
});

test("dedupReads supersedes earlier read_file when file is fully overwritten via write_file or apply_edits(create+overwrite), while Append:true does not", () => {
    const readA = makeText("read-a", 1200);
    const readB = makeText("read-b", 1200);
    const readC = makeText("read-c", 1200);
    const bigBody = makeText("new-file-content", 900);

    const messages: BiliMessage[] = [
        makeUserMsg("u1", "read and rewrite files"),
        makeGoogleAssistantCall("cr_a", "call_ra", "read_file", { Path: "d:\\repo\\a.ts" }, "sig_ra"),
        makeGoogleToolResult("rr_a", "call_ra", "read_file", readA),
        makeGoogleAssistantCall("cr_b", "call_rb", "read_file", { Path: "d:\\repo\\b.ts", StartLine: 1, EndLine: 50 }, "sig_rb"),
        makeGoogleToolResult("rr_b", "call_rb", "read_file", readB),
        makeGoogleAssistantCall("cr_c", "call_rc", "read_file", { Path: "d:\\repo\\c.ts" }, "sig_rc"),
        makeGoogleToolResult("rr_c", "call_rc", "read_file", readC),
        // Overwrite a.ts via write_file (non-append)
        makeGoogleAssistantCall("cw_a", "call_wa", "write_file", { TargetFile: "d:\\repo\\a.ts", CodeContent: bigBody, Overwrite: true }, "sig_wa"),
        makeGoogleToolResult("rw_a", "call_wa", "write_file", "Wrote d:\\repo\\a.ts"),
        // Overwrite b.ts via mcp_agyrs_agyrs_apply_edits create+overwrite
        makeGoogleAssistantCall("cw_b", "call_wb", "mcp_agyrs_agyrs_apply_edits", {
            edits: [{ path: "d:\\repo\\b.ts", create: bigBody, overwrite: true }],
        }, "sig_wb"),
        makeGoogleToolResult("rw_b", "call_wb", "mcp_agyrs_agyrs_apply_edits", "Applied 1 edit"),
        // Append to c.ts -> MUST NOT supersede rr_c
        makeGoogleAssistantCall("cw_c", "call_wc", "write_file", { Path: "d:\\repo\\c.ts", Content: bigBody, Append: true }, "sig_wc"),
        makeGoogleToolResult("rw_c", "call_wc", "write_file", "Appended to c.ts"),
        makeUserMsg("u2", "tail"),
    ];

    const writeAPartsBefore = JSON.stringify(messages[7]!.rawGoogleParts);
    const writeBPartsBefore = JSON.stringify(messages[9]!.rawGoogleParts);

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

    assert.equal(res.committedNow, 2);
    assert.ok(res.messages[2]!.text!.includes("[acp-pruned: superseded read of d:/repo/a.ts"));
    assert.ok(res.messages[2]!.text!.includes("file overwritten later in session]"));
    assert.ok(res.messages[4]!.text!.includes("[acp-pruned: superseded read of d:/repo/b.ts (L1-L50)"));
    assert.ok(res.messages[4]!.text!.includes("file overwritten later in session]"));
    assert.equal(res.messages[6]!.text, readC, "Append:true write must NOT supersede read_file");

    // Successful write_file / apply_edits functionCall args and thoughtSignatures stay strictly untouched
    assert.equal(JSON.stringify(res.messages[7]!.rawGoogleParts), writeAPartsBefore);
    assert.equal(JSON.stringify(res.messages[9]!.rawGoogleParts), writeBPartsBefore);
});

test("dedupCommands distinguishes differing options/stdin/login while canonicalizing option key order and empty options", () => {
    const out1 = makeText("cmd-opt-1", 1200);
    const out2 = makeText("cmd-opt-2", 1200);
    const outStdin1 = makeText("cmd-stdin-1", 1200);
    const outStdin2 = makeText("cmd-stdin-2", 1200);
    const outLogin1 = makeText("cmd-login-1", 1200);
    const outLogin2 = makeText("cmd-login-2", 1200);
    const outSameOrderOld = makeText("cmd-same-order-old", 1200);
    const outSameOrderNew = makeText("cmd-same-order-new", 1200);
    const outEmptyOptOld = makeText("cmd-empty-opt-old", 1200);
    const outEmptyOptNew = makeText("cmd-empty-opt-new", 1200);

    const messages: BiliMessage[] = [
        makeUserMsg("u1", "exec variants"),
        // 1. Differing options -> must NOT dedup
        makeGoogleAssistantCall("c_opt_a", "call_opt_a", "mcp_agyrs_agyrs_exec", {
            command: "git log",
            cwd: "d:\\repo",
            options: { filter_regex: "foo" },
        }),
        makeGoogleToolResult("r_opt_a", "call_opt_a", "mcp_agyrs_agyrs_exec", out1),
        makeGoogleAssistantCall("c_opt_b", "call_opt_b", "mcp_agyrs_agyrs_exec", {
            command: "git log",
            cwd: "d:\\repo",
            options: { filter_regex: "bar" },
        }),
        makeGoogleToolResult("r_opt_b", "call_opt_b", "mcp_agyrs_agyrs_exec", out2),
        makeGoogleAssistantCall("c_opt_c", "call_opt_c", "mcp_agyrs_agyrs_exec", {
            command: "git log",
            cwd: "d:\\repo",
            options: { tail_lines: 10 },
        }),
        makeGoogleToolResult("r_opt_c", "call_opt_c", "mcp_agyrs_agyrs_exec", out1),
        makeGoogleAssistantCall("c_opt_d", "call_opt_d", "mcp_agyrs_agyrs_exec", {
            command: "git log",
            cwd: "d:\\repo",
        }),
        makeGoogleToolResult("r_opt_d", "call_opt_d", "mcp_agyrs_agyrs_exec", out2),
        // 2. Differing stdin -> must NOT dedup
        makeGoogleAssistantCall("c_in_a", "call_in_a", "mcp_agyrs_agyrs_exec", {
            command: "git diff",
            cwd: "d:\\repo",
            stdin: "alpha\n",
        }),
        makeGoogleToolResult("r_in_a", "call_in_a", "mcp_agyrs_agyrs_exec", outStdin1),
        makeGoogleAssistantCall("c_in_b", "call_in_b", "mcp_agyrs_agyrs_exec", {
            command: "git diff",
            cwd: "d:\\repo",
            stdin: "beta\n",
        }),
        makeGoogleToolResult("r_in_b", "call_in_b", "mcp_agyrs_agyrs_exec", outStdin2),
        // 3. Differing login -> must NOT dedup
        makeGoogleAssistantCall("c_lg_a", "call_lg_a", "mcp_agyrs_agyrs_exec", {
            command: "git status",
            cwd: "d:\\repo",
            login: true,
        }),
        makeGoogleToolResult("r_lg_a", "call_lg_a", "mcp_agyrs_agyrs_exec", outLogin1),
        makeGoogleAssistantCall("c_lg_b", "call_lg_b", "mcp_agyrs_agyrs_exec", {
            command: "git status",
            cwd: "d:\\repo",
            login: false,
        }),
        makeGoogleToolResult("r_lg_b", "call_lg_b", "mcp_agyrs_agyrs_exec", outLogin2),
        // 4. Same options with reversed key order -> MUST dedup
        makeGoogleAssistantCall("c_eq_a", "call_eq_a", "mcp_agyrs_agyrs_exec", {
            command: "git show HEAD",
            cwd: "d:\\repo",
            options: { tail_lines: 20, merge_stderr: true },
        }),
        makeGoogleToolResult("r_eq_a", "call_eq_a", "mcp_agyrs_agyrs_exec", outSameOrderOld),
        makeGoogleAssistantCall("c_eq_b", "call_eq_b", "mcp_agyrs_agyrs_exec", {
            command: "git show HEAD",
            cwd: "d:\\repo",
            options: { merge_stderr: true, tail_lines: 20 },
        }),
        makeGoogleToolResult("r_eq_b", "call_eq_b", "mcp_agyrs_agyrs_exec", outSameOrderNew),
        // 5. Empty options {} vs omitted -> MUST dedup
        makeGoogleAssistantCall("c_emp_a", "call_emp_a", "mcp_agyrs_agyrs_exec", {
            command: "npm test",
            cwd: "d:\\repo",
            options: {},
        }),
        makeGoogleToolResult("r_emp_a", "call_emp_a", "mcp_agyrs_agyrs_exec", outEmptyOptOld),
        makeGoogleAssistantCall("c_emp_b", "call_emp_b", "mcp_agyrs_agyrs_exec", {
            command: "npm test",
            cwd: "d:\\repo",
        }),
        makeGoogleToolResult("r_emp_b", "call_emp_b", "mcp_agyrs_agyrs_exec", outEmptyOptNew),
        makeUserMsg("u2", "tail"),
    ];

    const res = applyBatchPrunePass(messages, {
        config: {
            enabled: true,
            dedupReads: false,
            dedupCommands: true,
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

    assert.equal(res.committedNow, 2, "only canonical option-equal and empty-option pairs may prune");
    assert.equal(res.messages[2]!.text, out1);
    assert.equal(res.messages[4]!.text, out2);
    assert.equal(res.messages[6]!.text, out1);
    assert.equal(res.messages[10]!.text, outStdin1);
    assert.equal(res.messages[14]!.text, outLogin1);
    assert.ok(res.messages[18]!.text!.includes("[acp-pruned: superseded read-only command `git show HEAD`"));
    assert.equal(res.messages[20]!.text, outSameOrderNew);
    assert.ok(res.messages[22]!.text!.includes("[acp-pruned: superseded read-only command `npm test`"));
    assert.equal(res.messages[24]!.text, outEmptyOptNew);
});

test("dedupReads ignores dry_run / rolled_back apply_edits and resolves relative edit paths against cwd", () => {
    const readDry = makeText("read-dry", 1200);
    const readRollback = makeText("read-rollback", 1200);
    const readRel = makeText("read-rel", 1200);
    const body = makeText("replacement-body", 900);

    const messages: BiliMessage[] = [
        makeUserMsg("u1", "reads before apply_edits"),
        makeGoogleAssistantCall("cr_dry", "call_rdry", "read_file", { Path: "d:\\repo\\dry.ts" }),
        makeGoogleToolResult("rr_dry", "call_rdry", "read_file", readDry),
        makeGoogleAssistantCall("cr_rb", "call_rrb", "read_file", { Path: "d:\\repo\\rb.ts" }),
        makeGoogleToolResult("rr_rb", "call_rrb", "read_file", readRollback),
        makeGoogleAssistantCall("cr_rel", "call_rrel", "read_file", { Path: "d:\\repo\\src\\rel.ts" }),
        makeGoogleToolResult("rr_rel", "call_rrel", "read_file", readRel),
        // 1. dry_run: true -> MUST NOT supersede
        makeGoogleAssistantCall("cw_dry", "call_wdry", "mcp_agyrs_agyrs_apply_edits", {
            cwd: "d:\\repo",
            dry_run: true,
            edits: [{ path: "d:\\repo\\dry.ts", create: body, overwrite: true }],
        }),
        makeGoogleToolResult("rw_dry", "call_wdry", "mcp_agyrs_agyrs_apply_edits", "Dry-run preview"),
        // 2. [effects: rolled_back] -> MUST NOT supersede
        makeGoogleAssistantCall("cw_rb", "call_wrb", "mcp_agyrs_agyrs_apply_edits", {
            cwd: "d:\\repo",
            edits: [{ path: "d:\\repo\\rb.ts", create: body, overwrite: true }],
        }),
        makeGoogleToolResult("rw_rb", "call_wrb", "mcp_agyrs_agyrs_apply_edits", "Failed verification [effects: rolled_back]"),
        // 3. Relative path resolved against cwd -> MUST supersede
        makeGoogleAssistantCall("cw_rel", "call_wrel", "mcp_agyrs_agyrs_apply_edits", {
            cwd: "d:\\repo",
            edits: [{ path: "src/rel.ts", create: body, overwrite: true }],
        }),
        makeGoogleToolResult("rw_rel", "call_wrel", "mcp_agyrs_agyrs_apply_edits", "Applied 1 edit [effects: applied]"),
        makeUserMsg("u2", "tail"),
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

    assert.equal(res.committedNow, 1);
    assert.equal(res.messages[2]!.text, readDry, "dry_run apply_edits must NOT supersede read_file");
    assert.equal(res.messages[4]!.text, readRollback, "rolled_back apply_edits must NOT supersede read_file");
    assert.ok(res.messages[6]!.text!.includes("[acp-pruned: superseded read of d:/repo/src/rel.ts"));
    assert.ok(res.messages[6]!.text!.includes("file overwritten later in session]"));
});

test("bili-antigravity.json parses cleanly with dedupCommands: true", () => {
    const rawJson = JSON.parse(
        readFileSync(path.resolve(import.meta.dirname, "../../bili-antigravity.json"), "utf8"),
    ) as {
        compress: Record<string, unknown>;
        providers: Record<string, { compress?: Record<string, unknown> }>;
    };

    const globalParsed = parseCompressSettings(rawJson.compress);
    assert.ok(globalParsed);
    assert.equal(globalParsed.batchPrune?.dedupCommands, true);

    const agParsed = parseCompressSettings(rawJson.providers["https://daily-cloudcode-pa.googleapis.com"]?.compress);
    assert.ok(agParsed);
    const merged: CompressSettings = mergeCompress(globalParsed, agParsed, undefined);
    assert.equal(merged.batchPrune?.dedupCommands, true);
    assert.equal(merged.batchPrune?.dedupReads, true);
});

test("dedupCommands treats Antigravity 'Command exited with code 1.' as error, preserves quoted whitespace, and blocks jest/vitest -u", () => {
    const passOut = makeText("cmd-pass", 1200);
    const failOut = `Created At: 2026-12-07\nCompleted At: 2026-12-07\nCommand exited with code 1.\n\nCommand output:\n${makeText("cmd-fail", 1200)}`;
    const wsTwoOut = makeText("ws-two", 1200);
    const wsOneOut = makeText("ws-one", 1200);
    const jestUpdOld = makeText("jest-upd-old", 1200);
    const jestUpdNew = makeText("jest-upd-new", 1200);
    const diffUOld = makeText("diff-u-old", 1200);
    const diffUNew = makeText("diff-u-new", 1200);

    const messages: BiliMessage[] = [
        makeUserMsg("u1", "run commands"),
        // 1. Failing Antigravity run_command must NOT be deduped against later passing run
        makeGoogleAssistantCall("c_fail", "call_fail", "run_command", { CommandLine: "git status", Cwd: "d:\\repo" }),
        makeGoogleToolResult("r_fail", "call_fail", "run_command", failOut),
        makeGoogleAssistantCall("c_ok", "call_ok", "run_command", { CommandLine: "git status", Cwd: "d:\\repo" }),
        makeGoogleToolResult("r_ok", "call_ok", "run_command", `Command exited with code 0.\n\n${passOut}`),
        // 2. Quoted whitespace distinction: "a  b" vs "a b" must NOT collide
        makeGoogleAssistantCall("c_ws2", "call_ws2", "run_command", { CommandLine: 'rg "a  b" src/', Cwd: "d:\\repo" }),
        makeGoogleToolResult("r_ws2", "call_ws2", "run_command", wsTwoOut),
        makeGoogleAssistantCall("c_ws1", "call_ws1", "run_command", { CommandLine: 'rg "a b" src/', Cwd: "d:\\repo" }),
        makeGoogleToolResult("r_ws1", "call_ws1", "run_command", wsOneOut),
        // 3. Mutating snapshot flag (-u) on jest must NOT dedup, while git diff -u stays readonly
        makeGoogleAssistantCall("c_jest1", "call_jest1", "run_command", { CommandLine: "jest -u", Cwd: "d:\\repo" }),
        makeGoogleToolResult("r_jest1", "call_jest1", "run_command", jestUpdOld),
        makeGoogleAssistantCall("c_jest2", "call_jest2", "run_command", { CommandLine: "jest -u", Cwd: "d:\\repo" }),
        makeGoogleToolResult("r_jest2", "call_jest2", "run_command", jestUpdNew),
        makeGoogleAssistantCall("c_diff1", "call_diff1", "run_command", { CommandLine: "git diff -u", Cwd: "d:\\repo" }),
        makeGoogleToolResult("r_diff1", "call_diff1", "run_command", diffUOld),
        makeGoogleAssistantCall("c_diff2", "call_diff2", "run_command", { CommandLine: "git diff -u", Cwd: "d:\\repo" }),
        makeGoogleToolResult("r_diff2", "call_diff2", "run_command", diffUNew),
        makeUserMsg("u2", "tail"),
    ];

    const res = applyBatchPrunePass(messages, {
        config: {
            enabled: true,
            dedupReads: false,
            dedupCommands: true,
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

    assert.equal(res.committedNow, 1, "only git diff -u pair should dedup");
    assert.equal(res.messages[2]!.text, failOut, "failing Command exited with code 1. stays untouched");
    assert.equal(res.messages[6]!.text, wsTwoOut, 'rg "a  b" must not collide with rg "a b"');
    assert.equal(res.messages[10]!.text, jestUpdOld, "jest -u must not dedup");
    assert.ok(res.messages[14]!.text!.includes("[acp-pruned: superseded read-only command `git diff -u`"));
});

test("dedupReads ignores best_effort apply_edits, [effects: none|failed], and Overwrite: false write_to_file", () => {
    const readBestEffort = makeText("read-be", 1200);
    const readNone = makeText("read-none", 1200);
    const readNoOverwrite = makeText("read-noow", 1200);
    const body = makeText("replacement-body", 900);

    const messages: BiliMessage[] = [
        makeUserMsg("u1", "reads"),
        makeGoogleAssistantCall("cr_be", "call_rbe", "read_file", { Path: "d:\\repo\\be.ts" }),
        makeGoogleToolResult("rr_be", "call_rbe", "read_file", readBestEffort),
        makeGoogleAssistantCall("cr_none", "call_rnone", "read_file", { Path: "d:\\repo\\none.ts" }),
        makeGoogleToolResult("rr_none", "call_rnone", "read_file", readNone),
        makeGoogleAssistantCall("cr_noow", "call_rnoow", "read_file", { Path: "d:\\repo\\noow.ts" }),
        makeGoogleToolResult("rr_noow", "call_rnoow", "read_file", readNoOverwrite),
        makeGoogleAssistantCall("cw_be", "call_wbe", "mcp_agyrs_agyrs_apply_edits", {
            cwd: "d:\\repo",
            best_effort: true,
            edits: [{ path: "be.ts", create: body, overwrite: true }],
        }),
        makeGoogleToolResult("rw_be", "call_wbe", "mcp_agyrs_agyrs_apply_edits", "Applied [effects: applied]"),
        makeGoogleAssistantCall("cw_none", "call_wnone", "mcp_agyrs_agyrs_apply_edits", {
            cwd: "d:\\repo",
            edits: [{ path: "none.ts", create: body, overwrite: true }],
        }),
        makeGoogleToolResult("rw_none", "call_wnone", "mcp_agyrs_agyrs_apply_edits", "No-op [effects: none]"),
        makeGoogleAssistantCall("cw_noow", "call_wnoow", "write_to_file", {
            TargetFile: "d:\\repo\\noow.ts",
            CodeContent: body,
            Overwrite: false,
        }),
        makeGoogleToolResult("rw_noow", "call_wnoow", "write_to_file", "Skipped existing file"),
        makeUserMsg("u2", "tail"),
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

    assert.equal(res.committedNow, 0);
    assert.equal(res.messages[2]!.text, readBestEffort);
    assert.equal(res.messages[4]!.text, readNone);
    assert.equal(res.messages[6]!.text, readNoOverwrite);
});
