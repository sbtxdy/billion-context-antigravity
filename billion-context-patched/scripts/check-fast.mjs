#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const patchedRoot = path.resolve(scriptDir, "..");

export const REDLINE_TEST_SUITES = [
    "tests/arch-gates.test.ts",
    "tests/repo-hygiene.test.ts",
    "tests/launcher-and-config-contract.test.ts",
    "tests/admin-origin.test.ts",
    "tests/compress-audit-and-redact.test.ts",
    "tests/web-storage-diagnostics-redaction.test.ts",
];

export function parseNodeTestSummary(output) {
    const text = String(output ?? "");
    const grabLast = (label) => {
        const re = new RegExp(`^(?:#|ℹ)\\s+${label}\\s+(\\d+)\\s*$`, "gm");
        let last = null;
        let m;
        while ((m = re.exec(text)) !== null) last = Number(m[1]);
        return last;
    };
    const tests = grabLast("tests");
    const pass = grabLast("pass");
    const fail = grabLast("fail");
    const skipped = grabLast("skipped") ?? 0;
    if (tests === null || pass === null || fail === null) return null;
    return { tests, pass, fail, skipped };
}

function spawnNpmSpec(args) {
    const npmCli = process.env.npm_execpath;
    if (npmCli) {
        return { cmd: process.execPath, args: [npmCli, ...args] };
    }
    if (process.platform === "win32") {
        return { cmd: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", ["npm", ...args].join(" ")] };
    }
    return { cmd: "npm", args };
}

function runStep(label, command, args, opts = {}) {
    const start = performance.now();
    const res = spawnSync(command, args, {
        cwd: patchedRoot,
        encoding: "utf8",
        shell: false,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
    });
    const secs = ((performance.now() - start) / 1000).toFixed(2);
    if (res.error) {
        console.error(`FAIL [${label}] spawn error: ${res.error.message}`);
        process.exit(1);
    }
    if (res.status !== 0) {
        console.error(`FAIL [${label}] exit=${res.status} (${secs}s)`);
        if (res.stdout) process.stderr.write(res.stdout);
        if (res.stderr) process.stderr.write(res.stderr);
        process.exit(res.status ?? 1);
    }
    if (opts.expectNodeTests) {
        const summary = parseNodeTestSummary(`${res.stdout ?? ""}\n${res.stderr ?? ""}`);
        if (!summary || summary.tests <= 0 || summary.pass <= 0 || summary.fail > 0) {
            console.error(`FAIL [${label}] zero/empty or unparseable test summary (anti-false-green guard, ${secs}s)`);
            if (res.stdout) process.stderr.write(res.stdout);
            if (res.stderr) process.stderr.write(res.stderr);
            process.exit(1);
        }
        console.log(`OK   ${label} (${summary.tests} tests, ${summary.pass} pass, ${secs}s)`);
        return summary.tests;
    }
    console.log(`OK   ${label} (${secs}s)`);
    return 0;
}

function runNpmStep(label, args, opts = {}) {
    const spec = spawnNpmSpec(args);
    return runStep(label, spec.cmd, spec.args, opts);
}

function discoverPbtSuites() {
    const testsDir = path.join(patchedRoot, "tests");
    return readdirSync(testsDir)
        .filter((name) => /^pbt-.*\.test\.ts$/i.test(name))
        .sort()
        .map((name) => `tests/${name}`);
}

function main() {
    const totalStart = performance.now();
    const pbtFiles = discoverPbtSuites();
    if (pbtFiles.length === 0) {
        console.error("FAIL [proxy pbt] no pbt-*.test.ts suites found under tests/");
        process.exit(1);
    }

    let totalTests = 0;
    runNpmStep("1/10 typecheck", ["run", "typecheck"]);
    runNpmStep("2/10 check:repo-hygiene", ["run", "check:repo-hygiene"]);
    runNpmStep("3/10 check:unused-exports", ["run", "check:unused-exports"]);
    runNpmStep("4/10 check:test-import-graph", ["run", "check:test-import-graph"]);
    runNpmStep("5/10 check:cycles", ["run", "check:cycles"]);
    runNpmStep("6/10 check:file-size", ["run", "check:file-size"]);
    totalTests += runNpmStep("7/10 kernel test", ["--prefix", "kernel", "test"], { expectNodeTests: true });
    totalTests += runStep(
        `8/10 redline contracts (${REDLINE_TEST_SUITES.length} suites)`,
        process.execPath,
        ["--import", "./tests/preload-storage-baseline.mjs", "--import", "./tests/preload-test-env.mjs", "--import", "tsx", "--test", ...REDLINE_TEST_SUITES],
        { expectNodeTests: true },
    );
    totalTests += runStep(
        `9/10 proxy pbt (${pbtFiles.length} suites)`,
        process.execPath,
        ["--import", "./tests/preload-storage-baseline.mjs", "--import", "./tests/preload-test-env.mjs", "--import", "tsx", "--test", ...pbtFiles],
        { expectNodeTests: true },
    );
    runNpmStep("10/10 bench --assert", ["run", "bench", "--", "--assert"]);

    const totalSecs = ((performance.now() - totalStart) / 1000).toFixed(2);
    console.log(`PASS check:fast (10 steps, ${totalTests} tests, ${REDLINE_TEST_SUITES.length} redline + ${pbtFiles.length} pbt suites, ${totalSecs}s)`);
}

const invoked = process.argv[1];
const isMain = !!invoked && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(invoked);
if (isMain) main();
