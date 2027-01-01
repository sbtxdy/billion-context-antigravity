import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createContentStore, storeOriginal, type CompressionBlock } from "acp-kernel";
import { warmArchiveIndex } from "../src/archive-search-index.ts";
import { mergeCompress } from "../src/compress-settings.ts";
import { loadOptions, parseCompressSettings } from "../src/config.ts";
import type http from "node:http";
import { withFetchTransport } from "../src/fetch-transport.ts";
import { dispatchUpstreamRequest } from "../src/server/relay-dispatch.ts";
import { createNudgeBookingTracker, type RelayState } from "../src/server/relay-egress.ts";
import { predictArchive } from "../src/context-prediction.ts";
import { createSession, LazyBlockContents, nextSendSeq } from "../src/session.ts";
import { scheduleContextPrefetch } from "../src/server/context-prefetch.ts";
import type { Prepared } from "../src/server/prepared.ts";

function block(blockId: string, summary: string): CompressionBlock {
    return {
        blockId, runId: "run", tier: 1, active: true, summary, directBlockIds: [],
        effectiveMessageIds: [], directMessageIds: [], createdAt: 1, generation: "young",
        compressedTokens: 400, survivedCount: 0,
    };
}

function fixture(text = "recall CacheLedger verification"): Prepared {
    const session = createSession("test-prefetch", { protocol: "google", upstreamOrigin: "https://example.test" });
    session.inFlight = 1;
    session.state.blocks = [block("b1", "CacheLedger verification"), block("b2", "unrelated archive")];
    for (const b of session.state.blocks) {
        session.blockContents.set(b.blockId, { one: null, full: { count: 1, text: b.summary.repeat(40) } });
    }
    nextSendSeq(session);
    return {
        session, protocol: "google", body: "{}", processedMessages: [], stream: false, compressInjected: true, prefetchContext: true,
        originalMessages: [{ id: "question", role: "user", contentType: "text", text }],
    };
}

const schedule = (p: Prepared, signal = new AbortController().signal) => scheduleContextPrefetch(p, signal, 0);

test("prefetch is a boolean opt-in merged independently of plan ranking", () => {
    assert.equal(mergeCompress().search, undefined);
    const global = parseCompressSettings({ search: { prefetch: true } });
    assert.equal(global?.search?.prefetch, true);
    assert.equal(parseCompressSettings({ search: { prefetch: "false" } }), undefined);
    const route = { search: { planAware: true } };
    assert.deepEqual(mergeCompress(global, route, { search: { prefetch: false } }).search,
        { prefetch: false, planAware: true });
});

test("a main turn schedules one candidate off the dispatch stack and does not touch messages, stats or receipts", async () => {
    const p = fixture("<USER_REQUEST>CacheLedger verification</USER_REQUEST><ADDITIONAL_METADATA>unrelated archive</ADDITIONAL_METADATA>");
    const before = JSON.stringify(p);
    const seen: string[] = [];
    const map = p.session.blockContents;
    const get = map.get.bind(map);
    map.get = key => { seen.push(key); return get(key); };
    const cancel = schedule(p);
    assert.ok(cancel);
    assert.equal(schedule(p), undefined);
    assert.deepEqual(seen, []);
    await tick();
    assert.deepEqual(seen, ["b1"]);
    cancel();
    const view = get("b1")!.full;
    assert.equal(warmArchiveIndex(view, view.text), false, "demand search shares the warm signature");
    assert.equal(warmArchiveIndex(view, "x".repeat(view.text.length)), true, "a new version invalidates it");
    const other = get("b2")!.full;
    assert.equal(warmArchiveIndex(other, other.text), true);
    assert.equal(JSON.stringify(p), before);
    assert.equal(warmArchiveIndex({}, "中".repeat(100_000)), false, "budget counts UTF-8 bytes");
});

test("runner skips disabled, side and continuation lanes, concurrent sends, aborted clients and stale folds", async () => {
    for (const flags of [
        { prefetchContext: false }, { countTokensProbe: true }, { sidePassthrough: true },
        { pluginMode: true }, { compressInjected: false }, { continuationReplay: true },
    ]) assert.equal(schedule(Object.assign(fixture(), flags)), undefined);
    const p = fixture();
    p.session.inFlight++;
    assert.equal(schedule(p), undefined);
    p.session.inFlight--;
    const client = new AbortController();
    const stop = schedule(p, client.signal);
    assert.ok(stop);
    client.abort();
    assert.equal(schedule(p, client.signal), undefined);
    assert.ok(schedule(p));
    nextSendSeq(p.session);
    await tick();
    assert.ok(schedule(p));
    p.session.transient!.foldEpoch = 1;
    await tick();
    const view = p.session.blockContents.get("b1")!.full;
    assert.equal(warmArchiveIndex(view, view.text), true);
});

test("cold cancellation propagates and a rejected speculative read never causes a bulk restore", async () => {
    const p = fixture();
    let restores = 0;
    const cold = new LazyBlockContents("cold", {}, () => { restores++; return null; });
    cold.drop();
    p.session.blockContents = cold;
    let observed: AbortSignal | undefined;
    let id: string | undefined;
    cold.prefetchSnapshot = (key, signal) => new Promise(resolve => {
        id = key;
        observed = signal;
        signal.addEventListener("abort", () => resolve(false), { once: true });
    });
    const client = new AbortController();
    assert.ok(schedule(p, client.signal));
    await tick();
    assert.equal(id, "b1");
    assert.equal(observed?.aborted, false);
    client.abort();
    assert.equal(observed?.aborted, true);
    cold.prefetchSnapshot = async () => { throw new Error("storage unavailable"); };
    assert.ok(schedule(p));
    await tick();
    assert.equal(restores, 0);
    assert.equal(cold.isDropped, true);
});

test("generic, ambiguous, auto-injected, tool, inactive, already restored and archived targets do no I/O", () => {
    const p = fixture();
    const pick = () => predictArchive(p.session, p.originalMessages);
    const ask = p.originalMessages[0]!;
    for (const text of ["continue", "cache", "<SYSTEM_MESSAGE>CacheLedger verification</SYSTEM_MESSAGE>",
        "You are a subagent spawned by another session. CacheLedger verification", "CHECKPOINT CacheLedger verification"]) {
        ask.text = text;
        assert.equal(pick(), undefined);
    }
    ask.text = "CacheLedger verification";
    p.originalMessages.push({ id: "reply", role: "tool", contentType: "tool-result", text: ask.text });
    assert.equal(pick(), undefined);
    p.originalMessages.pop();
    const b1 = p.session.state.blocks[0]!;
    p.session.state.blocks.push({ ...b1, blockId: "b3" });
    assert.equal(pick(), undefined);
    p.session.state.blocks.pop();
    for (const flags of [{ active: false }, { restoredInline: true }, { retired: true }, { expanded: true }]) {
        p.session.state.blocks[0] = { ...b1, ...flags };
        assert.equal(pick(), undefined);
    }
    p.session.state.blocks[0] = b1;
    p.session.metadata.preCompactionArchive = { b1: { reason: "detached", at: 1 } };
    assert.equal(pick(), undefined);
});

test("a Chinese question without spaces can select the exact subject, while a generic question cannot", () => {
    const p = fixture("帮我回顾一下之前的缓存前缀失效是怎么回事");
    const b = p.session.state.blocks[1]!;
    b.summary = "缓存前缀失效";
    assert.deepEqual(predictArchive(p.session, p.originalMessages), { block: b });
    p.originalMessages[0]!.text = "上次的缓存前缀失效是什么原因";
    assert.deepEqual(predictArchive(p.session, p.originalMessages), { block: b });
    p.originalMessages[0]!.text = "之前的是什么";
    assert.equal(predictArchive(p.session, p.originalMessages), undefined);
});

test("recent CCR previews can win without reading other payloads, fold backups or remapped refs", async () => {
    const p = fixture("CacheLedger verification");
    const s = p.session;
    s.state.blocks[0]!.summary = "different";
    p.originalMessages.unshift({ id: "log", role: "tool", contentType: "tool-result", text: "not used" });
    const store = storeOriginal(createContentStore(), {
        ref: "m00007", rawId: "log", text: "data".repeat(200), head: "CacheLedger verification",
        tokens: 200, kind: "shell output",
    });
    s.contentStore = store;
    const entry = store.byRef.m00007!;
    const raw = store.byHash[entry.hash]!;
    let reads = 0;
    Object.defineProperty(store.byHash, entry.hash, { get: () => { reads++; return raw; } });
    s.state.messageRefs = { byRef: { m00007: "wrong" }, byRaw: { log: "m00007" } };
    const pick = () => predictArchive(s, p.originalMessages);
    assert.equal(pick(), undefined);
    s.state.messageRefs.byRef.m00007 = "log";
    entry.foldBackupOnly = true;
    assert.equal(pick(), undefined);
    delete entry.foldBackupOnly;
    assert.deepEqual(pick(), { entry });
    assert.equal(reads, 0);
    assert.ok(schedule(p));
    await tick();
    assert.equal(reads, 1);
    assert.equal(warmArchiveIndex(entry, raw), false);
});

test("failed, empty and overflow dispatches cancel a running cold read before the early exit or refold", async () => {
    for (const status of [400, 413, 503, 204, "error"] as const) {
        const prepared = fixture();
        const map = new LazyBlockContents("cold", {}, () => null);
        map.drop();
        prepared.session.blockContents = map;
        let cancelled = false;
        map.prefetchSnapshot = (_, signal) => new Promise(resolve => {
            signal.addEventListener("abort", () => { cancelled = true; resolve(false); }, { once: true });
        });
        const state: RelayState = {
            prepared, wireBody: "{}", foldEpochAtStart: 0, clientDisconnected: false,
            preSendEstimateSnapshot: undefined, overflowArmed: false,
        };
        await withFetchTransport(async () => {
            // Dispatch defers prediction by one immediate.
            await tick();
            await tick();
            if (status === "error") throw new Error("synthetic failure");
            return new Response(status === 204 ? null : "overflow", { status });
        }, async () => {
            const request = dispatchUpstreamRequest({
                req: { method: "POST", headers: {} } as http.IncomingMessage,
                res: { headersSent: false } as http.ServerResponse,
                opts: loadOptions({}, {}), upstreamUrl: "http://127.0.0.1:7804/generate",
                init: { method: "POST", headers: {}, body: "{}" }, isCountTokensReq: false,
                clientAbort: new AbortController(), state, nudgeTracker: createNudgeBookingTracker(), log: () => {},
            });
            if (status === "error") await assert.rejects(request, /upstream request failed/);
            else await request;
            state.upstreamResult?.clearTimer();
        });
        assert.equal(cancelled, true, String(status));
    }
});

