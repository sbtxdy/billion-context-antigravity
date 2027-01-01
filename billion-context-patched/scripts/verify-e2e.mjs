#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const patchedRoot = path.resolve(scriptDir, "..");
const repoRoot = path.resolve(patchedRoot, "..");
const distEntry = path.join(patchedRoot, "dist", "index.js");
const hookFile = "antigravity-post-tool.js";
const sourceConfigPath = path.join(repoRoot, "bili-antigravity.json");

const FRESHNESS_INPUT_DIRS = ["src", "kernel/src"];
const FRESHNESS_INPUT_FILES = [
    "tsconfig.json",
    "tsup.config.ts",
    "package.json",
    "kernel/tsup.config.ts",
    "kernel/package.json",
    "kernel/tsconfig.json",
];

export function checkDistFreshness(rootDir = patchedRoot) {
    let distMtimeMs = Infinity;
    let oldestEntry;
    for (const file of ["index.js", hookFile]) {
        const entry = path.join(rootDir, "dist", file);
        if (!existsSync(entry) || !statSync(entry).isFile()) {
            return {
                ok: false,
                reason: "missing",
                message: `dist/${file} is missing — run \`npm run build\` first (or pass \`--build\`)`,
            };
        }
        const { mtimeMs } = statSync(entry);
        if (mtimeMs < distMtimeMs) {
            distMtimeMs = mtimeMs;
            oldestEntry = file;
        }
    }
    let checkedFiles = 0;
    let newestFile = null;
    let newestMtimeMs = 0;

    const consider = (absPath, relPath) => {
        if (!existsSync(absPath)) return;
        const st = statSync(absPath);
        if (!st.isFile()) return;
        checkedFiles++;
        if (st.mtimeMs > newestMtimeMs) {
            newestMtimeMs = st.mtimeMs;
            newestFile = relPath;
        }
    };

    const walk = (absDir, relPrefix) => {
        if (!existsSync(absDir)) return;
        for (const ent of readdirSync(absDir, { withFileTypes: true })) {
            if (ent.name === "node_modules" || ent.name === "dist" || ent.name === ".git") continue;
            const full = path.join(absDir, ent.name);
            const rel = `${relPrefix}/${ent.name}`;
            if (ent.isDirectory()) walk(full, rel);
            else if (ent.isFile()) consider(full, rel);
        }
    };

    for (const relDir of FRESHNESS_INPUT_DIRS) walk(path.join(rootDir, relDir), relDir);
    for (const relFile of FRESHNESS_INPUT_FILES) consider(path.join(rootDir, relFile), relFile);

    if (newestFile && newestMtimeMs > distMtimeMs) {
        return {
            ok: false,
            reason: "stale",
            checkedFiles,
            newestFile,
            distMtimeMs,
            newestMtimeMs,
            message: `dist/${oldestEntry} is stale (older than ${newestFile}) — run \`npm run build\` first (or pass \`--build\`)`,
        };
    }
    return { ok: true, reason: "fresh", checkedFiles, newestFile, distMtimeMs, newestMtimeMs };
}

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

const CRC32_TABLE = (() => {
    const tbl = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let j = 0; j < 8; j++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        tbl[i] = c >>> 0;
    }
    return tbl;
})();

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
    const typeBuf = Buffer.from(type, "ascii");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/** Zero-dependency RGBA PNG fixture builder (store-mode zlib so downscaling
 *  produces an unmistakable >95% byte reduction while keeping pixel count tiny
 *  and Jimp decode/resize fast). */
function makeValidPngBase64(width, height) {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // 8-bit depth
    ihdr[9] = 6; // RGBA
    const stride = 1 + width * 4;
    const raw = Buffer.alloc(height * stride);
    for (let y = 0; y < height; y++) {
        const rowOff = y * stride;
        raw[rowOff] = 0; // filter: None
        for (let x = 0; x < width; x++) {
            const px = rowOff + 1 + x * 4;
            raw[px] = 0x20;
            raw[px + 1] = 0x40;
            raw[px + 2] = 0x60;
            raw[px + 3] = 0xff;
        }
    }
    const idat = deflateSync(raw, { level: 0 });
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk("IHDR", ihdr),
        pngChunk("IDAT", idat),
        pngChunk("IEND", Buffer.alloc(0)),
    ]).toString("base64");
}

function hasOptionalJimp() {
    try {
        createRequire(import.meta.url).resolve("jimp");
        return true;
    } catch {
        return false;
    }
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

function startMockV1Upstream() {
    const received = [];
    let foldServed = false;
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            let parsed = null;
            try {
                parsed = JSON.parse(raw);
            } catch {
                // keep null
            }
            received.push({ method: req.method, url: req.url, raw, parsed });
            res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
            const contents = parsed?.request?.contents ?? [];
            const foldFixture = contents.some(item => item.parts?.some(part => part.text?.includes("VERIFY_FOLD_INPUT")));
            let parts = [{ text: "VERIFY_E2E_V1_OK" }];
            if (foldFixture && !foldServed) {
                const refs = [...JSON.stringify(contents).matchAll(/<acp[^>]*>\s*(m\d+)\s*<\/acp>/g)].map(m => m[1]);
                if (refs.length >= 12) {
                    parts = [{ thoughtSignature: "verify-e2e-signature", functionCall: {
                        id: "verify-fold", name: "compress", args: { content: [{
                            startId: refs[1], endId: refs[7], topic: "Fixture history",
                            summary: "VERIFY_FOLD_SUMMARY. The earlier turns established the numbered fixture records and confirmed that the proxy forwards each record in chronological order.",
                        }] },
                    } }];
                    foldServed = true;
                }
            }
            res.end(
                `data: ${JSON.stringify({
                    response: {
                        candidates: [
                            {
                                content: { role: "model", parts },
                                finishReason: "STOP",
                            },
                        ],
                        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 12, totalTokenCount: 132 },
                    },
                })}\n\n`,
            );
        });
    });
    return new Promise((resolve, reject) => {
        server.on("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const addr = server.address();
            if (!addr || typeof addr === "string") {
                server.close(() => reject(new Error("failed to bind mock v1internal upstream")));
                return;
            }
            resolve({ server, port: addr.port, received });
        });
    });
}

async function closeHttpServer(server) {
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
}

function verifyPostToolHook() {
    const hook = realpathSync(path.join(patchedRoot, "dist", hookFile));
    function run(input, ...args) {
        const child = spawnSync(process.execPath, [hook, ...args], {
            input, encoding: "utf8", windowsHide: true, timeout: 5000, shell: false,
        });
        if (child.error || child.status !== 0 || child.stderr) throw new Error("native hook process failed");
        return JSON.parse(child.stdout);
    }
    const spec = run("", "--config")["bili-numbered-search"]?.PostToolUse?.[0];
    const handler = spec?.hooks?.[0];
    const quote = p => process.platform === "win32" ? '"' + p + '"' : "'" + p.replaceAll("'", "'\\''") + "'";
    const expected = [process.execPath, hook].map(quote).join(" ");
    if (spec?.matcher !== "run_command" || handler?.type !== "command" || handler.command !== expected) {
        throw new Error("missing native PostToolUse hook configuration");
    }
    const file = "src/some-project/long-directory-name/example.ts:";
    const rows = Array.from({ length: 32 }, (_, i) => (i + 1) + ":样本 " + i);
    const header = "Command exited with code 0.\n\n";
    const event = { hookEventName: "PostToolUse", error: "", toolCall: { name: "run_command",
        args: { CommandLine: "rg -nH example src" } }, result: header + rows.map(r => file + r).join("\n") };
    const out = run(JSON.stringify(event));
    if (out.overwriteResult !== header + file + "\n" + rows.join("\n")) throw new Error("native search grouping failed");
    // Exercise the exact, verified command via the host shell (cmd.exe on
    // Windows, sh elsewhere). Tool arguments and output travel only on stdin.
    const launched = spawnSync(handler.command, {
        input: JSON.stringify(event), encoding: "utf8", windowsHide: true, timeout: 5000, shell: true,
    });
    if (launched.error || launched.status !== 0 || launched.stderr ||
        JSON.parse(launched.stdout).overwriteResult !== out.overwriteResult) {
        throw new Error("configured PostToolUse shell command did not reproduce the direct hook result");
    }
    for (const input of ["{", Buffer.from([0xff]), " ".repeat(1024 * 1024) + JSON.stringify(event),
        JSON.stringify({ ...event, result: out.overwriteResult }), JSON.stringify({ ...event, error: "failed" })]) {
        if (Object.keys(run(input)).length) throw new Error("native hook unexpectedly changed unsupported output");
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
    const allowStaleDist = process.argv.includes("--allow-stale-dist");
    const freshness = checkDistFreshness(patchedRoot);
    if (!freshness.ok && (freshness.reason === "missing" || !allowStaleDist)) {
        throw new Error(freshness.message);
    }
    verifyPostToolHook();

    const tmpRoot = mkdtempSync(path.join(tmpdir(), "bili-verify-e2e-"));
    let child = null;
    let mockUpstream = null;
    const exitState = { exited: false, code: null, signal: null };
    const logs = [];

    try {
        for (const sub of ["sessions", "data", "state", "cache", "config"]) {
            mkdirSync(path.join(tmpRoot, sub), { recursive: true });
        }
        mockUpstream = await startMockV1Upstream();
        const port = await getFreePort();
        const baseUrl = `http://127.0.0.1:${port}`;
        const logFilePath = path.join(tmpRoot, "bili-verify.log");
        const rawConfig = JSON.parse(readFileSync(sourceConfigPath, "utf8").replace(/^\uFEFF/, ""));
        const sandboxConfig = {
            ...rawConfig,
            host: "127.0.0.1",
            port,
            debug: false,
            logFile: logFilePath,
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

        // Loopback connectivity & allowlist check: localhost + [::1] Origin must be accepted.
        const localhostRes = await fetch(`http://localhost:${port}/__bili/status`);
        assert(localhostRes.status === 200, `expected GET http://localhost:${port}/__bili/status -> 200, got ${localhostRes.status}`);
        const ipv6OriginRes = await fetch(`${baseUrl}/__bili/status`, {
            headers: { Origin: `http://[::1]:${port}` },
        });
        assert(ipv6OriginRes.status === 200, `expected GET /__bili/status [::1] Origin -> 200, got ${ipv6OriginRes.status}`);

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

        // 1. Dashboard UI & health endpoints smoke check
        const uiRes = await fetch(`${baseUrl}/__bili/`);
        assert(uiRes.status === 200, `expected GET /__bili/ -> 200, got ${uiRes.status}`);
        const uiHtml = await uiRes.text();
        assert(
            uiHtml.includes('id="ag-gc-btn"') && uiHtml.includes('id="ag-health-storage"'),
            "expected dashboard HTML to contain Antigravity health and safe GC controls",
        );
        const scriptBodies = [...uiHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
        assert(scriptBodies.length >= 1, "expected at least one inline <script> block in GET /__bili/ HTML");
        let totalScriptChars = 0;
        for (let i = 0; i < scriptBodies.length; i++) {
            const scriptBody = scriptBodies[i];
            totalScriptChars += scriptBody.length;
            try {
                // Validate the minified WEB_CLIENT JS actually emitted by dist/index.js
                new Function(scriptBody);
            } catch (err) {
                throw new Error(
                    `GET /__bili/ <script>[${i}] failed syntax validation: ${err instanceof Error ? err.message : String(err)}`,
                );
            }
        }
        assert(totalScriptChars > 1000, `expected non-trivial dashboard <script> body, got ${totalScriptChars} chars`);
        // A minifier can turn an inline function call into a valid declaration
        // followed by a comma expression. Exercise the actual bundled client.
        const { tsImport } = await import("tsx/esm/api");
        const { runWebClient, waitFor } = await tsImport("../tests/web-trajectory-harness.ts", import.meta.url);
        const overviewRes = await fetch(`${baseUrl}/__bili/overview`);
        assert(overviewRes.ok, "expected dashboard overview data");
        const overview = await overviewRes.json();
        assert(overview.contextRetrieval?.prefetch?.completed === 0, "expected fresh retrieval counters");
        const { els } = runWebClient({
            hash: "#/overview", script: scriptBodies.join("\n"),
            fetchImpl: async url => ({ ok: true, status: 200, json: async () => url.endsWith("/overview") ? overview : {} }),
        });
        await waitFor(() => els.get("st-sessions")?.textContent === String(overview.overview.sessions));
        assert(els.get("rt-overview")?.hidden === false && els.get("rt-forecast")?.textContent === "0 / 0",
            "bundled dashboard did not render retrieval metrics");

        const dashHealthRes = await fetch(`${baseUrl}/__bili/dashboard-health`);
        assert(dashHealthRes.status === 200, `expected GET /__bili/dashboard-health -> 200, got ${dashHealthRes.status}`);
        const dashHealth = await dashHealthRes.json();
        assert(dashHealth && dashHealth.ok === true && dashHealth.storage !== undefined, `unexpected dashboard-health: ${JSON.stringify(dashHealth)}`);

        // 2. End-to-end Google v1internal SSE forwarding through /bili/ tunnel (Antigravity route shape)
        const v1ConvId = "e2e00001-0000-4000-8000-000000000001";
        const v1ReqBody = {
            project: "verify-e2e-project",
            model: "gemini-4-neon-xhigh",
            request: {
                systemInstruction: {
                    parts: [{ text: `Conversation ID: ${v1ConvId}\nYou are a verification assistant.` }],
                },
                contents: [{ role: "user", parts: [{ text: "Ping verify:e2e v1internal tunnel." }] }],
                tools: [{ functionDeclarations: [{ name: "read_file", description: "Read a file" }] }],
            },
        };
        const v1Url = `${baseUrl}/bili/http://127.0.0.1:${mockUpstream.port}/v1internal:streamGenerateContent?alt=sse`;
        const v1Res = await fetch(v1Url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(v1ReqBody),
        });
        assert(v1Res.status === 200, `expected v1internal SSE forward -> 200, got ${v1Res.status}`);
        const v1Sse = await v1Res.text();
        assert(v1Sse.includes("VERIFY_E2E_V1_OK"), `expected mock upstream SSE response, got: ${v1Sse.slice(0, 300)}`);
        assert(mockUpstream.received.length === 1, `expected 1 forwarded upstream request, got ${mockUpstream.received.length}`);
        const forwarded = mockUpstream.received[0];
        assert(
            forwarded.raw.includes("<acp ") && forwarded.raw.includes('"compress"'),
            "expected forwarded v1internal payload to include injected <acp> tags and compress tool",
        );

        const sessionsRes = await fetch(`${baseUrl}/__bili/sessions`);
        assert(sessionsRes.status === 200, `expected GET /__bili/sessions -> 200, got ${sessionsRes.status}`);
        const sessionsText = await sessionsRes.text();
        assert(sessionsText.includes(v1ConvId), `expected forwarded v1internal session ${v1ConvId} in /__bili/sessions`);

        // 2b. Session detail, warn-filtered logs, and online SQLite backup smoke checks (all sandboxed)
        const detailRes = await fetch(`${baseUrl}/__bili/sessions/${encodeURIComponent(v1ConvId)}/detail`);
        assert(detailRes.status === 200, `expected GET /__bili/sessions/<id>/detail -> 200, got ${detailRes.status}`);
        const detailJson = await detailRes.json();
        assert(
            detailJson && detailJson.id === v1ConvId && detailJson.handoffHtml === "",
            `unexpected session detail payload: id=${detailJson?.id}, handoffHtmlLen=${String(detailJson?.handoffHtml ?? "").length}`,
        );

        const backupRes = await fetch(`${baseUrl}/__bili/storage/backup`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ keep: 2 }),
        });
        assert(backupRes.status === 200, `expected POST /__bili/storage/backup -> 200, got ${backupRes.status}`);
        const backupJson = await backupRes.json();
        assert(
            backupJson && backupJson.ok === true && typeof backupJson.path === "string" && existsSync(backupJson.path) && backupJson.bytes > 0,
            `unexpected backup response: ${JSON.stringify(backupJson)}`,
        );
        const resolvedTmpRoot = realpathSync(tmpRoot).toLowerCase();
        const resolvedBackupPath = realpathSync(backupJson.path).toLowerCase();
        assert(
            resolvedBackupPath.startsWith(resolvedTmpRoot),
            `sandbox backup escaped tmpRoot: ${backupJson.path}`,
        );

        // 3. Hot reload and runtime effect verification (toggle debug=true and observe Google debug logs on next request)
        const reloadedConfig = structuredClone(sandboxConfig);
        reloadedConfig.debug = true;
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

        const v1Res2 = await fetch(v1Url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(v1ReqBody),
        });
        assert(v1Res2.status === 200, `expected post-reload v1internal forward -> 200, got ${v1Res2.status}`);
        await v1Res2.text();
        let postReloadLog = "";
        const logDeadline = Date.now() + 2_000;
        while (Date.now() < logDeadline) {
            postReloadLog = existsSync(logFilePath) ? readFileSync(logFilePath, "utf8") : logs.join("");
            if (postReloadLog.includes("[debug] INCOMING protocol=google(v1internal)") && postReloadLog.includes("[debug] tools=[")) break;
            await sleep(50);
        }
        assert(
            postReloadLog.includes("[debug] INCOMING protocol=google(v1internal)") && postReloadLog.includes("[debug] tools=["),
            "expected hot-reloaded debug=true to emit Google v1internal debug logs",
        );

        const warnLogsRes = await fetch(`${baseUrl}/__bili/logs?level=warn`);
        assert(warnLogsRes.status === 200, `expected GET /__bili/logs?level=warn -> 200, got ${warnLogsRes.status}`);
        const warnLogsJson = await warnLogsRes.json();
        assert(
            warnLogsJson && Array.isArray(warnLogsJson.lines) && typeof warnLogsJson.total === "number" && typeof warnLogsJson.shown === "number",
            `unexpected /__bili/logs?level=warn payload: ${JSON.stringify(warnLogsJson).slice(0, 300)}`,
        );
        const leakedNonWarn = warnLogsJson.lines.find((line) => /\s\[(debug|info)\]\s/i.test(line));
        assert(!leakedNonWarn, `/__bili/logs?level=warn leaked non-warn line: ${leakedNonWarn}`);

        // A rejected reload must preserve both runtime routes and the last accepted reload metadata.
        for (const invalid of ['{"debug":false,,}', JSON.stringify({ compress: { injectTool: 7 } })]) {
            writeFileSync(tmpConfigPath, invalid, "utf8");
            const rejected = await fetch(`${baseUrl}/__bili/config/reload`, { method: "POST" });
            assert(rejected.status === 400 && (await rejected.json()).ok === false, "invalid reload must be rejected");
            const stillLive = await fetch(v1Url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(v1ReqBody) });
            await stillLive.text();
            assert(stillLive.ok && mockUpstream.received.at(-1).raw.includes('"compress"'), "invalid reload lost live tool configuration");
        }
        writeFileSync(tmpConfigPath, JSON.stringify(reloadedConfig), "utf8");

        // Compare PUT's file-to-file delta with reload's boot-to-current result, then return to boot.
        for (const [changedPort, expectedRestart] of [[port === 65535 ? port - 1 : port + 1, true], [port, false]]) {
            const file = JSON.stringify({ ...reloadedConfig, port: changedPort });
            const put = await fetch(`${baseUrl}/__bili/config`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ file }) });
            const putResult = await put.json();
            assert(put.ok && putResult.restartKeys?.includes("port"), "PUT must see the port transition in both directions");
            const reload = await fetch(`${baseUrl}/__bili/config/reload`, { method: "POST" });
            assert(reload.ok && (await reload.json()).configRestartRequired === expectedRestart, "reload must compare the same key with boot");
        }

        const foldBody = structuredClone(v1ReqBody);
        foldBody.request.systemInstruction.parts[0].text = "Conversation ID: e2e00002-0000-4000-8000-000000000002";
        foldBody.request.contents = Array.from({ length: 25 }, (_, i) => ({
            role: i % 2 ? "model" : "user", parts: [{ text: "VERIFY_FOLD_INPUT_" + i + " " + ("fixture record " + i + ". ").repeat(420) }],
        }));
        const postFold = async () => {
            const r = await fetch(v1Url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(foldBody) });
            assert(r.ok && (await r.text()).includes("VERIFY_E2E_V1_OK"), "folded turn must reach a terminal reply");
        };
        await postFold();
        assert(mockUpstream.received.at(-1).raw.includes("VERIFY_FOLD_SUMMARY"), "internal tool round must forward the new summary");
        foldBody.request.contents.push({ role: "model", parts: [{ text: "ok" }] }, { role: "user", parts: [{ text: "continue" }] });
        await postFold();
        const followUp = mockUpstream.received.at(-1).raw;
        assert(followUp.includes("VERIFY_FOLD_SUMMARY") && !followUp.includes("VERIFY_FOLD_INPUT_4 "), "client resend must retain the fold");

        // 4. Bundled inline image-rescale smoke check (1600x8 exceeds 1536px maxDim while decoding in ms)
        const imgReqBody = structuredClone(v1ReqBody);
        imgReqBody.request.systemInstruction.parts[0].text = "Conversation ID: e2e00003-0000-4000-8000-000000000003";
        imgReqBody.request.contents = [
            {
                role: "user",
                parts: [
                    { text: "Verify inline PNG image-rescale worker path." },
                    { inlineData: { mimeType: "image/png", data: makeValidPngBase64(1600, 8) } },
                ],
            },
        ];
        const imgRes = await fetch(v1Url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(imgReqBody),
        });
        assert(imgRes.status === 200, `expected inline image v1internal forward -> 200, got ${imgRes.status}`);
        const imgSse = await imgRes.text();
        assert(imgSse.includes("VERIFY_E2E_V1_OK"), `expected mock upstream SSE after image request, got: ${imgSse.slice(0, 300)}`);
        const imgForwarded = mockUpstream.received.at(-1).raw;
        if (hasOptionalJimp()) {
            assert(
                imgForwarded.includes("[bili][resized]"),
                "expected bundled image-rescale worker (with optional jimp present) to downscale 1600x8 PNG and attach [bili][resized] note",
            );
        }
        const imgLogText = existsSync(logFilePath) ? readFileSync(logFilePath, "utf8") : logs.join("");
        for (const badSignal of ["rescale worker error", "failed to spawn rescale worker", "rescale worker timed out"]) {
            assert(!imgLogText.includes(badSignal), `image-rescale worker reported failure (${badSignal})`);
        }

        // 5. Sandboxed POST /__bili/storage/compact smoke check (archive idle sandbox sessions first
        //    so SQLite has real free pages and compact MUST spawn bundled MAINT_WORKER_SOURCE under dist/index.js)
        await sleep(30);
        const gcRes = await fetch(`${baseUrl}/__bili/storage/gc`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ archiveAfterDays: 1e-7 }),
        });
        assert(gcRes.status === 200, `expected POST /__bili/storage/gc -> 200, got ${gcRes.status}`);
        const gcJson = await gcRes.json();
        assert(
            gcJson && gcJson.ok === true && typeof gcJson.archived === "number" && gcJson.archived >= 1,
            `expected sandbox gc to archive at least 1 idle session before compact, got ${JSON.stringify(gcJson)}`,
        );

        const compactRes = await fetch(`${baseUrl}/__bili/storage/compact`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ vacuum: "full", batchSize: 50, keepBackups: 2 }),
        });
        assert(compactRes.status === 200, `expected POST /__bili/storage/compact -> 200, got ${compactRes.status}`);
        const compactJson = await compactRes.json();
        assert(
            compactJson
                && compactJson.ok === true
                && compactJson.aborted !== true
                && compactJson.vacuumed === "full"
                && typeof compactJson.bytesAfter === "number"
                && compactJson.bytesAfter > 0,
            `expected compact to execute MAINT_WORKER_SOURCE full vacuum cleanly, got: ${JSON.stringify(compactJson)}`,
        );
        if (typeof compactJson.backupPath === "string") {
            const resolvedCompactBackup = realpathSync(compactJson.backupPath).toLowerCase();
            assert(resolvedCompactBackup.startsWith(resolvedTmpRoot), `sandbox compact backup escaped tmpRoot: ${compactJson.backupPath}`);
        }

        const shutdownRes = await fetch(`${baseUrl}/__bili/shutdown`, { method: "POST" });
        assert(shutdownRes.status === 202, `expected POST /__bili/shutdown -> 202, got ${shutdownRes.status}`);
        const shutdownJson = await shutdownRes.json();
        assert(shutdownJson && shutdownJson.ok === true, `expected shutdown ok=true, got ${JSON.stringify(shutdownJson)}`);

        const exitResult = await waitForExit(child, exitState, 10_000);
        assert(exitResult.code === 0, `expected exit code 0, got code=${exitResult.code}, signal=${exitResult.signal}`);

        const elapsedMs = Math.round(performance.now() - startMs);
        console.log(`PASS verify:e2e (port=${port}, loopback=127/localhost/::1, status=200, ui=200+js-ok, detail=200, logs:warn=200, backup=200, compact=200(vacuum=${compactJson.vacuumed}), imageRescale=ok, v1internal=ok, fold+resend=ok, evilOrigin=403/403, reload=400/200+live, restartKeys=roundtrip, shutdown=202, exit=0, ${elapsedMs}ms)`);
    } finally {
        await closeHttpServer(mockUpstream?.server);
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

const invoked = process.argv[1];
const isMain = !!invoked && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(invoked);
if (isMain) {
    main().catch((err) => {
        console.error(`FAIL verify:e2e: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    });
}
