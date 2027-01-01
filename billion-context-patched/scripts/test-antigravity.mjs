#!/usr/bin/env node
// Fast daily regression suite focused on Antigravity (Windows + Google v1internal
// + Web dashboard + SQLite storage + BatchPrune + redline contracts).
// Uses Node's native TypeScript type-stripping + synchronous `.js -> .ts`
// registerHooks when available (Node >= 22.18/26), with automatic fallback to
// `tsx` (or forced via BILI_TEST_LOADER=tsx).
import { spawn } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import * as nodeModule from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseNodeTestSummary, REDLINE_TEST_SUITES } from "./check-fast.mjs";
import {
    acquireLock,
    blockedMessage,
    diffSnapshots,
    forceEnabled,
    leakFailureMessage,
    leakGuardEnabled,
    leakWarningMessage,
    releaseLock,
    releaseLockSync,
    resolveLockPath,
    resolveProductionSessionsDir,
    resolveTestConcurrency,
    snapshotSessionsTree,
} from "./test-suite-lock.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const patchedRoot = path.resolve(scriptDir, "..");

export const EXACT_SUITES = new Set([
    ...REDLINE_TEST_SUITES,
    "tests/agy-dart-enhancements.test.ts",
    "tests/agyrs-read-slices.test.ts",
    "tests/archive-reference-counts.test.ts",
    "tests/archive-search-index.test.ts",
    "tests/benchmark-metrics.test.ts",
    "tests/billing-web.test.ts",
    "tests/bounded-storage-scale.test.ts",
    "tests/cache-warn.test.ts",
    "tests/checkpoint-context.test.ts",
    "tests/cli-export.test.ts",
    "tests/cold-block-read.test.ts",
    "tests/command-build.test.ts",
    "tests/command-lines.test.ts",
    "tests/command-ps-git.test.ts",
    "tests/command-structured.test.ts",
    "tests/conflict-lifecycle.test.ts",
    "tests/conflict-remediation.test.ts",
    "tests/context-prefetch.test.ts",
    "tests/egress-signature-exclusion.test.ts",
    "tests/google-history.test.ts",
    "tests/history-replay.test.ts",
    "tests/ingest-progress.test.ts",
    "tests/incremental-read.test.ts",
    "tests/incremental-read-prune.test.ts",
    "tests/issue1815-unknown-top-level-keys.test.ts",
    "tests/issue3129-v1internal.test.ts",
    "tests/issue3572-web-jsonc-config.test.ts",
    "tests/issue6947-turn-final-writeback.test.ts",
    "tests/issue7156-pure-sqlite-refusal.test.ts",
    "tests/issue7156-storage-corruption.test.ts",
    "tests/open-objectives-audit.test.ts",
    "tests/predictive-context-wire.test.ts",
    "tests/protected-tools-config.test.ts",
    "tests/retrieval-metrics.test.ts",
    "tests/route1-health-fixes.test.ts",
    "tests/routine-nudge-guard.test.ts",
    "tests/routing.test.ts",
    "tests/runtime-audit-fixes-v218.test.ts",
    "tests/runtime-polish-and-compact.test.ts",
    "tests/search-context-ranking.test.ts",
    "tests/search-file-history.test.ts",
    "tests/search-setting-history.test.ts",
    "tests/sessions-dir-config.test.ts",
    "tests/snip-symbol-outline.test.ts",
    "tests/storage-block-prefetch.test.ts",
    "tests/storage-maintenance-cli.test.ts",
    "tests/test-suite-lock.test.ts",
]);

const SUITE_PATTERNS = [
    /^adaptive-(?:command|context|prune)(?:-.*)?\.test\.ts$/i,
    /^context-feedback(?:-.*)?\.test\.ts$/i,
    /^audit-.*\.test\.ts$/i,
    /^wave\d+.*\.test\.ts$/i,
    /^windows-launcher.*\.test\.ts$/i,
    /antigravity.*\.test\.ts$/i,
    /^pbt-.*\.test\.ts$/i,
    /^web-.*\.test\.ts$/i,
    /^batch-prune-.*\.test\.ts$/i,
    /(?:^|-)google(?:[-.]|$).*\.test\.ts$/i,
];

export function listMissingExactSuites(rootDir = patchedRoot) {
    const missing = [];
    for (const rel of EXACT_SUITES) {
        if (!existsSync(path.join(rootDir, rel))) missing.push(rel);
    }
    return missing.sort();
}

export function discoverAntigravitySuites(rootDir = patchedRoot) {
    const testsDir = path.join(rootDir, "tests");
    const out = new Set();
    for (const rel of EXACT_SUITES) {
        if (existsSync(path.join(rootDir, rel))) out.add(rel);
    }
    for (const ent of readdirSync(testsDir, { withFileTypes: true })) {
        if (!ent.isFile() || !ent.name.endsWith(".test.ts")) continue;
        if (SUITE_PATTERNS.some((re) => re.test(ent.name))) {
            out.add(`tests/${ent.name}`);
        }
    }
    return [...out].sort();
}

export function supportsNativeTypeStripping(env = process.env) {
    const forced = String(env.BILI_TEST_LOADER ?? "").trim().toLowerCase();
    if (forced === "tsx") return false;
    if (forced === "native") return true;
    const [major, minor] = process.versions.node.split(".").map(Number);
    const hasNativeStrip = major > 22 || (major === 22 && minor >= 18);
    return hasNativeStrip && typeof nodeModule.registerHooks === "function";
}

export function buildAntigravityTestArgs(suites, env = process.env) {
    const loaderArgs = supportsNativeTypeStripping(env)
        ? ["--import", "./tests/preload-native-ts.mjs"]
        : ["--import", "tsx"];
    return [
        "--import", "./tests/preload-storage-baseline.mjs",
        "--import", "./tests/preload-test-env.mjs",
        ...loaderArgs,
        "--test",
        `--test-concurrency=${resolveTestConcurrency(env)}`,
        ...suites,
    ];
}

const SUMMARY_TAIL_LIMIT_CHARS = 65_536;

export function verifyAntigravityTestSummary(output, exitCode = 0) {
    const summary = parseNodeTestSummary(output);
    if (exitCode !== 0) {
        return { ok: false, reason: "nonzero-exit", summary };
    }
    if (!summary) {
        return { ok: false, reason: "unparseable-summary", summary: null };
    }
    if (summary.tests <= 0) {
        return { ok: false, reason: "zero-tests", summary };
    }
    if (summary.fail > 0) {
        return { ok: false, reason: "failed-tests", summary };
    }
    if (summary.pass <= 0) {
        return {
            ok: false,
            reason: summary.skipped > 0 ? "all-skipped" : "zero-pass",
            summary,
        };
    }
    return { ok: true, reason: "ok", summary };
}

function appendTail(prev, chunk) {
    const next = prev + chunk;
    return next.length > SUMMARY_TAIL_LIMIT_CHARS
        ? next.slice(next.length - SUMMARY_TAIL_LIMIT_CHARS)
        : next;
}

function spawnAntigravitySuite(args) {
    return new Promise((resolve) => {
        let child;
        try {
            child = spawn(process.execPath, args, {
                cwd: patchedRoot,
                stdio: ["inherit", "pipe", "pipe"],
                windowsHide: true,
            });
        } catch (err) {
            console.error(`[test:antigravity] spawn failed: ${err instanceof Error ? err.message : String(err)}`);
            resolve({ code: 1, tailOutput: "" });
            return;
        }
        let tailOutput = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
            process.stdout.write(chunk);
            tailOutput = appendTail(tailOutput, chunk);
        });
        child.stderr.on("data", (chunk) => {
            process.stderr.write(chunk);
            tailOutput = appendTail(tailOutput, chunk);
        });
        const onSignal = (sig) => {
            try {
                child.kill(sig);
            } catch {
                /* already gone */
            }
            setTimeout(() => process.exit(130), 3000).unref();
        };
        const sigintHandler = () => onSignal("SIGINT");
        const sigtermHandler = () => onSignal("SIGTERM");
        process.on("SIGINT", sigintHandler);
        process.on("SIGTERM", sigtermHandler);
        const cleanupSignals = () => {
            process.off("SIGINT", sigintHandler);
            process.off("SIGTERM", sigtermHandler);
        };
        child.once("error", (err) => {
            cleanupSignals();
            console.error(`[test:antigravity] spawn failed: ${err.message}`);
            resolve({ code: 1, tailOutput });
        });
        child.once("close", (c, signal) => {
            cleanupSignals();
            resolve({ code: c === null ? (signal ? 1 : 0) : c, tailOutput });
        });
    });
}

async function main() {
    const startMs = performance.now();
    const extraSuites = process.argv.slice(2).filter((arg) => !arg.startsWith("-"));
    if (extraSuites.length === 0) {
        const missingExact = listMissingExactSuites(patchedRoot);
        if (missingExact.length > 0) {
            console.error(`FAIL test:antigravity: missing EXACT_SUITES entries: ${missingExact.join(", ")}`);
            process.exit(1);
        }
    }
    const suites = extraSuites.length > 0 ? extraSuites : discoverAntigravitySuites(patchedRoot);
    if (suites.length === 0) {
        console.error("FAIL test:antigravity: no matching suites discovered");
        process.exit(1);
    }
    const loader = supportsNativeTypeStripping() ? "native-ts" : "tsx";
    const concurrency = resolveTestConcurrency();
    const args = buildAntigravityTestArgs(suites);

    const lockPath = resolveLockPath();
    let ownsLock = false;
    if (!forceEnabled()) {
        const meta = { pid: process.pid, cmdline: process.argv.join(" "), cwd: process.cwd() };
        const res = await acquireLock(lockPath, meta);
        if (!res.acquired) {
            if (res.holder) console.error(blockedMessage(res.holder, lockPath));
            else console.error(`[test:antigravity] could not claim ${lockPath}; another suite likely owns it.`);
            process.exit(1);
        }
        ownsLock = true;
        process.on("exit", () => releaseLockSync(lockPath, process.pid));
    }

    const guardOn = ownsLock && leakGuardEnabled();
    const prodDir = guardOn ? resolveProductionSessionsDir() : null;
    const before = prodDir !== null ? snapshotSessionsTree(prodDir) : null;

    console.log(`[test:antigravity] running ${suites.length} suite(s) via ${loader} (concurrency=${concurrency})`);
    let code = 1;
    let tailOutput = "";
    try {
        const runRes = await spawnAntigravitySuite(args);
        code = runRes.code;
        tailOutput = runRes.tailOutput;
    } finally {
        if (ownsLock) await releaseLock(lockPath, process.pid);
    }

    if (prodDir !== null) {
        const after = snapshotSessionsTree(prodDir);
        const { created, changed } = diffSnapshots(before, after);
        if (changed.length > 0) console.error(leakWarningMessage(changed));
        if (created.length > 0) {
            console.error(leakFailureMessage(prodDir, created));
            code = code === 0 ? 1 : code;
        }
    }

    const verdict = verifyAntigravityTestSummary(tailOutput, code);
    if (code === 0 && !verdict.ok) {
        console.error(
            `FAIL test:antigravity: anti-false-green guard rejected run (${verdict.reason}; summary=${JSON.stringify(verdict.summary)})`,
        );
        code = 1;
    }

    const secs = ((performance.now() - startMs) / 1000).toFixed(2);
    if (code !== 0) {
        console.error(`FAIL test:antigravity (${suites.length} suites, loader=${loader}, ${secs}s)`);
        process.exit(code);
    }
    const s = verdict.summary;
    const counts = s ? `${s.tests} tests, ${s.pass} pass, ${s.skipped} skipped, ` : "";
    console.log(`PASS test:antigravity (${suites.length} suites, ${counts}loader=${loader}, ${secs}s)`);
}

const invoked = process.argv[1];
const isMain = !!invoked && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(invoked);
if (isMain) {
    main().catch((err) => {
        console.error(`FAIL test:antigravity: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    });
}
