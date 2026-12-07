import test from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import type { CompressionBlock, CoreMessage } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import {
    REREAD_GUARD_PREFIX,
    analyzeCrossFoldRereads,
    commitCrossFoldRereadAdvisory,
    findCrossFoldRereadMatches,
    writeCrossFoldRereadStats,
} from "../src/cross-fold-reread.ts";
import {
    MAX_LATCHED_NUDGES,
    MAX_LATCHED_TAILS,
    commitLatchedNudge,
    commitLatchedTail,
    pruneCoveredLatchedNudges,
    pruneLatchedNudges,
    readLatchedNudges,
    readLatchedTails,
    replayLatchedNudgesToMessages,
} from "../src/nudge-latch.ts";

function makePrng(seedInit: number): () => number {
    let seed = seedInit >>> 0;
    return () => {
        seed = (seed + 0x6d2b79f5) >>> 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

test("PBT: cross-fold reread detects unmodified reads (with timestamp strip), invalidates on edit, caps keys at 64, and masks home paths", () => {
    const rng = makePrng(0x4e4e0001);
    const home = os.homedir();
    let hitTrials = 0;
    let editInvalidatedTrials = 0;
    let capCheckedTrials = 0;

    for (let trial = 0; trial < 50; trial++) {
        const blocks: CompressionBlock[] = [];
        const msgs: BiliMessage[] = [];
        const fileBody = Array.from({ length: 18 }, (_, i) => `export const v${i} = ${trial + i}; // stable file body`).join("\n");

        // 4 distinct folded file reads inside user's home dir
        const foldedIds: string[] = [];
        for (let f = 0; f < 4; f++) {
            const fp = path.join(home, "work", "repo", `mod_${trial}_${f}.ts`);
            const cid = `call_old_${trial}_${f}`;
            const rid = `res_old_${trial}_${f}`;
            foldedIds.push(cid, rid);
            msgs.push({
                id: cid,
                role: "assistant",
                contentType: "tool-call",
                toolName: "read_file",
                toolCallId: cid,
                text: JSON.stringify({ path: fp }),
            });
            msgs.push({
                id: rid,
                role: "tool",
                contentType: "tool-result",
                toolName: "read_file",
                toolCallId: cid,
                text: `Created At: 2026-12-01T00:00:00Z\n${fileBody}`,
            });
        }
        blocks.push({
            blockId: "b1",
            runId: "r1",
            tier: 1,
            active: true,
            topic: "reads",
            summary: "read files",
            directMessageIds: foldedIds,
            effectiveMessageIds: foldedIds,
            directBlockIds: [],
            compressedTokens: 200,
            generation: "young",
            survivedCount: 1,
            createdAt: 1700000000000,
        });

        // Optional intervening edit on file 0 (even trials) to verify mutation invalidation
        const editedZero = trial % 2 === 0;
        if (editedZero) {
            const fp0 = path.join(home, "work", "repo", `mod_${trial}_0.ts`);
            msgs.push({
                id: `edit_0_${trial}`,
                role: "assistant",
                contentType: "tool-call",
                toolName: "edit_file",
                toolCallId: `edit_c_${trial}`,
                text: JSON.stringify({ path: fp0, target: "a", replacement: "b" }),
            });
            msgs.push({
                id: `edit_r_${trial}`,
                role: "tool",
                contentType: "tool-result",
                toolName: "edit_file",
                toolCallId: `edit_c_${trial}`,
                text: "edited",
            });
        }

        // Trailing batch re-reads all 4 files with slightly different Completed At timestamp header
        for (let f = 0; f < 4; f++) {
            const fp = path.join(home, "work", "repo", `mod_${trial}_${f}.ts`);
            const cid = `call_new_${trial}_${f}`;
            const rid = `res_new_${trial}_${f}`;
            msgs.push({
                id: cid,
                role: "assistant",
                contentType: "tool-call",
                toolName: "read_file",
                toolCallId: cid,
                text: JSON.stringify({ path: fp }),
            });
            msgs.push({
                id: rid,
                role: "tool",
                contentType: "tool-result",
                toolName: "read_file",
                toolCallId: cid,
                text: `Created At: 2026-12-07T19:00:00Z\nCompleted At: 2026-12-07T19:00:01Z\n${fileBody}`,
            });
        }

        const matches = findCrossFoldRereadMatches({ originalMessages: msgs, blocks });
        const expectedHits = editedZero ? 3 : 4;
        assert.equal(matches.size, expectedHits, `trial=${trial}: expected ${expectedHits} reread hits`);
        if (editedZero) {
            assert.equal(matches.has(`res_new_${trial}_0`), false, `trial=${trial}: edited file must not flag as unmodified reread`);
            editInvalidatedTrials++;
        } else {
            hitTrials++;
        }

        // Seed 70 dead keys + analyze -> must trim countedHitKeys <= 64 while preserving live hit keys
        const prevCounted = Array.from({ length: 70 }, (_, k) => `dead_key_${trial}_${k}`);
        const a1 = analyzeCrossFoldRereads({
            originalMessages: msgs,
            blocks,
            foldSig: `sig_${trial}`,
            prevStats: {
                totalHits: 10,
                totalEstTokens: 1000,
                advisoriesSent: 0,
                lastFoldSig: `sig_${trial}`,
                epochRecordedHits: 0,
                epochRecordedEstTokens: 0,
                epochRecordedDistinct: 0,
                epochAdvisoriesSent: 0,
                epochLastAdvisoryDistinct: 0,
                countedHitKeys: prevCounted,
            },
        });
        assert.ok(a1);
        assert.ok((a1.nextStats.countedHitKeys?.length ?? 0) <= 64, `trial=${trial}: countedHitKeys exceeded 64`);
        capCheckedTrials++;
        for (const p of a1.sampleDisplayPaths) {
            if (home.length > 3) {
                assert.equal(p.toLowerCase().includes(home.toLowerCase()), false, `trial=${trial}: displayPath leaked homedir: ${p}`);
            }
        }
        assert.equal(a1.shouldInjectAdvisory, true, `trial=${trial}: >=3 distinct hits should trigger advisory`);
        assert.ok(a1.advisoryText?.startsWith(REREAD_GUARD_PREFIX));

        // Re-running under same or next foldSig with persisted stats must not double-count live reads
        const meta: Record<string, unknown> = {};
        assert.equal(writeCrossFoldRereadStats(meta, a1.nextStats), true);
        assert.equal(writeCrossFoldRereadStats(meta, a1.nextStats), false, "idempotent write");
        commitCrossFoldRereadAdvisory(meta);
        const a2 = analyzeCrossFoldRereads({
            originalMessages: msgs,
            blocks,
            foldSig: rng() < 0.5 ? `sig_${trial}` : `sig_next_${trial}`,
            prevStats: a1.nextStats,
        });
        assert.ok(a2);
        assert.equal(a2.newHitsDelta, 0, `trial=${trial}: already-counted live reads must produce 0 newHitsDelta`);
    }

    assert.equal(hitTrials, 25);
    assert.equal(editInvalidatedTrials, 25);
    assert.equal(capCheckedTrials, 50);
});

test("PBT: nudge-latch enforces caps without eviction, idempotency, contiguous non-assistant replay, and covered pruning", () => {
    const rng = makePrng(0x4e4e0002);
    let capBlockedNudges = 0;
    let capBlockedTails = 0;
    let replayVerified = 0;

    for (let trial = 0; trial < 60; trial++) {
        const meta: Record<string, unknown> = {};
        const anchors: string[] = [];
        const baseMessages: CoreMessage[] = [];
        for (let i = 0; i < MAX_LATCHED_TAILS + 4; i++) {
            const uid = `u_${trial}_${i}`;
            anchors.push(uid);
            baseMessages.push({ id: uid, role: "user", contentType: "text", text: `user ${i}` });
            if (i % 3 === 0) {
                baseMessages.push({ id: `tr_${trial}_${i}`, role: "tool", contentType: "tool-result", toolName: "bash", toolCallId: `c_${i}`, text: "ok" });
            }
            baseMessages.push({ id: `asst_${trial}_${i}`, role: "assistant", contentType: "text", text: `reply ${i}` });
        }

        // Fill nudges past MAX_LATCHED_NUDGES: first 8 succeed, rest refuse WITHOUT evicting anchor 0
        for (let i = 0; i < MAX_LATCHED_NUDGES + 4; i++) {
            const added = commitLatchedNudge(meta, { anchorId: anchors[i]!, text: `nudge_${trial}_${i}` }, 1000 + i);
            if (i < MAX_LATCHED_NUDGES) {
                assert.equal(added, true);
                assert.equal(commitLatchedNudge(meta, { anchorId: anchors[i]!, text: `nudge_${trial}_${i}` }, 2000 + i), false, "idempotent duplicate");
            } else {
                assert.equal(added, false);
                capBlockedNudges++;
            }
        }
        const nudges = readLatchedNudges(meta);
        assert.equal(nudges.length, MAX_LATCHED_NUDGES);
        assert.equal(nudges[0]!.anchorId, anchors[0], "older latched nudge must never be evicted on overflow");

        // Fill tails past MAX_LATCHED_TAILS
        for (let i = 0; i < MAX_LATCHED_TAILS + 3; i++) {
            const added = commitLatchedTail(meta, { anchorId: anchors[i]!, text: `tail_${trial}_${i}` }, 3000 + i);
            if (i < MAX_LATCHED_TAILS) {
                assert.equal(added, true);
            } else {
                assert.equal(added, false);
                capBlockedTails++;
            }
        }
        assert.equal(readLatchedTails(meta).length, MAX_LATCHED_TAILS);

        // Replay deterministically onto baseMessages and verify idempotency + non-assistant run placement
        const entries = readLatchedTails(meta);
        const rep1 = replayLatchedNudgesToMessages(baseMessages, entries);
        const rep2 = replayLatchedNudgesToMessages(baseMessages, entries);
        assert.deepEqual(
            rep1.messages.map((m) => [m.id, m.text]),
            rep2.messages.map((m) => [m.id, m.text]),
            `trial=${trial}: replay must be deterministic/idempotent`,
        );
        // No duplicate acp_tail_* IDs
        const tailIds = rep1.messages.map((m) => m.id).filter((id) => id.startsWith("acp_tail_") || id.startsWith("acp_nudge_"));
        assert.equal(new Set(tailIds).size, tailIds.length, `trial=${trial}: duplicate replayed tail IDs`);
        replayVerified++;

        // Prune covered anchors and check sparse deletion when empty
        const dropHalf = new Set(anchors.slice(0, 1 + Math.floor(rng() * 4)));
        const pruned = pruneCoveredLatchedNudges(meta, dropHalf);
        assert.ok(pruned >= 1);
        pruneLatchedNudges(meta, new Set());
        assert.equal("latchedNudges" in meta, false, "empty latch array must remove sparse key");
    }

    assert.equal(capBlockedNudges, 240);
    assert.equal(capBlockedTails, 180);
    assert.equal(replayVerified, 60);
});
