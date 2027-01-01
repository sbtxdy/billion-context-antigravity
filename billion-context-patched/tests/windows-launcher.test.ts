import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { defaultConfig } from "acp-kernel";
import { loadOptions } from "../src/config.ts";
import { startServer } from "../src/server.ts";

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

function copySandboxCommon(sandboxDir: string): string {
    const dstDir = path.join(sandboxDir, "billion-context-patched", "scripts");
    mkdirSync(dstDir, { recursive: true });
    const dst = path.join(dstDir, "bili-launcher-common.ps1");
    copyFileSync(COMMON_PS1, dst);
    return dst;
}

function psLoadFunctions(files: string[], names: string[]): string {
    const fileList = files.map((f) => psQuote(f)).join(", ");
    const nameList = names.map((n) => psQuote(n)).join(", ");
    return [
        "$__biliTokens = $null; $__biliErrs = $null",
        `foreach ($__biliSrc in @(${fileList})) {`,
        "    $__biliAst = [System.Management.Automation.Language.Parser]::ParseFile($__biliSrc, [ref]$__biliTokens, [ref]$__biliErrs)",
        `    foreach ($__biliFn in $__biliAst.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -in @(${nameList}) }, $true)) { Invoke-Expression $__biliFn.Extent.Text }`,
        "}",
    ].join("\n");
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

function withEnvPath(customPath: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
        if (k.toLowerCase() === "path") continue;
        env[k] = v;
    }
    env.Path = customPath;
    return env;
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
    opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<PsRunResult> {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-ps-run-"));
    const scriptPath = path.join(tmpDir, "runner.ps1");
    // UTF-8 BOM lets Windows PowerShell 5.1 parse non-ASCII literals reliably.
    writeFileSync(scriptPath, `\uFEFF${scriptContent}`, "utf8");
    try {
        return await runPsFileAsync(exe, scriptPath, [], {
            cwd: opts.cwd ?? tmpDir,
            env: opts.env,
            timeoutMs: opts.timeoutMs,
        });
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

// Fast static launcher/config/syntax contracts live in tests/launcher-and-config-contract.test.ts (wired into check:fast).

test("launch-antigravity.ps1 helper functions validate health probe, BOM PID parsing, and staleness detection", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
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

    try {
        for (const exe of shells) {
            await t.test(exe, async () => {
                healthStatus = 200;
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
${psLoadFunctions([COMMON_PS1, LAUNCH_PS1], ["Invoke-DirectLoopbackRequest", "Test-ProxyHealthy", "Get-PidFromFile", "Get-ProxyStaleReasons"])}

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
${psLoadFunctions([COMMON_PS1, LAUNCH_PS1], ["Invoke-DirectLoopbackRequest", "Test-ProxyHealthy"])}
$HealthUrl = "http://127.0.0.1:${srv.port}/__bili/health"
if (Test-ProxyHealthy) { Write-Output "TRUE" } else { Write-Output "FALSE" }
`;
                    const res503 = await runPsInlineAsync(exe, psUnhealthy);
                    assert.equal(res503.status, 0, res503.stderr);
                    assert.equal(res503.stdout.trim(), "FALSE");
                } finally {
                    rmSync(tmpDir, { recursive: true, force: true });
                }
            });
        }
    } finally {
        await srv.close();
    }
});

test("stop-bili-proxy.ps1 prefers graceful /__bili/shutdown and cleans PID without force-killing", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    for (const exe of shells) {
        await t.test(exe, async () => {
            const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-stop-graceful-"));
            const stateFile = path.join(tmpDir, "alive.flag");
            const killedLog = path.join(tmpDir, "killed.log");
            writeFileSync(stateFile, "1", "utf8");
            copySandboxCommon(tmpDir);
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
        return @([PSCustomObject]@{ ProcessId = 99101; CommandLine = 'node "${tmpDir}\\billion-context-patched\\dist\\index.js" start' })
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
    }
});

test("stop-bili-proxy.ps1 fallback force-stop targets only matching bili node processes", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    const srv = await startMockLoopbackServer((_req, res) => {
        res.writeHead(500);
        res.end("stuck");
    });

    try {
        for (const exe of shells) {
            await t.test(exe, async () => {
                const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-stop-fallback-"));
                const killedLog = path.join(tmpDir, "killed.log");
                copySandboxCommon(tmpDir);
                copyFileSync(STOP_PS1, path.join(tmpDir, "stop-bili-proxy.ps1"));
                writeFileSync(path.join(tmpDir, "bili-proxy.pid"), "99201\n", "utf8");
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
        [PSCustomObject]@{ ProcessId = 99201; CommandLine = 'node "${tmpDir}\\billion-context-patched\\dist\\index.js" start' },
        [PSCustomObject]@{ ProcessId = 99202; CommandLine = 'node "${tmpDir}\\billion-context-patched\\dist\\index.js" start --port 8787' },
        [PSCustomObject]@{ ProcessId = 99203; CommandLine = 'node C:\\other-app\\vite.js' },
        [PSCustomObject]@{ ProcessId = 99205; CommandLine = 'node C:\\other\\billion-context-patched\\dist\\index.js start' }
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

& ${psQuote(path.join(tmpDir, "stop-bili-proxy.ps1"))} -Port ${srv.port} -GracefulTimeoutMs 200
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
                    rmSync(tmpDir, { recursive: true, force: true });
                }
            });
        }
    } finally {
        await srv.close();
    }
});

test("launch-antigravity.ps1 fails fast on missing artifacts and protects live proxy when user declines restart", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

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
        for (const exe of shells) {
            await t.test(exe, async () => {
                shutdownCalls = 0;
                const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-launch-sandbox-"));
                const fakeLocalAppData = path.join(tmpDir, "LocalAppData");
                const fakeAgyDir = path.join(fakeLocalAppData, "Programs", "antigravity");
                const fakeAgyExe = path.join(fakeAgyDir, "Antigravity.exe");
                const fakeEntryJs = path.join(tmpDir, "billion-context-patched", "dist", "index.js");
                const fakeConfig = path.join(tmpDir, "bili-antigravity.json");
                const sandboxLaunch = path.join(tmpDir, "launch-antigravity.ps1");
                copySandboxCommon(tmpDir);
                copyFileSync(LAUNCH_PS1, sandboxLaunch);
                copyFileSync(STOP_PS1, path.join(tmpDir, "stop-bili-proxy.ps1"));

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
                        ["-Port", String(srv.port), "-AntigravityExe", fakeAgyExe],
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
                    rmSync(tmpDir, { recursive: true, force: true });
                }
            });
        }
    } finally {
        await srv.close();
    }
});

test("AC-W1: stale bili-proxy.pid reused by unrelated node process is never force-killed or mistaken for proxy", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    const srv = await startMockLoopbackServer((_req, res) => {
        res.writeHead(500);
        res.end("down");
    });

    try {
        for (const exe of shells) {
            await t.test(exe, async () => {
                const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-pid-reuse-"));
                const killedLog = path.join(tmpDir, "killed.log");
                copySandboxCommon(tmpDir);
                copyFileSync(STOP_PS1, path.join(tmpDir, "stop-bili-proxy.ps1"));
                writeFileSync(path.join(tmpDir, "bili-proxy.pid"), "99301\n", "utf8");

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
    return @([PSCustomObject]@{ ProcessId = 99301; CommandLine = 'node C:\\projects\\mobility\\node_modules\\vite\\bin\\vite.js' })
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
${psLoadFunctions([COMMON_PS1, LAUNCH_PS1], ["Test-IsBiliCommandLine", "Get-PidFromFile", "Test-IsBiliNodeProcess", "Get-PortListenerNodeProcess", "Get-ActiveProxyProcess", "Test-HasResidualProxy"])}
$EntryJs = ${psQuote(path.join(tmpDir, "billion-context-patched", "dist", "index.js"))}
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
    return @([PSCustomObject]@{ ProcessId = 99301; CommandLine = 'node "${tmpDir}\\billion-context-patched\\dist\\antigravity-post-tool.js"' })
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
                    rmSync(tmpDir, { recursive: true, force: true });
                }
            });
        }
    } finally {
        await srv.close();
    }
});

test("AC-W1: stop-bili-proxy.ps1 real timing — waits through slow graceful drain and force-kills only after timeout", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    for (const exe of shells) {
        await t.test(exe, async () => {
            const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-stop-timing-"));
            copySandboxCommon(tmpDir);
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
        return @([PSCustomObject]@{ ProcessId = 99401; CommandLine = 'node "${tmpDir}\\billion-context-patched\\dist\\index.js" start' })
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
        return @([PSCustomObject]@{ ProcessId = 99402; CommandLine = 'node "${tmpDir}\\billion-context-patched\\dist\\index.js" start' })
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
    }
});

test("AC-H5: launch-antigravity.ps1 suppresses false stale-config alarm after hot reload, preserves alarm when configRestartRequired or file edited later, and guards language_server by path", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    for (const exe of shells) {
        await t.test(exe, async () => {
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
    }
});

test("AC-H5: stop-bili-proxy.ps1 retains bili-proxy.pid when residual proxy processes survive, and open-bili-dashboard.cmd honors custom port from bili-antigravity.json", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    const srv = await startMockLoopbackServer((_req, res) => {
        res.writeHead(500);
        res.end("stuck");
    });

    try {
        // Part A: stop-bili-proxy.ps1 must retain bili-proxy.pid when residual proxy PID 99501 survives Stop-Process
        for (const exe of shells) {
            await t.test(`stop-retain-${exe}`, async () => {
                const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-stop-dash-h5-"));
                copySandboxCommon(tmpDir);
                copyFileSync(STOP_PS1, path.join(tmpDir, "stop-bili-proxy.ps1"));
                writeFileSync(path.join(tmpDir, "bili-proxy.pid"), "99501\n", "utf8");
                try {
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
    return @([PSCustomObject]@{ ProcessId = 99501; CommandLine = 'node "${tmpDir}\\billion-context-patched\\dist\\index.js" start' })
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
                } finally {
                    rmSync(tmpDir, { recursive: true, force: true });
                }
            });
        }

        // Part B: open-bili-dashboard.cmd dynamically resolves host & port from bili-antigravity.json with safe fallback
        const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-dash-h5-"));
        copyFileSync(DASHBOARD_CMD, path.join(tmpDir, "open-bili-dashboard.cmd"));
        try {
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
            assert.equal(rCustom.stdout.trim(), "http://127.0.0.1:18789/__bili/");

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
            rmSync(tmpDir, { recursive: true, force: true });
        }
    } finally {
        await srv.close();
    }
});

test("AC-R2-7: launch-antigravity.ps1 and stop-bili-proxy.ps1 read custom JSONC host/port when -Port is omitted and support ::1 loopback listeners", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    for (const exe of shells) {
        await t.test(exe, async () => {
            const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-r2-config-port-"));
            const stateFile = path.join(tmpDir, "alive.flag");
            const killedLog = path.join(tmpDir, "killed.log");
            const fakeEntryJs = path.join(tmpDir, "billion-context-patched", "dist", "index.js");
            const cfgPath = path.join(tmpDir, "bili-antigravity.json");
            const sandboxLaunch = path.join(tmpDir, "launch-antigravity.ps1");
            const sandboxStop = path.join(tmpDir, "stop-bili-proxy.ps1");

            mkdirSync(path.dirname(fakeEntryJs), { recursive: true });
            writeFileSync(fakeEntryJs, "// stub\n", "utf8");
            const tOld = new Date(Date.now() - 120_000);
            utimesSync(fakeEntryJs, tOld, tOld);
            copySandboxCommon(tmpDir);
            copyFileSync(LAUNCH_PS1, sandboxLaunch);
            copyFileSync(STOP_PS1, sandboxStop);
            writeFileSync(stateFile, "1", "utf8");
            writeFileSync(path.join(tmpDir, "bili-proxy.pid"), "99601\n", "utf8");

            let healthCalls = 0;
            let shutdownCalls = 0;
            const cfgSrv = await startMockLoopbackServer((req, res) => {
                if (req.url === "/__bili/health") {
                    healthCalls++;
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(JSON.stringify({ ok: true }));
                    return;
                }
                if (req.method === "POST" && req.url === "/__bili/shutdown") {
                    shutdownCalls++;
                    writeFileSync(stateFile, "0", "utf8");
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(JSON.stringify({ ok: true }));
                    return;
                }
                res.writeHead(404);
                res.end();
            });

            let overrideHealthCalls = 0;
            const overrideSrv = await startMockLoopbackServer((req, res) => {
                if (req.url === "/__bili/health") {
                    overrideHealthCalls++;
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(JSON.stringify({ ok: true }));
                    return;
                }
                res.writeHead(404);
                res.end();
            });

            try {
                // JSONC with // comment, /* */ comment, URL string with //, string containing ",}", and trailing commas
                writeFileSync(
                    cfgPath,
                    [
                        "// custom config with JSONC comments and trailing commas",
                        "{",
                        "  /* block comment */",
                        '  "host": "127.0.0.1",',
                        `  "port": ${cfgSrv.port}, // trailing comma before brace`,
                        '  "upstream": "https://daily-cloudcode-pa.googleapis.com",',
                        '  "literalCommaBrace": "keep,}",',
                        '  "tags": ["a", "b", /* trailing comma in array */ ],',
                        "}",
                    ].join("\n") + "\n",
                    "utf8",
                );
                utimesSync(cfgPath, tOld, tOld);

                // 1. launch-antigravity.ps1 -ProxyOnly WITHOUT -Port must read port from JSONC bili-antigravity.json
                const launchNoPortScript = `
function Get-Process {
    [CmdletBinding()]
    param([int[]]$Id, [string[]]$Name)
    if ($Id -contains 99601) { return [System.Diagnostics.Process]::GetProcessById(${process.pid}) }
    return @()
}
function Get-CimInstance {
    [CmdletBinding()]
    param([Parameter(Position=0)][string]$ClassName, [string]$Filter)
    return @()
}
function Get-NetTCPConnection {
    [CmdletBinding()]
    param([string]$LocalAddress, [int]$LocalPort, [string]$State)
    if ($LocalAddress -eq '127.0.0.1' -and $LocalPort -eq ${cfgSrv.port}) {
        return @([PSCustomObject]@{ OwningProcess = 99601 })
    }
    return @()
}

& ${psQuote(sandboxLaunch)} -ProxyOnly
`;
                const launchRes = await runPsInlineAsync(exe, launchNoPortScript, { cwd: tmpDir });
                assert.equal(launchRes.status, 0, launchRes.stderr || launchRes.stdout);
                assert.ok(healthCalls >= 1, "launch-antigravity.ps1 without -Port must probe custom JSONC port");
                assert.match(launchRes.stdout, new RegExp(`127\\.0\\.0\\.1:${cfgSrv.port}`));

                // 2. Explicit -Port still takes precedence over bili-antigravity.json
                const launchOverrideScript = `
function Get-Process {
    [CmdletBinding()]
    param([int[]]$Id, [string[]]$Name)
    if ($Id -contains 99601) { return [System.Diagnostics.Process]::GetProcessById(${process.pid}) }
    return @()
}
function Get-CimInstance {
    [CmdletBinding()]
    param([Parameter(Position=0)][string]$ClassName, [string]$Filter)
    return @()
}
function Get-NetTCPConnection {
    [CmdletBinding()]
    param([string]$LocalAddress, [int]$LocalPort, [string]$State)
    if ($LocalAddress -eq '127.0.0.1' -and $LocalPort -eq ${overrideSrv.port}) {
        return @([PSCustomObject]@{ OwningProcess = 99601 })
    }
    return @()
}

& ${psQuote(sandboxLaunch)} -ProxyOnly -Port ${overrideSrv.port}
`;
                const overrideRes = await runPsInlineAsync(exe, launchOverrideScript, { cwd: tmpDir });
                assert.equal(overrideRes.status, 0, overrideRes.stderr || overrideRes.stdout);
                assert.ok(overrideHealthCalls >= 1, "explicit -Port must override bili-antigravity.json");

                // 3. stop-bili-proxy.ps1 WITHOUT -Port must send graceful POST /__bili/shutdown to custom JSONC port
                const stopNoPortScript = `
$global:MockStateFile = ${psQuote(stateFile)}
$global:MockKilledLog = ${psQuote(killedLog)}
function Start-Sleep { [CmdletBinding()] param([int]$Seconds, [int]$Milliseconds) }
function Get-Process {
    [CmdletBinding()]
    param([int[]]$Id, [string[]]$Name)
    if ((Get-Content $global:MockStateFile -Raw).Trim() -eq '1' -and ($Id -contains 99601)) {
        return [PSCustomObject]@{ Id = 99601; ProcessName = 'node' }
    }
    return @()
}
function Get-CimInstance {
    [CmdletBinding()]
    param([Parameter(Position=0)][string]$ClassName, [string]$Filter)
    if ((Get-Content $global:MockStateFile -Raw).Trim() -eq '1') {
        return @([PSCustomObject]@{ ProcessId = 99601; CommandLine = 'node "${tmpDir}\\billion-context-patched\\dist\\index.js" start' })
    }
    return @()
}
function Get-NetTCPConnection {
    [CmdletBinding()]
    param([string]$LocalAddress, [int]$LocalPort, [string]$State)
    if ((Get-Content $global:MockStateFile -Raw).Trim() -eq '1' -and $LocalPort -eq ${cfgSrv.port}) {
        return @([PSCustomObject]@{ OwningProcess = 99601 })
    }
    return @()
}
function Stop-Process {
    [CmdletBinding()]
    param([int[]]$Id, [switch]$Force)
    Add-Content -Path $global:MockKilledLog -Value ($Id -join ',')
}

& ${psQuote(sandboxStop)}
`;
                const stopRes = await runPsInlineAsync(exe, stopNoPortScript, { cwd: tmpDir });
                assert.equal(stopRes.status, 0, stopRes.stderr || stopRes.stdout);
                assert.equal(shutdownCalls, 1, "stop-bili-proxy.ps1 without -Port must POST /__bili/shutdown on custom JSONC port");
                assert.equal(existsSync(killedLog), false, "graceful stop via config port must not force-kill");
                assert.equal(existsSync(path.join(tmpDir, "bili-proxy.pid")), false, "PID file must be removed after graceful stop");

                // 4. Endpoint parser edge cases + IPv6 ::1 listener compatibility across both scripts
                const cfgV6 = path.join(tmpDir, "v6.json");
                const cfgLocalhost = path.join(tmpDir, "lh.json");
                const cfgBadHost = path.join(tmpDir, "badhost.json");
                const cfgBadPort = path.join(tmpDir, "badport.json");
                writeFileSync(cfgV6, '{\n  "host": "::1",\n  "port": 19111,\n}\n', "utf8");
                writeFileSync(cfgLocalhost, '{\n  "host": "LOCALHOST",\n  "port": 19112, /* trailing */\n}\n', "utf8");
                writeFileSync(cfgBadHost, '{\n  "host": "192.168.1.99",\n  "port": 19113,\n}\n', "utf8");
                writeFileSync(cfgBadPort, '{\n  "host": "127.0.0.1",\n  "port": 70000,\n}\n', "utf8");

                const helperCheck = `
$ErrorActionPreference = 'Stop'
${psLoadFunctions([COMMON_PS1, LAUNCH_PS1], ["Resolve-BiliConfigEndpoint", "Test-IsBiliCommandLine", "Get-PidFromFile", "Test-IsBiliNodeProcess", "Get-PortListenerNodeProcess", "Test-HasResidualProxy"])}

$EntryJs = ${psQuote(fakeEntryJs)}
$epV6 = Resolve-BiliConfigEndpoint -Path ${psQuote(cfgV6)}
$epLh = Resolve-BiliConfigEndpoint -Path ${psQuote(cfgLocalhost)}
$epBadHost = Resolve-BiliConfigEndpoint -Path ${psQuote(cfgBadHost)}
$epBadPort = Resolve-BiliConfigEndpoint -Path ${psQuote(cfgBadPort)}

$PidFile = ${psQuote(path.join(tmpDir, "missing.pid"))}
$Port = 19111
function Get-Process {
    [CmdletBinding()]
    param([int[]]$Id, [string[]]$Name)
    if ($Id -contains 99602) { return [PSCustomObject]@{ Id = 99602; ProcessName = 'node' } }
    return @()
}
function Get-CimInstance {
    [CmdletBinding()]
    param([Parameter(Position=0)][string]$ClassName, [string]$Filter)
    if ($Filter -like '*99602*') {
        return @([PSCustomObject]@{ ProcessId = 99602; CommandLine = 'node "${tmpDir}\\billion-context-patched\\dist\\index.js" start' })
    }
    return @()
}
function Get-NetTCPConnection {
    [CmdletBinding()]
    param([string]$LocalAddress, [int]$LocalPort, [string]$State)
    if ($LocalAddress -eq '::1' -and $LocalPort -eq 19111) {
        return @([PSCustomObject]@{ OwningProcess = 99602 })
    }
    return @()
}
$launchListenerV6 = Get-PortListenerNodeProcess
$launchResidualV6 = Test-HasResidualProxy

${psLoadFunctions([COMMON_PS1, STOP_PS1], ["Test-IsBiliCommandLine", "Get-BiliProxyPids", "Test-PortListening"])}
$stopPidsV6 = @(Get-BiliProxyPids)
$stopListeningV6 = Test-PortListening -ListenPort 19111

[PSCustomObject]@{
    v6Host = $epV6.Host
    v6UrlHost = $epV6.UrlHost
    v6Port = $epV6.Port
    lhHost = $epLh.Host
    lhUrlHost = $epLh.UrlHost
    lhPort = $epLh.Port
    badHostUrl = $epBadHost.UrlHost
    badHostPort = $epBadHost.Port
    badPort = $epBadPort.Port
    launchListenerV6Pid = if ($launchListenerV6) { [int]$launchListenerV6.Id } else { 0 }
    launchResidualV6 = [bool]$launchResidualV6
    stopPidsV6 = $stopPidsV6
    stopListeningV6 = [bool]$stopListeningV6
} | ConvertTo-Json -Compress
`;
                const helperRes = await runPsInlineAsync(exe, helperCheck, { cwd: tmpDir });
                assert.equal(helperRes.status, 0, helperRes.stderr || helperRes.stdout);
                const parsed = JSON.parse(helperRes.stdout.trim());
                assert.equal(parsed.v6Host, "::1");
                assert.equal(parsed.v6UrlHost, "[::1]");
                assert.equal(parsed.v6Port, 19111);
                assert.equal(parsed.lhHost, "127.0.0.1", "localhost must normalize to IPv4 127.0.0.1 matching src/config.ts");
                assert.equal(parsed.lhUrlHost, "127.0.0.1", "localhost UrlHost must normalize to 127.0.0.1 to avoid IPv6 ::1 probe stall");
                assert.equal(parsed.lhPort, 19112);
                assert.equal(parsed.badHostUrl, "127.0.0.1", "non-loopback host must fall back to 127.0.0.1");
                assert.equal(parsed.badHostPort, 19113);
                assert.equal(parsed.badPort, 8787, "out-of-range port must fall back to 8787");
                assert.equal(parsed.launchListenerV6Pid, 99602, "launch-antigravity.ps1 must detect ::1 node listener");
                assert.equal(parsed.launchResidualV6, true, "Test-HasResidualProxy must detect ::1 bili listener");
                assert.deepEqual(parsed.stopPidsV6, [99602], "stop-bili-proxy.ps1 must detect ::1 bili listener");
                assert.equal(parsed.stopListeningV6, true, "Test-PortListening must detect ::1 listener");
            } finally {
                await cfgSrv.close();
                await overrideSrv.close();
                rmSync(tmpDir, { recursive: true, force: true });
            }
        });
    }
});

test("AC-R2-7: open-bili-dashboard.cmd parses JSONC trailing commas, ::1, and non-loopback fallback under both pwsh and Windows PowerShell 5.1", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    const sysRoot = process.env.SystemRoot ?? "C:\\Windows";
    const ps51OnlyPath = `${path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0")};${path.join(sysRoot, "System32")}`;
    const modes: Array<{ label: string; env: NodeJS.ProcessEnv }> = [];
    if (shells.includes("pwsh")) {
        modes.push({ label: "pwsh", env: { ...process.env, BILI_DASHBOARD_DRY_RUN: "1" } });
    }
    if (shells.includes("powershell.exe")) {
        modes.push({ label: "powershell.exe", env: { ...withEnvPath(ps51OnlyPath), BILI_DASHBOARD_DRY_RUN: "1" } });
    }

    for (const mode of modes) {
        await t.test(mode.label, async () => {
            const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-dash-r2-"));
            const dashPath = path.join(tmpDir, "open-bili-dashboard.cmd");
            const cfgPath = path.join(tmpDir, "bili-antigravity.json");
            copyFileSync(DASHBOARD_CMD, dashPath);

            const runDash = () => spawnSync("cmd.exe", ["/c", dashPath], {
                cwd: tmpDir,
                env: mode.env,
                encoding: "utf8",
                timeout: 15_000,
            });

            try {
                // 1. JSONC with comments, URL string, literal ",}" inside string, and trailing commas
                writeFileSync(
                    cfgPath,
                    [
                        "// header comment",
                        "{",
                        "  /* block comment */",
                        '  "host": "127.0.0.1",',
                        '  "port": 19887, // trailing comma before next key and closing brace',
                        '  "upstream": "https://daily-cloudcode-pa.googleapis.com",',
                        '  "literal": "keep,}",',
                        '  "arr": [1, 2, ],',
                        "}",
                    ].join("\n") + "\n",
                    "utf8",
                );
                const rTrailing = runDash();
                assert.equal(rTrailing.status, 0, rTrailing.stderr || rTrailing.stdout);
                assert.equal(rTrailing.stdout.trim(), "http://127.0.0.1:19887/__bili/");

                // 2. IPv6 ::1 with trailing comma
                writeFileSync(cfgPath, '{\n  "host": "::1",\n  "port": 19888,\n}\n', "utf8");
                const rV6 = runDash();
                assert.equal(rV6.status, 0, rV6.stderr || rV6.stdout);
                assert.equal(rV6.stdout.trim(), "http://[::1]:19888/__bili/");

                // 3. Non-loopback external host must safely fall back to 127.0.0.1
                writeFileSync(cfgPath, '{\n  "host": "192.168.1.99",\n  "port": 19889,\n}\n', "utf8");
                const rExternal = runDash();
                assert.equal(rExternal.status, 0, rExternal.stderr || rExternal.stdout);
                assert.equal(rExternal.stdout.trim(), "http://127.0.0.1:19889/__bili/");

                // 4. Invalid/float port must fall back to 8787 (and localhost normalizes to 127.0.0.1)
                writeFileSync(cfgPath, '{\n  "host": "localhost",\n  "port": 8787.5,\n}\n', "utf8");
                const rBadPort = runDash();
                assert.equal(rBadPort.status, 0, rBadPort.stderr || rBadPort.stdout);
                assert.equal(rBadPort.stdout.trim(), "http://127.0.0.1:8787/__bili/");
            } finally {
                rmSync(tmpDir, { recursive: true, force: true });
            }
        });
    }
});

test("AC-R2-7: launch-antigravity.ps1 surfaces early startup stderr on crash and terminates hanging child plus PID on 15s timeout", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    for (const exe of shells) {
        await t.test(exe, async () => {
            const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-launch-r2-err-"));
            const fakeEntryJs = path.join(tmpDir, "billion-context-patched", "dist", "index.js");
            const cfgPath = path.join(tmpDir, "bili-antigravity.json");
            const pidFile = path.join(tmpDir, "bili-proxy.pid");
            const envCheckFile = path.join(tmpDir, "child-env.json");
            const childPidFile = path.join(tmpDir, "child-pid.txt");
            const sandboxLaunch = path.join(tmpDir, "launch-antigravity.ps1");

            mkdirSync(path.dirname(fakeEntryJs), { recursive: true });
            copySandboxCommon(tmpDir);
            copyFileSync(LAUNCH_PS1, sandboxLaunch);
            copyFileSync(STOP_PS1, path.join(tmpDir, "stop-bili-proxy.ps1"));

            let spawnedHangPid: number | null = null;
            // Use a real loopback server returning 503 so Invoke-WebRequest fails fast (<1ms)
            // instead of burning ~1s per closed-port TCP SYN retry across 30 readiness polls.
            const unhealthySrv = await startMockLoopbackServer((_req, res) => {
                res.writeHead(503);
                res.end("not ready");
            });
            try {
                // Part A: early crash must report ExitCode + stderr excerpt, clean PID, and restore parent env
                writeFileSync(cfgPath, JSON.stringify({ host: "127.0.0.1", port: unhealthySrv.port }), "utf8");
                writeFileSync(
                    fakeEntryJs,
                    [
                        'const fs = require("node:fs");',
                        `fs.writeFileSync(${JSON.stringify(envCheckFile)}, JSON.stringify({ acp: process.env.ACP_AUTO_UPDATE, bili: process.env.BILI_AUTO_UPDATE }));`,
                        'console.error("FATAL_EARLY_BOOT_ERROR: bad config syntax");',
                        "process.exit(7);",
                    ].join("\n") + "\n",
                    "utf8",
                );

                const crashWrapper = `
$env:ACP_AUTO_UPDATE = 'sentinel-keep'
function Get-CimInstance { [CmdletBinding()] param([Parameter(Position=0)][string]$ClassName, [string]$Filter) return @() }
function Get-NetTCPConnection { [CmdletBinding()] param([string]$LocalAddress, [int]$LocalPort, [string]$State) return @() }
function Start-Sleep { [CmdletBinding()] param([int]$Seconds, [int]$Milliseconds) [System.Threading.Thread]::Sleep(40) }

& ${psQuote(sandboxLaunch)} -ProxyOnly
$code = $LASTEXITCODE
Write-Output "RESTORED_ACP=$env:ACP_AUTO_UPDATE"
exit $code
`;
                const crashRes = await runPsInlineAsync(exe, crashWrapper, { cwd: tmpDir });
                assert.notEqual(crashRes.status, 0, "Early proxy crash must exit non-zero");
                const crashOut = crashRes.stdout + crashRes.stderr;
                assert.match(crashOut, /ExitCode=7/);
                assert.match(crashOut, /FATAL_EARLY_BOOT_ERROR: bad config syntax/);
                assert.equal(existsSync(pidFile), false, "Early crash must clean bili-proxy.pid");
                assert.ok(existsSync(envCheckFile), "Fake proxy entry must have executed");
                const childEnv = JSON.parse(readFileSync(envCheckFile, "utf8")) as { acp: string; bili: string };
                assert.equal(childEnv.acp, "0", "Child must receive ACP_AUTO_UPDATE=0");
                assert.equal(childEnv.bili, "0", "Child must receive BILI_AUTO_UPDATE=0");
                assert.match(crashRes.stdout, /RESTORED_ACP=sentinel-keep/, "Parent env must be restored after Start-Process");

                // Part B: 15s readiness timeout must kill hanging child, clean bili-proxy.pid, and surface stderr excerpt
                writeFileSync(cfgPath, JSON.stringify({ host: "127.0.0.1", port: unhealthySrv.port }), "utf8");
                writeFileSync(
                    fakeEntryJs,
                    [
                        'const fs = require("node:fs");',
                        `fs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));`,
                        'console.error("STUCK_BEFORE_LISTEN: waiting on lock");',
                        "setTimeout(() => {}, 30000);",
                    ].join("\n") + "\n",
                    "utf8",
                );

                const hangWrapper = `
function Get-CimInstance { [CmdletBinding()] param([Parameter(Position=0)][string]$ClassName, [string]$Filter) return @() }
function Get-NetTCPConnection { [CmdletBinding()] param([string]$LocalAddress, [int]$LocalPort, [string]$State) return @() }
function Start-Sleep { [CmdletBinding()] param([int]$Seconds, [int]$Milliseconds) [System.Threading.Thread]::Sleep(40) }

& ${psQuote(sandboxLaunch)} -ProxyOnly
exit $LASTEXITCODE
`;
                const hangRes = await runPsInlineAsync(exe, hangWrapper, { cwd: tmpDir });
                assert.notEqual(hangRes.status, 0, "Readiness timeout must exit non-zero");
                const hangOut = hangRes.stdout + hangRes.stderr;
                assert.match(hangOut, /15s/);
                assert.match(hangOut, /STUCK_BEFORE_LISTEN: waiting on lock/);
                assert.equal(existsSync(pidFile), false, "Readiness timeout must remove bili-proxy.pid");
                assert.ok(existsSync(childPidFile), "Hanging child must have recorded its PID");
                spawnedHangPid = Number.parseInt(readFileSync(childPidFile, "utf8").trim(), 10);
                assert.ok(Number.isInteger(spawnedHangPid) && spawnedHangPid > 0);
                let stillAlive = false;
                try {
                    process.kill(spawnedHangPid, 0);
                    stillAlive = true;
                } catch {
                    stillAlive = false;
                }
                assert.equal(stillAlive, false, `Hanging proxy child PID=${spawnedHangPid} must be terminated on timeout`);
            } finally {
                if (spawnedHangPid !== null) {
                    try { process.kill(spawnedHangPid, "SIGKILL"); } catch { /* already dead */ }
                }
                await unhealthySrv.close();
                rmSync(tmpDir, { recursive: true, force: true });
            }
        });
    }
});

test("AC-R3-W1: port-changed stop-bili-proxy.ps1 and launch-antigravity.ps1 gracefully shut down old proxy on P1 via live listener discovery without 15s wait or force-kill, including CJK and space paths", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    for (const exe of shells) {
        await t.test(exe, async () => {
            const outerTmp = mkdtempSync(path.join(os.tmpdir(), "bili-ac-r3-w1-"));
            const cjkSpaceDir = path.join(outerTmp, "测试 空格 目录");
            mkdirSync(cjkSpaceDir, { recursive: true });
            const sandboxStop = path.join(cjkSpaceDir, "stop-bili-proxy.ps1");
            const sandboxLaunch = path.join(cjkSpaceDir, "launch-antigravity.ps1");
            const fakeEntryJs = path.join(cjkSpaceDir, "billion-context-patched", "dist", "index.js");
            mkdirSync(path.dirname(fakeEntryJs), { recursive: true });
            writeFileSync(fakeEntryJs, "// stub\n", "utf8");
            copySandboxCommon(cjkSpaceDir);
            copyFileSync(STOP_PS1, sandboxStop);
            copyFileSync(LAUNCH_PS1, sandboxLaunch);

            const stateFile = path.join(cjkSpaceDir, "alive.flag");
            const killedLog = path.join(cjkSpaceDir, "killed.log");
            const cfgPath = path.join(cjkSpaceDir, "bili-antigravity.json");
            const pidFile = path.join(cjkSpaceDir, "bili-proxy.pid");

            let oldShutdownCalls = 0;
            const oldSrv = await startMockLoopbackServer((req, res) => {
                if (req.method === "POST" && req.url === "/__bili/shutdown") {
                    oldShutdownCalls++;
                    writeFileSync(stateFile, "0", "utf8");
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(JSON.stringify({ ok: true }));
                    return;
                }
                res.writeHead(404);
                res.end();
            });
            // Reserve a distinct port P2 and close it so nothing listens on the newly configured port P2.
            const closedNewSrv = await startMockLoopbackServer((_req, res) => {
                res.writeHead(404);
                res.end();
            });
            const newPortP2 = closedNewSrv.port;
            await closedNewSrv.close();

            try {
                writeFileSync(cfgPath, JSON.stringify({ host: "127.0.0.1", port: newPortP2 }, null, 2) + "\n", "utf8");

                // Part A: Old proxy listens on P1 (without --port in cmdline), config already updated to P2.
                // stop-bili-proxy.ps1 discovers P1 via Get-NetTCPConnection -OwningProcess and gracefully drains fast.
                writeFileSync(stateFile, "1", "utf8");
                writeFileSync(pidFile, "99801\n", "utf8");
                const stopSocketProbeScript = `
$global:MockStateFile = ${psQuote(stateFile)}
$global:MockKilledLog = ${psQuote(killedLog)}
function Get-Process {
    [CmdletBinding()]
    param([int[]]$Id, [string[]]$Name)
    if ((Get-Content $global:MockStateFile -Raw).Trim() -eq '1' -and ($Id -contains 99801)) {
        return @([PSCustomObject]@{ Id = 99801; ProcessName = 'node' })
    }
    return @()
}
function Get-CimInstance {
    [CmdletBinding()]
    param([Parameter(Position=0)][string]$ClassName, [string]$Filter)
    if ((Get-Content $global:MockStateFile -Raw).Trim() -eq '1') {
        return @([PSCustomObject]@{ ProcessId = 99801; CommandLine = 'node "${fakeEntryJs}" start' })
    }
    return @()
}
function Get-NetTCPConnection {
    [CmdletBinding()]
    param([string]$LocalAddress, [int]$LocalPort, [string]$State, [int]$OwningProcess)
    if ((Get-Content $global:MockStateFile -Raw).Trim() -ne '1') { return @() }
    if ($PSBoundParameters.ContainsKey('OwningProcess')) {
        if ($OwningProcess -eq 99801) {
            return @([PSCustomObject]@{ LocalAddress = '127.0.0.1'; LocalPort = ${oldSrv.port}; OwningProcess = 99801 })
        }
        return @()
    }
    if ($LocalAddress -eq '127.0.0.1' -and $LocalPort -eq ${oldSrv.port}) {
        return @([PSCustomObject]@{ LocalAddress = '127.0.0.1'; LocalPort = ${oldSrv.port}; OwningProcess = 99801 })
    }
    return @()
}
function Stop-Process {
    [CmdletBinding()]
    param([int[]]$Id, [switch]$Force)
    Add-Content -Path $global:MockKilledLog -Value ($Id -join ',')
}

& ${psQuote(sandboxStop)} -GracefulTimeoutMs 15000
`;
                const tA = Date.now();
                const resA = await runPsInlineAsync(exe, stopSocketProbeScript, { cwd: cjkSpaceDir });
                const elapsedA = Date.now() - tA;
                assert.equal(resA.status, 0, resA.stderr || resA.stdout);
                assert.equal(oldShutdownCalls, 1, "stop-bili-proxy.ps1 must POST /__bili/shutdown to old listening port P1");
                assert.ok(elapsedA < 10_000, `must exit gracefully without waiting 15s timeout (elapsed=${elapsedA}ms)`);
                assert.equal(existsSync(killedLog), false, "graceful drain on old port P1 must not call Stop-Process -Force");
                assert.equal(existsSync(pidFile), false, "PID file must be cleaned up after graceful stop");
                assert.match(resA.stdout, /\[OK\]/);

                // Part B: CommandLine --port P1 fallback (when -OwningProcess is unsupported) + launch-antigravity.ps1 Stop-ProxyClean
                // invoking stop-bili-proxy.ps1 from a CJK + space path with config updated to P2.
                oldShutdownCalls = 0;
                writeFileSync(stateFile, "1", "utf8");
                writeFileSync(pidFile, "99802\n", "utf8");
                const launchCleanScript = `
$ErrorActionPreference = 'Stop'
${psLoadFunctions([COMMON_PS1, sandboxLaunch], ["Invoke-DirectLoopbackRequest", "Fail-Exit", "Test-IsBiliCommandLine", "Get-PidFromFile", "Test-IsBiliNodeProcess", "Test-ProxyHealthy", "Test-HasResidualProxy", "Stop-ProxyClean"])}

$Gui = $false
$EntryJs = ${psQuote(fakeEntryJs)}
$StopScript = ${psQuote(sandboxStop)}
$PidFile = ${psQuote(pidFile)}
$Port = ${newPortP2}
$ExplicitPort = $false
$HealthUrl = "http://127.0.0.1:${newPortP2}/__bili/health"
$global:MockStateFile = ${psQuote(stateFile)}
$global:MockKilledLog = ${psQuote(killedLog)}

function Get-Process {
    [CmdletBinding()]
    param([int[]]$Id, [string[]]$Name)
    if ((Get-Content $global:MockStateFile -Raw).Trim() -eq '1' -and ($Id -contains 99802)) {
        return @([PSCustomObject]@{ Id = 99802; ProcessName = 'node' })
    }
    return @()
}
function Get-CimInstance {
    [CmdletBinding()]
    param([Parameter(Position=0)][string]$ClassName, [string]$Filter)
    if ((Get-Content $global:MockStateFile -Raw).Trim() -eq '1') {
        return @([PSCustomObject]@{ ProcessId = 99802; CommandLine = 'node "${fakeEntryJs}" start --port ${oldSrv.port} --config "${cfgPath}"' })
    }
    return @()
}
function Get-NetTCPConnection {
    [CmdletBinding()]
    param([string]$LocalAddress, [int]$LocalPort, [string]$State)
    if ((Get-Content $global:MockStateFile -Raw).Trim() -eq '1' -and $LocalAddress -eq '127.0.0.1' -and $LocalPort -eq ${oldSrv.port}) {
        return @([PSCustomObject]@{ OwningProcess = 99802 })
    }
    $errRec = New-Object System.Management.Automation.ErrorRecord([System.Exception]::new('No matching MSFT_NetTCPConnection objects found'), 'CmdletizationQuery_NotFound,Get-NetTCPConnection', [System.Management.Automation.ErrorCategory]::ObjectNotFound, $null)
    $PSCmdlet.ThrowTerminatingError($errRec)
}
function Stop-Process {
    [CmdletBinding()]
    param([int[]]$Id, [switch]$Force)
    Add-Content -Path $global:MockKilledLog -Value ($Id -join ',')
}

Stop-ProxyClean
Write-Output 'CLEAN_STOP_OK'
`;
                const tB = Date.now();
                const resB = await runPsInlineAsync(exe, launchCleanScript, { cwd: cjkSpaceDir });
                const elapsedB = Date.now() - tB;
                assert.equal(resB.status, 0, resB.stderr || resB.stdout);
                assert.match(resB.stdout, /CLEAN_STOP_OK/);
                assert.equal(oldShutdownCalls, 1, "launch-antigravity.ps1 Stop-ProxyClean must gracefully hit old port P1 via --port fallback");
                assert.ok(elapsedB < 10_000, `Stop-ProxyClean must complete fast without 15s hang (elapsed=${elapsedB}ms)`);
                assert.equal(existsSync(killedLog), false, "Stop-ProxyClean must not force-kill when graceful shutdown on P1 succeeds");
                assert.equal(existsSync(pidFile), false, "PID file must be removed after Stop-ProxyClean");

                // Part C: IPv6 ::1 listener endpoint formatting helper produces bracketed [::1] candidate
                const ipv6HelperScript = `
$ErrorActionPreference = 'Stop'
${psLoadFunctions([COMMON_PS1, sandboxStop], ["ConvertTo-LoopbackUrlHost", "Get-BiliShutdownCandidates"])}

function Get-CimInstance { [CmdletBinding()] param([Parameter(Position=0)][string]$ClassName, [string]$Filter) return @() }
function Get-NetTCPConnection {
    [CmdletBinding()]
    param([string]$LocalAddress, [int]$LocalPort, [string]$State, [int]$OwningProcess)
    if ($OwningProcess -eq 99803) {
        return @([PSCustomObject]@{ LocalAddress = '::1'; LocalPort = 18791; OwningProcess = 99803 })
    }
    return @()
}

$eps = @(Get-BiliShutdownCandidates -ProxyPids @(99803) -DefaultUrlHost '127.0.0.1' -DefaultPort 18792)
$eps | ConvertTo-Json -Compress
`;
                const resC = await runPsInlineAsync(exe, ipv6HelperScript, { cwd: cjkSpaceDir });
                assert.equal(resC.status, 0, resC.stderr || resC.stdout);
                const parsedEps = JSON.parse(resC.stdout.trim()) as Array<{ UrlHost: string; Port: number; Source: string }>;
                assert.equal(parsedEps.length, 2);
                assert.deepEqual(
                    { UrlHost: parsedEps[0]!.UrlHost, Port: parsedEps[0]!.Port, Source: parsedEps[0]!.Source },
                    { UrlHost: "[::1]", Port: 18791, Source: "live" },
                    "IPv6 loopback live listener must be bracketed and prioritized before config port",
                );
                assert.deepEqual(
                    { UrlHost: parsedEps[1]!.UrlHost, Port: parsedEps[1]!.Port, Source: parsedEps[1]!.Source },
                    { UrlHost: "127.0.0.1", Port: 18792, Source: "config" },
                );

                // Part D: Real Get-NetTCPConnection ObjectNotFound on ::1 must NOT override
                // non-matching OwningProcess on 127.0.0.1 during CLI --port ownership probe.
                const foreignOwnerScript = `
$ErrorActionPreference = 'Stop'
${psLoadFunctions([COMMON_PS1, sandboxStop], ["ConvertTo-LoopbackUrlHost", "Get-BiliShutdownCandidates"])}

function Get-CimInstance {
    [CmdletBinding()]
    param([Parameter(Position=0)][string]$ClassName, [string]$Filter)
    return @([PSCustomObject]@{ ProcessId = 99804; CommandLine = 'node "${fakeEntryJs}" start --port 18795' })
}
function Get-NetTCPConnection {
    [CmdletBinding()]
    param([string]$LocalAddress, [int]$LocalPort, [string]$State, [int]$OwningProcess)
    if ($LocalAddress -eq '127.0.0.1' -and $LocalPort -eq 18795) {
        return @([PSCustomObject]@{ LocalAddress = '127.0.0.1'; LocalPort = 18795; OwningProcess = 77777 })
    }
    $errRec = New-Object System.Management.Automation.ErrorRecord([System.Exception]::new('No matching MSFT_NetTCPConnection objects found'), 'CmdletizationQuery_NotFound,Get-NetTCPConnection', [System.Management.Automation.ErrorCategory]::ObjectNotFound, $null)
    $PSCmdlet.ThrowTerminatingError($errRec)
}

$eps = @(Get-BiliShutdownCandidates -ProxyPids @(99804) -DefaultUrlHost '127.0.0.1' -DefaultPort 18796)
$eps | ConvertTo-Json -Compress
`;
                const resD = await runPsInlineAsync(exe, foreignOwnerScript, { cwd: cjkSpaceDir });
                assert.equal(resD.status, 0, resD.stderr || resD.stdout);
                const parsedRawD = JSON.parse(resD.stdout.trim()) as
                    | Array<{ UrlHost: string; Port: number; Source: string }>
                    | { UrlHost: string; Port: number; Source: string };
                const parsedEpsD = Array.isArray(parsedRawD) ? parsedRawD : [parsedRawD];
                assert.equal(
                    parsedEpsD.some((e) => e.Port === 18795),
                    false,
                    "CLI --port owned by another PID must NOT be added as shutdown candidate when ::1 throws ObjectNotFound",
                );
                assert.deepEqual(
                    { UrlHost: parsedEpsD[0]!.UrlHost, Port: parsedEpsD[0]!.Port, Source: parsedEpsD[0]!.Source },
                    { UrlHost: "127.0.0.1", Port: 18796, Source: "config" },
                );
            } finally {
                await oldSrv.close();
                rmSync(outerTmp, { recursive: true, force: true });
            }
        });
    }
});

test("AC-JOB-DETACH: launch-antigravity.ps1 breaks out of a KILL_ON_JOB_CLOSE Job Object so proxy survives parent exit", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    for (const exe of shells) {
        await t.test(exe, async () => {
            const outerTmp = mkdtempSync(path.join(os.tmpdir(), "bili-ac-job-detach-"));
            const cjkSpaceDir = path.join(outerTmp, "测试 脱管 目录");
            mkdirSync(cjkSpaceDir, { recursive: true });
            const sandboxLaunch = path.join(cjkSpaceDir, "launch-antigravity.ps1");
            const sandboxStop = path.join(cjkSpaceDir, "stop-bili-proxy.ps1");
            const fakeEntryJs = path.join(cjkSpaceDir, "billion-context-patched", "dist", "index.js");
            const cfgPath = path.join(cjkSpaceDir, "bili-antigravity.json");
            const pidFile = path.join(cjkSpaceDir, "bili-proxy.pid");
            const stateJsonFile = path.join(cjkSpaceDir, "mock-proxy-state.json");

            mkdirSync(path.dirname(fakeEntryJs), { recursive: true });
            copySandboxCommon(cjkSpaceDir);
            copyFileSync(LAUNCH_PS1, sandboxLaunch);
            writeFileSync(
                sandboxStop,
                "Write-Error 'TRIPWIRE: unexpected Stop-ProxyClean in isolated AC-JOB-DETACH sandbox'; exit 99\n",
                "utf8",
            );

            const freeSrv = await startMockLoopbackServer((_req, res) => {
                res.writeHead(404);
                res.end();
            });
            const port = freeSrv.port;
            await freeSrv.close();

            const detachProbeFile = path.join(cjkSpaceDir, "detach-probe.txt");
            const sandboxRunnerPath = path.join(cjkSpaceDir, "run-sandbox-launch.ps1");
            let proxyPid: number | null = null;
            try {
                writeFileSync(cfgPath, JSON.stringify({ host: "127.0.0.1", port }, null, 2) + "\n", "utf8");
                writeFileSync(
                    fakeEntryJs,
                    [
                        'const http = require("node:http");',
                        'const fs = require("node:fs");',
                        `const stateFile = ${JSON.stringify(stateJsonFile)};`,
                        "const srv = http.createServer((req, res) => {",
                        '  if (req.url === "/__bili/health") {',
                        '    res.writeHead(200, { "content-type": "application/json" });',
                        "    res.end(JSON.stringify({ ok: true, pid: process.pid }));",
                        "    return;",
                        "  }",
                        "  res.writeHead(404);",
                        "  res.end();",
                        "});",
                        `srv.listen(${port}, "127.0.0.1", () => {`,
                        "  fs.writeFileSync(stateFile, JSON.stringify({",
                        "    pid: process.pid,",
                        "    acp: process.env.ACP_AUTO_UPDATE ?? null,",
                        "    bili: process.env.BILI_AUTO_UPDATE ?? null,",
                        "  }));",
                        "});",
                        "const keepAlive = setTimeout(() => { try { srv.close(); } catch {} process.exit(0); }, 30000);",
                        'process.on("SIGTERM", () => { clearTimeout(keepAlive); try { srv.close(); } catch {} process.exit(0); });',
                    ].join("\n") + "\n",
                    "utf8",
                );

                // 1. Verify Test-ShouldLaunchDetached env overrides
                const probeScript = `
$ErrorActionPreference = 'Stop'
$tokens = $null; $errs = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile(${psQuote(sandboxLaunch)}, [ref]$tokens, [ref]$errs)
foreach ($fn in $ast.FindAll({
    param($n)
    $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
    $n.Name -eq 'Test-ShouldLaunchDetached'
}, $true)) { Invoke-Expression $fn.Extent.Text }

$env:BILI_FORCE_DETACHED_LAUNCH = '1'
$force1 = Test-ShouldLaunchDetached
$env:BILI_FORCE_DETACHED_LAUNCH = '0'
$force0 = Test-ShouldLaunchDetached
Remove-Item Env:BILI_FORCE_DETACHED_LAUNCH -ErrorAction SilentlyContinue
Write-Output "FORCE1=$force1 FORCE0=$force0"
`;
                const probeRes = await runPsInlineAsync(exe, probeScript, { cwd: cjkSpaceDir });
                assert.equal(probeRes.status, 0, probeRes.stderr || probeRes.stdout);
                assert.match(probeRes.stdout, /FORCE1=True FORCE0=False/);

                // 2. Run isolated launch-antigravity.ps1 wrapper inside an explicit 0x2000
                //    (KILL_ON_JOB_CLOSE, NO BREAKAWAY_OK) Job Object, wait for exit, then CloseHandle(hJob).
                const exePathRes = await runPsInlineAsync(exe, "Write-Output (Get-Process -Id $PID).Path", {
                    cwd: cjkSpaceDir,
                });
                assert.equal(exePathRes.status, 0, exePathRes.stderr || exePathRes.stdout);
                const psExePath = exePathRes.stdout.trim().split(/\r?\n/).pop()!;
                assert.ok(psExePath && existsSync(psExePath), `Expected PowerShell executable path: ${psExePath}`);

                const runnerBody = `
$ErrorActionPreference = 'Stop'
function Get-CimInstance { [CmdletBinding()] param([Parameter(Position=0)][string]$ClassName, [string]$Filter) return @() }
function Get-NetTCPConnection { [CmdletBinding()] param([string]$LocalAddress, [int]$LocalPort, [string]$State, [int]$OwningProcess) return @() }
$t=$null;$e=$null;$a=[System.Management.Automation.Language.Parser]::ParseFile(${psQuote(sandboxLaunch)},[ref]$t,[ref]$e)
foreach($f in $a.FindAll({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-ShouldLaunchDetached'},$true)){Invoke-Expression $f.Extent.Text}
[System.IO.File]::WriteAllText(${psQuote(detachProbeFile)}, [string](Test-ShouldLaunchDetached))
& ${psQuote(sandboxLaunch)} -ProxyOnly
exit $LASTEXITCODE
`;
                writeFileSync(sandboxRunnerPath, `\uFEFF${runnerBody}`, "utf8");
                const jobCmdLine = `"${psExePath}" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${sandboxRunnerPath}"`;

                const jobHarness = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class BiliTestJobHarness {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool SetInformationJobObject(IntPtr hJob, int JobObjectInfoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CreateProcessW(
        string lpApplicationName,
        string lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFOW lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr hObject);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFOW {
        public uint cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public uint dwX, dwY, dwXSize, dwYSize;
        public uint dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct IO_COUNTERS { public ulong a, b, c, d, e, f; }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    public static uint RunInKillOnCloseJob(string appPath, string cmdLine, string cwd) {
        IntPtr hJob = CreateJobObjectW(IntPtr.Zero, null);
        if (hJob == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        IntPtr infoPtr = IntPtr.Zero;
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
        try {
            var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE ONLY
            int sz = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            infoPtr = Marshal.AllocHGlobal(sz);
            Marshal.StructureToPtr(info, infoPtr, false);
            if (!SetInformationJobObject(hJob, 9, infoPtr, (uint)sz)) {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }

            var si = new STARTUPINFOW();
            si.cb = (uint)Marshal.SizeOf(typeof(STARTUPINFOW));
            uint flags = 0x00000004 | 0x08000000; // CREATE_SUSPENDED | CREATE_NO_WINDOW
            if (!CreateProcessW(appPath, cmdLine, IntPtr.Zero, IntPtr.Zero, false, flags, IntPtr.Zero, cwd, ref si, out pi)) {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            if (!AssignProcessToJobObject(hJob, pi.hProcess)) {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            if (ResumeThread(pi.hThread) == 0xFFFFFFFF) {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            uint waitRc = WaitForSingleObject(pi.hProcess, 25000);
            if (waitRc != 0) throw new Exception("WaitForSingleObject returned " + waitRc);
            uint ec = 999;
            if (!GetExitCodeProcess(pi.hProcess, out ec)) {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            return ec;
        } finally {
            if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
            if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
            if (infoPtr != IntPtr.Zero) Marshal.FreeHGlobal(infoPtr);
            // Triggers JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE on every process still in hJob
            CloseHandle(hJob);
        }
    }
}
'@

$launchEc = [BiliTestJobHarness]::RunInKillOnCloseJob(${psQuote(psExePath)}, ${psQuote(jobCmdLine)}, ${psQuote(cjkSpaceDir)})
Write-Output "LAUNCH_EC=$launchEc"
if ($launchEc -ne 0) { exit $launchEc }
`;
                const res = await runPsInlineAsync(exe, jobHarness, {
                    cwd: cjkSpaceDir,
                    timeoutMs: 30_000,
                });
                assert.equal(res.status, 0, res.stderr || res.stdout);
                assert.match(res.stdout, /LAUNCH_EC=0/);
                assert.equal(
                    readFileSync(detachProbeFile, "utf8").trim(),
                    "True",
                    "Test-ShouldLaunchDetached must detect 0x2000 KILL_ON_JOB_CLOSE job",
                );

                // Give Windows a short beat after CloseHandle(hJob) to verify survival
                await new Promise((r) => setTimeout(r, 250));

                assert.ok(existsSync(pidFile), "bili-proxy.pid must exist after launch");
                proxyPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
                assert.ok(Number.isInteger(proxyPid) && proxyPid > 0, `Invalid PID in bili-proxy.pid: ${proxyPid}`);

                let survived = false;
                try {
                    process.kill(proxyPid, 0);
                    survived = true;
                } catch {
                    survived = false;
                }
                assert.equal(survived, true, `Detached proxy PID=${proxyPid} must survive CloseHandle(hJob)`);

                const healthResp = await fetch(`http://127.0.0.1:${port}/__bili/health`);
                assert.equal(healthResp.status, 200, "Survived proxy must answer /__bili/health with 200");
                const healthJson = (await healthResp.json()) as { ok: boolean; pid: number };
                assert.equal(healthJson.ok, true);
                assert.equal(healthJson.pid, proxyPid);

                assert.ok(existsSync(stateJsonFile), "Mock proxy state JSON must exist");
                const state = JSON.parse(readFileSync(stateJsonFile, "utf8")) as {
                    pid: number;
                    acp: string | null;
                    bili: string | null;
                };
                assert.equal(state.pid, proxyPid);
                assert.equal(state.acp, "0", "Detached proxy must receive ACP_AUTO_UPDATE=0");
                assert.equal(state.bili, "0", "Detached proxy must receive BILI_AUTO_UPDATE=0");
            } finally {
                if (proxyPid === null && existsSync(pidFile)) {
                    const parsed = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
                    if (Number.isInteger(parsed) && parsed > 0) proxyPid = parsed;
                }
                if (proxyPid !== null) {
                    try { process.kill(proxyPid, "SIGKILL"); } catch { /* already dead */ }
                    const deadline = Date.now() + 2_000;
                    while (Date.now() < deadline) {
                        try {
                            process.kill(proxyPid, 0);
                            await new Promise((r) => setTimeout(r, 30));
                        } catch {
                            break;
                        }
                    }
                }
                rmSync(outerTmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
            }
        });

        await t.test("nested Job Object (inner LimitFlags=0 inside outer 0x2000 KILL_ON_JOB_CLOSE) still triggers detached launch and proxy survives closing both jobs", async () => {
            const outerTmp = mkdtempSync(path.join(os.tmpdir(), "bili-nested-job-"));
            const cjkSpaceDir = path.join(outerTmp, "嵌套 Job 目录");
            mkdirSync(cjkSpaceDir, { recursive: true });
            const freeSrv = await startMockLoopbackServer((_req, res) => {
                res.writeHead(404);
                res.end();
            });
            const port = freeSrv.port;
            await freeSrv.close();
            const stateDir = path.join(cjkSpaceDir, "state");
            mkdirSync(stateDir, { recursive: true });
            const pidFile = path.join(cjkSpaceDir, "bili-proxy.pid");
            const innerFlagsFile = path.join(cjkSpaceDir, "inner-flags.txt");
            const detachProbeFile = path.join(cjkSpaceDir, "nested-detach.txt");
            const mockDistDir = path.join(cjkSpaceDir, "billion-context-patched", "dist");
            mkdirSync(mockDistDir, { recursive: true });
            const mockEntry = path.join(mockDistDir, "index.js");
            const proxyReadyFile = path.join(cjkSpaceDir, "proxy-ready.txt");
            writeFileSync(
                mockEntry,
                `const http = require("node:http");
const fs = require("node:fs");
const srv = http.createServer((req, res) => {
  if (req.url === "/__bili/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, pid: process.pid }));
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(${port}, "127.0.0.1", () => {
  fs.writeFileSync(${JSON.stringify(proxyReadyFile)}, String(process.pid), "utf8");
});
setInterval(() => {}, 60000);
`,
                "utf8",
            );
            writeFileSync(
                path.join(cjkSpaceDir, "bili-antigravity.json"),
                JSON.stringify({ port, upstream: "https://example.invalid" }),
                "utf8",
            );
            copySandboxCommon(cjkSpaceDir);
            copyFileSync(LAUNCH_PS1, path.join(cjkSpaceDir, "launch-antigravity.ps1"));
            const launchedScript = path.join(cjkSpaceDir, "launch-antigravity.ps1");

            let proxyPid: number | null = null;
            try {
                const exePathRes = await runPsInlineAsync(exe, "Write-Output (Get-Process -Id $PID).Path", {
                    cwd: cjkSpaceDir,
                });
                assert.equal(exePathRes.status, 0, exePathRes.stderr || exePathRes.stdout);
                const psExePath = exePathRes.stdout.trim().split(/\r?\n/).pop()!;
                assert.ok(psExePath && existsSync(psExePath));

                const sandboxRunnerPath = path.join(cjkSpaceDir, "nested-runner.ps1");
                const runnerBody = `
$ErrorActionPreference = 'Stop'
$env:XDG_STATE_HOME = ${psQuote(stateDir)}
function Get-CimInstance { [CmdletBinding()] param([Parameter(Position=0)][string]$ClassName, [string]$Filter) return @() }
function Get-NetTCPConnection { [CmdletBinding()] param([string]$LocalAddress, [int]$LocalPort, [string]$State, [int]$OwningProcess) return @() }
$t=$null;$e=$null;$a=[System.Management.Automation.Language.Parser]::ParseFile(${psQuote(launchedScript)},[ref]$t,[ref]$e)
foreach($f in $a.FindAll({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-ShouldLaunchDetached'},$true)){Invoke-Expression $f.Extent.Text}
$detached = Test-ShouldLaunchDetached
[System.IO.File]::WriteAllText(${psQuote(innerFlagsFile)}, [string]([BiliJobProbe]::QueryJobFlags()))
[System.IO.File]::WriteAllText(${psQuote(detachProbeFile)}, [string]$detached)
& ${psQuote(launchedScript)} -ProxyOnly -Port ${port}
exit $LASTEXITCODE
`;
                writeFileSync(sandboxRunnerPath, `\uFEFF${runnerBody}`, "utf8");
                const innerCmdLine = `"${psExePath}" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${sandboxRunnerPath}"`;

                const nestedHarness = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class BiliNestedJobHarness {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CreateProcessW(
        string lpApplicationName, string lpCommandLine,
        IntPtr lpProcessAttributes, IntPtr lpThreadAttributes,
        bool bInheritHandles, uint dwCreationFlags,
        IntPtr lpEnvironment, string lpCurrentDirectory,
        ref STARTUPINFOW lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr hObject);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFOW {
        public uint cb;
        public string lpReserved, lpDesktop, lpTitle;
        public uint dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION {
        public IntPtr hProcess, hThread;
        public uint dwProcessId, dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct IO_COUNTERS { public ulong a, b, c, d, e, f; }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    public static void SetFlags(IntPtr hJob, uint flags) {
        var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        info.BasicLimitInformation.LimitFlags = flags;
        int sz = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        IntPtr p = Marshal.AllocHGlobal(sz);
        try {
            Marshal.StructureToPtr(info, p, false);
            if (!SetInformationJobObject(hJob, 9, p, (uint)sz)) throw new Win32Exception(Marshal.GetLastWin32Error());
        } finally {
            Marshal.FreeHGlobal(p);
        }
    }

    public static uint RunInOuterJob(string childApp, string childCmdLine, string cwd) {
        IntPtr hOuter = CreateJobObjectW(IntPtr.Zero, null);
        if (hOuter == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
        try {
            SetFlags(hOuter, 0x2000); // outer KILL_ON_JOB_CLOSE
            var si = new STARTUPINFOW();
            si.cb = (uint)Marshal.SizeOf(typeof(STARTUPINFOW));
            uint flags = 0x00000004 | 0x08000000;
            if (!CreateProcessW(childApp, childCmdLine, IntPtr.Zero, IntPtr.Zero, false, flags, IntPtr.Zero, cwd, ref si, out pi))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            if (!AssignProcessToJobObject(hOuter, pi.hProcess)) throw new Win32Exception(Marshal.GetLastWin32Error());
            if (ResumeThread(pi.hThread) == 0xFFFFFFFF) throw new Win32Exception(Marshal.GetLastWin32Error());
            uint waitRc = WaitForSingleObject(pi.hProcess, 30000);
            if (waitRc != 0) throw new Exception("WaitForSingleObject returned " + waitRc);
            uint ec = 999;
            if (!GetExitCodeProcess(pi.hProcess, out ec)) throw new Win32Exception(Marshal.GetLastWin32Error());
            return ec;
        } finally {
            if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
            if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
            CloseHandle(hOuter);
        }
    }

    public static uint RunInInnerZeroJob(string childApp, string childCmdLine, string cwd) {
        IntPtr hInner = CreateJobObjectW(IntPtr.Zero, null);
        if (hInner == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
        try {
            SetFlags(hInner, 0x0); // inner masks outer 0x2000 when queried from child!
            var si = new STARTUPINFOW();
            si.cb = (uint)Marshal.SizeOf(typeof(STARTUPINFOW));
            uint flags = 0x00000004 | 0x08000000;
            if (!CreateProcessW(childApp, childCmdLine, IntPtr.Zero, IntPtr.Zero, false, flags, IntPtr.Zero, cwd, ref si, out pi))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            if (!AssignProcessToJobObject(hInner, pi.hProcess)) throw new Win32Exception(Marshal.GetLastWin32Error());
            if (ResumeThread(pi.hThread) == 0xFFFFFFFF) throw new Win32Exception(Marshal.GetLastWin32Error());
            uint waitRc = WaitForSingleObject(pi.hProcess, 25000);
            if (waitRc != 0) throw new Exception("WaitForSingleObject inner returned " + waitRc);
            uint ec = 999;
            if (!GetExitCodeProcess(pi.hProcess, out ec)) throw new Win32Exception(Marshal.GetLastWin32Error());
            return ec;
        } finally {
            if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
            if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
            CloseHandle(hInner);
        }
    }
}
'@
`;
                const typeCs = nestedHarness.split("@'")[1]!.split("'@")[0]!;
                writeFileSync(path.join(cjkSpaceDir, "nested-type.cs"), typeCs, "utf8");
                const stage1ScriptPath = path.join(cjkSpaceDir, "stage1.ps1");
                writeFileSync(
                    stage1ScriptPath,
                    `Add-Type -Path ${psQuote(path.join(cjkSpaceDir, "nested-type.cs"))}\n$ec = [BiliNestedJobHarness]::RunInInnerZeroJob(${psQuote(psExePath)}, ${psQuote(innerCmdLine)}, ${psQuote(cjkSpaceDir)})\nexit $ec\n`,
                    "utf8",
                );
                const stage1CmdLine = `"${psExePath}" -NoProfile -ExecutionPolicy Bypass -File "${stage1ScriptPath}"`;
                const outerScript = `
$ErrorActionPreference = 'Stop'
Add-Type -Path ${psQuote(path.join(cjkSpaceDir, "nested-type.cs"))}
$ec = [BiliNestedJobHarness]::RunInOuterJob(${psQuote(psExePath)}, ${psQuote(stage1CmdLine)}, ${psQuote(cjkSpaceDir)})
Write-Output "NESTED_EC=$ec"
if ($ec -ne 0) { exit $ec }
`;
                const res = await runPsInlineAsync(exe, outerScript, { cwd: cjkSpaceDir, timeoutMs: 35_000 });
                assert.equal(res.status, 0, res.stderr || res.stdout);
                assert.match(res.stdout, /NESTED_EC=0/);
                assert.equal(readFileSync(innerFlagsFile, "utf8").trim(), "0", "inner job must report LimitFlags=0 masking outer 0x2000");
                assert.equal(readFileSync(detachProbeFile, "utf8").trim(), "True", "Test-ShouldLaunchDetached must return True under masked nested job");

                proxyPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
                assert.ok(Number.isInteger(proxyPid) && proxyPid > 0);
                const healthResp = await fetch(`http://127.0.0.1:${port}/__bili/health`);
                assert.equal(healthResp.status, 200, "Detached proxy launched from nested job must survive closing both jobs");
            } finally {
                if (proxyPid === null) {
                    for (const f of [pidFile, proxyReadyFile]) {
                        if (existsSync(f)) {
                            const parsed = Number.parseInt(readFileSync(f, "utf8").trim(), 10);
                            if (Number.isInteger(parsed) && parsed > 0) {
                                proxyPid = parsed;
                                break;
                            }
                        }
                    }
                }
                if (proxyPid !== null) {
                    try { process.kill(proxyPid, "SIGKILL"); } catch { /* already dead */ }
                    const deadline = Date.now() + 2_000;
                    while (Date.now() < deadline) {
                        try {
                            process.kill(proxyPid, 0);
                            await new Promise((r) => setTimeout(r, 30));
                        } catch {
                            break;
                        }
                    }
                }
                rmSync(outerTmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
            }
        });
    }
});

test("launch-antigravity.ps1 -ReloadConfig hot-reloads without shutdown and -RestartProxy waits for inFlight==0 unless -ForceRestart", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    let reloadMode: "ok" | "restartReq" | "bad" | "unhealthy" = "ok";
    let reloadCalls = 0;
    let statusCalls = 0;
    let statusQueue: Array<number | "unavailable" | "missing"> = [];
    let staticInFlight = 0;

    const srv = await startMockLoopbackServer((req, res) => {
        if (req.url === "/__bili/health") {
            if (reloadMode === "unhealthy") { res.writeHead(503); res.end(); return; }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, configRestartRequired: false }));
            return;
        }
        if (req.url === "/__bili/status") {
            statusCalls++;
            const val = statusQueue.length > 0 ? statusQueue.shift()! : staticInFlight;
            if (val === "unavailable") { res.writeHead(503); res.end(); return; }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(val === "missing" ? { ok: true } : { inFlight: val }));
            return;
        }
        if (req.url === "/__bili/config/reload" && req.method === "POST") {
            reloadCalls++;
            req.resume();
            req.once("end", () => {
                if (reloadMode === "bad") {
                    res.writeHead(400, { "content-type": "application/json" });
                    res.end(JSON.stringify({ ok: false, error: "invalid json" }));
                    return;
                }
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    ok: true,
                    count: 1,
                    configRestartRequired: reloadMode === "restartReq",
                    lastConfigReloadedAt: Date.now(),
                }));
            });
            return;
        }
        res.writeHead(404);
        res.end();
    });

    try {
        for (const exe of shells) {
            await t.test(exe, async () => {
                const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-launch-reload-gate-"));
                const fakeEntryJs = path.join(tmpDir, "billion-context-patched", "dist", "index.js");
                const fakeConfig = path.join(tmpDir, "bili-antigravity.json");
                const sandboxLaunch = path.join(tmpDir, "launch-antigravity.ps1");
                const sandboxStop = path.join(tmpDir, "stop-bili-proxy.ps1");
                const tripwireFile = path.join(tmpDir, "stop-tripwire.txt");

                try {
                    mkdirSync(path.dirname(fakeEntryJs), { recursive: true });
                    writeFileSync(fakeEntryJs, "// stub\n", "utf8");
                    writeFileSync(fakeConfig, "{}\n", "utf8");
                    copySandboxCommon(tmpDir);
                    copyFileSync(LAUNCH_PS1, sandboxLaunch);
                    writeFileSync(
                        sandboxStop,
                        `[System.IO.File]::WriteAllText(${psQuote(tripwireFile)}, 'STOP_CALLED', [System.Text.UTF8Encoding]::new($false))\nexit 99\n`,
                        "utf8",
                    );

                    // 1. -ProxyOnly -ReloadConfig (ok, configRestartRequired: false)
                    reloadMode = "ok";
                    reloadCalls = 0;
                    const r1 = await runPsFileAsync(exe, sandboxLaunch, ["-ProxyOnly", "-ReloadConfig", "-Port", String(srv.port)], { cwd: tmpDir });
                    assert.equal(r1.status, 0, r1.stderr || r1.stdout);
                    assert.equal(reloadCalls, 1);
                    assert.equal(existsSync(tripwireFile), false, "zero-downtime reload must not invoke stop-bili-proxy.ps1");
                    assert.match(r1.stdout, /零中断热重载完成/);

                    // 2. -ProxyOnly -ReloadConfig (configRestartRequired: true)
                    reloadMode = "restartReq";
                    reloadCalls = 0;
                    const r2 = await runPsFileAsync(exe, sandboxLaunch, ["-ProxyOnly", "-ReloadConfig", "-Port", String(srv.port)], { cwd: tmpDir });
                    assert.equal(r2.status, 0, r2.stderr || r2.stdout);
                    assert.equal(reloadCalls, 1);
                    assert.equal(existsSync(tripwireFile), false);
                    assert.match(r2.stdout, /configRestartRequired=true/);

                    // 3. -ProxyOnly -ReloadConfig (400 error)
                    reloadMode = "bad";
                    reloadCalls = 0;
                    const r3 = await runPsFileAsync(exe, sandboxLaunch, ["-ProxyOnly", "-ReloadConfig", "-Port", String(srv.port)], { cwd: tmpDir });
                    assert.notEqual(r3.status, 0);
                    assert.equal(reloadCalls, 1);
                    assert.equal(existsSync(tripwireFile), false);
                    assert.match(r3.stdout + r3.stderr, /invalid json/);

                    // The configured address is not serving the existing proxy. Neither
                    // reload nor dashboard auto-start may stop that other instance.
                    reloadMode = "unhealthy";
                    reloadCalls = 0;
                    writeFileSync(fakeConfig, JSON.stringify({ host: "127.0.0.1", port: srv.port }), "utf8");
                    for (const flags of ["-ProxyOnly -ReloadConfig", "-ProxyOnly"]) {
                        const result = await runPsInlineAsync(exe, `
function Get-CimInstance {
    param($ClassName, $Filter)
    if ($Filter -eq "Name='node.exe'") {
        [PSCustomObject]@{ CommandLine = 'node "${fakeEntryJs.replaceAll("\\", "/")}" start --port ${srv.port === 30001 ? 30002 : 30001}' }
    }
}
& ${psQuote(sandboxLaunch)} ${flags}
exit $LASTEXITCODE
`, { cwd: tmpDir });
                        assert.equal(result.status, 1, result.stderr || result.stdout);
                        assert.match(result.stdout, /未停止或替换/);
                        assert.equal(existsSync(tripwireFile), false, flags);
                    }
                    assert.equal(reloadCalls, 0);
                    reloadMode = "ok";

                    // 4. -ProxyOnly -RestartProxy -IdleWaitTimeoutSec 1 while inFlight=2 -> abort before stopping proxy
                    statusCalls = 0;
                    statusQueue = [];
                    staticInFlight = 2;
                    const r4 = await runPsFileAsync(exe, sandboxLaunch, ["-ProxyOnly", "-RestartProxy", "-IdleWaitTimeoutSec", "1", "-Port", String(srv.port)], { cwd: tmpDir });
                    assert.notEqual(r4.status, 0);
                    assert.equal(existsSync(tripwireFile), false, "timeout while inFlight>0 must cancel before invoking stop-bili-proxy.ps1");
                    assert.match(r4.stdout + r4.stderr, /仍有 2 个在途请求/);

                    // A successful status response without a count cannot prove the proxy is idle.
                    statusQueue = ["missing"];
                    const missing = await runPsFileAsync(exe, sandboxLaunch, ["-ProxyOnly", "-RestartProxy", "-IdleWaitTimeoutSec", "0", "-Port", String(srv.port)], { cwd: tmpDir });
                    assert.equal(missing.status, 1, missing.stderr || missing.stdout);
                    assert.match(missing.stdout + missing.stderr, /无法确认空闲/);
                    assert.equal(existsSync(tripwireFile), false, "missing inFlight must cancel before stopping the proxy");

                    // 5. A transient missing count must not bypass the final zero check.
                    statusCalls = 0;
                    statusQueue = ["unavailable", 1, "missing", "unavailable", 0];
                    staticInFlight = 0;
                    const r5 = await runPsFileAsync(exe, sandboxLaunch, ["-ProxyOnly", "-RestartProxy", "-IdleWaitTimeoutSec", "5", "-Port", String(srv.port)], { cwd: tmpDir });
                    assert.notEqual(r5.status, 0, "tripwire exits before Start-BiliProxy so Stop-ProxyClean fails safely once mock stays healthy");
                    assert.ok(statusCalls >= 5, `expected all status polls despite failed reads, got ${statusCalls}`);
                    assert.equal(existsSync(tripwireFile), true, "once inFlight reaches 0, restart must proceed to stop-bili-proxy.ps1");
                    rmSync(tripwireFile, { force: true });

                    // 6. -ProxyOnly -RestartProxy -ForceRestart -IdleWaitTimeoutSec 5 while inFlight=2 -> skips idle wait
                    statusCalls = 0;
                    statusQueue = [];
                    staticInFlight = 2;
                    const r6 = await runPsFileAsync(exe, sandboxLaunch, ["-ProxyOnly", "-RestartProxy", "-ForceRestart", "-IdleWaitTimeoutSec", "5", "-Port", String(srv.port)], { cwd: tmpDir });
                    assert.notEqual(r6.status, 0);
                    assert.equal(statusCalls, 0, "-ForceRestart must skip /__bili/status idle wait");
                    assert.equal(existsSync(tripwireFile), true, "-ForceRestart must proceed straight to stop-bili-proxy.ps1");
                } finally {
                    rmSync(tmpDir, { recursive: true, force: true });
                }
            });
        }
    } finally {
        await srv.close();
    }
});

test("fast loopback listener helpers discover real listeners and skip slow WMI on closed ports", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    const liveSrv = await startMockLoopbackServer((_req, res) => {
        res.writeHead(200);
        res.end("ok");
    });
    const closedSrv = await startMockLoopbackServer((_req, res) => {
        res.writeHead(200);
        res.end("ok");
    });
    const closedPort = closedSrv.port;
    await closedSrv.close();

    try {
        for (const exe of shells) {
            await t.test(exe, async () => {
                const psCode = `
$ErrorActionPreference = 'Stop'
${psLoadFunctions([COMMON_PS1, STOP_PS1], ["Test-IsMockedNetTcpCommand", "Get-FastLoopbackListenAddresses", "Get-NetstatLoopbackListeners", "Get-LoopbackPortListeners", "Test-PortListening"])}

$isMock = Test-IsMockedNetTcpCommand
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$closedListen = Test-PortListening -ListenPort ${closedPort}
$closedConns = @(Get-LoopbackPortListeners -ListenPort ${closedPort})
$closedMs = $sw.ElapsedMilliseconds

$sw.Restart()
$liveListen = Test-PortListening -ListenPort ${liveSrv.port}
$liveConns = @(Get-LoopbackPortListeners -ListenPort ${liveSrv.port})
$liveMs = $sw.ElapsedMilliseconds

$livePids = @($liveConns | ForEach-Object { [int]$_.OwningProcess })
[PSCustomObject]@{
    isMock       = [bool]$isMock
    closedListen = [bool]$closedListen
    closedCount  = $closedConns.Count
    closedMs     = $closedMs
    liveListen   = [bool]$liveListen
    livePids     = $livePids
    liveMs       = $liveMs
} | ConvertTo-Json -Compress
`;
                const res = await runPsInlineAsync(exe, psCode);
                assert.equal(res.status, 0, res.stderr || res.stdout);
                const parsed = JSON.parse(res.stdout.trim()) as {
                    isMock: boolean;
                    closedListen: boolean;
                    closedCount: number;
                    closedMs: number;
                    liveListen: boolean;
                    livePids: number[];
                    liveMs: number;
                };
                assert.equal(parsed.isMock, false, "unmocked environment must use fast loopback listener path");
                assert.equal(parsed.closedListen, false, "closed port must not report as listening");
                assert.equal(parsed.closedCount, 0, "closed port must return zero listener records");
                assert.ok(parsed.closedMs < 2000, `closed port fast check should stay well below WMI latency (got ${parsed.closedMs}ms)`);
                assert.equal(parsed.liveListen, true, "live loopback server must be detected as listening");
                assert.ok(
                    parsed.livePids.includes(process.pid),
                    `fast listener lookup must resolve owning PID ${process.pid} (got ${JSON.stringify(parsed.livePids)})`,
                );
                assert.ok(parsed.liveMs < 4000, `live port fast check should stay well below WMI latency (got ${parsed.liveMs}ms)`);
            });
        }
    } finally {
        await liveSrv.close();
    }
});

test("launch-antigravity.ps1 single-instance Named Mutex blocks overlapping launches and recovers after crash", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    const srv = await startMockLoopbackServer((req, res) => {
        if (req.url === "/__bili/health") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
        }
        res.writeHead(404);
        res.end();
    });

    try {
        for (const exe of shells) {
            await t.test(exe, async () => {
                const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-launch-mutex-"));
                const fakeEntryJs = path.join(tmpDir, "billion-context-patched", "dist", "index.js");
                const fakeConfig = path.join(tmpDir, "bili-antigravity.json");
                const sandboxLaunch = path.join(tmpDir, "launch-antigravity.ps1");
                const sandboxStop = path.join(tmpDir, "stop-bili-proxy.ps1");
                const tripwireFile = path.join(tmpDir, "stop-tripwire.txt");
                const readyFile = path.join(tmpDir, "holder-ready.txt");
                const releaseFile = path.join(tmpDir, "holder-release.txt");
                const holderScriptPath = path.join(tmpDir, "hold-mutex.ps1");
                const mutexName = `Local\\BiliAntigravityLauncher_${srv.port}`;

                const waitForFile = async (filePath: string, timeoutMs = 10_000): Promise<void> => {
                    const deadline = Date.now() + timeoutMs;
                    while (Date.now() < deadline) {
                        if (existsSync(filePath)) return;
                        await new Promise((r) => setTimeout(r, 30));
                    }
                    throw new Error(`Timed out waiting for ${filePath}`);
                };

                let holder: ReturnType<typeof spawn> | null = null;
                try {
                    mkdirSync(path.dirname(fakeEntryJs), { recursive: true });
                    writeFileSync(fakeEntryJs, "// stub\n", "utf8");
                    const tOld = new Date(Date.now() - 120_000);
                    utimesSync(fakeEntryJs, tOld, tOld);
                    writeFileSync(fakeConfig, JSON.stringify({ host: "127.0.0.1", port: srv.port }) + "\n", "utf8");
                    utimesSync(fakeConfig, tOld, tOld);
                    copySandboxCommon(tmpDir);
                    copyFileSync(LAUNCH_PS1, sandboxLaunch);
                    writeFileSync(
                        sandboxStop,
                        `[System.IO.File]::WriteAllText(${psQuote(tripwireFile)}, 'STOP_CALLED', [System.Text.UTF8Encoding]::new($false))\nexit 99\n`,
                        "utf8",
                    );

                    const spawnHolder = (mode: "graceful" | "abandon"): ReturnType<typeof spawn> => {
                        rmSync(readyFile, { force: true });
                        rmSync(releaseFile, { force: true });
                        writeFileSync(
                            holderScriptPath,
                            `\uFEFF$m = [System.Threading.Mutex]::new($false, ${psQuote(mutexName)})
$acq = $false
try {
    $acq = $m.WaitOne(5000)
} catch [System.Threading.AbandonedMutexException] {
    $acq = $true
}
if (-not $acq) { exit 11 }
[System.IO.File]::WriteAllText(${psQuote(readyFile)}, [string]$PID, [System.Text.UTF8Encoding]::new($false))
while (-not (Test-Path ${psQuote(releaseFile)})) { Start-Sleep -Milliseconds 30 }
if (${psQuote(mode)} -eq 'graceful') {
    $m.ReleaseMutex()
    $m.Dispose()
}
`,
                            "utf8",
                        );
                        return spawn(
                            exe,
                            ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", holderScriptPath],
                            { cwd: tmpDir, stdio: "ignore" },
                        );
                    };

                    // 1. Overlapping launch while mutex is held must exit with code 2 and never call stop-bili-proxy.ps1
                    holder = spawnHolder("graceful");
                    await waitForFile(readyFile);
                    const blocked = await runPsFileAsync(
                        exe,
                        sandboxLaunch,
                        ["-ProxyOnly", "-RestartProxy", "-ForceRestart", "-Port", String(srv.port)],
                        { cwd: tmpDir },
                    );
                    assert.equal(blocked.status, 2, `contended CLI launch must exit 2 (stdout=${blocked.stdout} stderr=${blocked.stderr})`);
                    assert.match(blocked.stdout, /另一个 Antigravity 压缩代理启动器正在运行/);
                    assert.equal(existsSync(tripwireFile), false, "contended launcher must NOT invoke stop-bili-proxy.ps1");

                    // 2. After holder releases cleanly, launcher proceeds normally
                    const holderClosed = new Promise<void>((resolve) => holder!.once("close", () => resolve()));
                    writeFileSync(releaseFile, "go", "utf8");
                    await holderClosed;
                    holder = null;

                    const normal = await runPsFileAsync(exe, sandboxLaunch, ["-ProxyOnly", "-Port", String(srv.port)], { cwd: tmpDir });
                    assert.equal(normal.status, 0, normal.stderr || normal.stdout);

                    // 3. After a crashed holder abandons the mutex (SIGKILL), next launcher recovers cleanly
                    holder = spawnHolder("abandon");
                    await waitForFile(readyFile);
                    const crashedClosed = new Promise<void>((resolve) => holder!.once("close", () => resolve()));
                    holder.kill("SIGKILL");
                    await crashedClosed;
                    holder = null;

                    const recovered = await runPsFileAsync(exe, sandboxLaunch, ["-ProxyOnly", "-Port", String(srv.port)], { cwd: tmpDir });
                    assert.equal(recovered.status, 0, `launcher must recover abandoned mutex (stdout=${recovered.stdout} stderr=${recovered.stderr})`);
                } finally {
                    if (holder && holder.exitCode === null) {
                        try { holder.kill("SIGKILL"); } catch { /* best-effort */ }
                    }
                    rmSync(tmpDir, { recursive: true, force: true });
                }
            });
        }
    } finally {
        await srv.close();
    }
});

test("Group2A: admin /__bili/health and /__bili/config/reload report and refresh loadedConfigEpoch", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "bili-admin-epoch-"));
    const cfgPath = path.join(dir, "bili-antigravity.json");
    const v1Text = JSON.stringify({ host: "127.0.0.1", port: 8787, debug: false }, null, 2) + "\n";
    const v1Epoch = createHash("sha256").update(v1Text).digest("hex");
    writeFileSync(cfgPath, v1Text, "utf8");

    const prevCfg = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = cfgPath;
    let proxy: http.Server | null = null;
    try {
        const opts = {
            ...loadOptions({}),
            port: 0,
            host: "127.0.0.1",
            upstream: "http://127.0.0.1:1",
            modelContextLimit: 200_000,
            kernelConfig: defaultConfig(200_000),
            log: false,
            logFile: "off",
            autoUpdate: false,
            mitm: { enabled: false, domains: [] },
        };
        proxy = await startServer(opts);
        if (!proxy.listening) await once(proxy, "listening");
        const port = (proxy.address() as { port: number }).port;

        // 1. Wait for bootReady and verify initial loadedConfigEpoch matches v1
        let h1: { status: number; json: Record<string, unknown> } = { status: 0, json: {} };
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
            const resp = await fetch(`http://127.0.0.1:${port}/__bili/health`);
            h1 = { status: resp.status, json: (await resp.json()) as Record<string, unknown> };
            if (h1.status === 200) break;
            await new Promise((r) => setTimeout(r, 25));
        }
        assert.equal(h1.status, 200);
        assert.equal(h1.json.configEpoch, v1Epoch);

        // 2. Editing disk file WITHOUT reload must NOT change reported health.configEpoch
        const v2NoBom = JSON.stringify({ host: "127.0.0.1", port: 8787, debug: true }, null, 2) + "\n";
        const v2Epoch = createHash("sha256").update(v2NoBom).digest("hex");
        writeFileSync(cfgPath, `\uFEFF${v2NoBom}`, "utf8");
        const hBeforeReload = (await (await fetch(`http://127.0.0.1:${port}/__bili/health`)).json()) as Record<string, unknown>;
        assert.equal(hBeforeReload.configEpoch, v1Epoch, "health must report loadedConfigEpoch until reload runs");

        // 3. Failed reload (invalid JSON) must preserve loadedConfigEpoch
        writeFileSync(cfgPath, "{ broken", "utf8");
        const badReload = await fetch(`http://127.0.0.1:${port}/__bili/config/reload`, { method: "POST" });
        assert.equal(badReload.status, 400);
        const hAfterBad = (await (await fetch(`http://127.0.0.1:${port}/__bili/health`)).json()) as Record<string, unknown>;
        assert.equal(hAfterBad.configEpoch, v1Epoch);

        // 4. Successful reload updates loadedConfigEpoch on both reload response and health (BOM-stripped)
        writeFileSync(cfgPath, `\uFEFF${v2NoBom}`, "utf8");
        const okReload = await fetch(`http://127.0.0.1:${port}/__bili/config/reload`, { method: "POST" });
        assert.equal(okReload.status, 200);
        const reloadJson = (await okReload.json()) as Record<string, unknown>;
        assert.equal(reloadJson.ok, true);
        assert.equal(reloadJson.configEpoch, v2Epoch);

        const hAfterOk = (await (await fetch(`http://127.0.0.1:${port}/__bili/health`)).json()) as Record<string, unknown>;
        assert.equal(hAfterOk.configEpoch, v2Epoch);
    } finally {
        if (proxy) {
            proxy.closeAllConnections?.();
            await new Promise<void>((r) => proxy!.close(() => r()));
        }
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        rmSync(dir, { recursive: true, force: true });
    }
});

test("Group2A: launch-antigravity.ps1 configEpoch, path resolution, desktop fast-path, GUI idle notice, single-instance hard-block, quick-exit check, and missing common fail-fast", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    const srv = await startMockLoopbackServer((req, res) => {
        if (req.url === "/__bili/health") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
        }
        res.writeHead(404);
        res.end();
    });

    try {
        for (const exe of shells) {
            await t.test(exe, async () => {
                const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-g2a-launch-"));
                try {
                    const entryJs = path.join(tmpDir, "billion-context-patched", "dist", "index.js");
                    const cfgPath = path.join(tmpDir, "bili-antigravity.json");
                    mkdirSync(path.dirname(entryJs), { recursive: true });
                    writeFileSync(entryJs, "// stub\n", "utf8");
                    const cfgBody = JSON.stringify({ host: "127.0.0.1", port: srv.port }, null, 2) + "\n";
                    const cfgHash = createHash("sha256").update(cfgBody).digest("hex");
                    writeFileSync(cfgPath, `\uFEFF${cfgBody}`, "utf8");
                    const tOld = new Date(Date.now() - 120_000);
                    const tFuture = new Date(Date.now() + 120_000);
                    utimesSync(entryJs, tOld, tOld);
                    utimesSync(cfgPath, tFuture, tFuture);

                    // Create fake Antigravity.exe tiers for Resolve-AntigravityExePath
                    const explicitExe = path.join(tmpDir, "explicit", "Antigravity.exe");
                    const runningExe = path.join(tmpDir, "running", "Antigravity.exe");
                    const localApp = path.join(tmpDir, "localapp");
                    const localExe = path.join(localApp, "Programs", "antigravity", "Antigravity.exe");
                    const progFiles = path.join(tmpDir, "progfiles");
                    const pfExe = path.join(progFiles, "Antigravity", "Antigravity.exe");
                    for (const p of [explicitExe, runningExe, localExe, pfExe]) {
                        mkdirSync(path.dirname(p), { recursive: true });
                        writeFileSync(p, "stub", "utf8");
                    }

                    // 1. Unit checks: configEpoch SHA-256, Resolve-AntigravityExePath, Test-SkipJobProbeForDesktopGui, Wait-ProxyIdle GUI notice
                    const unitScript = `
$ErrorActionPreference = 'Stop'
${psLoadFunctions([COMMON_PS1, LAUNCH_PS1], [
    "Get-ProxyStaleReasons",
    "Get-AntigravityExeFromUninstallEntry",
    "Resolve-AntigravityExePath",
    "Test-SkipJobProbeForDesktopGui",
    "Wait-ProxyIdle",
])}

$EntryJs = ${psQuote(entryJs)}
$ConfigFile = ${psQuote(cfgPath)}
$curProc = [System.Diagnostics.Process]::GetCurrentProcess()

# Matching configEpoch suppresses stale alarm even with BOM + future mtime
$epochMatch = @(Get-ProxyStaleReasons -ProxyProcess $curProc -Health ([PSCustomObject]@{ configEpoch = ${psQuote(cfgHash)}; configRestartRequired = $false }))
# Mismatched configEpoch flags stale even when file mtime is older than process
[System.IO.File]::SetLastWriteTimeUtc($ConfigFile, $curProc.StartTime.ToUniversalTime().AddMinutes(-5))
$epochDiff = @(Get-ProxyStaleReasons -ProxyProcess $curProc -Health ([PSCustomObject]@{ configEpoch = '0000000000000000000000000000000000000000000000000000000000000000'; configRestartRequired = $false }))
# configRestartRequired takes precedence even when configEpoch matches
$epochRestart = @(Get-ProxyStaleReasons -ProxyProcess $curProc -Health ([PSCustomObject]@{ configEpoch = ${psQuote(cfgHash)}; configRestartRequired = $true }))

# Resolve-AntigravityExePath precedence
$env:LOCALAPPDATA = ${psQuote(localApp)}
$env:ProgramFiles = ${psQuote(progFiles)}
$global:MockAgyRunningPath = ${psQuote(runningExe)}
function Get-Process {
    [CmdletBinding()]
    param([int[]]$Id, [string[]]$Name)
    if ($Name -contains 'Antigravity' -and $global:MockAgyRunningPath) {
        return @([PSCustomObject]@{ Id = 77101; ProcessName = 'Antigravity'; Path = $global:MockAgyRunningPath })
    }
    return @()
}
$pExplicit = Resolve-AntigravityExePath -ExplicitPath ${psQuote(explicitExe)}
$pExplicitMiss = Resolve-AntigravityExePath -ExplicitPath ${psQuote(path.join(tmpDir, "nope.exe"))}
$pRunning = Resolve-AntigravityExePath
$global:MockAgyRunningPath = ''
$pLocal = Resolve-AntigravityExePath
Remove-Item -LiteralPath ${psQuote(localExe)} -Force
$pProgFiles = Resolve-AntigravityExePath

# Test-SkipJobProbeForDesktopGui
$global:MockParent = 'wscript'
function Get-ParentProcessName { return $global:MockParent }
Remove-Item Env:BILI_FORCE_DETACHED_LAUNCH -ErrorAction SilentlyContinue
$Gui = $true
$skipWscript = Test-SkipJobProbeForDesktopGui
$global:MockParent = 'pwsh'
$skipPwsh = Test-SkipJobProbeForDesktopGui
$global:MockParent = 'explorer'
$env:BILI_FORCE_DETACHED_LAUNCH = '1'
$skipForced = Test-SkipJobProbeForDesktopGui
Remove-Item Env:BILI_FORCE_DETACHED_LAUNCH -ErrorAction SilentlyContinue
$Gui = $false
$skipNonGui = Test-SkipJobProbeForDesktopGui

# Wait-ProxyIdle non-blocking GUI notice (> delay) vs non-GUI
$global:StatusSeq = [System.Collections.Queue]::new()
$global:StatusSeq.Enqueue([PSCustomObject]@{ inFlight = 2 })
$global:StatusSeq.Enqueue([PSCustomObject]@{ inFlight = 1 })
$global:StatusSeq.Enqueue([PSCustomObject]@{ inFlight = 0 })
function Get-ProxyStatus {
    if ($global:StatusSeq.Count -gt 0) { return $global:StatusSeq.Dequeue() }
    return [PSCustomObject]@{ inFlight = 0 }
}
$global:NoticeShown = 0
$global:NoticeClosed = 0
function Show-GuiWaitNotice { param([object]$State, [string]$Message) $global:NoticeShown++; return [PSCustomObject]@{ Msg = $Message } }
function Close-GuiWaitNotice { param([object]$State) if ($null -ne $State) { $global:NoticeClosed++ } }

$Gui = $true
$idleGui = Wait-ProxyIdle -TimeoutSec 5 -PollIntervalMs 60 -GuiNoticeDelayMs 40
$guiShown = $global:NoticeShown
$guiClosed = $global:NoticeClosed

$global:StatusSeq.Enqueue([PSCustomObject]@{ inFlight = 1 })
$global:StatusSeq.Enqueue([PSCustomObject]@{ inFlight = 0 })
$global:NoticeShown = 0
$Gui = $false
$idleCli = Wait-ProxyIdle -TimeoutSec 5 -PollIntervalMs 60 -GuiNoticeDelayMs 10
$cliShown = $global:NoticeShown

[PSCustomObject]@{
    epochMatch = $epochMatch
    epochDiff = $epochDiff
    epochRestart = $epochRestart
    pExplicit = $pExplicit
    pExplicitMiss = $pExplicitMiss
    pRunning = $pRunning
    pLocal = $pLocal
    pProgFiles = $pProgFiles
    skipWscript = $skipWscript
    skipPwsh = $skipPwsh
    skipForced = $skipForced
    skipNonGui = $skipNonGui
    idleGui = $idleGui.Idle
    guiShown = $guiShown
    guiClosed = $guiClosed
    idleCli = $idleCli.Idle
    cliShown = $cliShown
} | ConvertTo-Json -Compress
`;
                    const unitRes = await runPsInlineAsync(exe, unitScript, { cwd: tmpDir });
                    assert.equal(unitRes.status, 0, unitRes.stderr || unitRes.stdout);
                    const u = JSON.parse(unitRes.stdout.trim());
                    assert.deepEqual(u.epochMatch, [], "matching configEpoch must suppress false stale alarm even with BOM and future mtime");
                    assert.deepEqual(u.epochDiff, ["bili-antigravity.json"], "mismatched configEpoch must flag stale even with older mtime");
                    assert.equal(u.epochRestart.length, 1);
                    assert.match(u.epochRestart[0], /需重启生效/);
                    assert.equal(u.pExplicit, explicitExe);
                    assert.equal(u.pExplicitMiss, null);
                    assert.equal(u.pRunning, runningExe);
                    assert.equal(u.pLocal, localExe);
                    assert.equal(u.pProgFiles, pfExe);
                    assert.equal(u.skipWscript, true);
                    assert.equal(u.skipPwsh, false);
                    assert.equal(u.skipForced, false);
                    assert.equal(u.skipNonGui, false);
                    assert.equal(u.idleGui, true);
                    assert.ok(u.guiShown >= 1, "GUI wait exceeding delay must show non-blocking notice");
                    assert.equal(u.guiClosed, 1, "GUI wait notice must be closed on exit");
                    assert.equal(u.idleCli, true);
                    assert.equal(u.cliShown, 0, "non-GUI wait must never show GUI notice");

                    // 2. Missing bili-launcher-common.ps1 fails loudly on both launch and stop scripts
                    const noCommonDir = path.join(tmpDir, "no-common");
                    mkdirSync(noCommonDir, { recursive: true });
                    copyFileSync(LAUNCH_PS1, path.join(noCommonDir, "launch-antigravity.ps1"));
                    copyFileSync(STOP_PS1, path.join(noCommonDir, "stop-bili-proxy.ps1"));
                    const missingLaunch = await runPsFileAsync(exe, path.join(noCommonDir, "launch-antigravity.ps1"), ["-ProxyOnly"], { cwd: noCommonDir });
                    assert.notEqual(missingLaunch.status, 0, "launch-antigravity.ps1 must fail if bili-launcher-common.ps1 is missing");
                    assert.match(missingLaunch.stdout + missingLaunch.stderr, /bili-launcher-common\.ps1/);
                    const missingStop = await runPsFileAsync(exe, path.join(noCommonDir, "stop-bili-proxy.ps1"), [], { cwd: noCommonDir });
                    assert.notEqual(missingStop.status, 0, "stop-bili-proxy.ps1 must fail if bili-launcher-common.ps1 is missing");
                    assert.match(missingStop.stdout + missingStop.stderr, /bili-launcher-common\.ps1/);

                    // 3. Single-instance force-kill failure hard-blocks without printing [OK]
                    copySandboxCommon(tmpDir);
                    const sandboxLaunch = path.join(tmpDir, "launch-antigravity.ps1");
                    copyFileSync(LAUNCH_PS1, sandboxLaunch);
                    copyFileSync(STOP_PS1, path.join(tmpDir, "stop-bili-proxy.ps1"));
                    const stubbornScript = `
function Start-Sleep { [CmdletBinding()] param([int]$Seconds, [int]$Milliseconds) }
function Get-Process {
    [CmdletBinding()]
    param([int[]]$Id, [string[]]$Name)
    if ($Name -contains 'Antigravity') {
        return @([PSCustomObject]@{ Id = 88901; ProcessName = 'Antigravity'; Path = ${psQuote(explicitExe)} })
    }
    return @()
}
function Stop-Process { [CmdletBinding()] param([int[]]$Id, [switch]$Force) }
& ${psQuote(sandboxLaunch)} -Restart -Port ${srv.port} -AntigravityExe ${psQuote(explicitExe)}
exit $LASTEXITCODE
`;
                    const stubbornRes = await runPsInlineAsync(exe, stubbornScript, { cwd: tmpDir });
                    assert.notEqual(stubbornRes.status, 0, "stubborn Antigravity process that survives force-kill must Fail-Exit");
                    assert.match(stubbornRes.stdout + stubbornRes.stderr, /未能彻底退出/);
                    assert.doesNotMatch(stubbornRes.stdout, /\[OK\] Antigravity 已通过/);

                    // 4. Quick-exit detection: newly launched process exiting immediately with exitCode != 0 must fail unless BILI_SKIP_QUICK_EXIT_CHECK=1
                    const badExe = path.join(tmpDir, "bad-agy.cmd");
                    writeFileSync(badExe, "@echo off\nexit /b 9\n", "utf8");
                    const quickExitWrapper = `
function Get-Process { [CmdletBinding()] param([int[]]$Id, [string[]]$Name) return @() }
function Get-NetTCPConnection { [CmdletBinding()] param([string]$LocalAddress, [int]$LocalPort, [string]$State) return @() }
& ${psQuote(sandboxLaunch)} -Port ${srv.port} -AntigravityExe ${psQuote(badExe)}
exit $LASTEXITCODE
`;
                    const quickFail = await runPsInlineAsync(exe, quickExitWrapper, {
                        cwd: tmpDir,
                        env: { ...process.env, BILI_SKIP_QUICK_EXIT_CHECK: "0" },
                    });
                    assert.notEqual(quickFail.status, 0, "immediate non-zero exit of launched app must Fail-Exit");
                    assert.match(quickFail.stdout + quickFail.stderr, /ExitCode=9/);

                    const quickSkip = await runPsInlineAsync(exe, quickExitWrapper, {
                        cwd: tmpDir,
                        env: { ...process.env, BILI_SKIP_QUICK_EXIT_CHECK: "1" },
                    });
                    assert.equal(quickSkip.status, 0, `BILI_SKIP_QUICK_EXIT_CHECK=1 must bypass quick-exit failure: ${quickSkip.stderr || quickSkip.stdout}`);
                } finally {
                    rmSync(tmpDir, { recursive: true, force: true });
                }
            });
        }
    } finally {
        await srv.close();
    }
});

test("Group2A: stop-bili-proxy.ps1 real-PID WaitForExit drain and .vbs/.cmd scaffolds work end-to-end", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-g2a-scaffolds-"));
    let realChild: ReturnType<typeof spawn> | null = null;
    try {
        // Part A: stop-bili-proxy.ps1 with a REAL child node process using zero-overhead WaitForExit(300)
        copySandboxCommon(tmpDir);
        const sandboxStop = path.join(tmpDir, "stop-bili-proxy.ps1");
        copyFileSync(STOP_PS1, sandboxStop);
        const fakeEntry = path.join(tmpDir, "billion-context-patched", "dist", "index.js");
        const readyFile = path.join(tmpDir, "real-ready.txt");
        mkdirSync(path.dirname(fakeEntry), { recursive: true });
        writeFileSync(
            fakeEntry,
            [
                'const http = require("node:http");',
                'const fs = require("node:fs");',
                "const srv = http.createServer((req, res) => {",
                '  if (req.method === "POST" && req.url === "/__bili/shutdown") {',
                '    res.writeHead(202, { "content-type": "application/json", connection: "close" });',
                '    res.end(JSON.stringify({ ok: true }));',
                "    setTimeout(() => { srv.close(() => process.exit(0)); }, 150);",
                "    return;",
                "  }",
                "  res.writeHead(404); res.end();",
                "});",
                'srv.listen(0, "127.0.0.1", () => {',
                `  fs.writeFileSync(${JSON.stringify(readyFile)}, String(srv.address().port), "utf8");`,
                "});",
                "setTimeout(() => process.exit(0), 15000);",
            ].join("\n") + "\n",
            "utf8",
        );
        realChild = spawn(process.execPath, [fakeEntry, "start"], { cwd: tmpDir, stdio: "ignore" });
        const deadline = Date.now() + 8_000;
        while (!existsSync(readyFile) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 30));
        }
        assert.ok(existsSync(readyFile), "real mock proxy child must bind loopback port");
        const childPort = Number.parseInt(readFileSync(readyFile, "utf8").trim(), 10);
        writeFileSync(path.join(tmpDir, "bili-proxy.pid"), `${realChild.pid}\n`, "utf8");
        writeFileSync(path.join(tmpDir, "bili-antigravity.json"), JSON.stringify({ host: "127.0.0.1", port: childPort }), "utf8");

        // Isolate CIM discovery strictly to the sandbox child PID so this test can NEVER see or touch a live 8787 proxy.
        const stopRealWrapper = `
$global:SandboxRealPid = ${realChild.pid}
function Get-CimInstance {
    [CmdletBinding()]
    param([Parameter(Position=0)][string]$ClassName, [string]$Filter)
    $proc = Get-Process -Id $global:SandboxRealPid -ErrorAction SilentlyContinue
    if ($null -eq $proc) { return @() }
    return @([PSCustomObject]@{ ProcessId = $global:SandboxRealPid; CommandLine = 'node "' + ${psQuote(fakeEntry)} + '" start' })
}
& ${psQuote(sandboxStop)} -Port ${childPort} -GracefulTimeoutMs 5000
exit $LASTEXITCODE
`;
        const stopRealRes = await runPsInlineAsync(shells[0]!, stopRealWrapper, { cwd: tmpDir });
        assert.equal(stopRealRes.status, 0, stopRealRes.stderr || stopRealRes.stdout);
        assert.match(stopRealRes.stdout, /\[OK\]/);
        assert.equal(existsSync(path.join(tmpDir, "bili-proxy.pid")), false, "PID file must be cleaned up after real process exits");
        let childStillAlive = false;
        try {
            process.kill(realChild.pid!, 0);
            childStillAlive = true;
        } catch {
            childStillAlive = false;
        }
        assert.equal(childStillAlive, false, "real proxy child must have exited cleanly");
        realChild = null;

        // Part B: launch-antigravity-silent.vbs finds pwsh via fso.FileExists, logs failures to %TEMP%\bili-launcher-silent.log
        const vbsDir = path.join(tmpDir, "vbs-sandbox");
        const vbsTemp = path.join(tmpDir, "vbs-temp");
        mkdirSync(vbsDir, { recursive: true });
        mkdirSync(vbsTemp, { recursive: true });
        const sandboxVbs = path.join(vbsDir, "launch-antigravity-silent.vbs");
        const stubLaunchPs1 = path.join(vbsDir, "launch-antigravity.ps1");
        copyFileSync(SILENT_VBS, sandboxVbs);

        writeFileSync(stubLaunchPs1, "param([switch]$Gui)\nexit 0\n", "utf8");
        const vbsOk = spawnSync("cscript.exe", ["//nologo", sandboxVbs], {
            cwd: vbsDir,
            env: { ...process.env, TEMP: vbsTemp, TMP: vbsTemp, BILI_SILENT_NO_MSGBOX: "1" },
            encoding: "utf8",
            timeout: 15_000,
        });
        assert.equal(vbsOk.status, 0, vbsOk.stderr || vbsOk.stdout);
        const vbsLog = path.join(vbsTemp, "bili-launcher-silent.log");
        assert.equal(existsSync(vbsLog), false, "successful silent launch must not create failure log");

        writeFileSync(stubLaunchPs1, "param([switch]$Gui)\nexit 3\n", "utf8");
        const vbsFail = spawnSync("cscript.exe", ["//nologo", sandboxVbs], {
            cwd: vbsDir,
            env: { ...process.env, TEMP: vbsTemp, TMP: vbsTemp, BILI_SILENT_NO_MSGBOX: "1" },
            encoding: "utf8",
            timeout: 15_000,
        });
        assert.equal(vbsFail.status, 3, `silent vbs must propagate non-zero exit code 3 (got ${vbsFail.status})`);
        assert.equal(existsSync(vbsLog), true, "failed silent launch must write bili-launcher-silent.log");
        assert.match(readFileSync(vbsLog, "utf8"), /code 3/);

        // Part C: launch-antigravity.cmd & stop-bili-proxy.cmd preserve exit codes cleanly
        const cmdDir = path.join(tmpDir, "cmd-sandbox");
        mkdirSync(cmdDir, { recursive: true });
        copyFileSync(LAUNCH_CMD, path.join(cmdDir, "launch-antigravity.cmd"));
        copyFileSync(STOP_CMD, path.join(cmdDir, "stop-bili-proxy.cmd"));
        writeFileSync(path.join(cmdDir, "launch-antigravity.ps1"), "exit 5\n", "utf8");
        writeFileSync(path.join(cmdDir, "stop-bili-proxy.ps1"), "exit 6\n", "utf8");

        const launchCmdFail = spawnSync("cmd.exe", ["/c", path.join(cmdDir, "launch-antigravity.cmd")], {
            cwd: cmdDir,
            stdio: ["ignore", "pipe", "pipe"],
            encoding: "utf8",
            timeout: 15_000,
        });
        assert.equal(launchCmdFail.status, 5, "launch-antigravity.cmd must preserve PowerShell exit code");
        const stopCmdFail = spawnSync("cmd.exe", ["/c", path.join(cmdDir, "stop-bili-proxy.cmd")], {
            cwd: cmdDir,
            stdio: ["ignore", "pipe", "pipe"],
            encoding: "utf8",
            timeout: 15_000,
        });
        assert.equal(stopCmdFail.status, 6, "stop-bili-proxy.cmd must preserve PowerShell exit code");

        // Part D: open-bili-dashboard.cmd non-DRY_RUN health check + auto-start -ProxyOnly
        const dashDir = path.join(tmpDir, "dash-autostart");
        mkdirSync(dashDir, { recursive: true });
        const sandboxDash = path.join(dashDir, "open-bili-dashboard.cmd");
        const dashCfg = path.join(dashDir, "bili-antigravity.json");
        const autoStartMarker = path.join(dashDir, "autostart-called.txt");
        copyFileSync(DASHBOARD_CMD, sandboxDash);
        writeFileSync(
            path.join(dashDir, "launch-antigravity.ps1"),
            `param([switch]$ProxyOnly)\n[System.IO.File]::WriteAllText(${psQuote(autoStartMarker)}, "ProxyOnly=$ProxyOnly")\nexit 0\n`,
            "utf8",
        );

        const runCmdAsync = (args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number }) =>
            new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
                const child = spawn("cmd.exe", args, {
                    cwd: opts.cwd,
                    env: opts.env,
                    stdio: ["ignore", "pipe", "pipe"],
                });
                let stdout = "";
                let stderr = "";
                child.stdout?.on("data", (d) => { stdout += d.toString("utf8"); });
                child.stderr?.on("data", (d) => { stderr += d.toString("utf8"); });
                const timer = setTimeout(() => {
                    try { child.kill("SIGKILL"); } catch { /* ignore */ }
                    reject(new Error(`cmd.exe timed out: ${args.join(" ")}`));
                }, opts.timeoutMs ?? 15_000);
                child.on("error", (err) => { clearTimeout(timer); reject(err); });
                child.on("close", (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
            });

        // D1: Healthy server -> does NOT invoke launch-antigravity.ps1
        const healthySrv = await startMockLoopbackServer((req, res) => {
            if (req.url === "/__bili/health") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: true }));
                return;
            }
            res.writeHead(404);
            res.end();
        });
        try {
            writeFileSync(dashCfg, JSON.stringify({ host: "127.0.0.1", port: healthySrv.port }), "utf8");
            const dashHealthy = await runCmdAsync(["/c", sandboxDash], {
                cwd: dashDir,
                env: { ...process.env, BILI_DASHBOARD_SKIP_OPEN: "1" },
            });
            assert.equal(dashHealthy.status, 0, dashHealthy.stderr || dashHealthy.stdout);
            assert.equal(existsSync(autoStartMarker), false, "healthy proxy must not trigger launch-antigravity.ps1 -ProxyOnly");
        } finally {
            await healthySrv.close();
        }

        // D2: Closed port -> automatically invokes launch-antigravity.ps1 -ProxyOnly
        const closedSrv = await startMockLoopbackServer((_req, res) => { res.writeHead(404); res.end(); });
        const closedPort = closedSrv.port;
        await closedSrv.close();
        writeFileSync(dashCfg, JSON.stringify({ host: "127.0.0.1", port: closedPort }), "utf8");
        const dashAutoStart = await runCmdAsync(["/c", sandboxDash], {
            cwd: dashDir,
            env: { ...process.env, BILI_DASHBOARD_SKIP_OPEN: "1" },
        });
        assert.equal(dashAutoStart.status, 0, dashAutoStart.stderr || dashAutoStart.stdout);
        assert.equal(existsSync(autoStartMarker), true, "unhealthy proxy must auto-invoke launch-antigravity.ps1 -ProxyOnly");
        assert.equal(readFileSync(autoStartMarker, "utf8").trim(), "ProxyOnly=True");

        // D3: Failing auto-start propagates non-zero exit code
        writeFileSync(path.join(dashDir, "launch-antigravity.ps1"), "param([switch]$ProxyOnly)\nexit 4\n", "utf8");
        const dashAutoFail = await runCmdAsync(["/c", sandboxDash], {
            cwd: dashDir,
            env: { ...process.env, BILI_DASHBOARD_SKIP_OPEN: "1" },
        });
        assert.equal(dashAutoFail.status, 4, "failed auto-start must propagate exit code 4");
    } finally {
        if (realChild && realChild.exitCode === null) {
            try { realChild.kill("SIGKILL"); } catch { /* best-effort */ }
        }
        rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("WIN-1 & WIN-6: stop-bili-proxy.ps1 -CompactDb succeeds on pwsh and PS 5.1 and resolves relative sessions.dir against configDir without ~/ expansion", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    for (const exe of shells) {
        await t.test(exe, async () => {
            const outerTmp = mkdtempSync(path.join(os.tmpdir(), "bili-win1-win6-"));
            // Include a space in sandbox root to verify quoting across PS 5.1 & PS 7
            const sandbox = path.join(outerTmp, "launcher dir");
            mkdirSync(sandbox, { recursive: true });
            copySandboxCommon(sandbox);
            const sandboxStop = path.join(sandbox, "stop-bili-proxy.ps1");
            copyFileSync(STOP_PS1, sandboxStop);

            // Pick a free ephemeral port so stop-bili-proxy.ps1 never touches 8787
            const probeSrv = await startMockLoopbackServer((_req, res) => { res.writeHead(404); res.end(); });
            const unusedPort = probeSrv.port;
            await probeSrv.close();

            const cfgDirSessions = path.join(sandbox, "rel-sessions");
            const patchedDecoySessions = path.join(sandbox, "billion-context-patched", "rel-sessions");
            mkdirSync(cfgDirSessions, { recursive: true });
            mkdirSync(patchedDecoySessions, { recursive: true });

            const targetDbPath = path.join(cfgDirSessions, "index.db");
            const decoyDbPath = path.join(patchedDecoySessions, "index.db");

            // Create bloated WAL SQLite DBs in both locations so VACUUM shrinks only targetDbPath
            const createBloatedDb = (dbFile: string) => {
                const db = new DatabaseSync(dbFile);
                try {
                    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE bloat (id INTEGER PRIMARY KEY, payload TEXT);");
                    const stmt = db.prepare("INSERT INTO bloat (payload) VALUES (?)");
                    const chunk = "x".repeat(4096);
                    for (let i = 0; i < 64; i++) stmt.run(chunk);
                    db.exec("DELETE FROM bloat WHERE id > 1;");
                } finally {
                    db.close();
                }
            };
            createBloatedDb(targetDbPath);
            createBloatedDb(decoyDbPath);

            const targetSizeBefore = statSync(targetDbPath).size;
            const decoySizeBefore = statSync(decoyDbPath).size;
            assert.ok(targetSizeBefore > 100_000, `expected bloated target DB, got ${targetSizeBefore}`);

            const cfgPath = path.join(sandbox, "bili-antigravity.json");
            writeFileSync(
                cfgPath,
                JSON.stringify({ host: "127.0.0.1", port: unusedPort, sessions: { dir: "./rel-sessions" } }, null, 2),
                "utf8",
            );

            // Build clean env without BILI_SESSIONS_DIR / XDG_DATA_HOME so config.sessions.dir takes effect
            const cleanEnv: NodeJS.ProcessEnv = {};
            for (const [k, v] of Object.entries(process.env)) {
                const u = k.toUpperCase();
                if (u === "BILI_SESSIONS_DIR" || u === "XDG_DATA_HOME") continue;
                cleanEnv[k] = v;
            }

            try {
                const compactRes = await runPsFileAsync(
                    exe,
                    sandboxStop,
                    ["-CompactDb", "-Port", String(unusedPort)],
                    { cwd: sandbox, env: cleanEnv, timeoutMs: 25_000 },
                );
                assert.equal(compactRes.status, 0, `${exe} -CompactDb failed:\nSTDOUT:\n${compactRes.stdout}\nSTDERR:\n${compactRes.stderr}`);
                assert.match(compactRes.stdout, /离线数据库压缩完成/);

                const targetSizeAfter = statSync(targetDbPath).size;
                const decoySizeAfter = statSync(decoyDbPath).size;
                assert.ok(
                    targetSizeAfter < targetSizeBefore / 2,
                    `configDir relative DB must shrink via VACUUM (${targetSizeBefore} -> ${targetSizeAfter})`,
                );
                assert.equal(
                    decoySizeAfter,
                    decoySizeBefore,
                    "decoy DB under billion-context-patched/ must remain untouched when config.sessions.dir is relative",
                );

                // Verify ~/... is NOT expanded to USERPROFILE (matches src/paths.ts:139 path.resolve(dirname(file), entry))
                const tildeCfg = path.join(sandbox, "tilde-cfg.json");
                writeFileSync(tildeCfg, JSON.stringify({ sessions: { dir: "~/literal-tilde" } }), "utf8");
                const resolveScript = `
$ErrorActionPreference = 'Stop'
. ${psQuote(path.join(sandbox, "billion-context-patched", "scripts", "bili-launcher-common.ps1"))}
${psLoadFunctions([sandboxStop], ["Resolve-BiliSessionsDbPath"])}
$d1 = Resolve-BiliSessionsDir -ConfigPath ${psQuote(cfgPath)} -LauncherRoot ${psQuote(sandbox)} -EnvOverride @{}
$d2 = Resolve-BiliSessionsDir -ConfigPath ${psQuote(tildeCfg)} -LauncherRoot ${psQuote(sandbox)} -EnvOverride @{}
$db2 = Resolve-BiliSessionsDbPath -ConfigPath ${psQuote(tildeCfg)} -LauncherRoot ${psQuote(sandbox)}
[PSCustomObject]@{ d1 = $d1; d2 = $d2; db2 = $db2 } | ConvertTo-Json -Compress
`;
                const resolveRes = await runPsInlineAsync(exe, resolveScript, { cwd: sandbox, env: cleanEnv });
                assert.equal(resolveRes.status, 0, resolveRes.stderr || resolveRes.stdout);
                const resolved = JSON.parse(resolveRes.stdout.trim()) as { d1: string; d2: string; db2: string };
                assert.equal(path.normalize(resolved.d1).toLowerCase(), path.normalize(cfgDirSessions).toLowerCase());
                const expectedTilde = path.resolve(sandbox, "~/literal-tilde");
                assert.equal(path.normalize(resolved.d2).toLowerCase(), path.normalize(expectedTilde).toLowerCase());
                assert.equal(path.normalize(resolved.db2).toLowerCase(), path.normalize(path.join(expectedTilde, "index.db")).toLowerCase());
            } finally {
                rmSync(outerTmp, { recursive: true, force: true });
            }
        });
    }
});

test("WIN-2 & WIN-4: localhost config probes IPv4-only server without ::1 timeout and Start-BiliProxy passes clamped --host across normal and detached paths", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    // Part A: WIN-2 live IPv4-only server probe when bili-antigravity.json specifies "host": "localhost"
    let healthHits = 0;
    const ipv4Srv = await startMockLoopbackServer((req, res) => {
        if (req.url === "/__bili/health") {
            healthHits++;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
        }
        res.writeHead(404);
        res.end();
    });

    const dashTmp = mkdtempSync(path.join(os.tmpdir(), "bili-win2-dash-"));
    try {
        const dashPath = path.join(dashTmp, "open-bili-dashboard.cmd");
        const autoStartMarker = path.join(dashTmp, "unexpected-autostart.txt");
        copyFileSync(DASHBOARD_CMD, dashPath);
        writeFileSync(
            path.join(dashTmp, "bili-antigravity.json"),
            JSON.stringify({ host: "localhost", port: ipv4Srv.port }),
            "utf8",
        );
        writeFileSync(
            path.join(dashTmp, "launch-antigravity.ps1"),
            `param([switch]$ProxyOnly)\n[System.IO.File]::WriteAllText(${psQuote(autoStartMarker)}, 'CALLED')\nexit 0\n`,
            "utf8",
        );

        const runCmdAsync = (args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number }) =>
            new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
                const child = spawn("cmd.exe", args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"] });
                let stdout = "";
                let stderr = "";
                child.stdout?.on("data", (d) => { stdout += d.toString("utf8"); });
                child.stderr?.on("data", (d) => { stderr += d.toString("utf8"); });
                const timer = setTimeout(() => {
                    try { child.kill("SIGKILL"); } catch { /* ignore */ }
                    reject(new Error(`cmd.exe timed out`));
                }, opts.timeoutMs ?? 15_000);
                child.on("error", (err) => { clearTimeout(timer); reject(err); });
                child.on("close", (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }); });
            });

        // Node health path + PS-only (:health_ps) path must both succeed against IPv4-only server
        const sysRoot = process.env.SystemRoot ?? "C:\\Windows";
        const psOnlyPath = `${path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0")};${path.join(sysRoot, "System32")}`;
        for (const [label, env] of [
            ["node-path", { ...process.env, BILI_DASHBOARD_SKIP_OPEN: "1" }],
            ["ps51-health-path", { ...withEnvPath(psOnlyPath), BILI_DASHBOARD_SKIP_OPEN: "1" }],
        ] as const) {
            const beforeHits = healthHits;
            const res = await runCmdAsync(["/c", dashPath], { cwd: dashTmp, env });
            assert.equal(res.status, 0, `${label}: ${res.stderr || res.stdout}`);
            assert.ok(healthHits > beforeHits, `${label}: open-bili-dashboard.cmd must probe IPv4 127.0.0.1 health endpoint`);
            assert.equal(existsSync(autoStartMarker), false, `${label}: healthy IPv4 proxy must not trigger auto-start on localhost config`);
        }

        for (const exe of shells) {
            await t.test(`${exe}: WIN-2 launch-antigravity.ps1 localhost config probes IPv4 server cleanly`, async () => {
                const sandbox = mkdtempSync(path.join(os.tmpdir(), "bili-win2-launch-"));
                try {
                    copySandboxCommon(sandbox);
                    const sandboxLaunch = path.join(sandbox, "launch-antigravity.ps1");
                    copyFileSync(LAUNCH_PS1, sandboxLaunch);
                    copyFileSync(STOP_PS1, path.join(sandbox, "stop-bili-proxy.ps1"));
                    const fakeEntry = path.join(sandbox, "billion-context-patched", "dist", "index.js");
                    mkdirSync(path.dirname(fakeEntry), { recursive: true });
                    writeFileSync(fakeEntry, "// stub\n", "utf8");
                    const tOld = new Date(Date.now() - 120_000);
                    utimesSync(fakeEntry, tOld, tOld);
                    const cfgPath = path.join(sandbox, "bili-antigravity.json");
                    writeFileSync(cfgPath, JSON.stringify({ host: "localhost", port: ipv4Srv.port }), "utf8");
                    utimesSync(cfgPath, tOld, tOld);

                    const beforeHits = healthHits;
                    const wrapper = `
function Get-Process { [CmdletBinding()] param([int[]]$Id, [string[]]$Name) return @() }
function Get-CimInstance { [CmdletBinding()] param([Parameter(Position=0)][string]$ClassName, [string]$Filter) return @() }
function Get-NetTCPConnection { [CmdletBinding()] param([string]$LocalAddress, [int]$LocalPort, [string]$State) return @() }
& ${psQuote(sandboxLaunch)} -ProxyOnly
`;
                    const t0 = Date.now();
                    const res = await runPsInlineAsync(exe, wrapper, { cwd: sandbox });
                    const elapsed = Date.now() - t0;
                    assert.equal(res.status, 0, res.stderr || res.stdout);
                    assert.ok(healthHits > beforeHits, "launch-antigravity.ps1 must reach IPv4-only health server for host=localhost");
                    assert.match(res.stdout, new RegExp(`127\\.0\\.0\\.1:${ipv4Srv.port}`));
                    assert.ok(elapsed < 10_000, `localhost probe must not stall on IPv6 ::1 (elapsed=${elapsed}ms)`);
                } finally {
                    rmSync(sandbox, { recursive: true, force: true });
                }
            });

            // Part B: WIN-4 Start-BiliProxy passes clamped loopback --host in both normal and detached launch paths
            await t.test(`${exe}: WIN-4 Start-BiliProxy passes --host 127.0.0.1 even with non-loopback config and ACP_HOST`, async () => {
                for (const detached of [false, true]) {
                    const sandbox = mkdtempSync(path.join(os.tmpdir(), `bili-win4-${detached ? "det" : "std"}-`));
                    const portProbe = await startMockLoopbackServer((_req, res) => { res.writeHead(404); res.end(); });
                    const port = portProbe.port;
                    await portProbe.close();

                    const argvFile = path.join(sandbox, "child-argv.json");
                    const pidFile = path.join(sandbox, "bili-proxy.pid");
                    let childPid: number | null = null;
                    try {
                        copySandboxCommon(sandbox);
                        const sandboxLaunch = path.join(sandbox, "launch-antigravity.ps1");
                        copyFileSync(LAUNCH_PS1, sandboxLaunch);
                        copyFileSync(STOP_PS1, path.join(sandbox, "stop-bili-proxy.ps1"));
                        const fakeEntry = path.join(sandbox, "billion-context-patched", "dist", "index.js");
                        mkdirSync(path.dirname(fakeEntry), { recursive: true });
                        writeFileSync(
                            fakeEntry,
                            `
const fs = require("node:fs");
const http = require("node:http");
fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)), "utf8");
const hostIdx = process.argv.indexOf("--host");
const bindHost = hostIdx >= 0 ? process.argv[hostIdx + 1] : "MISSING";
const srv = http.createServer((req, res) => {
    if (req.url === "/__bili/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, bindHost }));
        return;
    }
    if (req.method === "POST" && req.url === "/__bili/shutdown") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        srv.close(() => process.exit(0));
        return;
    }
    res.writeHead(404);
    res.end();
});
srv.listen(${port}, bindHost === "127.0.0.1" ? "127.0.0.1" : "127.0.0.1");
`,
                            "utf8",
                        );
                        // Non-loopback host in config + ambient non-loopback ACP_HOST must both be clamped via explicit --host 127.0.0.1
                        writeFileSync(
                            path.join(sandbox, "bili-antigravity.json"),
                            JSON.stringify({ host: "192.168.1.99", port }),
                            "utf8",
                        );

                        const env: NodeJS.ProcessEnv = {
                            ...process.env,
                            ACP_HOST: "192.168.1.99",
                            BILI_FORCE_DETACHED_LAUNCH: detached ? "1" : "0",
                        };
                        // Listen on "exit" (not "close") and destroy stdio pipes immediately:
                        // in the non-detached Start-Process path, the background node proxy inherits
                        // the launcher's stdout handle until shut down, which would otherwise block "close".
                        const launchRes = await new Promise<PsRunResult>((resolve, reject) => {
                            const child = spawn(
                                exe,
                                ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", sandboxLaunch, "-ProxyOnly"],
                                { cwd: sandbox, env, stdio: ["ignore", "pipe", "pipe"] },
                            );
                            let stdout = "";
                            let stderr = "";
                            child.stdout.setEncoding("utf8");
                            child.stderr.setEncoding("utf8");
                            child.stdout.on("data", (chunk: string) => { stdout += chunk; });
                            child.stderr.on("data", (chunk: string) => { stderr += chunk; });
                            const timer = setTimeout(() => {
                                try { child.kill("SIGKILL"); } catch { /* best-effort */ }
                                child.stdout.destroy();
                                child.stderr.destroy();
                                reject(new Error(`${exe} (detached=${detached}) timed out after 25000ms`));
                            }, 25_000);
                            child.once("error", (err) => {
                                clearTimeout(timer);
                                child.stdout.destroy();
                                child.stderr.destroy();
                                reject(err);
                            });
                            child.once("exit", (code) => {
                                clearTimeout(timer);
                                setTimeout(() => {
                                    child.stdout.destroy();
                                    child.stderr.destroy();
                                    resolve({ status: code, stdout, stderr });
                                }, 50);
                            });
                        });
                        assert.equal(launchRes.status, 0, `detached=${detached}: ${launchRes.stderr || launchRes.stdout}`);
                        if (existsSync(pidFile)) {
                            const n = Number(readFileSync(pidFile, "utf8").trim());
                            if (Number.isInteger(n) && n > 0) childPid = n;
                        }
                        assert.equal(existsSync(argvFile), true, `detached=${detached}: stub proxy must record argv`);
                        const argv = JSON.parse(readFileSync(argvFile, "utf8")) as string[];
                        const hostFlagIdx = argv.indexOf("--host");
                        assert.ok(hostFlagIdx >= 0, `detached=${detached}: --host flag missing in argv: ${JSON.stringify(argv)}`);
                        assert.equal(argv[hostFlagIdx + 1], "127.0.0.1", `detached=${detached}: --host must be clamped to 127.0.0.1`);

                        // Cleanly shut down spawned stub proxy
                        await new Promise<void>((resolve) => {
                            const req = http.request({ hostname: "127.0.0.1", port, path: "/__bili/shutdown", method: "POST" }, (r) => {
                                r.resume();
                                r.on("end", () => resolve());
                            });
                            req.on("error", () => resolve());
                            req.end();
                        });
                    } finally {
                        if (childPid === null && existsSync(pidFile)) {
                            const n = Number(readFileSync(pidFile, "utf8").trim());
                            if (Number.isInteger(n) && n > 0) childPid = n;
                        }
                        if (childPid !== null) {
                            const waitDead = async (ms: number): Promise<boolean> => {
                                const deadline = Date.now() + ms;
                                while (Date.now() < deadline) {
                                    try {
                                        process.kill(childPid!, 0);
                                        await new Promise((r) => setTimeout(r, 30));
                                    } catch {
                                        return true;
                                    }
                                }
                                return false;
                            };
                            if (!(await waitDead(1_000))) {
                                try { process.kill(childPid, "SIGKILL"); } catch { /* already exited */ }
                                await waitDead(2_000);
                            }
                        }
                        rmSync(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
                    }
                }
            });
        }
    } finally {
        await ipv4Srv.close();
        rmSync(dashTmp, { recursive: true, force: true });
    }
});
