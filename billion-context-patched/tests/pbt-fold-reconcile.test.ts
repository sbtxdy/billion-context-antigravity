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

test("superseded command originals survive replay, re-anchor and ranged decompress", async () => {
    const { createCore, defaultConfig, createContentStore } = await import("acp-kernel");
    const { applyBatchPrunePass, createBatchPruneLedger, replayBatchPruneCommitted } = await import("../src/batch-prune.ts");
    const { createSession } = await import("../src/session.ts");
    const { resolveDecompress } = await import("../src/decompress-shared.ts");
    const { storeEffectiveCcr } = await import("../src/ccr-store.ts");
    const pick = mulberry32(84724);
    for (let trial = 0; trial < 18; trial++) {
        const core = createCore();
        const session = createSession("projected-command-" + trial);
        const config = defaultConfig(200_000, { ccr: { enabled: true, minToolTokens: 12000, toolName: "acp_retrieve", excludeTools: [], maxHeadChars: 96 }, preserveRecentMessages: 1, preserveRecentTokens: 0 });
        storeEffectiveCcr(session, { enabled: true });
        const output = ("output " + trial + " ").repeat(80 + Math.floor(pick() * 40));
        const extra = "part-only evidence " + trial;
        const raw = [
            { id: "u", role: "user", contentType: "text", text: "inspect workspace" },
            ...["one", "two"].flatMap(cid => [
                { id: cid + "-call", role: "assistant", contentType: "tool-call", toolCallId: cid, toolName: "run_command", text: JSON.stringify({ CommandLine: "git status", Cwd: "/workspace" }) },
                { id: cid, role: "tool", contentType: "tool-result", toolCallId: cid, toolName: "run_command", text: output,
                    rawGoogleParts: [{ functionResponse: { name: "run_command", response: { output }, parts: [{ text: extra }] } }] },
            ]),
            ...Array.from({ length: 8 + Math.floor(pick() * 4) }, (_, i) => ({
                id: "tail-" + i, role: i % 2 ? "assistant" : "user", contentType: "text", text: "next turn " + i,
            })),
        ] as import("acp-kernel/wire").BiliMessage[];
        session.state = core.processTurn({ messages: raw, config, state: session.state, tokenCount: 2000 }).state;
        const refByRawId = session.state.messageRefs.byRaw;
        const ref = refByRawId.one!;
        const pass = applyBatchPrunePass(raw, {
            config: { enabled: true, dedupCommands: true, preserveRecentMessages: 1, snipKeepRecentMessages: 1, minSavingsTokens: 1 },
            ledger: createBatchPruneLedger(), foldJustCommitted: true, refByRawId, contentStore: createContentStore(),
        });
        assert.equal(pass.committedNow, 1);
        session.contentStore = pass.contentStore!;
        const stub = pass.messages[2].text;
        assert.match(stub!, /archived at #m/);
        const replayedTurn = core.processTurn({ messages: pass.messages, state: session.state, config,
            contentStore: session.contentStore, tokenCount: 2000, renderTags: "none" });
        assert.equal(replayedTurn.messages.find(m => m.id === "one")?.text, stub);
        const blocks = [{ blockId: "b1", effectiveMessageIds: raw.slice(0, 3).map(m => m.id), directMessageIds: raw.slice(0, 3).map(m => m.id) }];
        const anchored = buildReconcileSession({ previous: raw, blocks, clean: false });
        Object.assign(session.metadata, anchored.metadata);
        session.state.blocks = anchored.state.blocks;
        session.state.blocks[0].startRef = refByRawId.u;
        session.state.blocks[0].endRef = ref;
        const wire = raw.map(m => m.id === "one" ? { ...m, id: "reanchored-" + trial } : m);
        assert.equal(reconcileFoldCoverage(session, wire, { mode: "repair" }).claims, 1);
        const newId = wire[2].id;
        assert.equal(pass.contentStore!.byRef[ref].rawId, "one", "the prior snapshot retains its original owner");
        assert.equal(session.state.messageRefs.byRef[ref], newId);
        assert.equal(session.contentStore.byRef[ref].rawId, newId);
        const replay = replayBatchPruneCommitted(wire, trial % 2 ? pass.ledger : createBatchPruneLedger(), {
            refByRawId: session.state.messageRefs.byRaw, contentStore: session.contentStore,
        });
        assert.equal(replay.messages[2].text, stub);
        assert.ok(!JSON.stringify(replay.messages[2]).includes(extra));
        const result = resolveDecompress({ blockId: "b1", startId: ref, endId: ref }, { core, config, session, messages: replay.messages, log: () => {} });
        assert.equal(result.outcome, "success");
        const restored = session.pendingRetrievals.at(-1)!.injection!.text!;
        assert.ok(restored.includes(output) && restored.includes(extra));
    }
});

test("PBT: fold-reconcile invariants (no duplicate coverage IDs, fixed-point idempotency, user-edit honesty, fast vs full ladder agreement)", () => {
    const SEED = 0x51a7b309;
    const rng = mulberry32(SEED);
    const CASES = 60;
    let toolDrifts = 0;
    let checkedEdits = 0;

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
                toolDrifts++;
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
            checkedEdits++;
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
    assert.ok(toolDrifts > 0);
    assert.ok(checkedEdits > 0);
});
