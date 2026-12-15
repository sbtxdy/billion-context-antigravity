#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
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
    const entry = path.join(rootDir, "dist", "index.js");
    if (!existsSync(entry)) {
        return {
            ok: false,
            reason: "missing",
            message: "dist/index.js is missing — run `npm run build` first (or pass `--build`)",
        };
    }
    const distMtimeMs = statSync(entry).mtimeMs;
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
            message: `dist/index.js is stale (older than ${newestFile}) — run \`npm run build\` first (or pass \`--build\`)`,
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

        const shutdownRes = await fetch(`${baseUrl}/__bili/shutdown`, { method: "POST" });
        assert(shutdownRes.status === 202, `expected POST /__bili/shutdown -> 202, got ${shutdownRes.status}`);
        const shutdownJson = await shutdownRes.json();
        assert(shutdownJson && shutdownJson.ok === true, `expected shutdown ok=true, got ${JSON.stringify(shutdownJson)}`);

        const exitResult = await waitForExit(child, exitState, 10_000);
        assert(exitResult.code === 0, `expected exit code 0, got code=${exitResult.code}, signal=${exitResult.signal}`);

        const elapsedMs = Math.round(performance.now() - startMs);
        console.log(`PASS verify:e2e (port=${port}, loopback=127/localhost/::1, status=200, ui=200, detail=200, logs:warn=200, backup=200, v1internal=ok, fold+resend=ok, evilOrigin=403/403, reload=400/200+live, restartKeys=roundtrip, shutdown=202, exit=0, ${elapsedMs}ms)`);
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
