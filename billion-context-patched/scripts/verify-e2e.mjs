#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const patchedRoot = path.resolve(scriptDir, "..");
const repoRoot = path.resolve(patchedRoot, "..");
const distEntry = path.join(patchedRoot, "dist", "index.js");
const sourceConfigPath = path.join(repoRoot, "bili-antigravity.json");

function getFreePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on("error", reject);
        srv.listen(0, "127.0.0.1", () => {
            const addr = srv.address();
            if (!addr || typeof addr === "string") {
                srv.close(() => reject(new Error("failed to acquire ephemeral loopback port")));
                return;
            }
            const port = addr.port;
            srv.close((err) => (err ? reject(err) : resolve(port)));
        });
    });
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function assert(cond, message) {
    if (!cond) throw new Error(message);
}

async function waitForStatus(baseUrl, child, exitState, logs) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
        if (exitState.exited) {
            throw new Error(`proxy exited prematurely (code=${exitState.code}, signal=${exitState.signal})\n${logs.join("")}`);
        }
        try {
            const res = await fetch(`${baseUrl}/__bili/status`);
            if (res.status === 200) {
                const json = await res.json();
                return json;
            }
        } catch {
            // Still starting up; retry until deadline.
        }
        await sleep(100);
    }
    throw new Error(`timed out waiting for ${baseUrl}/__bili/status\n${logs.join("")}`);
}

async function waitForExit(child, exitState, timeoutMs) {
    if (exitState.exited) return { code: exitState.code, signal: exitState.signal };
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            child.removeListener("exit", onExit);
            reject(new Error(`proxy did not exit within ${timeoutMs}ms after /__bili/shutdown`));
        }, timeoutMs);
        const onExit = (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal });
        };
        child.once("exit", onExit);
    });
}

async function cleanupDirWithRetry(dir) {
    for (let attempt = 0; attempt < 6; attempt++) {
        try {
            rmSync(dir, { recursive: true, force: true });
            return;
        } catch {
            await sleep(120);
        }
    }
}

async function main() {
    const startMs = performance.now();
    const shouldBuild = process.argv.includes("--build");
    if (shouldBuild) {
        const npmCli = process.env.npm_execpath;
        const cmd = npmCli ? process.execPath : (process.platform === "win32" ? (process.env.ComSpec || "cmd.exe") : "npm");
        const args = npmCli ? [npmCli, "run", "build"] : (process.platform === "win32" ? ["/d", "/s", "/c", "npm run build"] : ["run", "build"]);
        const buildRes = spawnSync(cmd, args, {
            cwd: patchedRoot,
            encoding: "utf8",
            shell: false,
            windowsHide: true,
        });
        if (buildRes.error || buildRes.status !== 0) {
            if (buildRes.stdout) process.stderr.write(buildRes.stdout);
            if (buildRes.stderr) process.stderr.write(buildRes.stderr);
            throw new Error(`npm run build failed (status=${buildRes.status ?? "err"})`);
        }
    }
    if (!existsSync(distEntry)) {
        throw new Error("dist/index.js is missing — run `npm run build` first (or pass `--build`)");
    }

    const tmpRoot = mkdtempSync(path.join(tmpdir(), "bili-verify-e2e-"));
    let child = null;
    const exitState = { exited: false, code: null, signal: null };
    const logs = [];

    try {
        for (const sub of ["sessions", "data", "state", "cache", "config"]) {
            mkdirSync(path.join(tmpRoot, sub), { recursive: true });
        }
        const port = await getFreePort();
        const baseUrl = `http://127.0.0.1:${port}`;
        const rawConfig = JSON.parse(readFileSync(sourceConfigPath, "utf8").replace(/^\uFEFF/, ""));
        const sandboxConfig = {
            ...rawConfig,
            host: "127.0.0.1",
            port,
            logFile: path.join(tmpRoot, "bili-verify.log"),
        };
        const tmpConfigPath = path.join(tmpRoot, "config", "bili-antigravity.json");
        writeFileSync(tmpConfigPath, `${JSON.stringify(sandboxConfig, null, 2)}\n`, "utf8");

        const childEnv = { ...process.env };
        delete childEnv.ACP_PORT;
        delete childEnv.ACP_HOST;
        delete childEnv.BILI_UPSTREAM_PROXY;
        delete childEnv.ACP_DUMP_DIR;
        delete childEnv.ACP_LOG_FILE;
        childEnv.BILI_SESSIONS_DIR = path.join(tmpRoot, "sessions");
        childEnv.XDG_DATA_HOME = path.join(tmpRoot, "data");
        childEnv.XDG_STATE_HOME = path.join(tmpRoot, "state");
        childEnv.XDG_CACHE_HOME = path.join(tmpRoot, "cache");
        childEnv.XDG_CONFIG_HOME = path.join(tmpRoot, "config");
        childEnv.BILI_CONFIG_FILE = tmpConfigPath;
        childEnv.BILI_MESSAGE_TIMESTAMPS = "0";

        child = spawn(
            process.execPath,
            [distEntry, "start", "--host", "127.0.0.1", "--port", String(port), "--config", tmpConfigPath],
            {
                cwd: tmpRoot,
                env: childEnv,
                stdio: ["ignore", "pipe", "pipe"],
                windowsHide: true,
            },
        );
        child.stdout.on("data", (chunk) => logs.push(String(chunk)));
        child.stderr.on("data", (chunk) => logs.push(String(chunk)));
        child.on("exit", (code, signal) => {
            exitState.exited = true;
            exitState.code = code;
            exitState.signal = signal;
        });

        const statusJson = await waitForStatus(baseUrl, child, exitState, logs);
        assert(statusJson && statusJson.inFlight === 0, `expected inFlight === 0, got ${JSON.stringify(statusJson)}`);

        const evilStatus = await fetch(`${baseUrl}/__bili/status`, {
            headers: { Origin: "https://evil.example" },
        });
        assert(evilStatus.status === 403, `expected GET /__bili/status evil Origin -> 403, got ${evilStatus.status}`);

        const evilReload = await fetch(`${baseUrl}/__bili/config/reload`, {
            method: "POST",
            headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
            body: "{}",
        });
        assert(evilReload.status === 403, `expected POST /__bili/config/reload evil Origin -> 403, got ${evilReload.status}`);

        const reloadedConfig = structuredClone(sandboxConfig);
        reloadedConfig.debug = !Boolean(reloadedConfig.debug);
        const agOrigin = "https://daily-cloudcode-pa.googleapis.com";
        if (reloadedConfig.providers?.[agOrigin]?.compress) {
            const curBackoff = Number(reloadedConfig.providers[agOrigin].compress.nudgeIgnoredBackoff ?? 2);
            reloadedConfig.providers[agOrigin].compress.nudgeIgnoredBackoff = curBackoff + 1;
        }
        writeFileSync(tmpConfigPath, `${JSON.stringify(reloadedConfig, null, 2)}\n`, "utf8");

        const reloadRes = await fetch(`${baseUrl}/__bili/config/reload`, { method: "POST" });
        assert(reloadRes.status === 200, `expected POST /__bili/config/reload -> 200, got ${reloadRes.status}`);
        const reloadJson = await reloadRes.json();
        assert(
            reloadJson && reloadJson.ok === true && reloadJson.configRestartRequired === false,
            `expected ok=true and configRestartRequired=false, got ${JSON.stringify(reloadJson)}`,
        );

        const shutdownRes = await fetch(`${baseUrl}/__bili/shutdown`, { method: "POST" });
        assert(shutdownRes.status === 202, `expected POST /__bili/shutdown -> 202, got ${shutdownRes.status}`);
        const shutdownJson = await shutdownRes.json();
        assert(shutdownJson && shutdownJson.ok === true, `expected shutdown ok=true, got ${JSON.stringify(shutdownJson)}`);

        const exitResult = await waitForExit(child, exitState, 10_000);
        assert(exitResult.code === 0, `expected exit code 0, got code=${exitResult.code}, signal=${exitResult.signal}`);

        const elapsedMs = Math.round(performance.now() - startMs);
        console.log(`PASS verify:e2e (port=${port}, status=200, evilOrigin=403/403, reload=200, shutdown=202, exit=0, ${elapsedMs}ms)`);
    } finally {
        if (child && !exitState.exited) {
            try {
                child.kill("SIGKILL");
            } catch {
                // ignore
            }
            await sleep(200);
        }
        await cleanupDirWithRetry(tmpRoot);
    }
}

main().catch((err) => {
    console.error(`FAIL verify:e2e: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
});
