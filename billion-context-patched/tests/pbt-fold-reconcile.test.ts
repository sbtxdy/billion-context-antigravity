import test from "node:test";
import assert from "node:assert/strict";
import {
    positionalFingerprint,
    reconcileFoldCoverage,
} from "../src/fold-reconcile.ts";
import type { CoreMessage } from "acp-kernel";
import type { Session } from "../src/session.ts";

function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function makeWireMessage(idx: number, seedTag: number, rng: () => number): CoreMessage {
    const pick = idx % 4;
    if (pick === 0) {
        return {
            id: `msg_${seedTag}_${idx}`,
            role: "user",
            contentType: "text",
            text: `user message ${idx} topic=${Math.floor(rng() * 100)} extra content padding`,
        } as CoreMessage;
    }
    if (pick === 1) {
        return {
            id: `msg_${seedTag}_${idx}`,
            role: "assistant",
            contentType: "tool-call",
            toolName: "read_file",
            toolCallId: `call_${seedTag}_${idx}`,
            text: JSON.stringify({ path: `src/mod_${idx}.ts`, start: 1, end: 80 }),
        } as CoreMessage;
    }
    if (pick === 2) {
        return {
            id: `msg_${seedTag}_${idx}`,
            role: "tool",
            contentType: "tool-result",
            toolName: "read_file",
            toolCallId: `call_${seedTag}_${idx - 1}`,
            text: `result body ${idx}: line 1..80 content=${Math.floor(rng() * 1000)}`,
        } as CoreMessage;
    }
    return {
        id: `msg_${seedTag}_${idx}`,
        role: "assistant",
        contentType: "text",
        text: `assistant summary ${idx} response ${Math.floor(rng() * 100)}`,
    } as CoreMessage;
}

function buildReconcileSession(opts: {
    previous: CoreMessage[];
    blocks: Array<{ blockId: string; effectiveMessageIds: string[]; directMessageIds: string[] }>;
    absent?: string[];
    clean: boolean;
}): Session {
    const ids = opts.previous.map((m) => m.id);
    const foldCoverageByBlock: Record<string, { p: number; r: number; t: number; e: number; z: number }> = {};
    for (const b of opts.blocks) {
        foldCoverageByBlock[b.blockId] = {
            p: b.effectiveMessageIds.length,
            r: 0,
            t: b.effectiveMessageIds.length,
            e: 1,
            z: 0,
        };
    }
    const metadata: Record<string, unknown> = {
        foldAnchorOrder: ids,
        foldPositions: { ids, canon: opts.previous.map((m) => positionalFingerprint(m)) },
        foldAnchors: {},
        foldCoverageByBlock,
        foldCleanPass: opts.clean,
    };
    if (opts.absent && opts.absent.length > 0) metadata.foldAbsentCovered = opts.absent;
    return {
        id: "pbt-s1",
        state: {
            blocks: opts.blocks.map((b) => ({
                active: true,
                blockId: b.blockId,
                effectiveMessageIds: [...b.effectiveMessageIds],
                directMessageIds: [...b.directMessageIds],
            })),
            messageRefs: { byRaw: {}, byRef: {} },
        },
        metadata,
    } as unknown as Session;
}

test("PBT: fold-reconcile invariants (no duplicate coverage IDs, fixed-point idempotency, user-edit honesty, fast vs full ladder agreement)", () => {
    const SEED = 0x51a7b309;
    const rng = mulberry32(SEED);
    const CASES = 60;

    for (let c = 0; c < CASES; c++) {
        const len = 10 + Math.floor(rng() * 16);
        const previous: CoreMessage[] = [];
        for (let i = 0; i < len; i++) previous.push(makeWireMessage(i, c, rng));

        // Partition earlier messages into 1-2 active blocks
        const split = 3 + Math.floor(rng() * Math.max(2, len - 6));
        const b1Ids = previous.slice(0, split).map((m) => m.id);
        const blocks = [{ blockId: "b1", effectiveMessageIds: b1Ids, directMessageIds: b1Ids }];

        // Mutate inbound messages with deterministic combinations of append, id-rewrite, toolCallId drift, delete
        const current = previous.map((m) => ({ ...m }));
        const scenario = c % 4;
        if (scenario === 0) {
            // Pure verbatim append (eligible for fast resend)
            const tailLen = 1 + Math.floor(rng() * 3);
            for (let k = 0; k < tailLen; k++) {
                current.push(makeWireMessage(len + k, c, rng));
            }
        } else if (scenario === 1) {
            // Re-mint a message id inside block without changing content
            const pickIdx = Math.floor(rng() * split);
            current[pickIdx] = { ...current[pickIdx]!, id: `rewritten_${c}_${pickIdx}` };
            current.push(makeWireMessage(len, c, rng));
        } else if (scenario === 2) {
            // Drift a toolCallId on an assistant/tool pair inside block
            const toolIdx = current.findIndex((m, i) => i < split && m.toolCallId);
            if (toolIdx >= 0) {
                current[toolIdx] = { ...current[toolIdx]!, id: `drifted_${c}_${toolIdx}`, toolCallId: `new_call_${c}` };
            }
            current.push(makeWireMessage(len, c, rng));
        } else {
            // Delete one message from middle of block + append
            const delIdx = Math.floor(rng() * split);
            current.splice(delIdx, 1);
            current.push(makeWireMessage(len, c, rng));
        }

        // Differential test: clean=true (fast path eligible) vs clean=false (forced full ladder)
        const sessFast = buildReconcileSession({ previous, blocks, clean: true });
        const sessFull = buildReconcileSession({ previous, blocks, clean: false });

        const resFast = reconcileFoldCoverage(sessFast, current, { mode: "repair", sessionId: `pbt-fast-${c}` });
        const resFull = reconcileFoldCoverage(sessFull, current, { mode: "repair", sessionId: `pbt-full-${c}` });

        const covFast = (sessFast.state.blocks[0] as { effectiveMessageIds: string[] }).effectiveMessageIds;
        const covFull = (sessFull.state.blocks[0] as { effectiveMessageIds: string[] }).effectiveMessageIds;

        // Invariant 1: No duplicate IDs in effectiveMessageIds or directMessageIds
        assert.equal(new Set(covFast).size, covFast.length, `seed=${SEED} case=${c}: duplicate effectiveMessageIds (fast)`);
        assert.equal(new Set(covFull).size, covFull.length, `seed=${SEED} case=${c}: duplicate effectiveMessageIds (full)`);
        const dirFast = (sessFast.state.blocks[0] as { directMessageIds: string[] }).directMessageIds;
        assert.equal(new Set(dirFast).size, dirFast.length, `seed=${SEED} case=${c}: duplicate directMessageIds (fast)`);

        // Invariant 2: Differential agreement on clean-resend vs full-ladder when pure append
        if (scenario === 0) {
            assert.equal(resFast.kind, "resend", `seed=${SEED} case=${c}: expected fast resend`);
            assert.deepEqual([...covFast].sort(), [...covFull].sort(), `seed=${SEED} case=${c}: fast vs full coverage divergence`);
        }

        // Invariant 3: Fixed-point idempotency on immediate second pass with same wire
        const secondPass = reconcileFoldCoverage(sessFast, current, { mode: "repair", sessionId: `pbt-fast-${c}` });
        assert.equal(secondPass.claims, 0, `seed=${SEED} case=${c}: second pass must claim nothing`);
        if (scenario !== 3) {
            assert.equal(secondPass.unmatched, 0, `seed=${SEED} case=${c}: second pass must have 0 unmatched`);
        }
        const covAfterSecond = (sessFast.state.blocks[0] as { effectiveMessageIds: string[] }).effectiveMessageIds;
        assert.deepEqual(covAfterSecond, covFast, `seed=${SEED} case=${c}: coverage changed on steady-state second pass`);

        // Invariant 4: User-message edit honesty — editing a covered user message's text under a NEW id
        // (even changing a single critical token) must NOT be silently claimed under that new user text
        const userIdx = current.findIndex((m) => m.role === "user" && covFast.includes(m.id));
        if (userIdx >= 0) {
            const mutatedWire = current.map((m) => ({ ...m }));
            const orig = mutatedWire[userIdx]!;
            mutatedWire[userIdx] = {
                ...orig,
                id: `edited_user_${c}`,
                text: `${orig.text ?? ""} CRITICAL_NEW_USER_DIRECTIVE_${c}`,
            };
            const sessEdit = buildReconcileSession({
                previous: current,
                blocks: [{ blockId: "b1", effectiveMessageIds: covFast, directMessageIds: dirFast }],
                clean: false,
            });
            reconcileFoldCoverage(sessEdit, mutatedWire, { mode: "repair", sessionId: `pbt-edit-${c}` });
            const covEdit = (sessEdit.state.blocks[0] as { effectiveMessageIds: string[] }).effectiveMessageIds;
            assert.equal(
                covEdit.includes(`edited_user_${c}`),
                false,
                `seed=${SEED} case=${c}: edited user message text must never be swallowed by fuzzy claim`,
            );
        }
    }
});
