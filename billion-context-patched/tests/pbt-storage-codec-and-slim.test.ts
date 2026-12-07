import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { CompressionBlock, CoreMessage } from "acp-kernel";
import { ROW_BACKED_KSTATE_FIELDS, hydrateSlimCcrStore, isEmptyStateValue, slimCcrEnvelope, splitKstate } from "../src/storage/slim.ts";
import { loadLegacyView, planIngest, type LegacySessionLike } from "../src/storage/ingest.ts";
import { UnifiedStore, sha256Hex } from "../src/storage/store.ts";

function makePrng(seedInit: number): () => number {
    let seed = seedInit >>> 0;
    return () => {
        seed = (seed + 0x6d2b79f5) >>> 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

test("PBT: slimCcrEnvelope/hydrateSlimCcrStore lossless roundtrip, corruption fail-closed, and kstate slim split", () => {
    const rng = makePrng(0x511a0001);
    let slimRoundtrips = 0;
    let corruptionDegraded = 0;

    for (let trial = 0; trial < 80; trial++) {
        const byRef: Record<string, { hash: string; bytes: number; ref: string }> = {};
        const byHash: Record<string, string> = {};
        const rows: Array<{ key: string; content: string; origContent: string | null }> = [];
        const refCount = 1 + Math.floor(rng() * 5);
        for (let i = 0; i < refCount; i++) {
            const orig = `payload_${trial}_${i}_😀_${"x".repeat(50 + Math.floor(rng() * 200))}`;
            const hash = sha256Hex(orig);
            const ref = `m${String(i + 1).padStart(5, "0")}`;
            const entry = { hash, bytes: Buffer.byteLength(orig, "utf8"), ref };
            byRef[ref] = entry;
            byHash[hash] = orig;
            rows.push({ key: ref, content: JSON.stringify(entry), origContent: orig });
        }
        // Retained orphan byHash entry not referenced by any byRef
        const orphanText = `orphan_${trial}`;
        const orphanHash = sha256Hex(orphanText);
        byHash[orphanHash] = orphanText;

        const env1 = slimCcrEnvelope({ byRef, byHash });
        const env2 = slimCcrEnvelope({ byRef, byHash });
        assert.deepEqual(env1, env2, `trial=${trial}: slimCcrEnvelope must be deterministic/idempotent`);
        assert.equal(env1.orphanByHash?.[orphanHash], orphanText);

        const hydrated = hydrateSlimCcrStore(env1, rows);
        assert.ok(hydrated !== null, `trial=${trial}: valid slim envelope must hydrate`);
        assert.deepEqual(hydrated.byRef, byRef);
        assert.deepEqual(hydrated.byHash, byHash);
        slimRoundtrips++;

        // Fail-closed corruption checks: missing CAS body, legacy null origContent, or missing key -> null
        const mode = trial % 3;
        const badRows = rows.map((r, idx) =>
            idx === 0
                ? mode === 0
                    ? { ...r, content: "" }
                    : mode === 1
                        ? { ...r, origContent: null }
                        : null
                : r,
        ).filter((r): r is NonNullable<typeof r> => r !== null);
        assert.equal(hydrateSlimCcrStore(env1, badRows), null, `trial=${trial}: corrupted/partial ledger must degrade to null`);
        corruptionDegraded++;

        // Kstate slim split preserves field values & separates row-backed fields cleanly
        const fullState: Record<string, unknown> = {
            nextBlockId: 2 + trial,
            nudge: { pending: trial % 2 === 0 },
            tokenSnapshot: { a: trial },
            absorbed: ["b1"],
        };
        const { column, rows: stateRows } = splitKstate(["nextBlockId", "nudge", ...ROW_BACKED_KSTATE_FIELDS], fullState);
        assert.equal(column.nextBlockId, 2 + trial);
        assert.equal("tokenSnapshot" in column, false);
        assert.equal(JSON.parse(stateRows.tokenSnapshot!).a, trial);
        assert.equal(isEmptyStateValue({}), true);
        assert.equal(isEmptyStateValue([]), true);
        assert.equal(isEmptyStateValue(fullState.tokenSnapshot), false);
    }

    assert.equal(slimRoundtrips, 80);
    assert.equal(corruptionDegraded, 80);
});

test("PBT: UnifiedStore deflate/raw CAS & inline block compression round-trips exact bytes on small, >4KB & edge strings", () => {
    const rng = makePrng(0x511b0002);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-pbt-store-"));
    try {
        const store = UnifiedStore.open(path.join(dir, "index.db"));
        try {
            let smallCount = 0;
            let largeDeflateCount = 0;

            for (let trial = 0; trial < 40; trial++) {
                const isLarge = trial % 2 === 1;
                const bigFill = "Line with CJK 中文 & emoji 😀 repeated for deflate compression! ".repeat(110);
                const msgText = isLarge ? `large_${trial}\n${bigFill}\n\0tail` : `small_${trial}_😀`;
                const sumText = isLarge ? `summary_${trial}\n${bigFill}` : `sum_${trial}`;
                const sid = `pbt-store-${trial}`;
                const m1: CoreMessage = { id: `m_${trial}_1`, role: "user", contentType: "text", text: msgText };
                const m2: CoreMessage = { id: `m_${trial}_2`, role: "assistant", contentType: "text", text: `reply_${trial}` };
                const blk: CompressionBlock = {
                    blockId: "b1",
                    runId: "r1",
                    tier: 1,
                    active: true,
                    topic: `t_${trial}`,
                    summary: sumText,
                    directMessageIds: [m1.id],
                    effectiveMessageIds: [m1.id],
                    directBlockIds: [],
                    compressedTokens: 120,
                    generation: "young",
                    survivedCount: 1,
                    createdAt: 1700000000000 + trial,
                };
                const legacy: LegacySessionLike = {
                    id: sid,
                    createdAt: 1700000000000,
                    lastSeen: 1700000000000 + trial,
                    meta: {
                        id: sid,
                        protocol: "anthropic",
                        upstreamOrigin: "http://127.0.0.1:8787",
                        createdAt: 1700000000000,
                        lastSeen: 1700000000000 + trial,
                    },
                    stats: {
                        requests: 1 + Math.floor(rng() * 10),
                        compressions: 1,
                        blocksCreated: 1,
                        blocksDecompressed: 0,
                        tokensSaved: 100,
                        lastInputTokens: 500,
                        peakInputTokens: 500,
                    },
                    metadata: {},
                    state: {
                        nextBlockId: 2,
                        nextRunId: 2,
                        blocks: [blk],
                        messageRefs: { byRaw: { [m1.id]: "m00001", [m2.id]: "m00002" }, byRef: { m00001: m1.id, m00002: m2.id } },
                    },
                    blockContents: new Map(),
                    lastMessages: [m1, m2],
                    lastMessagesFolded: true,
                    pluginSnapshot: undefined,
                    contentStore: undefined,
                };

                const plan = planIngest(legacy);
                assert.equal(store.ingestSession(plan), true, `trial=${trial}: ingestSession failed`);

                const rows = {
                    session: store.getSessionRow(sid)!,
                    messages: store.getMessages(sid),
                    blocks: store.getBlocks(sid),
                    deadRefs: store.getDeadRefs(sid),
                    refs: store.getRefs(sid),
                };
                const view = loadLegacyView(rows, store.getCcrEntries(sid), store.getStateFields(sid));
                assert.equal(view.lastMessages?.[0]?.text, msgText, `trial=${trial}: message text mismatch after deflate/raw CAS roundtrip`);
                const viewBlocks = (view.state as { blocks: CompressionBlock[] }).blocks;
                assert.equal(viewBlocks[0]!.summary, sumText, `trial=${trial}: block summary mismatch after inline deflate/raw roundtrip`);
                if (isLarge) largeDeflateCount++;
                else smallCount++;
            }

            assert.equal(smallCount, 20);
            assert.equal(largeDeflateCount, 20);
        } finally {
            store.close();
        }
    } finally {
        try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
    }
});
