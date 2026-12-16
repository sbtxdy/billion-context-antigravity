/**
 * Audit Batch B regression tests (Antigravity dashboard UX & storage ops):
 *  - B1: Overview 5s poll passes silent=true (no /dashboard-health spam, no offline toast storm, recovers on reconnect)
 *  - B2: Two-tier storageDiskSummary cache (5min TTL + single-flight + read-only worker offload) & safe GC avoids 3x table scan
 *  - B3: Partial config saves preserve unsaved file/pricing drafts; pricing card integrated into dirty tracking & clean revert
 *  - B4: Banner 5s poll preserves in-flight button busy lock & blocks duplicate split-brain/conflicts submissions
 *  - B5: auto_vacuum=0 honest compact telemetry + dashboard offline -CompactDb guidance & idle full VACUUM button
 */
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import http from "node:http";
import path from "node:path";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { loadOptions } from "../src/config.ts";
import { startServer } from "../src/server.ts";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import { sha256Hex } from "../src/storage/store-types.ts";
import { CONTENT_ALGO_DEFLATE } from "../src/storage/store-codec.ts";
import {
    cachedStorageDiskSummaryAsync,
    invalidateStorageDiskSummaryCache,
    type StorageDiskSummaryStoreLike,
} from "../src/server/storage-health-cache.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { drainSqliteMaintenanceWorkers } from "../src/storage/maint-worker.ts";
import { renderPage } from "../src/web/page.ts";
import { WEB_CLIENT } from "../src/web/client.ts";
import { runWebClient, waitFor } from "./web-trajectory-harness.ts";

function rmrf(dir: string): void {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

async function flushMicrotasks(turns = 10): Promise<void> {
    for (let i = 0; i < turns; i++) {
        await new Promise((r) => setImmediate(r));
    }
}

interface RichEl {
    id: string;
    tagName: string;
    value: string;
    checked: boolean;
    hidden: boolean;
    disabled: boolean;
    textContent: string;
    className: string;
    title: string;
    style: Record<string, string>;
    dataset: Record<string, string>;
    attrs: Map<string, string>;
    parentElement: RichEl | null;
    children: RichEl[];
    readonly options: RichEl[];
    innerHtmlSetCount: number;
    readonly listeners: Map<string, Array<(ev: Record<string, unknown>) => void>>;
    innerHTML: string;
    classList: {
        add(c: string): void;
        remove(c: string): void;
        contains(c: string): boolean;
        toggle(c: string, force?: boolean): boolean;
    };
    setAttribute(k: string, v: string): void;
    getAttribute(k: string): string | null;
    appendChild(child: RichEl): RichEl;
    append(...children: Array<RichEl | string>): void;
    prepend(child: RichEl): RichEl;
    remove(): void;
    addEventListener(type: string, fn: (ev: Record<string, unknown>) => void): void;
    removeEventListener(type: string, fn: (ev: Record<string, unknown>) => void): void;
    dispatch(type: string, ev?: Record<string, unknown>): void;
    click(): void;
    querySelector(sel: string): RichEl | null;
    querySelectorAll(sel: string): RichEl[];
    closest(sel: string): RichEl | null;
    select(): void;
    getBoundingClientRect(): { left: number; top: number; width: number; height: number };
}

function createRichDashboardVm(opts: {
    hash: string;
    fetchImpl: (url: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) => Promise<{
        ok: boolean;
        status?: number;
        json: () => Promise<unknown>;
        text?: () => Promise<string>;
    }>;
    confirmImpl?: (msg: string) => boolean;
}) {
    const html = renderPage("http://127.0.0.1:8787", "0.1.218");
    const byId = new Map<string, RichEl>();
    const toasts: string[] = [];
    const timers: number[] = [];
    const confirmCalls: string[] = [];
    let pollFn: () => Promise<void> = async () => {};

    const makeEl = (tag = "div", id = ""): RichEl => {
        const classes = new Set<string>();
        const attrs = new Map<string, string>();
        const listeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>();
        let rawInnerHtml = "";
        let parsedRows: RichEl[] = [];
        let elId = id;

        const el: RichEl = {
            get id() { return elId; },
            set id(v: string) {
                elId = String(v || "");
                if (elId) byId.set(elId, el);
            },
            tagName: tag.toUpperCase(),
            value: "",
            checked: false,
            hidden: false,
            disabled: false,
            textContent: "",
            title: "",
            style: {},
            dataset: {},
            attrs,
            parentElement: null,
            children: [],
            get options() { return el.children; },
            innerHtmlSetCount: 0,
            listeners,
            get className() { return [...classes].join(" "); },
            set className(v: string) {
                classes.clear();
                for (const tok of String(v || "").split(/\s+/)) if (tok) classes.add(tok);
            },
            get innerHTML() { return rawInnerHtml; },
            set innerHTML(v: string) {
                rawInnerHtml = String(v ?? "");
                el.innerHtmlSetCount += 1;
                // Register newly emitted buttons/inputs by id so $("...") sees fresh instances like a real DOM.
                for (const m of rawInnerHtml.matchAll(/<button[^>]*\bid="([^"]+)"[^>]*>/g)) {
                    const fresh = makeEl("button", m[1]!);
                    fresh.parentElement = el;
                    byId.set(m[1]!, fresh);
                }
                // Parse pricing rows when #pricing-fields renders HTML.
                if (el.id === "pricing-fields") {
                    parsedRows = [];
                    const parts = rawInnerHtml.split('<div class="price-row"').slice(1);
                    for (const part of parts) {
                        const modelMatch = /data-model="([^"]*)"/.exec(part);
                        if (!modelMatch) continue;
                        const row = makeEl("div");
                        row.className = "price-row";
                        row.setAttribute("data-model", modelMatch[1]!);
                        for (const f of ["input", "output", "cacheRead", "cacheWrite"]) {
                            const fm = new RegExp(`data-f="${f}"[^>]*value="([^"]*)"`).exec(part);
                            const inp = makeEl("input");
                            inp.setAttribute("data-f", f);
                            inp.value = fm ? fm[1]! : "";
                            row.appendChild(inp);
                        }
                        parsedRows.push(row);
                    }
                }
            },
            classList: {
                add(c: string) { classes.add(c); },
                remove(c: string) { classes.delete(c); },
                contains(c: string) { return classes.has(c); },
                toggle(c: string, force?: boolean) {
                    const on = force === undefined ? !classes.has(c) : Boolean(force);
                    if (on) classes.add(c); else classes.delete(c);
                    return on;
                },
            },
            setAttribute(k: string, v: string) {
                attrs.set(k, String(v));
                if (k === "id") { el.id = String(v); byId.set(el.id, el); }
            },
            getAttribute(k: string) {
                if (k === "id") return el.id || null;
                return attrs.has(k) ? attrs.get(k)! : null;
            },
            appendChild(child: RichEl) {
                child.parentElement = el;
                el.children.push(child);
                if (el.id === "toast-host") toasts.push(child.textContent);
                return child;
            },
            append(...nodes: Array<RichEl | string>) {
                for (const n of nodes) {
                    if (typeof n === "string") {
                        const tn = makeEl("#text");
                        tn.textContent = n;
                        el.appendChild(tn);
                    } else if (n) {
                        el.appendChild(n);
                    }
                }
            },
            prepend(child: RichEl) {
                child.parentElement = el;
                el.children.unshift(child);
                return child;
            },
            remove() {
                if (!el.parentElement) return;
                const idx = el.parentElement.children.indexOf(el);
                if (idx >= 0) el.parentElement.children.splice(idx, 1);
                el.parentElement = null;
            },
            addEventListener(type: string, fn: (ev: Record<string, unknown>) => void) {
                const arr = listeners.get(type) ?? [];
                arr.push(fn);
                listeners.set(type, arr);
            },
            removeEventListener(type: string, fn: (ev: Record<string, unknown>) => void) {
                const arr = listeners.get(type);
                if (!arr) return;
                const idx = arr.indexOf(fn);
                if (idx >= 0) arr.splice(idx, 1);
            },
            dispatch(type: string, ev: Record<string, unknown> = {}) {
                const event = { type, target: el, currentTarget: el, preventDefault() {}, stopPropagation() {}, ...ev };
                for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
            },
            click() {
                if (el.disabled) return;
                el.dispatch("click");
            },
            querySelector(sel: string) {
                if (sel.startsWith("#")) return byId.get(sel.slice(1)) ?? null;
                if (sel === ".cfg-dirty-note") {
                    const findDirty = (node: RichEl): RichEl | null => {
                        for (const c of node.children) {
                            if (c.classList.contains("cfg-dirty-note")) return c;
                            const nested = findDirty(c);
                            if (nested) return nested;
                        }
                        return null;
                    };
                    return findDirty(el);
                }
                const dataF = /^\[data-f="([^"]+)"\]$/.exec(sel);
                if (dataF) return el.children.find((c) => c.getAttribute("data-f") === dataF[1]) ?? null;
                return null;
            },
            querySelectorAll(sel: string) {
                if (sel === ".price-row") return parsedRows;
                return [];
            },
            closest() { return null; },
            select() {},
            getBoundingClientRect() { return { left: 0, top: 0, width: 200, height: 30 }; },
        };
        if (id) byId.set(id, el);
        return el;
    };

    for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
        if (!byId.has(m[1]!)) makeEl("div", m[1]!);
    }

    // Wire config card containers + .cfg-dirty-note nodes matching src/web/page.ts
    for (const cardId of ["card-quick", "card-pricing", "card-file"]) {
        const card = byId.get(cardId) ?? makeEl("div", cardId);
        const body = makeEl("div");
        const note = makeEl("div");
        note.className = "cfg-dirty-note small";
        note.hidden = true;
        body.appendChild(note);
        if (cardId === "card-pricing") {
            const pf = byId.get("pricing-fields")!;
            body.appendChild(pf);
        }
        card.appendChild(body);
    }

    const proxyRadios = ["auto", "manual", "direct"].map((mode) => {
        const r = makeEl("input");
        r.setAttribute("name", "proxy-mode");
        r.value = mode;
        r.checked = mode === "auto";
        return r;
    });

    const bodyEl = makeEl("body");
    const docEl = makeEl("html");
    const documentStub = {
        hidden: false,
        body: bodyEl,
        documentElement: docEl,
        getElementById(id: string) { return byId.get(id) ?? null; },
        createElement(tag: string) { return makeEl(tag); },
        createElementNS(_ns: string, tag: string) { return makeEl(tag); },
        createTextNode(txt: string) { const n = makeEl("#text"); n.textContent = String(txt); return n; },
        querySelector(sel: string) {
            if (sel === 'input[name="proxy-mode"]:checked') return proxyRadios.find((r) => r.checked) ?? null;
            if (sel.startsWith("#")) return byId.get(sel.slice(1)) ?? null;
            return null;
        },
        querySelectorAll(sel: string) {
            if (sel === 'input[name="proxy-mode"]') return proxyRadios;
            return [];
        },
        addEventListener() {},
        removeEventListener() {},
        execCommand() { return true; },
    };

    const storage = new Map<string, string>();
    const windowObj: Record<string, unknown> = {
        document: documentStub,
        location: { hash: opts.hash, pathname: "/__bili/", href: `http://127.0.0.1:8787/__bili/${opts.hash}`, origin: "http://127.0.0.1:8787" },
        navigator: { language: "zh-CN", clipboard: { writeText: async () => {} } },
        localStorage: {
            getItem: (k: string) => storage.get(k) ?? null,
            setItem: (k: string, v: string) => { storage.set(k, String(v)); },
            removeItem: (k: string) => { storage.delete(k); },
        },
        addEventListener() {},
        removeEventListener() {},
        innerWidth: 1440,
        innerHeight: 900,
        fetch: async (url: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) => {
            const r = await opts.fetchImpl(url, init);
            return {
                ok: r.ok,
                status: r.status ?? (r.ok ? 200 : 500),
                json: r.json,
                text: r.text ?? (async () => JSON.stringify(await r.json())),
            };
        },
        confirm: (msg: string) => {
            confirmCalls.push(msg);
            return opts.confirmImpl ? opts.confirmImpl(msg) : true;
        },
        setTimeout: (fn: () => void, ms: number) => {
            timers.push(ms);
            // Do not auto-delete toast nodes during tests so assertions can inspect them.
            if (ms === 2600) return 0;
            const handle = setTimeout(fn, ms);
            handle.unref?.();
            return handle;
        },
        clearTimeout,
        setInterval: (fn: () => Promise<void>) => { pollFn = fn; return 0; },
        clearInterval,
        AbortController,
        URL,
        URLSearchParams,
        console,
        Date,
        Math,
        JSON,
        Promise,
        Set,
        Map,
        RegExp,
        Error,
        Object,
        Array,
        Number,
        String,
        Boolean,
        encodeURIComponent,
        decodeURIComponent,
    };
    windowObj.window = windowObj;
    windowObj.self = windowObj;
    windowObj.globalThis = windowObj;

    vm.runInNewContext(WEB_CLIENT, windowObj, { timeout: 5000 });
    return {
        byId,
        toasts,
        timers,
        confirmCalls,
        proxyRadios,
        poll: () => pollFn(),
    };
}

// ============================================================================
// B1: Overview 5s poll passes silent=true
// ============================================================================
test("B1: overview 5s poll passes silent=true — skips /dashboard-health, suppresses offline toast storm, refreshes health on recovery", async () => {
    const calls: string[] = [];
    let overviewOffline = false;
    const { byId, toasts, poll } = createRichDashboardVm({
        hash: "#/overview",
        fetchImpl: async (url) => {
            calls.push(url);
            if (url.endsWith("/overview")) {
                if (overviewOffline) throw new Error("Failed to fetch");
                return { ok: true, json: async () => ({ overview: {}, inFlight: 0 }) };
            }
            if (url.endsWith("/dashboard-health")) {
                return {
                    ok: true,
                    json: async () => ({
                        ok: true,
                        storage: { totalBytes: 4096, dbBytes: 4096, walBytes: 0, autoVacuum: 0, pageSize: 4096, pageCount: 1, freelistPages: 0, freelistBytes: 0, activeSessions: 1, archivedSessions: 0, contentRows: 1, compressedRows: 1, uncompressedBytes: 1000, storedBlobBytes: 300 },
                    }),
                };
            }
            return { ok: true, json: async () => ({}) };
        },
    });

    await flushMicrotasks();
    const healthCountInitial = calls.filter((u) => u.endsWith("/dashboard-health")).length;
    assert.equal(healthCountInitial, 1, "initial overview load fetches /dashboard-health once");

    // 3 background 5s polls while healthy must NOT re-fetch /dashboard-health
    await poll();
    await poll();
    await poll();
    await flushMicrotasks();
    assert.equal(
        calls.filter((u) => u.endsWith("/dashboard-health")).length,
        1,
        "overview 5s poll must pass silent=true and NOT trigger /dashboard-health",
    );

    // Offline outage during 5s poll must update the single error strip without toast spam
    overviewOffline = true;
    const toastsBeforeOffline = toasts.length;
    await poll();
    await flushMicrotasks();
    assert.equal(toasts.length, toastsBeforeOffline, "silent poll failure must not emit toast spam");
    const errStrip = byId.get("bili-data-error");
    assert.ok(errStrip && errStrip.hidden === false, "offline poll failure must show persistent error strip");

    // Simulate backoff elapsed and proxy back online -> error strip hides and health refreshes once
    overviewOffline = false;
    const origNow = Date.now;
    Date.now = () => origNow() + 120_000;
    try {
        await poll();
        await flushMicrotasks();
    } finally {
        Date.now = origNow;
    }
    assert.equal(byId.get("bili-data-error")?.hidden, true, "error strip hides after reconnect");
    assert.equal(
        calls.filter((u) => u.endsWith("/dashboard-health")).length,
        2,
        "overview reconnect refreshes /dashboard-health once after an outage",
    );
});

// ============================================================================
// B2: storageDiskSummary two-tier cache + worker offload + safe GC scan budget
// ============================================================================
test("B2a: cachedStorageDiskSummaryAsync reuses 5m slow cache, refreshes O(1) fast fields, coalesces single-flight, and offloads large DB to read-only worker", async () => {
    invalidateStorageDiskSummaryCache();
    let fastCalls = 0;
    let slowCalls = 0;
    let fakeDbBytes = 100_000;
    let fakeFreelist = 4_096;

    const fakeStore: StorageDiskSummaryStoreLike = {
        unifiedStorageFastDiskSummary: () => {
            fastCalls += 1;
            return {
                dbPath: ":memory:",
                dbBytes: fakeDbBytes,
                walBytes: 0,
                totalBytes: fakeDbBytes,
                autoVacuum: 0,
                pageSize: 4096,
                pageCount: Math.ceil(fakeDbBytes / 4096),
                freelistPages: Math.floor(fakeFreelist / 4096),
                freelistBytes: fakeFreelist,
                activeSessions: 3,
                archivedSessions: 1,
            };
        },
        unifiedStorageContentStats: () => {
            slowCalls += 1;
            return { contentRows: 42, compressedRows: 40, uncompressedBytes: 100_000, storedBlobBytes: 30_000 };
        },
        unifiedStorageDiskSummary: () => null,
    };

    const s1 = await cachedStorageDiskSummaryAsync(fakeStore, { now: 1_000 });
    assert.equal(s1?.contentRows, 42);
    assert.equal(s1?.dbBytes, 100_000);
    assert.equal(slowCalls, 1);

    // Within 5-minute TTL (e.g. +60s): fast footprint updates live, slow content scan does NOT re-run
    fakeDbBytes = 120_000;
    fakeFreelist = 16_384;
    const s2 = await cachedStorageDiskSummaryAsync(fakeStore, { now: 61_000 });
    assert.equal(s2?.dbBytes, 120_000, "fast O(1) dbBytes must reflect current file size immediately");
    assert.equal(s2?.freelistBytes, 16_384, "fast O(1) freelistBytes must reflect current freelist");
    assert.equal(s2?.contentRows, 42);
    assert.equal(slowCalls, 1, "content table must NOT be re-scanned within 5m TTL");
    assert.equal(fastCalls, 2);

    // Explicit invalidation triggers fresh scan on next call
    invalidateStorageDiskSummaryCache();
    const s3 = await cachedStorageDiskSummaryAsync(fakeStore, { now: 62_000 });
    assert.equal(s3?.contentRows, 42);
    assert.equal(slowCalls, 2, "invalidated cache must re-scan once");

    // Real file-backed SQLite DB with low workerMinBytes verifies read-only worker offload & single-flight
    const dir = mkdtempSync(path.join(tmpdir(), "bili-batch-b-worker-stats-"));
    const dbPath = path.join(dir, "index.db");
    const store = UnifiedStore.open(dbPath);
    try {
        const rawDb = new DatabaseSync(dbPath);
        try {
            const p1 = Buffer.from("A".repeat(4096), "utf8");
            const p2 = Buffer.from("B".repeat(4096), "utf8");
            rawDb.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)").run(sha256Hex("A".repeat(4096)), p1.byteLength, p1);
            rawDb.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, ?, ?)").run(sha256Hex("B".repeat(4096)), p2.byteLength, CONTENT_ALGO_DEFLATE, p2.subarray(0, 128));
        } finally {
            rawDb.close();
        }
        const expected = store.storageContentStats();
        assert.equal(expected.contentRows, 2);
        assert.equal(expected.compressedRows, 1);
        let syncFallbackCalls = 0;
        const workerStoreLike: StorageDiskSummaryStoreLike = {
            unifiedStorageFastDiskSummary: () => store.storageFastDiskSummary(),
            unifiedStorageContentStats: () => {
                syncFallbackCalls += 1;
                return store.storageContentStats();
            },
            unifiedStorageDiskSummary: () => store.storageDiskSummary(),
        };
        invalidateStorageDiskSummaryCache();
        const [r1, r2, r3] = await Promise.all([
            cachedStorageDiskSummaryAsync(workerStoreLike, { workerMinBytes: 1 }),
            cachedStorageDiskSummaryAsync(workerStoreLike, { workerMinBytes: 1 }),
            cachedStorageDiskSummaryAsync(workerStoreLike, { workerMinBytes: 1 }),
        ]);
        assert.equal(syncFallbackCalls, 0, "large DB content stats must run off-main-thread in read-only worker");
        assert.equal(r1?.contentRows, expected.contentRows);
        assert.equal(r1?.compressedRows, expected.compressedRows);
        assert.equal(r1?.uncompressedBytes, expected.uncompressedBytes);
        assert.equal(r1?.storedBlobBytes, expected.storedBlobBytes);
        assert.equal(r2?.contentRows, expected.contentRows);
        assert.equal(r3?.contentRows, expected.contentRows);
        assert.equal(r1?.autoVacuum, 0, "default schema uses auto_vacuum=0");
        assert.ok((r1?.pageSize ?? 0) > 0);

        // P1 regression: forceRefresh bumps cacheEpoch so stale in-flight flights cannot overwrite cache,
        // and an aborted read-only worker returns null instead of falling back to main-thread sync scan.
        let abortedFallbackCalls = 0;
        const abortStoreLike: StorageDiskSummaryStoreLike = {
            unifiedStorageFastDiskSummary: () => store.storageFastDiskSummary(),
            unifiedStorageContentStats: () => {
                abortedFallbackCalls += 1;
                return store.storageContentStats();
            },
            unifiedStorageDiskSummary: () => store.storageDiskSummary(),
        };
        const pendingWorker = cachedStorageDiskSummaryAsync(abortStoreLike, { forceRefresh: true, workerMinBytes: 1 });
        await drainSqliteMaintenanceWorkers({ dbPath, abort: true, timeoutMs: 3_000 });
        const abortedOut = await pendingWorker;
        assert.equal(abortedFallbackCalls, 0, "aborted read-only worker must NEVER fall back to sync main-thread full scan");
        assert.ok(abortedOut === null || abortedOut.contentRows === expected.contentRows, "worker either finishes cleanly or returns null on abort");
    } finally {
        await drainSqliteMaintenanceWorkers({ dbPath, abort: true, timeoutMs: 3_000 });
        store.close();
        invalidateStorageDiskSummaryCache();
        rmrf(dir);
    }
});

test("B2b: POST /__bili/storage/gc (mode=safe) uses O(1) footprint measurement (0 content scans) and dashboard-health exposes autoVacuum & freelist", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-batch-b-safegc-"));
    const prevStateDir = process.env.BILI_STATE_DIR;
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    let proxy: http.Server | null = null;
    let store: SessionStore | null = null;
    try {
        process.env.BILI_STATE_DIR = dir;
        process.env.BILI_STORAGE_UNIFIED = "full";
        _resetStoreForTest();
        invalidateStorageDiskSummaryCache();

        const sessionsDir = path.join(dir, "sessions");
        mkdirSync(sessionsDir, { recursive: true });
        store = new SessionStore({ dir: sessionsDir, enabled: true, debounceMs: 0 });
        _setStoreForTest(store);

        const opts = loadOptions({});
        proxy = await startServer({
            ...opts,
            host: "127.0.0.1",
            port: 0,
            upstream: "http://127.0.0.1:9",
            debug: false,
            passthrough: false,
            logFile: path.join(dir, "batch-b-safegc.log"),
        });
        if (!proxy.listening) await once(proxy, "listening");
        const port = (proxy.address() as { port: number }).port;

        let contentScanCount = 0;
        const origStats = store.unifiedStorageContentStats.bind(store);
        store.unifiedStorageContentStats = () => {
            contentScanCount += 1;
            return origStats();
        };

        // 1. Safe GC itself must perform ZERO full content-table scans (previously did 2 inside the route!)
        const gcRes = await fetch(`http://127.0.0.1:${port}/__bili/storage/gc`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ mode: "safe" }),
        });
        assert.equal(gcRes.status, 200);
        const gcBody = (await gcRes.json()) as { ok: boolean; bytesBefore: number | null; bytesAfter: number | null };
        assert.equal(gcBody.ok, true);
        assert.equal(typeof gcBody.bytesBefore, "number");
        assert.equal(typeof gcBody.bytesAfter, "number");
        assert.equal(contentScanCount, 0, "mode=safe GC must measure before/after bytes in O(1) without scanning content table");

        // 2. Subsequent dashboard-health performs at most 1 scan, then caches subsequent calls
        const h1 = (await (await fetch(`http://127.0.0.1:${port}/__bili/dashboard-health`)).json()) as {
            ok: boolean;
            storage: { autoVacuum: number; pageSize: number; pageCount: number; freelistPages: number; freelistBytes: number };
        };
        assert.equal(h1.ok, true);
        assert.equal(h1.storage.autoVacuum, 0);
        assert.ok(h1.storage.pageSize > 0);
        assert.equal(typeof h1.storage.freelistBytes, "number");
        assert.equal(contentScanCount, 1);

        // 3. Second dashboard-health hits cache -> still 1 scan total
        await fetch(`http://127.0.0.1:${port}/__bili/dashboard-health`);
        assert.equal(contentScanCount, 1, "repeated dashboard-health must hit 5m cache");
    } finally {
        if (proxy) await new Promise<void>((r) => proxy!.close(() => r()));
        _resetStoreForTest();
        store?.closeQuietly();
        invalidateStorageDiskSummaryCache();
        if (prevStateDir === undefined) delete process.env.BILI_STATE_DIR;
        else process.env.BILI_STATE_DIR = prevStateDir;
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        rmrf(dir);
    }
});

// ============================================================================
// B3: Partial saves preserve unsaved file/pricing drafts + pricing dirty tracking
// ============================================================================
test("B3: partial saves (#save-pricing, #save-upstream, #clear-passthrough) preserve unsaved #cfg-file-edit drafts and pricing card tracks dirty/clean accurately", async () => {
    let serverRaw = JSON.stringify({ passthrough: true, upstreamProxyMode: "auto" }, null, 2);
    const putPayloads: unknown[] = [];

    const { byId, toasts } = createRichDashboardVm({
        hash: "#/config",
        fetchImpl: async (url, init) => {
            if (url.endsWith("/config") && init?.method === "PUT") {
                const body = JSON.parse(init.body ?? "{}");
                putPayloads.push(body);
                if (typeof body.file === "string") serverRaw = body.file;
                return { ok: true, json: async () => ({ ok: true, restartRequired: false }) };
            }
            if (url.endsWith("/config")) {
                return {
                    ok: true,
                    json: async () => ({
                        path: "D:\\demo\\bili-antigravity.json",
                        raw: serverRaw,
                        passthrough: { enabled: true, source: "file" },
                        upstreamProxyMode: "auto",
                        providers: {},
                    }),
                };
            }
            if (url.endsWith("/upstream")) {
                return { ok: true, json: async () => ({ mode: "auto", proxy: null, connected: null }) };
            }
            if (url.endsWith("/pricing")) {
                return {
                    ok: true,
                    json: async () => ({
                        models: [
                            { model: "gemini-4-neon", price: { input: 2, output: 10 }, override: { input: 2, output: 10 } },
                        ],
                    }),
                };
            }
            return { ok: true, json: async () => ({}) };
        },
    });

    await flushMicrotasks();

    const fe = byId.get("cfg-file-edit")!;
    const cardFile = byId.get("card-file")!;
    const cardPricing = byId.get("card-pricing")!;
    const fileDirtyNote = cardFile.querySelector(".cfg-dirty-note")!;
    const pricingDirtyNote = cardPricing.querySelector(".cfg-dirty-note")!;
    const pricingFields = byId.get("pricing-fields")!;

    assert.equal(toasts.length, 0, `initial config load should not toast errors: ${JSON.stringify(toasts)}`);
    assert.equal(fileDirtyNote.hidden, true, "file card starts clean");
    assert.equal(pricingDirtyNote.hidden, true, "pricing card starts clean");
    assert.equal(cardPricing.style.borderColor, "", "pricing card border starts clean");

    // 1. Pricing card dirty/clean round-trip (edit -> dirty + border highlight -> revert -> clean!)
    const row0 = pricingFields.querySelectorAll(".price-row")[0]!;
    const inputEl = row0.querySelector('[data-f="input"]')!;
    inputEl.value = "7.5";
    pricingFields.dispatch("input");
    assert.equal(pricingDirtyNote.hidden, false, "editing pricing marks pricing dirty note visible");
    assert.equal(cardPricing.style.borderColor, "#bf8700", "editing pricing highlights #card-pricing border");

    inputEl.value = "2";
    pricingFields.dispatch("input");
    assert.equal(pricingDirtyNote.hidden, true, "reverting pricing back to saved value clears dirty note");
    assert.equal(cardPricing.style.borderColor, "", "reverting pricing clears #card-pricing border");

    // 2. Edit #cfg-file-edit (unsaved draft), then click #save-pricing -> file draft MUST survive!
    const unsavedFileDraft = JSON.stringify({ passthrough: true, compress: { maxContextLimit: "68%" } }, null, 2);
    fe.value = unsavedFileDraft;
    fe.dispatch("input");
    assert.equal(fileDirtyNote.hidden, false, "edited raw file marks #card-file dirty");

    inputEl.value = "4.25";
    pricingFields.dispatch("input");
    byId.get("save-pricing")!.click();
    await flushMicrotasks();

    assert.equal(fe.value, unsavedFileDraft, "#save-pricing must NOT clobber unsaved #cfg-file-edit draft");
    assert.equal(fileDirtyNote.hidden, false, "#card-file remains marked dirty after partial pricing save");
    assert.ok(toasts.some((m) => m.includes("已保留配置文件编辑器中的未保存草稿")), "toast informs user that file draft was preserved");

    // 3. Click #save-upstream while file draft is dirty -> file draft MUST survive!
    byId.get("save-upstream")!.click();
    await flushMicrotasks();
    assert.equal(fe.value, unsavedFileDraft, "#save-upstream must NOT clobber unsaved #cfg-file-edit draft");

    // 4. Click #clear-passthrough while file draft is dirty -> file draft MUST survive!
    byId.get("clear-passthrough")!.click();
    await flushMicrotasks();
    assert.equal(fe.value, unsavedFileDraft, "#clear-passthrough must NOT clobber unsaved #cfg-file-edit draft");

    // 5. Reverse protection: edit pricing draft (unsaved), then click #clear-passthrough & #save-file -> pricing draft MUST survive and toast notifies!
    const rowAfterReload = pricingFields.querySelectorAll(".price-row")[0]!;
    rowAfterReload.querySelector('[data-f="output"]')!.value = "33.5";
    pricingFields.dispatch("input");
    assert.equal(pricingDirtyNote.hidden, false, "pricing draft is dirty before #clear-passthrough");

    byId.get("clear-passthrough")!.click();
    await flushMicrotasks();
    assert.ok(toasts.some((m) => m.includes("已保留计费单价卡片中的未保存草稿")), "#clear-passthrough toast notifies preserved pricing draft");

    const toastsBeforeSaveFile = toasts.length;
    byId.get("save-file")!.click();
    await flushMicrotasks();
    assert.equal(
        pricingFields.querySelectorAll(".price-row")[0]!.querySelector('[data-f="output"]')!.value,
        "33.5",
        "#save-file must preserve unsaved pricing card draft",
    );
    assert.equal(pricingDirtyNote.hidden, false, "pricing dirty note stays visible while pricing draft is preserved");
    assert.ok(toasts.slice(toastsBeforeSaveFile).some((m) => m.includes("已保留计费单价卡片中的未保存草稿")), "toast informs user that pricing draft was preserved");
    assert.ok(putPayloads.length >= 4);
});

// ============================================================================
// B4: Banner 5s poll preserves in-flight button lock & blocks duplicate submits
// ============================================================================
test("B4: renderBanners preserves in-flight busy lock across 5s polls and blocks duplicate split-brain/conflicts submits", async () => {
    let ackPosts = 0;
    let clearPosts = 0;
    let resolveAck!: () => void;
    let resolveClear!: () => void;
    let splitBrainActive = true;
    let conflictsActive = true;
    let peerPid = 9001;

    const { byId, poll } = createRichDashboardVm({
        hash: "#/overview",
        fetchImpl: async (url, init) => {
            if (url.endsWith("/storage/split-brain/ack") && init?.method === "POST") {
                ackPosts += 1;
                await new Promise<void>((r) => { resolveAck = r; });
                splitBrainActive = false;
                return { ok: true, json: async () => ({ ok: true }) };
            }
            if (url.endsWith("/conflicts/clear") && init?.method === "POST") {
                clearPosts += 1;
                await new Promise<void>((r) => { resolveClear = r; });
                conflictsActive = false;
                return { ok: true, json: async () => ({ ok: true }) };
            }
            if (url.endsWith("/overview")) {
                return {
                    ok: true,
                    json: async () => ({
                        overview: {},
                        inFlight: 0,
                        storage: {
                            splitBrain: splitBrainActive
                                ? { sessionId: "sess-sb-1", title: "Demo", self: { pid: 1000, lane: "main" }, peer: { pid: peerPid, lane: "peer" } }
                                : null,
                        },
                        conflicts: conflictsActive
                            ? {
                                events: 2,
                                sessions: 1,
                                active: 1,
                                historical: 1,
                                activeConfirmed: 1,
                                kinds: { "third-party-plugin": 2 },
                                latest: [{ kind: "third-party-plugin", detail: "pi: rogue (/tmp/a)" }],
                            }
                            : { events: 0 },
                    }),
                };
            }
            if (url.endsWith("/diagnostics?topic=conflict-banner")) {
                return { ok: true, json: async () => ({ blob: "diag", url: "https://example.test" }) };
            }
            return { ok: true, json: async () => ({ ok: true }) };
        },
    });

    await flushMicrotasks();

    const sbb = byId.get("split-brain-banner")!;
    const cb = byId.get("conflicts-banner")!;
    const ackInitialRenders = sbb.innerHtmlSetCount;
    const conflictInitialRenders = cb.innerHtmlSetCount;

    // 1. Identical poll payload should NOT churn banner innerHTML
    await poll();
    await flushMicrotasks();
    assert.equal(sbb.innerHtmlSetCount, ackInitialRenders, "unchanged split-brain banner skips innerHTML rewrite");
    assert.equal(cb.innerHtmlSetCount, conflictInitialRenders, "unchanged conflicts banner skips innerHTML rewrite");

    // 2. Click split-brain ack -> while in-flight, poll with changed peerPid MUST NOT recreate enabled button
    const ackBtn = byId.get("split-brain-ack-btn")!;
    ackBtn.click();
    assert.equal(ackBtn.disabled, true, "split-brain ack button disables immediately on click");
    assert.equal(ackPosts, 1);

    peerPid = 9002;
    await poll();
    await flushMicrotasks();
    assert.equal(byId.get("split-brain-ack-btn")!.disabled, true, "5s poll mid-flight must NOT re-enable split-brain ack button");
    // Even direct dispatch (bypassing DOM disabled check) must be rejected by module-level lock
    byId.get("split-brain-ack-btn")!.dispatch("click");
    await flushMicrotasks();
    assert.equal(ackPosts, 1, "in-flight module lock must block duplicate split-brain ack POST");

    resolveAck();
    await flushMicrotasks();
    assert.equal(sbb.hidden, true, "split-brain banner hides after ack completes and reloads");

    // 3. Same guarantee for conflicts-clear-btn
    const clearBtn = byId.get("conflicts-clear-btn")!;
    clearBtn.click();
    assert.equal(clearBtn.disabled, true);
    assert.equal(clearPosts, 1);

    await poll();
    await flushMicrotasks();
    assert.equal(byId.get("conflicts-clear-btn")!.disabled, true, "5s poll mid-flight must NOT re-enable conflicts-clear-btn");
    byId.get("conflicts-clear-btn")!.dispatch("click");
    await flushMicrotasks();
    assert.equal(clearPosts, 1, "in-flight module lock must block duplicate conflicts/clear POST");

    resolveClear();
    await flushMicrotasks();
    assert.equal(cb.hidden, true, "conflicts banner hides after clear completes");
});

// ============================================================================
// B5: auto_vacuum=0 honest compact result + UI offline -CompactDb & full VACUUM
// ============================================================================
test("B5a: compactStorage / compactStorageAsync report honest autoVacuumMode, vacuumEffective, and vacuumSkippedReason", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-batch-b-compact-meta-"));
    const dbPath = path.join(dir, "index.db");
    const store = UnifiedStore.open(dbPath);
    try {
        const rawDb = new DatabaseSync(dbPath);
        try {
            for (let i = 0; i < 8; i++) {
                const txt = `compressible-row-${i}-` + "X".repeat(8192);
                const buf = Buffer.from(txt, "utf8");
                rawDb.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)").run(sha256Hex(txt), buf.byteLength, buf);
            }
        } finally {
            rawDb.close();
        }

        const incSync = store.compactStorage({ vacuum: "incremental" });
        assert.equal(incSync.autoVacuumMode, 0);
        assert.equal(incSync.vacuumEffective, false, "incremental vacuum under auto_vacuum=0 does not shrink file");
        assert.equal(incSync.vacuumSkippedReason, "auto_vacuum_disabled");
        assert.equal(typeof incSync.freelistBytesAfter, "number");
        assert.ok((incSync.freelistBytesAfter ?? 0) > 0, "auto_vacuum=0 leaves freelist pages after in-place compression");

        const blockedFull = await store.compactStorageAsync({ vacuum: "full", canFullVacuum: () => false });
        assert.equal(blockedFull.vacuumed, "none");
        assert.equal(blockedFull.vacuumEffective, false);
        assert.equal(blockedFull.vacuumSkippedReason, "in_flight");

        const fullAsync = await store.compactStorageAsync({ vacuum: "full", canFullVacuum: () => true });
        assert.equal(fullAsync.autoVacuumMode, 0);
        assert.equal(fullAsync.vacuumed, "full");
        assert.equal(fullAsync.vacuumEffective, true);
        assert.equal(fullAsync.vacuumSkippedReason, undefined);
        assert.equal(fullAsync.freelistBytesAfter, 0);
    } finally {
        await drainSqliteMaintenanceWorkers({ dbPath, abort: true, timeoutMs: 3_000 });
        store.close();
        rmrf(dir);
    }
});

test("B5b: dashboard renders auto_vacuum=0 disclosure + offline -CompactDb copy command, honest compact toast, and idle full VACUUM guard", async () => {
    let currentInFlight = 2;
    let fullVacuumDowngraded = false;
    const compactCalls: Array<{ vacuum?: string }> = [];

    const { byId, toasts, timers, poll } = createRichDashboardVm({
        hash: "#/overview",
        fetchImpl: async (url, init) => {
            if (url.endsWith("/overview")) {
                return { ok: true, json: async () => ({ overview: {}, inFlight: currentInFlight }) };
            }
            if (url.endsWith("/dashboard-health")) {
                return {
                    ok: true,
                    json: async () => ({
                        ok: true,
                        storage: {
                            totalBytes: 700 * 1024 * 1024,
                            dbBytes: 700 * 1024 * 1024,
                            walBytes: 0,
                            autoVacuum: 0,
                            pageSize: 4096,
                            pageCount: 179_200,
                            freelistPages: 20_480,
                            freelistBytes: 80 * 1024 * 1024,
                            activeSessions: 120,
                            archivedSessions: 0,
                            contentRows: 10_000,
                            compressedRows: 10_000,
                            uncompressedBytes: 1_500_000_000,
                            storedBlobBytes: 500_000_000,
                        },
                    }),
                };
            }
            if (url.endsWith("/storage/compact") && init?.method === "POST") {
                const body = JSON.parse(init.body ?? "{}") as { vacuum?: string };
                compactCalls.push(body);
                if (body.vacuum === "full") {
                    if (fullVacuumDowngraded) {
                        return {
                            ok: true,
                            json: async () => ({
                                ok: true,
                                bytesBefore: 700 * 1024 * 1024,
                                bytesAfter: 700 * 1024 * 1024,
                                vacuumed: "none",
                                vacuumEffective: false,
                                vacuumSkippedReason: "in_flight",
                            }),
                        };
                    }
                    return { ok: true, json: async () => ({ ok: true, bytesBefore: 700 * 1024 * 1024, bytesAfter: 520 * 1024 * 1024, vacuumed: "full", vacuumEffective: true }) };
                }
                return {
                    ok: true,
                    json: async () => ({
                        ok: true,
                        contentCompressed: 0,
                        blocksCompressed: 0,
                        bytesBefore: 700 * 1024 * 1024,
                        bytesAfter: 700 * 1024 * 1024,
                        vacuumed: "none",
                        autoVacuumMode: 0,
                        vacuumEffective: false,
                        vacuumSkippedReason: "auto_vacuum_disabled",
                        freelistBytesAfter: 80 * 1024 * 1024,
                    }),
                };
            }
            return { ok: true, json: async () => ({ ok: true }) };
        },
    });

    await flushMicrotasks();

    // 1. Storage note shows high-water warn + auto_vacuum=0 + copyable offline -CompactDb command + full VACUUM button
    const noteEl = byId.get("ag-health-storage-note")!;
    assert.equal(noteEl.hidden, false, "auto_vacuum=0 storage note must be visible");
    assert.equal(noteEl.classList.contains("warn"), true, "large DB / high freelist applies warn styling");
    assert.ok(noteEl.innerHTML.includes("建议物理缩容"), "high-water note highlights shrink recommendation");
    assert.ok(noteEl.innerHTML.includes('data-copy=".\\stop-bili-proxy.ps1 -CompactDb"'), "provides copyable offline -CompactDb command");
    assert.ok(byId.get("ag-vacuum-btn"), "renders explicit idle full VACUUM button");

    // 2. Clicking online compact button gets honest auto_vacuum=0 toast explaining file did not shrink
    byId.get("ag-compact-btn")!.click();
    await flushMicrotasks();
    assert.deepEqual(compactCalls[0], { vacuum: "incremental" });
    assert.ok(toasts.some((m) => m.includes("auto_vacuum=0") && m.includes("-CompactDb")), "online compact toast discloses auto_vacuum=0 and offline shrink path");

    // 3. Clicking full VACUUM while inFlight > 0 is blocked client-side with clear guidance
    byId.get("ag-vacuum-btn")!.click();
    await flushMicrotasks();
    assert.equal(compactCalls.length, 1, "full VACUUM must not POST when inFlight > 0");
    assert.ok(toasts.some((m) => m.includes("2") && m.includes("在途请求")), "in-flight guard explains why full VACUUM was blocked");

    // 4. Once idle (inFlight = 0), clicking full VACUUM submits { vacuum: "full" } with 300s timeout
    currentInFlight = 0;
    await poll();
    await flushMicrotasks();
    const timerStart = timers.length;
    byId.get("ag-vacuum-btn")!.click();
    await flushMicrotasks();
    assert.equal(compactCalls.length, 2);
    assert.deepEqual(compactCalls[1], { vacuum: "full" });
    assert.ok(timers.slice(timerStart).includes(300_000), "full VACUUM uses generous 300s timeout");
    assert.ok(toasts.some((m) => m.includes("物理缩容完成")), "full VACUUM reports before -> after physical shrink");

    // 4b. Server-side mid-flight downgrade (200 OK with vacuumSkippedReason="in_flight") must NOT claim shrink succeeded
    fullVacuumDowngraded = true;
    const toastsBeforeDowngrade = toasts.length;
    byId.get("ag-vacuum-btn")!.click();
    await flushMicrotasks();
    assert.ok(
        toasts.slice(toastsBeforeDowngrade).some((m) => m.includes("全量物理缩容已跳过") && m.includes("在途对话请求")),
        "mid-flight server downgrade must show honest skipped message",
    );

    // 5. Sanity check compatibility with existing web-trajectory-harness
    const harnessCalls: string[] = [];
    const h = runWebClient({
        hash: "#/overview",
        fetchImpl: async (url) => {
            harnessCalls.push(url);
            return { ok: true, json: async () => ({}) };
        },
    });
    await waitFor(() => harnessCalls.some((u) => u.endsWith("/dashboard-health")));
    const countBeforePoll = harnessCalls.filter((u) => u.endsWith("/dashboard-health")).length;
    await h.poll();
    assert.equal(harnessCalls.filter((u) => u.endsWith("/dashboard-health")).length, countBeforePoll);
});
