// #4731 regression: #3307 P2-A's wire fold attribution (the xMeasured block in
// recordCacheSample) read this request's pending body/inbound pair from
// session.transient — but since #4430 the relay lane keeps that pending
// evidence in the withCacheCapture ALS capture (session.transient.sentBody is
// never written there), so the block could never fire on exactly its target
// lane. The pair now comes from pendingEvidencePair (capture first, transient
// fallback) and BOTH sides from ONE source: a mixed read can pair an old body
// with new usage and mis-attribute a fold. These pin the fix on the relay
// lane, the #3023 inbound guard with capture-held evidence, the no-mis-pair
// negative (stale transient body + capture settle → no block), and the
// byte-identical loop-lane fallback.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { CoreMessage } from "acp-kernel";
import { getCacheLedger, noteForwardedBody, noteInboundMessages, pendingEvidencePair, settleUsageReport, withCacheCapture } from "../src/cache-ledger.ts";
import type { Session } from "../src/session.ts";

let seq = 0;
function makeSession(): Session {
    seq += 1;
    return {
        id: `capture4731-${seq}`,
        metadata: {},
        stats: {},
        state: { blocks: [], messageRefs: { byRaw: {}, byRef: {} }, tokenSnapshot: {} },
    } as unknown as Session;
}

const body = (msgs: string[]): string => JSON.stringify({ model: "m", messages: msgs.map((c) => ({ role: "user", content: c })) });
const digest = (b: string): string => createHash("sha256").update(b).digest("hex");
const inbound = (texts: string[]): CoreMessage[] => texts.map((t) => ({ role: "user", content: t })) as unknown as CoreMessage[];
// Anchor in the past relative to the live clock: settleUsageReport stamps each
// sample with Date.now(), so a pushed fold's createdAt must precede it to stay
// inside the pending window.
const T0 = Date.now() - 3_600_000;

function settle(session: Session, input: number, cached: number): void {
    settleUsageReport(session, { total: input, reportedCached: cached, output: 0, protocol: "openai", upstream: "http://u" });
}

// Snapshot whose pre-fold prefix sums to 49*6000 = 294000 tokens — larger than
// any billed input below, so the UNcorrected firstFoldStartTokens zeroes
// structuralExcess exactly like the production stateless-resend case (#3307).
function makeInflated(): Session {
    const s = makeSession();
    const st = s.state as unknown as { tokenSnapshot: Record<string, number>; messageRefs: { byRef: Record<string, string> } };
    for (let i = 1; i <= 49; i++) {
        const r = `m${String(i).padStart(5, "0")}`;
        st.tokenSnapshot[r] = 6000;
        st.messageRefs.byRef[r] = `raw_${i}`;
    }
    return s;
}

// startRef m00050 -> prefixTokensBeforeRef sums m00001..m00049 = 294000.
function pushFold(s: Session): void {
    const st = s.state as unknown as { blocks: Array<Record<string, unknown>> };
    st.blocks.push({ blockId: "b1", createdAt: T0 + 500, compressedTokens: 30_000, summary: "x".repeat(200), startRef: "m00050" });
}

test("#4731: relay-lane evidence held only in the ALS capture fires the wire fold attribution", async () => {
    const s = makeInflated();
    await withCacheCapture(s, async () => {
        noteForwardedBody(s, body(["a", "b", "c", "d"]));
        settle(s, 100_000, 99_000);
    });
    pushFold(s);
    // Next turn on the SAME lane shape as relay.ts forward(): the send evidence
    // lives in a fresh capture; session.transient.sentBody stays undefined.
    await withCacheCapture(s, async () => {
        noteForwardedBody(s, body(["a", "SUMMARY", "c", "d"]));
        settle(s, 100_000, 30_000);
    });
    assert.equal(s.transient?.sentBody, undefined, "sanity: on the relay lane the pending body never lands in transient");
    const line = getCacheLedger(s).lines.at(-1)!;
    assert.ok(line.foldSeq !== null, "the fold's re-pay must be attributed from the CAPTURED body pair (pre-fix curB read transient and never fired)");
    assert.ok((line.cr ?? 0) > 0, "compRepay booked to the fold");
    assert.notEqual(line.seam, 1, "an attributed fold must not flag as an unexplained seam");
});

test("#4731: the #3023 client-rewrite guard still works with the pair held in the capture", async () => {
    const s = makeInflated();
    await withCacheCapture(s, async () => {
        noteForwardedBody(s, body(["a", "b", "c"]));
        noteInboundMessages(s, inbound(["a", "b", "c"]));
        settle(s, 100_000, 99_000);
    });
    pushFold(s);
    // Outbound mid-break AND inbound mid-rewrite (index 1 changed) — host churn,
    // not bili. With a mixed read (curIn from the empty transient slot) the
    // clientBreak gate would be blind and the fold wrongly credited.
    await withCacheCapture(s, async () => {
        noteForwardedBody(s, body(["a", "X2", "c"]));
        noteInboundMessages(s, inbound(["a", "CHANGED", "c"]));
        settle(s, 100_000, 30_000);
    });
    const led = getCacheLedger(s);
    const line = led.lines.at(-1)!;
    assert.equal(line.foldSeq, null, "client rewrite must not be credited to the fold");
    assert.equal(line.prov, "client", "classified client-side via the CAPTURED inbound pair (#3023)");
    assert.equal(led.agg.clientInserts, 1);
});

test("#4731: a stale transient body is not mis-paired with a capture's usage (old body + new usage → no block)", async () => {
    const s = makeInflated();
    // Baseline settle on the loop lane (no capture): transient slot in use.
    noteForwardedBody(s, body(["a", "b", "c", "d"]));
    settle(s, 100_000, 99_000);
    pushFold(s);
    // A loop-lane send that never settles leaves its mid-break body pending in
    // transient — reading THAT side while the usage belongs to a capture round
    // is exactly the mis-pair the same-source accessor forbids.
    noteForwardedBody(s, body(["a", "STALE", "c", "d"]));
    await withCacheCapture(s, async () => {
        // Capture holds NO send evidence (usage settled without a new send).
        settle(s, 100_000, 30_000);
    });
    const line = getCacheLedger(s).lines.at(-1)!;
    assert.equal(line.foldSeq, null, "no body evidence in the capture → the block must not fire off the stale transient body");
    assert.equal(line.cr, 0);
});

test("#4731: loop-lane fallback stays byte-identical (transient-held pair still fires)", () => {
    const s = makeInflated();
    noteForwardedBody(s, body(["a", "b", "c", "d"]));
    settle(s, 100_000, 99_000);
    pushFold(s);
    noteForwardedBody(s, body(["a", "SUMMARY", "c", "d"]));
    settle(s, 100_000, 30_000);
    const line = getCacheLedger(s).lines.at(-1)!;
    assert.ok(line.foldSeq !== null, "outside any capture the pair falls back to transient and fires as before (#3307)");
});

test("#4731: pendingEvidencePair returns both sides from ONE source", async () => {
    const s = makeSession();
    // Stale pending pair from a loop-lane round that never settled.
    noteForwardedBody(s, body(["stale"]));
    noteInboundMessages(s, inbound(["stale"]));
    await withCacheCapture(s, async () => {
        noteForwardedBody(s, body(["fresh"]));
        const pair = pendingEvidencePair(s);
        assert.equal(pair.sentBody?.digest, digest(body(["fresh"])), "body side from the capture");
        assert.equal(pair.inBody, undefined, "inbound side from the SAME capture — the stale transient inBody must not leak in");
    });
    // Outside any capture the pair falls back to transient TOGETHER.
    const pair = pendingEvidencePair(s);
    assert.equal(pair.sentBody?.digest, digest(body(["stale"])));
    assert.equal(pair.inBody?.msgs, 1);
});

function googleWire(texts: string[], system = "stable", requestId = "fixed") {
    return { requestId, request: { systemInstruction: { parts: [{ text: system }] },
        contents: texts.map(text => ({ role: "user", parts: [{ text }] })) } };
}

function sendGoogle(s: Session, wire: ReturnType<typeof googleWire>, source?: string[], parsed = true) {
    noteForwardedBody(s, JSON.stringify(wire), wire.request.contents.length, undefined, undefined, parsed ? wire : undefined);
    if (source) noteInboundMessages(s, inbound(source));
}

test("wire fold attribution uses complete UTF-8 evidence beyond 512 KiB on the relay lane", async () => {
    const s = makeInflated();
    const source = ["前缀".repeat(100_000), "old", "后文".repeat(50_000)];
    const next = googleWire([source[0]!, "summary", source[2]!]);
    await withCacheCapture(s, async () => {
        sendGoogle(s, googleWire(source), source);
        settle(s, 100_000, 99_000);
    });
    pushFold(s);
    await withCacheCapture(s, async () => {
        sendGoogle(s, next, [...source, "new"]);
        settle(s, 100_000, 30_000);
    });
    const line = getCacheLedger(s).lines.at(-1)!;
    const bytes = Buffer.from(JSON.stringify(next));
    const offset = bytes.indexOf("summary");
    assert.ok(offset > 512 * 1024);
    assert.equal(line.bl, offset);
    assert.equal(line.cr, 100_000 - Math.round(100_000 * (offset / bytes.length)));
    assert.equal(line.foldSeq, 1);
    assert.equal(line.nc + line.cr + line.tr, 70_000);
});

test("large folds decline uncertain, client-side and non-history breaks", () => {
    const original = ["前".repeat(180_000), "old", "x".repeat(200_000)];
    const edited = [original[0]!, "summary", original[2]!];
    function check(label: string, next: ReturnType<typeof googleWire>, source?: string[], parsed = true) {
        const s = makeInflated();
        sendGoogle(s, googleWire(original), original);
        settle(s, 100_000, 99_000);
        pushFold(s);
        sendGoogle(s, next, source, parsed);
        settle(s, 100_000, 30_000);
        const line = getCacheLedger(s).lines.at(-1)!;
        assert.equal(line.cr, 0, label);
        assert.equal(line.foldSeq, null, label);
        assert.equal(line.nc + line.tr, 70_000, label);
        return line;
    }
    assert.equal(check("client edit", googleWire(edited), edited).prov, "client");
    check("missing inbound", googleWire(edited));
    check("shortened inbound", googleWire(edited), original.slice(0, 2));
    check("inbound cap", googleWire(edited), Array<string>(8193).fill("untracked"));
    check("append within a message", googleWire([original[0]!, "old+more", original[2]!]), original);
    check("fingerprints unavailable", googleWire(edited), original, false);
    check("system switch", googleWire(edited, "changed"), original);
    check("earlier envelope change", googleWire(edited, "stable", "different"), original);
    check("rewind", googleWire(original.slice(0, 2)), original);
    check("retained bytes exhausted", googleWire([original[0]!, "x".repeat(8 * 1024 * 1024)]), original);
});

for (const width of [1_000, 64_000]) {
    test(`Google wire fold depth at ${width} UTF-8 bytes per message: append, 10/50/90% and multiple edits`, () => {
        const original = Array.from({ length: 10 }, (_, i) => String(i) + "x".repeat(width - 1));
        for (const edits of [[], [1], [5], [9], [7, 2, 5]]) {
            const s = makeInflated();
            sendGoogle(s, googleWire(original), original);
            settle(s, 100_000, 99_000);
            pushFold(s);
            const next = [...original];
            for (const i of edits) next[i] = "S" + "x".repeat(width - 1);
            if (!edits.length) next.push("appended");
            const wire = googleWire(next);
            sendGoogle(s, wire, [...original, "next user request"]);
            // Hold input and the above-threshold miss fixed to isolate the
            // effect of rewrite position on attribution, not a provider bill.
            settle(s, 100_000, 5_000);
            const line = getCacheLedger(s).lines.at(-1)!;
            const label = edits.length ? edits.join(",") : "append";
            const bytes = Buffer.from(JSON.stringify(wire));
            const expected = edits.length ? bytes.indexOf("Sxxx") : -1;
            if (edits.length) {
                assert.equal(line.bl, expected, label);
                assert.ok(Math.abs(expected / bytes.length - Math.min(...edits) / original.length) < 0.02, label);
                assert.equal(line.cr, 100_000 - Math.round(100_000 * (expected / bytes.length)), label);
                assert.equal(line.foldSeq, 1, label);
            } else {
                assert.equal(line.cr, 0, label);
                assert.equal(line.foldSeq, null, label);
            }
            assert.equal(line.missed, 95_000, label);
            assert.equal(line.nc + line.cr + line.tr, line.missed, label);
        }
    });
}

test("an internal Google loop round can prove a large fold without a second client capture", async () => {
    const s = makeInflated();
    const history = ["a".repeat(600_000), "old", "b".repeat(400_000)];
    await withCacheCapture(s, async () => {
        // Main-send and loop forensics both see the inner request. The
        // transport envelope and its changing outer requestId stay outside.
        const sent = googleWire(history, "stable", "first").request;
        noteForwardedBody(s, JSON.stringify(sent), sent.contents.length, undefined, undefined, sent);
        noteInboundMessages(s, inbound(history));
        settle(s, 100_000, 99_000);
        pushFold(s);
        const next = googleWire([history[0]!, "summary", history[2]!], "stable", "next").request;
        noteForwardedBody(s, JSON.stringify(next), next.contents.length, undefined, undefined, next);
        assert.equal(pendingEvidencePair(s).inBody, undefined);
        settle(s, 100_000, 30_000);
    });
    const line = getCacheLedger(s).lines.at(-1)!;
    assert.equal(line.captureRound, 2);
    assert.equal(line.foldSeq, 1);
    assert.ok(line.cr > 39_000 && line.cr < 41_000);
});

test("a valid earlier fold anchor survives missing or later large wire evidence", () => {
    const source = ["x".repeat(600_000), "old", "y".repeat(300_000)];
    for (const parsed of [true, false]) {
        const s = makeInflated();
        for (const ref of Object.keys(s.state.tokenSnapshot)) s.state.tokenSnapshot[ref] = 1000;
        sendGoogle(s, googleWire(source), source);
        settle(s, 100_000, 99_000);
        pushFold(s);
        sendGoogle(s, googleWire([source[0]!, "summary", source[2]!]), source, parsed);
        settle(s, 100_000, 30_000);
        const ledger = getCacheLedger(s);
        assert.equal(ledger.folds[0]!.X, 49_000);
        assert.equal(ledger.lines.at(-1)!.cr, 51_000);
    }
});

test("a shorter UTF-8 fold measures the byte prefix against the current wire", () => {
    const s = makeInflated();
    const source = ["历史".repeat(100_000), "巨型原文".repeat(75_000), "结尾".repeat(50_000)];
    sendGoogle(s, googleWire(source), source);
    settle(s, 200_000, 199_000);
    pushFold(s);
    const next = googleWire([source[0]!, "摘要", source[2]!]);
    sendGoogle(s, next, source);
    settle(s, 100_000, 20_000);
    const bytes = Buffer.from(JSON.stringify(next));
    const offset = bytes.indexOf("摘要");
    const line = getCacheLedger(s).lines.at(-1)!;
    assert.equal(line.bl, offset);
    assert.equal(line.cr, 100_000 - Math.round(100_000 * (offset / bytes.length)));
    assert.equal(line.nc, 0);
    assert.equal(line.cr + line.tr, 80_000);
});
