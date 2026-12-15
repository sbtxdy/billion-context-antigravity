import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parse as parseJsonc } from "jsonc-parser";
import { fileURLToPath } from "node:url";

import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { loadOptions, resolveModelEntryOnRoute, type ModelEntry } from "../src/config.js";
import { closeLogger, configureLogger } from "../src/logger.js";
import { sessionsDir } from "../src/paths.js";
import { _resetSessionsForTest, getSession, memoryReport } from "../src/session.js";
import { _resetStoreForTest, getStore } from "../src/persist.js";
import { createGoogleAdapter } from "../src/loop/adapter-google.js";
import { createSseFramer } from "../src/sse-util.js";
import { handleConfigPut } from "../src/web/api.js";
import { buildDiagnostics } from "../src/web/diagnostics.js";
import { queryLogFiles } from "../src/web/logs-query.js";
import { renderPage } from "../src/web/page.js";
import { invalidateSessionWebCache, buildSessionDetail, buildSessionPage } from "../src/web/sessions-data.js";
import { resolveTestConcurrency } from "../scripts/test-suite-lock.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function withTempEnv<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-wave3-"));
    const prevCfg = process.env.BILI_CONFIG_FILE;
    const prevSes = process.env.BILI_SESSIONS_DIR;
    process.env.BILI_CONFIG_FILE = path.join(dir, "config.jsonc");
    process.env.BILI_SESSIONS_DIR = path.join(dir, "sessions");
    fs.mkdirSync(process.env.BILI_SESSIONS_DIR, { recursive: true });
    _resetStoreForTest();
    invalidateSessionWebCache();
    return Promise.resolve()
        .then(() => fn(dir))
        .finally(() => {
            if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
            else process.env.BILI_CONFIG_FILE = prevCfg;
            if (prevSes === undefined) delete process.env.BILI_SESSIONS_DIR;
            else process.env.BILI_SESSIONS_DIR = prevSes;
            _resetSessionsForTest();
            _resetStoreForTest();
            invalidateSessionWebCache();
            fs.rmSync(dir, { recursive: true, force: true });
        });
}

test("3B.1: wildcard model matching resolves Antigravity families with exact > longer-glob > shorter-glob precedence", () => {
    const cfgRaw = fs.readFileSync(path.join(REPO_ROOT, "bili-antigravity.json"), "utf8");
    const cfg = parseJsonc(cfgRaw) as {
        providers?: Record<string, { models?: Record<string, ModelEntry> }>;
    };
    const models = cfg.providers?.["https://daily-cloudcode-pa.googleapis.com"]?.models;
    assert.ok(models && typeof models === "object");
    const route = { models };

    for (const model of [
        "gemini-4-neon-xhigh",
        "gemini-4-neon-high",
        "gemini-4-neon-medium",
        "gemini-4-neon-low",
        "gemini-4-carbon-high",
        "gemini-4-argon-xhigh",
        "gemini-4-helix-high",
        "gemini-4-hydrogen-xhigh",
        "gemini-4-hydrogen-tiered-high",
        "gemini-4-hydrogen-sonar",
        "gemini-pro-orchestrator-neon",
    ]) {
        const hit = resolveModelEntryOnRoute(route, model).entry;
        assert.equal(hit?.context, 512000, `${model} should inherit 512000 context`);
        assert.equal(hit?.output, 262144, `${model} should inherit 262144 output`);
    }
    assert.equal(resolveModelEntryOnRoute(route, "gemini-4-hydrogen-xhigh").entry?.compress?.nudgeMinUsage, "60%");

    for (const claude of ["claude-opus-5-5-high", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"]) {
        const hit = resolveModelEntryOnRoute(route, claude).entry;
        assert.equal(hit?.context, 840000, `${claude} should inherit 840000 context`);
    }
    assert.equal(resolveModelEntryOnRoute(route, "claude-sonnet-5-5").entry?.output, 64000);
    assert.equal(resolveModelEntryOnRoute(route, "claude-haiku-5-5").entry?.output, 64000);

    // Precedence check: exact > more-specific glob > broad glob + deep nested overlay merge
    const precRoute = {
        models: {
            "gemini-4-*": { context: 100, compress: { prompts: { compact: true }, blockOps: { enabled: true }, search: { maxResults: 5 } } },
            "gemini-4-neon-*": { context: 200, compress: { prompts: { custom: "v2" }, search: { maxResults: 10 } } },
            "gemini-4-neon-xhigh": { context: 300 },
        },
    } as unknown as { models: Record<string, ModelEntry> };
    assert.equal(resolveModelEntryOnRoute(precRoute, "gemini-4-neon-xhigh").entry?.context, 300);
    assert.equal(resolveModelEntryOnRoute(precRoute, "gemini-4-neon-high").entry?.context, 200);
    assert.equal(resolveModelEntryOnRoute(precRoute, "gemini-4-carbon-low").entry?.context, 100);
    const mergedComp = resolveModelEntryOnRoute(precRoute, "gemini-4-neon-xhigh").entry?.compress as Record<string, Record<string, unknown>> | undefined;
    assert.equal(mergedComp?.prompts?.compact, true, "parent prompts field preserved across wildcard merge");
    assert.equal(mergedComp?.prompts?.custom, "v2", "child prompts field applied across wildcard merge");
    assert.equal(mergedComp?.blockOps?.enabled, true, "parent blockOps preserved across wildcard merge");
    assert.equal(mergedComp?.search?.maxResults, 10, "child search field overrides parent");
});

test("3B.2: relative logFile and sessions.dir resolve against config file directory, independent of process.cwd()", async () => {
    await withTempEnv((dir) => {
        const cfgDir = path.join(dir, "custom-cfg");
        fs.mkdirSync(cfgDir, { recursive: true });
        const cfgPath = path.join(cfgDir, "bili-antigravity.json");
        fs.writeFileSync(
            cfgPath,
            JSON.stringify({
                logFile: "./bili.log",
                sessions: { dir: "./data/sessions" },
            }),
            "utf8",
        );
        process.env.BILI_CONFIG_FILE = cfgPath;
        delete process.env.BILI_SESSIONS_DIR;
        const opts = loadOptions({});
        assert.equal(opts.logFile, path.join(cfgDir, "bili.log"));
        assert.equal(sessionsDir(), path.join(cfgDir, "data", "sessions"));
    });
});

test("3B.3: forgetSessionState is idempotent and session memoryReport reuses cached message weight", async () => {
    await withTempEnv(() => {
        _resetSessionsForTest();
        const s = getSession("w3-mem-sess", { protocol: "google" });
        s.metadata.lastModel = "gemini-4-neon-high";
        s.lastMessages = [{ id: "m1", role: "user", contentType: "text", text: "x".repeat(4000) }];
        const r1 = memoryReport();
        const r2 = memoryReport();
        assert.equal(r1.breakdown.lastMessages, r2.breakdown.lastMessages);
        assert.ok(r1.breakdown.lastMessages >= 8000, "UTF-16 string byte estimate should reflect payload");
        getStore().forgetSessionState("w3-mem-sess");
        getStore().forgetSessionState("w3-mem-sess"); // idempotent
    });
});

test("3B.4: Google SSE parser & SSE framer handle CRLF (\\r\\n) streams cleanly", async () => {
    const wire = [
        'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"hello "}]}}]}\r\n\r\n',
        'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"world"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":100,"cachedContentTokenCount":80,"candidatesTokenCount":12}}\r\n\r\n',
    ].join("");
    // 1) Low-level SSE framer across split CRLF chunk boundary
    const framer = createSseFramer();
    const frames: string[] = [];
    for (const part of [wire.slice(0, wire.indexOf("\r\n") + 1), wire.slice(wire.indexOf("\r\n") + 1)]) {
        for (const f of framer.push(part)) frames.push(f);
    }
    for (const f of framer.finish()) frames.push(f);
    assert.equal(frames.length, 2);
    assert.ok(!frames[0].includes("\r") && !frames[1].includes("\r"));

    // 2) Full Google adapter parseStream
    const adapter = createGoogleAdapter({}, undefined, undefined, "gemini-4-neon-high");
    const events = [];
    const resp = new Response(wire, { status: 200, headers: { "content-type": "text/event-stream" } });
    for await (const ev of adapter.parseStream(resp.body!, 0)) events.push(ev);
    const usageEv = events.find((e) => e.kind === "usage") as { inputTokens?: number; cachedTokens?: number } | undefined;
    assert.equal(usageEv?.inputTokens, 100);
    assert.equal(usageEv?.cachedTokens, 80);
});

async function invokeConfigPut(payload: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
    const req = Readable.from([Buffer.from(JSON.stringify(payload), "utf8")]) as unknown as IncomingMessage;
    let status = 200;
    let raw = "";
    const res = {
        writeHead(code: number) { status = code; return res; },
        end(chunk?: string | Buffer) { if (chunk) raw += String(chunk); },
    } as unknown as ServerResponse;
    await handleConfigPut(req, res, () => {});
    return { status, body: raw ? JSON.parse(raw) : {} };
}

test("3A.1: handleConfigPut preserves JSONC comments on both per-field and whole-file edits", async () => {
    await withTempEnv(async (dir) => {
        const cfgPath = path.join(dir, "config.jsonc");
        fs.writeFileSync(
            cfgPath,
            `{\n  // operator header comment\n  "passthrough": false,\n  /* inline note */ "debug": false\n}\n`,
            "utf8",
        );
        process.env.BILI_CONFIG_FILE = cfgPath;
        const r1 = await invokeConfigPut({ passthrough: true });
        assert.equal(r1.status, 200);
        const afterField = fs.readFileSync(cfgPath, "utf8");
        assert.match(afterField, /operator header comment/);
        assert.match(afterField, /inline note/);
        assert.equal((parseJsonc(afterField) as { passthrough: boolean }).passthrough, true);

        // Whole-file raw JSONC text preserved verbatim
        const nextRaw = `{\n  // keep verbatim comment\n  "passthrough": false,\n  "debug": true,\n}\n`;
        const r2 = await invokeConfigPut({ file: nextRaw });
        assert.equal(r2.status, 200);
        assert.equal(fs.readFileSync(cfgPath, "utf8"), nextRaw);
    });
});

test("3A.2 + 3A.3: buildSessionDetail omits handoffHtml by default; ?q= matches model and firstBlockHint; queryLogs filters level", async () => {
    await withTempEnv(async (dir) => {
        _resetSessionsForTest();
        invalidateSessionWebCache();
        const s = getSession("w3-detail-sess", { protocol: "google" });
        s.metadata.lastModel = "gemini-4-neon-xhigh";
        s.stats.requests = 3;
        s.stats.inputTokens = 1000;
        s.lastMessages = [{ id: "m1", role: "user", contentType: "text", text: "wave3 detail user turn" }];
        s.state.blocks.push({
            blockId: "b1",
            runId: "r1",
            tier: 1,
            active: true,
            topic: "wave3-unique-topic-marker",
            summary: "summary body",
            directMessageIds: ["m1"],
            effectiveMessageIds: ["m1"],
            directBlockIds: [],
            compressedTokens: 500,
            createdAt: Date.now(),
            survivedCount: 0,
            generation: "young",
        });

        const detDefault = await buildSessionDetail("w3-detail-sess");
        assert.ok(detDefault);
        assert.equal(detDefault.handoffHtml, "", "handoffHtml must be empty by default");

        const detWithHandoff = await buildSessionDetail("w3-detail-sess", { includeHandoffHtml: true });
        assert.ok(detWithHandoff);
        assert.ok(detWithHandoff.handoffHtml.length > 0, "handoffHtml populated when explicitly requested");

        const byModel = await buildSessionPage({ q: "neon-xhigh", page: 1, pageSize: 20 });
        assert.equal(byModel.sessions.length, 1);
        assert.equal(byModel.sessions[0].id, "w3-detail-sess");

        const byTopic = await buildSessionPage({ q: "wave3-unique-topic-marker", page: 1, pageSize: 20 });
        assert.equal(byTopic.sessions.length, 1);

        const logPath = path.join(dir, "bili.log");
        fs.writeFileSync(
            logPath,
            [
                "2026-12-15T10:00:00.000 [info] normal info line mentioning error and warn words",
                "2026-12-15T10:00:01.000 [warn] upstream 429 throttled",
                "2026-12-15T10:00:02.000 [error] v1internal socket reset",
            ].join("\n") + "\n",
            "utf8",
        );
        const warnOnly = await queryLogFiles([logPath], "", { n: 50, ctx: 0, winSec: 0, level: "warn" });
        assert.equal(warnOnly.lines.length, 2);
        const errOnly = await queryLogFiles([logPath], "", { n: 50, ctx: 0, winSec: 0, level: "error" });
        assert.equal(errOnly.lines.length, 1);
        assert.match(errOnly.lines[0], /v1internal socket reset/);
    });
});

test("3A.4: diagnostics conflict patterns & renderPage include Wave 3A controls and omit dead #pck-banner", async () => {
    await withTempEnv(async (dir) => {
        const logPath = path.join(dir, "diag.log");
        fs.writeFileSync(
            logPath,
            [
                "2026-12-15T10:00:00.000 [warn] v1internal upstream rejected thoughtSignature",
                "2026-12-15T10:00:01.000 [warn] HTTP 429 RESOURCE_EXHAUSTED",
            ].join("\n") + "\n",
            "utf8",
        );
        configureLogger(logPath);
        try {
            const report = await buildDiagnostics("conflict-banner");
            const joined = JSON.stringify(report);
            assert.ok(joined.includes("thoughtSignature") || joined.includes("v1internal"), "diagnostics should include v1internal/thoughtSignature conflict lines");
            assert.ok(joined.includes("429"), "diagnostics should include HTTP 429 lines");
        } finally {
            await closeLogger();
        }
    });

    const html = renderPage("0.1.218", "zh-CN");
    assert.ok(html.includes('id="theme-toggle"'), "top bar theme toggle present");
    assert.ok(html.includes('id="reload-config-disk"'), "disk hot-reload button present");
    assert.ok(html.includes('id="restart-required-banner"'), "restart-required banner present");
    assert.ok(html.includes('id="ag-diag-copy-btn"'), "overview diagnostics copy button present");
    assert.ok(html.includes('id="log-level"') && html.includes('id="log-pause"') && html.includes('id="log-follow"'));
    assert.ok(!html.includes('id="pck-banner"'), "dead #pck-banner removed");
});

test("3C: resolveTestConcurrency honors explicit env override and produces positive bounded default", () => {
    assert.equal(resolveTestConcurrency({ BILI_TEST_CONCURRENCY: "4" }), 4);
    const def = resolveTestConcurrency({});
    assert.ok(Number.isInteger(def) && def >= 1 && def <= 64);
});
