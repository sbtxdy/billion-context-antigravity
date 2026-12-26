// #1592-family seam detector: settleUsageReport pairs consecutive outbound
// bodies (noteForwardedBody) and, when a sample's miss carries NO structural
// attribution (no fold owner, no model/wire/upstream switch, no restart) and a
// substantive residual, records a SeamEvent (first-divergence byte offset +
// message index), flags the ledger line, and surfaces a ⚠ CACHE SEAM section
// in /acp-cache. Purely diagnostic — the closure math is untouched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { noteForwardedBody, noteClientAbort, settleUsageReport, getCacheLedger, buildSessionCacheReport, handleAcpCache } from "../src/cache-ledger.ts";
import type { Session } from "../src/session.ts";
import { _resetTtlCalibrationForTest, getTtlStatus } from "../src/ttl-calibration.ts";

let seq = 0;
function makeSession(): Session {
    seq += 1;
    return {
        id: `seam-${seq}`,
        metadata: {},
        stats: {},
        state: { blocks: [], messageRefs: { byRaw: {}, byRef: {} }, tokenSnapshot: {} },
    } as unknown as Session;
}

const body = (msgs: string[]): string => JSON.stringify({ model: "m", messages: msgs.map((c) => ({ role: "user", content: c })) });
const T0 = Date.parse("2026-09-28T10:00:00Z");

function settle(session: Session, at: number, input: number, cached: number): void {
    settleUsageReport(session, { total: input, reportedCached: cached, output: 0, protocol: "openai", upstream: "http://u" });
}

test("seam detector: unexplained mid-history break yields a SeamEvent with byte/message forensics", () => {
    const s = makeSession();
    // Baseline turn: healthy hit, body A recorded.
    noteForwardedBody(s, body(["a", "b", "c"]));
    settle(s, T0, 100_000, 99_000);
    // Next turn: body B diverges at message index 1, huge unexplained residual,
    // no fold / switch / restart anywhere.
    noteForwardedBody(s, body(["a", "B2", "c"]));
    settle(s, T0 + 1000, 100_000, 20_000);
    const led = getCacheLedger(s);
    const line = led.lines[led.lines.length - 1]!;
    assert.equal(line.seam, 1, "second line must be flagged seam");
    assert.equal(led.agg.seamSuspects, 1);
    assert.ok(led.agg.seamMissed > 0);
    const ev = led.seamEvents?.[0];
    assert.ok(ev, "seam event recorded");
    assert.equal(ev!.msgIndex, 1, "first divergent element is messages[1]");
    assert.ok(ev!.lcpBytes > 0 && ev!.lcpBytes < body(["a", "b", "c"]).length, "byte LCP lands inside body A");
    assert.equal(ev!.prevMsgs, 3);
    assert.equal(ev!.curMsgs, 3);
    // /acp-cache surfaces the section.
    const text = handleAcpCache(s).text;
    assert.match(text, /CACHE SEAM/);
    assert.match(text, /message\[1\]/);
    const report = buildSessionCacheReport(s);
    assert.equal(report.seam.suspects, 1);
    assert.equal(report.seam.events.length, 1);
});

test("seam detector: structural attributions and small residuals never flag", () => {
    const s = makeSession();
    // healthy baseline with a KNOWN model (both sides known is what makes the
    // next line a real switch)
    (s.metadata as Record<string, unknown>).lastModel = "gpt-x";
    noteForwardedBody(s, body(["a", "b"]));
    settle(s, T0, 100_000, 99_000);
    // (a) model switch line — attributed, must NOT flag even with huge miss
    (s.metadata as Record<string, unknown>).lastModel = "gpt-y";
    noteForwardedBody(s, body(["a", "B"]));
    settle(s, T0 + 1000, 100_000, 10_000);
    let led = getCacheLedger(s);
    assert.notEqual(led.lines[led.lines.length - 1]!.seam, 1, "model-switch line must not flag");
    // (b) small residual — below both floors — must NOT flag (model stays gpt-y)
    noteForwardedBody(s, body(["a", "C"]));
    settle(s, T0 + 3000, 100_000, 97_000);
    led = getCacheLedger(s);
    assert.notEqual(led.lines[led.lines.length - 1]!.seam, 1, "small-residual line must not flag");
    // (c) unmeasured sample (no cache report) must NOT flag
    noteForwardedBody(s, body(["a", "D"]));
    settleUsageReport(s, { total: 100_000, reportedCached: null, output: 0, protocol: "openai", upstream: "http://u" });
    led = getCacheLedger(s);
    assert.notEqual(led.lines[led.lines.length - 1]!.seam, 1, "unknown-cache line must not flag");
    assert.equal(led.agg.seamSuspects, 0);
    assert.equal(buildSessionCacheReport(s).seam.suspects, 0);
    assert.ok(!handleAcpCache(s).text.includes("CACHE SEAM"), "no seam section when nothing flagged");
});

test("seam detector: fold-owned misses never flag (the sanctioned anchor cost)", () => {
    const s = makeSession();
    noteForwardedBody(s, body(["a", "b"]));
    settle(s, T0, 100_000, 99_000);
    // Simulate a fold becoming pending right before the next settle: push a
    // block and let detectNewFolds run inside recordCacheSample.
    const st = s.state as unknown as { blocks: Array<Record<string, unknown>> };
    st.blocks.push({ blockId: "b1", createdAt: T0 + 500, compressedTokens: 30_000, summary: "x".repeat(200), startRef: "m00002" });
    noteForwardedBody(s, body(["a", "SUMMARY"]));
    settle(s, T0 + 1000, 100_000, 40_000);
    const led = getCacheLedger(s);
    const line = led.lines[led.lines.length - 1]!;
    assert.ok(line.foldSeq !== null, "rig sanity: the miss is fold-owned");
    assert.notEqual(line.seam, 1, "fold-attributed miss must not flag as seam");
});

test("seam detector: lane without body capture flags the aggregate but records no event", () => {
    const s = makeSession();
    settle(s, T0, 100_000, 99_000); // no noteForwardedBody at all
    settle(s, T0 + 1000, 100_000, 20_000);
    const led = getCacheLedger(s);
    assert.equal(led.agg.seamSuspects, 1, "aggregate flag still set");
    assert.equal(led.seamEvents, undefined, "no forensic event without bodies");
    assert.match(handleAcpCache(s).text, /aggregate flag only/);
});

test("seam events are bounded (ring keeps the last 8)", () => {
    const s = makeSession();
    noteForwardedBody(s, body(["a"]));
    settle(s, T0, 100_000, 99_000);
    for (let i = 0; i < 12; i++) {
        noteForwardedBody(s, body(["a", `v${i}`]));
        settle(s, T0 + 1000 * (i + 2), 100_000, 20_000);
    }
    const led = getCacheLedger(s);
    assert.equal(led.seamEvents?.length, 8, "bounded ring");
    // #2059: the first transition (["a"] -> ["a","v0"]) is a pure tail append and is
    // now attributed provider-side; the remaining 11 mutate slot 1 (mid-history breaks).
    assert.equal(led.agg.seamSuspects, 11, "aggregate counts all seam-suspects");
    assert.equal(led.agg.providerSideMisses, 1, "the single append is provider-side");
});

test("seam detector: client rewind (fewer messages) attributes to HISTORY REWOUND, not a seam", () => {
    const s = makeSession();
    noteForwardedBody(s, body(["a", "b", "c"]));
    settle(s, T0, 100_000, 99_000);
    // Client reverted to message 1 — big miss, fewer elements.
    noteForwardedBody(s, body(["a"]));
    settle(s, T0 + 1000, 100_000, 20_000);
    const led = getCacheLedger(s);
    assert.equal(led.agg.rewinds, 1);
    assert.ok(led.agg.rewindMissed > 0);
    assert.equal(led.agg.seamSuspects, 0, "rewind must not cry seam");
    const text = handleAcpCache(s).text;
    assert.match(text, /HISTORY REWOUND/);
    assert.ok(!/CACHE SEAM \(/.test(text), "no seam section for a pure rewind");
});

test("seam detector: byte-stable resend attributes to PROVIDER-SIDE MISS, not a seam", () => {
    const s = makeSession();
    const same = body(["a", "b"]);
    noteForwardedBody(s, same);
    settle(s, T0, 100_000, 99_000);
    noteForwardedBody(s, same);
    settle(s, T0 + 1000, 100_000, 20_000);
    const led = getCacheLedger(s);
    assert.equal(led.agg.providerSideMisses, 1);
    assert.ok(led.agg.providerSideMissed > 0);
    assert.equal(led.agg.seamSuspects, 0, "stable wire must not cry seam");
    assert.match(handleAcpCache(s).text, /PROVIDER-SIDE MISS/);
});

test("seam detector: PROVIDER-SIDE MISS section mentions the stateful-upstream render-tag check (#2483)", () => {
    const s = makeSession();
    const same = body(["a", "b"]);
    noteForwardedBody(s, same);
    settle(s, T0, 100_000, 99_000);
    noteForwardedBody(s, same);
    settle(s, T0 + 1000, 100_000, 20_000);
    const text = handleAcpCache(s).text;
    assert.match(text, /PROVIDER-SIDE MISS/);
    assert.match(text, /stateful-upstream check \(#2483\)/);
    assert.match(text, /diagnostics\.renderNone=true/);
});

test("seam detector: tail-append turn attributes to PROVIDER-SIDE MISS, not a seam (#2059)", () => {
    const s = makeSession();
    noteForwardedBody(s, body(["a", "b"]));
    settle(s, T0, 100_000, 99_000);
    // Next turn APPENDS one message; the previous list is a byte-identical prefix,
    // upstream gave no cache. The whole-body LCP test can't see this (the body grew),
    // so pre-fix it falsely cried seam.
    noteForwardedBody(s, body(["a", "b", "c"]));
    settle(s, T0 + 1000, 100_000, 20_000);
    const led = getCacheLedger(s);
    assert.equal(led.agg.providerSideMisses, 1, "tail-append miss is provider-side");
    assert.ok(led.agg.providerSideMissed > 0);
    assert.equal(led.agg.seamSuspects, 0, "tail-append must not cry seam");
    assert.notEqual(led.lines[led.lines.length - 1]!.seam, 1);
    const text = handleAcpCache(s).text;
    assert.match(text, /PROVIDER-SIDE MISS/);
    assert.ok(!/CACHE SEAM \(/.test(text), "no seam section for a pure tail-append miss");
});

test("seam detector: multi-message tail append also attributes to PROVIDER-SIDE MISS (#2059)", () => {
    const s = makeSession();
    noteForwardedBody(s, body(["a", "b"]));
    settle(s, T0, 100_000, 99_000);
    noteForwardedBody(s, body(["a", "b", "c", "d"]));
    settle(s, T0 + 1000, 100_000, 20_000);
    const led = getCacheLedger(s);
    assert.equal(led.agg.providerSideMisses, 1);
    assert.equal(led.agg.seamSuspects, 0, "appending several messages is still a pure tail growth");
});

test("seam detector: a REAL mid-history break (0 < msgIndex < prevMsgs) stays a seam-suspect (#2059)", () => {
    const s = makeSession();
    noteForwardedBody(s, body(["a", "b", "c"]));
    settle(s, T0, 100_000, 99_000);
    // Diverges at messages[1]: a genuine mid-history rewrite, NOT a tail append —
    // the #2059 reclassification must not swallow it.
    noteForwardedBody(s, body(["a", "B2", "c"]));
    settle(s, T0 + 1000, 100_000, 20_000);
    const led = getCacheLedger(s);
    assert.equal(led.agg.seamSuspects, 1, "mid-history break stays a seam-suspect");
    assert.equal(led.agg.providerSideMisses, 0, "must not be swallowed into provider-side");
    assert.equal(led.lines[led.lines.length - 1]!.seam, 1);
    assert.equal(led.seamEvents?.[0]?.msgIndex, 1);
});

test("seam detector: a head break (msgIndex == 0) stays a seam-suspect (#2059)", () => {
    const s = makeSession();
    noteForwardedBody(s, body(["a", "b"]));
    settle(s, T0, 100_000, 99_000);
    // The very first message diverges — not a tail append, must stay flagged.
    noteForwardedBody(s, body(["A", "b"]));
    settle(s, T0 + 1000, 100_000, 20_000);
    const led = getCacheLedger(s);
    assert.equal(led.agg.seamSuspects, 1, "head break stays a seam-suspect");
    assert.equal(led.agg.providerSideMisses, 0);
    assert.equal(led.lines[led.lines.length - 1]!.seam, 1);
    assert.equal(led.seamEvents?.[0]?.msgIndex, 0);
});

test("seam detector: an over-cap prior body keeps an append miss a seam-suspect, never a false provider-side (#2059)", () => {
    const s = makeSession();
    // Over-cap prior body is stored truncated → parses to zero messages, so the
    // message-level forensics are untrustworthy; the guard must keep it out of the
    // provider-side reclassification.
    noteForwardedBody(s, JSON.stringify({ model: "m", messages: [{ role: "user", content: "x".repeat(600 * 1024) }] }));
    settle(s, T0, 100_000, 99_000);
    noteForwardedBody(s, body(["q", "r"]));
    settle(s, T0 + 1000, 100_000, 20_000);
    const led = getCacheLedger(s);
    assert.equal(led.agg.seamSuspects, 1, "truncated-pair miss stays a seam-suspect");
    assert.equal(led.agg.providerSideMisses, 0, "truncated bodies must not be read as provider-side");
});

test("seam detector: abort correlation marks missed samples near a client abort", () => {
    const s = makeSession();
    noteForwardedBody(s, body(["a", "b"]));
    settle(s, T0, 100_000, 99_000);
    noteClientAbort(s);
    noteForwardedBody(s, body(["a", "B"]));
    settle(s, T0 + 500, 100_000, 20_000);
    const led = getCacheLedger(s);
    assert.equal(led.agg.abortCorrelated, 1);
    const line = led.lines[led.lines.length - 1]!;
    assert.equal(line.abortedNear, 1);
    assert.equal(line.seam, 1, "still a seam candidate — correlation is orthogonal");
    assert.match(handleAcpCache(s).text, /ABORT-CORRELATED/);
});

test("seam detector: pre-upgrade ledger shape normalizes attribution counters (no NaN after reload)", () => {
    const s = makeSession();
    const led = getCacheLedger(s);
    const agg = led.agg as Partial<typeof led.agg>;
    delete agg.providerSideMisses;
    delete agg.providerSideMissed;
    delete agg.rewinds;
    delete agg.rewindMissed;
    delete agg.abortCorrelated;
    const norm = getCacheLedger(s);
    noteForwardedBody(s, body(["a", "b"]));
    settle(s, T0, 100_000, 99_000);
    noteClientAbort(s);
    noteForwardedBody(s, body(["a"]));
    settle(s, T0 + 500, 100_000, 20_000);
    assert.equal(norm.agg.rewinds, 1, "rewind counter works after normalization");
    assert.equal(norm.agg.abortCorrelated, 1, "abort counter works after normalization");
    assert.ok(Number.isFinite(norm.agg.providerSideMisses), "untouched counters stay numeric");
    const report = buildSessionCacheReport(s);
    for (const v of [report.seam.providerSide.count, report.seam.providerSide.missed, report.seam.rewinds.count, report.seam.rewinds.missed, report.seam.abortCorrelated]) {
        assert.ok(Number.isFinite(v), `report value finite: ${v}`);
    }
});

// #2339: msgsOf read only `.messages`, so every Responses (`input`) / Google
// (`contents`) pair parsed to zero messages — the fallback msgIndex 0 rendered
// as a real "message[0]", and the #2059 tail-append arm went dead on those wires.
const respBody = (items: string[], stream: boolean, tools: Array<Record<string, unknown>>): string =>
    JSON.stringify({ model: "m", input: items.map((c) => ({ type: "message", role: "user", content: [{ type: "input_text", text: c }] })), stream, tools });

test("seam detector: Responses-wire tail-append with trailing fields attributes provider-side (#2339)", () => {
    const s = makeSession();
    const tools = [{ name: "read_file" }];
    noteForwardedBody(s, respBody(["a", "b"], false, tools));
    settle(s, T0, 100_000, 99_000);
    // Pure tail append; trailing fields after `input` put the byte-divergence
    // point beyond the 4-byte closing-region tolerance, so only the parsed
    // element walk can prove the prior list survived. Pre-fix it fell through
    // to suspect = a false seam event.
    noteForwardedBody(s, respBody(["a", "b", "c"], true, tools));
    settle(s, T0 + 1000, 100_000, 20_000);
    const led = getCacheLedger(s);
    assert.equal(led.agg.providerSideMisses, 1, "Responses-wire tail-append miss is provider-side");
    assert.equal(led.agg.seamSuspects, 0, "must not cry a false seam");
    assert.notEqual(led.lines[led.lines.length - 1]!.seam, 1);
});

test("seam detector: Responses-wire mid-history break localizes the divergent input element (#2339)", () => {
    const s = makeSession();
    const tools = [{ name: "read_file" }];
    noteForwardedBody(s, respBody(["a", "b", "c"], true, tools));
    settle(s, T0, 100_000, 99_000);
    noteForwardedBody(s, respBody(["a", "B2", "c"], true, tools));
    settle(s, T0 + 1000, 100_000, 20_000);
    const led = getCacheLedger(s);
    assert.equal(led.agg.seamSuspects, 1, "mid-history break stays a seam-suspect");
    assert.equal(led.agg.providerSideMisses, 0, "must not be swallowed into provider-side");
    assert.equal(led.seamEvents?.[0]?.msgIndex, 1, "element walk works on the `input` array");
});

test("seam detector: Google-native tail-append attributes provider-side (#2339)", () => {
    const s = makeSession();
    const googBody = (items: string[]): string =>
        JSON.stringify({ model: "m", contents: items.map((c) => ({ role: "user", parts: [{ text: c }] })), generationConfig: { temperature: 0 } });
    noteForwardedBody(s, googBody(["a", "b"]));
    settle(s, T0, 100_000, 99_000);
    noteForwardedBody(s, googBody(["a", "b", "c"]));
    settle(s, T0 + 1000, 100_000, 20_000);
    const led = getCacheLedger(s);
    assert.equal(led.agg.providerSideMisses, 1, "contents-wire tail-append miss is provider-side");
    assert.equal(led.agg.seamSuspects, 0, "must not cry a false seam");
});

test("seam detector: capped pair reports msgIndex null (unknown position), never fallback 0 (#2339)", () => {
    const s = makeSession();
    noteForwardedBody(s, JSON.stringify({ model: "m", messages: [{ role: "user", content: "x".repeat(600 * 1024) }] }), 148);
    settle(s, T0, 100_000, 99_000);
    noteForwardedBody(s, body(["q", "r"]), 151);
    settle(s, T0 + 1000, 100_000, 20_000);
    const led = getCacheLedger(s);
    assert.equal(led.agg.seamSuspects, 1, "truncated-pair miss stays a seam-suspect");
    const ev = led.seamEvents?.[0];
    assert.ok(ev, "seam event recorded");
    assert.equal(ev!.msgIndex, null, "position unknowable when a side parses to no list — never the fallback 0");
    assert.equal(ev!.prevMsgs, 148, "send-time exact counts still reported");
    assert.equal(ev!.curMsgs, 151);
    const text = handleAcpCache(s).text;
    assert.match(text, /divergence ≥.*at message\[\?\] of 148→151/, "report renders the unknown-position token, not message[0]");
    assert.equal(buildSessionCacheReport(s).seam.events[0]?.msgIndex, null, "UI data carries null, rendered as '?' by the client guard");
});

test("seam detector: same-length resend with trailing params/notes divergence attributes provider-side (Google & v1internal)", () => {
    // Direct Google native wire: contents identical, only trailing generationConfig/labels changed.
    const s1 = makeSession();
    const g1 = {
        contents: [
            { role: "user", parts: [{ text: "a".repeat(2000) }] },
            { role: "model", parts: [{ text: "b".repeat(2000) }] },
        ],
        systemInstruction: { parts: [{ text: "stable-sys" }] },
        tools: [{ functionDeclarations: [{ name: "read_file" }] }],
        generationConfig: { temperature: 0, maxOutputTokens: 4096 },
    };
    const g2 = {
        ...g1,
        generationConfig: { temperature: 0, maxOutputTokens: 8192 },
        labels: { turn: "retry-1" },
    };
    noteForwardedBody(s1, JSON.stringify(g1), 2, undefined, undefined, g1);
    settle(s1, T0, 100_000, 99_000);
    noteForwardedBody(s1, JSON.stringify(g2), 2, undefined, undefined, g2);
    settle(s1, T0 + 1000, 100_000, 0);
    const led1 = getCacheLedger(s1);
    assert.equal(led1.agg.seamSuspects, 0, "trailing params-only divergence on same message count must not cry seam");
    assert.equal(led1.agg.providerSideMisses, 1, "same-length trailing-params miss must book provider-side");

    // v1internal wrapped wire (`request.contents` at depth 2): same guarantee.
    const s2 = makeSession();
    const v1 = { project: "p", model: "gemini-4-neon-xhigh", request: g1 };
    const v2 = { project: "p", model: "gemini-4-neon-xhigh", request: g2 };
    noteForwardedBody(s2, JSON.stringify(v1), 2, undefined, undefined, v1);
    settle(s2, T0, 100_000, 99_000);
    noteForwardedBody(s2, JSON.stringify(v2), 2, undefined, undefined, v2);
    settle(s2, T0 + 1000, 100_000, 0);
    const led2 = getCacheLedger(s2);
    assert.equal(led2.agg.seamSuspects, 0, "v1internal wrapped trailing params-only divergence must not cry seam");
    assert.equal(led2.agg.providerSideMisses, 1);
});

test("seam detector: same-length resend changing systemInstruction/tools after contents or header before messages stays a seam-suspect", () => {
    // 1. systemInstruction changed AFTER contents (with and without send-time fingerprints)
    for (const passParsed of [true, false]) {
        const s = makeSession();
        const b1 = {
            contents: [{ role: "user", parts: [{ text: "a".repeat(2000) }] }],
            systemInstruction: { parts: [{ text: "sys-v1" }] },
            generationConfig: { temperature: 0 },
        };
        const b2 = {
            contents: [{ role: "user", parts: [{ text: "a".repeat(2000) }] }],
            systemInstruction: { parts: [{ text: "sys-v2" }] },
            generationConfig: { temperature: 0 },
        };
        noteForwardedBody(s, JSON.stringify(b1), 1, undefined, undefined, passParsed ? b1 : undefined);
        settle(s, T0, 100_000, 99_000);
        noteForwardedBody(s, JSON.stringify(b2), 1, undefined, undefined, passParsed ? b2 : undefined);
        settle(s, T0 + 1000, 100_000, 0);
        const led = getCacheLedger(s);
        assert.equal(led.agg.seamSuspects, 1, `post-contents systemInstruction change must stay seam-suspect (parsed=${passParsed})`);
        assert.equal(led.agg.providerSideMisses, 0);
    }

    // 2. Top-level field changed BEFORE messages array (lcpBytes < arrClose)
    const sHead = makeSession();
    const h1 = JSON.stringify({ model: "m-1", messages: [{ role: "user", content: "a".repeat(2000) }] });
    const h2 = JSON.stringify({ model: "m-2", messages: [{ role: "user", content: "a".repeat(2000) }] });
    noteForwardedBody(sHead, h1);
    settle(sHead, T0, 100_000, 99_000);
    noteForwardedBody(sHead, h2);
    settle(sHead, T0 + 1000, 100_000, 0);
    const ledHead = getCacheLedger(sHead);
    assert.equal(ledHead.agg.seamSuspects, 1, "pre-messages header change must stay seam-suspect");
    assert.equal(ledHead.agg.providerSideMisses, 0);
});

test("seam detector: system/tools-only change marks sysToolsChanged + changed fields instead of misleading message[?]", () => {
    // 1. Growing v1internal conversation (2 -> 3 contents) where shared messages stay intact and only tools changes
    const sTools = makeSession();
    const g1 = {
        contents: [
            { role: "user", parts: [{ text: "a".repeat(2000) }] },
            { role: "model", parts: [{ text: "b".repeat(2000) }] },
        ],
        systemInstruction: { parts: [{ text: "stable-sys" }] },
        tools: [{ functionDeclarations: [{ name: "read_file" }] }],
    };
    const g2 = {
        contents: [
            ...g1.contents,
            { role: "user", parts: [{ text: "c".repeat(500) }] },
        ],
        systemInstruction: { parts: [{ text: "stable-sys" }] },
        tools: [{ functionDeclarations: [{ name: "read_file" }, { name: "write_file" }] }],
    };
    const v1 = { project: "p", model: "gemini-4-neon-high", request: g1 };
    const v2 = { project: "p", model: "gemini-4-neon-high", request: g2 };
    noteForwardedBody(sTools, JSON.stringify(v1), 2, undefined, undefined, v1);
    settle(sTools, T0, 134_539, 131_216);
    noteForwardedBody(sTools, JSON.stringify(v2), 3, undefined, undefined, v2);
    settle(sTools, T0 + 1000, 138_638, 0);

    const ledTools = getCacheLedger(sTools);
    assert.equal(ledTools.agg.seamSuspects, 1);
    assert.equal(ledTools.agg.providerSideMisses, 0);
    const evTools = ledTools.seamEvents?.[0];
    assert.ok(evTools, "seam event recorded");
    assert.equal(evTools!.msgIndex, null);
    assert.equal(evTools!.sysToolsChanged, true);
    assert.deepEqual(evTools!.sysToolsFields, ["tools"]);
    assert.equal(evTools!.prevMsgs, 2);
    assert.equal(evTools!.curMsgs, 3);
    const txtTools = handleAcpCache(sTools).text;
    assert.match(txtTools, /at system\/tools\[tools\] \(messages 2→3 intact\)/);
    assert.ok(!txtTools.includes("message[?]"), "must not render misleading message[?] for system/tools-only divergence");
    assert.match(txtTools, /shared message history stayed intact/);

    // 2. Same-length resend changing systemInstruction (both passParsed=true and passParsed=false)
    for (const passParsed of [true, false]) {
        const sSys = makeSession();
        const b1 = {
            contents: [{ role: "user", parts: [{ text: "x".repeat(2000) }] }],
            systemInstruction: { parts: [{ text: "sys-v1" }] },
            tools: [{ functionDeclarations: [{ name: "read_file" }] }],
        };
        const b2 = {
            contents: [{ role: "user", parts: [{ text: "x".repeat(2000) }] }],
            systemInstruction: { parts: [{ text: "sys-v2" }] },
            tools: [{ functionDeclarations: [{ name: "read_file" }] }],
        };
        noteForwardedBody(sSys, JSON.stringify(b1), 1, undefined, undefined, passParsed ? b1 : undefined);
        settle(sSys, T0, 100_000, 99_000);
        noteForwardedBody(sSys, JSON.stringify(b2), 1, undefined, undefined, passParsed ? b2 : undefined);
        settle(sSys, T0 + 1000, 100_000, 0);
        const ev = getCacheLedger(sSys).seamEvents?.[0];
        assert.equal(ev?.sysToolsChanged, true, `sysToolsChanged must be set (parsed=${passParsed})`);
        assert.deepEqual(ev?.sysToolsFields, ["systemInstruction"], `changed field detected (parsed=${passParsed})`);
        assert.equal(ev?.msgIndex, null);
        assert.match(handleAcpCache(sSys).text, /system\/tools\[systemInstruction\] \(messages 1→1 intact\)/);
    }

    // 3. >512 KiB capped payload where messages stay intact and only tools changes
    const sBig = makeSession();
    const big1 = {
        contents: [{ role: "user", parts: [{ text: "z".repeat(550 * 1024) }] }],
        tools: [{ functionDeclarations: [{ name: "t1" }] }],
    };
    const big2 = {
        contents: [
            ...big1.contents,
            { role: "model", parts: [{ text: "ok" }] },
        ],
        tools: [{ functionDeclarations: [{ name: "t1" }, { name: "t2" }] }],
    };
    noteForwardedBody(sBig, JSON.stringify(big1), 1, undefined, undefined, big1);
    settle(sBig, T0, 150_000, 148_000);
    noteForwardedBody(sBig, JSON.stringify(big2), 2, undefined, undefined, big2);
    settle(sBig, T0 + 1000, 152_000, 0);
    const evBig = getCacheLedger(sBig).seamEvents?.[0];
    assert.equal(evBig?.sysToolsChanged, true);
    assert.deepEqual(evBig?.sysToolsFields, ["tools"]);
    assert.match(handleAcpCache(sBig).text, /system\/tools\[tools\] \(messages 1→2 intact\)/);
});

test("seam detector: Google tail-message parts append (consecutive user merge after stream drop) attributes provider-side, not a seam", () => {
    const mkEnvelope = (parts: Array<{ text: string }>, reqId: string, opts?: { firstText?: string; lastRole?: string; toolsExtra?: boolean }) => ({
        project: "p",
        model: "gemini-4-neon-high",
        request: {
            contents: [
                { role: "user", parts: [{ text: opts?.firstText ?? "u0-" + "a".repeat(2000) }] },
                { role: "model", parts: [{ text: "m1-" + "b".repeat(2000) }] },
                { role: opts?.lastRole ?? "user", parts },
            ],
            systemInstruction: { parts: [{ text: "stable-sys" }] },
            tools: opts?.toolsExtra
                ? [{ functionDeclarations: [{ name: "read_file" }, { name: "write_file" }] }]
                : [{ functionDeclarations: [{ name: "read_file" }] }],
        },
        requestId: reqId,
    });

    // 1. Under-cap payload (both passParsed=true and passParsed=false): tail part appended to contents[N-1]
    for (const passParsed of [true, false]) {
        const s = makeSession();
        const v1 = mkEnvelope([{ text: "original user prompt" }], "req-1");
        const v2 = mkEnvelope([{ text: "original user prompt" }, { text: "continue after UND_ERR_SOCKET" }], "req-2");
        noteForwardedBody(s, JSON.stringify(v1), 3, undefined, undefined, passParsed ? v1 : undefined);
        settle(s, T0, 81_222, 78_353);
        noteForwardedBody(s, JSON.stringify(v2), 3, undefined, undefined, passParsed ? v2 : undefined);
        settle(s, T0 + 2_000, 81_279, 30_887);

        const led = getCacheLedger(s);
        assert.equal(led.agg.seamSuspects, 0, `tail part append must not cry seam (parsed=${passParsed})`);
        assert.equal(led.agg.providerSideMisses, 1, `tail part append books providerSide (parsed=${passParsed})`);
        assert.equal(led.lines[1]!.prov, "side");
        if (passParsed) {
            assert.equal(led.lines[1]!.bs, "tail", "bodyStability marks tail part append as tail, not mid");
        }
    }

    // 2. >512 KiB capped payload with send-time fingerprints: still recognized as tail part append
    const sBig = makeSession();
    const big1 = mkEnvelope([{ text: "big-" + "x".repeat(550 * 1024) }], "big-1");
    const big2 = mkEnvelope([{ text: "big-" + "x".repeat(550 * 1024) }, { text: "retry continuation" }], "big-2");
    noteForwardedBody(sBig, JSON.stringify(big1), 3, undefined, undefined, big1);
    settle(sBig, T0, 208_198, 203_341);
    noteForwardedBody(sBig, JSON.stringify(big2), 3, undefined, undefined, big2);
    settle(sBig, T0 + 2_000, 208_255, 19_921);
    const ledBig = getCacheLedger(sBig);
    assert.equal(ledBig.agg.seamSuspects, 0, ">512 KiB tail part append must not cry seam");
    assert.equal(ledBig.agg.providerSideMisses, 1);
    assert.equal(ledBig.lines[1]!.bs, "tail");

    // 3. Adversarial negative cases: any edit to existing part, role flip, earlier msg rewrite, or tools change MUST stay seam-suspect
    const negatives: Array<{ name: string; v2: Record<string, unknown> }> = [
        { name: "edited existing part", v2: mkEnvelope([{ text: "EDITED user prompt" }, { text: "extra" }], "neg-1") },
        { name: "role flip on last msg", v2: mkEnvelope([{ text: "original user prompt" }, { text: "extra" }], "neg-2", { lastRole: "model" }) },
        { name: "earlier message mutated", v2: mkEnvelope([{ text: "original user prompt" }, { text: "extra" }], "neg-3", { firstText: "MUTATED-u0-" + "a".repeat(2000) }) },
        { name: "tools mutated alongside tail part append", v2: mkEnvelope([{ text: "original user prompt" }, { text: "extra" }], "neg-4", { toolsExtra: true }) },
    ];
    for (const neg of negatives) {
        const sNeg = makeSession();
        const v1 = mkEnvelope([{ text: "original user prompt" }], "base-1");
        noteForwardedBody(sNeg, JSON.stringify(v1), 3, undefined, undefined, v1);
        settle(sNeg, T0, 100_000, 98_000);
        noteForwardedBody(sNeg, JSON.stringify(neg.v2), 3, undefined, undefined, neg.v2);
        settle(sNeg, T0 + 2_000, 100_100, 0);
        const ledNeg = getCacheLedger(sNeg);
        assert.equal(ledNeg.agg.seamSuspects, 1, `${neg.name} must remain a seam-suspect`);
        assert.equal(ledNeg.agg.providerSideMisses, 0, `${neg.name} must not book providerSide`);
    }
});

for (const lane of ["raw", "parsed", "capped", "raw-capped"] as const) {
    test(`Google #3159: retry before a tool result must not teach cold TTL, genuine suffix growth still can (${lane})`, (t) => {
        _resetTtlCalibrationForTest();
        t.after(_resetTtlCalibrationForTest);
        const s = makeSession();
        const model = "gemini-4-neon";
        const upstream = "https://ttl.example";
        s.metadata.lastModel = model;
        const output = "x".repeat(lane === "capped" ? 550 * 1024 : 120_000);
        const result = { functionResponse: { id: "c1", name: "read_file", response: { output } } };
        const retry = { text: "Please try again" };
        const start = Date.now() - 10 * 60_000;
        function send(parts: object[], turn: number) {
            const envelope = { request: { contents: [
                { role: "user", parts: [{ text: lane === "raw-capped" ? "x".repeat(550 * 1024) : "read file" }] },
                { role: "model", parts: [{ functionCall: { name: "read_file", id: "c1", args: {} } }] },
                { role: "user", parts },
            ] } };
            noteForwardedBody(s, JSON.stringify(envelope), 3, undefined, undefined, lane.startsWith("raw") ? undefined : envelope);
            settleUsageReport(s, { at: start + turn * 240_000, protocol: "google", upstream, total: 40_000 + turn * 10, reportedCached: 4096 });
        }
        send([result], 0);
        send([retry, result], 1);
        const led = getCacheLedger(s);
        assert.equal(led.agg.seamSuspects, 0);
        assert.equal(led.lines[1]!.prov, "side");
        assert.equal(getTtlStatus(upstream, model).coldSamples, 0);
        send([retry, result, { fileData: { mimeType: "image/png", fileUri: "gs://test/screenshot.png" } }], 2);
        assert.equal(led.lines[2]!.prov, "side");
        assert.equal(getTtlStatus(upstream, model).coldSamples, 1);
    });
}

test("seam detector: Google #3159 normalizeGoogleUserPartOrder prepending retry text before functionResponse parts attributes provider-side, not a seam", () => {
    const mkFnEnvelope = (parts: Array<Record<string, unknown>>, reqId: string, opts?: { firstText?: string; lastRole?: string; toolsExtra?: boolean }) => ({
        project: "p",
        model: "gemini-helium-tiered-xhigh",
        request: {
            contents: [
                { role: "user", parts: [{ text: opts?.firstText ?? "u0-" + "a".repeat(2000) }] },
                { role: "model", parts: [{ functionCall: { id: "c1", name: "read_file", args: { path: "a.rs" } } }] },
                { role: opts?.lastRole ?? "user", parts },
            ],
            systemInstruction: { parts: [{ text: "stable-sys" }] },
            tools: opts?.toolsExtra
                ? [{ functionDeclarations: [{ name: "read_file" }, { name: "write_file" }] }]
                : [{ functionDeclarations: [{ name: "read_file" }] }],
        },
        requestId: reqId,
    });

    const fr1 = { functionResponse: { id: "c1", name: "read_file", response: { output: "file-1-" + "x".repeat(1500) } } };
    const fr2 = { functionResponse: { id: "c2", name: "read_file", response: { output: "file-2-" + "y".repeat(1500) } } };
    const retryText = { text: "Error: model output error: model output must contain either output text or tool calls, these cannot both be empty, please try again" };

    // 1. Live af382ec0 / b6570be9 shape: [FR1, FR2] -> [retryText, FR1, FR2] (under-cap, both passParsed=true and false)
    for (const passParsed of [true, false]) {
        const s = makeSession();
        const v1 = mkFnEnvelope([fr1, fr2], "fn-1");
        const v2 = mkFnEnvelope([retryText, fr1, fr2], "fn-2");
        noteForwardedBody(s, JSON.stringify(v1), 3, undefined, undefined, passParsed ? v1 : undefined);
        settle(s, T0, 104_241, 88_902);
        noteForwardedBody(s, JSON.stringify(v2), 3, undefined, undefined, passParsed ? v2 : undefined);
        settle(s, T0 + 36_000, 104_298, 19_037);

        const led = getCacheLedger(s);
        assert.equal(led.agg.seamSuspects, 0, `#3159 prepended retry text must not cry seam (parsed=${passParsed})`);
        assert.equal(led.agg.providerSideMisses, 1, `#3159 prepended retry text books providerSide (parsed=${passParsed})`);
        assert.equal(led.lines[1]!.prov, "side");
        if (passParsed) {
            assert.equal(led.lines[1]!.bs, "tail", "bodyStability classifies #3159 tail part reorder as tail, not mid");
        }
    }

    // 2. Mixed [existingText, FR1] -> [existingText, retryText, FR1] and >512 KiB capped payload
    const bigFr = { functionResponse: { id: "c1", name: "read_file", response: { output: "big-" + "z".repeat(550 * 1024) } } };
    const sBig = makeSession();
    const b1 = mkFnEnvelope([{ text: "existing-note" }, bigFr], "big-fn-1");
    const b2 = mkFnEnvelope([{ text: "existing-note" }, retryText, bigFr], "big-fn-2");
    noteForwardedBody(sBig, JSON.stringify(b1), 3, undefined, undefined, b1);
    settle(sBig, T0, 174_525, 159_105);
    noteForwardedBody(sBig, JSON.stringify(b2), 3, undefined, undefined, b2);
    settle(sBig, T0 + 54_000, 174_582, 18_987);
    const ledBig = getCacheLedger(sBig);
    assert.equal(ledBig.agg.seamSuspects, 0, ">512 KiB #3159 text-before-functionResponse reorder must not cry seam");
    assert.equal(ledBig.agg.providerSideMisses, 1);
    assert.equal(ledBig.lines[1]!.bs, "tail");

    // 3. Adversarial negatives: must stay seam-suspect
    const negatives: Array<{ name: string; base: Record<string, unknown>; next: Record<string, unknown> }> = [
        {
            name: "mid-insertion between plain text parts without functionResponse",
            base: mkFnEnvelope([{ text: "part-a" }, { text: "part-b" }], "n1a"),
            next: mkFnEnvelope([{ text: "part-a" }, { text: "INJECTED" }, { text: "part-b" }], "n1b"),
        },
        {
            name: "prepended non-text inlineData before functionResponse",
            base: mkFnEnvelope([fr1, fr2], "n2a"),
            next: mkFnEnvelope([{ inlineData: { mimeType: "image/png", data: "AAAA" } }, fr1, fr2], "n2b"),
        },
        {
            name: "prepended signed text before functionResponse",
            base: mkFnEnvelope([fr1, fr2], "n3a"),
            next: mkFnEnvelope([{ text: "signed", thoughtSignature: "sig123" }, fr1, fr2], "n3b"),
        },
        {
            name: "prepended thought part before functionResponse",
            base: mkFnEnvelope([fr1, fr2], "n4a"),
            next: mkFnEnvelope([{ text: "thinking", thought: true }, fr1, fr2], "n4b"),
        },
        {
            name: "prepended retry text while mutating retained functionResponse",
            base: mkFnEnvelope([fr1, fr2], "n5a"),
            next: mkFnEnvelope([retryText, { functionResponse: { id: "c1", name: "read_file", response: { output: "TAMPERED" } } }, fr2], "n5b"),
        },
        {
            name: "prepended retry text with tools mutated",
            base: mkFnEnvelope([fr1, fr2], "n6a"),
            next: mkFnEnvelope([retryText, fr1, fr2], "n6b", { toolsExtra: true }),
        },
    ];
    for (const neg of negatives) {
        const sNeg = makeSession();
        noteForwardedBody(sNeg, JSON.stringify(neg.base), 3, undefined, undefined, neg.base);
        settle(sNeg, T0, 100_000, 98_000);
        noteForwardedBody(sNeg, JSON.stringify(neg.next), 3, undefined, undefined, neg.next);
        settle(sNeg, T0 + 2_000, 100_100, 0);
        const ledNeg = getCacheLedger(sNeg);
        assert.equal(ledNeg.agg.seamSuspects, 1, `${neg.name} must remain a seam-suspect`);
        assert.equal(ledNeg.agg.providerSideMisses, 0, `${neg.name} must not book providerSide`);
    }
});
