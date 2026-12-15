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
import { REDLINE_TEST_SUITES } from "./check-fast.mjs";
import { resolveTestConcurrency } from "./test-suite-lock.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const patchedRoot = path.resolve(scriptDir, "..");

const EXACT_SUITES = new Set([
    ...REDLINE_TEST_SUITES,
    "tests/cli-export.test.ts",
    "tests/conflict-lifecycle.test.ts",
    "tests/conflict-remediation.test.ts",
    "tests/runtime-polish-and-compact.test.ts",
    "tests/sessions-dir-config.test.ts",
    "tests/storage-maintenance-cli.test.ts",
    "tests/test-suite-lock.test.ts",
]);

const SUITE_PATTERNS = [
    /^wave[123]-.*\.test\.ts$/i,
    /antigravity.*\.test\.ts$/i,
    /^pbt-.*\.test\.ts$/i,
    /^web-.*\.test\.ts$/i,
    /^batch-prune-.*\.test\.ts$/i,
    /(?:^|-)google(?:[-.]|$).*\.test\.ts$/i,
];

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

async function main() {
    const startMs = performance.now();
    const extraSuites = process.argv.slice(2).filter((arg) => !arg.startsWith("-"));
    const suites = extraSuites.length > 0 ? extraSuites : discoverAntigravitySuites(patchedRoot);
    if (suites.length === 0) {
        console.error("FAIL test:antigravity: no matching suites discovered");
        process.exit(1);
    }
    const loader = supportsNativeTypeStripping() ? "native-ts" : "tsx";
    const concurrency = resolveTestConcurrency();
    console.log(`[test:antigravity] running ${suites.length} suite(s) via ${loader} (concurrency=${concurrency})`);
    const args = buildAntigravityTestArgs(suites);
    const code = await new Promise((resolve) => {
        const child = spawn(process.execPath, args, {
            cwd: patchedRoot,
            stdio: "inherit",
            windowsHide: true,
        });
        child.once("error", (err) => {
            console.error(`[test:antigravity] spawn failed: ${err.message}`);
            resolve(1);
        });
        child.once("close", (c) => resolve(c ?? 1));
    });
    const secs = ((performance.now() - startMs) / 1000).toFixed(2);
    if (code !== 0) {
        console.error(`FAIL test:antigravity (${suites.length} suites, loader=${loader}, ${secs}s)`);
        process.exit(code);
    }
    console.log(`PASS test:antigravity (${suites.length} suites, loader=${loader}, ${secs}s)`);
}

const invoked = process.argv[1];
const isMain = !!invoked && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(invoked);
if (isMain) {
    main().catch((err) => {
        console.error(`FAIL test:antigravity: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    });
}
