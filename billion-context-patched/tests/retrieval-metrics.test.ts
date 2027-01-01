import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createContentStore, createCore, defaultConfig, storeOriginal } from "acp-kernel";
import { warmArchiveIndex } from "../src/archive-search-index.ts";
import { loadOptions } from "../src/config.ts";
import { executeSearchContextTarget } from "../src/decompress-shared.ts";
import { _resetStoreForTest, _setStoreForTest, SessionStore } from "../src/persist.ts";
import { _resetForTest as resetRegistry, _setForTest as setRegistry } from "../src/registry.ts";
import { recordSearchDuration, retrievalSnapshot } from "../src/retrieval-metrics.ts";
import { startServer } from "../src/server.ts";
import { scheduleContextPrefetch } from "../src/server/context-prefetch.ts";
import type { Prepared } from "../src/server/prepared.ts";
import { createSession } from "../src/session.ts";
import { closeServers } from "./server-close-guard.ts";
import { runWebClient, waitFor } from "./web-trajectory-harness.ts";

const flags = { prefetch: true, proactiveRecall: true };
const snapshot = () => retrievalSnapshot(1, flags);
const filler = ".".repeat(320);

function fixture() {
    const session = createSession("private-session", { protocol: "google" });
    session.inFlight = 1;
    session.state.blocks = [{
        blockId: "b1", runId: "r", tier: 1, active: true, summary: "CacheLedger verification",
        directBlockIds: [], directMessageIds: [], effectiveMessageIds: [],
        compressedTokens: 99, createdAt: 1, survivedCount: 0, generation: "young",
    }];
    const full = { text: "private-evidence" + filler, count: 1 };
    session.blockContents.set("b1", { one: null, full });
    const p: Prepared = {
        session, protocol: "google", body: "{}", processedMessages: [], stream: false, compressInjected: true, prefetchContext: true,
        originalMessages: [{ id: "private-message", role: "user", contentType: "text", text: "Recall CacheLedger verification" }],
    };
    const core = createCore();
    const search = (query: string, limit = 5) => executeSearchContextTarget({ query, limit }, core, session.id, session.state,
        { session, messages: [], config: defaultConfig(100_000), log: () => {} }).text;
    const schedule = () => scheduleContextPrefetch(p, new AbortController().signal, 0);
    return { p, full, search, schedule };
}

test("overview reports the live funnel, excluding pending predictions, duplicates and filtered rows", async t => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistry({});
    const defaults = loadOptions({}, {});
    const proxy = await startServer({
        ...defaults, host: "127.0.0.1", port: 0, upstream: "http://127.0.0.1:1", log: false, logFile: "off",
        advisoryCheck: false, releaseNotesCheck: false, autoUpdate: false, autoRestartOnUpdate: false,
        compress: { ...defaults.compress, search: flags },
    });
    t.after(async () => {
        await closeServers([proxy], "retrieval metrics");
        _resetStoreForTest();
        resetRegistry();
    });
    if (!proxy.listening) await once(proxy, "listening");
    const base = "http://127.0.0.1:" + (proxy.address() as { port: number }).port + "/__bili/";
    async function metrics() {
        const res = await fetch(base + "overview");
        assert.equal(res.status, 200);
        const data = (await res.json() as { contextRetrieval: ReturnType<typeof snapshot> }).contextRetrieval;
        assert.doesNotMatch(JSON.stringify(data), /private-|CacheLedger|verification/);
        return data;
    }
    const start = await metrics();
    assert.equal(start.startedAt, (await (await fetch(base + "health")).json() as { startedAt: number }).startedAt);
    assert.deepEqual(start.defaults, flags);
    assert.equal(start.prefetch.hitPct, null);
    assert.equal(start.search.averageMs, null);
    const { p, schedule, search } = fixture();
    const failed = executeSearchContextTarget({ query: "sample", conversation_id: "missing" }, createCore(), p.session.id, p.session.state);
    assert.equal(failed.outcome, "failure");
    assert.equal((await metrics()).search.count, 0, "unknown targets do not run a search");
    schedule()!();
    await tick();
    assert.equal((await metrics()).prefetch.predictions, 0, "cancelled before prediction");
    schedule();
    await tick();
    schedule(); // same version, already warm
    await tick();
    p.originalMessages[0]!.text = "continue";
    schedule(); // generic prompt, no prediction target
    await tick();
    assert.match(search("CacheLedger"), /^Found /, "summary alone is insufficient");
    const waiting = await metrics();
    const a = waiting.prefetch;
    assert.deepEqual([a.predictions, a.selected, a.completed, a.hits, a.pending], [3, 2, 1, 0, 1]);
    assert.equal(a.hitPct, null);
    assert.equal(a.unusedPct, null);
    assert.ok(waiting.estimatedBytes > 0);
    assert.match(search("private-evidence"), /original text/);
    search("private-evidence");
    const used = await metrics();
    assert.deepEqual([used.prefetch.index.hits, used.prefetch.pending, used.prefetch.hitPct, used.prefetch.unusedPct], [1, 0, 100, 0]);
    assert.equal(used.prefetch.cold.hits, 0, "an index hit does not avoid a disk read");
    assert.equal(used.search.count, 3, "one per tool call, not per corpus or overview refresh");
    assert.ok(used.search.averageMs! >= 0 && used.search.p95Ms! >= 0);
});

test("superseded and expired signatures never earn a late hit or a second miss", t => {
    const { full, search } = fixture();
    const before = snapshot().prefetch;
    assert.ok(warmArchiveIndex(full, full.text));
    full.text = "other-version" + filler;
    assert.ok(warmArchiveIndex(full, full.text));
    const mid = snapshot().prefetch;
    assert.equal(mid.unused, before.unused + 1);
    assert.equal(mid.pending, before.pending + 1);
    const later = performance.now() + mid.index.ttlMs + 1;
    t.mock.method(performance, "now", () => later);
    assert.match(search("other-version"), /original text/);
    const end = snapshot().prefetch;
    assert.equal(end.unused, before.unused + 2);
    assert.equal(end.pending, 0);
    assert.equal(end.hits, before.hits);
    assert.equal(end.completed, end.hits + end.unused);
    assert.equal(end.hitPct, end.hits * 100 / end.completed);
    assert.equal(end.unusedPct, end.unused * 100 / end.completed);
    assert.deepEqual(snapshot().prefetch, end);
});

test("a full-corpus BM25 fallback cannot credit an index that rejected the row", () => {
    const { full, search } = fixture();
    full.text = "缓存与前缀的失效" + filler;
    const before = snapshot().prefetch.index.hits;
    assert.ok(warmArchiveIndex(full, full.text));
    assert.match(search("缓存前缀失效"), /original text/);
    assert.equal(snapshot().prefetch.index.hits, before);
    assert.match(search("前缀"), /original text/);
    assert.equal(snapshot().prefetch.index.hits, before + 1);
});

test("a CCR prediction outside the returned top-k is credited only on a subsequent actual result", () => {
    const { p: { session }, search } = fixture();
    let store = createContentStore();
    for (const [ref, evidence] of [["m00001", "needle ".repeat(12)], ["m00002", "needle precise"]]) {
        store = storeOriginal(store, {
            ref, rawId: ref, kind: "shell output", tokens: 100,
            text: evidence + filler, command: "private-command", head: evidence,
        });
    }
    session.contentStore = store;
    const entry = store.byRef.m00002!;
    const before = snapshot().prefetch.index.hits;
    assert.ok(warmArchiveIndex(entry, store.byHash[entry.hash]!));
    assert.match(search("private-command"), /#m00002/);
    assert.equal(snapshot().prefetch.index.hits, before, "command metadata bypasses the content bitmap");
    assert.doesNotMatch(search("needle", 1), /#m00002/);
    assert.equal(snapshot().prefetch.index.hits, before);
    assert.match(search("precise", 1), /#m00002/);
    assert.equal(snapshot().prefetch.index.hits, before + 1);
});

test("P95 is bounded to the recent window, while the mean includes all timed searches", () => {
    const prev = snapshot().search;
    const n = prev.window;
    recordSearchDuration(NaN);
    recordSearchDuration(-2);
    recordSearchDuration(9000);
    for (let i = 1; i <= n; i++) recordSearchDuration(i);
    const view = snapshot().search;
    assert.equal(view.count, prev.count + n + 1);
    assert.equal(view.p95Ms, Math.ceil(n * 0.95));
    const total = (prev.averageMs ?? 0) * prev.count + 9000 + (n + 1) * n / 2;
    assert.ok(Math.abs(view.averageMs! - total / view.count) < 0.000001);
});

test("dashboard refreshes counts in place, distinguishes no samples from 0%, and tolerates older responses", async () => {
    let current: ReturnType<typeof snapshot> | undefined = snapshot();
    const { prefetch, search, recall } = current;
    prefetch.hitPct = prefetch.unusedPct = null;
    search.averageMs = search.p95Ms = null;
    const { els, poll } = runWebClient({
        hash: "#/overview",
        fetchImpl: async url => ({
            ok: true, status: 200, json: async () => url.endsWith("/overview") ? { overview: {}, contextRetrieval: current } : {},
        }),
    });
    const value = (id: string) => els.get("rt-" + id)?.textContent;
    await waitFor(() => value("rate") === "—");
    assert.equal(value("latency"), "—");
    assert.equal(value("prefetch-state"), "默认开启");
    prefetch.hitPct = 0; prefetch.unusedPct = 100;
    await poll();
    assert.equal(value("rate"), "0.0%");
    assert.equal(value("unused"), "100.0%");
    Object.assign(prefetch, { hitPct: 75, unusedPct: 25, predictions: 12, completed: 6, hits: 3, pending: 2 });
    Object.assign(prefetch.cold, { hits: 2, avoidedBytes: 2048 });
    Object.assign(search, { count: 8, averageMs: 2.25, p95Ms: 4.125 });
    Object.assign(recall, { injected: 3, conflicts: 2, tokens: 135 });
    current.estimatedBytes = 4096;
    await poll();
    assert.equal(value("rate"), "75.0%");
    assert.equal(value("forecast"), "12 / 6");
    assert.equal(value("outcome"), "3 / 2");
    assert.equal(value("recall"), "3 次");
    assert.equal(value("conflicts"), "2 次");
    assert.equal(value("tokens"), "135");
    assert.equal(value("per"), "45.0");
    assert.equal(value("latency"), "2.25 ms");
    assert.equal(value("p95"), "4.13 ms");
    assert.equal(value("reads"), "2 次 · 2.0 KB");
    assert.equal(value("memory"), "4.0 KB");
    assert.match(value("explain")!, /120 秒.*15 秒/);
    assert.doesNotMatch(value("breakdown")!, /rt\.|\{\w+\}/);
    current = undefined;
    await poll();
    assert.equal(els.get("rt-overview")?.hidden, true);
});
