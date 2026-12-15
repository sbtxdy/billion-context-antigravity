import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PATCHED_DIR = path.resolve(TEST_DIR, "..");
const REPO_ROOT = path.resolve(PATCHED_DIR, "..");

const LAUNCH_PS1 = path.join(REPO_ROOT, "launch-antigravity.ps1");
const STOP_PS1 = path.join(REPO_ROOT, "stop-bili-proxy.ps1");
const COMMON_PS1 = path.join(PATCHED_DIR, "scripts", "bili-launcher-common.ps1");
const SILENT_VBS = path.join(REPO_ROOT, "launch-antigravity-silent.vbs");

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

interface PsRunResult {
    status: number | null;
    stdout: string;
    stderr: string;
}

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
            reject(new Error(`${exe} timed out after ${opts.timeoutMs ?? 25_000}ms\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
        }, opts.timeoutMs ?? 25_000);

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
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bili-w46-ps-"));
    const scriptPath = path.join(tmpDir, "runner.ps1");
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

async function getFreeLoopbackPort(): Promise<number> {
    return await new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once("error", reject);
        srv.listen(0, "127.0.0.1", () => {
            const addr = srv.address();
            if (!addr || typeof addr === "string") {
                srv.close(() => reject(new Error("failed to allocate port")));
                return;
            }
            const port = addr.port;
            srv.close(() => resolve(port));
        });
    });
}

function cleanProxyEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
        const upper = k.toUpperCase();
        if (
            upper === "HTTP_PROXY" ||
            upper === "HTTPS_PROXY" ||
            upper === "ALL_PROXY" ||
            upper === "NO_PROXY" ||
            upper === "CLOUD_CODE_URL" ||
            upper === "BILI_SESSIONS_DIR"
        ) {
            continue;
        }
        env[k] = v;
    }
    return { ...env, ...extra };
}

function copySandboxLauncher(sandboxDir: string): string {
    const dstScripts = path.join(sandboxDir, "billion-context-patched", "scripts");
    mkdirSync(dstScripts, { recursive: true });
    copyFileSync(COMMON_PS1, path.join(dstScripts, "bili-launcher-common.ps1"));
    const launchDst = path.join(sandboxDir, "launch-antigravity.ps1");
    copyFileSync(LAUNCH_PS1, launchDst);
    copyFileSync(STOP_PS1, path.join(sandboxDir, "stop-bili-proxy.ps1"));
    if (existsSync(SILENT_VBS)) {
        copyFileSync(SILENT_VBS, path.join(sandboxDir, "launch-antigravity-silent.vbs"));
    }
    return launchDst;
}

function snapshotDir(dir: string): Array<{ name: string; size: number; mtimeMs: number }> {
    return readdirSync(dir)
        .sort()
        .map((name) => {
            const st = statSync(path.join(dir, name));
            return { name, size: st.size, mtimeMs: st.mtimeMs };
        });
}

function postLoopback(port: number, urlPath: string): Promise<{ statusCode: number; body: string }> {
    return new Promise((resolve, reject) => {
        const req = http.request(
            {
                hostname: "127.0.0.1",
                port,
                path: urlPath,
                method: "POST",
                headers: { "content-type": "application/json", "content-length": "2" },
            },
            (res) => {
                let body = "";
                res.setEncoding("utf8");
                res.on("data", (chunk: string) => { body += chunk; });
                res.on("end", () => resolve({ statusCode: res.statusCode ?? 0, body }));
            },
        );
        req.once("error", reject);
        req.write("{}");
        req.end();
    });
}

test("Wave 4.6: -Diagnose performs fast read-only checks without mutating SQLite WAL/SHM and detects staleness/corruption", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    for (const exe of shells) {
        await t.test(exe, async () => {
            const sandbox = mkdtempSync(path.join(os.tmpdir(), "bili-w46-diag-ok-"));
            try {
                const launchPath = copySandboxLauncher(sandbox);
                const freePort = await getFreeLoopbackPort();
                const sessionsDir = path.join(sandbox, "sessions");
                mkdirSync(sessionsDir, { recursive: true });
                const dbPath = path.join(sessionsDir, "index.db");

                // Create a clean WAL-mode index.db and close it so no -wal/-shm sidecars exist on disk.
                const db = new DatabaseSync(dbPath);
                db.exec("PRAGMA journal_mode = WAL; CREATE TABLE sessions (id TEXT PRIMARY KEY); INSERT INTO sessions VALUES ('s1');");
                db.close();
                assert.deepEqual(readdirSync(sessionsDir), ["index.db"], "fixture starts with only index.db");

                // Create src/ and newer dist/index.js
                const srcFile = path.join(sandbox, "billion-context-patched", "src", "sample.ts");
                const distFile = path.join(sandbox, "billion-context-patched", "dist", "index.js");
                mkdirSync(path.dirname(srcFile), { recursive: true });
                mkdirSync(path.dirname(distFile), { recursive: true });
                writeFileSync(srcFile, "export const x = 1;\n", "utf8");
                writeFileSync(distFile, "// compiled bundle\n", "utf8");
                const nowMs = Date.now();
                const older = new Date(nowMs - 30_000);
                const newer = new Date(nowMs - 5_000);
                utimesSync(srcFile, older, older);
                utimesSync(distFile, newer, newer);

                // Valid JSONC config with comments + trailing commas + loopback host
                const cfgPath = path.join(sandbox, "bili-antigravity.json");
                writeFileSync(
                    cfgPath,
                    [
                        "{",
                        "  // loopback bind address",
                        '  "host": "127.0.0.1",',
                        `  "port": ${freePort},`,
                        "  /* disable auto update */",
                        '  "autoUpdate": false,',
                        "}",
                    ].join("\n"),
                    "utf8",
                );

                // Fake Antigravity executable
                const fakeAgy = path.join(sandbox, "Antigravity.exe");
                writeFileSync(fakeAgy, "stub", "utf8");

                const beforeSnap = snapshotDir(sessionsDir);
                const startedAt = Date.now();
                const res = await runPsFileAsync(
                    exe,
                    launchPath,
                    ["-Diagnose", "-AntigravityExe", fakeAgy],
                    {
                        cwd: sandbox,
                        env: cleanProxyEnv({ BILI_SESSIONS_DIR: sessionsDir }),
                    },
                );
                const elapsedMs = Date.now() - startedAt;

                assert.equal(res.status, 0, `expected exit 0 on healthy fixture: ${res.stdout}\n${res.stderr}`);
                assert.match(res.stdout, /\[PASS\] Node\.js:/);
                assert.match(res.stdout, /\[PASS\] Build: dist\/index\.js present and up to date/);
                assert.match(res.stdout, /\[PASS\] Config: bili-antigravity\.json valid JSONC, loopback-only/);
                assert.match(res.stdout, /\[PASS\] Sessions\/SQLite:.*index\.db valid SQLite3 \(WAL/);
                assert.match(res.stdout, /\[PASS\] Port:.*is free/);
                assert.match(res.stdout, /\[PASS\] Proxy Env:/);
                assert.match(res.stdout, /\[PASS\] Antigravity:/);
                assert.match(res.stdout, /Summary: 7 PASS, 0 WARN, 0 FAIL/);
                assert.ok(elapsedMs < 10_000, `diagnose should be fast, took ${elapsedMs}ms`);

                // RED LINE #4: strict zero-mutation check — must NOT create -wal/-shm or alter index.db
                const afterSnap = snapshotDir(sessionsDir);
                assert.deepEqual(afterSnap, beforeSnap, "-Diagnose must not create -wal/-shm or mutate sessions dir");

                // Stale dist/index.js produces WARN (still exits 0)
                const fresher = new Date(Date.now() + 10_000);
                utimesSync(srcFile, fresher, fresher);
                const staleRes = await runPsFileAsync(
                    exe,
                    launchPath,
                    ["-Diagnose", "-AntigravityExe", fakeAgy],
                    {
                        cwd: sandbox,
                        env: cleanProxyEnv({ BILI_SESSIONS_DIR: sessionsDir }),
                    },
                );
                assert.equal(staleRes.status, 0, "stale dist WARN should still exit 0");
                assert.match(staleRes.stdout, /\[WARN\] Build: dist\/index\.js is older than/);

                // Corrupted index.db header produces critical FAIL (exits 1)
                writeFileSync(dbPath, "not-a-sqlite-database-header-1234567890", "utf8");
                const corruptRes = await runPsFileAsync(
                    exe,
                    launchPath,
                    ["-Diagnose", "-AntigravityExe", fakeAgy],
                    {
                        cwd: sandbox,
                        env: cleanProxyEnv({ BILI_SESSIONS_DIR: sessionsDir }),
                    },
                );
                assert.equal(corruptRes.status, 1, "corrupted index.db must exit non-zero");
                assert.match(corruptRes.stdout, /\[FAIL\] Sessions\/SQLite:.*header invalid or corrupted/);
            } finally {
                rmSync(sandbox, { recursive: true, force: true });
            }
        });
    }
});

test("Wave 4.6: -Diagnose catches non-loopback host, port conflict, old Node, and redacts secrets/PII/private IPs", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    // Spawn an unrelated TCP listener from os.tmpdir() so its CommandLine has no bili/billion-context marker.
    const blockerPort = await getFreeLoopbackPort();
    const blockerReady = new Promise<{ close: () => Promise<void> }>((resolve, reject) => {
        const blocker = spawn(
            process.execPath,
            [
                "-e",
                `const net=require('net');const s=net.createServer();s.listen(${blockerPort},'127.0.0.1',()=>{console.log('BOUND');});setInterval(()=>{},10000);`,
            ],
            { cwd: os.tmpdir(), stdio: ["ignore", "pipe", "pipe"] },
        );
        let out = "";
        blocker.stdout.setEncoding("utf8");
        blocker.stdout.on("data", (c: string) => {
            out += c;
            if (out.includes("BOUND")) {
                resolve({
                    close: () =>
                        new Promise<void>((done) => {
                            blocker.once("close", () => done());
                            blocker.kill("SIGKILL");
                        }),
                });
            }
        });
        blocker.once("error", reject);
        blocker.once("close", (code) => {
            if (!out.includes("BOUND")) reject(new Error(`blocker exited early: ${code}`));
        });
    });

    const blockerHandle = await blockerReady;
    try {
        for (const exe of shells) {
            await t.test(exe, async () => {
                const sandbox = mkdtempSync(path.join(os.tmpdir(), "bili-w46-diag-fail-"));
                try {
                    const launchPath = copySandboxLauncher(sandbox);
                    const sessionsDir = path.join(sandbox, "sessions");
                    mkdirSync(sessionsDir, { recursive: true });
                    const distFile = path.join(sandbox, "billion-context-patched", "dist", "index.js");
                    mkdirSync(path.dirname(distFile), { recursive: true });
                    writeFileSync(distFile, "// bundle\n", "utf8");

                    // Non-loopback host must FAIL Red Line #1 and never leak private IP
                    const badHostIp = ["192", "168", "44", "55"].join(".");
                    writeFileSync(
                        path.join(sandbox, "bili-antigravity.json"),
                        JSON.stringify({ host: badHostIp, port: blockerPort, autoUpdate: false }),
                        "utf8",
                    );

                    // Dynamically assembled synthetic secrets to verify Red Line #3 redaction
                    const fakeGhPat = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
                    const fakeGoogKey = "AIza" + "SyDummyKey1234567890123456789012345";
                    const fakePrivIp1 = ["10", "20", "30", "40"].join(".");
                    const fakePrivIp2 = ["172", "20", "15", "9"].join(".");
                    const fakePass = "SuperSecretPass99";
                    const fakeUser = "aliceProxyUser";

                    const res = await runPsFileAsync(
                        exe,
                        launchPath,
                        ["-Diagnose", "-Port", String(blockerPort)],
                        {
                            cwd: sandbox,
                            env: cleanProxyEnv({
                                BILI_SESSIONS_DIR: sessionsDir,
                                HTTP_PROXY: `http://${fakeUser}:${fakePass}@${fakePrivIp1}:8080/proxy?token=${fakeGhPat}`,
                                HTTPS_PROXY: `https://relay.corp.internal:8443`,
                                CLOUD_CODE_URL: `http://127.0.0.1:8787/bili/https://bob:${fakePass}@${fakePrivIp2}:443/v1?key=${fakeGoogKey}`,
                            }),
                        },
                    );

                    assert.equal(res.status, 1, "critical config/port failures must exit 1");
                    assert.match(res.stdout, /\[FAIL\] Config:.*non-loopback bind host/i);
                    assert.match(res.stdout, /\[FAIL\] Port:.*occupied by non-bili process/i);
                    assert.match(res.stdout, /\[WARN\] Proxy Env:/);
                    assert.match(res.stdout, /<private-host>/);
                    assert.match(res.stdout, /\(auth redacted\)/);
                    // Nested /bili/ URL must stay clean (not mangled to /bili/<redacted-url><private-host>)
                    assert.equal(res.stdout.includes("<redacted-url><private-host>"), false, `Nested URL must not be mangled: ${res.stdout}`);
                    assert.match(res.stdout, /CLOUD_CODE_URL=http:\/\/127\.0\.0\.1:8787\/bili\/https:\/\/<private-host> \(auth redacted\)/);

                    // RED LINE #3: zero plaintext secrets, private IPs, or OS username in output
                    const combined = `${res.stdout}\n${res.stderr}`;
                    for (const forbidden of [
                        badHostIp,
                        fakePrivIp1,
                        fakePrivIp2,
                        fakePass,
                        fakeUser,
                        "relay.corp.internal",
                        fakeGhPat,
                        fakeGoogKey,
                    ]) {
                        assert.equal(
                            combined.includes(forbidden),
                            false,
                            `Diagnose output must redact "${forbidden}", got:\n${combined}`,
                        );
                    }
                    const currentUser = os.userInfo().username;
                    if (currentUser && currentUser.length >= 3) {
                        assert.equal(
                            combined.toLowerCase().includes(`\\users\\${currentUser.toLowerCase()}`),
                            false,
                            `Diagnose output must redact Windows username path for ${currentUser}`,
                        );
                    }

                    // Also verify Node < 22.13 detection + Protect-DiagnosticText unit redaction (JWT, PEM, sk- key)
                    const fakeOldNode = path.join(sandbox, "fake-node.cmd");
                    writeFileSync(fakeOldNode, "@echo off\r\necho v20.11.0\r\n", "utf8");
                    const fakeJwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJ1c2VyMTIzIn0", "sig1234567890abcdef"].join(".");
                    const fakeSk = "sk-ant-api03-" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
                    const fakePem = ["-----BEG", "IN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----EN", "D RSA PRIVATE KEY-----"].join("");

                    const unitScript = `
. ${psQuote(COMMON_PS1)}
$diag = Invoke-BiliDiagnose -LauncherDir ${psQuote(sandbox)} -RepoDir ${psQuote(path.join(sandbox, "billion-context-patched"))} -EntryJs ${psQuote(distFile)} -ConfigFile ${psQuote(path.join(sandbox, "bili-antigravity.json"))} -NodeExeOverride ${psQuote(fakeOldNode)} -SessionsDirOverride ${psQuote(sessionsDir)} -EnvOverride @{}
$nodeCheck = $diag.Checks | Where-Object { $_.Name -eq 'Node.js' } | Select-Object -First 1
$redacted = Protect-DiagnosticText -Text ("Bearer " + ${psQuote(fakeJwt)} + " " + ${psQuote(fakeSk)} + " C:\\Users\\SecretPerson\\proj " + ${psQuote(fakePem)})
$parenPath = Protect-DiagnosticText -Text "NTFS ok (C:\\Users\\OtherUser) [/home/posixuser]"
$nestedOnce = Protect-DiagnosticText -Text "CLOUD_CODE_URL=http://127.0.0.1:8787/bili/https://bob:pass@172.20.15.9:8443/v1?k=1"
$nestedTwice = Protect-DiagnosticText -Text $nestedOnce
$placeholderOnce = Protect-DiagnosticText -Text "http://127.0.0.1:8787/bili/<redacted-url> https://<private-host>:8443"
[PSCustomObject]@{
    nodeStatus      = $nodeCheck.Status
    nodeDetail      = $nodeCheck.Detail
    redacted        = $redacted
    parenPath       = $parenPath
    nestedOnce      = $nestedOnce
    nestedTwice     = $nestedTwice
    placeholderOnce = $placeholderOnce
} | ConvertTo-Json -Compress
`;
                    const unitRes = await runPsInlineAsync(exe, unitScript);
                    assert.equal(unitRes.status, 0, unitRes.stderr || unitRes.stdout);
                    const parsed = JSON.parse(unitRes.stdout.trim());
                    assert.equal(parsed.nodeStatus, "FAIL");
                    assert.match(parsed.nodeDetail, /v20\.11\.0.*below required minimum v22\.13\.0/);
                    assert.equal(parsed.redacted.includes(fakeJwt), false, "JWT must be redacted");
                    assert.equal(parsed.redacted.includes(fakeSk), false, "API key must be redacted");
                    assert.equal(parsed.redacted.includes("SecretPerson"), false, "Windows username must be redacted");
                    assert.equal(parsed.redacted.includes("MIIEowIBAAKCAQEA"), false, "PEM private key body must be redacted");
                    assert.match(parsed.redacted, /\[REDACTED:private_key_pem\]/);
                    assert.equal(parsed.parenPath, "NTFS ok (~) [~]", "closing ) and ] must be preserved after username redaction");
                    assert.equal(
                        parsed.nestedOnce,
                        "CLOUD_CODE_URL=http://127.0.0.1:8787/bili/https://<private-host>:8443 (auth redacted)",
                    );
                    assert.equal(parsed.nestedTwice, parsed.nestedOnce, "Protect-DiagnosticText must be idempotent on nested URLs");
                    assert.equal(parsed.placeholderOnce, "http://127.0.0.1:8787/bili/<redacted-url> https://<private-host>:8443");
                } finally {
                    rmSync(sandbox, { recursive: true, force: true });
                }
            });
        }
    } finally {
        await blockerHandle.close();
    }
});

test("Wave 4.6: pure .lnk Desktop & Startup shortcuts are strictly opt-in and removable in isolated temp dir", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    for (const exe of shells) {
        await t.test(exe, async () => {
            const sandbox = mkdtempSync(path.join(os.tmpdir(), "bili-w46-lnk-"));
            const targetDir = path.join(sandbox, "shortcuts");
            mkdirSync(targetDir, { recursive: true });
            const sentinelFile = path.join(targetDir, "keep-me.txt");
            writeFileSync(sentinelFile, "unrelated", "utf8");

            try {
                const launchPath = copySandboxLauncher(sandbox);
                const desktopLnk = path.join(targetDir, "Antigravity (Bili Proxy).lnk");
                const startupLnk = path.join(targetDir, "Bili Proxy (Antigravity).lnk");

                // 1. Conflicting flags fail fast without creating shortcuts
                const conflictRes = await runPsFileAsync(
                    exe,
                    launchPath,
                    ["-InstallDesktopShortcut", "-RemoveShortcuts", "-ShortcutTargetDir", targetDir],
                    { cwd: sandbox },
                );
                assert.equal(conflictRes.status, 1, "conflicting install + remove flags must fail");
                assert.equal(existsSync(desktopLnk), false);
                assert.equal(existsSync(startupLnk), false);

                // 2. Install Desktop shortcut only
                const deskRes = await runPsFileAsync(
                    exe,
                    launchPath,
                    ["-InstallDesktopShortcut", "-ShortcutTargetDir", targetDir],
                    { cwd: sandbox },
                );
                assert.equal(deskRes.status, 0, deskRes.stderr || deskRes.stdout);
                assert.equal(existsSync(desktopLnk), true, "Desktop .lnk must be created");
                assert.equal(existsSync(startupLnk), false, "Startup .lnk must NOT be created unless requested");

                // 3. Install Startup shortcut with -Supervised -NoTray and custom -Port
                const startRes = await runPsFileAsync(
                    exe,
                    launchPath,
                    ["-InstallStartupShortcut", "-Supervised", "-NoTray", "-Port", "19123", "-ShortcutTargetDir", targetDir],
                    { cwd: sandbox },
                );
                assert.equal(startRes.status, 0, startRes.stderr || startRes.stdout);
                assert.equal(existsSync(startupLnk), true, "Startup .lnk must be created");

                // Inspect both .lnk files via WScript.Shell COM
                const inspectScript = `
$ws = New-Object -ComObject WScript.Shell
try {
    $d = $ws.CreateShortcut(${psQuote(desktopLnk)})
    $s = $ws.CreateShortcut(${psQuote(startupLnk)})
    [PSCustomObject]@{
        deskTarget = $d.TargetPath
        deskArgs   = $d.Arguments
        deskWork   = $d.WorkingDirectory
        startTarget = $s.TargetPath
        startArgs   = $s.Arguments
        startWork   = $s.WorkingDirectory
        startWin    = $s.WindowStyle
    } | ConvertTo-Json -Compress
} finally {
    try { [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($ws) } catch {}
}
`;
                const inspectRes = await runPsInlineAsync(exe, inspectScript);
                assert.equal(inspectRes.status, 0, inspectRes.stderr || inspectRes.stdout);
                const meta = JSON.parse(inspectRes.stdout.trim());
                assert.match(meta.deskTarget, /wscript\.exe$/i, "default Desktop shortcut should invoke silent VBS via wscript.exe");
                assert.match(meta.deskArgs, /launch-antigravity-silent\.vbs/i);
                assert.equal(meta.deskWork.toLowerCase(), sandbox.toLowerCase());
                assert.match(meta.startTarget, /(?:pwsh|powershell)\.exe$/i);
                assert.match(meta.startArgs, /launch-antigravity\.ps1/i);
                assert.match(meta.startArgs, /-ProxyOnly/);
                assert.match(meta.startArgs, /-Supervised/);
                assert.match(meta.startArgs, /-NoTray/);
                assert.match(meta.startArgs, /-Port 19123/);
                assert.equal(meta.startWin, 7, "Startup shortcut must launch minimized (WindowStyle=7)");

                // 4. Remove shortcuts cleanly without touching unrelated files
                const rmRes = await runPsFileAsync(
                    exe,
                    launchPath,
                    ["-RemoveShortcuts", "-ShortcutTargetDir", targetDir],
                    { cwd: sandbox },
                );
                assert.equal(rmRes.status, 0, rmRes.stderr || rmRes.stdout);
                assert.equal(existsSync(desktopLnk), false, "Desktop .lnk must be removed");
                assert.equal(existsSync(startupLnk), false, "Startup .lnk must be removed");
                assert.equal(existsSync(sentinelFile), true, "Unrelated files in shortcut dir must stay untouched");

                // 5. Removing again is idempotent (exit 0)
                const rmAgain = await runPsFileAsync(
                    exe,
                    launchPath,
                    ["-RemoveShortcuts", "-ShortcutTargetDir", targetDir],
                    { cwd: sandbox },
                );
                assert.equal(rmAgain.status, 0, rmAgain.stderr || rmAgain.stdout);
            } finally {
                rmSync(sandbox, { recursive: true, force: true });
            }
        });
    }
});

test("Wave 4.6: supervisor state machine backoff/circuit-breaker and headless NotifyIcon degradation", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    for (const exe of shells) {
        await t.test(exe, async () => {
            const script = `
$ErrorActionPreference = 'Stop'
. ${psQuote(COMMON_PS1)}

$t0 = [DateTime]::new(2026, 12, 16, 0, 0, 0, [DateTimeKind]::Utc)
$st = New-SupervisorState -MaxRestartsInWindow 5 -WindowSeconds 60 -BaseDelayMs 1000 -MaxDelayMs 15000 -StableResetSeconds 60

$clean = Step-SupervisorOnExit -State $st -ExitCode 0 -RunDurationSeconds 12 -NowUtc $t0
$stopReq = Step-SupervisorOnExit -State $st -ExitCode 1 -RunDurationSeconds 2 -StopRequested $true -NowUtc $t0
$extStop = Step-SupervisorOnExit -State $st -ExitCode 1 -RunDurationSeconds 2 -PidFileRemovedExternally $true -NowUtc $t0
$peerStop = Step-SupervisorOnExit -State $st -ExitCode 3 -RunDurationSeconds 1 -HealthyPeerRunning $true -NowUtc $t0

$c1 = Step-SupervisorOnExit -State $st -ExitCode 1 -RunDurationSeconds 2 -NowUtc $t0
$c2 = Step-SupervisorOnExit -State $st -ExitCode 1 -RunDurationSeconds 2 -NowUtc ($t0.AddSeconds(5))
$c3 = Step-SupervisorOnExit -State $st -ExitCode 1 -RunDurationSeconds 2 -NowUtc ($t0.AddSeconds(10))
$c4 = Step-SupervisorOnExit -State $st -ExitCode 1 -RunDurationSeconds 2 -NowUtc ($t0.AddSeconds(15))
$c5 = Step-SupervisorOnExit -State $st -ExitCode 1 -RunDurationSeconds 2 -NowUtc ($t0.AddSeconds(20))
$c6 = Step-SupervisorOnExit -State $st -ExitCode 1 -RunDurationSeconds 2 -NowUtc ($t0.AddSeconds(25))

# Separate state: verify rolling window expiry and stable uptime backoff reset
$st2 = New-SupervisorState -MaxRestartsInWindow 2 -WindowSeconds 30 -BaseDelayMs 1000 -MaxDelayMs 15000 -StableResetSeconds 60
$r1 = Step-SupervisorOnExit -State $st2 -ExitCode 1 -RunDurationSeconds 1 -NowUtc $t0
$r2 = Step-SupervisorOnExit -State $st2 -ExitCode 1 -RunDurationSeconds 1 -NowUtc ($t0.AddSeconds(5))
$r3 = Step-SupervisorOnExit -State $st2 -ExitCode 1 -RunDurationSeconds 75 -NowUtc ($t0.AddSeconds(90))

# Headless/non-interactive NotifyIcon must degrade safely without throwing
$trayNonInteractive = New-BiliTrayNotifier -Enabled $true -Tooltip ('A' * 90)
$sent = Send-BiliTrayBalloon -Notifier $trayNonInteractive -Title 'Test' -Message 'Body' -Level 'Warning'
Close-BiliTrayNotifier -Notifier $trayNonInteractive

[PSCustomObject]@{
    cleanAction = $clean.Action
    cleanReason = $clean.Reason
    stopReqReason = $stopReq.Reason
    extStopReason = $extStop.Reason
    peerStopReason = $peerStop.Reason
    delays = @($c1.DelayMs, $c2.DelayMs, $c3.DelayMs, $c4.DelayMs, $c5.DelayMs)
    c6Action = $c6.Action
    c6Reason = $c6.Reason
    circuitOpen = $st.CircuitOpen
    resetDelay = $r3.DelayMs
    resetAction = $r3.Action
    trayAvailable = $trayNonInteractive.Available
    traySent = $sent
} | ConvertTo-Json -Compress
`;
            const res = await runPsInlineAsync(exe, script);
            assert.equal(res.status, 0, res.stderr || res.stdout);
            const out = JSON.parse(res.stdout.trim());

            assert.equal(out.cleanAction, "Stop");
            assert.equal(out.cleanReason, "clean-exit");
            assert.equal(out.stopReqReason, "stop-requested");
            assert.equal(out.extStopReason, "external-stop");
            assert.equal(out.peerStopReason, "peer-running");
            assert.deepEqual(out.delays, [1000, 2000, 4000, 8000, 15000]);
            assert.equal(out.c6Action, "CircuitBreak");
            assert.equal(out.c6Reason, "rapid-crash-limit");
            assert.equal(out.circuitOpen, true);
            assert.equal(out.resetAction, "Restart");
            assert.equal(out.resetDelay, 1000, "stable uptime after window expiry resets backoff to BaseDelayMs");
            assert.equal(out.trayAvailable, false, "-NonInteractive PowerShell session must degrade NotifyIcon cleanly");
            assert.equal(out.traySent, false);
        });
    }
});

test("Wave 4.6: -Supervised auto-restarts on crash (~1s), exits cleanly on /__bili/shutdown, and trips circuit breaker on rapid crashes", async (t) => {
    const shells = availablePowerShells();
    if (shells.length === 0) {
        t.skip("PowerShell not available");
        return;
    }

    for (const exe of shells) {
        await t.test(`${exe}: E2E crash auto-restart then clean /__bili/shutdown`, async () => {
            const sandbox = mkdtempSync(path.join(os.tmpdir(), "bili-w46-sup-e2e-"));
            const port = await getFreeLoopbackPort();
            try {
                const launchPath = copySandboxLauncher(sandbox);
                // Tripwire ensures isolated sandbox never invokes stop-bili-proxy against any external proxy (e.g. 8787)
                writeFileSync(
                    path.join(sandbox, "stop-bili-proxy.ps1"),
                    "Write-Error 'TRIPWIRE: unexpected Stop-ProxyClean in Wave 4.6 E2E sandbox'; exit 99\n",
                    "utf8",
                );
                const distDir = path.join(sandbox, "billion-context-patched", "dist");
                mkdirSync(distDir, { recursive: true });
                const runsFile = path.join(sandbox, "runs.txt");
                const crash1File = path.join(sandbox, "crash1.txt");
                const ready2File = path.join(sandbox, "ready2.txt");

                writeFileSync(
                    path.join(sandbox, "bili-antigravity.json"),
                    JSON.stringify({ host: "127.0.0.1", port, autoUpdate: false }),
                    "utf8",
                );

                // Mock proxy entry: Run #1 boots then crashes with exit(1); Run #2 serves /__bili/health and exits(0) on /__bili/shutdown.
                const mockEntry = `
const fs = require("node:fs");
const http = require("node:http");
const runsPath = ${JSON.stringify(runsFile)};
const crash1Path = ${JSON.stringify(crash1File)};
const ready2Path = ${JSON.stringify(ready2File)};
const port = ${port};
let n = 0;
try { n = Number(fs.readFileSync(runsPath, "utf8").trim()) || 0; } catch {}
n += 1;
fs.writeFileSync(runsPath, String(n), "utf8");
if (n === 1) {
    setTimeout(() => {
        fs.writeFileSync(crash1Path, String(Date.now()), "utf8");
        process.exit(1);
    }, 120);
} else {
    const srv = http.createServer((req, res) => {
        if (req.url === "/__bili/health") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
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
    srv.listen(port, "127.0.0.1", () => {
        fs.writeFileSync(ready2Path, String(Date.now()), "utf8");
    });
}
`;
                writeFileSync(path.join(distDir, "index.js"), mockEntry, "utf8");

                const supPromise = runPsFileAsync(
                    exe,
                    launchPath,
                    ["-ProxyOnly", "-Supervised", "-NoTray", "-Port", String(port)],
                    { cwd: sandbox, env: cleanProxyEnv(), timeoutMs: 35_000 },
                );

                // Wait for Run #2 to come online after Run #1 crash + ~1s restart (allowing PS 5.1 cold boot)
                const deadline = Date.now() + 25_000;
                while (!existsSync(ready2File) && Date.now() < deadline) {
                    await new Promise((r) => setTimeout(r, 100));
                }
                assert.equal(existsSync(crash1File), true, "Run #1 must have written its crash timestamp");
                assert.equal(existsSync(ready2File), true, "Supervised launcher must auto-restart after crash #1");
                const crash1Time = Number(readFileSync(crash1File, "utf8").trim());
                const ready2Time = Number(readFileSync(ready2File, "utf8").trim());
                const restartElapsed = ready2Time - crash1Time;
                assert.ok(restartElapsed >= 800 && restartElapsed < 8_000, `crash->restart elapsed ${restartElapsed}ms`);

                // Trigger graceful /__bili/shutdown; supervisor must exit 0 without spawning Run #3
                const sd = await postLoopback(port, "/__bili/shutdown");
                assert.equal(sd.statusCode, 200);

                const res = await supPromise;
                assert.equal(res.status, 0, `supervisor must exit 0 on clean shutdown: ${res.stdout}\n${res.stderr}`);
                assert.equal(Number(readFileSync(runsFile, "utf8").trim()), 2, "must not restart after clean /__bili/shutdown");
                assert.equal(existsSync(path.join(sandbox, "bili-proxy.pid")), false, "PID file must be cleaned on exit");
            } finally {
                rmSync(sandbox, { recursive: true, force: true });
            }
        });

        await t.test(`${exe}: rapid-crash circuit breaker and graceful cancel shutdown`, async () => {
            const sandbox = mkdtempSync(path.join(os.tmpdir(), "bili-w46-sup-cb-"));
            const cancelPort = await getFreeLoopbackPort();
            try {
                const crashScript = path.join(sandbox, "crash.js");
                const countFile = path.join(sandbox, "crash-count.txt");
                writeFileSync(
                    crashScript,
                    `const fs=require('node:fs');let c=0;try{c=Number(fs.readFileSync(${JSON.stringify(countFile)},'utf8'))||0}catch{};fs.writeFileSync(${JSON.stringify(countFile)},String(c+1));process.exit(2);`,
                    "utf8",
                );

                const hangScript = path.join(sandbox, "hang.js");
                const hangCountFile = path.join(sandbox, "hang-count.txt");
                writeFileSync(
                    hangScript,
                    `const fs=require('node:fs');let c=0;try{c=Number(fs.readFileSync(${JSON.stringify(hangCountFile)},'utf8'))||0}catch{};fs.writeFileSync(${JSON.stringify(hangCountFile)},String(c+1));setInterval(()=>{},60000);`,
                    "utf8",
                );

                const gracefulFlag = path.join(sandbox, "graceful.flag");
                const cancelReadyFlag = path.join(sandbox, "cancel-ready.flag");
                const cancelServerScript = path.join(sandbox, "srv.js");
                writeFileSync(
                    cancelServerScript,
                    `
const fs=require('node:fs'),http=require('node:http');
const srv=http.createServer((req,res)=>{
  if(req.url==='/_health'){res.writeHead(200);res.end('ok');return;}
  if(req.method==='POST'&&req.url==='/_shutdown'){
    fs.writeFileSync(${JSON.stringify(gracefulFlag)},'1');
    res.writeHead(200);res.end('bye');
    srv.close(()=>process.exit(0));
    return;
  }
  res.writeHead(404);res.end();
});
srv.listen(${cancelPort},'127.0.0.1',()=>fs.writeFileSync(${JSON.stringify(cancelReadyFlag)},'1'));
`,
                    "utf8",
                );

                const psCode = `
$ErrorActionPreference = 'Stop'
. ${psQuote(COMMON_PS1)}
$nodeExe = ${psQuote(process.execPath)}

# 1. Rapid-crash circuit breaker (MaxRestartsInWindow=2 => 3 spawns total: 1 initial + 2 restarts)
$cbPidFile = ${psQuote(path.join(sandbox, "cb.pid"))}
$cbRes = Invoke-BiliSupervisorLoop \`
    -StartChildCallback {
        $p = Start-Process -FilePath $nodeExe -ArgumentList ${psQuote(crashScript)} -WindowStyle Hidden -PassThru
        try { $null = $p.Handle } catch {}
        [System.IO.File]::WriteAllText($cbPidFile, "$($p.Id)\`n", [System.Text.UTF8Encoding]::new($false))
        return [PSCustomObject]@{ Proc = $p; StderrFile = ''; WrotePidFile = $true; StartError = $null }
    } \`
    -HealthCheckCallback { return $false } \`
    -PidFile $cbPidFile \`
    -Port 19991 \`
    -MaxRestartsInWindow 2 \`
    -WindowSeconds 30 \`
    -BaseDelayMs 80 \`
    -MaxDelayMs 160 \`
    -PollIntervalMs 50 \`
    -EnableTray $false \`
    -LogCallback { param($l,$m) }

# 2. Hung child hitting StartupReadyTimeoutMs must retry with backoff & trip circuit breaker (NOT misclassify as external-stop)
$hangPidFile = ${psQuote(path.join(sandbox, "hang.pid"))}
$hangRes = Invoke-BiliSupervisorLoop \`
    -StartChildCallback {
        $p = Start-Process -FilePath $nodeExe -ArgumentList ${psQuote(hangScript)} -WindowStyle Hidden -PassThru
        try { $null = $p.Handle } catch {}
        [System.IO.File]::WriteAllText($hangPidFile, "$($p.Id)\`n", [System.Text.UTF8Encoding]::new($false))
        return [PSCustomObject]@{ Proc = $p; StderrFile = ''; WrotePidFile = $true; StartError = $null }
    } \`
    -HealthCheckCallback { return $false } \`
    -PidFile $hangPidFile \`
    -Port 19992 \`
    -MaxRestartsInWindow 2 \`
    -WindowSeconds 30 \`
    -BaseDelayMs 80 \`
    -MaxDelayMs 160 \`
    -StartupReadyTimeoutMs 250 \`
    -PollIntervalMs 50 \`
    -EnableTray $false \`
    -LogCallback { param($l,$m) }

# 3. Cancel callback triggers graceful shutdown endpoint before exiting 0
$cancelPidFile = ${psQuote(path.join(sandbox, "cancel.pid"))}
$cancelRes = Invoke-BiliSupervisorLoop \`
    -StartChildCallback {
        $p = Start-Process -FilePath $nodeExe -ArgumentList ${psQuote(cancelServerScript)} -WindowStyle Hidden -PassThru
        try { $null = $p.Handle } catch {}
        [System.IO.File]::WriteAllText($cancelPidFile, "$($p.Id)\`n", [System.Text.UTF8Encoding]::new($false))
        return [PSCustomObject]@{ Proc = $p; StderrFile = ''; WrotePidFile = $true; StartError = $null }
    } \`
    -HealthCheckCallback {
        try {
            $r = Invoke-DirectLoopbackRequest @{ Uri = "http://127.0.0.1:${cancelPort}/_health"; TimeoutSec = 2 }
            return ($r.StatusCode -eq 200)
        } catch { return $false }
    } \`
    -GracefulShutdownCallback {
        try {
            $r = Invoke-DirectLoopbackRequest @{ Uri = "http://127.0.0.1:${cancelPort}/_shutdown"; Method = 'Post'; TimeoutSec = 3 }
            return ($r.StatusCode -eq 200)
        } catch { return $false }
    } \`
    -CancelCheckCallback { return (Test-Path -LiteralPath ${psQuote(cancelReadyFlag)}) } \`
    -PidFile $cancelPidFile \`
    -Port ${cancelPort} \`
    -PollIntervalMs 50 \`
    -EnableTray $false \`
    -LogCallback { param($l,$m) }

[PSCustomObject]@{
    cbExit = $cbRes.ExitCode
    cbBroken = $cbRes.CircuitBroken
    cbReason = $cbRes.StopReason
    cbRestarts = $cbRes.Restarts
    cbPidLeft = (Test-Path -LiteralPath $cbPidFile)
    hangExit = $hangRes.ExitCode
    hangBroken = $hangRes.CircuitBroken
    hangReason = $hangRes.StopReason
    hangRestarts = $hangRes.Restarts
    hangPidLeft = (Test-Path -LiteralPath $hangPidFile)
    cancelExit = $cancelRes.ExitCode
    cancelReason = $cancelRes.StopReason
    cancelPidLeft = (Test-Path -LiteralPath $cancelPidFile)
    gracefulHit = (Test-Path -LiteralPath ${psQuote(gracefulFlag)})
} | ConvertTo-Json -Compress
`;
                const res = await runPsInlineAsync(exe, psCode, { cwd: sandbox, timeoutMs: 35_000 });
                assert.equal(res.status, 0, res.stderr || res.stdout);
                const out = JSON.parse(res.stdout.trim());

                assert.equal(out.cbExit, 1);
                assert.equal(out.cbBroken, true);
                assert.equal(out.cbReason, "rapid-crash-limit");
                assert.equal(out.cbRestarts, 2);
                assert.equal(out.cbPidLeft, false);
                assert.equal(Number(readFileSync(countFile, "utf8").trim()), 3, "initial + 2 restarts before circuit break");

                assert.equal(out.hangExit, 1, "hung startup timeout must exit 1 on circuit break, not 0/external-stop");
                assert.equal(out.hangBroken, true);
                assert.equal(out.hangReason, "rapid-crash-limit");
                assert.equal(out.hangRestarts, 2);
                assert.equal(out.hangPidLeft, false);
                assert.equal(Number(readFileSync(hangCountFile, "utf8").trim()), 3, "hung child must retry 2 times before tripping circuit breaker");

                assert.equal(out.cancelExit, 0);
                assert.equal(out.cancelReason, "stop-requested");
                assert.equal(out.cancelPidLeft, false);
                assert.equal(out.gracefulHit, true, "cancel must invoke graceful /__bili/shutdown callback");
            } finally {
                rmSync(sandbox, { recursive: true, force: true });
            }
        });
    }
});
