import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createInitialState } from "acp-kernel";
import { SessionStore } from "../src/persist.ts";
import { buildSession } from "../src/persist/record.ts";
import { PERSIST_VERSION } from "../src/persist/types.ts";
import { blockContentSnapshot, LazyBlockContents } from "../src/session-lazy.ts";
import { coldPrefetchSnapshot } from "../src/storage/block-prefetch.ts";
import type { SqliteDatabase } from "../src/storage/driver.ts";
import type { UnifiedStore } from "../src/storage/store.ts";
import { rmrf } from "./tmp-rm.ts";

async function fixture(t: TestContext, marker = "first") {
    const dir = mkdtempSync(join(tmpdir(), "bili-prefetch-"));
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_STORAGE_JSON_WRITER = "on";
    process.env.BILI_PERSIST_ZSTD = "0";
    const store = new SessionStore({ dir, enabled: true, debounceMs: 60_000 });
    t.after(() => { store.closeQuietly(); rmrf(dir); });
    const state = createInitialState();
    state.nextBlockId = 5;
    for (const blockId of ["b1", "b2", "b3", "b4"]) {
        state.blocks.push({
            blockId, runId: "r1", tier: 1, summary: "summary " + blockId,
            directMessageIds: [], effectiveMessageIds: [], directBlockIds: [], compressedTokens: 10,
            createdAt: 1, survivedCount: 0, generation: "young", active: true,
        });
    }
    const views = { one: { text: "short", count: 1 }, full: { text: marker + "测试".repeat(10_000), count: 2 } };
    const session = buildSession({
        id: "prefetch", state, version: PERSIST_VERSION, createdAt: 1, savedAt: 2, stats: { requests: 3 },
        meta: { protocol: "google", upstreamOrigin: "https://example.test" },
        blockContents: {
            b1: views, b2: { one: null, full: { text: "leaf", count: 1 } },
            b3: { one: { text: "x".repeat(140_000), count: 1 }, full: { text: "y".repeat(140_000), count: 2 } },
        },
    });
    await store.writeNow(session);
    const map = session.blockContents;
    assert.ok(map instanceof LazyBlockContents && map.isDropped);
    const { sync } = (store as unknown as { shadow: { sync: UnifiedStore } }).shadow;
    const db = (sync as unknown as { db: SqliteDatabase }).db;
    const signal = new AbortController().signal;
    const warm = (id: string) => map.prefetchSnapshot(id, signal);
    return { store, session, map, sync, db, warm, views };
}

function assertUnused(before: ReturnType<typeof coldPrefetchSnapshot>, count: number) {
    const after = coldPrefetchSnapshot();
    assert.deepEqual(after, {
        ...before, peakBytes: after.peakBytes, completed: before.completed + count, unused: before.unused + count,
    });
}

test("cold prefetch skips the main connection and a verified hit reads only the current header once", async t => {
    const { map, warm, views, db } = await fixture(t);
    const other = await fixture(t, "second");
    const before = coldPrefetchSnapshot();
    const decoded = Buffer.byteLength(JSON.stringify(views.full)) + Buffer.byteLength(JSON.stringify(views.one));
    const sizes = db.prepare(`SELECT length(bytes) AS n FROM content WHERE hash IN (
        SELECT summary_hash FROM blocks WHERE block_id='b1' UNION SELECT one_hash FROM blocks WHERE block_id='b1'
    )`).all() as { n: number }[];
    assert.equal(sizes.length, 2);
    const stored = sizes.reduce((n, row) => n + row.n, 0);
    assert.ok(stored < decoded, "the fixture exercises compressed UTF-8 views");
    const queries = t.mock.method(db, "prepare");
    assert.equal(await warm("b1"), true);
    assert.equal(queries.mock.callCount(), 0, "SQLite work ran off the main thread");
    assert.equal(await warm("b1"), false, "already ready");
    assert.deepEqual(other.map.peekSnapshot("b1"), other.views, "different database, same logical names");
    const ready = coldPrefetchSnapshot();
    assert.deepEqual(ready, {
        completed: before.completed + 1, hits: before.hits, pending: before.pending + 1, unused: before.unused,
        bytes: before.bytes + decoded, peakBytes: Math.max(before.peakBytes, before.bytes + decoded),
        avoidedBytes: before.avoidedBytes, ttlMs: 15_000,
    });
    assert.deepEqual(blockContentSnapshot(map, { blockId: "b1" }), views);
    assert.equal(queries.mock.callCount(), 1);
    assert.doesNotMatch(queries.mock.calls[0]!.arguments[0], /AS cas_summary_bytes/);
    assert.deepEqual(map.peekSnapshot("b1"), views);
    assert.match(queries.mock.calls[1]!.arguments[0], /AS cas_summary_bytes/, "the candidate was consumed");
    assert.deepEqual(coldPrefetchSnapshot(), {
        ...ready, hits: before.hits + 1, pending: before.pending, bytes: before.bytes, avoidedBytes: before.avoidedBytes + stored,
    });
    assert.equal(await warm("b2"), true);
    assert.deepEqual(map.peekSnapshot("b2"), { one: null, full: { text: "leaf", count: 1 } });
    assert.equal(coldPrefetchSnapshot().hits, before.hits + 2);
    assert.equal(coldPrefetchSnapshot().bytes, before.bytes);
    assert.ok(map.isDropped);
});

test("a same-id replacement of either view invalidates the candidate across real saves", async t => {
    const { store, session, map, warm, views } = await fixture(t);
    const before = coldPrefetchSnapshot();
    for (const changed of [
        { ...views, one: { text: "changed-one", count: 1 } },
        { one: { text: "changed-one", count: 1 }, full: { text: "changed-full", count: 2 } },
    ]) {
        assert.equal(await warm("b1"), true);
        map.set("b1", changed);
        assert.equal(await warm("b1"), false, "a live map never starts a speculative read");
        session.stats.requests = (session.stats.requests ?? 0) + 1;
        session.revisionEpoch = (session.revisionEpoch ?? 0) + 1;
        await store.writeNow(session);
        assert.ok(map.isDropped);
        assert.deepEqual(map.peekSnapshot("b1"), changed);
    }
    assertUnused(before, 2);
});

test("compressed combined oversize, placeholders, invalid data and missing rows stay cold", async t => {
    const { map, warm, db, sync } = await fixture(t);
    const before = coldPrefetchSnapshot();
    for (const id of ["absent", "b3", "b4"]) assert.equal(await warm(id), false);
    db.exec("UPDATE content SET byte_len = 100 WHERE hash = (SELECT summary_hash FROM blocks WHERE block_id='b1')");
    assert.equal(await warm("b1"), false, "an invalid inflated size is not trusted");
    assert.equal(await warm("b2"), true);
    const inline = { text: "legacy", count: 1 };
    db.prepare("UPDATE blocks SET summary_bytes=? WHERE block_id='b2'").run(Buffer.from(JSON.stringify(inline)));
    assert.deepEqual(map.peekSnapshot("b2")?.full, inline);
    assert.equal(await warm("b2"), false);
    db.exec("UPDATE blocks SET summary_bytes=NULL WHERE block_id='b2'");
    assert.equal(await warm("b2"), true);
    db.exec("UPDATE sessions SET status='archived'");
    assert.equal(sync.getBlockSnapshot("prefetch", "b2"), null);
    assert.equal(await warm("b2"), false);
    assertUnused(before, 2);
    assert.ok(map.isDropped);
});

test("a delayed expiry callback cannot extend the lifetime of prefetched bytes", async t => {
    const { db, map, warm, views } = await fixture(t);
    const before = coldPrefetchSnapshot();
    assert.equal(await warm("b1"), true);
    const later = performance.now() + 60_000;
    t.mock.method(performance, "now", () => later);
    assertUnused(before, 1);
    const queries = t.mock.method(db, "prepare");
    assert.deepEqual(map.peekSnapshot("b1"), views);
    assert.match(queries.mock.calls[0]!.arguments[0], /AS cas_summary_bytes/);
    assertUnused(before, 1);
});

test("aborts, concurrency and shutdown never queue work or populate the lazy map", async t => {
    const { store, map, warm } = await fixture(t);
    const other = await fixture(t, "independent");
    const before = coldPrefetchSnapshot();
    const controller = new AbortController();
    const a = map.prefetchSnapshot("b1", controller.signal);
    const b = warm("b2");
    const excess = other.warm("b1");
    controller.abort();
    assert.deepEqual(await Promise.all([a, b, excess]), [false, true, false]);
    assert.equal(await other.warm("b1"), true, "same third candidate is accepted once a slot is free");
    assert.equal(await map.prefetchSnapshot("b1", controller.signal), false);
    assert.equal(await warm("b1"), true, "cancelled requests left no candidate");
    const filled = coldPrefetchSnapshot();
    assert.equal(filled.completed, before.completed + 3);
    assert.equal(filled.pending, before.pending + 3);
    assert.ok(filled.peakBytes >= filled.bytes && filled.bytes > before.bytes);
    assert.ok(map.peekSnapshot("b1"));
    const pending = warm("b1");
    store.closeQuietly();
    assert.equal(await pending, false);
    assert.equal(await warm("b1"), false);
    const closed = coldPrefetchSnapshot();
    assert.equal(closed.completed, filled.completed);
    assert.equal(closed.hits, before.hits + 1);
    assert.equal(closed.pending, before.pending + 1, "only the other database's entry remains pending");
    assert.equal(closed.unused, before.unused + 1);
    assert.equal(closed.peakBytes, filled.peakBytes);
    assert.ok(map.isDropped);
});
