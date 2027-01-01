import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createInitialState } from "acp-kernel";
import { SessionStore } from "../src/persist.ts";
import { buildSession } from "../src/persist/record.ts";
import { PERSIST_VERSION, relPathFor } from "../src/persist/types.ts";
import { blockContentSnapshot, LazyBlockContents } from "../src/session-lazy.ts";
import { coldPrefetchSnapshot } from "../src/storage/block-prefetch.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { rmrf } from "./tmp-rm.ts";

function fixture(t: TestContext, mode: "sqlite" | "full") {
    const dir = mkdtempSync(join(tmpdir(), "bili-cold-block-"));
    process.env.BILI_STORAGE_UNIFIED = mode;
    process.env.BILI_STORAGE_JSON_WRITER = mode === "sqlite" ? "off" : "on";
    process.env.BILI_PERSIST_ZSTD = "0";
    const store = new SessionStore({ dir, enabled: true, debounceMs: 60_000 });
    t.after(() => {
        store.closeQuietly();
        rmrf(dir);
    });
    return { store, dir };
}

function seeded(id: string) {
    const state = createInitialState();
    state.nextBlockId = 4;
    for (const blockId of ["b1", "b2", "b3"]) {
        state.blocks.push({
            blockId, runId: "r1", tier: 1, summary: "summary " + blockId,
            directMessageIds: [], effectiveMessageIds: [], directBlockIds: [], compressedTokens: 10,
            createdAt: 1, survivedCount: 0, generation: "young", active: true,
        });
    }
    return buildSession({
        id, state, version: PERSIST_VERSION, createdAt: 1, savedAt: 2, stats: { requests: 3 },
        meta: { protocol: "google", upstreamOrigin: "https://example.test" },
        blockContents: {
            b1: { one: { text: id + " short", count: 1 }, full: { text: id + " long", count: 2 } },
            b2: { one: null, full: { text: id + " leaf", count: 1 } },
            orphan: { one: null, full: { text: id + " orphan", count: 1 } },
        },
    });
}

test("SQLite-only point reads are scoped, skip unrelated rows and reject absent or archived blocks", async (t) => {
    const { store, dir } = fixture(t, "sqlite");
    const a = seeded("left");
    const b = seeded("right");
    await store.writeNow(a);
    await store.writeNow(b);
    assert.ok(!(a.blockContents instanceof LazyBlockContents), "#5805 keeps index-only sessions resident");
    const pages = t.mock.method(UnifiedStore.prototype, "getBlockContents");
    const rows = t.mock.method(UnifiedStore.prototype, "getBlocks");
    const db = openSqliteDatabase(join(dir, "index.db"), "node:sqlite").db;
    try {
        const inline = db.prepare("UPDATE blocks SET summary_bytes = ? WHERE session_id = ? AND block_id = ?");
        inline.run(Buffer.from("bad JSON"), a.id, "b2");
        assert.deepEqual(store.readBlockSnapshot(a.id, "b1"), a.blockContents.get("b1"));
        assert.deepEqual(store.readBlockSnapshot(b.id, "b1"), b.blockContents.get("b1"));
        assert.equal(store.readBlockSnapshot(a.id, "b2"), undefined);
        inline.run(Buffer.from(JSON.stringify({ text: "legacy inline", count: 3 })), a.id, "b2");
        assert.equal(store.readBlockSnapshot(a.id, "b2")?.full.text, "legacy inline");
        assert.equal(store.readBlockSnapshot(a.id, "b3"), undefined, "synthetic summary-only placeholder");
        assert.equal(store.readBlockSnapshot(a.id, "orphan"), undefined);
        assert.equal(store.readBlockSnapshot("unknown", "b1"), undefined);
        db.prepare("UPDATE blocks SET payload_json = ? WHERE session_id = ? AND block_id = ?")
            .run(JSON.stringify({ blockId: "wrong" }), a.id, "b1");
        assert.equal(store.readBlockSnapshot(a.id, "b1"), undefined);
        db.prepare("UPDATE sessions SET status = 'archived' WHERE session_id = ?").run(b.id);
        assert.equal(store.readBlockSnapshot(b.id, "b1"), undefined);
        assert.equal(pages.mock.callCount(), 0);
        assert.equal(rows.mock.callCount(), 0);
    } finally {
        db.close();
    }
});

test("single reads stay cold, bulk walks restore once and Map writes merge the full set", async (t) => {
    const { store } = fixture(t, "full");
    const s = seeded("dual");
    const original = s.blockContents.get("b1");
    await store.writeNow(s);
    const map = s.blockContents;
    assert.ok(map instanceof LazyBlockContents && map.isDropped);
    const single = t.mock.method(UnifiedStore.prototype, "getBlockSnapshot");
    const pages = t.mock.method(UnifiedStore.prototype, "getBlockContents");
    assert.deepEqual(blockContentSnapshot(map, { blockId: "b1" }), original);
    assert.ok(map.isDropped);
    assert.equal(single.mock.callCount(), 1);
    assert.equal(pages.mock.callCount(), 0);
    for (const block of s.state.blocks) blockContentSnapshot(map, block, "bulk");
    assert.equal(single.mock.callCount(), 1);
    assert.equal(pages.mock.callCount(), 1);
    assert.equal(map.isDropped, false);
    await store.writeNow(s);
    assert.ok(map.isDropped);
    assert.equal(map.peekSnapshot("b2")?.full.text, "dual leaf");
    assert.ok(map.isDropped);
    map.set("b2", { one: null, full: { text: "unsaved", count: 1 } });
    assert.equal(map.peekSnapshot("b2")?.full.text, "unsaved");
    assert.equal(map.get("orphan")?.full.text, "dual orphan");
    assert.deepEqual(map.get("b1"), original);
    await store.writeNow(s);
    const reloaded = store.loadSync(s.id, undefined, { readOnly: true });
    assert.deepEqual(reloaded?.blockContents.get("b1"), original);
    assert.equal(reloaded?.blockContents.get("b2")?.full.text, "unsaved");
    assert.equal(reloaded?.blockContents.get("orphan")?.full.text, "dual orphan");
});

test("a newer envelope defeats the point read and the existing loader arbitrates", async (t) => {
    const { store, dir } = fixture(t, "full");
    const s = seeded("foreign");
    await store.writeNow(s);
    assert.ok(s.blockContents instanceof LazyBlockContents && s.blockContents.isDropped);
    const file = join(dir, relPathFor(s.id, s.meta.protocol, s.meta.upstreamOrigin));
    const envelope = JSON.parse(readFileSync(file, "utf8"));
    envelope.payload.stats.requests++;
    envelope.payload.blockContents.b1.full.text = "newer envelope";
    writeFileSync(file, JSON.stringify(envelope));
    assert.equal(store.readBlockSnapshot(s.id, "b1"), undefined);
    assert.equal(blockContentSnapshot(s.blockContents, { blockId: "b1" })?.full.text, "newer envelope");
    assert.equal(s.blockContents.isDropped, false);
});

test("a spill written after the first point read defeats a matching own canonical stamp", async t => {
    const { store, dir } = fixture(t, "full");
    const s = seeded("late-spill");
    await store.writeNow(s);
    const file = join(dir, relPathFor(s.id, s.meta.protocol, s.meta.upstreamOrigin));
    assert.equal(store.readBlockSnapshot(s.id, "b1")?.full.text, "late-spill long");
    assert.ok(s.blockContents instanceof LazyBlockContents && s.blockContents.isDropped);
    const before = coldPrefetchSnapshot();
    assert.equal(await s.blockContents.prefetchSnapshot("b1", new AbortController().signal), true);
    const next = JSON.parse(readFileSync(file, "utf8"));
    next.savedAt += 100;
    next.payload.savedAt += 100;
    next.payload.stats.requests++;
    next.payload.blockContents.b1.full.text = "new spill";
    writeFileSync(file.replace(/\.json$/, ".fb.json"), JSON.stringify(next));
    assert.equal(store.readBlockSnapshot(s.id, "b1"), undefined);
    assert.equal(blockContentSnapshot(s.blockContents, { blockId: "b1" })?.full.text, "new spill");
    const after = coldPrefetchSnapshot();
    assert.equal(after.completed, before.completed + 1);
    assert.equal(after.unused, before.unused + 1, "a CAS match rejected by replica arbitration is unused");
    assert.equal(after.hits, before.hits);
    assert.equal(after.avoidedBytes, before.avoidedBytes);
    assert.equal(store.loadSync(s.id, undefined, { readOnly: true })?.blockContents.get("b1")?.full.text, "new spill");
});

test("a bare id still probes the SQLite route when its envelope lands after directory discovery", async t => {
    const { store, dir } = fixture(t, "full");
    const s = seeded("new-envelope");
    await store.writeNow(s);
    const file = join(dir, relPathFor(s.id, s.meta.protocol, s.meta.upstreamOrigin));
    const next = JSON.parse(readFileSync(file, "utf8"));
    next.payload.stats.requests++;
    next.payload.blockContents.b1.full.text = "late route";
    store.closeQuietly();
    renameSync(file, file + ".staged");
    const reader = new SessionStore({ dir, enabled: true, debounceMs: 60_000 });
    try {
        assert.equal(reader.readBlockSnapshot(s.id, "b1")?.full.text, "new-envelope long");
        writeFileSync(file, JSON.stringify(next));
        assert.equal(reader.readBlockSnapshot(s.id, "b1"), undefined);
        assert.equal(reader.loadSync(s.id, undefined, { readOnly: true })?.blockContents.get("b1")?.full.text, "late route");
    } finally {
        reader.closeQuietly();
    }
});

