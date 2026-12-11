import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createContentStore, createCore, defaultConfig, storeOriginal, type CoreMessage } from "acp-kernel";
import { getCacheLedger, recordCacheFoldsFromBlocks, settleUsageReport } from "../src/cache-ledger.ts";
import { applyPreTurnRewriteRebase, createSession, reconcileNativeCompactionBoundary, residentBreakdown, snapshotMessages } from "../src/session.ts";
import { diffRestartRequiredKeys, RESTART_REQUIRED_CONFIG_KEYS } from "../src/config.ts";
import { SessionStore } from "../src/persist.ts";
import { isDroppedContentStore } from "../src/session-lazy.ts";
import type { UnifiedStore } from "../src/storage/store.ts";

function random(seed: number) {
    return (limit: number) => {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        return Math.floor(seed / 0x100000000 * limit);
    };
}

test("each rebase freezes earlier fold benefits and allocates fresh refs and blocks", () => {
    const pick = random(0x2c40a4);
    const core = createCore();
    const config = defaultConfig(200_000);
    for (let trial = 0; trial < 8; trial++) {
        const s = createSession("rebases-" + trial);
        const ledger = getCacheLedger(s);
        const expected = new Map<string, number>();
        let highestRef = 0;
        for (let gen = 0; gen < 4; gen++) {
            const messages: CoreMessage[] = Array.from({ length: 12 + pick(5) }, (_, i) => ({
                id: gen + "-" + i, contentType: "text", role: i % 2 ? "assistant" : "user", text: "historical record ".repeat(200),
            }));
            s.state = core.processTurn({ messages, state: s.state, config, tokenCount: 7000 }).state;
            const refs = messages.map(m => s.state.messageRefs.byRaw[m.id]);
            assert.ok(Number(refs[0].slice(1)) > highestRef);
            highestRef = Math.max(...refs.map(r => Number(r.slice(1))));
            const folded = core.applyCompression({ messages, state: s.state, config, ranges: [{
                startRef: refs[0], endRef: refs[5], summary: "Numbered historical records established the repeated input for this generation of the conversation.",
            }] });
            s.state = folded.state;
            const block = s.state.blocks.at(-1)!;
            assert.ok(block && !expected.has(block.blockId));
            recordCacheFoldsFromBlocks(s, [block]);
            const turns = 1 + pick(4);
            expected.set(block.blockId, turns);
            for (let i = 0; i < turns; i++) {
                settleUsageReport(s, { total: 7000, reportedCached: 4000, output: 20, protocol: "google", upstream: "http://fixture" });
            }
            assert.deepEqual(new Map(ledger.folds.map(f => [f.bid, f.requestsAfter])), expected);
            if ((gen + trial) % 2) applyPreTurnRewriteRebase(s, new Set(), () => {});
            else {
                s.metadata.nativeCompactionBoundary = { pendingRebase: true };
                assert.equal(reconcileNativeCompactionBoundary(s), true);
            }
        }
    }
});

test("generated hot and restart-only edits have symmetric restart key deltas", () => {
    const pick = random(0x1234abcd);
    for (const key of RESTART_REQUIRED_CONFIG_KEYS) {
        for (let n = 0; n < 8; n++) {
            const before = { debug: !!pick(2) };
            const after = { ...before, debug: !before.debug, [key]: 1 + pick(65534) };
            assert.deepEqual(diffRestartRequiredKeys(before, after, {}), [key]);
            assert.deepEqual(diffRestartRequiredKeys(after, before, {}), [key]);
            assert.deepEqual(diffRestartRequiredKeys(after, JSON.parse(JSON.stringify(after)), {}), []);
        }
    }
});

test("archive, GC, restore and cold reads agree with active CAS ownership", async () => {
    const prev = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    process.env.BILI_STORAGE_JSON_WRITER = "on";
    process.env.BILI_STORAGE_UNIFIED = "full";
    const dir = mkdtempSync(join(tmpdir(), "bili-oracle-"));
    const archiveDir = join(dir, "archive");
    const store = new SessionStore({ dir, debounceMs: 60_000, enabled: true });
    const db = (store as unknown as { shadow: { sync: UnifiedStore } }).shadow.sync;
    const ids = ["first", "second", "third"];
    const active = new Map(ids.map(id => [id, true]));
    const pick = random(92971);
    const shared = "identical CAS message for all three sessions";
    try {
        for (const id of ids) {
            const session = createSession(id);
            snapshotMessages(session, [{ id: "shared", contentType: "text", role: "user", text: shared }]);
            session.contentStore = storeOriginal(createContentStore(), {
                ref: "m00001", rawId: "shared", kind: "document", text: "archived tool transcript", tokens: 10, head: "identical",
            });
            session.contentStoreDirty = true;
            await store.writeNow(session);
            assert.ok(isDroppedContentStore(session.contentStore));
            residentBreakdown(session);
            assert.ok(isDroppedContentStore(session.contentStore));
        }
        for (let step = 0; step < 30; step++) {
            const id = ids[pick(ids.length)];
            if (!active.get(id)) {
                assert.ok(store.unifiedRestoreArchived(id, archiveDir)?.ok);
                active.set(id, true);
            } else if (step % 3) {
                assert.ok(store.unifiedArchiveSession(id, archiveDir)?.ok);
                active.set(id, false);
            } else {
                const result = db.gc({ archiveDir, archiveAfterDays: 1, now: Date.now() + 3 * 86400000,
                    excludeSessionIds: new Set(ids.filter(other => other !== id)) });
                assert.equal(result.archived, 1);
                active.set(id, false);
            }
            for (const [key, live] of active) {
                assert.equal(store.unifiedIsArchived(key), !live);
                assert.equal(!!store.loadSync(key, undefined, { readOnly: true }), live);
            }
            assert.equal(db.contentRefCountOfBody(shared), [...active.values()].filter(Boolean).length);
        }
    } finally {
        store.closeQuietly();
        if (prevWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevWriter;
        if (prev === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prev;
        rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
});
