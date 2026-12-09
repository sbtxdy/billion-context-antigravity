import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

process.env.NODE_ENV = "test";

import {
    ABSORBED_SUMMARY_PREFIX,
    createContentStore,
    createCore,
    createInitialState,
    deactivateBlock,
    defaultConfig,
    defaultCountTokens,
    defaultPrompts,
    isStoredPlaceholderText,
    refForRaw,
    resolvePrompts,
    storeCoveredOriginals,
    storeOriginal,
    type CoreMessage,
} from "acp-kernel";
import { coreToGoogle, googleToCore, type BiliMessage, type GoogleRequestBody } from "acp-kernel/wire";
import { applyBatchPrunePass, createBatchPruneLedger, replayBatchPruneCommitted, type BatchPruneConfig } from "../src/batch-prune.ts";
import { billingOverrides, resolveBillingPrice, setBillingOverrides } from "../src/billing.ts";
import { applyCompressSettings } from "../src/compress-settings.ts";
import {
    captureRestartConfigValues,
    diffRestartRequiredKeys,
    loadOptions,
    parseCompressSettings,
} from "../src/config.ts";
import { maybeAdoptForkBlocks, maybeAdoptResume } from "../src/fork-adoption.ts";
import {
    _setInvariantJudgeForTest,
    activeCcrStoredRefs,
    activeSanctionedRewriteIds,
    maybeRunInvariantJudge,
    type JudgeVerdict,
} from "../src/invariant-judge.ts";
import { createGoogleAdapter, runCompressLoop, type CompressLoopAdapter, type LoopCtx } from "../src/loop/index.ts";
import { _resetStoreForTest, _setStoreForTest, SessionStore } from "../src/persist.ts";
import { handleAdminRoute } from "../src/server/admin.ts";
import { prepareGoogle } from "../src/server/prepare-google.ts";
import {
    _resetSessionsForTest,
    createSession,
    detectPreTurnHistoryRewrite,
    getSession,
    getSessionAsync,
} from "../src/session.ts";
import {
    gcSessionFiles,
    isSessionGcInProgress,
    registerGcMutationListener,
} from "../src/session-gc.ts";
import { unwrapV1ResponseJson, wrapV1ResponseJson } from "../src/v1internal.ts";
import { handleConfigPut } from "../src/web/api.ts";
import { renderPage } from "../src/web/page.ts";
import { rmrf } from "./tmp-rm.ts";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DRAIN_FIXTURE = path.join(TEST_DIR, "fixtures", "issue3890-drain-bili.mts");

function makeStubReq(method = "GET", bodyObj?: unknown): IncomingMessage {
    const bodyStr = bodyObj === undefined ? "" : JSON.stringify(bodyObj);
    return Object.assign(new Readable({
        read() {
            if (bodyStr.length > 0) this.push(bodyStr);
            this.push(null);
        },
    }), {
        method,
        url: "/__bili/config",
        headers: { host: "127.0.0.1:8787", "content-type": "application/json" },
        socket: { remoteAddress: "127.0.0.1" },
    }) as unknown as IncomingMessage;
}

function makeStubRes() {
    const out = { code: 0, headers: {} as Record<string, string>, body: "" };
    const res = {
        writeHead(code: number, headers?: Record<string, string>) {
            out.code = code;
            out.headers = headers ?? {};
        },
        end(chunk?: string | Buffer) {
            if (chunk) out.body += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
        },
    } as unknown as ServerResponse;
    return { res, out };
}

function defaultLoopOpts(upstream = "http://127.0.0.1:19999") {
    const compress = {
        ...parseCompressSettings({
            maxContextLimit: "60%",
            emergencyThresholdPercent: "80%",
            outputHeadroomMaxPct: 0,
            nudgeMinUsage: "10%",
            nudgeGrowthTokens: 20_000,
            tierNudgeTokens: { t1: 25_000 },
            ccr: { enabled: true, minToolTokens: 10_000, excludeTools: ["read_file"] },
            ingestClean: { enabled: true, redactSecrets: true },
        }),
        injectTool: true,
        injectNudge: true,
    };
    const kernelConfig = applyCompressSettings(defaultConfig(200_000), 200_000, compress);
    const opts = {
        port: 8787,
        host: "127.0.0.1",
        upstream,
        routes: {},
        modelContextLimit: 200_000,
        kernelConfig,
        compress,
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        logFile: "off",
        debug: false,
        passthrough: false,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        advisoryCheck: false,
        releaseNotesCheck: false,
        compat: { roles: {} },
        passthroughSource: null,
        updateTag: "latest",
        mitm: { enabled: false, domains: [] },
    } as never;
    return { opts, kernelConfig };
}

// ---------------------------------------------------------------------------
// R5-P0 #1: fork/resume adoption inherits ingestClean ledger (no secret leak)
// ---------------------------------------------------------------------------

test("R5-P0-1: maybeAdoptForkBlocks and maybeAdoptResume inherit ingestClean so redacted secrets never leak on child first turn", async () => {
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    const verdicts: JudgeVerdict[] = [];
    _setInvariantJudgeForTest(true, (v) => verdicts.push(v));

    try {
        const fakeSecret = ["sk", "proj", "TestOpenAIKey9876543210abcdefGHIJ"].join("-");
        const { opts, kernelConfig } = defaultLoopOpts();

        // Turn 1 in parent session: secret in earlier read_file gets redacted & recorded in metadata.ingestClean
        const parent = await getSessionAsync("r5-p0-parent", { protocol: "google", upstreamOrigin: "http://127.0.0.1:19999" });
        const sharedBody: GoogleRequestBody = {
            contents: [
                { role: "user", parts: [{ text: "check env" }] },
                { role: "model", parts: [{ functionCall: { id: "c_env", name: "read_file", args: { Path: ".env" } }, thoughtSignature: "sig0" }] },
                { role: "user", parts: [{ functionResponse: { id: "c_env", name: "read_file", response: { output: `OPENAI_API_KEY=${fakeSecret}` } } }] },
                { role: "model", parts: [{ text: "noted" }] },
                { role: "user", parts: [{ text: "now build" }] },
                { role: "model", parts: [{ text: "building" }] },
                { role: "user", parts: [{ text: "continue" }] },
            ],
        };
        const parentPrep = await prepareGoogle(
            structuredClone(sharedBody),
            opts,
            createCore(),
            kernelConfig,
            resolvePrompts(),
            { toolPrompts: {}, promptSections: {}, nudgeSections: {} } as never,
            () => {},
            parent,
            false,
            200_000,
            "gemini-4-neon-xhigh",
            true,
            false,
            "http://127.0.0.1:19999",
            makeStubReq("POST"),
        );
        assert.equal(JSON.stringify(parentPrep.parsedBody).includes(fakeSecret), false, "parent must redact secret");
        assert.ok(parent.metadata.ingestClean, "parent must persist ingestClean ledger");

        // Case A: Resume adoption (ref inheritance without requiring blocks)
        const resumeChild = createSession("r5-p0-resume-child", { protocol: "google", upstreamOrigin: "http://127.0.0.1:19999" });
        const resumeOut = maybeAdoptResume({
            session: resumeChild,
            parent,
            sharedDepth: sharedBody.contents.length,
            protocol: "google",
            parsed: sharedBody,
            upstreamOrigin: "http://127.0.0.1:19999",
            blocksEnabled: true,
            log: () => {},
        });
        assert.ok(resumeOut.seededRefs >= 4);
        assert.ok(resumeChild.metadata.ingestClean, "resume child must inherit ingestClean ledger");

        const resumePrep = await prepareGoogle(
            structuredClone(sharedBody),
            opts,
            createCore(),
            kernelConfig,
            resolvePrompts(),
            { toolPrompts: {}, promptSections: {}, nudgeSections: {} } as never,
            () => {},
            resumeChild,
            false,
            200_000,
            "gemini-4-neon-xhigh",
            true,
            false,
            "http://127.0.0.1:19999",
            makeStubReq("POST"),
        );
        assert.equal(
            JSON.stringify(resumePrep.parsedBody).includes(fakeSecret),
            false,
            "resumed child must NOT bypass secret redaction via inherited byRaw refs",
        );
        maybeRunInvariantJudge({
            parsed: resumePrep.parsedBody as Record<string, unknown>,
            originalMessages: resumePrep.judgeBaseline ?? resumePrep.originalMessages,
            body: resumePrep.body,
            protocol: "google",
            sessionId: resumeChild.id,
            coveredIds: new Set(resumeChild.state.blocks.filter((b) => b.active).flatMap((b) => b.effectiveMessageIds)),
            storedCcrRefs: activeCcrStoredRefs(resumeChild.contentStore),
            sanctionedRewrittenIds: new Set([
                ...(activeSanctionedRewriteIds(resumeChild.metadata) ?? []),
                ...(resumePrep.sanctionedRewrittenIds ?? []),
            ]),
            ...(resumePrep.sanctionedTailTexts?.length ? { sanctionedTailTexts: new Set(resumePrep.sanctionedTailTexts) } : {}),
            ...(resumePrep.sanctionedLatchedTexts?.length ? { sanctionedLatchedTexts: resumePrep.sanctionedLatchedTexts } : {}),
        });

        // Case B: Fork adoption (parent has an active fold block + secret inside/before tail)
        const parentCore = googleToCore(sharedBody).msgs;
        parent.state.blocks.push({
            blockId: "b1",
            runId: "r1",
            tier: 1,
            summary: "[Compressed conversation section]\nChecked env",
            directMessageIds: [parentCore[0]!.id, parentCore[1]!.id],
            effectiveMessageIds: [parentCore[0]!.id, parentCore[1]!.id],
            directBlockIds: [],
            compressedTokens: 40,
            createdAt: 1000,
            survivedCount: 0,
            generation: "young",
            active: true,
        });
        const forkChild = createSession("r5-p0-fork-child", { protocol: "google", upstreamOrigin: "http://127.0.0.1:19999" });
        await maybeAdoptForkBlocks({
            session: forkChild,
            parentId: parent.id,
            protocol: "google",
            parsed: sharedBody,
            upstreamOrigin: "http://127.0.0.1:19999",
            enabled: true,
            log: () => {},
        });
        assert.ok(forkChild.metadata.ingestClean, "fork child must inherit ingestClean ledger");

        const forkPrep = await prepareGoogle(
            structuredClone(sharedBody),
            opts,
            createCore(),
            kernelConfig,
            resolvePrompts(),
            { toolPrompts: {}, promptSections: {}, nudgeSections: {} } as never,
            () => {},
            forkChild,
            false,
            200_000,
            "gemini-4-neon-xhigh",
            true,
            false,
            "http://127.0.0.1:19999",
            makeStubReq("POST"),
        );
        assert.equal(
            JSON.stringify(forkPrep.parsedBody).includes(fakeSecret),
            false,
            "forked child must NOT bypass secret redaction via inherited byRaw refs",
        );
        maybeRunInvariantJudge({
            parsed: forkPrep.parsedBody as Record<string, unknown>,
            originalMessages: forkPrep.judgeBaseline ?? forkPrep.originalMessages,
            body: forkPrep.body,
            protocol: "google",
            sessionId: forkChild.id,
            coveredIds: new Set(forkChild.state.blocks.filter((b) => b.active).flatMap((b) => b.effectiveMessageIds)),
            storedCcrRefs: activeCcrStoredRefs(forkChild.contentStore),
            sanctionedRewrittenIds: new Set([
                ...(activeSanctionedRewriteIds(forkChild.metadata) ?? []),
                ...(forkPrep.sanctionedRewrittenIds ?? []),
            ]),
            ...(forkPrep.sanctionedTailTexts?.length ? { sanctionedTailTexts: new Set(forkPrep.sanctionedTailTexts) } : {}),
            ...(forkPrep.sanctionedLatchedTexts?.length ? { sanctionedLatchedTexts: forkPrep.sanctionedLatchedTexts } : {}),
        });
        assert.ok(verdicts.length >= 2, `expected >=2 invariant-judge verdicts across fork/resume, got ${verdicts.length}`);
        for (const v of verdicts) {
            assert.equal(v.ok, true, `unexpected invariant-judge violation: ${JSON.stringify(v.violations)}`);
        }

        // Case C (#R5-HIGH): parent had a live-tail CCR-archived secret whose cleanedById/redactedIds
        // were pruned into seenIds+contentStore; anonymous fork without seedAllRefs must STILL redact it
        const liveSecret = ["sk", "proj", "LiveTailCcrSecret9988776655abcdef"].join("-");
        const ccrBody: GoogleRequestBody = {
            contents: [
                { role: "user", parts: [{ text: "init" }] },
                { role: "model", parts: [{ text: "ok" }] },
                { role: "user", parts: [{ text: "run dump" }] },
                { role: "model", parts: [{ functionCall: { id: "c_dump", name: "bash", args: { cmd: "env" } }, thoughtSignature: "sig1" }] },
                { role: "user", parts: [{ functionResponse: { id: "c_dump", name: "bash", response: { output: `SECRET=${liveSecret}\n` + "logline=ok\n".repeat(120) } } }] },
                { role: "model", parts: [{ text: "checked" }] },
                { role: "user", parts: [{ text: "next" }] },
            ],
        };
        const ccrParent = await getSessionAsync("r5-p0-ccr-parent", { protocol: "google", upstreamOrigin: "http://127.0.0.1:19999" });
        const ccrParentCore = googleToCore(ccrBody).msgs;
        const ccrKernelCfg = {
            ...kernelConfig,
            preserveRecentMessages: 2,
            ccr: { ...defaultConfig(200_000).ccr!, ...(kernelConfig.ccr ?? {}), enabled: true, minToolTokens: 100 },
        };
        const ccrParentPrep = await prepareGoogle(
            structuredClone(ccrBody),
            opts,
            createCore(),
            ccrKernelCfg,
            resolvePrompts(),
            { toolPrompts: {}, promptSections: {}, nudgeSections: {} } as never,
            () => {},
            ccrParent,
            false,
            200_000,
            "gemini-4-neon-xhigh",
            true,
            false,
            "http://127.0.0.1:19999",
            makeStubReq("POST"),
        );
        assert.equal(JSON.stringify(ccrParentPrep.parsedBody).includes(liveSecret), false, "ccr parent must redact secret");
        assert.equal(JSON.stringify(ccrParent.contentStore).includes(liveSecret), false, "ccr parent contentStore must not contain raw secret");
        ccrParent.state.blocks.push({
            blockId: "b1",
            runId: "r1",
            tier: 1,
            summary: "[Compressed conversation section]\nInit done",
            directMessageIds: [ccrParentCore[0]!.id, ccrParentCore[1]!.id],
            effectiveMessageIds: [ccrParentCore[0]!.id, ccrParentCore[1]!.id],
            directBlockIds: [],
            compressedTokens: 20,
            createdAt: 1000,
            survivedCount: 0,
            generation: "young",
            active: true,
        });

        const ccrForkChild = await getSessionAsync("r5-p0-ccr-fork", { protocol: "google", upstreamOrigin: "http://127.0.0.1:19999" });
        await maybeAdoptForkBlocks({
            session: ccrForkChild,
            parentId: ccrParent.id,
            protocol: "google",
            parsed: ccrBody,
            upstreamOrigin: "http://127.0.0.1:19999",
            enabled: true,
            log: () => {},
        });
        const ccrForkPrep = await prepareGoogle(
            structuredClone(ccrBody),
            opts,
            createCore(),
            ccrKernelCfg,
            resolvePrompts(),
            { toolPrompts: {}, promptSections: {}, nudgeSections: {} } as never,
            () => {},
            ccrForkChild,
            false,
            200_000,
            "gemini-4-neon-xhigh",
            true,
            false,
            "http://127.0.0.1:19999",
            makeStubReq("POST"),
        );
        assert.equal(JSON.stringify(ccrForkPrep.parsedBody).includes(liveSecret), false, "fork child must redact live-tail CCR secret instead of inheriting bare seenIds");
        assert.equal(JSON.stringify(ccrForkChild.contentStore).includes(liveSecret), false, "fork child contentStore must NOT store raw plaintext secret");
    } finally {
        _setInvariantJudgeForTest(false);
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

// ---------------------------------------------------------------------------
// R5-P0 #2 & #3: foldBackupOnly + viewLatch reprojectExcluded & hidden guard
// ---------------------------------------------------------------------------

test("R5-P0-2/3: foldBackupOnly skips decompressed short/exemptErrors re-stubbing and viewLatch respects reprojectExcluded & hidden pairs", () => {
    const core = createCore();
    const cfg = {
        ...defaultConfig(100_000),
        preserveRecentMessages: 2,
        preserveRecentTokens: 0,
        compress: { minCompressRange: 2, minSummaryLength: 5, maxSummaryLength: 10_000 },
        ccr: {
            enabled: true,
            toolName: "acp_retrieve",
            minToolTokens: 100,
            excludeTools: ["read_file"],
            exemptErrors: true,
            maxHeadChars: 64,
            retrieveInlineTokens: 500,
        },
        truncate: { threshold: 0.8, targetSize: 0.5, maxToolResultTokens: 120, preserveRecentMessages: 2 },
    };

    const bigBash = "output line\n".repeat(120);
    const shortBash = "ok 1 line";
    const errBash = "Error: build failed\n" + "stack trace frame\n".repeat(120);
    const bigRead = "const line = 1;\n".repeat(140);

    const msgs: CoreMessage[] = [
        { id: "u0", role: "user", contentType: "text", text: "go" },
        { id: "tc_big", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "cb", text: "{}" },
        { id: "tr_big", role: "tool", contentType: "tool-result", toolName: "bash", toolCallId: "cb", text: bigBash },
        { id: "tc_sh", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "cs", text: "{}" },
        { id: "tr_sh", role: "tool", contentType: "tool-result", toolName: "bash", toolCallId: "cs", text: shortBash },
        { id: "tc_err", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "ce", text: "{}" },
        { id: "tr_err", role: "tool", contentType: "tool-result", toolName: "bash", toolCallId: "ce", text: errBash },
        { id: "tc_rf", role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: "cr", text: "{}" },
        { id: "tr_rf", role: "tool", contentType: "tool-result", toolName: "read_file", toolCallId: "cr", text: bigRead },
        { id: "a_tail", role: "assistant", contentType: "text", text: "done" },
        { id: "u_tail", role: "user", contentType: "text", text: "next" },
    ];

    const t1 = core.processTurn({ messages: msgs, state: createInitialState(), config: cfg, tokenCount: 10_000, renderTags: "none" });
    const rfRef = refForRaw(t1.state.messageRefs, "tr_rf")!;
    assert.equal(t1.state.viewLatches?.[rfRef]?.text, null);

    // Fold short, err, and read_file + storeCoveredOriginals (foldBackupOnly)
    const folded = core.applyCompression({
        ranges: [{
            startRef: refForRaw(t1.state.messageRefs, "tc_sh")!,
            endRef: rfRef,
            summary: "Folded mid tools",
        }],
        messages: t1.messages,
        state: t1.state,
        config: cfg,
    });
    const backed = storeCoveredOriginals(t1.contentStore, msgs, folded.state, [folded.state.blocks[0]!.blockId], defaultCountTokens);
    const deact = deactivateBlock(folded.state, [folded.state.blocks[0]!.blockId]);
    const expandedState = { ...deact, blocks: deact.blocks.map((b) => ({ ...b, expanded: true })) };

    const t2 = core.processTurn({ messages: msgs, state: expandedState, contentStore: backed, config: cfg, tokenCount: 10_000, renderTags: "none" });
    assert.equal(t2.messages.find((m) => m.id === "tr_sh")?.text, shortBash, "short output must not turn into CCR stub after decompress");
    assert.equal(t2.messages.find((m) => m.id === "tr_err")?.text, errBash, "exempt error must not turn into CCR stub after decompress");

    // Promote read_file via reprojectExcluded -> must pierce existing { text: null } latch
    const promoted = storeOriginal(t2.contentStore, {
        ref: rfRef,
        rawId: "tr_rf",
        text: bigRead,
        kind: "file read",
        toolName: "read_file",
        tokens: 800,
        head: bigRead.slice(0, 64),
        reprojectExcluded: true,
    });
    const t3 = core.processTurn({ messages: msgs, state: t2.state, contentStore: promoted, config: cfg, tokenCount: 10_000, renderTags: "none" });
    assert.ok(isStoredPlaceholderText(t3.messages.find((m) => m.id === "tr_rf")?.text ?? ""));
});

// ---------------------------------------------------------------------------
// R5-P0 #4a: Dashboard #save-pricing aborts on partial input-less rows
// ---------------------------------------------------------------------------

test("R5-P0-4a: Dashboard #save-pricing blocks partial rows without input instead of silently deleting prices", async () => {
    const html = renderPage("http://127.0.0.1:8787", "0.1.219");
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch);

    const putPayloads: unknown[] = [];
    const toasts: Array<{ msg: string; kind: string }> = [];

    class MockEl {
        private _id = "";
        get id() { return this._id; }
        set id(v: string) { this._id = String(v); if (this._id) byId.set(this._id, this); }
        tagName: string;
        hidden = false;
        disabled = false;
        checked = false;
        value = "";
        type = "";
        textContent = "";
        private _innerHTML = "";
        className = "";
        style: Record<string, string> = {};
        dataset: Record<string, string> = {};
        attrs: Record<string, string> = {};
        children: MockEl[] = [];
        listeners = new Map<string, Array<(ev: unknown) => unknown>>();
        parentElement: MockEl | null = null;
        classList = {
            set: new Set<string>(),
            add: (...cls: string[]) => cls.forEach((c) => this.classList.set.add(c)),
            remove: (...cls: string[]) => cls.forEach((c) => this.classList.set.delete(c)),
            toggle: (c: string, force?: boolean) => {
                if (force === undefined) {
                    if (this.classList.set.has(c)) this.classList.set.delete(c); else this.classList.set.add(c);
                } else if (force) this.classList.set.add(c); else this.classList.set.delete(c);
            },
            contains: (c: string) => this.classList.set.has(c),
        };
        constructor(tag = "div") { this.tagName = tag.toUpperCase(); }
        get innerHTML() { return this._innerHTML; }
        set innerHTML(v: string) { this._innerHTML = String(v); }
        setAttribute(k: string, v: string) { this.attrs[k] = String(v); if (k === "id") this.id = String(v); }
        getAttribute(k: string) { return this.attrs[k] ?? null; }
        removeAttribute(k: string) { delete this.attrs[k]; }
        appendChild(c: MockEl) { c.parentElement = this; this.children.push(c); if (c.id) byId.set(c.id, c); return c; }
        removeChild(c: MockEl | null) { if (!c) return null; const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); return c; }
        append(...nodes: Array<MockEl | string>) {
            for (const n of nodes) {
                if (typeof n === "string") { const t = new MockEl("#text"); t.textContent = n; this.appendChild(t); }
                else this.appendChild(n);
            }
        }
        replaceChildren(...nodes: MockEl[]) { this.children = []; for (const n of nodes) this.appendChild(n); }
        addEventListener(type: string, fn: (ev: unknown) => unknown) {
            const list = this.listeners.get(type) ?? [];
            list.push(fn);
            this.listeners.set(type, list);
        }
        async dispatchEventAsync(ev: { type: string }) {
            const eventObj = { target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...ev };
            for (const fn of this.listeners.get(ev.type) ?? []) await fn(eventObj);
        }
        querySelector(sel: string): MockEl | null {
            if (sel.startsWith("#")) return byId.get(sel.slice(1)) ?? null;
            const m = /^\[data-f="([^"]+)"\]$/.exec(sel);
            if (m) {
                const walk = (n: MockEl): MockEl | null => {
                    if (n.attrs["data-f"] === m[1]) return n;
                    for (const ch of n.children) { const r = walk(ch); if (r) return r; }
                    return null;
                };
                return walk(this);
            }
            return null;
        }
        querySelectorAll(sel: string): MockEl[] {
            if (sel === ".price-row") {
                const res: MockEl[] = [];
                const walk = (n: MockEl) => {
                    if (n.classList.set.has("price-row")) res.push(n);
                    for (const ch of n.children) walk(ch);
                };
                walk(this);
                return res;
            }
            return [];
        }
        closest() { return null; }
        focus() {}
        blur() {}
    }

    const byId = new Map<string, MockEl>();
    for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
        const el = new MockEl();
        el.id = m[1]!;
        byId.set(el.id, el);
    }

    const toastHost = byId.get("toast-host");
    assert.ok(toastHost);

    const cfgPayload = {
        path: "D:\\demo\\bili-antigravity.json",
        raw: "{}",
        passthrough: { enabled: false, source: null },
        compress: {},
        providers: {},
    };
    const storage = new Map<string, string>();
    const mockWin: Record<string, unknown> = {
        document: {
            hidden: false,
            documentElement: new MockEl("html"),
            body: new MockEl("body"),
            getElementById: (id: string) => byId.get(id) ?? null,
            createElement: (tag: string) => new MockEl(tag),
            createTextNode: (text: string) => { const e = new MockEl("#text"); e.textContent = text; return e; },
            querySelector: () => null,
            querySelectorAll: () => [],
            addEventListener: () => {},
        },
        location: { hash: "#/config", href: "http://127.0.0.1:8787/#/config", origin: "http://127.0.0.1:8787", pathname: "/" },
        navigator: { language: "zh-CN", clipboard: { writeText: async () => {} } },
        localStorage: {
            getItem: (k: string) => storage.get(k) ?? null,
            setItem: (k: string, v: string) => { storage.set(k, String(v)); },
            removeItem: (k: string) => { storage.delete(k); },
        },
        addEventListener: () => {},
        history: { replaceState: () => {}, pushState: () => {} },
        matchMedia: () => ({ matches: false, addEventListener: () => {} }),
        requestAnimationFrame: (fn: () => void) => { fn(); return 1; },
        setTimeout: () => 1,
        clearTimeout: () => {},
        setInterval: () => 1,
        clearInterval: () => {},
        fetch: async (url: string, init?: { method?: string; body?: string }) => {
            if (init?.method === "PUT" && url.endsWith("/config")) {
                putPayloads.push(JSON.parse(String(init.body ?? "{}")));
            }
            return {
                ok: true,
                status: 200,
                json: async () => (url.endsWith("/pricing") ? { models: [{ model: "custom-model-a", price: { input: 2, output: 8 }, override: null }] } : cfgPayload),
                text: async () => JSON.stringify(url.endsWith("/pricing") ? { models: [] } : cfgPayload),
            };
        },
        URLSearchParams,
        AbortController,
        Event: class { type: string; constructor(t: string) { this.type = t; } },
        console, Date, Math, JSON, Promise, Set, Map, RegExp, Error, Object, Array, Number, String, Boolean, encodeURIComponent, decodeURIComponent,
    };
    mockWin.window = mockWin;
    mockWin.self = mockWin;
    mockWin.globalThis = mockWin;

    vm.runInNewContext(scriptMatch![1]!, mockWin, { timeout: 5000 });
    for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));

    const pf = byId.get("pricing-fields")!;
    const spr = byId.get("save-pricing")!;
    assert.ok(pf && spr);

    const buildRow = (model: string, inputVal: string, outputVal: string) => {
        const row = new MockEl("div");
        row.classList.add("price-row");
        row.setAttribute("data-model", model);
        const inp = new MockEl("input");
        inp.setAttribute("data-f", "input");
        inp.value = inputVal;
        const outp = new MockEl("input");
        outp.setAttribute("data-f", "output");
        outp.value = outputVal;
        row.appendChild(inp);
        row.appendChild(outp);
        return row;
    };

    // Row 1: output filled while input is empty -> must abort with error toast & ZERO PUTs
    pf.replaceChildren(buildRow("custom-model-a", "", "12"));
    await spr.dispatchEventAsync({ type: "click" });
    assert.equal(putPayloads.length, 0, "missing input with output filled must NOT issue PUT /__bili/config");
    assert.ok(toastHost.children.some((el) => el.className.includes("err")), "missing input must display error toast");

    // Row 2: completely blank row skipped + valid row with input > 0 succeeds
    pf.replaceChildren(buildRow("blank-model", "", ""), buildRow("custom-model-b", "3.5", "14"));
    await spr.dispatchEventAsync({ type: "click" });
    assert.equal(putPayloads.length, 1);
    assert.deepEqual(putPayloads[0], { billing: { prices: { "custom-model-b": { input: 3.5, output: 14 } } } });
});

// ---------------------------------------------------------------------------
// R5-P0 #4b/#4c & P2: config rollback keeps billingOverrides, 400 validation,
// and sessions.max / residentMaxBytes restart detection
// ---------------------------------------------------------------------------

test("R5-P0-4b/4c & R5-P2: failed loadOptions keeps billingOverrides intact, handleConfigPut returns 400 on bad cacheKeepalive/legacy route, and restart keys detect session caps", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-r5-cfg-"));
    const cfgPath = path.join(dir, "bili-antigravity.json");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = cfgPath;

    try {
        const rawBefore = {
            upstream: "https://daily-cloudcode-pa.googleapis.com",
            billing: { prices: { "r5-model": { input: 7.5, output: 15 } } },
        };
        writeFileSync(cfgPath, JSON.stringify(rawBefore), "utf8");
        loadOptions({});
        assert.equal(resolveBillingPrice("r5-model")?.input, 7.5);

        const rawAfter = {
            upstream: "https://daily-cloudcode-pa.googleapis.com",
            billing: { prices: { "r5-model": { input: 99, output: 99 } } },
            sessions: { max: 42, residentMaxBytes: 123_456 },
            upstreamProxy: "not-a-valid-proxy-url://:::",
        };
        writeFileSync(cfgPath, JSON.stringify(rawAfter), "utf8");
        const changed = diffRestartRequiredKeys(rawBefore, rawAfter);
        assert.ok(changed.includes("sessions.max"), `expected sessions.max in restart diff, got ${JSON.stringify(changed)}`);
        assert.ok(changed.includes("sessions.residentMaxBytes"), `expected sessions.residentMaxBytes in restart diff, got ${JSON.stringify(changed)}`);

        assert.throws(() => loadOptions({}), /proxy|URL|invalid/i);
        assert.equal(billingOverrides()["r5-model"]?.input, 7.5, "failed loadOptions must NOT mutate in-memory billingOverrides");
        assert.equal(resolveBillingPrice("r5-model")?.input, 7.5);

        // Restore valid file and test handleConfigPut 400 handling on invalid cacheKeepalive + legacy provider
        writeFileSync(cfgPath, JSON.stringify({
            upstream: "https://daily-cloudcode-pa.googleapis.com",
        }), "utf8");

        const badKeepaliveFile = JSON.stringify({
            upstream: "https://daily-cloudcode-pa.googleapis.com",
            cacheKeepalive: { enabled: "yes-invalid" },
        });
        const r1 = makeStubRes();
        await handleConfigPut(makeStubReq("PUT", { file: badKeepaliveFile }), r1.res, undefined, 8787);
        assert.equal(r1.out.code, 400, `invalid cacheKeepalive in file must return 400, got ${r1.out.code}: ${r1.out.body}`);

        const badLegacyFile = JSON.stringify({
            upstream: "https://daily-cloudcode-pa.googleapis.com",
            providers: { legacy: "https://legacy-string.example.com" },
        });
        const r2 = makeStubRes();
        await handleConfigPut(makeStubReq("PUT", { file: badLegacyFile }), r2.res, undefined, 8787);
        assert.equal(r2.out.code, 400, `legacy string provider in file must return 400, got ${r2.out.code}: ${r2.out.body}`);

        // Empty cacheKeepalive {} is an unset override (accepted by loadOptions) and must return 200
        const emptyKeepaliveFile = JSON.stringify({
            upstream: "https://daily-cloudcode-pa.googleapis.com",
            cacheKeepalive: {},
        });
        const r3 = makeStubRes();
        await handleConfigPut(makeStubReq("PUT", { file: emptyKeepaliveFile }), r3.res, undefined, 8787);
        assert.equal(r3.out.code, 200, `empty cacheKeepalive {} must be accepted with 200, got ${r3.out.code}: ${r3.out.body}`);
    } finally {
        setBillingOverrides(undefined);
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        rmrf(dir);
    }
});

// ---------------------------------------------------------------------------
// R5-P1 #5: Shutdown reaps silent requestless sockets at Pass 2 (<25s) while
// preserving #3890 Pass-1 grace at 10s
// ---------------------------------------------------------------------------

test("R5-P1-5: POST /__bili/shutdown holds Pass 1 at 10s (#3890) then reaps silent requestless sockets on Pass 2 (<25s exit)", { timeout: 45_000 }, async () => {
    const tmpState = mkdtempSync(path.join(tmpdir(), "bili-r5-drain-"));
    const child = spawn(
        process.execPath,
        [
            "--import", "./tests/preload-storage-baseline.mjs",
            "--import", "./tests/preload-test-env.mjs",
            "--import", "tsx",
            DRAIN_FIXTURE,
        ],
        {
            cwd: path.resolve(TEST_DIR, ".."),
            env: {
                ...process.env,
                XDG_STATE_HOME: tmpState,
                BILI_STORAGE_UNIFIED: "legacy",
            },
            stdio: ["ignore", "pipe", "pipe"],
        },
    );

    let sock: net.Socket | null = null;
    try {
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
        child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });

        const port = await new Promise<number>((resolve, reject) => {
            const deadline = setTimeout(() => reject(new Error(`fixture did not become ready; stdout=${stdout} stderr=${stderr}`)), 15_000);
            const onData = () => {
                const m = /READY (\d+)/.exec(stdout);
                if (m) {
                    clearTimeout(deadline);
                    child.stdout.off("data", onData);
                    resolve(Number(m[1]));
                }
            };
            child.stdout.on("data", onData);
            child.once("exit", (code) => {
                clearTimeout(deadline);
                reject(new Error(`fixture exited early code=${code}; stderr=${stderr}`));
            });
        });

        // Connect a silent requestless socket (never sends HTTP bytes, simulating browser/IDE idle socket)
        sock = net.connect({ host: "127.0.0.1", port });
        await new Promise<void>((resolve, reject) => {
            sock!.once("connect", resolve);
            sock!.once("error", reject);
        });
        sock.on("error", () => {});

        const t0 = Date.now();
        const sdRes = await fetch(`http://127.0.0.1:${port}/__bili/shutdown`, { method: "POST" });
        assert.equal(sdRes.status, 202);

        const exitCode = await new Promise<number | null>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`shutdown exceeded 24.5s; stderr=${stderr}`)), 24_500);
            child.once("exit", (code) => {
                clearTimeout(timer);
                resolve(code);
            });
        });
        const elapsed = Date.now() - t0;
        assert.equal(exitCode, 0, `expected clean exit 0, got ${exitCode}; stderr=${stderr}`);
        assert.ok(elapsed >= 19_000 && elapsed < 24_500, `expected shutdown between 19s (Pass-1 10s hold + Pass-2 20s reap) and 24.5s, got ${elapsed}ms; stderr=${stderr}`);
        assert.match(stderr, /extending drain 1\//, "Pass 1 must extend drain to preserve #3890");
        assert.match(stderr, /reaped 1 silent requestless socket/, "Pass 2 must reap silent requestless socket before 25s");
    } finally {
        try { sock?.destroy(); } catch { /* ignore */ }
        if (child.exitCode === null) {
            try { child.kill("SIGKILL"); } catch { /* ignore */ }
        }
        rmrf(tmpState);
    }
});

// ---------------------------------------------------------------------------
// R5-P1 #6: continuationReplay protects unmaterialized pendingFold flags &
// Google adapter + v1internal preserve continuationToken on MAX_TOKENS
// ---------------------------------------------------------------------------

test("R5-P1-6: continuationReplay keeps pendingFold flags intact and continuationToken survives adapter + v1internal unwrap/wrap", async () => {
    _resetSessionsForTest();
    try {
        const s = createSession("r5-p1-6-replay", { protocol: "google", upstreamOrigin: "http://127.0.0.1:19999" });
        s.stats.pendingFoldUsage = true;
        s.stats.pendingFoldPrune = true;

        const adapter: CompressLoopAdapter = {
            buildRequest: (_msgs, _sys, body) => body,
            async *parseStream() {
                yield { kind: "text", delta: "continued reply" };
                yield { kind: "usage", inputTokens: 1200, outputTokens: 20, cachedTokens: 1000 };
                yield { kind: "done", finishReason: "MAX_TOKENS" };
            },
            emitText: (d) => Buffer.from(d),
            emitToolCall: () => Buffer.alloc(0),
            emitMarker: () => Buffer.alloc(0),
            emitCompletion: () => Buffer.from("[DONE]"),
            emitError: (m) => Buffer.from(m),
        };
        const ctx: LoopCtx = {
            core: createCore(),
            config: defaultConfig(200_000),
            messages: [{ id: "u1", role: "user", contentType: "text", text: "go" }],
            session: s,
            log: () => {},
            continuationReplay: true,
            protocol: "google",
        };
        const upstream = new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
        for await (const _chunk of runCompressLoop(upstream, ctx, {}, { url: "http://127.0.0.1:19999", headers: {} }, adapter, "")) {
            // drain
        }
        assert.equal(s.stats.pendingFoldUsage, true, "continuationReplay without materialized fold must NOT retire pendingFoldUsage");
        assert.equal(s.stats.pendingFoldPrune, true, "continuationReplay without materialized fold must NOT clear pendingFoldPrune");

        // Adapter continuationToken / continuation_token preservation on !sawRealToolCall MAX_TOKENS
        const gAdapter = createGoogleAdapter({}, undefined, undefined, "gemini-4-neon-xhigh");
        const sse = `data: ${JSON.stringify({
            continuationToken: "tok-top-1",
            candidates: [{
                index: 0,
                content: { role: "model", parts: [{ text: "half answer" }] },
                finishReason: "MAX_TOKENS",
                continuation_token: "tok-cand-2",
            }],
            usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 40, totalTokenCount: 540 },
        })}\n\n`;
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
            start(c) {
                c.enqueue(enc.encode(sse));
                c.close();
            },
        });
        let emitted = "";
        for await (const ev of gAdapter.parseStream(stream, 1)) {
            if (ev.kind === "done") {
                emitted += gAdapter.emitCompletion({ finishReason: ev.finishReason, terminalExtra: ev.terminalExtra }).toString("utf8");
            }
        }
        assert.ok(emitted.includes('"continuationToken":"tok-top-1"'), `top-level continuationToken dropped: ${emitted}`);
        assert.ok(emitted.includes('"continuation_token":"tok-cand-2"'), `candidate continuation_token dropped: ${emitted}`);

        // v1internal unwrap / wrap round-trip preserves outer continuationToken
        const outerJson = JSON.stringify({
            response: { candidates: [{ index: 0, finishReason: "MAX_TOKENS" }] },
            continuationToken: "outer-tok-9",
            traceId: "t1",
        });
        const unwrapped = JSON.parse(unwrapV1ResponseJson(outerJson)) as Record<string, unknown>;
        assert.equal(unwrapped.continuationToken, "outer-tok-9");
        const rewrapped = JSON.parse(wrapV1ResponseJson(JSON.stringify(unwrapped))) as Record<string, unknown>;
        assert.equal(rewrapped.continuationToken, "outer-tok-9");
    } finally {
        _resetSessionsForTest();
    }
});

// ---------------------------------------------------------------------------
// R5-P1 #7: Google functionResponse.parts[].text archived + stripped without
// touching inlineData media
// ---------------------------------------------------------------------------

test("R5-P1-7: batch-prune & coreToGoogle archive and strip pure-text fr.parts while keeping inlineData intact", () => {
    const mediaPart = { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } };
    const textA = "INLINE_PART_ALPHA " + "a".repeat(600);
    const textB = "INLINE_PART_BETA " + "b".repeat(600);

    const msgs: BiliMessage[] = [
        { id: "u0", role: "user", contentType: "text", text: "inspect" },
        {
            id: "tc_rf1",
            role: "assistant",
            contentType: "tool-call",
            toolName: "read_file",
            toolCallId: "c_rf1",
            text: JSON.stringify({ Path: "src/foo.ts", StartLine: 1, EndLine: 100 }),
        },
        {
            id: "tr_rf1",
            role: "tool",
            contentType: "tool-result",
            toolName: "read_file",
            toolCallId: "c_rf1",
            text: "Showing lines 1-100 of 100\n" + "line ".repeat(150),
            rawGoogleParts: [{
                functionResponse: {
                    id: "c_rf1",
                    name: "read_file",
                    response: { output: "Showing lines 1-100 of 100\n" + "line ".repeat(150) },
                    parts: [{ text: textA }],
                },
            }],
        },
        {
            id: "tc_rf2",
            role: "assistant",
            contentType: "tool-call",
            toolName: "read_file",
            toolCallId: "c_rf2",
            text: JSON.stringify({ Path: "src/foo.ts", StartLine: 1, EndLine: 200 }),
        },
        {
            id: "tr_rf2",
            role: "tool",
            contentType: "tool-result",
            toolName: "read_file",
            toolCallId: "c_rf2",
            text: "Showing lines 1-200 of 200\n" + "line ".repeat(220),
            rawGoogleParts: [{
                functionResponse: {
                    id: "c_rf2",
                    name: "read_file",
                    response: { output: "Showing lines 1-200 of 200\n" + "line ".repeat(220) },
                    parts: [{ text: textB }],
                },
            }],
        },
        { id: "u_tail", role: "user", contentType: "text", text: "continue" },
    ];

    const cfg: Partial<BatchPruneConfig> = {
        enabled: true,
        dedupReads: true,
        snipEnabled: true,
        snipTriggerRatio: 0.5,
        snipTargetRatio: 0.3,
        snipMinToolTokens: 100,
        snipKeepRecentMessages: 1,
        minSavingsTokens: 1,
    };
    const res = applyBatchPrunePass(msgs, {
        config: cfg,
        ledger: createBatchPruneLedger(),
        contentStore: createContentStore(),
        refByRawId: { u0: "m00001", tc_rf1: "m00002", tr_rf1: "m00003", tc_rf2: "m00004", tr_rf2: "m00005", u_tail: "m00006" },
        modelContextLimit: 5000,
        currentTokens: 4200,
        currentTokensReflectsReplay: true,
        nowMs: Date.now(),
    });

    // Deduped read_file entry (tr_rf1) must drop pure-text fr.parts
    type FrWrap = { functionResponse?: { parts?: Array<Record<string, unknown>> } };
    const dedupFr = (res.messages[2]!.rawGoogleParts?.[0] as FrWrap | undefined)?.functionResponse;
    assert.equal(dedupFr?.parts, undefined, "pure-text fr.parts must be stripped on dedup-read");

    // Snipped entry (tr_rf2) must archive textB into contentStore and strip pure-text fr.parts
    assert.ok(res.contentStore, "res.contentStore must be defined");
    const storedEntry = res.contentStore.byRef["m00005"];
    assert.ok(storedEntry, "snipped tool result must be archived into contentStore");
    assert.ok(res.contentStore.byHash[storedEntry!.hash]?.includes("INLINE_PART_BETA"), "archived entry must include fr.parts[].text");
    const snipFr = (res.messages[4]!.rawGoogleParts?.[0] as FrWrap | undefined)?.functionResponse;
    assert.equal(snipFr?.parts, undefined, "pure-text fr.parts must be stripped on snip");

    // Replay parity
    const replayed = replayBatchPruneCommitted(msgs, res.ledger, {
        refByRawId: { u0: "m00001", tc_rf1: "m00002", tr_rf1: "m00003", tc_rf2: "m00004", tr_rf2: "m00005", u_tail: "m00006" },
        contentStore: res.contentStore,
    });
    assert.deepEqual(replayed.messages, res.messages);

    // Kernel coreToGoogle stub projection also strips pure-text fr.parts while retaining inlineData
    const stubProjected = coreToGoogle([{
        id: "tr_stub",
        role: "tool",
        contentType: "tool-result",
        toolName: "bash",
        toolCallId: "c_stub",
        text: '📦 [acp-stored #m00099 · file read · 2,000 tok]\n   → acp_retrieve("m00099") returns the full text',
        rawGoogleParts: [{
            functionResponse: {
                id: "c_stub",
                name: "bash",
                response: { output: "stale" },
                parts: [{ text: "stale inner part text" }, mediaPart],
            },
        }],
    }]);
    const outFr = (stubProjected[0]!.parts[0] as { functionResponse?: { response?: { output?: string }; parts?: Array<Record<string, unknown>> } }).functionResponse!;
    assert.ok(outFr.response?.output?.includes("#m00099"));
    assert.equal(outFr.parts?.some((p) => typeof p.text === "string"), false);
    assert.equal(outFr.parts?.some((p) => Boolean(p.inlineData)), true);

    // #R5-MEDIUM: dedup-command must archive fr.parts[].text into contentStore before stripping it
    const cmdOutA = "cmd stdout A\n" + "line\n".repeat(160);
    const cmdMsgs: BiliMessage[] = [
        { id: "cu0", role: "user", contentType: "text", text: "go" },
        { id: "ctc1", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "cc1", text: JSON.stringify({ command: "npm test" }) },
        {
            id: "ctr1",
            role: "tool",
            contentType: "tool-result",
            toolName: "bash",
            toolCallId: "cc1",
            text: cmdOutA,
            rawGoogleParts: [{
                functionResponse: {
                    id: "cc1",
                    name: "bash",
                    response: { output: cmdOutA },
                    parts: [{ text: "CMD_PART_BETA_SECRET_DETAIL" }],
                },
            }],
        },
        { id: "ctc2", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "cc2", text: JSON.stringify({ command: "npm test" }) },
        { id: "ctr2", role: "tool", contentType: "tool-result", toolName: "bash", toolCallId: "cc2", text: "clean" },
        { id: "cu_tail", role: "user", contentType: "text", text: "done" },
    ];
    const cmdRes = applyBatchPrunePass(cmdMsgs, {
        config: { ...cfg, preserveRecentMessages: 1, dedupReads: false, dedupCommands: true, snipEnabled: false },
        ledger: createBatchPruneLedger(),
        contentStore: createContentStore(),
        refByRawId: { cu0: "m00001", ctc1: "m00002", ctr1: "m00003", ctc2: "m00004", ctr2: "m00005", cu_tail: "m00006" },
        modelContextLimit: 5000,
        currentTokens: 2000,
        currentTokensReflectsReplay: true,
        nowMs: Date.now(),
    });
    assert.ok(cmdRes.contentStore, "cmdRes.contentStore must be defined");
    const cmdStored = cmdRes.contentStore.byRef["m00003"];
    assert.ok(cmdStored, "dedup-command must archive superseded output into contentStore");
    assert.ok(cmdRes.contentStore.byHash[cmdStored!.hash]?.includes("CMD_PART_BETA_SECRET_DETAIL"), "dedup-command archive must retain fr.parts[].text");
    const dedupCmdFr = (cmdRes.messages[2]!.rawGoogleParts?.[0] as FrWrap | undefined)?.functionResponse;
    assert.equal(dedupCmdFr?.parts, undefined, "dedup-command must strip pure-text fr.parts on wire after archiving");
});

// ---------------------------------------------------------------------------
// R5-P1 #8: detectPreTurnHistoryRewrite short-tail check ignores side-request
// unmatched=0 shortcut when real active blocks lack live coverage
// ---------------------------------------------------------------------------

test("R5-P1-8: detectPreTurnHistoryRewrite detects 3..9-message short-tail rewrite even when fold-reconcile short-circuits unmatched=0", () => {
    _resetSessionsForTest();
    try {
        const s = createSession("r5-p1-8-short-tail");
        const oldRefs = Array.from({ length: 24 }, (_, i) => `old_${i}`);
        s.state.blocks.push({
            blockId: "b1",
            runId: "r1",
            tier: 1,
            summary: "Old summary",
            directMessageIds: oldRefs.slice(0, 16),
            effectiveMessageIds: oldRefs.slice(0, 16),
            directBlockIds: [],
            compressedTokens: 200,
            createdAt: 1000,
            survivedCount: 1,
            generation: "young",
            active: true,
        });
        const knownBefore = new Set(oldRefs);

        // Short-tail rewrite (5 msgs: 1 known tail + 4 brand-new), fold-reconcile skipped with unmatched=0
        const shortTailRes = detectPreTurnHistoryRewrite(
            s,
            knownBefore,
            ["old_23", "fresh_1", "fresh_2", "fresh_3", "fresh_4"],
            { kind: "noop", unmatched: 0 },
        );
        assert.equal(shortTailRes.detected, true);
        assert.equal(shortTailRes.compactShortCut, true);

        // Unrelated side request (5 msgs: 0 known refs) must NOT trigger rewrite
        const sideReqRes = detectPreTurnHistoryRewrite(
            s,
            knownBefore,
            ["side_1", "side_2", "side_3", "side_4", "side_5"],
            { kind: "noop", unmatched: 0 },
        );
        assert.equal(sideReqRes.detected, false);

        // Dormant (already deactivated) block with unmatched=0 stays on #2695 orphan-reap path
        s.state.blocks[0]!.active = false;
        const dormantRes = detectPreTurnHistoryRewrite(
            s,
            knownBefore,
            ["old_23", "fresh_1", "fresh_2", "fresh_3", "fresh_4"],
            { kind: "noop", unmatched: 0 },
        );
        assert.equal(dormantRes.detected, false);
    } finally {
        _resetSessionsForTest();
    }
});

// ---------------------------------------------------------------------------
// R5-P2: Auto-GC per-dir single-flight lock, mutation listener, and 409 guard
// ---------------------------------------------------------------------------

test("R5-P2: gcSessionFiles coalesces concurrent sweeps per dir, triggers mutation listener, and blocks /__bili/storage/gc mode=safe with 409", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-r5-gc-"));
    const sessDir = path.join(dir, "sessions");
    const prevSessDir = process.env.BILI_SESSIONS_DIR;
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevAge = process.env.BILI_SESSION_MAX_AGE_DAYS;
    process.env.BILI_SESSIONS_DIR = sessDir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_SESSION_MAX_AGE_DAYS = "1";
    _resetSessionsForTest();

    let unreg: (() => void) | null = null;
    try {
        const store = new SessionStore({ dir: sessDir, debounceMs: 0, enabled: true });
        _setStoreForTest(store);

        // Seed an expired legacy file matching viewFromParsed shape so live sweep removes it
        const oldPath = path.join(sessDir, "expired-r5-gc.json");
        const oldSavedAt = Date.now() - 5 * 86_400_000;
        writeFileSync(
            oldPath,
            JSON.stringify({
                version: 1,
                id: "expired-r5-gc",
                savedAt: oldSavedAt,
                lastSeen: oldSavedAt,
                stats: { contextTokens: 10 },
                state: { blocks: [] },
            }),
            "utf8",
        );
        const oldDate = new Date(oldSavedAt);
        const { utimesSync } = await import("node:fs");
        utimesSync(oldPath, oldDate, oldDate);

        let listenerCalls = 0;
        unreg = registerGcMutationListener(() => { listenerCalls++; });

        const p1 = gcSessionFiles({ forceEnabled: true, maxAgeDays: 1 });
        assert.equal(isSessionGcInProgress(), true, "isSessionGcInProgress must report true while sweep is in flight");
        const p2 = gcSessionFiles({ forceEnabled: true, maxAgeDays: 1 });

        // Concurrent POST /__bili/storage/gc mode=safe must return 409 instead of colliding
        const req = Object.assign(new Readable({ read() { this.push(JSON.stringify({ mode: "safe" })); this.push(null); } }), {
            method: "POST",
            url: "/__bili/storage/gc",
            headers: { host: "127.0.0.1:8787" },
            socket: { remoteAddress: "127.0.0.1" },
        }) as unknown as IncomingMessage;
        const { res, out } = makeStubRes();
        type AdminCtx = Parameters<typeof handleAdminRoute>[2];
        await handleAdminRoute(req, res, {
            opts: { host: "127.0.0.1" },
            core: createCore(),
            config: defaultConfig(200_000),
            log: () => {},
            instanceId: "r5-gc-test",
            instanceStartedAt: Date.now(),
            proxyWatchers: new Set(),
            initialWatcherPid: null,
            bootReady: () => true,
            requestShutdown: () => {},
        } as unknown as AdminCtx);
        assert.equal(out.code, 409, `safe GC during active sweep must return 409, got ${out.code}: ${out.body}`);

        const [r1, r2] = await Promise.all([p1, p2]);
        assert.equal(r1, r2, "concurrent gcSessionFiles calls on the same dir must share one flight promise");
        assert.equal(isSessionGcInProgress(), false);
        assert.equal(existsSync(oldPath), false);
        assert.equal(listenerCalls, 1, "mutation listener must fire once per coalesced mutating sweep");
    } finally {
        unreg?.();
        _resetStoreForTest();
        _resetSessionsForTest();
        if (prevSessDir === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = prevSessDir;
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevAge === undefined) delete process.env.BILI_SESSION_MAX_AGE_DAYS;
        else process.env.BILI_SESSION_MAX_AGE_DAYS = prevAge;
        rmrf(dir);
    }
});
