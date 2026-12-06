// Clean-resend fast path of `reconcileFoldCoverage`.
//
// The steady state of a long session is a verbatim resend of the previous
// history plus the newest turn. The general claim ladder still walks the whole
// wire on such a pass (positional align + resync runs + content passes), which
// measured 3.2 s of a 7.5 s local turn at 78k resent messages, while nothing
// can drift. The fast path proves that from three facts — an exact
// tail-anchored run of the stored order backbone, an unchanged set of covered
// ids absent from the wire, and a clean previous pass — and then only rolls
// the backbone forward.
//
// These tests pin the gate: a clean extension takes the resend path and
// fingerprints ONLY the appended tail, and every shape the path cannot prove
// (mutated window, changed absent set, dirty previous pass, active zombie
// streak, oversized tail, rewritten shorter wire) falls back to the ladder
// instead of being mistaken for a clean resend.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
    positionalFingerprint,
    positionalFingerprintWorkCount,
    reconcileFoldCoverage,
    resetPositionalFingerprintWork,
} from "../src/fold-reconcile.ts";
import type { CoreMessage } from "acp-kernel";
import type { Session } from "../src/session.ts";

function msg(id: string, role: string, text: string): CoreMessage {
    return { id, role, contentType: "text", text } as CoreMessage;
}

function wire(prefix: string, count: number): CoreMessage[] {
    const out: CoreMessage[] = [];
    for (let i = 0; i < count; i++) {
        out.push(msg(`${prefix}${i}`, i % 2 === 0 ? "user" : "assistant", `${prefix} text ${i}`));
    }
    return out;
}

/** A session whose fold substrate covers `coveredIds` with one active block
 *  and whose backbone/positions describe the previous wire (`order`). */
function sessionOf(opts: {
    order: CoreMessage[];
    coveredIds: string[];
    absent?: string[];
    clean?: boolean;
}): Session {
    const ids = opts.order.map((m) => m.id as string);
    const absentList = opts.absent ?? [];
    const metadata: Record<string, unknown> = {
        foldAnchorOrder: ids,
        foldPositions: { ids, canon: opts.order.map((m) => positionalFingerprint(m)) },
        foldAnchors: {},
        foldCoverageByBlock: {
            b1: {
                p: opts.coveredIds.length - absentList.length,
                r: 0,
                t: opts.coveredIds.length,
                e: 1,
                z: 0,
            },
        },
        foldCleanPass: opts.clean ?? true,
    };
    if (absentList.length > 0) metadata.foldAbsentCovered = absentList;
    return {
        id: "s1",
        state: {
            blocks: [{
                active: true,
                blockId: "b1",
                effectiveMessageIds: [...opts.coveredIds],
                directMessageIds: [...opts.coveredIds],
            }],
            messageRefs: { byRaw: {}, byRef: {} },
        },
        metadata,
    } as unknown as Session;
}

const opts = () => ({ mode: "repair" as const, sessionId: "s1", log: () => {} });

/** Fingerprints computed by one pass: the fast path hashes only the appended
 *  tail, the ladder hashes (at least) the whole alignment window. */
function fingerprintWork(run: () => void): number {
    resetPositionalFingerprintWork();
    run();
    return positionalFingerprintWorkCount();
}

describe("fold-reconcile clean-resend fast path", () => {
    test("a verbatim resend plus a new tail rolls the backbone forward", () => {
        const previous = wire("m", 12);
        const covered = ["m0", "m1", "m4"];
        const session = sessionOf({ order: previous, coveredIds: covered });
        const covBefore = session.metadata.foldCoverageByBlock;
        const extended = [...previous, ...wire("n", 2)];

        let result!: ReturnType<typeof reconcileFoldCoverage>;
        const work = fingerprintWork(() => { result = reconcileFoldCoverage(session, extended, opts()); });

        assert.equal(result.kind, "resend");
        assert.equal(work, 2, "the fast path fingerprints only the appended tail");
        assert.strictEqual(session.metadata.foldCoverageByBlock, covBefore, "the fast path leaves coverage evidence untouched");
        const positions = session.metadata.foldPositions as { ids: string[]; canon: string[] };
        assert.deepEqual(positions.ids, extended.map((m) => m.id));
        assert.equal(positions.canon.length, positions.ids.length);
        assert.deepEqual(session.metadata.foldAnchorOrder, positions.ids);
        assert.deepEqual(
            (session.state.blocks as { effectiveMessageIds: string[] }[])[0]!.effectiveMessageIds,
            covered,
            "the fast path must not touch coverage",
        );
    });

    test("an id that changes inside the window falls back to the claim ladder", () => {
        const previous = wire("m", 12);
        const session = sessionOf({ order: previous, coveredIds: ["m0", "m1", "m5"] });
        const covBefore = session.metadata.foldCoverageByBlock;
        const rewritten = [...previous];
        // Same bytes under a new id: only the general ladder can prove the
        // covered core moved to the new slot.
        rewritten[5] = msg("x5", "assistant", previous[5]!.text as string);
        rewritten.push(...wire("n", 2));

        let result!: ReturnType<typeof reconcileFoldCoverage>;
        fingerprintWork(() => { result = reconcileFoldCoverage(session, rewritten, opts()); });

        assert.equal(result.kind, "reanchored");
        assert.equal(result.claims, 1);
        assert.notStrictEqual(session.metadata.foldCoverageByBlock, covBefore, "the ladder persisted fresh coverage evidence");
    });

    test("a changed absent-set falls back to the claim ladder", () => {
        const previous = wire("m", 12);
        const session = sessionOf({ order: previous, coveredIds: ["m0", "m1", "gone"], absent: [] });
        const covBefore = session.metadata.foldCoverageByBlock;

        let result!: ReturnType<typeof reconcileFoldCoverage>;
        fingerprintWork(() => { result = reconcileFoldCoverage(session, [...previous, ...wire("n", 2)], opts()); });

        assert.notEqual(result.kind, "resend", "a newly absent covered id must not read as a clean resend");
        assert.notStrictEqual(session.metadata.foldCoverageByBlock, covBefore, "the ladder persisted fresh coverage evidence");
        assert.deepEqual(session.metadata.foldAbsentCovered, ["gone"]);
    });

    test("a dirty previous pass falls back to the claim ladder", () => {
        const previous = wire("m", 12);
        const session = sessionOf({ order: previous, coveredIds: ["m0", "m1"], clean: false });
        const covBefore = session.metadata.foldCoverageByBlock;

        fingerprintWork(() => {
            reconcileFoldCoverage(session, [...previous, ...wire("n", 2)], opts());
        });

        assert.notStrictEqual(session.metadata.foldCoverageByBlock, covBefore,
            "a pass with claims/reaps must be re-judged by the ladder, not trusted as a resend");
    });

    test("an oversized appended tail falls back to the claim ladder", () => {
        const previous = wire("m", 12);
        const session = sessionOf({ order: previous, coveredIds: ["m0", "m1"] });
        const covBefore = session.metadata.foldCoverageByBlock;
        const extended = [...previous, ...wire("n", 600)];

        let result!: ReturnType<typeof reconcileFoldCoverage>;
        const work = fingerprintWork(() => { result = reconcileFoldCoverage(session, extended, opts()); });

        assert.equal(result.kind, "resend");
        assert.ok(work >= 600, "beyond the delta cap the ladder, not the fast path, fingerprints the oversized tail");
        assert.notStrictEqual(session.metadata.foldCoverageByBlock, covBefore,
            "beyond the delta cap the ladder, not the fast path, judges the wire");
        const positions = session.metadata.foldPositions as { ids: string[] };
        assert.equal(positions.ids.length, Math.min(extended.length, 32768));
    });

    test("a rewritten shorter wire never takes the fast path", () => {
        const previous = wire("m", 12);
        const session = sessionOf({ order: previous, coveredIds: ["m0", "m1"] });
        const covBefore = session.metadata.foldCoverageByBlock;

        let result!: ReturnType<typeof reconcileFoldCoverage>;
        fingerprintWork(() => { result = reconcileFoldCoverage(session, previous.slice(0, 8), opts()); });

        assert.notEqual(result.kind, "resend", "compaction is not an extension");
        assert.strictEqual(session.metadata.foldCoverageByBlock, covBefore);
    });

    test("active zombie streak does not arm foldCleanPass so clean appends still advance z to reap", () => {
        const previous = wire("m", 14);
        previous[0] = msg("m0", "user", "uniquealpha sharedtoken payload");
        previous[1] = msg("m1", "assistant", "uniquebeta sharedtoken payload");
        previous[2] = msg("m2", "user", "uniquegamma sharedtoken payload");
        previous[13] = msg("m13", "assistant", "sharedtoken keeps word evidence alive");
        const session = sessionOf({ order: previous, coveredIds: ["m0", "m1", "m2", "m3"], clean: false });
        // Pass 1: drop m0..m2 while keeping m3 + m11; word evidence keeps m0..m2 out of absentEverywhere so z=1.
        const pass1 = previous.slice(3);
        reconcileFoldCoverage(session, pass1, opts());
        assert.equal(session.metadata.foldCleanPass, undefined, "z=1 must not mark pass clean");
        // Pass 2 & Pass 3: clean tail appends must continue through the ladder until zombie reap fires.
        const pass2 = [...pass1, ...wire("n", 2)];
        reconcileFoldCoverage(session, pass2, opts());
        assert.equal(session.metadata.foldCleanPass, undefined, "z=2 must not mark pass clean");
        const pass3 = [...pass2, ...wire("p", 2)];
        const res3 = reconcileFoldCoverage(session, pass3, opts());
        assert.equal(res3.reaped, 1, "clean appends after drift must still reach reap at pass 3");
    });

    test("real healthy two-turn session activates fast path without manual foldAbsentCovered seeding", () => {
        const turn1 = wire("m", 12);
        const session = {
            id: "s-healthy",
            state: {
                blocks: [{
                    active: true,
                    blockId: "b1",
                    effectiveMessageIds: ["m0", "m1"],
                    directMessageIds: ["m0", "m1"],
                }],
                messageRefs: { byRaw: {}, byRef: {} },
            },
            metadata: {},
        } as unknown as Session;

        const work1 = fingerprintWork(() => { reconcileFoldCoverage(session, turn1, opts()); });
        assert.ok(work1 >= turn1.length, "turn 1 runs full pass from empty metadata");
        assert.equal(session.metadata.foldAbsentCovered, undefined, "healthy pass deletes foldAbsentCovered");
        assert.equal(session.metadata.foldCleanPass, true);

        const turn2 = [...turn1, ...wire("n", 2)];
        let res2!: ReturnType<typeof reconcileFoldCoverage>;
        const work2 = fingerprintWork(() => { res2 = reconcileFoldCoverage(session, turn2, opts()); });
        assert.equal(res2.kind, "resend");
        assert.equal(work2, 2, "turn 2 must take fast path and fingerprint only the appended tail");
    });

    test("post-reconcile new fold forces one full pass to seed coverage and anchors before fast-pathing again", () => {
        const turn1 = wire("m", 12);
        const session = {
            id: "s-postfold",
            state: {
                blocks: [{
                    active: true,
                    blockId: "b1",
                    effectiveMessageIds: ["m0", "m1"],
                    directMessageIds: ["m0", "m1"],
                }],
                messageRefs: { byRaw: {}, byRef: {} },
            },
            metadata: {},
        } as unknown as Session;

        reconcileFoldCoverage(session, turn1, opts());
        assert.equal(session.metadata.foldCleanPass, true);

        // Simulate a fold committed later in Turn 1 after reconcileFoldCoverage ran.
        (session.state.blocks as unknown[]).push({
            active: true,
            blockId: "b2",
            effectiveMessageIds: ["m2", "m3"],
            directMessageIds: ["m2", "m3"],
        });

        const covBefore = session.metadata.foldCoverageByBlock;
        const turn2 = [...turn1, ...wire("n", 2)];
        reconcileFoldCoverage(session, turn2, opts());
        assert.notStrictEqual(session.metadata.foldCoverageByBlock, covBefore, "post-reconcile new fold must run full pass instead of fast-pathing");
        const cov2 = session.metadata.foldCoverageByBlock as Record<string, { e?: number; t?: number }>;
        assert.equal(cov2.b2?.e, 1, "full pass seeded b2 verified substrate flag e=1");
        const anchors = session.metadata.foldAnchors as Record<string, unknown>;
        assert.ok(anchors.m2 !== undefined && anchors.m3 !== undefined, "full pass seeded foldAnchors for b2");

        const turn3 = [...turn2, ...wire("p", 2)];
        let res3!: ReturnType<typeof reconcileFoldCoverage>;
        const work3 = fingerprintWork(() => { res3 = reconcileFoldCoverage(session, turn3, opts()); });
        assert.equal(res3.kind, "resend");
        assert.equal(work3, 2, "turn 3 resumes fast path after b2 was seeded");
    });

    test("repeated fast-resend keeps early covered ids in backbone so later drift can still reanchor", () => {
        const turn1 = wire("m", 12);
        const session = {
            id: "s-keep-early",
            state: {
                blocks: [{
                    active: true,
                    blockId: "b1",
                    effectiveMessageIds: ["m0", "m1"],
                    directMessageIds: ["m0", "m1"],
                }],
                messageRefs: { byRaw: {}, byRef: {} },
            },
            metadata: {},
        } as unknown as Session;

        reconcileFoldCoverage(session, turn1, opts());
        let current = turn1;
        for (let r = 0; r < 6; r++) {
            current = [...current, ...wire(`r${r}_`, 3)];
            const res = reconcileFoldCoverage(session, current, opts());
            assert.equal(res.kind, "resend");
            const pos = session.metadata.foldPositions as { ids: string[] };
            assert.equal(pos.ids[0], "m0", `pass ${r} must keep early m0 in backbone`);
        }

        // Now rewrite m0 under a new id with the same content: ladder must reanchor it
        const mutated = [...current];
        mutated[0] = msg("m0-rekeyed", "user", current[0]!.text as string);
        const reanchored = reconcileFoldCoverage(session, mutated, opts());
        assert.equal(reanchored.kind, "reanchored");
        assert.equal(reanchored.claims, 1);
    });

    test("#6916 covered tool-result whose toolCallId changed falls back to claim ladder instead of fast-resend", () => {
        const turn1: CoreMessage[] = [
            msg("u0", "user", "run read"),
            {
                id: "tr-shared",
                role: "tool",
                contentType: "tool-result",
                toolName: "read_file",
                toolCallId: "tc-original",
                text: "file body payload",
            } as CoreMessage,
            ...wire("m", 10),
        ];
        const session = {
            id: "s-6916-fast",
            state: {
                blocks: [{
                    active: true,
                    blockId: "b1",
                    effectiveMessageIds: ["u0", "tr-shared"],
                    directMessageIds: ["u0", "tr-shared"],
                }],
                messageRefs: { byRaw: {}, byRef: {} },
            },
            metadata: {},
        } as unknown as Session;

        reconcileFoldCoverage(session, turn1, opts());
        assert.equal(session.metadata.foldCleanPass, true);

        // Wire still carries id "tr-shared" at slot 1, but its toolCallId changed to "tc-displaced"
        const covBefore = session.metadata.foldCoverageByBlock;
        const turn2: CoreMessage[] = [
            turn1[0]!,
            {
                ...(turn1[1]!),
                toolCallId: "tc-displaced",
            } as CoreMessage,
            ...turn1.slice(2),
            ...wire("n", 2),
        ];
        const res = reconcileFoldCoverage(session, turn2, opts());
        assert.notEqual(res.kind, "resend", "displaced toolCallId must bypass fast-resend");
        assert.notStrictEqual(session.metadata.foldCoverageByBlock, covBefore, "fell back to claim ladder");
    });
});
