#!/usr/bin/env node
import { spawn } from "node:child_process";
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
    "tests/issue6963-v1internal-continuation.test.ts",
    "tests/v1-continuation-replay-ttl.test.ts",
];

const STATIC_GATES = [
    { name: "check:repo-hygiene", script: "scripts/check-repo-hygiene.mjs", repro: "npm run check:repo-hygiene" },
    { name: "check:unused-exports", script: "scripts/check-unused-exports.mjs", repro: "npm run check:unused-exports" },
    { name: "check:test-import-graph", script: "scripts/check-test-import-graph.mjs", repro: "npm run check:test-import-graph" },
    { name: "check:cycles", script: "scripts/check-cycles.mjs", repro: "npm run check:cycles" },
    { name: "check:file-size", script: "scripts/check-file-size.mjs", repro: "npm run check:file-size" },
];

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[A-Za-z]/g;
const STRONG_FAILURE_ANCHOR_RE = /(?:error TS\d+:|^\s*FAIL\b|AssertionError|^\s*not ok \d+|^\s*[✗✖]\s)/;
const FALLBACK_FAILURE_ANCHOR_RE = /\b(?:TypeError|SyntaxError|ReferenceError|RangeError|Error):/;

function stripAnsi(text) {
    return String(text ?? "").replace(ANSI_ESCAPE_RE, "");
}

export function parseNodeTestSummary(output) {
    const text = stripAnsi(output);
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

export function formatFailureDigest(output, verbose = false, maxLines = 25) {
    const raw = stripAnsi(output).replace(/\r\n/g, "\n").trimEnd();
    if (!raw) return "";
    const lines = raw.split("\n");
    if (verbose || lines.length <= maxLines) return `${raw}\n`;

    let anchorIdx = lines.findIndex((line) => STRONG_FAILURE_ANCHOR_RE.test(line));
    if (anchorIdx < 0) {
        anchorIdx = lines.findIndex((line) => FALLBACK_FAILURE_ANCHOR_RE.test(line));
    }
    let start;
    if (anchorIdx >= 0) {
        start = Math.max(0, anchorIdx - 2);
    } else {
        start = Math.max(0, lines.length - maxLines);
    }
    const end = Math.min(lines.length, start + maxLines);
    const slice = lines.slice(start, end);
    const omitted = lines.length - slice.length;
    const prefix = start > 0 ? `... (${start} leading line(s) omitted)\n` : "";
    const suffix = omitted > 0
        ? `\n... (${omitted} line(s) omitted; re-run with --verbose or BILI_CHECK_VERBOSE=1 for full output)\n`
        : "\n";
    return `${prefix}${slice.join("\n")}${suffix}`;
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

function execAsync(command, args) {
    const start = performance.now();
    return new Promise((resolve) => {
        const child = spawn(command, args, {
            cwd: patchedRoot,
            env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
            shell: false,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => { stdout += chunk; });
        child.stderr.on("data", (chunk) => { stderr += chunk; });
        child.once("error", (error) => {
            resolve({ error, status: 1, stdout, stderr, secs: ((performance.now() - start) / 1000).toFixed(2) });
        });
        child.once("close", (status) => {
            resolve({ error: null, status: status ?? 1, stdout, stderr, secs: ((performance.now() - start) / 1000).toFixed(2) });
        });
    });
}

function isVerboseMode() {
    if (process.argv.includes("--verbose")) return true;
    const v = String(process.env.BILI_CHECK_VERBOSE ?? "").trim().toLowerCase();
    return v === "1" || v === "true" || v === "yes";
}

function printFailure(label, res, repro, verbose) {
    if (res.error) {
        console.error(`FAIL [${label}] spawn error: ${res.error.message}`);
    } else {
        console.error(`FAIL [${label}] exit=${res.status} (${res.secs}s)`);
    }
    if (repro) console.error(`  repro: ${repro}`);
    const combined = [res.stdout, res.stderr].filter(Boolean).join("\n");
    const digest = formatFailureDigest(combined, verbose);
    if (digest) process.stderr.write(digest);
}

async function runStep(label, command, args, opts = {}) {
    const res = await execAsync(command, args);
    if (res.error || res.status !== 0) {
        printFailure(label, res, opts.repro, opts.verbose);
        process.exit(res.status || 1);
    }
    if (opts.expectNodeTests) {
        const summary = parseNodeTestSummary(`${res.stdout}\n${res.stderr}`);
        if (!summary || summary.tests <= 0 || summary.pass <= 0 || summary.fail > 0) {
            console.error(`FAIL [${label}] zero/empty or unparseable test summary (anti-false-green guard, ${res.secs}s)`);
            if (opts.repro) console.error(`  repro: ${opts.repro}`);
            const digest = formatFailureDigest([res.stdout, res.stderr].filter(Boolean).join("\n"), opts.verbose);
            if (digest) process.stderr.write(digest);
            process.exit(1);
        }
        console.log(`OK   ${label} (${summary.tests} tests, ${summary.pass} pass, ${res.secs}s)`);
        return summary.tests;
    }
    console.log(`OK   ${label} (${res.secs}s)`);
    return 0;
}

async function runNpmStep(label, args, opts = {}) {
    const spec = spawnNpmSpec(args);
    return runStep(label, spec.cmd, spec.args, { repro: `npm ${args.join(" ")}`, ...opts });
}

async function runParallelStaticGates(label, verbose) {
    const start = performance.now();
    const results = await Promise.all(
        STATIC_GATES.map(async (gate) => ({
            gate,
            res: await execAsync(process.execPath, [gate.script]),
        })),
    );
    const failed = results.filter((r) => r.res.error || r.res.status !== 0);
    const secs = ((performance.now() - start) / 1000).toFixed(2);
    if (failed.length > 0) {
        console.error(`FAIL [${label}] ${failed.length}/${STATIC_GATES.length} static gate(s) failed (${secs}s)`);
        for (const item of failed) {
            printFailure(item.gate.name, item.res, item.gate.repro, verbose);
        }
        process.exit(failed[0].res.status || 1);
    }
    const detail = results.map((r) => `${r.gate.name.replace(/^check:/, "")}:${r.res.secs}s`).join(", ");
    console.log(`OK   ${label} (${STATIC_GATES.length}/${STATIC_GATES.length} ok, ${secs}s; ${detail})`);
}

function discoverPbtSuites() {
    const testsDir = path.join(patchedRoot, "tests");
    return readdirSync(testsDir)
        .filter((name) => /^pbt-.*\.test\.ts$/i.test(name))
        .sort()
        .map((name) => `tests/${name}`);
}

async function main() {
    const totalStart = performance.now();
    const verbose = isVerboseMode();
    const pbtFiles = discoverPbtSuites();
    if (pbtFiles.length === 0) {
        console.error("FAIL [proxy pbt] no pbt-*.test.ts suites found under tests/");
        process.exit(1);
    }

    let totalTests = 0;
    await runNpmStep("1/6 typecheck", ["run", "typecheck"], { verbose });
    await runParallelStaticGates("2/6 static gates", verbose);
    totalTests += await runNpmStep("3/6 kernel test", ["--prefix", "kernel", "test"], {
        expectNodeTests: true,
        repro: "npm --prefix kernel test",
        verbose,
    });
    totalTests += await runStep(
        `4/6 redline contracts (${REDLINE_TEST_SUITES.length} suites)`,
        process.execPath,
        ["--import", "./tests/preload-storage-baseline.mjs", "--import", "./tests/preload-test-env.mjs", "--import", "tsx", "--test", ...REDLINE_TEST_SUITES],
        {
            expectNodeTests: true,
            repro: `node --import ./tests/preload-storage-baseline.mjs --import ./tests/preload-test-env.mjs --import tsx --test ${REDLINE_TEST_SUITES.join(" ")}`,
            verbose,
        },
    );
    totalTests += await runStep(
        `5/6 proxy pbt (${pbtFiles.length} suites)`,
        process.execPath,
        ["--import", "./tests/preload-storage-baseline.mjs", "--import", "./tests/preload-test-env.mjs", "--import", "tsx", "--test", ...pbtFiles],
        {
            expectNodeTests: true,
            repro: "node --import ./tests/preload-storage-baseline.mjs --import ./tests/preload-test-env.mjs --import tsx --test tests/pbt-*.test.ts",
            verbose,
        },
    );
    await runNpmStep("6/6 bench --assert", ["run", "bench", "--", "--assert"], {
        repro: "npm run bench -- --assert",
        verbose,
    });

    const totalSecs = ((performance.now() - totalStart) / 1000).toFixed(2);
    console.log(`PASS check:fast (6 stages / 10 gates, ${totalTests} tests, ${REDLINE_TEST_SUITES.length} redline + ${pbtFiles.length} pbt suites, ${totalSecs}s)`);
}

const invoked = process.argv[1];
const isMain = !!invoked && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(invoked);
if (isMain) {
    main().catch((err) => {
        console.error(`FAIL check:fast: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    });
}
