#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const patchedRoot = path.resolve(scriptDir, "..");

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

function runStep(label, command, args) {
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
    console.log(`OK   ${label} (${secs}s)`);
}

function runNpmStep(label, args) {
    const spec = spawnNpmSpec(args);
    runStep(label, spec.cmd, spec.args);
}

function discoverPbtSuites() {
    const testsDir = path.join(patchedRoot, "tests");
    return readdirSync(testsDir)
        .filter((name) => /^pbt-.*\.test\.ts$/i.test(name))
        .sort()
        .map((name) => `tests/${name}`);
}

const totalStart = performance.now();
const pbtFiles = discoverPbtSuites();
if (pbtFiles.length === 0) {
    console.error("FAIL [proxy pbt] no pbt-*.test.ts suites found under tests/");
    process.exit(1);
}

runNpmStep("1/9 typecheck", ["run", "typecheck"]);
runNpmStep("2/9 check:repo-hygiene", ["run", "check:repo-hygiene"]);
runNpmStep("3/9 check:unused-exports", ["run", "check:unused-exports"]);
runNpmStep("4/9 check:test-import-graph", ["run", "check:test-import-graph"]);
runNpmStep("5/9 check:cycles", ["run", "check:cycles"]);
runNpmStep("6/9 check:file-size", ["run", "check:file-size"]);
runNpmStep("7/9 kernel test", ["--prefix", "kernel", "test"]);
runStep(
    `8/9 proxy pbt (${pbtFiles.length} suites)`,
    process.execPath,
    ["--import", "./tests/preload-storage-baseline.mjs", "--import", "./tests/preload-test-env.mjs", "--import", "tsx", "--test", ...pbtFiles],
);
runNpmStep("9/9 bench --assert", ["run", "bench", "--", "--assert"]);

const totalSecs = ((performance.now() - totalStart) / 1000).toFixed(2);
console.log(`PASS check:fast (9 steps, ${pbtFiles.length} pbt suites, ${totalSecs}s)`);
