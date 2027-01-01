import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    discoverAntigravitySuites,
    listMissingExactSuites,
    verifyAntigravityTestSummary,
} from "../scripts/test-antigravity.mjs";
import {
    collectInertAntigravityConfigKeys,
    KNOWN_TOP_LEVEL_KEYS,
    warnInertAntigravityConfigKeys,
    warnUnknownTopLevelKeys,
} from "../src/config/file.ts";
import { validateConfigFile, validateConfigObject } from "../src/config/validate.ts";
import { setLogCapture } from "../src/logger.ts";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PATCHED_DIR = path.resolve(TEST_DIR, "..");
const REPO_ROOT = path.resolve(PATCHED_DIR, "..");
const LAUNCH_PS1 = path.join(REPO_ROOT, "launch-antigravity.ps1");
const COMMON_PS1 = path.join(PATCHED_DIR, "scripts", "bili-launcher-common.ps1");
const SILENT_VBS = path.join(REPO_ROOT, "launch-antigravity-silent.vbs");
const CONFIG_JSON = path.join(REPO_ROOT, "bili-antigravity.json");
const REAL_DIST_JS = path.join(PATCHED_DIR, "dist", "index.js");

function availablePowerShells(): string[] {
    if (process.platform !== "win32") return [];
    return ["pwsh", "powershell.exe"].filter((exe) => {
        const r = spawnSync(exe, ["-NoProfile", "-Command", "exit 0"], { encoding: "utf8", timeout: 10_000 });
        return r.error === undefined && r.status === 0;
    });
}

function cleanEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "CLOUD_CODE_URL", "BILI_SESSIONS_DIR"]) {
        delete env[k];
    }
    for (const [k, v] of Object.entries(extra)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
    }
    return env;
}

test("Batch C1: test:antigravity discovers previously missed audit/storage/health suites and has zero missing exact entries", () => {
    const missing = listMissingExactSuites(PATCHED_DIR);
    assert.deepEqual(missing, [], `EXACT_SUITES contains missing files: ${missing.join(", ")}`);

    const suites = discoverAntigravitySuites(PATCHED_DIR);
    for (const expected of [
        "tests/audit-dark-bugs-round2.test.ts",
        "tests/audit-dark-bugs-round5.test.ts",
        "tests/audit-batch-a-antigravity.test.ts",
        "tests/audit-batch-b-antigravity.test.ts",
        "tests/audit-batch-c-antigravity.test.ts",
        "tests/route1-health-fixes.test.ts",
        "tests/bounded-storage-scale.test.ts",
        "tests/archive-reference-counts.test.ts",
        "tests/runtime-audit-fixes-v218.test.ts",
        "tests/issue1815-unknown-top-level-keys.test.ts",
    ]) {
        assert.ok(suites.includes(expected), `expected test:antigravity to include ${expected}`);
    }
});

test("Batch C1: verifyAntigravityTestSummary enforces anti-false-green guard against zero-test, all-skipped, and unparseable runs", () => {
    const okOut = ["ℹ tests 12", "ℹ suites 0", "ℹ pass 11", "ℹ fail 0", "ℹ skipped 1"].join("\n");
    const okRes = verifyAntigravityTestSummary(okOut, 0);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.summary?.tests, 12);
    assert.equal(okRes.summary?.pass, 11);

    const zeroOut = ["ℹ tests 0", "ℹ pass 0", "ℹ fail 0", "ℹ skipped 0"].join("\n");
    assert.equal(verifyAntigravityTestSummary(zeroOut, 0).ok, false);
    assert.equal(verifyAntigravityTestSummary(zeroOut, 0).reason, "zero-tests");

    const allSkippedOut = ["ℹ tests 5", "ℹ pass 0", "ℹ fail 0", "ℹ skipped 5"].join("\n");
    assert.equal(verifyAntigravityTestSummary(allSkippedOut, 0).ok, false);
    assert.equal(verifyAntigravityTestSummary(allSkippedOut, 0).reason, "all-skipped");

    const failOut = ["ℹ tests 5", "ℹ pass 4", "ℹ fail 1", "ℹ skipped 0"].join("\n");
    assert.equal(verifyAntigravityTestSummary(failOut, 0).ok, false);
    assert.equal(verifyAntigravityTestSummary(failOut, 0).reason, "failed-tests");

    assert.equal(verifyAntigravityTestSummary("no summary here", 0).reason, "unparseable-summary");
    assert.equal(verifyAntigravityTestSummary(okOut, 1).reason, "nonzero-exit");
});

test("Batch C3: KNOWN_TOP_LEVEL_KEYS includes FileConfig fields and inert upstream keys warn once per unique set", () => {
    assert.ok(KNOWN_TOP_LEVEL_KEYS.has("modelEndpointPatterns"));
    assert.ok(KNOWN_TOP_LEVEL_KEYS.has("snapshot"));

    // Repo bili-antigravity.json must validate cleanly with zero errors and zero inert warnings
    const repoValidation = validateConfigFile(CONFIG_JSON);
    assert.equal(repoValidation.ok, true, `bili-antigravity.json errors: ${repoValidation.errors.join("; ")}`);
    assert.deepEqual(repoValidation.warnings, [], `bili-antigravity.json warnings: ${repoValidation.warnings.join("; ")}`);

    // Disabled/empty compatibility values stay silent
    assert.deepEqual(
        collectInertAntigravityConfigKeys({
            autoUpdate: false,
            autoRestartOnUpdate: false,
            cacheKeepalive: {},
            guardrails: { textRunThreshold: 500 },
            storage: { walJournalSizeLimitBytes: 16_777_216 },
        }),
        [],
    );
    assert.deepEqual(collectInertAntigravityConfigKeys({ cacheKeepalive: { enabled: false } }), []);

    // Active upstream-only keys are surfaced deterministically
    const inertKeys = collectInertAntigravityConfigKeys({
        cacheKeepalive: { enabled: true },
        rollout: { features: { egressPlane: true } },
        autoRestartOnUpdate: true,
        pi: { enabled: true },
        opencode: { inline: true },
        compress: { outputSteering: { enabled: true } },
        guardrails: { bashTimeout: 60, maxOutputBytes: 50000, repetition: true, textRunThreshold: 500 },
        storage: { sqliteAutoDownload: true, backend: "mysql", mysql: { dsn: "mysql://x" } },
    });
    for (const k of [
        "autoRestartOnUpdate",
        "cacheKeepalive",
        "compress.outputSteering",
        "guardrails.bashTimeout",
        "guardrails.maxOutputBytes",
        "guardrails.repetition",
        "opencode",
        "pi",
        "rollout",
        "storage.backend",
        "storage.mysql",
        "storage.sqliteAutoDownload",
    ]) {
        assert.ok(inertKeys.includes(k), `expected inert key ${k}, got: ${inertKeys.join(", ")}`);
    }

    const logs: Array<{ level: string; msg: string }> = [];
    setLogCapture((level, msg) => logs.push({ level, msg }));
    try {
        // modelEndpointPatterns & snapshot must not trigger unknown-key warning
        warnUnknownTopLevelKeys({ modelEndpointPatterns: [], snapshot: { shadow: true } });
        assert.equal(
            logs.filter((l) => l.msg.includes("ignoring unknown top-level config key")).length,
            0,
        );

        // One-time dedup per key set for inert keys
        const inertPrefix = "[acp-config] ignoring inert upstream-only config key(s) in Antigravity single-line mode:";
        warnInertAntigravityConfigKeys({ rollout: { testFlag: 1 }, cacheKeepalive: { enabled: true } });
        warnInertAntigravityConfigKeys({ rollout: { testFlag: 2 }, cacheKeepalive: { enabled: true } });
        assert.equal(logs.filter((l) => l.msg.startsWith(inertPrefix)).length, 1);

        warnInertAntigravityConfigKeys({ guardrails: { bashTimeout: 30 } });
        assert.equal(logs.filter((l) => l.msg.startsWith(inertPrefix)).length, 2);
    } finally {
        setLogCapture(null);
    }
});

test("Batch C2: validateConfigObject catches broken compress/provider/billing blocks without touching disk", () => {
    const badTypo = validateConfigObject({
        host: "127.0.0.1",
        port: 8787,
        compress: { nudgeMinUsge: "60%" },
    });
    assert.equal(badTypo.ok, false);
    assert.match(badTypo.errors.join("; "), /nudgeMinUsge/);

    const badPct = validateConfigObject({
        host: "127.0.0.1",
        port: 8787,
        compress: { maxContextLimit: "not-a-percent" },
    });
    assert.equal(badPct.ok, false);
    assert.match(badPct.errors.join("; "), /compress failed runtime validation/);

    const badProviderModel = validateConfigObject({
        host: "127.0.0.1",
        port: 8787,
        providers: {
            "https://daily-cloudcode-pa.googleapis.com": {
                models: {
                    "gemini-4-*": {
                        context: 512000,
                        compress: { badSubField: true },
                    },
                },
            },
        },
    });
    assert.equal(badProviderModel.ok, false);
    assert.match(badProviderModel.errors.join("; "), /badSubField/);
});

test("Batch C2: -Diagnose fixes fresh sessions & Antigravity CLOUD_CODE_URL false warns, hints npm install, and flags broken compress", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    const exe = shells[0]!;
    const sandbox = mkdtempSync(path.join(os.tmpdir(), "bili-batch-c-diag-"));
    try {
        const repoDir = path.join(sandbox, "billion-context-patched");
        mkdirSync(path.join(repoDir, "scripts"), { recursive: true });
        mkdirSync(path.join(repoDir, "kernel"), { recursive: true });
        copyFileSync(LAUNCH_PS1, path.join(sandbox, "launch-antigravity.ps1"));
        copyFileSync(COMMON_PS1, path.join(repoDir, "scripts", "bili-launcher-common.ps1"));

        const fakeAgy = path.join(sandbox, "Antigravity.exe");
        writeFileSync(fakeAgy, "stub", "utf8");
        const cfgPath = path.join(sandbox, "bili-antigravity.json");
        const freePort = 18799;
        writeFileSync(
            cfgPath,
            JSON.stringify({ host: "127.0.0.1", port: freePort, autoUpdate: false, compress: { maxContextLimit: "75%" } }, null, 2),
            "utf8",
        );

        // 1. Missing dist/index.js + missing node_modules -> must guide npm install + kernel install + build
        const uninitializedSessions = path.join(sandbox, "fresh-sessions-not-created-yet");
        const missingBuildRes = spawnSync(
            exe,
            ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(sandbox, "launch-antigravity.ps1"), "-Diagnose", "-AntigravityExe", fakeAgy],
            {
                cwd: sandbox,
                env: cleanEnv({
                    BILI_SESSIONS_DIR: uninitializedSessions,
                    CLOUD_CODE_URL: `http://127.0.0.1:${freePort}/bili/https://daily-cloudcode-pa.googleapis.com`,
                }),
                encoding: "utf8",
                timeout: 20_000,
            },
        );
        assert.equal(missingBuildRes.status, 1, "missing dist/index.js must exit 1");
        const installSteps = /npm install --ignore-scripts --no-fund --no-audit\r?\n\s+npm --prefix kernel install --ignore-scripts --no-fund --no-audit\r?\n\s+npm run build/;
        assert.match(missingBuildRes.stdout, /\[FAIL\] Build:.*dist\/index\.js missing/);
        assert.match(missingBuildRes.stdout, installSteps);
        // Fresh uninitialized sessions dir with accessible parent is now PASS (not false WARN)
        assert.match(missingBuildRes.stdout, /\[PASS\] Sessions\/SQLite:.*fresh state/);
        // Matching inherited CLOUD_CODE_URL in Antigravity terminal is now PASS (not false WARN)
        assert.match(missingBuildRes.stdout, /\[PASS\] Proxy Env:.*matches active bili proxy/);

        // Cold start without -Diagnose also surfaces full install + build command
        const coldLaunchRes = spawnSync(
            exe,
            ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(sandbox, "launch-antigravity.ps1"), "-ProxyOnly"],
            { cwd: sandbox, env: cleanEnv({ BILI_SESSIONS_DIR: uninitializedSessions }), encoding: "utf8", timeout: 15_000 },
        );
        assert.equal(coldLaunchRes.status, 1);
        assert.match(`${coldLaunchRes.stdout}\n${coldLaunchRes.stderr}`, installSteps);

        // 2. Non-matching CLOUD_CODE_URL (wrong port) must still WARN
        const wrongPortEnvRes = spawnSync(
            exe,
            ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(sandbox, "launch-antigravity.ps1"), "-Diagnose", "-AntigravityExe", fakeAgy],
            {
                cwd: sandbox,
                env: cleanEnv({
                    BILI_SESSIONS_DIR: uninitializedSessions,
                    CLOUD_CODE_URL: `http://127.0.0.1:${freePort + 1}/bili/https://daily-cloudcode-pa.googleapis.com`,
                }),
                encoding: "utf8",
                timeout: 20_000,
            },
        );
        assert.match(wrongPortEnvRes.stdout, /\[WARN\] Proxy Env:.*CLOUD_CODE_URL=/);

        // 3. Broken compress block (non-object) fails even without real dist bundle
        writeFileSync(cfgPath, JSON.stringify({ host: "127.0.0.1", port: freePort, compress: "broken" }), "utf8");
        const badTypeRes = spawnSync(
            exe,
            ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(sandbox, "launch-antigravity.ps1"), "-Diagnose", "-AntigravityExe", fakeAgy],
            { cwd: sandbox, env: cleanEnv({ BILI_SESSIONS_DIR: uninitializedSessions }), encoding: "utf8", timeout: 20_000 },
        );
        assert.equal(badTypeRes.status, 1);
        assert.match(badTypeRes.stdout, /\[FAIL\] Config:.*compress must be a JSON object/);

        // 4. With real dist/index.js present, subtle typo inside compress block is caught by validate-config
        if (existsSync(REAL_DIST_JS)) {
            const distTarget = path.join(repoDir, "dist", "index.js");
            mkdirSync(path.dirname(distTarget), { recursive: true });
            copyFileSync(REAL_DIST_JS, distTarget);
            writeFileSync(
                cfgPath,
                JSON.stringify({ host: "127.0.0.1", port: freePort, autoUpdate: false, compress: { nudgeMinUsge: "60%" } }),
                "utf8",
            );
            const typoRes = spawnSync(
                exe,
                ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(sandbox, "launch-antigravity.ps1"), "-Diagnose", "-AntigravityExe", fakeAgy],
                { cwd: sandbox, env: cleanEnv({ BILI_SESSIONS_DIR: uninitializedSessions }), encoding: "utf8", timeout: 20_000 },
            );
            assert.equal(typoRes.status, 1, `expected FAIL on compress typo, got:\n${typoRes.stdout}`);
            assert.match(typoRes.stdout, /\[FAIL\] Config:.*nudgeMinUsge/);
        }
    } finally {
        rmSync(sandbox, { recursive: true, force: true });
    }
});

test("Batch C2: launch-antigravity-silent.vbs captures stderr/stdout root cause on failure and leaves temp clean on success", (t) => {
    if (process.platform !== "win32") {
        t.skip("Windows VBScript test requires win32");
        return;
    }

    const sandbox = mkdtempSync(path.join(os.tmpdir(), "bili-batch-c-vbs-"));
    const tempDir = path.join(sandbox, "temp");
    mkdirSync(tempDir, { recursive: true });
    const vbsPath = path.join(sandbox, "launch-antigravity-silent.vbs");
    const ps1Path = path.join(sandbox, "launch-antigravity.ps1");
    const logPath = path.join(tempDir, "bili-launcher-silent.log");
    copyFileSync(SILENT_VBS, vbsPath);

    try {
        // Success path: exit 0, zero logs, zero leftover temp capture files
        writeFileSync(ps1Path, "param([switch]$Gui)\nWrite-Host 'all good'\nexit 0\n", "utf8");
        const okRes = spawnSync("cscript.exe", ["//nologo", vbsPath], {
            cwd: sandbox,
            env: { ...process.env, TEMP: tempDir, TMP: tempDir, BILI_SILENT_NO_MSGBOX: "1" },
            encoding: "utf8",
            timeout: 15_000,
        });
        assert.equal(okRes.status, 0, okRes.stderr || okRes.stdout);
        assert.equal(existsSync(logPath), false, "success must not create silent failure log");
        assert.deepEqual(readdirSync(tempDir), [], "success must clean up temporary output capture file");

        // Failure path: exit 3 + stderr & Chinese Write-Host root cause preserved in bili-launcher-silent.log
        writeFileSync(
            ps1Path,
            'param([switch]$Gui)\nWrite-Error "missing-dependency-stderr"\nWrite-Host "[ERROR] 未找到编译产物 dist/index.js"\nexit 3\n',
            "utf8",
        );
        const failRes = spawnSync("cscript.exe", ["//nologo", vbsPath], {
            cwd: sandbox,
            env: { ...process.env, TEMP: tempDir, TMP: tempDir, BILI_SILENT_NO_MSGBOX: "1" },
            encoding: "utf8",
            timeout: 15_000,
        });
        assert.equal(failRes.status, 3, `expected exit 3, got ${failRes.status}`);
        assert.equal(existsSync(logPath), true, "failure must create bili-launcher-silent.log");
        const logContent = readFileSync(logPath, "utf8");
        assert.match(logContent, /code 3/);
        assert.match(logContent, /missing-dependency-stderr/);
        assert.match(logContent, /未找到编译产物/);
        assert.deepEqual(readdirSync(tempDir), ["bili-launcher-silent.log"], "failure must remove temp capture file leaving only main log");
    } finally {
        rmSync(sandbox, { recursive: true, force: true });
    }
});
