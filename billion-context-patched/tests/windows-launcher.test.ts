import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PATCHED_DIR = path.resolve(TEST_DIR, "..");
const REPO_ROOT = path.resolve(PATCHED_DIR, "..");

const LAUNCH_PS1 = path.join(REPO_ROOT, "launch-antigravity.ps1");
const STOP_PS1 = path.join(REPO_ROOT, "stop-bili-proxy.ps1");
const LAUNCH_CMD = path.join(REPO_ROOT, "launch-antigravity.cmd");
const STOP_CMD = path.join(REPO_ROOT, "stop-bili-proxy.cmd");
const SILENT_VBS = path.join(REPO_ROOT, "launch-antigravity-silent.vbs");
const DASHBOARD_CMD = path.join(REPO_ROOT, "open-bili-dashboard.cmd");
const CONFIG_JSON = path.join(REPO_ROOT, "bili-antigravity.json");

function hasExecutable(exe: string): boolean {
    const r = spawnSync(exe, ["-NoProfile", "-Command", "exit 0"], {
        encoding: "utf8",
        timeout: 10_000,
    });
    return r.error === undefined && r.status === 0;
}

function availablePowerShells(): string[] {
    if (process.platform !== "win32") return [];
    return ["pwsh", "powershell.exe"].filter((exe) => hasExecutable(exe));
}

function preferredPowerShell(): string | null {
    return availablePowerShells()[0] ?? null;
}

interface PsRunResult {
    status: number | null;
    stdout: string;
    stderr: string;
}

/** Async spawn keeps Node's event loop unblocked so local loopback HTTP mocks respond immediately. */
function runPsFileAsync(
    exe: string,
    filePath: string,
    args: string[] = [],
    opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<PsRunResult> {
    return new Promise((resolve, reject) => {
        const child = spawn(
            exe,
            ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", filePath, ...args],
            {
                cwd: opts.cwd,
                env: opts.env ?? process.env,
                stdio: ["ignore", "pipe", "pipe"],
            },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => { stdout += chunk; });
        child.stderr.on("data", (chunk: string) => { stderr += chunk; });

        const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error(`${exe} timed out after ${opts.timeoutMs ?? 20_000}ms`));
        }, opts.timeoutMs ?? 20_000);

        child.once("error", (err) => {
            clearTimeout(timer);
            reject(err);
        });
        child.once("close", (code) => {
            clearTimeout(timer);
            resolve({ status: code, stdout, stderr });
        });
    });
}

async function runPsInlineAsync(
    exe: string,
    scriptContent: string,
    opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<PsRunResult> {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-ps-run-"));
    const scriptPath = path.join(tmpDir, "runner.ps1");
    // UTF-8 BOM lets Windows PowerShell 5.1 parse non-ASCII literals reliably.
    writeFileSync(scriptPath, `\uFEFF${scriptContent}`, "utf8");
    try {
        return await runPsFileAsync(exe, scriptPath, [], { cwd: opts.cwd ?? tmpDir, env: opts.env });
    } finally {
        rmSync(tmpDir, { recursive: true, force: true });
    }
}

async function startMockLoopbackServer(
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ port: number; close: () => Promise<void> }> {
    const server = http.createServer(handler);
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    return {
        port: addr.port,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}

function psQuote(s: string): string {
    return `'${s.replace(/'/g, "''")}'`;
}

test("root Windows launcher entry scripts and isolation invariants hold", () => {
    for (const file of [LAUNCH_PS1, STOP_PS1, LAUNCH_CMD, STOP_CMD, SILENT_VBS, DASHBOARD_CMD, CONFIG_JSON]) {
        assert.ok(existsSync(file), `Expected root launcher file to exist: ${path.basename(file)}`);
    }

    const launchCmd = readFileSync(LAUNCH_CMD, "utf8");
    assert.match(launchCmd, /chcp 65001/i);
    assert.match(launchCmd, /where pwsh/i);
    assert.match(launchCmd, /launch-antigravity\.ps1/);
    assert.match(launchCmd, /%\*/);

    const stopCmd = readFileSync(STOP_CMD, "utf8");
    assert.match(stopCmd, /chcp 65001/i);
    assert.match(stopCmd, /where pwsh/i);
    assert.match(stopCmd, /stop-bili-proxy\.ps1/);
    assert.match(stopCmd, /%\*/);

    const silentVbs = readFileSync(SILENT_VBS, "utf8");
    assert.match(silentVbs, /pwsh\.exe/i);
    assert.match(silentVbs, /powershell\.exe/i);
    assert.match(silentVbs, /-WindowStyle Hidden/i);
    assert.match(silentVbs, /-Gui/);
    assert.match(silentVbs, /launch-antigravity\.ps1/);

    const dashCmd = readFileSync(DASHBOARD_CMD, "utf8");
    assert.match(dashCmd, /http:\/\/127\.0\.0\.1:8787\/__bili\//);

    const launchPs1 = readFileSync(LAUNCH_PS1, "utf8");
    const stopPs1 = readFileSync(STOP_PS1, "utf8");

    // Process-scoped isolation: never mutate Windows user/machine environment or bind 0.0.0.0
    for (const [name, content] of [
        ["launch-antigravity.ps1", launchPs1],
        ["stop-bili-proxy.ps1", stopPs1],
        ["launch-antigravity.cmd", launchCmd],
        ["stop-bili-proxy.cmd", stopCmd],
        ["launch-antigravity-silent.vbs", silentVbs],
    ] as const) {
        assert.doesNotMatch(content, /\bsetx\b/i, `${name} must not call setx`);
        assert.doesNotMatch(content, /SetEnvironmentVariable/i, `${name} must not mutate global env`);
        assert.doesNotMatch(content, /HKCU:\\Environment|HKLM:\\/i, `${name} must not modify registry env`);
        assert.doesNotMatch(content, /0\.0\.0\.0/, `${name} must stay loopback-only`);
    }

    assert.match(launchPs1, /\$agyPsi\.Environment\['CLOUD_CODE_URL'\]\s*=\s*\$CloudCodeUrl/);
    assert.match(launchPs1, /--no-auto-update/);
    assert.match(launchPs1, /\$psi\.Environment\['ACP_AUTO_UPDATE'\]\s*=\s*'0'/);
    assert.match(launchPs1, /\$psi\.Environment\['BILI_AUTO_UPDATE'\]\s*=\s*'0'/);
    assert.match(stopPs1, /\/__bili\/shutdown/);
});

test("bili-antigravity.json enforces loopback, redaction, error exemption, and safe snip watermarks", () => {
    const raw = JSON.parse(readFileSync(CONFIG_JSON, "utf8")) as Record<string, any>;

    assert.equal(raw.host, "127.0.0.1");
    assert.equal(typeof raw.port, "number");
    assert.ok(raw.port >= 1024 && raw.port <= 65535);
    assert.equal(raw.autoUpdate, false);
    assert.equal(raw.logFile, "../bili.log");

    assert.equal(raw.compress?.absorb?.enabled, false);
    assert.equal(raw.compress?.absorb?.mediaOnly, true);
    assert.equal(raw.compress?.ccr?.enabled, true);
    assert.equal(raw.compress?.ccr?.exemptErrors, true);
    assert.equal(raw.compress?.ccr?.previewMode, "structured");
    assert.ok(
        Array.isArray(raw.compress?.ccr?.excludeTools) && raw.compress.ccr.excludeTools.includes("manage_subagents"),
        "bili-antigravity.json must exclude manage_subagents from CCR so subagent report batches stay inline",
    );
    assert.equal(raw.compress?.ingestClean?.redactSecrets, true);
    assert.equal(raw.compress?.compressAudit?.redactSecrets, true);

    const agyProvider = raw.providers?.["https://daily-cloudcode-pa.googleapis.com"];
    assert.ok(agyProvider, "Antigravity provider block must exist");
    const emergencyPct = Number.parseFloat(String(agyProvider.compress?.emergencyThresholdPercent ?? ""));
    const snipTrigger = Number(agyProvider.compress?.batchPrune?.snipTriggerRatio);
    const snipTarget = Number(agyProvider.compress?.batchPrune?.snipTargetRatio);
    assert.equal(agyProvider.compress?.batchPrune?.idleColdMinutes, 0);
    assert.ok(Number.isFinite(emergencyPct) && emergencyPct > 0);
    assert.ok(snipTarget > 0 && snipTarget < snipTrigger, "snipTargetRatio must be below snipTriggerRatio");
    assert.ok(snipTrigger * 100 < emergencyPct, "lossless snip must trigger before hard emergency threshold");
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
$files = @(${psQuote(LAUNCH_PS1)}, ${psQuote(STOP_PS1)})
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

test("launch-antigravity.ps1 helper functions validate health probe, BOM PID parsing, and staleness detection", async (t) => {
    const exe = preferredPowerShell();
    if (!exe) {
        t.skip("PowerShell not available");
        return;
    }

    let healthStatus = 200;
    const srv = await startMockLoopbackServer((req, res) => {
        if (req.url === "/__bili/health") {
            res.writeHead(healthStatus, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: healthStatus === 200 }));
            return;
        }
        res.writeHead(404);
        res.end();
    });

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-launch-helpers-"));
    try {
        const pidFile = path.join(tmpDir, "bili-proxy.pid");
        const entryJs = path.join(tmpDir, "dist", "index.js");
        const cfgFile = path.join(tmpDir, "bili-antigravity.json");
        mkdirSync(path.dirname(entryJs), { recursive: true });
        writeFileSync(entryJs, "// stub\n", "utf8");
        writeFileSync(cfgFile, "{}\n", "utf8");

        const nowMs = Date.now();
        const tOld = new Date(nowMs - 120_000);
        const tFuture = new Date(nowMs + 120_000);
        // entryJs older than current PowerShell process, cfgFile newer than current process
        utimesSync(entryJs, tOld, tOld);
        utimesSync(cfgFile, tFuture, tFuture);

        // BOM-prefixed PID must parse cleanly
        writeFileSync(pidFile, "\uFEFF43210\n", "utf8");

        const psCode = `
$ErrorActionPreference = 'Stop'
$tokens = $null; $errs = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile(${psQuote(LAUNCH_PS1)}, [ref]$tokens, [ref]$errs)
$fnAsts = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -in @('Test-ProxyHealthy','Get-PidFromFile','Get-ProxyStaleReasons') }, $true)
foreach ($fn in $fnAsts) { Invoke-Expression $fn.Extent.Text }

$HealthUrl = "http://127.0.0.1:${srv.port}/__bili/health"
$PidFile = ${psQuote(pidFile)}
$EntryJs = ${psQuote(entryJs)}
$ConfigFile = ${psQuote(cfgFile)}

$healthy200 = Test-ProxyHealthy
$bomPid = Get-PidFromFile

[System.IO.File]::WriteAllText($PidFile, "not-a-pid", [System.Text.UTF8Encoding]::new($false))
$badPid = Get-PidFromFile

$curProc = [System.Diagnostics.Process]::GetCurrentProcess()
$staleReasons = @(Get-ProxyStaleReasons -ProxyProcess $curProc)

[System.IO.File]::SetLastWriteTimeUtc($ConfigFile, $curProc.StartTime.ToUniversalTime().AddMinutes(-5))
$freshReasons = @(Get-ProxyStaleReasons -ProxyProcess $curProc)

[PSCustomObject]@{
    healthy200 = $healthy200
    bomPid = $bomPid
    badPid = $badPid
    staleReasons = $staleReasons
    freshReasons = $freshReasons
} | ConvertTo-Json -Compress
`;
        const res = await runPsInlineAsync(exe, psCode);
        assert.equal(res.status, 0, res.stderr || res.stdout);
        const parsed = JSON.parse(res.stdout.trim());
        assert.equal(parsed.healthy200, true);
        assert.equal(parsed.bomPid, 43210);
        assert.equal(parsed.badPid, null);
        assert.deepEqual(parsed.staleReasons, ["bili-antigravity.json"]);
        assert.deepEqual(parsed.freshReasons, []);

        // Confirm 503 health returns false
        healthStatus = 503;
        const psUnhealthy = `
$tokens = $null; $errs = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile(${psQuote(LAUNCH_PS1)}, [ref]$tokens, [ref]$errs)
$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-ProxyHealthy' }, $true)
Invoke-Expression $fn.Extent.Text
$HealthUrl = "http://127.0.0.1:${srv.port}/__bili/health"
if (Test-ProxyHealthy) { Write-Output "TRUE" } else { Write-Output "FALSE" }
`;
        const res503 = await runPsInlineAsync(exe, psUnhealthy);
        assert.equal(res503.status, 0, res503.stderr);
        assert.equal(res503.stdout.trim(), "FALSE");
    } finally {
        await srv.close();
        rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("stop-bili-proxy.ps1 prefers graceful /__bili/shutdown and cleans PID without force-killing", async (t) => {
    const exe = preferredPowerShell();
    if (!exe) {
        t.skip("PowerShell not available");
        return;
    }

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-stop-graceful-"));
    const stateFile = path.join(tmpDir, "alive.flag");
    const killedLog = path.join(tmpDir, "killed.log");
    writeFileSync(stateFile, "1", "utf8");
    copyFileSync(STOP_PS1, path.join(tmpDir, "stop-bili-proxy.ps1"));
    writeFileSync(path.join(tmpDir, "bili-proxy.pid"), "99101\n", "utf8");

    let shutdownPostCount = 0;
    const srv = await startMockLoopbackServer((req, res) => {
        if (req.method === "POST" && req.url === "/__bili/shutdown") {
            shutdownPostCount++;
            writeFileSync(stateFile, "0", "utf8");
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
        }
        res.writeHead(404);
        res.end();
    });

    try {
        // Use $global: inside the ephemeral child PowerShell process so shadowed cmdlets
        // resolve mock state regardless of which nested script calls them.
        const wrapper = `
$global:MockStateFile = ${psQuote(stateFile)}
$global:MockKilledLog = ${psQuote(killedLog)}
function Start-Sleep { [CmdletBinding()] param([int]$Seconds, [int]$Milliseconds) }
function Get-Process {
    [CmdletBinding()]
    param([int[]]$Id, [string[]]$Name)
    if ((Get-Content $global:MockStateFile -Raw).Trim() -eq '1') {
        if ($Id -contains 99101) {
            return [PSCustomObject]@{ Id = 99101; ProcessName = 'node' }
        }
    }
    return @()
}
function Get-CimInstance {
    [CmdletBinding()]
    param([Parameter(Position=0)][string]$ClassName, [string]$Filter)
    if ((Get-Content $global:MockStateFile -Raw).Trim() -eq '1') {
        return @([PSCustomObject]@{ ProcessId = 99101; CommandLine = 'node C:\\sandbox\\billion-context-patched\\dist\\index.js start' })
    }
    return @()
}
function Get-NetTCPConnection {
    [CmdletBinding()]
    param([string]$LocalAddress, [int]$LocalPort, [string]$State)
    if ((Get-Content $global:MockStateFile -Raw).Trim() -eq '1') {
        return @([PSCustomObject]@{ OwningProcess = 99101 })
    }
    return @()
}
function Stop-Process {
    [CmdletBinding()]
    param([int[]]$Id, [switch]$Force)
    Add-Content -Path $global:MockKilledLog -Value ($Id -join ',')
}

& ${psQuote(path.join(tmpDir, "stop-bili-proxy.ps1"))} -Port ${srv.port}
`;
        const res = await runPsInlineAsync(exe, wrapper, { cwd: tmpDir });
        assert.equal(res.status, 0, res.stderr || res.stdout);
        assert.equal(shutdownPostCount, 1, "Must call POST /__bili/shutdown once");
        assert.equal(existsSync(killedLog), false, "Graceful shutdown must not call Stop-Process -Force");
        assert.equal(existsSync(path.join(tmpDir, "bili-proxy.pid")), false, "PID file must be removed");
        assert.match(res.stdout, /\[OK\]/);
    } finally {
        await srv.close();
        rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("stop-bili-proxy.ps1 fallback force-stop targets only matching bili node processes", async (t) => {
    const exe = preferredPowerShell();
    if (!exe) {
        t.skip("PowerShell not available");
        return;
    }

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-stop-fallback-"));
    const killedLog = path.join(tmpDir, "killed.log");
    copyFileSync(STOP_PS1, path.join(tmpDir, "stop-bili-proxy.ps1"));
    writeFileSync(path.join(tmpDir, "bili-proxy.pid"), "99201\n", "utf8");

    const srv = await startMockLoopbackServer((_req, res) => {
        res.writeHead(500);
        res.end("stuck");
    });

    try {
        const wrapper = `
$global:MockAlive = @{ 99201 = $true; 99202 = $true; 99203 = $true; 99204 = $true; 99205 = $true }
$global:MockKilledLog = ${psQuote(killedLog)}
function Start-Sleep { [CmdletBinding()] param([int]$Seconds, [int]$Milliseconds) }
function Get-Process {
    [CmdletBinding()]
    param([int[]]$Id, [string[]]$Name)
    $meta = @{
        99201 = 'node'
        99202 = 'node'
        99203 = 'node'
        99204 = 'Antigravity'
        99205 = 'node'
    }
    $out = @()
    foreach ($one in $Id) {
        if ($global:MockAlive[$one] -and $meta.ContainsKey($one)) {
            $out += [PSCustomObject]@{ Id = $one; ProcessName = $meta[$one] }
        }
    }
    return $out
}
function Get-CimInstance {
    [CmdletBinding()]
    param([Parameter(Position=0)][string]$ClassName, [string]$Filter)
    $all = @(
        [PSCustomObject]@{ ProcessId = 99201; CommandLine = 'node C:\\fake\\billion-context-patched\\dist\\index.js start' },
        [PSCustomObject]@{ ProcessId = 99202; CommandLine = 'node C:\\fake\\billion-context-patched\\dist\\index.js start --port 8787' },
        [PSCustomObject]@{ ProcessId = 99203; CommandLine = 'node C:\\other-app\\vite.js' },
        [PSCustomObject]@{ ProcessId = 99205; CommandLine = 'node C:\\unrelated\\dev-server.js' }
    )
    return @($all | Where-Object { $global:MockAlive[$_.ProcessId] })
}
function Get-NetTCPConnection {
    [CmdletBinding()]
    param([string]$LocalAddress, [int]$LocalPort, [string]$State)
    $out = @()
    foreach ($pidCandidate in @(99201, 99204, 99205)) {
        if ($global:MockAlive[$pidCandidate]) {
            $out += [PSCustomObject]@{ OwningProcess = $pidCandidate }
        }
    }
    return $out
}
function Stop-Process {
    [CmdletBinding()]
    param([int[]]$Id, [switch]$Force)
    foreach ($one in $Id) {
        $global:MockAlive[$one] = $false
        Add-Content -Path $global:MockKilledLog -Value "$one"
    }
}

& ${psQuote(path.join(tmpDir, "stop-bili-proxy.ps1"))} -Port ${srv.port}
`;
        const res = await runPsInlineAsync(exe, wrapper, { cwd: tmpDir });
        assert.equal(res.status, 0, res.stderr || res.stdout);
        assert.ok(existsSync(killedLog), `Expected fallback force-stop log; stdout=${res.stdout} stderr=${res.stderr}`);
        const killed = readFileSync(killedLog, "utf8")
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean)
            .sort();
        assert.deepEqual(
            killed,
            ["99201", "99202"],
            "Must force-stop only bili node PIDs, never unrelated node or Antigravity",
        );
        assert.equal(existsSync(path.join(tmpDir, "bili-proxy.pid")), false, "PID file must be cleaned up");
    } finally {
        await srv.close();
        rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("launch-antigravity.ps1 fails fast on missing artifacts and protects live proxy when user declines restart", async (t) => {
    const exe = preferredPowerShell();
    if (!exe) {
        t.skip("PowerShell not available");
        return;
    }

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-launch-sandbox-"));
    const fakeLocalAppData = path.join(tmpDir, "LocalAppData");
    const fakeAgyDir = path.join(fakeLocalAppData, "Programs", "antigravity");
    const fakeAgyExe = path.join(fakeAgyDir, "Antigravity.exe");
    const fakeEntryJs = path.join(tmpDir, "billion-context-patched", "dist", "index.js");
    const fakeConfig = path.join(tmpDir, "bili-antigravity.json");
    const sandboxLaunch = path.join(tmpDir, "launch-antigravity.ps1");
    copyFileSync(LAUNCH_PS1, sandboxLaunch);
    copyFileSync(STOP_PS1, path.join(tmpDir, "stop-bili-proxy.ps1"));

    let shutdownCalls = 0;
    const srv = await startMockLoopbackServer((req, res) => {
        if (req.url === "/__bili/health") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
        }
        if (req.url === "/__bili/shutdown") {
            shutdownCalls++;
            res.writeHead(200);
            res.end();
            return;
        }
        res.writeHead(404);
        res.end();
    });

    try {
        const env = { ...process.env, LOCALAPPDATA: fakeLocalAppData };

        // 1. Missing dist/index.js must fail fast with non-zero exit
        const missingBuild = await runPsFileAsync(
            exe,
            sandboxLaunch,
            ["-ProxyOnly", "-Port", String(srv.port)],
            { cwd: tmpDir, env },
        );
        assert.notEqual(missingBuild.status, 0, "Missing dist/index.js must exit non-zero");
        assert.match(missingBuild.stdout + missingBuild.stderr, /npm run build/);

        // Create dist/index.js and config, but omit Antigravity.exe
        mkdirSync(path.dirname(fakeEntryJs), { recursive: true });
        writeFileSync(fakeEntryJs, "// stub\n", "utf8");
        writeFileSync(fakeConfig, "{}\n", "utf8");

        // 2. Missing Antigravity.exe without -ProxyOnly must fail fast
        const missingExe = await runPsFileAsync(
            exe,
            sandboxLaunch,
            ["-Port", String(srv.port)],
            { cwd: tmpDir, env },
        );
        assert.notEqual(missingExe.status, 0, "Missing Antigravity.exe must exit non-zero");
        assert.match(missingExe.stdout + missingExe.stderr, /Antigravity\.exe/);

        // 3. Running Antigravity + user answers 'n' must exit 0 without touching running proxy
        mkdirSync(fakeAgyDir, { recursive: true });
        writeFileSync(fakeAgyExe, "stub", "utf8");

        const stopCalledLog = path.join(tmpDir, "stop-called.log");
        const declineScript = `
$global:MockStopLog = ${psQuote(stopCalledLog)}
function Get-Process {
    [CmdletBinding()]
    param([int[]]$Id, [string[]]$Name)
    if ($Name -contains 'Antigravity') {
        return @([PSCustomObject]@{ Id = 88801; ProcessName = 'Antigravity' })
    }
    if ($Id -contains 88802) {
        return [System.Diagnostics.Process]::GetProcessById(${process.pid})
    }
    return @()
}
function Get-NetTCPConnection {
    [CmdletBinding()]
    param([string]$LocalAddress, [int]$LocalPort, [string]$State)
    return @([PSCustomObject]@{ OwningProcess = 88802 })
}
function Stop-Process {
    [CmdletBinding()]
    param([int[]]$Id, [switch]$Force)
    Add-Content -Path $global:MockStopLog -Value "STOP"
}
function Read-Host { param([string]$Prompt) return 'n' }

& ${psQuote(sandboxLaunch)} -Port ${srv.port}
`;
        const declined = await runPsInlineAsync(exe, declineScript, { cwd: tmpDir, env });
        assert.equal(declined.status, 0, declined.stderr || declined.stdout);
        assert.match(declined.stdout, /\[CANCEL\]/);
        assert.equal(existsSync(stopCalledLog), false, "Declining restart must not stop any process");
        assert.equal(shutdownCalls, 0, "Declining restart must not shut down the running proxy");

        // 4. -ProxyOnly when proxy is healthy & stale while Antigravity is running must NOT kill live proxy
        const futureDate = new Date(Date.now() + 120_000);
        utimesSync(fakeEntryJs, futureDate, futureDate);
        const proxyOnlyKeep = `
$global:MockStopLog = ${psQuote(stopCalledLog)}
function Get-Process {
    [CmdletBinding()]
    param([int[]]$Id, [string[]]$Name)
    if ($Name -contains 'Antigravity') {
        return @([PSCustomObject]@{ Id = 88801; ProcessName = 'Antigravity' })
    }
    if ($Id -contains 88802) {
        return [System.Diagnostics.Process]::GetProcessById(${process.pid})
    }
    return @()
}
function Get-NetTCPConnection {
    [CmdletBinding()]
    param([string]$LocalAddress, [int]$LocalPort, [string]$State)
    return @([PSCustomObject]@{ OwningProcess = 88802 })
}
function Stop-Process {
    [CmdletBinding()]
    param([int[]]$Id, [switch]$Force)
    Add-Content -Path $global:MockStopLog -Value "STOP"
}

& ${psQuote(sandboxLaunch)} -ProxyOnly -Port ${srv.port}
`;
        const kept = await runPsInlineAsync(exe, proxyOnlyKeep, { cwd: tmpDir, env });
        assert.equal(kept.status, 0, kept.stderr || kept.stdout);
        assert.match(kept.stdout, /\[WARN\]/);
        assert.match(kept.stdout, /\[DONE\]/);
        assert.equal(existsSync(stopCalledLog), false, "-ProxyOnly must not kill a live proxy while Antigravity is running");
        assert.equal(shutdownCalls, 0, "-ProxyOnly without -RestartProxy must keep serving proxy alive");
    } finally {
        await srv.close();
        rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("AC-W1: stale bili-proxy.pid reused by unrelated node process is never force-killed or mistaken for proxy", async (t) => {
    const exe = preferredPowerShell();
    if (!exe) {
        t.skip("PowerShell not available");
        return;
    }

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-pid-reuse-"));
    const killedLog = path.join(tmpDir, "killed.log");
    copyFileSync(STOP_PS1, path.join(tmpDir, "stop-bili-proxy.ps1"));
    writeFileSync(path.join(tmpDir, "bili-proxy.pid"), "99301\n", "utf8");

    const srv = await startMockLoopbackServer((_req, res) => {
        res.writeHead(500);
        res.end("down");
    });

    try {
        // 1. stop-bili-proxy.ps1 must NOT kill PID 99301 because its CommandLine is an unrelated Vite dev server
        const stopWrapper = `
$global:MockKilledLog = ${psQuote(killedLog)}
function Start-Sleep { [CmdletBinding()] param([int]$Seconds, [int]$Milliseconds) }
function Get-Process {
    [CmdletBinding()]
    param([int[]]$Id, [string[]]$Name)
    if ($Id -contains 99301) {
        return @([PSCustomObject]@{ Id = 99301; ProcessName = 'node' })
    }
    return @()
}
function Get-CimInstance {
    [CmdletBinding()]
    param([Parameter(Position=0)][string]$ClassName, [string]$Filter)
    return @([PSCustomObject]@{ ProcessId = 99301; CommandLine = 'node C:\\projects\\my-web-app\\node_modules\\vite\\bin\\vite.js' })
}
function Get-NetTCPConnection {
    [CmdletBinding()]
    param([string]$LocalAddress, [int]$LocalPort, [string]$State)
    return @()
}
function Stop-Process {
    [CmdletBinding()]
    param([int[]]$Id, [switch]$Force)
    Add-Content -Path $global:MockKilledLog -Value ($Id -join ',')
}

& ${psQuote(path.join(tmpDir, "stop-bili-proxy.ps1"))} -Port ${srv.port}
`;
        const stopRes = await runPsInlineAsync(exe, stopWrapper, { cwd: tmpDir });
        assert.equal(stopRes.status, 0, stopRes.stderr || stopRes.stdout);
        assert.equal(existsSync(killedLog), false, "Reused PID belonging to unrelated node process MUST NEVER be killed");
        assert.equal(existsSync(path.join(tmpDir, "bili-proxy.pid")), false, "Stale PID file must still be cleaned up");

        // 2. launch-antigravity.ps1 helpers must NOT treat reused PID 99301 as active or residual bili proxy
        writeFileSync(path.join(tmpDir, "bili-proxy.pid"), "99301\n", "utf8");
        const launchHelperCheck = `
$ErrorActionPreference = 'Stop'
$tokens = $null; $errs = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile(${psQuote(LAUNCH_PS1)}, [ref]$tokens, [ref]$errs)
$fnAsts = $ast.FindAll({
    param($n)
    $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
    $n.Name -in @('Get-PidFromFile','Test-IsBiliNodeProcess','Get-PortListenerNodeProcess','Get-ActiveProxyProcess','Test-HasResidualProxy')
}, $true)
foreach ($fn in $fnAsts) { Invoke-Expression $fn.Extent.Text }

$PidFile = ${psQuote(path.join(tmpDir, "bili-proxy.pid"))}
$Port = ${srv.port}
function Get-Process {
    [CmdletBinding()]
    param([int[]]$Id, [string[]]$Name)
    if ($Id -contains 99301) { return [PSCustomObject]@{ Id = 99301; ProcessName = 'node' } }
    return @()
}
function Get-CimInstance {
    [CmdletBinding()]
    param([Parameter(Position=0)][string]$ClassName, [string]$Filter)
    return @([PSCustomObject]@{ ProcessId = 99301; CommandLine = 'node C:\\projects\\my-web-app\\vite.js' })
}
function Get-NetTCPConnection {
    [CmdletBinding()]
    param([string]$LocalAddress, [int]$LocalPort, [string]$State)
    return @([PSCustomObject]@{ OwningProcess = 99301 })
}

$active = Get-ActiveProxyProcess
$residual = Test-HasResidualProxy
[PSCustomObject]@{
    activeIsNull = ($null -eq $active)
    residual = [bool]$residual
} | ConvertTo-Json -Compress
`;
        const helperRes = await runPsInlineAsync(exe, launchHelperCheck, { cwd: tmpDir });
        assert.equal(helperRes.status, 0, helperRes.stderr || helperRes.stdout);
        const parsed = JSON.parse(helperRes.stdout.trim());
        assert.equal(parsed.activeIsNull, true, "Get-ActiveProxyProcess must ignore unrelated node on reused PID");
        assert.equal(parsed.residual, false, "Test-HasResidualProxy must ignore unrelated node on reused PID");
    } finally {
        await srv.close();
        rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("AC-W1: stop-bili-proxy.ps1 real timing — waits through slow graceful drain and force-kills only after timeout", async (t) => {
    const exe = preferredPowerShell();
    if (!exe) {
        t.skip("PowerShell not available");
        return;
    }

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-stop-timing-"));
    copyFileSync(STOP_PS1, path.join(tmpDir, "stop-bili-proxy.ps1"));

    // Part A: slow graceful drain (~350ms with real Start-Sleep) must finish cleanly without Stop-Process
    const aliveSlow = path.join(tmpDir, "alive-slow.flag");
    const killedSlow = path.join(tmpDir, "killed-slow.log");
    writeFileSync(aliveSlow, "1", "utf8");
    writeFileSync(path.join(tmpDir, "bili-proxy.pid"), "99401\n", "utf8");

    const slowSrv = await startMockLoopbackServer((req, res) => {
        if (req.method === "POST" && req.url === "/__bili/shutdown") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            setTimeout(() => { try { writeFileSync(aliveSlow, "0", "utf8"); } catch { /* cleaned up */ } }, 350);
            return;
        }
        res.writeHead(404);
        res.end();
    });

    // Part B: hung shutdown past GracefulTimeoutMs=600ms must escalate to force-stop matching PID
    const killedHung = path.join(tmpDir, "killed-hung.log");
    const hungSrv = await startMockLoopbackServer((req, res) => {
        if (req.method === "POST" && req.url === "/__bili/shutdown") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
        }
        res.writeHead(404);
        res.end();
    });

    try {
        const slowScript = `
$global:SlowAlive = ${psQuote(aliveSlow)}
$global:SlowKilled = ${psQuote(killedSlow)}
function Get-Process {
    [CmdletBinding()]
    param([int[]]$Id, [string[]]$Name)
    if ((Get-Content $global:SlowAlive -Raw).Trim() -eq '1' -and ($Id -contains 99401)) {
        return @([PSCustomObject]@{ Id = 99401; ProcessName = 'node' })
    }
    return @()
}
function Get-CimInstance {
    [CmdletBinding()]
    param([Parameter(Position=0)][string]$ClassName, [string]$Filter)
    if ((Get-Content $global:SlowAlive -Raw).Trim() -eq '1') {
        return @([PSCustomObject]@{ ProcessId = 99401; CommandLine = 'node C:\\fake\\billion-context-patched\\dist\\index.js start' })
    }
    return @()
}
function Get-NetTCPConnection {
    [CmdletBinding()]
    param([string]$LocalAddress, [int]$LocalPort, [string]$State)
    return @()
}
function Stop-Process {
    [CmdletBinding()]
    param([int[]]$Id, [switch]$Force)
    Add-Content -Path $global:SlowKilled -Value ($Id -join ',')
}

& ${psQuote(path.join(tmpDir, "stop-bili-proxy.ps1"))} -Port ${slowSrv.port} -GracefulTimeoutMs 3000
`;
        const tSlowStart = Date.now();
        const slowRes = await runPsInlineAsync(exe, slowScript, { cwd: tmpDir });
        const slowElapsed = Date.now() - tSlowStart;
        assert.equal(slowRes.status, 0, slowRes.stderr || slowRes.stdout);
        assert.equal(existsSync(killedSlow), false, "Slow graceful exit within budget must NEVER trigger Stop-Process");
        assert.ok(slowElapsed >= 300, `expected real wait for slow drain, elapsed=${slowElapsed}ms`);

        writeFileSync(path.join(tmpDir, "bili-proxy.pid"), "99402\n", "utf8");
        const hungScript = `
$global:HungAlive = $true
$global:HungKilled = ${psQuote(killedHung)}
function Get-Process {
    [CmdletBinding()]
    param([int[]]$Id, [string[]]$Name)
    if ($global:HungAlive -and ($Id -contains 99402)) {
        return @([PSCustomObject]@{ Id = 99402; ProcessName = 'node' })
    }
    return @()
}
function Get-CimInstance {
    [CmdletBinding()]
    param([Parameter(Position=0)][string]$ClassName, [string]$Filter)
    if ($global:HungAlive) {
        return @([PSCustomObject]@{ ProcessId = 99402; CommandLine = 'node C:\\fake\\billion-context-patched\\dist\\index.js start' })
    }
    return @()
}
function Get-NetTCPConnection {
    [CmdletBinding()]
    param([string]$LocalAddress, [int]$LocalPort, [string]$State)
    return @()
}
function Stop-Process {
    [CmdletBinding()]
    param([int[]]$Id, [switch]$Force)
    $global:HungAlive = $false
    Add-Content -Path $global:HungKilled -Value ($Id -join ',')
}

& ${psQuote(path.join(tmpDir, "stop-bili-proxy.ps1"))} -Port ${hungSrv.port} -GracefulTimeoutMs 600
`;
        const tHungStart = Date.now();
        const hungRes = await runPsInlineAsync(exe, hungScript, { cwd: tmpDir });
        const hungElapsed = Date.now() - tHungStart;
        assert.equal(hungRes.status, 0, hungRes.stderr || hungRes.stdout);
        assert.ok(existsSync(killedHung), "Hung process past GracefulTimeoutMs must escalate to Stop-Process");
        assert.equal(readFileSync(killedHung, "utf8").trim(), "99402");
        assert.ok(hungElapsed >= 500, `expected script to wait full timeout before force-kill, elapsed=${hungElapsed}ms`);
    } finally {
        await slowSrv.close();
        await hungSrv.close();
        rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("AC-H5: launch-antigravity.ps1 suppresses false stale-config alarm after hot reload, preserves alarm when configRestartRequired or file edited later, and guards language_server by path", async (t) => {
    const exe = preferredPowerShell();
    if (!exe) {
        t.skip("PowerShell not available");
        return;
    }

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-launch-h5-"));
    try {
        const entryJs = path.join(tmpDir, "dist", "index.js");
        const cfgFile = path.join(tmpDir, "bili-antigravity.json");
        mkdirSync(path.dirname(entryJs), { recursive: true });
        writeFileSync(entryJs, "// stub\n", "utf8");
        writeFileSync(cfgFile, "{}\n", "utf8");

        const nowMs = Date.now();
        const tOld = new Date(nowMs - 120_000);
        const tAfterStart = new Date(nowMs + 60_000);
        const tManualLater = new Date(nowMs + 120_000);
        utimesSync(entryJs, tOld, tOld);
        utimesSync(cfgFile, tAfterStart, tAfterStart);

        const psCode = `
$ErrorActionPreference = 'Stop'
$tokens = $null; $errs = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile(${psQuote(LAUNCH_PS1)}, [ref]$tokens, [ref]$errs)
$fnAsts = $ast.FindAll({
    param($n)
    $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
    $n.Name -in @('Get-ProxyStaleReasons','Test-IsAntigravityProcessPath','Get-AntigravityLanguageServerProcesses')
}, $true)
foreach ($fn in $fnAsts) { Invoke-Expression $fn.Extent.Text }

$EntryJs = ${psQuote(entryJs)}
$ConfigFile = ${psQuote(cfgFile)}
$curProc = [System.Diagnostics.Process]::GetCurrentProcess()

# 1. Config saved via dashboard & hot-reloaded -> NO stale alarm
$hotReloaded = [PSCustomObject]@{ ok = $true; lastConfigReloadedAt = ${tAfterStart.getTime()}; configRestartRequired = $false }
$reasonsHot = @(Get-ProxyStaleReasons -ProxyProcess $curProc -Health $hotReloaded)

# 2. Config changed restart-only key (host/port) -> MUST report restart-required stale alarm
$needsRestart = [PSCustomObject]@{ ok = $true; lastConfigReloadedAt = ${tAfterStart.getTime()}; configRestartRequired = $true }
$reasonsRestart = @(Get-ProxyStaleReasons -ProxyProcess $curProc -Health $needsRestart)

# 3. File manually edited AFTER lastConfigReloadedAt + 2s -> MUST report stale alarm
[System.IO.File]::SetLastWriteTimeUtc($ConfigFile, [System.DateTimeOffset]::FromUnixTimeMilliseconds(${tManualLater.getTime()}).UtcDateTime)
$reasonsManual = @(Get-ProxyStaleReasons -ProxyProcess $curProc -Health $hotReloaded)

# 4. language_server path ownership guard: only Antigravity-owned executable/cmdline matches
function Get-Process {
    [CmdletBinding()]
    param([int[]]$Id, [string[]]$Name)
    if ($Name -contains 'language_server') {
        return @(
            [PSCustomObject]@{ Id = 50001; ProcessName = 'language_server'; Path = '' },
            [PSCustomObject]@{ Id = 50002; ProcessName = 'language_server'; Path = 'C:\\Users\\demo\\AppData\\Local\\Programs\\Cursor\\language_server.exe' },
            [PSCustomObject]@{ Id = 50003; ProcessName = 'language_server'; Path = '' }
        )
    }
    return @()
}
function Get-CimInstance {
    [CmdletBinding()]
    param([Parameter(Position=0)][string]$ClassName, [string]$Filter)
    return @(
        [PSCustomObject]@{ ProcessId = 50001; ExecutablePath = 'C:\\Users\\demo\\AppData\\Local\\Programs\\antigravity\\resources\\language_server.exe'; CommandLine = '"language_server.exe" --antigravity' },
        [PSCustomObject]@{ ProcessId = 50002; ExecutablePath = 'C:\\Users\\demo\\AppData\\Local\\Programs\\Cursor\\language_server.exe'; CommandLine = '"language_server.exe" --cursor' },
        [PSCustomObject]@{ ProcessId = 50003; ExecutablePath = $null; CommandLine = $null }
    )
}
$matchedLs = @(Get-AntigravityLanguageServerProcesses | ForEach-Object { [int]$_.Id })

[PSCustomObject]@{
    reasonsHot = $reasonsHot
    reasonsRestart = $reasonsRestart
    reasonsManual = $reasonsManual
    matchedLs = $matchedLs
} | ConvertTo-Json -Compress
`;
        const res = await runPsInlineAsync(exe, psCode);
        assert.equal(res.status, 0, res.stderr || res.stdout);
        const parsed = JSON.parse(res.stdout.trim()) as {
            reasonsHot: string[];
            reasonsRestart: string[];
            reasonsManual: string[];
            matchedLs: number[];
        };
        assert.deepEqual(parsed.reasonsHot, [], "hot-reloaded config must NOT trigger false stale alarm");
        assert.equal(parsed.reasonsRestart.length, 1, "configRestartRequired=true must trigger stale alarm");
        assert.match(parsed.reasonsRestart[0]!, /bili-antigravity\.json/);
        assert.deepEqual(parsed.reasonsManual, ["bili-antigravity.json"], "manual file edit after hot reload must trigger stale alarm");
        assert.deepEqual(parsed.matchedLs, [50001], "must match only Antigravity language_server and skip foreign/unverified processes");
    } finally {
        rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("AC-H5: stop-bili-proxy.ps1 retains bili-proxy.pid when residual proxy processes survive, and open-bili-dashboard.cmd honors custom port from bili-antigravity.json", async (t) => {
    const exe = preferredPowerShell();
    if (!exe) {
        t.skip("PowerShell not available");
        return;
    }

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-stop-dash-h5-"));
    copyFileSync(STOP_PS1, path.join(tmpDir, "stop-bili-proxy.ps1"));
    copyFileSync(DASHBOARD_CMD, path.join(tmpDir, "open-bili-dashboard.cmd"));
    writeFileSync(path.join(tmpDir, "bili-proxy.pid"), "99501\n", "utf8");

    const srv = await startMockLoopbackServer((_req, res) => {
        res.writeHead(500);
        res.end("stuck");
    });

    try {
        // Part A: stop-bili-proxy.ps1 must retain bili-proxy.pid when residual proxy PID 99501 survives Stop-Process
        const stopWrapper = `
function Start-Sleep { [CmdletBinding()] param([int]$Seconds, [int]$Milliseconds) }
function Get-Process {
    [CmdletBinding()]
    param([int[]]$Id, [string[]]$Name)
    if ($Id -contains 99501) {
        return @([PSCustomObject]@{ Id = 99501; ProcessName = 'node' })
    }
    return @()
}
function Get-CimInstance {
    [CmdletBinding()]
    param([Parameter(Position=0)][string]$ClassName, [string]$Filter)
    return @([PSCustomObject]@{ ProcessId = 99501; CommandLine = 'node C:\\fake\\billion-context-patched\\dist\\index.js start' })
}
function Get-NetTCPConnection {
    [CmdletBinding()]
    param([string]$LocalAddress, [int]$LocalPort, [string]$State)
    return @([PSCustomObject]@{ OwningProcess = 99501 })
}
function Stop-Process {
    [CmdletBinding()]
    param([int[]]$Id, [switch]$Force)
    # Simulate stubborn residual process that fails to exit
}

& ${psQuote(path.join(tmpDir, "stop-bili-proxy.ps1"))} -Port ${srv.port} -GracefulTimeoutMs 50
`;
        const stopRes = await runPsInlineAsync(exe, stopWrapper, { cwd: tmpDir });
        assert.equal(stopRes.status, 0, stopRes.stderr || stopRes.stdout);
        assert.match(stopRes.stdout, /\[WARN\]/);
        const pidFilePath = path.join(tmpDir, "bili-proxy.pid");
        assert.equal(existsSync(pidFilePath), true, "bili-proxy.pid MUST be retained when residual proxy processes survive");
        assert.equal(readFileSync(pidFilePath, "utf8").trim(), "99501");

        // Part B: open-bili-dashboard.cmd dynamically resolves host & port from bili-antigravity.json with safe fallback
        const dashPath = path.join(tmpDir, "open-bili-dashboard.cmd");
        const cfgPath = path.join(tmpDir, "bili-antigravity.json");
        const runDash = () => spawnSync("cmd.exe", ["/c", dashPath], {
            cwd: tmpDir,
            env: { ...process.env, BILI_DASHBOARD_DRY_RUN: "1" },
            encoding: "utf8",
            timeout: 15_000,
        });

        writeFileSync(cfgPath, JSON.stringify({ host: "localhost", port: 18789 }, null, 2), "utf8");
        const rCustom = runDash();
        assert.equal(rCustom.status, 0, rCustom.stderr || rCustom.stdout);
        assert.equal(rCustom.stdout.trim(), "http://localhost:18789/__bili/");

        writeFileSync(cfgPath, JSON.stringify({ host: "127.0.0.1", port: 9876 }, null, 2), "utf8");
        const rPortOnly = runDash();
        assert.equal(rPortOnly.status, 0, rPortOnly.stderr || rPortOnly.stdout);
        assert.equal(rPortOnly.stdout.trim(), "http://127.0.0.1:9876/__bili/");

        // JSONC comments (// and /* ... */) and URL strings with // must parse cleanly
        writeFileSync(
            cfgPath,
            "// top comment\n{\n  /* block comment */\n  \"host\": \"127.0.0.1\",\n  \"port\": 19876,\n  \"upstream\": \"https://daily-cloudcode-pa.googleapis.com\"\n}\n",
            "utf8",
        );
        const rJsonc = runDash();
        assert.equal(rJsonc.status, 0, rJsonc.stderr || rJsonc.stdout);
        assert.equal(rJsonc.stdout.trim(), "http://127.0.0.1:19876/__bili/");

        writeFileSync(cfgPath, "{ broken json", "utf8");
        const rBroken = runDash();
        assert.equal(rBroken.status, 0, rBroken.stderr || rBroken.stdout);
        assert.equal(rBroken.stdout.trim(), "http://127.0.0.1:8787/__bili/");

        rmSync(cfgPath, { force: true });
        const rMissing = runDash();
        assert.equal(rMissing.status, 0, rMissing.stderr || rMissing.stdout);
        assert.equal(rMissing.stdout.trim(), "http://127.0.0.1:8787/__bili/");
    } finally {
        await srv.close();
        rmSync(tmpDir, { recursive: true, force: true });
    }
});
