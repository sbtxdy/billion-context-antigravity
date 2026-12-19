import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadOptions, parseCompressSettings, parseRouteEntry, resolveModelEntryOnRoute, type ModelEntry } from "../src/config.ts";
import { parseBiliConfig } from "../src/config/file.ts";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PATCHED_DIR = path.resolve(TEST_DIR, "..");
const REPO_ROOT = path.resolve(PATCHED_DIR, "..");

const LAUNCH_PS1 = path.join(REPO_ROOT, "launch-antigravity.ps1");
const STOP_PS1 = path.join(REPO_ROOT, "stop-bili-proxy.ps1");
const COMMON_PS1 = path.join(PATCHED_DIR, "scripts", "bili-launcher-common.ps1");
const LAUNCH_CMD = path.join(REPO_ROOT, "launch-antigravity.cmd");
const STOP_CMD = path.join(REPO_ROOT, "stop-bili-proxy.cmd");
const SILENT_VBS = path.join(REPO_ROOT, "launch-antigravity-silent.vbs");
const DASHBOARD_CMD = path.join(REPO_ROOT, "open-bili-dashboard.cmd");
const CONFIG_JSON = path.join(REPO_ROOT, "bili-antigravity.json");

type JsonRecord = Record<string, unknown>;

function asRecord(v: unknown): JsonRecord | undefined {
    return v && typeof v === "object" && !Array.isArray(v) ? (v as JsonRecord) : undefined;
}

function hasExecutable(exe: string): boolean {
    const r = spawnSync(exe, ["-NoProfile", "-Command", "exit 0"], {
        encoding: "utf8",
        timeout: 10_000,
    });
    return r.error === undefined && r.status === 0;
}

let cachedPowerShells: string[] | null = null;

function availablePowerShells(): string[] {
    if (process.platform !== "win32") return [];
    if (cachedPowerShells === null) {
        cachedPowerShells = ["pwsh", "powershell.exe"].filter((exe) => hasExecutable(exe));
    }
    return cachedPowerShells;
}

function psQuote(s: string): string {
    return `'${s.replace(/'/g, "''")}'`;
}

function runPsInlineAsync(
    exe: string,
    scriptContent: string,
    timeoutMs = 20_000,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-ps-syntax-"));
    const scriptPath = path.join(tmpDir, "check.ps1");
    writeFileSync(scriptPath, `\uFEFF${scriptContent}`, "utf8");
    return new Promise((resolve, reject) => {
        const child = spawn(
            exe,
            ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
            { cwd: tmpDir, stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => { stdout += chunk; });
        child.stderr.on("data", (chunk: string) => { stderr += chunk; });

        const cleanup = () => {
            try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best-effort */ }
        };
        const timer = setTimeout(() => {
            child.kill("SIGKILL");
            cleanup();
            reject(new Error(`${exe} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        child.once("error", (err) => {
            clearTimeout(timer);
            cleanup();
            reject(err);
        });
        child.once("close", (code) => {
            clearTimeout(timer);
            cleanup();
            resolve({ status: code, stdout, stderr });
        });
    });
}

test("root Windows launcher entry scripts and isolation invariants hold", () => {
    for (const file of [LAUNCH_PS1, STOP_PS1, COMMON_PS1, LAUNCH_CMD, STOP_CMD, SILENT_VBS, DASHBOARD_CMD, CONFIG_JSON]) {
        assert.ok(existsSync(file), `Expected root launcher file to exist: ${path.basename(file)}`);
    }

    const launchCmd = readFileSync(LAUNCH_CMD, "utf8");
    assert.match(launchCmd, /chcp 65001/i);
    assert.match(launchCmd, /where pwsh/i);
    assert.match(launchCmd, /launch-antigravity\.ps1/);
    assert.match(launchCmd, /%\*/);
    assert.match(launchCmd, /cmdcmdline/i);
    assert.match(launchCmd, /exit \/b %EXIT_CODE%/i);

    const stopCmd = readFileSync(STOP_CMD, "utf8");
    assert.match(stopCmd, /chcp 65001/i);
    assert.match(stopCmd, /where pwsh/i);
    assert.match(stopCmd, /stop-bili-proxy\.ps1/);
    assert.match(stopCmd, /%\*/);
    assert.match(stopCmd, /cmdcmdline/i);
    assert.match(stopCmd, /exit \/b %EXIT_CODE%/i);

    const silentVbs = readFileSync(SILENT_VBS, "utf8");
    assert.match(silentVbs, /pwsh\.exe/i);
    assert.match(silentVbs, /powershell\.exe/i);
    assert.match(silentVbs, /-WindowStyle Hidden/i);
    assert.match(silentVbs, /-Gui/);
    assert.match(silentVbs, /launch-antigravity\.ps1/);
    assert.match(silentVbs, /fso\.FileExists/i);
    assert.match(silentVbs, /bili-launcher-silent\.log/i);
    assert.match(silentVbs, /\bMsgBox\b/i);
    assert.doesNotMatch(silentVbs, /cmd\s+\/c\s+where\s+pwsh/i);

    const dashCmd = readFileSync(DASHBOARD_CMD, "utf8");
    assert.match(dashCmd, /http:\/\/127\.0\.0\.1:8787\/__bili\//);

    const launchPs1 = readFileSync(LAUNCH_PS1, "utf8");
    const stopPs1 = readFileSync(STOP_PS1, "utf8");
    const commonPs1 = readFileSync(COMMON_PS1, "utf8");

    // Process-scoped isolation: never mutate Windows user/machine environment or bind 0.0.0.0
    for (const [name, content] of [
        ["launch-antigravity.ps1", launchPs1],
        ["stop-bili-proxy.ps1", stopPs1],
        ["bili-launcher-common.ps1", commonPs1],
        ["launch-antigravity.cmd", launchCmd],
        ["stop-bili-proxy.cmd", stopCmd],
        ["launch-antigravity-silent.vbs", silentVbs],
    ] as const) {
        assert.doesNotMatch(content, /\bsetx\b/i, `${name} must not call setx`);
        assert.doesNotMatch(content, /SetEnvironmentVariable/i, `${name} must not mutate global env`);
        assert.doesNotMatch(content, /HKCU:\\Environment|HKLM:\\/i, `${name} must not modify registry env`);
        assert.doesNotMatch(content, /CurrentVersion\\Run\b/i, `${name} must not touch Windows Run registry keys`);
        assert.doesNotMatch(
            content,
            /\b(?:Set-ItemProperty|New-ItemProperty|Remove-ItemProperty|CreateSubKey|SetValue)\b|\breg(?:\.exe)?\s+(?:add|delete)\b/i,
            `${name} must never write to Windows registry`,
        );
        assert.doesNotMatch(content, /0\.0\.0\.0/, `${name} must stay loopback-only`);
    }

    assert.match(launchPs1, /bili-launcher-common\.ps1/);
    assert.match(launchPs1, /envMap\["CLOUD_CODE_URL"\]\s*=\s*cloudCodeUrl\s*\?\?\s*""/);
    assert.match(launchPs1, /\[BiliDesktopLauncher\]::Start\([\s\S]*?\$CloudCodeUrl/);
    assert.match(launchPs1, /CreateProcessW\([\s\S]*?false,\s*flags,\s*envPtr/);
    assert.match(launchPs1, /0x00000400u\s*\|\s*0x08000000u/);
    assert.match(launchPs1, /--no-auto-update/);
    assert.match(launchPs1, /\$env:ACP_AUTO_UPDATE\s*=\s*'0'/);
    assert.match(launchPs1, /\$env:BILI_AUTO_UPDATE\s*=\s*'0'/);
    assert.match(launchPs1, /-RedirectStandardError\s+\$startupErrFile/);
    assert.match(launchPs1, /Enter-LauncherMutex/);
    assert.match(launchPs1, /Exit-LauncherMutex/);
    assert.match(launchPs1, /AbandonedMutexException/);
    assert.match(launchPs1, /\[switch\]\$Diagnose/);
    assert.match(launchPs1, /\[switch\]\$Supervised/);
    assert.match(launchPs1, /\[switch\]\$NoTray/);
    assert.match(launchPs1, /\[switch\]\$InstallDesktopShortcut/);
    assert.match(launchPs1, /\[switch\]\$InstallStartupShortcut/);
    assert.match(launchPs1, /\[switch\]\$RemoveShortcuts/);
    assert.match(launchPs1, /\[string\]\$ShortcutTargetDir/);
    assert.match(stopPs1, /bili-launcher-common\.ps1/);
    assert.match(stopPs1, /\/__bili\/shutdown/);
    assert.match(commonPs1, /GetActiveTcpListeners\(\)/);
    assert.match(commonPs1, /function Protect-DiagnosticText/);
    assert.match(commonPs1, /function Invoke-BiliDiagnose/);
    assert.match(commonPs1, /function Step-SupervisorOnExit/);
    assert.match(commonPs1, /function Invoke-BiliSupervisorLoop/);
    assert.match(commonPs1, /function New-BiliTrayNotifier/);
    assert.match(commonPs1, /function Install-BiliShortcuts/);
    assert.match(commonPs1, /function Remove-BiliShortcuts/);
    assert.match(commonPs1, /CreateShortcut\(/);
});

test("bili-antigravity.json enforces loopback, redaction, error exemption, safe snip watermarks, and parses via runtime loader", () => {
    const rawText = readFileSync(CONFIG_JSON, "utf8");
    const raw = asRecord(parseBiliConfig(rawText));
    assert.ok(raw, "bili-antigravity.json must parse to a JSON object");

    assert.equal(raw.host, "127.0.0.1");
    assert.equal(typeof raw.port, "number");
    assert.ok((raw.port as number) >= 1024 && (raw.port as number) <= 65535);
    assert.equal(raw.autoUpdate, false);
    assert.equal(raw.logFile, "./bili.log");

    const compress = asRecord(raw.compress);
    assert.ok(compress, "top-level compress block must exist");
    assert.ok(parseCompressSettings(compress), "top-level compress block must pass runtime parseCompressSettings");
    assert.equal(compress.compactPrompt, true);
    assert.equal(asRecord(compress.absorb)?.enabled, false);
    assert.equal(asRecord(compress.absorb)?.mediaOnly, true);
    const ccr = asRecord(compress.ccr);
    assert.equal(ccr?.enabled, true);
    assert.equal(ccr?.exemptErrors, true);
    assert.equal(ccr?.previewMode, "structured");
    assert.ok(
        Array.isArray(ccr?.excludeTools) && ccr.excludeTools.includes("manage_subagents"),
        "bili-antigravity.json must exclude manage_subagents from CCR so subagent report batches stay inline",
    );
    assert.equal(asRecord(compress.ingestClean)?.redactSecrets, true);
    assert.equal(asRecord(compress.compressAudit)?.redactSecrets, true);

    const gc = asRecord(asRecord(raw.sessions)?.gc);
    assert.equal(gc?.enabled, true);
    assert.ok(Number(gc?.maxAgeDays) >= 1, "sessions.gc.maxAgeDays must be >= 1");
    assert.ok(
        Number(gc?.maxAgeDaysWithBlocks) >= Number(gc?.maxAgeDays),
        "sessions.gc.maxAgeDaysWithBlocks must be >= maxAgeDays",
    );

    const agyStorage = asRecord(raw.storage);
    assert.equal(
        agyStorage?.walJournalSizeLimitBytes,
        16 * 1024 * 1024,
        "bili-antigravity.json must set explicit 16 MiB single-daemon WAL journal cap",
    );

    const providers = asRecord(raw.providers);
    const agyProvider = asRecord(providers?.["https://daily-cloudcode-pa.googleapis.com"]);
    assert.ok(agyProvider, "Antigravity provider block must exist");
    const agyCompress = asRecord(agyProvider.compress);
    assert.ok(agyCompress && parseCompressSettings(agyCompress), "provider compress block must pass parseCompressSettings");
    assert.equal(agyCompress.modelContextLimit, 512_000);
    assert.equal(agyCompress.outputHeadroomMaxPct, undefined);
    assert.ok(Number(agyCompress.nudgeIgnoredBackoff) >= 1);

    const maxPct = Number.parseFloat(String(agyCompress.maxContextLimit ?? ""));
    const nudgeMinPct = Number.parseFloat(String(agyCompress.nudgeMinUsage ?? ""));
    const emergencyPct = Number.parseFloat(String(agyCompress.emergencyThresholdPercent ?? ""));
    const agyBatchPrune = asRecord(agyCompress.batchPrune);
    const snipTrigger = Number(agyBatchPrune?.snipTriggerRatio);
    const snipTarget = Number(agyBatchPrune?.snipTargetRatio);
    assert.equal(agyBatchPrune?.idleColdMinutes, 30);
    assert.equal(agyBatchPrune?.idleColdUseCalibratedTtl, true);
    const mult = Number(agyBatchPrune?.idleColdTtlMultiplier);
    assert.ok(Number.isFinite(mult) && mult >= 1 && mult <= 4, "idleColdTtlMultiplier must be in [1, 4]");
    assert.ok(
        Number.isFinite(nudgeMinPct) && nudgeMinPct < maxPct && maxPct < emergencyPct,
        "Gemini nudgeMinUsage < maxContextLimit < emergencyThresholdPercent",
    );
    assert.ok(snipTarget > 0 && snipTarget < snipTrigger, "snipTargetRatio must be below snipTriggerRatio");
    assert.ok(snipTrigger * 100 < emergencyPct, "lossless snip must trigger before hard emergency threshold");

    const parsedAgy = parseRouteEntry(agyProvider);
    assert.ok(parsedAgy, "Antigravity provider route must parse");
    const models = asRecord(agyProvider.models) ?? {};
    for (const [mName, mVal] of Object.entries(models)) {
        const mCfg = asRecord(mVal);
        assert.ok(mCfg, `${mName} entry must be an object`);
        if (mCfg.compress !== undefined) {
            assert.ok(parseCompressSettings(mCfg.compress), `${mName}.compress must pass parseCompressSettings`);
        }
    }
    for (const mName of [
        "gemini-4-neon-xhigh",
        "gemini-4-hydrogen",
        "gemini-4-hydrogen-xhigh",
        "gemini-helium",
        "gemini-helium-high",
        "gemini-helium-xhigh",
        "gemini-helium-tiered-xhigh",
        "gemini-pro-orchestrator-neon",
    ]) {
        const resolved: ModelEntry | undefined = resolveModelEntryOnRoute(parsedAgy, mName).entry;
        assert.equal(resolved?.context, 512_000, `${mName} must enforce 512k context`);
        assert.equal(resolved?.output, 262_144, `${mName} must enforce 262144 output`);
    }
    assert.equal(resolveModelEntryOnRoute(parsedAgy, "gemini-4-hydrogen").entry?.compress?.nudgeMinUsage, "60%");
    assert.equal(resolveModelEntryOnRoute(parsedAgy, "gemini-4-hydrogen-xhigh").entry?.compress?.nudgeMinUsage, "60%");
    assert.equal(resolveModelEntryOnRoute(parsedAgy, "gemini-helium").entry?.compress?.nudgeMinUsage, "60%");
    assert.equal(resolveModelEntryOnRoute(parsedAgy, "gemini-helium-tiered-xhigh").entry?.compress?.nudgeMinUsage, "60%");
    for (const [mName, expectedOut] of [
        ["claude-opus-5-5-high", 128_000],
        ["claude-opus-4-6", 128_000],
        ["claude-sonnet-4-6", 64_000],
        ["claude-sonnet-5-5", 64_000],
        ["claude-haiku-5-5", 64_000],
        ["claude-fable-5-2", 128_000],
    ] as const) {
        const resolved: ModelEntry | undefined = resolveModelEntryOnRoute(parsedAgy, mName).entry;
        const mCompress: ModelEntry["compress"] = resolved?.compress;
        assert.equal(resolved?.context, 840_000, `${mName} must enforce 840k context`);
        assert.equal(resolved?.output, expectedOut, `${mName} must enforce ${expectedOut} output`);
        assert.equal(mCompress?.modelContextLimit, 840_000, `${mName} compress.modelContextLimit must enforce 840k`);
        const cNudgeMin = Number.parseFloat(String(mCompress?.nudgeMinUsage ?? ""));
        const cMaxPct = Number.parseFloat(String(mCompress?.maxContextLimit ?? ""));
        const cEmergency = Number.parseFloat(String(mCompress?.emergencyThresholdPercent ?? ""));
        const cBatchPrune: NonNullable<ModelEntry["compress"]>["batchPrune"] = mCompress?.batchPrune;
        assert.equal(cBatchPrune?.idleColdMinutes, 10, `${mName} must retain 10m static idleColdMinutes`);
        const cSnipTrig = Number(cBatchPrune?.snipTriggerRatio);
        const cSnipTgt = Number(cBatchPrune?.snipTargetRatio);
        assert.ok(
            Number.isFinite(cNudgeMin) && cNudgeMin < cMaxPct && cMaxPct < cEmergency,
            `${mName} nudgeMinUsage < maxContextLimit < emergencyThresholdPercent`,
        );
        assert.ok(
            cSnipTgt > 0 && cSnipTgt < cSnipTrig && cSnipTrig * 100 < cEmergency,
            `${mName} snip watermarks must precede emergency`,
        );
    }
    for (const reqModel of ["gemini-pro-orchestrator-neon", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-low", "gemini-4-hydrogen-tiered-xhigh", "gemini-4-hydrogen-sonar"]) {
        const entry: ModelEntry | undefined = resolveModelEntryOnRoute(parsedAgy, reqModel).entry;
        assert.equal(entry?.context, 512_000, `${reqModel} must resolve 512k context`);
        assert.equal(entry?.output, 262_144, `${reqModel} must resolve 256k output`);
        if (reqModel.startsWith("gemini-4-hydrogen")) {
            assert.equal(entry?.compress?.nudgeMinUsage, "60%", `${reqModel} must pin nudgeMinUsage="60%" to leave enough buffer before the 78% maxContextLimit and 92% hard cliff`);
        }
    }

    const prevCfg = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = CONFIG_JSON;
    try {
        const opts = loadOptions({});
        assert.equal(opts.host, "127.0.0.1");
        assert.equal(opts.port, raw.port);
        assert.equal(opts.autoUpdate, false);
        assert.equal(opts.logFile, path.join(REPO_ROOT, "bili.log"), "relative logFile must resolve against bili-antigravity.json directory");
        assert.ok(opts.routes["https://daily-cloudcode-pa.googleapis.com"], "Antigravity route must resolve via loadOptions");
    } finally {
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
    }
});

test("PowerShell scripts parse cleanly with zero syntax errors across available Windows PowerShell engines", async (t) => {
    const shells = availablePowerShells();
    if (process.platform !== "win32") {
        t.skip("Windows PowerShell syntax parse requires win32");
        return;
    }
    assert.ok(shells.length > 0, "Expected at least one PowerShell engine (pwsh or powershell.exe) on Windows");

    for (const exe of shells) {
        const script = `
$files = @(${psQuote(LAUNCH_PS1)}, ${psQuote(STOP_PS1)}, ${psQuote(COMMON_PS1)})
foreach ($f in $files) {
    $tokens = $null
    $errs = $null
    $null = [System.Management.Automation.Language.Parser]::ParseFile($f, [ref]$tokens, [ref]$errs)
    if ($errs -and $errs.Count -gt 0) {
        $msg = ($errs | ForEach-Object { "$($_.Extent.StartLineNumber): $($_.Message)" }) -join '; '
        Write-Error "Parse failed ($f): $msg"
        exit 1
    }
}
Write-Output "PARSE_OK"
`;
        const res = await runPsInlineAsync(exe, script);
        assert.equal(res.status, 0, `${exe} failed to parse root .ps1 scripts: ${res.stderr || res.stdout}`);
        assert.match(res.stdout, /PARSE_OK/);
    }
});


test("parseCompressSettings rejects unknown/typo top-level keys and validates reconcile", () => {
    assert.equal(parseCompressSettings({ nudgeMinUsge: "60%" }), undefined, "typo key must fail validation");
    assert.equal(parseCompressSettings({ snipEnabled: true }), undefined, "misplaced sub-key must fail validation");
    assert.equal(parseCompressSettings({ tiers: true, unknownFlag: 1 }), undefined, "mixed valid + unknown key must fail");
    assert.equal(parseCompressSettings({ reconcile: "off" })?.reconcile, "off");
    assert.equal(parseCompressSettings({ reconcile: "warn" })?.reconcile, "warn");
    assert.equal(parseCompressSettings({ reconcile: "repair" })?.reconcile, "repair");
    assert.equal(parseCompressSettings({ reconcile: "invalid" }), undefined);
    // Undefined values are ignored (consistent with JS optional spread objects)
    assert.deepEqual(parseCompressSettings({ tiers: true, unknownOptional: undefined }), { tiers: true });
});
