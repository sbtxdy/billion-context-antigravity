import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import {
    createCore,
    createInitialState,
    deactivateBlock,
    defaultConfig,
    defaultCountTokens,
    isStoredPlaceholderText,
    prune,
    refForRaw,
    storeCoveredOriginals,
    type CoreMessage,
} from "acp-kernel";
import { googleToCore, type GoogleRequestBody } from "acp-kernel/wire";
import { applyBatchPrunePass, createBatchPruneLedger } from "../src/batch-prune.ts";
import { parseCompressSettings, type ProxyOptions } from "../src/config.ts";
import { googleInlineTextTokens } from "../src/image-tokens.ts";
import {
    SessionStore,
    _resetStoreForTest,
    _setStoreForTest,
    relPathFor,
} from "../src/persist.ts";
import {
    estimateCoreMessages,
    estimateCoreMessagesUpper,
    estimateCoreMessagesUpperBytes,
} from "../src/preflight.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { startServer } from "../src/server.ts";
import { estimateWireOverhead } from "../src/server/budget.ts";
import {
    _resetSessionsForTest,
    getSession,
    peekSession,
    snapshotMessages,
} from "../src/session.ts";
import { gcSessionFiles } from "../src/session-gc.ts";
import { planIngest, type LegacySessionLike } from "../src/storage/ingest.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { renderPage } from "../src/web/page.ts";
import { rmrf } from "./tmp-rm.ts";

function makeLegacySession(id: string, msgs: Array<{ id: string; role: string; contentType: string; text: string }>): LegacySessionLike {
    return {
        id,
        createdAt: 1_000,
        lastSeen: 2_000,
        meta: { protocol: "google", upstreamOrigin: "https://example.test", label: `lbl-${id}` },
        stats: { requests: 3 },
        metadata: { label: `lbl-${id}` },
        state: { blocks: [], nextBlockId: 1, nextRunId: 1, messageRefs: { byRaw: {}, byRef: {} } },
        blockContents: new Map(),
        lastMessages: msgs as unknown as LegacySessionLike["lastMessages"],
        lastMessagesFolded: false,
        pluginSnapshot: undefined,
        contentStore: undefined,
    } as unknown as LegacySessionLike;
}

// ---------------------------------------------------------------------------
// R4-1 & R4-4: Archived session tombstone reconstruction, GC protection, and
// preventing loadSync from reviving archived sessions from stale legacy JSONs.
// ---------------------------------------------------------------------------

test("R4-1: restoreArchived recreates missing sessions & conversations rows before deleting archive log", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-r4-restore-"));
    try {
        const dbPath = path.join(dir, "index.db");
        const archiveDir = path.join(dir, "archive");
        const store = UnifiedStore.open(dbPath);
        try {
            const sid = "sess-missing-tombstone";
            const msgText = "Archived message payload ".repeat(20);
            store.ingestSession(planIngest(makeLegacySession(sid, [
                { id: "m1", role: "user", contentType: "text", text: msgText },
            ])));
            const arch = store.archiveSession(sid, { archiveDir });
            assert.equal(arch.ok, true);
            assert.equal(store.getSessionRow(sid)?.status, "archived");

            // Simulate tombstone loss (e.g. external DB purge / GC / rm) while archive log still exists.
            store.deleteSession(sid);
            assert.equal(store.getSessionRow(sid), null);

            const restored = store.restoreArchived(sid, { archiveDir });
            assert.deepEqual(restored, { ok: true });
            const row = store.getSessionRow(sid);
            assert.ok(row, "restoreArchived must upsert missing session row");
            assert.equal(row!.status, "active");
            assert.equal(row!.label, `lbl-${sid}`);
            assert.equal(store.allMessageIds(sid).length, 1);

            const convClaim = store.lookupConversation("proxy", sid);
            assert.equal(convClaim, sid, "conversations binding must be re-established");

            const exportPath = path.join(archiveDir, UnifiedStore.ARCHIVE_LOG_NAME);
            const remaining = fs.existsSync(exportPath) ? fs.readFileSync(exportPath, "utf8").trim() : "";
            assert.equal(remaining, "", "restored session must be removed from archive.jsonl");
        } finally {
            store.close();
        }
    } finally {
        rmrf(dir);
    }
});

test("R4-1 & R4-4: GC Loop 1 preserves archived SQLite tombstones and loadSync never revives archived sessions from stale .json", async () => {
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-r4-gc-archive-"));
    try {
        _resetSessionsForTest();
        _resetStoreForTest();

        const sessId = "sess-r4-archived";
        const origin = "https://example.test";
        // Step 1: Write genuine legacy .json + SQLite row in shadow mode.
        process.env.BILI_STORAGE_UNIFIED = "shadow";
        process.env.BILI_STORAGE_JSON_WRITER = "on";
        const shadowStore = new SessionStore({ dir, debounceMs: 60_000, enabled: true });
        _setStoreForTest(shadowStore);
        const s = getSession(sessId, { protocol: "google", upstreamOrigin: origin });
        snapshotMessages(s, [
            { id: "m_old", role: "user", contentType: "text", text: "legacy persisted text" } as CoreMessage,
        ]);
        s.stats.requests = 5;
        assert.equal(shadowStore.flushSync(s), true);
        shadowStore.closeQuietly();
        _resetSessionsForTest();
        _resetStoreForTest();

        // Age both the envelope savedAt timestamp and the legacy .json file mtime beyond 7 days so GC Loop 1 inspects it.
        const legacyPath = path.join(dir, relPathFor(sessId, "google", origin));
        assert.equal(fs.existsSync(legacyPath), true, "shadow mode must produce legacy .json");
        const oldMs = Date.now() - 30 * 86_400_000;
        const agedEnv = JSON.parse(fs.readFileSync(legacyPath, "utf8")) as { savedAt?: number; payload?: { savedAt?: number } };
        agedEnv.savedAt = oldMs;
        if (agedEnv.payload) agedEnv.payload.savedAt = oldMs;
        fs.writeFileSync(legacyPath, JSON.stringify(agedEnv));
        fs.utimesSync(legacyPath, new Date(oldMs), new Date(oldMs));

        // Step 2: Reopen in full mode (jsonWriter off) and archive in SQLite while keeping legacy .json on disk.
        process.env.BILI_STORAGE_UNIFIED = "full";
        process.env.BILI_STORAGE_JSON_WRITER = "off";
        const fullStore = new SessionStore({ dir, debounceMs: 60_000, enabled: true });
        _setStoreForTest(fullStore);
        const archiveDir = path.join(dir, "archive");
        const arch = fullStore.unifiedArchiveSession(sessId, archiveDir);
        assert.equal(arch?.ok, true);
        assert.equal(fullStore.unifiedIsArchived(sessId), true);

        // R4-4: loadSync (both read-only and read-write) must return null rather than importing stale .json!
        assert.equal(fullStore.loadSync(sessId, { protocol: "google", upstreamOrigin: origin }, { readOnly: true }), null);
        assert.equal(fullStore.loadSync(sessId, { protocol: "google", upstreamOrigin: origin }), null);
        assert.equal(fullStore.unifiedIsArchived(sessId), true, "loadSync must not flip archived tombstone back to active");

        // R4-1: GC Loop 1 must NOT delete the archived SQLite tombstone via unifiedRemoveOnly.
        await gcSessionFiles({ dir, store: fullStore, forceEnabled: true, maxAgeDays: 7 });
        assert.equal(fullStore.unifiedIsArchived(sessId), true, "GC Loop 1 must keep archived SQLite tombstone intact");
        assert.equal(fs.existsSync(legacyPath), false, "pure-sqlite writerOff GC safely prunes stale frozen legacy .json");

        fullStore.closeQuietly();

        // Confirm restoreArchived still succeeds from archiveDir after GC!
        const checkDb = UnifiedStore.open(path.join(dir, "index.db"));
        try {
            assert.deepEqual(checkDb.restoreArchived(sessId, { archiveDir }), { ok: true });
            assert.equal(checkDb.getSessionRow(sessId)?.status, "active");
            assert.equal(checkDb.allMessageIds(sessId).length, 1);
        } finally {
            checkDb.close();
        }
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevWriter;
        rmrf(dir);
    }
});

// ---------------------------------------------------------------------------
// R4-5: >500 committed entries eviction + excludeTools emergency-snip CCR safety
// ---------------------------------------------------------------------------

test("R4-5: evicted emergency-snip excludeTools entries stay CCR-projected across processTurn without resurrecting raw text", () => {
    const messages: CoreMessage[] = [
        { id: "u1", role: "user", contentType: "text", text: "inspect repository" },
        { id: "tc_rf", role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: "call_rf", text: JSON.stringify({ Path: "D:\\repo\\big.ts" }) },
        { id: "tr_rf", role: "tool", contentType: "tool-result", toolName: "read_file", toolCallId: "call_rf", text: "Showing lines 1-500 of 500\n" + "const payload = 123456;\n".repeat(1_200) },
        { id: "a_tail", role: "assistant", contentType: "text", text: "working on tail" },
        { id: "u_tail", role: "user", contentType: "text", text: "next step" },
    ];

    const ccrCfg = {
        enabled: true,
        toolName: "acp_retrieve",
        minToolTokens: 500,
        excludeTools: ["read_file", "view_file"],
        maxHeadChars: 96,
        retrieveInlineTokens: 500,
    };
    const core = createCore();
    const kcfg = defaultConfig(100_000, {
        ccr: ccrCfg,
        preserveRecentMessages: 2,
        preserveRecentTokens: 0,
    });

    const turn1 = core.processTurn({
        messages,
        state: createInitialState(),
        config: kcfg,
        tokenCount: 5_000,
        renderTags: "text-only",
    });
    const rfRef = refForRaw(turn1.state.messageRefs, "tr_rf")!;
    assert.ok(/^m\d+$/.test(rfRef));
    // Verify excluded read_file is NOT stored by ccrStoreNode directly on Turn 1.
    assert.equal(turn1.contentStore.byRef[rfRef], undefined);

    // Seed a ledger > 500 live entries (older emergency-snip entries so our new snip lands in contentStore,
    // plus one older entry or high turn count so tr_rf can be evicted on a subsequent >500 pass).
    const bloated = createBatchPruneLedger();
    bloated.turnCounter = 50;
    const liveIds = new Set<string>(messages.map((m) => m.id));
    for (let i = 0; i < 510; i++) {
        const id = `live_snip_${i}`;
        liveIds.add(id);
        bloated.committed[id] = {
            kind: "dedup-read",
            stubText: `[dedup ${i}]`,
            savedTokens: 500,
            committedAtTurn: 49,
        };
    }

    const pass1 = applyBatchPrunePass(turn1.messages, {
        config: {
            enabled: true,
            snipEnabled: true,
            snipTriggerRatio: 0.80,
            snipTargetRatio: 0.50,
            snipKeepRecentMessages: 2,
            snipMinToolTokens: 100,
            minSavingsTokens: 100,
        },
        ledger: bloated,
        contentStore: turn1.contentStore,
        refByRawId: turn1.state.messageRefs.byRaw,
        liveRawIds: liveIds,
        modelContextLimit: 100_000,
        currentTokens: 90_000,
        currentTokensReflectsReplay: true,
        cachedPrefixTokens: 90_000,
    });
    assert.ok(pass1.contentStore?.byRef[rfRef], "emergency-snip must archive read_file into contentStore");
    assert.ok(Object.keys(pass1.ledger.committed).length <= 500);

    // Force tr_rf out of ledger.committed (as happens after 500 newer committed entries accumulate).
    delete pass1.ledger.committed.tr_rf;

    // Next turn arrives with raw unpruned client history + stored contentStore -> ccrStoreNode must still re-project!
    const turn2 = core.processTurn({
        messages,
        state: turn1.state,
        contentStore: pass1.contentStore,
        config: kcfg,
        tokenCount: 5_000,
        renderTags: "text-only",
    });
    const trAfter = turn2.messages.find((m) => m.id === "tr_rf")!;
    assert.ok(
        trAfter.text?.includes(`[acp-stored #${rfRef}`),
        `evicted excludeTools entry backed in contentStore must stay placeholder-projected, got: ${trAfter.text?.slice(0, 120)}`,
    );
});

test("R4-5 + AC-R5-B3: fold-backed excludeTools stays verbatim after decompress, then upgrades to reprojectExcluded on emergency-snip", () => {
    const rawText = "Showing lines 1-400 of 400\nexport const KEEP_ME = 1;\n" + "const lineData = 987654;\n".repeat(900);
    const messages: CoreMessage[] = [
        { id: "u1", role: "user", contentType: "text", text: "read large module" },
        { id: "tc_rf", role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: "call_rf", text: JSON.stringify({ Path: "D:\\repo\\keep.ts" }) },
        { id: "tr_rf", role: "tool", contentType: "tool-result", toolName: "read_file", toolCallId: "call_rf", text: rawText },
        { id: "a_mid", role: "assistant", contentType: "text", text: "noted KEEP_ME" },
        { id: "u_tail", role: "user", contentType: "text", text: "next step" },
    ];

    const ccrCfg = {
        enabled: true,
        toolName: "acp_retrieve",
        minToolTokens: 500,
        excludeTools: ["read_file"],
        maxHeadChars: 96,
        retrieveInlineTokens: 500,
    };
    const core = createCore();
    const kcfg = defaultConfig(100_000, {
        ccr: ccrCfg,
        preserveRecentMessages: 2,
        preserveRecentTokens: 0,
        compress: { minCompressRange: 2, minSummaryLength: 10, maxSummaryLength: 10_000 },
    });

    const turn1 = core.processTurn({
        messages,
        state: createInitialState(),
        config: kcfg,
        tokenCount: 5_000,
        renderTags: "text-only",
    });
    const rfRef = refForRaw(turn1.state.messageRefs, "tr_rf")!;
    const u1Ref = refForRaw(turn1.state.messageRefs, "u1")!;

    // Fold m00001..m00003 and persist fold backup via storeCoveredOriginals (no reprojectExcluded).
    const folded = core.applyCompression({
        ranges: [{ startRef: u1Ref, endRef: rfRef, summary: "Read D:\\repo\\keep.ts and verified KEEP_ME constant." }],
        messages: turn1.messages,
        state: turn1.state,
        config: kcfg,
    });
    assert.equal(folded.result.blocksCreated, 1, `expected fold to create 1 block, errors=${folded.result.errors.join("; ")}`);
    const blockId = folded.state.blocks[0]!.blockId;
    const storeAfterFold = storeCoveredOriginals(
        turn1.contentStore,
        messages,
        folded.state,
        [blockId],
        defaultCountTokens,
    );
    assert.ok(storeAfterFold.byRef[rfRef], "storeCoveredOriginals populates fold backup");
    assert.equal(storeAfterFold.byRef[rfRef]!.reprojectExcluded, undefined);

    // Decompress/deactivate block -> read_file must stay verbatim (AC-R5-B3).
    const deactBase = deactivateBlock(folded.state, [blockId]);
    const deactState = {
        ...deactBase,
        blocks: deactBase.blocks.map((b) => (b.blockId === blockId ? { ...b, expanded: true } : b)),
    };
    const turn2 = core.processTurn({
        messages,
        state: deactState,
        contentStore: storeAfterFold,
        config: kcfg,
        tokenCount: 5_000,
        renderTags: "text-only",
    });
    const afterDecompress = turn2.messages.find((m) => m.id === "tr_rf")!;
    assert.equal(afterDecompress.text, rawText);
    assert.equal(isStoredPlaceholderText(afterDecompress.text ?? ""), false);

    // Subsequent emergency-snip upgrades the existing entry to reprojectExcluded: true (R4-5).
    const pass1 = applyBatchPrunePass(turn2.messages, {
        config: {
            enabled: true,
            snipEnabled: true,
            snipTriggerRatio: 0.80,
            snipTargetRatio: 0.50,
            snipKeepRecentMessages: 2,
            snipMinToolTokens: 100,
            minSavingsTokens: 100,
        },
        ledger: createBatchPruneLedger(),
        contentStore: storeAfterFold,
        refByRawId: deactState.messageRefs.byRaw,
        liveRawIds: new Set(messages.map((m) => m.id)),
        modelContextLimit: 100_000,
        currentTokens: 90_000,
        currentTokensReflectsReplay: true,
        cachedPrefixTokens: 90_000,
    });
    assert.equal(pass1.contentStore?.byRef[rfRef]?.reprojectExcluded, true);
    delete pass1.ledger.committed.tr_rf;

    const turn3 = core.processTurn({
        messages,
        state: deactState,
        contentStore: pass1.contentStore,
        config: kcfg,
        tokenCount: 5_000,
        renderTags: "text-only",
    });
    const afterSnipEviction = turn3.messages.find((m) => m.id === "tr_rf")!;
    assert.ok(
        afterSnipEviction.text?.includes(`[acp-stored #${rfRef}`),
        `upgraded entry must remain CCR-projected after ledger eviction, got: ${afterSnipEviction.text?.slice(0, 120)}`,
    );
});

// ---------------------------------------------------------------------------
// R4-6: Folding Google text/* inlineData drops billed tokens cleanly
// ---------------------------------------------------------------------------

test("R4-6: Google text/* inlineData is billed via CoreMessage[] so folding drops budget instead of pinning overhead", () => {
    const bigLog = "2026-12-08 INFO diagnostic line payload.\n".repeat(400);
    const bigLogB64 = Buffer.from(bigLog, "utf8").toString("base64");
    const jsonAttachmentB64 = Buffer.from(JSON.stringify({ trace: "ok", items: Array.from({ length: 80 }, (_, i) => i) }), "utf8").toString("base64");

    const body = {
        systemInstruction: { parts: [{ text: "System prompt." }] },
        contents: [
            {
                role: "user",
                parts: [
                    { text: "Analyze attached log" },
                    { inlineData: { mimeType: "text/plain", data: bigLogB64 } },
                ],
            },
            {
                role: "model",
                parts: [{ functionCall: { id: "c_1", name: "inspect", args: {} } }],
            },
            {
                role: "user",
                parts: [
                    {
                        functionResponse: {
                            id: "c_1",
                            name: "inspect",
                            response: { output: "done" },
                            parts: [{ inlineData: { mimeType: "application/json", data: jsonAttachmentB64 } }],
                        },
                    },
                ],
            },
            { role: "model", parts: [{ text: "Reviewed." }] },
            { role: "user", parts: [{ text: "Continue to next step." }] },
        ],
    } as unknown as GoogleRequestBody;

    const inlineTok = googleInlineTextTokens(body);
    assert.ok(inlineTok > 1_000, `expected substantial inline text tokens, got ${inlineTok}`);

    const wireOh = estimateWireOverhead("google", body);
    assert.ok(wireOh < 50, `wireOverhead must exclude body inlineData, got ${wireOh}`);

    const core = createCore();
    const cfg = defaultConfig(200_000, {
        compress: { minCompressRange: 10, minSummaryLength: 10, maxSummaryLength: 10_000 },
        preserveRecentMessages: 1,
        preserveRecentTokens: 0,
    });
    const flat = googleToCore(body);
    const t1 = core.processTurn({
        messages: flat.msgs,
        state: createInitialState(),
        config: cfg,
        tokenCount: 5_000,
        renderTags: "text-only",
    });

    const preFoldTokens = estimateCoreMessages(t1.messages) + wireOh;
    const preUpper = estimateCoreMessagesUpper(t1.messages);
    const preBytes = estimateCoreMessagesUpperBytes(t1.messages);
    assert.ok(preFoldTokens >= inlineTok, `pre-fold estimate (${preFoldTokens}) must include inlineData (${inlineTok})`);
    assert.ok(preUpper >= preFoldTokens, `upper (${preUpper}) must bound estimate (${preFoldTokens})`);
    assert.ok(preBytes >= preFoldTokens, `bytes (${preBytes}) must be positive`);

    // Once the inlineData-bearing turns are dropped/replaced on egress (e.g. truncated or folded),
    // wireOverhead computed from the inbound body must NOT continue billing the shed inlineData tokens.
    const egressWithoutInlineTurns = t1.messages.filter((m) => !Array.isArray((m as { rawGoogleParts?: unknown[] }).rawGoogleParts) || (m as { rawGoogleParts?: unknown[] }).rawGoogleParts!.length === 0);
    const postDropTokens = estimateCoreMessages(egressWithoutInlineTurns) + wireOh;
    assert.ok(
        postDropTokens < preFoldTokens - inlineTok + 50,
        `shedding inlineData messages must drop estimate from ${preFoldTokens} by >=${inlineTok - 50}, got ${postDropTokens}`,
    );

    // Also confirm folding non-inline messages shrinks estimate normally alongside live inlineData protection.
    const foldRef = refForRaw(t1.state.messageRefs, flat.msgs[flat.msgs.length - 2]!.id)!;
    const applied = core.applyCompression({
        ranges: [{ startRef: "m00001", endRef: foldRef, summary: "Summary of reviewed turns." }],
        messages: t1.messages,
        state: t1.state,
        config: cfg,
    });
    assert.deepEqual(applied.result.errors, []);
    const pruned = prune(flat.msgs, applied.state);
    assert.ok(estimateCoreMessages(pruned) <= preFoldTokens);
});

// ---------------------------------------------------------------------------
// R4-7: Dashboard Quick Config model-override sync & clearing protectedTools
// ---------------------------------------------------------------------------

test("R4-7: Quick Config flags Claude model overrides, syncs when checked, and deletes protectedTools instead of emitting []", async () => {
    const html = renderPage("http://127.0.0.1:8787", "0.1.218");
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch);
    const scriptCode = scriptMatch![1]!;
    const AG_KEY = "https://daily-cloudcode-pa.googleapis.com";

    async function runVm(initialDoc: Record<string, unknown>) {
        class MockEl {
            private _id = "";
            get id(): string { return this._id; }
            set id(v: string) { this._id = String(v); if (this._id) byId.set(this._id, this); }
            tagName: string;
            hidden = false;
            disabled = false;
            checked = false;
            value = "";
            type = "";
            textContent = "";
            innerHTML = "";
            className = "";
            style: Record<string, string> = {};
            dataset: Record<string, string> = {};
            children: MockEl[] = [];
            listeners = new Map<string, Array<(ev: unknown) => void>>();
            parentElement: MockEl | null = null;
            classList = {
                set: new Set<string>(),
                add: (...cls: string[]) => cls.forEach((c) => this.classList.set.add(c)),
                remove: (...cls: string[]) => cls.forEach((c) => this.classList.set.delete(c)),
                toggle: (c: string, force?: boolean) => {
                    if (force === undefined) {
                        if (this.classList.set.has(c)) this.classList.set.delete(c);
                        else this.classList.set.add(c);
                    } else if (force) this.classList.set.add(c);
                    else this.classList.set.delete(c);
                },
                contains: (c: string) => this.classList.set.has(c),
            };
            constructor(tag = "div") { this.tagName = tag.toUpperCase(); }
            setAttribute(k: string, v: string) { if (k === "id") this.id = String(v); }
            getAttribute() { return null; }
            removeAttribute() {}
            appendChild(child: MockEl) {
                child.parentElement = this;
                this.children.push(child);
                if (child.id) byId.set(child.id, child);
                return child;
            }
            get options(): MockEl[] { return this.children; }
            get lastChild(): MockEl | null { return this.children[this.children.length - 1] ?? null; }
            removeChild(child: MockEl | null) {
                if (!child) return null;
                const idx = this.children.indexOf(child);
                if (idx >= 0) this.children.splice(idx, 1);
                return child;
            }
            append(...nodes: Array<MockEl | string>) {
                for (const n of nodes) {
                    if (typeof n === "string") {
                        const t = new MockEl("#text");
                        t.textContent = n;
                        this.appendChild(t);
                    } else {
                        this.appendChild(n);
                    }
                }
            }
            replaceChildren(...nodes: MockEl[]) {
                this.children = [];
                for (const n of nodes) this.appendChild(n);
            }
            addEventListener(type: string, fn: (ev: unknown) => void) {
                const list = this.listeners.get(type) ?? [];
                list.push(fn);
                this.listeners.set(type, list);
            }
            dispatchEvent(ev: { type: string }) {
                const eventObj = { target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...ev };
                for (const fn of this.listeners.get(ev.type) ?? []) fn(eventObj);
            }
            querySelector(sel: string) { return sel.startsWith("#") ? byId.get(sel.slice(1)) ?? null : null; }
            querySelectorAll(sel: string) { return sel.startsWith("#") && byId.get(sel.slice(1)) ? [byId.get(sel.slice(1))!] : []; }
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
        const cfgPayload = {
            path: "D:\\demo\\bili-antigravity.json",
            raw: JSON.stringify(initialDoc, null, 2),
            passthrough: { enabled: false, source: null },
            compress: initialDoc.compress ?? null,
            providers: initialDoc.providers ?? {},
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
                querySelector: (sel: string) => (sel.startsWith("#") ? byId.get(sel.slice(1)) ?? null : null),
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
            fetch: async (url: string) => ({
                ok: true,
                status: 200,
                json: async () => (url.endsWith("/pricing") ? { models: [] } : cfgPayload),
                text: async () => JSON.stringify(url.endsWith("/pricing") ? { models: [] } : cfgPayload),
            }),
            URLSearchParams,
            AbortController,
            Event: class { type: string; constructor(t: string) { this.type = t; } },
            console, Date, Math, JSON, Promise, Set, Map, RegExp, Error, Object, Array, Number, String, Boolean, encodeURIComponent, decodeURIComponent,
        };
        mockWin.window = mockWin;
        mockWin.self = mockWin;
        mockWin.globalThis = mockWin;

        vm.runInNewContext(scriptCode, mockWin, { timeout: 5000 });
        for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
        return byId;
    }

    const doc = {
        compress: {
            protectedTools: ["top_tool"],
        },
        providers: {
            [AG_KEY]: {
                compress: {
                    nudgeGrowthTokens: 180_000,
                    tierNudgeTokens: { t1: 220_000 },
                    protectedTools: ["ag_tool"],
                },
                models: {
                    "claude-opus-5-5-high": {
                        context: 840_000,
                        compress: { nudgeGrowthTokens: 200_000, tierNudgeTokens: { t1: 280_000 } },
                    },
                    "claude-sonnet-4-6": {
                        context: 840_000,
                        compress: { nudgeGrowthTokens: 200_000, tierNudgeTokens: { t1: 280_000 } },
                    },
                },
            },
        },
    };

    const byId = await runVm(doc);
    const modelNote = byId.get("quick-ag-model-note")!;
    assert.equal(modelNote.hidden, false, "model override warning must appear when models override nudge/tier thresholds");
    assert.ok(modelNote.textContent.includes("2"), `model override warning must include count, got: ${modelNote.textContent}`);

    // Unchecked sync checkbox: editing quick-nudge must keep model overrides untouched.
    const syncCb = byId.get("quick-sync-model-overrides")!;
    assert.equal(syncCb.checked, false);
    byId.get("quick-nudge")!.value = "150000";
    byId.get("quick-nudge")!.dispatchEvent({ type: "change" });
    let edited = JSON.parse(byId.get("cfg-file-edit")!.value) as {
        compress: Record<string, unknown>;
        providers: Record<string, { compress: Record<string, unknown>; models: Record<string, { compress: Record<string, unknown> }> }>;
    };
    assert.equal(edited.providers[AG_KEY]!.compress.nudgeGrowthTokens, 150_000);
    assert.equal(edited.providers[AG_KEY]!.models["claude-opus-5-5-high"]!.compress.nudgeGrowthTokens, 200_000);

    // Checked sync checkbox: editing quick-nudge & quick-tiers-t1 updates overriding models too.
    syncCb.checked = true;
    byId.get("quick-nudge")!.value = "160000";
    byId.get("quick-nudge")!.dispatchEvent({ type: "change" });
    byId.get("quick-tiers-t1")!.value = "240000";
    byId.get("quick-tiers-t1")!.dispatchEvent({ type: "change" });
    edited = JSON.parse(byId.get("cfg-file-edit")!.value) as typeof edited;
    assert.equal(edited.providers[AG_KEY]!.models["claude-opus-5-5-high"]!.compress.nudgeGrowthTokens, 160_000);
    assert.equal(edited.providers[AG_KEY]!.models["claude-sonnet-4-6"]!.compress.nudgeGrowthTokens, 160_000);
    assert.equal((edited.providers[AG_KEY]!.models["claude-opus-5-5-high"]!.compress.tierNudgeTokens as { t1?: number }).t1, 240_000);

    // Clearing quick-ptools deletes both top-level and provider-level protectedTools instead of writing [].
    byId.get("quick-ptools")!.value = "";
    byId.get("quick-ptools")!.dispatchEvent({ type: "change" });
    const cleared = JSON.parse(byId.get("cfg-file-edit")!.value) as typeof edited;
    assert.equal(cleared.compress?.protectedTools, undefined);
    assert.equal(cleared.providers[AG_KEY]!.compress.protectedTools, undefined);
    assert.ok(parseCompressSettings(cleared.providers[AG_KEY]!.compress) !== undefined, "cleared provider compress config must pass validation");
});

// ---------------------------------------------------------------------------
// R4-9: noteV1EgressInner does not carry stale dropReasoning / attachedTailMessages
//       into fresh non-continuation turns.
// ---------------------------------------------------------------------------

test("R4-9: non-continuation v1internal turn clears stale dropReasoning & attachedTailMessages while continuation replay preserves them", async () => {
    const convId = "f49a1b2c-4e5f-4a7b-8c9d-0e1f2a3b4c5d";
    const model = "gemini-4-argon-high";
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            res.write(`data: ${JSON.stringify({
                response: {
                    candidates: [{ index: 0, content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
                    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5, totalTokenCount: 105 },
                },
            })}\n\n`);
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { [model]: { context: 100_000 } } } },
        modelContextLimit: 100_000,
        kernelConfig: defaultConfig(100_000),
        compress: { injectTool: true, injectNudge: true },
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
    } as unknown as ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    const sendV1 = async (tag: string, continuationToken?: string) => {
        const env: Record<string, unknown> = {
            project: "proj",
            requestId: `agent/${convId}`,
            model,
            userAgent: "antigravity",
            requestType: "agent",
            request: {
                contents: [
                    { role: "user", parts: [{ text: `${tag} user prompt` }] },
                    { role: "model", parts: [{ text: `${tag} reply` }] },
                    { role: "user", parts: [{ text: `${tag} next` }] },
                ],
                systemInstruction: { parts: [{ text: `<user_information>\nConversation ID: ${convId}\n</user_information>` }] },
                generationConfig: { maxOutputTokens: 4096 },
            },
        };
        if (continuationToken) env.continuationToken = continuationToken;
        const resp = await fetch(`http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1internal:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(env),
        });
        assert.equal(resp.status, 200);
        await resp.text();
    };

    try {
        await sendV1("turn1");
        const sess = peekSession(convId)!;
        assert.ok(sess?.transient?.v1ContinuationReplay);

        // Seed stale continuation fields from an earlier recovery leg.
        const staleDropFn = (msgs: CoreMessage[]) => msgs.filter((m) => m.contentType !== "reasoning");
        sess.transient!.v1ContinuationReplay!.dropReasoning = staleDropFn;
        sess.transient!.v1ContinuationReplay!.attachedTailMessages = [
            { id: "stale_tail", role: "user", contentType: "text", text: "stale attached tail" },
        ];

        // A normal (non-continuation) turn must clear both fields when not set on this leg.
        await sendV1("turn2");
        assert.equal(sess.transient!.v1ContinuationReplay!.dropReasoning, undefined);
        assert.equal(sess.transient!.v1ContinuationReplay!.attachedTailMessages, undefined);

        // On an actual continuation replay leg, both fields remain preserved.
        sess.transient!.v1ContinuationReplay!.dropReasoning = staleDropFn;
        sess.transient!.v1ContinuationReplay!.attachedTailMessages = [
            { id: "cont_tail", role: "user", contentType: "text", text: "live continuation tail" },
        ];
        await sendV1("turn2", "tok-replay-1");
        assert.equal(sess.transient!.v1ContinuationReplay!.dropReasoning, staleDropFn);
        assert.equal(sess.transient!.v1ContinuationReplay!.attachedTailMessages?.length, 1);
    } finally {
        proxy.close();
        upstream.close();
        _resetSessionsForTest();
        _resetStoreForTest();
        setRegistryForTest({});
    }
});
