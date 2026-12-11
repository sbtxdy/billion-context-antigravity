import test from "node:test";
import assert from "node:assert/strict";
import { createContentStore } from "acp-kernel";
import {
    applyBatchPrunePass,
    createBatchPruneLedger,
    replayBatchPruneCommitted,
    type BatchPruneConfig,
} from "../src/batch-prune.ts";
import type { BiliMessage } from "acp-kernel/wire";

function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function makeReadPair(idx: number, pathArg: string, start: number, end: number, text: string, extraArgs: Record<string, unknown> = {}): BiliMessage[] {
    const cid = `c_read_${idx}`;
    return [
        {
            id: `call_${idx}`,
            role: "assistant",
            contentType: "tool-call",
            toolName: "read_file",
            toolCallId: cid,
            text: JSON.stringify({ path: pathArg, StartLine: start, EndLine: end, ...extraArgs }),
        },
        {
            id: `res_${idx}`,
            role: "tool",
            contentType: "tool-result",
            toolName: "read_file",
            toolCallId: cid,
            text,
        },
    ];
}

test("PBT: batch-prune read subsumption never swallows partial/byteOffset-mismatched reads across Windows/POSIX paths", () => {
    const SEED = 0x8a42c11f;
    const rng = mulberry32(SEED);
    const cfg: Partial<BatchPruneConfig> = {
        enabled: true,
        dedupReads: true,
        dedupCommands: true,
        purgeErrorInputs: true,
        shedOldMedia: true,
        snipEnabled: false,
        preserveRecentMessages: 1,
        snipKeepRecentMessages: 1,
        minSavingsTokens: 1,
    };

    for (let i = 0; i < 80; i++) {
        const s1 = 1 + Math.floor(rng() * 50);
        const e1 = s1 + 10 + Math.floor(rng() * 80);
        const s2 = 1 + Math.floor(rng() * 50);
        const e2 = s2 + 10 + Math.floor(rng() * 80);
        const byteOff1 = rng() < 0.35 ? 1024 : undefined;
        const byteOff2 = rng() < 0.35 ? 4096 : byteOff1;
        const truncated = rng() < 0.3;

        const winPath = `D:\\Repo\\Src\\File_${i % 5}.ts`;
        const posixPath = `d:/Repo/Src/File_${i % 5}.ts`;
        const body1 = `Showing lines ${s1}-${e1} of 500\n` + "line data ".repeat(100);
        const body2 = truncated
            ? `Showing lines ${s2}-${e2} of 500 (Partial read — truncated at byte limit)\n` + "line data ".repeat(100)
            : `Showing lines ${s2}-${e2} of 500\n` + "line data ".repeat(100);

        const msgs: BiliMessage[] = [
            { id: "u0", role: "user", contentType: "text", text: "inspect" },
            ...makeReadPair(1, winPath, s1, e1, body1, byteOff1 !== undefined ? { ByteOffset: byteOff1 } : {}),
            ...makeReadPair(2, posixPath, s2, e2, body2, byteOff2 !== undefined ? { ByteOffset: byteOff2 } : {}),
            { id: "u1", role: "user", contentType: "text", text: "next" },
        ];

        const res = applyBatchPrunePass(msgs, { config: cfg, ledger: createBatchPruneLedger() });
        const dedupHit = res.pendingCount > 0 || res.committedNow > 0 || res.messages[2]!.text !== body1;
        const shouldSubsume = !truncated && (byteOff1 ?? null) === (byteOff2 ?? null) && s2 <= s1 && e2 >= e1;
        assert.equal(
            dedupHit,
            shouldSubsume,
            `seed=${SEED} iter=${i}: s1=${s1}..${e1} b1=${byteOff1} vs s2=${s2}..${e2} b2=${byteOff2} trunc=${truncated}`,
        );
    }
});

test("relative reads in distinct working directories cannot supersede each other", () => {
    const text = "independent file content ".repeat(180);
    for (const cwd of ["D:/elsewhere", "/elsewhere"]) {
        const msgs = [...makeReadPair(1, "src/a", 1, 50, text, { cwd: "D:/project" }),
            ...makeReadPair(2, "src/a", 1, 60, text, { cwd }),
            { id: "followup", role: "user" as const, contentType: "text" as const, text: "continue" }];
        const pass = applyBatchPrunePass(msgs, { config: { enabled: true, preserveRecentMessages: 1, dedupReads: true, minSavingsTokens: 1 }, ledger: createBatchPruneLedger() });
        assert.equal(pass.pendingCount + pass.committedNow, 0);
    }
});

test("PBT: batch-prune command dedup only fires on safe idempotent commands (never pipes/redirections/mutating flags)", () => {
    const SEED = 0x77b19e2d;
    const rng = mulberry32(SEED);
    const unsafeCommands = [
        "git status && rm -rf tmp",
        "npm test > out.log",
        "rg foo src | head -n 5",
        "eslint --fix src/a.ts",
        "cargo test -- --nocapture; echo done",
        "git status $(whoami)",
    ];
    const safeCommands = [
        "git status",
        "git diff --stat",
        "npm test",
        "rg -n foo src",
    ];
    const cfg: Partial<BatchPruneConfig> = {
        enabled: true,
        dedupReads: false,
        dedupCommands: true,
        purgeErrorInputs: false,
        shedOldMedia: false,
        snipEnabled: false,
        preserveRecentMessages: 1,
        snipKeepRecentMessages: 1,
        minSavingsTokens: 1,
    };

    for (let i = 0; i < 40; i++) {
        const isSafe = i % 2 === 0;
        const file = "src/" + ["lib", "tests", "path with space"][i % 3] + "/sample-" + i + ".ts";
        const read = i % 4 < 2 ? 'rg -n sample "' + file + '"' : safeCommands[Math.floor(rng() * safeCommands.length)]!;
        const op = [">", ">>", "|", "&&"][(i >>> 1) % 4];
        const gap = i % 3 === 0 ? " " : "";
        const cmd = isSafe ? read : i % 5 === 1 ? unsafeCommands[i % unsafeCommands.length]! : read + gap + op + gap + "out.log";
        const outBody = `command output line `.repeat(80);
        const msgs: BiliMessage[] = [
            { id: "u0", role: "user", contentType: "text", text: "run" },
            { id: "tc1", role: "assistant", contentType: "tool-call", toolName: "run_command", toolCallId: "id1", text: JSON.stringify({ CommandLine: cmd, Cwd: "d:\\repo" }) },
            { id: "tr1", role: "tool", contentType: "tool-result", toolName: "run_command", toolCallId: "id1", text: outBody },
            { id: "tc2", role: "assistant", contentType: "tool-call", toolName: "run_command", toolCallId: "id2", text: JSON.stringify({ CommandLine: cmd, Cwd: "d:/repo" }) },
            { id: "tr2", role: "tool", contentType: "tool-result", toolName: "run_command", toolCallId: "id2", text: outBody },
            { id: "u1", role: "user", contentType: "text", text: "tail" },
        ];
        const res = applyBatchPrunePass(msgs, { config: cfg, ledger: createBatchPruneLedger() });
        const hit = res.pendingCount > 0 || res.committedNow > 0 || res.messages[2]!.text !== outBody;
        assert.equal(hit, isSafe, `seed=${SEED} iter=${i}: cmd=${JSON.stringify(cmd)}`);
    }
});

test("PBT: applyBatchPrunePass preserves message count, ids, roles, toolCallIds, thoughtSignature and replays identically", () => {
    const SEED = 0x33f9045b;
    const rng = mulberry32(SEED);
    const cfg: Partial<BatchPruneConfig> = {
        enabled: true,
        dedupReads: true,
        dedupCommands: true,
        purgeErrorInputs: true,
        shedOldMedia: true,
        snipEnabled: true,
        snipTriggerRatio: 0.5,
        snipTargetRatio: 0.3,
        snipMinToolTokens: 100,
        snipKeepRecentMessages: 2,
        minSavingsTokens: 1,
    };

    for (let c = 0; c < 40; c++) {
        const msgs: BiliMessage[] = [{ id: "u0", role: "user", contentType: "text", text: "start" }];
        const nPairs = 4 + Math.floor(rng() * 5);
        for (let p = 0; p < nPairs; p++) {
            const sig = p % 2 === 0 ? `sig_${c}_${p}` : undefined;
            const callPart: Record<string, unknown> = {
                functionCall: { name: "read_file", args: { path: `f_${p % 2}.ts`, StartLine: 1, EndLine: 50 }, id: `call_${p}` },
                ...(sig ? { thoughtSignature: sig } : {}),
            };
            msgs.push({
                id: `a_${p}`,
                role: "assistant",
                contentType: "tool-call",
                toolName: "read_file",
                toolCallId: `call_${p}`,
                text: JSON.stringify({ path: `f_${p % 2}.ts`, StartLine: 1, EndLine: 50 }),
                rawGoogleParts: [{ text: "thinking...", thought: true, thoughtSignature: `rsig_${p}` }, callPart] as never,
            });
            msgs.push({
                id: `t_${p}`,
                role: "tool",
                contentType: "tool-result",
                toolName: "read_file",
                toolCallId: `call_${p}`,
                text: "x".repeat(800 + Math.floor(rng() * 1200)),
            });
        }
        msgs.push({ id: "u_last", role: "user", contentType: "text", text: "continue" });

        const refByRawId: Record<string, string> = {};
        msgs.forEach((m, idx) => { refByRawId[m.id] = `m${String(idx + 1).padStart(5, "0")}`; });

        const pass = applyBatchPrunePass(msgs, {
            config: cfg,
            ledger: createBatchPruneLedger(),
            refByRawId,
            modelContextLimit: 5000,
            currentTokens: 4000,
            currentTokensReflectsReplay: true,
            cachedPrefixTokens: 4000,
            nowMs: Date.now(),
        });

        assert.equal(pass.messages.length, msgs.length, `seed=${SEED} case=${c}: message length changed`);
        for (let i = 0; i < msgs.length; i++) {
            assert.equal(pass.messages[i]!.id, msgs[i]!.id);
            assert.equal(pass.messages[i]!.role, msgs[i]!.role);
            assert.equal(pass.messages[i]!.toolCallId, msgs[i]!.toolCallId);
            if (msgs[i]!.rawGoogleParts) {
                assert.deepEqual(pass.messages[i]!.rawGoogleParts, msgs[i]!.rawGoogleParts, "assistant thoughtSignature parts untouched");
            }
        }

        // Pure replay convergence without restamp
        const replayed = replayBatchPruneCommitted(msgs, pass.ledger, {
            refByRawId,
            contentStore: pass.contentStore,
        });
        assert.deepEqual(replayed.messages, pass.messages, `seed=${SEED} case=${c}: replay diverged from applyBatchPrunePass`);
    }
});

test("PBT: batch-prune bounds ledger to <=500 entries via FIFO eviction while preserving reprojectExcluded and Google fr.parts[].text archival", () => {
    const rng = mulberry32(0x33f90999);
    const msgs: BiliMessage[] = [{ id: "u0", role: "user", contentType: "text", text: "start" }];
    const refByRawId: Record<string, string> = { u0: "m00001" };
    let seq = 2;
    const totalPairs = 525;
    for (let p = 0; p < totalPairs; p++) {
        const tcId = `tc_ev_${p}`;
        const trId = `tr_ev_${p}`;
        const cid = `cid_ev_${p}`;
        const partExtra = p % 5 === 0 ? `PART_TEXT_${p} ` + "p".repeat(180) : "";
        const mainText = `tool output ${p} ` + "x".repeat(700 + Math.floor(rng() * 400));
        msgs.push(
            {
                id: tcId,
                role: "assistant",
                contentType: "tool-call",
                toolName: "read_file",
                toolCallId: cid,
                text: JSON.stringify({ Path: `src/ev_${p}.ts`, StartLine: 1, EndLine: 40 }),
            },
            {
                id: trId,
                role: "tool",
                contentType: "tool-result",
                toolName: "read_file",
                toolCallId: cid,
                text: mainText,
                ...(partExtra
                    ? {
                        rawGoogleParts: [{
                            functionResponse: {
                                id: cid,
                                name: "read_file",
                                response: { output: mainText },
                                parts: [{ text: partExtra }],
                            },
                        }],
                    }
                    : {}),
            },
        );
        refByRawId[tcId] = `m${String(seq++).padStart(5, "0")}`;
        refByRawId[trId] = `m${String(seq++).padStart(5, "0")}`;
    }
    msgs.push({ id: "u_tail", role: "user", contentType: "text", text: "finish" });
    refByRawId.u_tail = `m${String(seq++).padStart(5, "0")}`;

    const cfg: Partial<BatchPruneConfig> = {
        enabled: true,
        dedupReads: false,
        dedupCommands: false,
        purgeErrorInputs: false,
        shedOldMedia: false,
        snipEnabled: true,
        snipTriggerRatio: 0.4,
        snipTargetRatio: 0.1,
        snipMinToolTokens: 100,
        snipKeepRecentMessages: 2,
        minSavingsTokens: 1,
    };
    const pass = applyBatchPrunePass(msgs, {
        config: cfg,
        ledger: createBatchPruneLedger(),
        contentStore: createContentStore(),
        refByRawId,
        modelContextLimit: 50_000,
        currentTokens: 200_000,
        currentTokensReflectsReplay: true,
        nowMs: Date.now(),
    });
    const committedKeys = Object.keys(pass.ledger.committed);
    assert.ok(committedKeys.length <= 500, `ledger exceeded 500 entries: ${committedKeys.length}`);
    assert.equal(committedKeys.length, 500, "525 archivable entries must saturate and evict down to 500");

    // Evicted earliest entry must retain reprojectExcluded=true in contentStore; newest archived entry must carry fr.parts text
    assert.ok(pass.contentStore, "pass.contentStore must be defined");
    const evictedRef = refByRawId["tr_ev_0"]!;
    assert.equal(pass.contentStore.byRef[evictedRef]?.reprojectExcluded, true);
    const lastPartIdx = 520;
    const lastPartRef = refByRawId[`tr_ev_${lastPartIdx}`]!;
    const partHash = pass.contentStore.byRef[lastPartRef]?.hash;
    assert.ok(partHash && pass.contentStore.byHash[partHash]?.includes(`PART_TEXT_${lastPartIdx}`));

    // Replay parity on surviving entries
    const replayed = replayBatchPruneCommitted(msgs, pass.ledger, {
        refByRawId,
        contentStore: pass.contentStore,
    });
    for (const rawId of Object.keys(pass.ledger.committed)) {
        const origIdx = msgs.findIndex((m) => m.id === rawId);
        assert.ok(origIdx >= 0, `committed rawId ${rawId} must exist in msgs`);
        assert.equal(replayed.messages[origIdx]!.text, pass.messages[origIdx]!.text);
    }
});
