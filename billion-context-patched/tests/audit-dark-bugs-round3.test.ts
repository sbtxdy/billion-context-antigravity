import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { createCore, createInitialState, defaultConfig, type Config, type CoreMessage } from "acp-kernel";
import { buildCompressSystemPrompt } from "../src/compress-tool.ts";
import type { ProxyOptions } from "../src/config.ts";
import {
    _resetAffinityPersistForTest,
    forgetAffinitySessions,
    hydrateAffinityUnified,
} from "../src/affinity-persist.ts";
import { createGoogleAdapter, runCompressLoop, type LoopCtx } from "../src/loop/index.ts";
import {
    SessionStore,
    _resetStoreForTest,
    _setStoreForTest,
    relPathFor,
} from "../src/persist.ts";
import { prefixAffinity } from "../src/prefix-affinity.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { startServer } from "../src/server.ts";
import { preflightCompressIfNeeded } from "../src/server/preflight-gate.ts";
import { registerRequestAbort } from "../src/server/request-liveness.ts";
import { resolveUpstream } from "../src/server/routing.ts";
import { gcSessionFiles } from "../src/session-gc.ts";
import {
    _resetSessionsForTest,
    getSession,
    markDirty,
    peekSession,
    snapshotMessages,
    type Session,
} from "../src/session.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { _resetUpstreamCircuitsForTest, recordUpstreamCircuitFailure } from "../src/upstream-alerts.ts";
import { handleConfigPut } from "../src/web/api.ts";
import { rmrf } from "./tmp-rm.ts";

const REPO_ROOT = path.resolve(process.cwd(), "..");
const LAUNCH_PS1 = path.join(REPO_ROOT, "launch-antigravity.ps1");
const STOP_PS1 = path.join(REPO_ROOT, "stop-bili-proxy.ps1");
const COMMON_PS1 = path.join(REPO_ROOT, "billion-context-patched", "scripts", "bili-launcher-common.ps1");

function makeBaseOpts(port: number): ProxyOptions {
    return {
        port,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1:1",
        routes: {},
        proxy: "",
        proxyMode: "direct",
        proxySource: "direct",
        modelContextLimit: 400_000,
        kernelConfig: defaultConfig(400_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    };
}

function adminReq(
    port: number,
    method: string,
    reqPath: string,
    body?: unknown,
): Promise<{ status: number; body: string; json: Record<string, unknown> }> {
    const { promise, resolve, reject } = Promise.withResolvers<{ status: number; body: string; json: Record<string, unknown> }>();
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
        {
            host: "127.0.0.1",
            port,
            method,
            path: reqPath,
            headers: {
                host: `127.0.0.1:${port}`,
                ...(payload !== undefined ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) } : {}),
            },
        },
        (res) => {
            let text = "";
            res.on("data", (c: Buffer) => { text += c.toString("utf8"); });
            res.on("end", () => {
                let parsed: Record<string, unknown> = {};
                try { parsed = JSON.parse(text) as Record<string, unknown>; } catch { /* leave empty */ }
                resolve({ status: res.statusCode ?? 0, body: text, json: parsed });
            });
        },
    );
    req.once("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
    return promise;
}

function sse(obj: Record<string, unknown>): string {
    return `data: ${JSON.stringify(obj)}\n\n`;
}

function candidateFrame(parts: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        candidates: [{
            index: 0,
            content: { role: "model", parts },
            ...extra,
        }],
    };
}

function streamOf(text: string): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(new TextEncoder().encode(text));
            controller.close();
        },
    });
}

function makeLoopCtx(id: string): LoopCtx {
    return {
        core: createCore(),
        config: { modelContextLimit: 200_000 } as Config,
        messages: [],
        session: {
            id,
            meta: {},
            stats: {
                requests: 0,
                tokensSaved: 0,
                inputTokens: 0,
                cachedTokens: 0,
                outputTokens: 0,
                cacheSamples: 0,
                lastInputTokens: 0,
                contextTokens: 0,
                compressCreditTokens: 0,
                retrieveCalls: 0,
                retrieveHits: 0,
                retrieveMisses: 0,
                storedBytes: 0,
                storeBytesSaved: 0,
                rangeRestores: 0,
            },
            metadata: {},
            state: createInitialState(),
            createdAt: Date.now(),
            lastSeen: Date.now(),
            blockContents: new Map(),
            inFlight: 0,
            persisted: false,
            pendingRetrievals: [],
        },
        log: () => {},
    };
}

function psQuote(s: string): string {
    return `'${s.replace(/'/g, "''")}'`;
}

function runPsAsync(exe: string, script: string, opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<{ status: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        const child = spawn(exe, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], {
            cwd: opts.cwd,
            env: opts.env,
            stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
        child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
        const timer = setTimeout(() => {
            child.kill();
            reject(new Error(`${exe} timed out`));
        }, 25_000);
        child.on("error", (err) => {
            clearTimeout(timer);
            reject(err);
        });
        child.on("close", (code) => {
            clearTimeout(timer);
            resolve({ status: code ?? -1, stdout, stderr });
        });
    });
}

// ---------------------------------------------------------------------------
// R3-1: Google empty-text thought frame carrying thoughtSignature keeps thought:true
// ---------------------------------------------------------------------------

test("R3-1: empty-text Google thoughtSignature part preserves thought:true across compress loop round 2", async () => {
    const body: Record<string, unknown> = {
        contents: [{ role: "user", parts: [{ text: "orig" }] }],
        tools: [{ functionDeclarations: [{ name: "acp_status", description: "status" }] }],
        generationConfig: { maxOutputTokens: 8192 },
    };

    const runCase = async (round1Parts: Array<Record<string, unknown>>, sid: string) => {
        const round1 = [
            sse(candidateFrame(round1Parts, { finishReason: "STOP" })),
        ].join("");
        const round2 = [
            sse(candidateFrame([{ text: "done" }], { finishReason: "STOP" })),
        ].join("");
        let n = 0;
        const bodies: string[] = [];
        const origFetch = globalThis.fetch;
        globalThis.fetch = (async (_input: unknown, init?: { body?: unknown }) => {
            n += 1;
            if (typeof init?.body === "string") bodies.push(init.body);
            return new Response(round2, { status: 200 });
        }) as typeof fetch;
        const ctx = makeLoopCtx(sid);
        (ctx as unknown as Record<string, unknown>).protocol = "google";
        try {
            for await (const _chunk of runCompressLoop(
                streamOf(round1),
                ctx,
                body,
                { url: "http://mock", headers: {} },
                createGoogleAdapter(body, undefined, undefined, "claude-opus-4-6-thinking"),
                buildCompressSystemPrompt(),
            )) {
                // drain
            }
        } finally {
            globalThis.fetch = origFetch;
        }
        assert.equal(n, 1, "exactly one follow-up round expected");
        return JSON.parse(bodies[0]!) as { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> };
    };

    // Case A: reasoning text precedes an empty-text { thought: true, text: "", thoughtSignature } tail frame
    const r2a = await runCase(
        [
            { thought: true, text: "thinking step 1" },
            { thought: true, text: "", thoughtSignature: "sig-thought-tail" },
            { functionCall: { id: "call_a", name: "acp_status", args: {} } },
        ],
        "r3-1a",
    );
    const modelA = r2a.contents.filter((c) => c.role === "model").at(-1)!;
    assert.ok(modelA, "round-2 model turn must exist");
    const nonThoughtSigA = modelA.parts.find((p) => p.thoughtSignature === "sig-thought-tail" && p.thought !== true);
    assert.equal(nonThoughtSigA, undefined, "thought tail signature must NEVER be emitted without thought:true");
    const signedThoughtA = modelA.parts.find((p) => p.thought === true && p.thoughtSignature === "sig-thought-tail");
    assert.ok(signedThoughtA, `expected { thought:true, thoughtSignature:'sig-thought-tail' }, got ${JSON.stringify(modelA.parts)}`);
    assert.equal(signedThoughtA.text, "thinking step 1", "preceding reasoning text attaches to tail signature");

    // Case B: standalone empty-text signed thought (no prior thinking text) keeps thought:true rather than bare signature
    const r2b = await runCase(
        [
            { thought: true, text: "", thoughtSignature: "sig-only-empty" },
            { functionCall: { id: "call_b", name: "acp_status", args: {} } },
        ],
        "r3-1b",
    );
    const modelB = r2b.contents.filter((c) => c.role === "model").at(-1)!;
    const nonThoughtSigB = modelB.parts.find((p) => p.thoughtSignature === "sig-only-empty" && p.thought !== true);
    assert.equal(nonThoughtSigB, undefined, "standalone empty signed thought must NEVER lose thought:true");
    const signedThoughtB = modelB.parts.find((p) => p.thought === true && p.thoughtSignature === "sig-only-empty");
    assert.ok(signedThoughtB, `standalone empty signed thought preserved with thought:true, got ${JSON.stringify(modelB.parts)}`);
});

// ---------------------------------------------------------------------------
// R3-2: maybeRestampToLedger rewrites [folded images:] refs in blocks[].summary
// ---------------------------------------------------------------------------

test("R3-2: maybeRestampToLedger remaps [folded images:] refs in blocks[].summary", () => {
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_STORAGE_JSON_WRITER = "off";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-r3-2-"));
    try {
        _resetSessionsForTest();
        const store = new SessionStore({ dir, debounceMs: 60_000, enabled: true });
        _setStoreForTest(store);

        const session = getSession("s-r3-2", { protocol: "google", upstreamOrigin: "http://127.0.0.1:8199" });
        const state = createInitialState();
        state.messageRefs = { byRaw: { raw_1: "m00001" }, byRef: { m00001: "raw_1" } };
        state.blocks.push({
            blockId: "b1",
            runId: "r1",
            tier: 1,
            active: true,
            topic: "img",
            summary: "Screenshot captured.\n[folded images: m00001-0 (png, 100KB), m00001-1 (jpeg, 50KB)]",
            directMessageIds: ["raw_1"],
            effectiveMessageIds: ["raw_1"],
            directBlockIds: [],
            compressedTokens: 100,
            generation: "young",
            survivedCount: 1,
            createdAt: Date.now(),
        });
        session.state = state;

        const anyStore = store as unknown as {
            unifiedSeqByRaw: (sid: string) => Map<string, number> | null;
            maybeRestampToLedger: (s: Session) => void;
        };
        anyStore.unifiedSeqByRaw = () => new Map([["raw_1", 3]]); // seq 3 -> m00004
        anyStore.maybeRestampToLedger(session);

        assert.equal(session.state.messageRefs.byRaw.raw_1, "m00004");
        assert.ok(
            session.state.blocks[0]!.summary.includes("[folded images: m00004-0 (png, 100KB), m00004-1 (jpeg, 50KB)]"),
            `summary must update [folded images:] refs after restamp, got: ${session.state.blocks[0]!.summary}`,
        );

        store.cancelAll();
        store.closeQuietly();
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
        rmrf(dir);
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevWriter;
    }
});

// ---------------------------------------------------------------------------
// R3-3: pure-sqlite (writerOff) staleDiskResolution stops stale writer from clobbering SQLite
// ---------------------------------------------------------------------------

test("R3-3: pure-sqlite (writerOff) stale process refuses to overwrite newer SQLite commit and adopts fresh blocks", async () => {
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_STORAGE_JSON_WRITER = "off";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-r3-3-"));
    try {
        _resetSessionsForTest();
        // Writer B commits a newer turn + block straight into pure SQLite (zero .json envelopes on disk)
        const storeB = new SessionStore({ dir, debounceMs: 60_000, enabled: true });
        _setStoreForTest(storeB);
        const sessB = getSession("s-r3-stale", { protocol: "google", upstreamOrigin: "http://127.0.0.1:8199" });
        sessB.stats.requests = 4;
        sessB.state = {
            ...createInitialState(),
            nextBlockId: 2,
            blocks: [{
                blockId: "b1",
                runId: "r1",
                tier: 1,
                active: true,
                topic: "newer",
                summary: "newer sqlite block",
                directMessageIds: ["m1"],
                effectiveMessageIds: ["m1"],
                directBlockIds: [],
                compressedTokens: 200,
                generation: "young",
                survivedCount: 1,
                createdAt: Date.now(),
            }],
        };
        snapshotMessages(sessB, [{ id: "m1", role: "user", contentType: "text", text: "turn 4" } as CoreMessage]);
        assert.equal(storeB.flushSync(sessB), true);
        storeB.cancelAll();
        storeB.closeQuietly();

        // Confirm NO legacy JSON file exists on disk
        assert.equal(fs.existsSync(path.join(dir, relPathFor("s-r3-stale", "google", "http://127.0.0.1:8199"))), false);

        // Writer A holds stale in-memory state (requests=1, nextBlockId=1) and attempts to save
        _resetSessionsForTest();
        const storeA = new SessionStore({ dir, debounceMs: 60_000, enabled: true });
        _setStoreForTest(storeA);
        const sessA = getSession("s-r3-stale", { protocol: "google", upstreamOrigin: "http://127.0.0.1:8199" });
        sessA.stats.requests = 1;
        snapshotMessages(sessA, [{ id: "m0", role: "user", contentType: "text", text: "stale turn 1" } as CoreMessage]);
        markDirty(sessA);

        await storeA.writeNow(sessA);
        assert.equal(sessA.stats.requests, 4, "stale session adopts newer SQLite requests count");
        assert.equal(sessA.state.blocks.length, 1, "stale session adopts newer SQLite compressed block");
        assert.equal(sessA.state.blocks[0]!.summary, "newer sqlite block");
        storeA.cancelAll();
        storeA.closeQuietly();

        // Also confirm flushSync refuses to overwrite newer SQLite commit
        _resetSessionsForTest();
        const storeA2 = new SessionStore({ dir, debounceMs: 60_000, enabled: true });
        _setStoreForTest(storeA2);
        const sessA2 = getSession("s-r3-stale", { protocol: "google", upstreamOrigin: "http://127.0.0.1:8199" });
        sessA2.stats.requests = 1;
        snapshotMessages(sessA2, [{ id: "m0", role: "user", contentType: "text", text: "stale turn 1" } as CoreMessage]);
        markDirty(sessA2);
        assert.equal(storeA2.flushSync(sessA2), true);
        assert.equal(sessA2.stats.requests, 4, "flushSync converges stale copy onto newer SQLite count");
        assert.equal(sessA2.state.blocks.length, 1, "flushSync converges stale copy onto newer SQLite block");
        storeA2.cancelAll();
        storeA2.closeQuietly();

        const verifyUnified = UnifiedStore.open(path.join(dir, "index.db"));
        try {
            const row = verifyUnified.getSessionRow("s-r3-stale");
            assert.ok(row, "SQLite session row exists");
            const stats = JSON.parse(row.statsJson) as { requests: number };
            assert.equal(stats.requests, 4);
            assert.equal(verifyUnified.getBlocks("s-r3-stale").length, 1);
        } finally {
            verifyUnified.close();
        }
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
        rmrf(dir);
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevWriter;
    }
});

// ---------------------------------------------------------------------------
// R3-4 & R3-8: PowerShell pwsh -NoProxy under HTTP_PROXY & unverified listener PID retention
// ---------------------------------------------------------------------------

test("R3-4 & R3-8: pwsh health/shutdown bypass HTTP_PROXY via -NoProxy and stop retains PID on unverified node listener", async (t) => {
    if (process.platform !== "win32") {
        t.skip("Windows PowerShell checks require win32");
        return;
    }
    const checkPwsh = await runPsAsync("pwsh", "Write-Output 'OK'").catch(() => null);
    if (!checkPwsh || checkPwsh.status !== 0) {
        t.skip("pwsh (PowerShell 7+) not installed");
        return;
    }

    let shutdownHits = 0;
    const srv = http.createServer((req, res) => {
        if (req.url === "/__bili/health") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
        }
        if (req.method === "POST" && req.url === "/__bili/shutdown") {
            shutdownHits++;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
        }
        res.writeHead(404);
        res.end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-r3-ps-"));
    try {
        // 1. launch-antigravity.ps1 Test-ProxyHealthy & Get-ProxyHealth succeed under dead HTTP_PROXY/ALL_PROXY
        const proxyEnv = {
            ...process.env,
            HTTP_PROXY: "http://127.0.0.1:19",
            HTTPS_PROXY: "http://127.0.0.1:19",
            ALL_PROXY: "http://127.0.0.1:19",
            NO_PROXY: "",
        };
        const launchRes = await runPsAsync(
            "pwsh",
            `
$tokens = $null; $errs = $null
foreach ($src in @(${psQuote(COMMON_PS1)}, ${psQuote(LAUNCH_PS1)})) {
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($src, [ref]$tokens, [ref]$errs)
    $fns = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -in @('Invoke-DirectLoopbackRequest','Test-ProxyHealthy','Get-ProxyHealth') }, $true)
    foreach ($f in $fns) { Invoke-Expression $f.Extent.Text }
}
$HealthUrl = "http://127.0.0.1:${port}/__bili/health"
$ok = Test-ProxyHealthy
$info = Get-ProxyHealth
[PSCustomObject]@{ ok = $ok; infoOk = ($null -ne $info -and $info.ok -eq $true) } | ConvertTo-Json -Compress
`,
            { env: proxyEnv },
        );
        assert.equal(launchRes.status, 0, launchRes.stderr || launchRes.stdout);
        const parsedLaunch = JSON.parse(launchRes.stdout.trim()) as { ok: boolean; infoOk: boolean };
        assert.equal(parsedLaunch.ok, true, "pwsh Test-ProxyHealthy must bypass dead HTTP_PROXY");
        assert.equal(parsedLaunch.infoOk, true, "pwsh Get-ProxyHealth must bypass dead HTTP_PROXY");

        // 2. stop-bili-proxy.ps1 reaches /__bili/shutdown under dead HTTP_PROXY
        fs.mkdirSync(path.join(tmpDir, "billion-context-patched", "scripts"), { recursive: true });
        fs.copyFileSync(COMMON_PS1, path.join(tmpDir, "billion-context-patched", "scripts", "bili-launcher-common.ps1"));
        fs.copyFileSync(STOP_PS1, path.join(tmpDir, "stop-bili-proxy.ps1"));
        fs.writeFileSync(path.join(tmpDir, "bili-proxy.pid"), "99801\n", "utf8");
        const stopProxyBypass = await runPsAsync(
            "pwsh",
            `
function Start-Sleep { [CmdletBinding()] param([int]$Seconds, [int]$Milliseconds) }
$global:Alive = $true
function Get-Process { [CmdletBinding()] param([int[]]$Id, [string[]]$Name) if ($global:Alive -and ($Id -contains 99801)) { return @([PSCustomObject]@{ Id = 99801; ProcessName = 'node' }) }; return @() }
function Get-CimInstance { [CmdletBinding()] param([Parameter(Position=0)][string]$ClassName, [string]$Filter) if ($global:Alive) { return @([PSCustomObject]@{ ProcessId = 99801; CommandLine = 'node C:\\fake\\billion-context-patched\\dist\\index.js start' }) }; return @() }
function Get-NetTCPConnection { [CmdletBinding()] param([string]$LocalAddress, [int]$LocalPort, [string]$State) if ($global:Alive) { return @([PSCustomObject]@{ OwningProcess = 99801 }) }; return @() }
function Stop-Process { [CmdletBinding()] param([int[]]$Id, [switch]$Force) }
& ${psQuote(path.join(tmpDir, "stop-bili-proxy.ps1"))} -Port ${port} -GracefulTimeoutMs 50
`,
            { cwd: tmpDir, env: proxyEnv },
        );
        assert.ok(shutdownHits >= 1, `stop-bili-proxy.ps1 must reach /__bili/shutdown even with HTTP_PROXY set (stdout=${stopProxyBypass.stdout} stderr=${stopProxyBypass.stderr})`);

        // 3. Unverified node listener (WMI CommandLine null/empty) MUST retain bili-proxy.pid and exit 1
        fs.writeFileSync(path.join(tmpDir, "bili-proxy.pid"), "99802\n", "utf8");
        const stopUnverified = await runPsAsync(
            "pwsh",
            `
function Start-Sleep { [CmdletBinding()] param([int]$Seconds, [int]$Milliseconds) }
function Get-Process { [CmdletBinding()] param([int[]]$Id, [string[]]$Name) if ($Id -contains 99802) { return @([PSCustomObject]@{ Id = 99802; ProcessName = 'node' }) }; return @() }
function Get-CimInstance { [CmdletBinding()] param([Parameter(Position=0)][string]$ClassName, [string]$Filter) return @() }
function Get-NetTCPConnection { [CmdletBinding()] param([string]$LocalAddress, [int]$LocalPort, [string]$State) return @([PSCustomObject]@{ OwningProcess = 99802 }) }
function Stop-Process { [CmdletBinding()] param([int[]]$Id, [switch]$Force) }
& ${psQuote(path.join(tmpDir, "stop-bili-proxy.ps1"))} -Port 1 -GracefulTimeoutMs 20
`,
            { cwd: tmpDir },
        );
        assert.equal(stopUnverified.status, 1, `expected exit 1 when unverified node listener holds port, got ${stopUnverified.status}: ${stopUnverified.stdout}`);
        assert.match(stopUnverified.stdout, /\[ERROR\]/);
        assert.equal(fs.existsSync(path.join(tmpDir, "bili-proxy.pid")), true, "bili-proxy.pid MUST be retained on unverified node listener");
    } finally {
        srv.closeAllConnections?.();
        await new Promise<void>((r) => srv.close(() => r()));
        rmrf(tmpDir);
    }
});

// ---------------------------------------------------------------------------
// R3-5 & Bonus: Preflight-hold failure delivery, non-stream body drop, split CRLF, & requestAborts restore
// ---------------------------------------------------------------------------

test("R3-5: post-hold transport/circuit failures deliver protocol errors, non-stream body drop resets socket, and split CRLF frames cleanly", async () => {
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    _resetUpstreamCircuitsForTest();
    const prevHold = process.env.BILI_PREFLIGHT_HOLD_MS;
    process.env.BILI_PREFLIGHT_HOLD_MS = "10";
    let server: http.Server | undefined;
    let upstream: http.Server | undefined;
    try {
        let mode: "slow-preflight-then-drop" | "nonstream-drop" | "split-crlf" = "slow-preflight-then-drop";
        upstream = http.createServer((req, res) => {
            if (mode === "slow-preflight-then-drop") {
                if (req.headers["x-bili-internal"] === "preflight") {
                    setTimeout(() => {
                        res.writeHead(200, { "content-type": "application/json" });
                        res.end(JSON.stringify({
                            candidates: [{ index: 0, finishReason: "STOP", content: { role: "model", parts: [{ text: "summary" }] } }],
                        }));
                    }, 40);
                    return;
                }
                // Main upstream leg crashes abruptly before sending HTTP headers (transport failure after hold committed 200)
                res.socket?.destroy(new Error("upstream reset during main leg"));
                return;
            }
            if (mode === "nonstream-drop") {
                res.writeHead(200, { "content-type": "application/json" });
                res.flushHeaders();
                res.write('{"candidates":[{"index":0');
                setTimeout(() => res.socket?.destroy(new Error("truncated non-stream rewriter body")), 20);
                return;
            }
            // split-crlf: non-rewriter Google SSE stream with \r\n\r split across chunks
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(`data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: "model", parts: [{ text: "part1" }] } }] })}\r\n\r`);
            setTimeout(() => {
                res.write(`\ndata: ${JSON.stringify({ candidates: [{ index: 0, finishReason: "STOP", content: { role: "model", parts: [{ text: "part2" }] } }] })}\r\n\r\n`);
                res.end();
            }, 20);
        });
        await new Promise<void>((r) => upstream!.listen(0, "127.0.0.1", r));
        const upPort = (upstream.address() as { port: number }).port;

        // 1. Hold -> transport retry failure on streaming request must deliver in-band SSE error (NOT fake 200 empty EOF)
        const opts = makeBaseOpts(0);
        opts.upstream = `http://127.0.0.1:${upPort}`;
        opts.modelContextLimit = 4_000;
        opts.kernelConfig = defaultConfig(4_000);
        opts.routes = {
            [`http://127.0.0.1:${upPort}`]: {
                models: { "gemini-4-argon": { context: 4_000 } },
            },
        };
        server = await startServer(opts);
        if (!server.listening) await once(server, "listening");
        const port = (server.address() as { port: number }).port;

        // Send enough turns to enter preflight (>10ms) and trigger beginPreflightHold before main forward
        const turns: Array<{ role: string; parts: Array<{ text: string }> }> = [];
        for (let i = 0; i < 6; i++) {
            turns.push({ role: "user", parts: [{ text: `turn ${i} ` + "P".repeat(3000) }] });
            turns.push({ role: "model", parts: [{ text: `ans ${i} ` + "A".repeat(3000) }] });
        }
        turns.push({ role: "user", parts: [{ text: "final question" }] });
        const holdPayload = JSON.stringify({
            tools: [{ functionDeclarations: [{ name: "bash", parameters: { type: "object" } }] }],
            contents: turns,
        });

        const heldErrStream = await new Promise<{ status: number; body: string }>((resolve, reject) => {
            let body = "";
            const req = http.request({
                host: "127.0.0.1",
                port,
                method: "POST",
                path: "/v1beta/models/gemini-4-argon:streamGenerateContent?alt=sse",
                headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(holdPayload)), "x-acp-session": "s-r3-hold-sse" },
            }, (res) => {
                res.on("data", (c: Buffer) => { body += c.toString("utf8"); });
                res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
                res.on("close", () => resolve({ status: res.statusCode ?? 0, body }));
            });
            req.on("error", reject);
            req.end(holdPayload);
        });
        assert.equal(heldErrStream.status, 200);
        assert.ok(heldErrStream.body.includes('"error"'), `post-hold transport failure must emit SSE error event, got: ${heldErrStream.body}`);

        // Also verify circuit-open after hold delivers JSON error body for non-stream request
        const heldUrl = `http://127.0.0.1:${upPort}/v1beta/models/gemini-4-argon:generateContent`;
        for (let i = 0; i < 4; i++) recordUpstreamCircuitFailure(heldUrl, new Error("network"), false);
        const heldCircuitJson = await new Promise<{ status: number; body: string }>((resolve, reject) => {
            let body = "";
            const req = http.request({
                host: "127.0.0.1",
                port,
                method: "POST",
                path: "/v1beta/models/gemini-4-argon:generateContent",
                headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(holdPayload)), "x-acp-session": "s-r3-hold-json" },
            }, (res) => {
                res.on("data", (c: Buffer) => { body += c.toString("utf8"); });
                res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
            });
            req.on("error", reject);
            req.end(holdPayload);
        });
        assert.equal(heldCircuitJson.status, 200);
        const parsedHeldJson = JSON.parse(heldCircuitJson.body.trim()) as { error?: unknown };
        assert.ok(parsedHeldJson.error, `post-hold non-stream circuit open must return valid JSON error body, got: ${heldCircuitJson.body}`);

        // 2. Non-stream useRewriter mid-body error resets client socket rather than returning fake empty 200
        _resetUpstreamCircuitsForTest();
        mode = "nonstream-drop";
        const smallBody = JSON.stringify({
            tools: [{ functionDeclarations: [{ name: "bash", parameters: { type: "object" } }] }],
            contents: [{ role: "user", parts: [{ text: "hello" }] }],
        });
        const nonStreamBroken = await new Promise<{ complete: boolean; errored: boolean }>((resolve) => {
            let errored = false;
            const req = http.request({
                host: "127.0.0.1",
                port,
                method: "POST",
                path: "/v1beta/models/gemini-4-argon:generateContent",
                headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(smallBody)), "x-acp-session": "s-r3-nonstream-drop" },
            }, (res) => {
                res.resume();
                res.on("error", () => { errored = true; resolve({ complete: res.complete, errored }); });
                res.on("close", () => resolve({ complete: res.complete, errored }));
                res.on("end", () => resolve({ complete: res.complete, errored }));
            });
            req.on("error", () => resolve({ complete: false, errored: true }));
            req.end(smallBody);
        });
        assert.equal(!nonStreamBroken.complete && nonStreamBroken.errored, true, "rewriter non-stream body failure must destroy socket");

        // 3. pipeGoogleWithTagStrip (non-rewriter) cleanly frames \r\n\r split across chunks
        server.closeAllConnections?.();
        await new Promise<void>((r) => server!.close(() => r()));
        const nonRewriterOpts = makeBaseOpts(0);
        nonRewriterOpts.upstream = `http://127.0.0.1:${upPort}`;
        nonRewriterOpts.compress = { injectTool: false, injectNudge: false };
        server = await startServer(nonRewriterOpts);
        if (!server.listening) await once(server, "listening");
        const nrPort = (server.address() as { port: number }).port;

        mode = "split-crlf";
        const crlfBody = await new Promise<string>((resolve, reject) => {
            let out = "";
            const req = http.request({
                host: "127.0.0.1",
                port: nrPort,
                method: "POST",
                path: "/v1beta/models/gemini-4-argon:streamGenerateContent?alt=sse",
                headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(smallBody)), "x-acp-session": "s-r3-crlf" },
            }, (res) => {
                res.on("data", (c: Buffer) => { out += c.toString("utf8"); });
                res.on("end", () => resolve(out));
            });
            req.on("error", reject);
            req.end(smallBody);
        });
        assert.ok(crlfBody.includes('"part1"') && crlfBody.includes('"part2"'), `split CRLF stream must emit both frames cleanly: ${crlfBody}`);
        assert.equal(crlfBody.includes("\r"), false, "CRLF must be fully normalized even when split across chunks");

        // 4. preflightCompressIfNeeded genuinely executes server.ts L3776-3908, preserves aborted tombstone when !prevAbort, and restores prevAbort on overflowRefold
        const sAbort = getSession("s-r3-abort", { protocol: "google", upstreamOrigin: `http://127.0.0.1:${upPort}` });
        const abortMsgs: CoreMessage[] = [];
        for (let i = 0; i < 6; i++) {
            abortMsgs.push({ id: `au_${i}`, role: "user", contentType: "text", text: `turn ${i} ` + "A".repeat(3000) });
            abortMsgs.push({ id: `aa_${i}`, role: "assistant", contentType: "text", text: `ans ${i} ` + "B".repeat(3000) });
        }
        abortMsgs.push({ id: "au_final", role: "user", contentType: "text", text: "final question" });
        const mockReq = { url: "/v1beta/models/gemini-4-argon:generateContent", method: "POST", headers: {} } as http.IncomingMessage;
        const mockPrepared = {
            session: sAbort,
            protocol: "google" as const,
            stream: false,
            body: "{}",
            processedMessages: abortMsgs,
            originalMessages: abortMsgs,
            rawInputTokens: 9000,
        };
        const route = resolveUpstream(nonRewriterOpts, "/v1beta/models/gemini-4-argon:generateContent");
        const core = createCore();
        const cfg = defaultConfig(4000);
        const origFetch = globalThis.fetch;
        let preflightFetchCalls = 0;
        let seenInnerSignal: AbortSignal | undefined;
        let onFetchCall: ((init?: RequestInit) => void) | undefined;
        globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
            preflightFetchCalls++;
            seenInnerSignal = init?.signal ?? undefined;
            onFetchCall?.(init);
            return new Response(JSON.stringify({ error: { message: "synthetic fail" } }), {
                status: 500,
                headers: { "content-type": "application/json" },
            });
        }) as typeof fetch;
        try {
            // Case 4a: !prevAbort, response stays !destroyed, closes mid-preflight -> tombstone aborted signal stays registered
            const fakeRes = new http.ServerResponse(mockReq);
            onFetchCall = () => {
                fakeRes.emit("close");
            };
            await preflightCompressIfNeeded(
                mockPrepared as never,
                async () => mockPrepared as never,
                mockReq,
                Buffer.from("{}"),
                fakeRes,
                nonRewriterOpts,
                core,
                cfg,
                4000,
                "gemini-4-argon",
                undefined,
                undefined,
                route,
                undefined,
                false,
                () => {},
                "test-inst",
            );
            assert.ok(preflightFetchCalls >= 1, "preflightCompressIfNeeded must actually enter preflight fetch path (not early-return)");
            assert.equal(fakeRes.destroyed, false);
            assert.equal(fakeRes.writableEnded, false);
            const probeAc = new AbortController();
            registerRequestAbort(fakeRes, probeAc);
            assert.equal(probeAc.signal.aborted, true, "tombstone signal stays aborted after preflight close when !prevAbort");

            // Case 4b: overflowRefold with outer controller -> temp inner signal used during fetch, outerAc restored afterward
            const callsBefore4b = preflightFetchCalls;
            const sAbort2 = getSession("s-r3-abort-2", { protocol: "google", upstreamOrigin: `http://127.0.0.1:${upPort}` });
            const mockPrepared2 = { ...mockPrepared, session: sAbort2 };
            const fakeRes2 = new http.ServerResponse(mockReq);
            const outerAc = new AbortController();
            registerRequestAbort(fakeRes2, outerAc);
            onFetchCall = undefined;
            await preflightCompressIfNeeded(
                mockPrepared2 as never,
                async () => mockPrepared2 as never,
                mockReq,
                Buffer.from("{}"),
                fakeRes2,
                nonRewriterOpts,
                core,
                cfg,
                4000,
                "gemini-4-argon",
                undefined,
                undefined,
                route,
                undefined,
                false,
                () => {},
                "test-inst",
                undefined,
                true,
            );
            assert.ok(preflightFetchCalls > callsBefore4b, "overflowRefold path must invoke preflight fetch");
            assert.ok(seenInnerSignal && seenInnerSignal !== outerAc.signal, "preflight uses temporary child AbortController");
            assert.equal(outerAc.signal.aborted, false, "outer controller remains un-aborted after clean preflight return");
            const afterAc = new AbortController();
            outerAc.abort();
            registerRequestAbort(fakeRes2, afterAc);
            assert.equal(afterAc.signal.aborted, true, "overflowRefold restores outer requestAborts controller");
        } finally {
            globalThis.fetch = origFetch;
        }
    } finally {
        if (prevHold === undefined) delete process.env.BILI_PREFLIGHT_HOLD_MS;
        else process.env.BILI_PREFLIGHT_HOLD_MS = prevHold;
        _resetUpstreamCircuitsForTest();
        if (server) {
            server.closeAllConnections?.();
            await new Promise<void>((r) => server!.close(() => r()));
        }
        if (upstream) {
            upstream.closeAllConnections?.();
            await new Promise<void>((r) => upstream!.close(() => r()));
        }
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

// ---------------------------------------------------------------------------
// R3-6: Archived viewFor/restore cleanup + admin GC/restore cache eviction & 409/404 handling
// ---------------------------------------------------------------------------

test("R3-6: archived viewFor returns null, restore cleans residual rows & evicts resident/web caches cleanly", async () => {
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    const prevSessDir = process.env.BILI_SESSIONS_DIR;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_STORAGE_JSON_WRITER = "off";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-r3-6-"));
    process.env.BILI_SESSIONS_DIR = dir;
    let server: http.Server | undefined;
    try {
        _resetSessionsForTest();
        const store = new SessionStore({ dir, debounceMs: 60_000, enabled: true });
        _setStoreForTest(store);

        const s = getSession("s-r3-arch", { protocol: "google", upstreamOrigin: "http://127.0.0.1:8199" });
        const st = createInitialState();
        st.blocks.push({
            blockId: "b1",
            runId: "r1",
            tier: 1,
            active: true,
            topic: "arch",
            summary: "archived block summary",
            directMessageIds: ["m1"],
            effectiveMessageIds: ["m1"],
            directBlockIds: [],
            compressedTokens: 120,
            generation: "young",
            survivedCount: 1,
            createdAt: Date.now(),
        });
        s.state = st;
        snapshotMessages(s, [{ id: "m1", role: "user", contentType: "text", text: "arch payload" } as CoreMessage]);
        assert.equal(store.flushSync(s), true);
        const shadowDb = (store as unknown as { shadow: { sync: { db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } } } } }).shadow.sync.db;
        const oldUpdatedMs = Date.now() - 2 * 86_400_000;
        shadowDb.prepare("UPDATE sessions SET updated_at = ? WHERE session_id = ?").run(oldUpdatedMs, "s-r3-arch");

        // Start admin HTTP server
        const opts = makeBaseOpts(0);
        opts.upstream = "http://127.0.0.1:1";
        server = await startServer(opts);
        if (!server.listening) await once(server, "listening");
        const port = (server.address() as { port: number }).port;

        // Also seed an active inFlight session (also old updated_at) to ensure admin non-safe GC excludes it
        const busy = getSession("s-r3-busy", { protocol: "google", upstreamOrigin: "http://127.0.0.1:8199" });
        snapshotMessages(busy, [{ id: "m2", role: "user", contentType: "text", text: "busy payload" } as CoreMessage]);
        assert.equal(store.flushSync(busy), true);
        shadowDb.prepare("UPDATE sessions SET updated_at = ? WHERE session_id = ?").run(oldUpdatedMs, "s-r3-busy");
        busy.inFlight = 1;

        // Non-safe admin GC archives s-r3-arch, evicts it from resident sessions Map, and spares busy session
        const gcRes = await adminReq(port, "POST", "/__bili/storage/gc", { archiveAfterDays: 1 });
        assert.equal(gcRes.status, 200);
        assert.equal(gcRes.json.archived, 1);
        assert.equal(peekSession("s-r3-arch"), undefined, "archived session must be evicted from resident sessions Map");
        assert.ok(peekSession("s-r3-busy") !== undefined, "inFlight session must be spared by non-safe GC");
        busy.inFlight = 0;

        // Archived session loadSync / viewFor MUST return null (no blockless zombie)
        assert.equal(store.loadSync("s-r3-arch", { protocol: "google", upstreamOrigin: "http://127.0.0.1:8199" }), null);

        // Simulate residual non-pinned message row left after archive before restore
        shadowDb
            .prepare("INSERT OR IGNORE INTO content (hash, byte_len, refcount, algo, bytes) VALUES ('h9', 4, 1, 'sha256', X'74657374')")
            .run();
        shadowDb
            .prepare("INSERT INTO messages (session_id, seq, msg_id, role, kind, content_hash) VALUES (?, 0, 'z9', 'user', 'message', 'h9')")
            .run("s-r3-arch");

        // Restore must reject 404 on unknown without dropping an idle dirty session
        const idleDirty = getSession("s-r3-missing-arch", { protocol: "google", upstreamOrigin: "http://127.0.0.1:8199" });
        markDirty(idleDirty);
        const r404 = await adminReq(port, "POST", "/__bili/storage/restore", { sessionId: "s-r3-missing-arch" });
        assert.equal(r404.status, 404);
        assert.ok(peekSession("s-r3-missing-arch") !== undefined, "failed restore (404) must NOT evict live session");

        // Restore must reject 409 when target session has inFlight > 0
        const busyRestore = getSession("s-r3-arch", { protocol: "google", upstreamOrigin: "http://127.0.0.1:8199" });
        busyRestore.inFlight = 1;
        const r409 = await adminReq(port, "POST", "/__bili/storage/restore", { sessionId: "s-r3-arch" });
        assert.equal(r409.status, 409);
        busyRestore.inFlight = 0;

        // cancelPendingSave must clear scheduled pending save and settle afterNextFlush waiters cleanly
        store.scheduleSave(busyRestore);
        assert.equal(store.hasPending("s-r3-arch"), true);
        const waiterPromise = store.afterNextFlush("s-r3-arch");
        store.cancelPendingSave("s-r3-arch");
        assert.equal(await waiterPromise, false, "cancelPendingSave must settle afterNextFlush waiter without hanging");
        assert.equal(store.hasPending("s-r3-arch"), false);

        // Restore must also reject 409 when an async disk write is already in flight
        const inFlightMap = (store as unknown as { saveWritesInFlight: Map<string, number> }).saveWritesInFlight;
        inFlightMap.set("s-r3-arch", 1);
        const r409Pending = await adminReq(port, "POST", "/__bili/storage/restore", { sessionId: "s-r3-arch" });
        assert.equal(r409Pending.status, 409);
        inFlightMap.delete("s-r3-arch");

        // Successful restore cleans residual row without PK collision, evicts stale resident copy, and restores full block
        const r200 = await adminReq(port, "POST", "/__bili/storage/restore", { sessionId: "s-r3-arch" });
        assert.equal(r200.status, 200, r200.body);
        assert.equal(peekSession("s-r3-arch"), undefined, "stale resident session evicted upon restore");
        const reloaded = store.loadSync("s-r3-arch", { protocol: "google", upstreamOrigin: "http://127.0.0.1:8199" });
        assert.ok(reloaded, "restored session loads cleanly");
        assert.equal(reloaded.state.blocks.length, 1);
        assert.equal(reloaded.state.blocks[0]!.summary, "archived block summary");

        store.cancelAll();
        store.closeQuietly();
    } finally {
        if (server) {
            server.closeAllConnections?.();
            await new Promise<void>((r) => server!.close(() => r()));
        }
        _resetSessionsForTest();
        _resetStoreForTest();
        rmrf(dir);
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevWriter;
        if (prevSessDir === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = prevSessDir;
    }
});

// ---------------------------------------------------------------------------
// R3-7: hydrateAffinityUnified forgotten filter & GC Loop 1 post-rm in-flight re-check
// ---------------------------------------------------------------------------

test("R3-7: hydrateAffinityUnified drops forgottenSessions and GC Loop 1 preserves session touched during async rm", async () => {
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_STORAGE_JSON_WRITER = "off";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-r3-7-"));
    try {
        _resetSessionsForTest();
        _resetAffinityPersistForTest();
        prefixAffinity.forgetSessions(["dead-gc-sess", "live-sess"]);
        const store = new SessionStore({ dir, debounceMs: 60_000, enabled: true });
        _setStoreForTest(store);

        // 1. Forgotten session present in kv_store snapshot must be filtered during hydrateAffinityUnified
        await store.setKvAsync("prefix-affinity", "v1", {
            version: 1,
            entries: [
                { sessionId: "dead-gc-sess", depth: 1, tailHash: "h_dead", itemHashes: ["h_dead"], lastSeen: Date.now() - 1000, identified: true },
                { sessionId: "live-sess", depth: 1, tailHash: "h_live", itemHashes: ["h_live"], lastSeen: Date.now(), identified: true },
            ],
        });
        forgetAffinitySessions(["dead-gc-sess"]);
        await hydrateAffinityUnified();
        assert.equal(prefixAffinity.peekChain("dead-gc-sess"), undefined, "forgotten session must not resurrect into prefixAffinity");
        assert.ok(prefixAffinity.peekChain("live-sess") !== undefined, "live affinity session hydrated");
        const cleanedDoc = await store.getKvAsync("prefix-affinity", "v1") as { entries?: Array<{ sessionId: string }> } | null;
        assert.equal(cleanedDoc?.entries?.some((e) => e.sessionId === "dead-gc-sess"), false, "dead session purged from kv_store");

        // 2. GC Loop 1 skips unifiedRemoveOnly if session becomes resident during async file removal
        const sessId = "s-r3-gc-race";
        const s = getSession(sessId, { protocol: "google", upstreamOrigin: "https://example.test" });
        snapshotMessages(s, [{ id: "m1", role: "user", contentType: "text", text: "payload" } as CoreMessage]);
        assert.equal(store.flushSync(s), true);
        const oldMs = Date.now() - 30 * 86_400_000;
        const staleFile = path.join(dir, relPathFor(sessId, "google", "https://example.test"));
        fs.mkdirSync(path.dirname(staleFile), { recursive: true });
        fs.writeFileSync(staleFile, JSON.stringify({
            version: 2,
            id: sessId,
            savedAt: oldMs,
            state: createInitialState(),
            stats: {},
            metadata: {},
            messages: [],
        }));
        fs.utimesSync(staleFile, new Date(oldMs), new Date(oldMs));
        _resetSessionsForTest();

        // Intercept unifiedRemoveOnly OR re-admit session right before Loop 1 removes SQLite row via rm hook:
        const anyStore = store as unknown as {
            unifiedRemoveOnly: (id: string) => number;
            unifiedGetGcCandidate: (id: string) => unknown;
        };
        let removeCalls = 0;
        const origRemove = anyStore.unifiedRemoveOnly.bind(store);
        anyStore.unifiedRemoveOnly = (id: string) => {
            removeCalls++;
            return origRemove(id);
        };
        const origReadRaw = store.readRawFile.bind(store);
        store.readRawFile = async (f: string) => {
            const out = await origReadRaw(f);
            // Re-admit into resident sessions map while GC Loop 1 is mid-scan before rm + unifiedRemoveOnly
            if (f === staleFile) {
                getSession(sessId, { protocol: "google", upstreamOrigin: "https://example.test" });
            }
            return out;
        };

        await gcSessionFiles({ dir, store, forceEnabled: true, maxAgeDays: 7 });
        assert.equal(removeCalls, 0, "GC Loop 1 must NOT call unifiedRemoveOnly once session re-entered resident map");
        assert.ok(anyStore.unifiedGetGcCandidate(sessId) !== null, "SQLite session row preserved");

        store.cancelAll();
        store.closeQuietly();
    } finally {
        _resetSessionsForTest();
        _resetAffinityPersistForTest();
        prefixAffinity.forgetSessions(["dead-gc-sess", "live-sess"]);
        _resetStoreForTest();
        rmrf(dir);
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevWriter;
    }
});

// ---------------------------------------------------------------------------
// R3-8: Web config bind-alias PUT + log download AbortController timeout
// ---------------------------------------------------------------------------

test("R3-8: handleConfigPut accepts named bind aliases without baseUrl/api and client log download carries AbortController timeout", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-r3-8-"));
    const cfgPath = path.join(dir, "billion-context.json");
    fs.writeFileSync(cfgPath, JSON.stringify({
        providers: {
            "https://good.example": { api: "google" },
            "my-bind-alias": {
                bind: "https://good.example",
                models: { "gemini-4-neon": { context: 524_288 } },
            },
        },
        port: 8787,
    }, null, 2), "utf8");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = cfgPath;
    try {
        const sendPut = async (body: unknown) => {
            const req = new Readable({ read() {} });
            req.push(Buffer.from(JSON.stringify(body)));
            req.push(null);
            let status = 0;
            let text = "";
            const res = {
                writeHead(s: number) { status = s; return this; },
                end(b?: string | Buffer) { text = typeof b === "string" ? b : String(b ?? ""); },
            };
            await handleConfigPut(req as unknown as IncomingMessage, res as unknown as ServerResponse, undefined, 8787);
            return { status, json: JSON.parse(text) as Record<string, unknown> };
        };

        // Saving unrelated option or existing bind-alias provider map must succeed (not 400!)
        const okRes = await sendPut({
            providers: {
                "https://good.example": { api: "google" },
                "my-bind-alias": { bind: "https://good.example", models: { "gemini-4-neon": { context: 524_288 } } },
            },
        });
        assert.equal(okRes.status, 200, JSON.stringify(okRes.json));

        // Actual invalid named provider recipe (carrying api/baseUrl) still returns 400
        const badRes = await sendPut({
            providers: {
                "bad-recipe": { api: "invalid-kind" },
            },
        });
        assert.equal(badRes.status, 400);

        const clientSrc = fs.readFileSync(path.join(process.cwd(), "src", "web", "client.ts"), "utf8");
        assert.match(clientSrc, /log-dl[\s\S]*?AbortController[\s\S]*?signal:\s*ac\.signal/);
    } finally {
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        rmrf(dir);
    }
});

// ---------------------------------------------------------------------------
// R3-7b: cold-load derived session reconciles parent blocks under sessionWarmMax=0
// ---------------------------------------------------------------------------

test("R3-7b: cold-loaded derived session adopts parent blocks on first turn when sessionWarmMax is 0", async () => {
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    const prevWarm = process.env.BILI_SESSION_WARM_MAX;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_STORAGE_JSON_WRITER = "off";
    process.env.BILI_SESSION_WARM_MAX = "0";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-r3-7b-"));
    let server: http.Server | undefined;
    let upstream: http.Server | undefined;
    try {
        _resetSessionsForTest();
        const store = new SessionStore({ dir, debounceMs: 60_000, enabled: true });
        _setStoreForTest(store);

        upstream = http.createServer((_req, res) => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                candidates: [{ index: 0, finishReason: "STOP", content: { role: "model", parts: [{ text: "ok" }] } }],
            }));
        });
        await new Promise<void>((r) => upstream!.listen(0, "127.0.0.1", r));
        const upPort = (upstream.address() as { port: number }).port;
        const origin = `http://127.0.0.1:${upPort}`;

        // Parent holds one folded block covering message p1
        const parent = getSession("s-r3-parent", { protocol: "google", upstreamOrigin: origin });
        const pMsg = { id: "p1", role: "user", contentType: "text", text: "shared prefix payload" } as CoreMessage;
        const pState = createInitialState();
        pState.messageRefs = { byRaw: { p1: "m00001" }, byRef: { m00001: "p1" } };
        pState.nextBlockId = 2;
        pState.blocks.push({
            blockId: "b1",
            runId: "r1",
            tier: 1,
            active: true,
            topic: "parent-block",
            summary: "parent folded summary",
            directMessageIds: ["p1"],
            effectiveMessageIds: ["p1"],
            directBlockIds: [],
            compressedTokens: 150,
            generation: "young",
            survivedCount: 1,
            createdAt: Date.now(),
        });
        parent.state = pState;
        snapshotMessages(parent, [pMsg]);
        assert.equal(store.flushSync(parent), true);

        // Child derived from parent with 0 blocks (parent folded later)
        const child = getSession("s-r3-child", { protocol: "google", upstreamOrigin: origin });
        child.metadata.derivedFromSessionId = "s-r3-parent";
        child.state = {
            ...createInitialState(),
            messageRefs: { byRaw: { p1: "m00001" }, byRef: { m00001: "p1" } },
        };
        snapshotMessages(child, [pMsg]);
        assert.equal(store.flushSync(child), true);

        // Cold restart simulation: clear in-memory sessions so child loads cold on first request
        _resetSessionsForTest();

        const opts = makeBaseOpts(0);
        opts.upstream = origin;
        server = await startServer(opts);
        if (!server.listening) await once(server, "listening");
        const port = (server.address() as { port: number }).port;

        const reqBody = JSON.stringify({
            tools: [{ functionDeclarations: [{ name: "bash", parameters: { type: "object" } }] }],
            contents: [
                { role: "user", parts: [{ text: "shared prefix payload" }] },
                { role: "model", parts: [{ text: "prior reply" }] },
                { role: "user", parts: [{ text: "follow up" }] },
            ],
        });
        const status = await new Promise<number>((resolve, reject) => {
            const req = http.request({
                host: "127.0.0.1",
                port,
                method: "POST",
                path: "/v1beta/models/gemini-4-argon:generateContent",
                headers: {
                    "content-type": "application/json",
                    "content-length": String(Buffer.byteLength(reqBody)),
                    "x-acp-session": "s-r3-child",
                },
            }, (res) => {
                res.resume();
                res.on("end", () => resolve(res.statusCode ?? 0));
            });
            req.on("error", reject);
            req.end(reqBody);
        });
        assert.equal(status, 200);
        const liveChild = peekSession("s-r3-child");
        assert.ok(liveChild, "cold-loaded child session resident after turn");
        assert.equal(liveChild.state.blocks.length, 1, "cold-load derived reconcile adopts parent block even with sessionWarmMax=0");
        assert.equal(liveChild.state.blocks[0]!.summary, "parent folded summary");
        assert.equal(liveChild.metadata.derivedBlocksAdopted, true);
        assert.equal(liveChild.transient?.derivedReconcileChecked, true);

        store.cancelAll();
        store.closeQuietly();
    } finally {
        if (server) {
            server.closeAllConnections?.();
            await new Promise<void>((r) => server!.close(() => r()));
        }
        if (upstream) {
            upstream.closeAllConnections?.();
            await new Promise<void>((r) => upstream!.close(() => r()));
        }
        _resetSessionsForTest();
        _resetStoreForTest();
        rmrf(dir);
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevWriter;
        if (prevWarm === undefined) delete process.env.BILI_SESSION_WARM_MAX;
        else process.env.BILI_SESSION_WARM_MAX = prevWarm;
    }
});
