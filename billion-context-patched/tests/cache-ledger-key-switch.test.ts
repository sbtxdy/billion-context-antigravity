import { test } from "node:test";
import assert from "node:assert/strict";
import {
    buildSessionCacheReport,
    credentialFingerprint,
    getCacheLedger,
    handleAcpCache,
    noteForwardedBody,
    recordCacheSample,
    settleUsageReport,
    withCacheCapture,
} from "../src/cache-ledger.ts";
import type { Session } from "../src/session.ts";

const T0 = Date.parse("2026-10-04T10:00:00Z");

let seq = 0;
function makeSession(): Session {
    seq += 1;
    return {
        id: `ksw-${seq}`,
        metadata: {},
        stats: {},
        state: { blocks: [], messageRefs: { byRaw: {}, byRef: {} }, tokenSnapshot: {} },
    } as unknown as Session;
}

function fp(secret: string): string {
    const f = credentialFingerprint({ authorization: `Bearer ${secret}` });
    assert.ok(f !== undefined, "fingerprint must resolve");
    return f;
}

function turn(session: Session, body: string, keyFp: string | undefined, at: number, total: number, cached: number | null): void {
    noteForwardedBody(session, body, 4, keyFp);
    settleUsageReport(session, { total, reportedCached: cached, protocol: "openai", upstream: "https://relay.example", at }, undefined);
}

test("key rotation attribution depends on send-time idle, not on the duration of the new generation", t => {
    let now = T0;
    t.mock.method(Date, "now", () => now);
    for (const idle of [9, 11]) {
        for (const latency of [10, 90]) {
            const session = makeSession();
            session.metadata.lastModel = "gemini-4-neon-high";
            const send = (key: string, total: number, cached: number, seconds: number) => {
                const body = { contents: [{ role: "user", parts: [{ text: "read" }] }] };
                noteForwardedBody(session, JSON.stringify(body), 1, fp(key), undefined, body);
                now += seconds * 1000;
                settleUsageReport(session, { total, reportedCached: cached, protocol: "google", upstream: "https://latency.example", at: now }, undefined);
            };
            send("first", 100_000, 98_000, 1);
            now += idle * 60_000;
            send("second", 100_500, 0, latency);
            const r = buildSessionCacheReport(session);
            assert.equal(r.keySwitches.missedTokens, idle === 9 ? 100_000 : 0, "idle " + idle + ", latency " + latency);
            assert.equal(r.seam.providerTtl.count, idle === 9 ? 0 : 1);
            assert.equal(r.totals.balanced, true);
        }
    }
});

test("an unsettled send outside a capture cannot donate its timestamp to an identical retry", async t => {
    let now = T0;
    t.mock.method(Date, "now", () => now);
    const session = makeSession();
    session.metadata.lastModel = "gemini-4-neon-high";
    const body = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "unchanged" }] }] });
    const settle = () => settleUsageReport(session, { at: now, total: 100_000, reportedCached: 0, protocol: "google" });
    noteForwardedBody(session, body, 1, fp("first"));
    settle();
    now += 10_000;
    noteForwardedBody(session, body, 1, fp("second")); // failed without settlement
    now += 15 * 60_000;
    noteForwardedBody(session, body, 1, fp("second"));
    settle();
    assert.equal(buildSessionCacheReport(session).keySwitches.count, 0);
    assert.equal(getCacheLedger(session).lines.at(-1)?.prov, "ttl");
    await withCacheCapture(session, async () => {
        now += 5_000;
        noteForwardedBody(session, body, 1, fp("third"));
        now += 15 * 60_000;
        noteForwardedBody(session, body); // re-note at settlement inside the same request
        settle();
    });
    assert.equal(getCacheLedger(session).lines.at(-1)?.cause, "key");
});

test("legacy restart details cannot exceed the actual cold drops, in either event order", () => {
    for (const coldFirst of [true, false]) {
        const session = makeSession();
        const ledger = getCacheLedger(session);
        let at = T0;
        recordCacheSample(session, { at, input: 5_000, cached: 0 });
        for (const cold of [coldFirst, !coldFirst]) {
            ledger.lastBoot = "prior";
            at += cold ? 10_000 : 3_600_000;
            recordCacheSample(session, { at, input: 5_000, cached: 0 });
            delete ledger.lines.at(-1)!.rsNoDrop;
        }
        const restart = buildSessionCacheReport(session).restartDrops;
        assert.equal(restart.count, 1);
        const expected = [[coldFirst ? 2 : 3, 5_000]];
        assert.deepEqual(restart.events.map(e => [e.seq, e.attributed]), expected);
        for (const line of ledger.lines) delete line.cause;
        assert.deepEqual(buildSessionCacheReport(session).restartDrops.events.map(e => [e.seq, e.attributed]), expected,
            "legacy time gaps must disambiguate two unlabelled restarts");
    }
});

test("a cold restart outside the retained window cannot fund a later legacy idle restart", () => {
    const session = makeSession();
    const ledger = getCacheLedger(session);
    const send = (at: number) => recordCacheSample(session, { at, input: 5_000, cached: 0 });
    send(T0);
    ledger.lastBoot = "actual-cold-restart";
    send(T0 + 1_000);
    send(T0 + 2_000);
    ledger.lastBoot = "expired";
    send(T0 + 3_600_000);
    delete ledger.lines.at(-1)!.rsNoDrop;
    ledger.lines.splice(0, 2);
    const report = buildSessionCacheReport(session);
    assert.equal(report.restartDrops.count, 1);
    assert.deepEqual(report.restartDrops.events, [], "only the lifetime counter remembers the old cold restart");
    ledger.lines.shift();
    assert.deepEqual(buildSessionCacheReport(session).restartDrops.events, [], "missing predecessor is not evidence for a restart charge");
});

test("a real cold restart followed by a warm restart does not inflate the restart breakdown", () => {
    const session = makeSession();
    session.metadata.lastModel = "gemini-4-neon-high";
    const ledger = getCacheLedger(session);
    recordCacheSample(session, { at: T0, input: 100_000, cached: 0 });
    ledger.lastBoot = "boot-1";
    recordCacheSample(session, { at: T0 + 1_000, input: 110_000, cached: 0 });
    ledger.lastBoot = "boot-2";
    recordCacheSample(session, { at: T0 + 2_000, input: 150_000, cached: 108_000 });
    const check = () => {
        const report = buildSessionCacheReport(session);
        assert.equal(report.restartDrops.count, 1);
        assert.equal(report.restartDrops.missedTokens, 100_000);
        assert.deepEqual(report.restartDrops.events.map(e => [e.seq, e.attributed]), [[2, 100_000]]);
        assert.equal(report.totals.balanced, true);
    };
    assert.equal(ledger.lines[2]!.rs, 1);
    assert.equal(ledger.lines[2]!.tr, 2_000);
    check();
    delete ledger.lines[1]!.cause;
    delete ledger.lines[2]!.rsNoDrop;
    check(); // Legacy rows have neither an explicit cause nor an exclusion marker.
    ledger.lastBoot = "boot-3";
    recordCacheSample(session, { at: T0 + 7_200_000, input: 151_000, cached: 0 });
    session.metadata = JSON.parse(JSON.stringify(session.metadata));
    check(); // An idle expiry also has rs=1 but is not a restart charge, even without seam capture.
});

test("credentialFingerprint hashes recognized headers, never stores the raw key (#2131)", () => {
    assert.equal(credentialFingerprint(undefined), undefined);
    assert.equal(credentialFingerprint({}), undefined);
    assert.equal(credentialFingerprint({ "content-type": "application/json" }), undefined);
    const a = credentialFingerprint({ Authorization: "Bearer sk-live-secret-aaa" });
    const b = credentialFingerprint({ "X-Api-Key": "sk-live-secret-aaa" });
    const c = credentialFingerprint({ authorization: "Bearer sk-live-secret-bbb" });
    assert.match(a!, /^sha256:[0-9a-f]{12}$/);
    // Case-insensitive header names + cross-header same-secret stability.
    assert.equal(a, b);
    assert.notEqual(a, c);
    assert.ok(!a!.includes("sk-live"));
});

test("key switch flags the first sample after a rotation and attributes its residual (#2131)", () => {
    const session = makeSession();
    session.metadata.lastModel = "glm-5.3";
    const keyA = fp("sk-account-one");
    const keyB = fp("sk-account-two");
    turn(session, "b1", keyA, T0 + 1000, 10_000, 9000);
    turn(session, "b2", keyA, T0 + 2000, 10_500, 10_000);
    // Same URL, same model, same wire — only the relay rotated the account.
    turn(session, "b3", keyB, T0 + 3000, 11_000, 0);
    const r = buildSessionCacheReport(session);
    assert.equal(r.keySwitches.count, 1);
    // missed 11000 = growth 500 (new content) + 10500 re-billed stable prefix.
    assert.equal(r.keySwitches.missedTokens, 10_500);
    const ev = r.keySwitches.events[0]!;
    assert.equal(ev.seq, 3);
    assert.equal(ev.from, keyA);
    assert.equal(ev.to, keyB);
    assert.equal(ev.attributed, 10_500);
    const l3 = r.lines.find((l) => l.seq === 3)!;
    assert.equal(l3.newContent, 500);
    assert.equal(l3.ttlRepay, 10_500);
    assert.equal(r.modelSwitches.count, 0);
    assert.equal(r.invalidation.key, 10_500);
    // The URL-granular dimension stays silent — this is exactly the rotation
    // an upstream-switch identity cannot see.
    assert.equal(r.upstreamSwitches.count, 0);
    assert.equal(r.totals.residual, 0);
    assert.equal(r.totals.balanced, true);
});

test("cold rounds after a key switch stay charged to the rotation; a warm line closes the window (#2131)", () => {
    const session = makeSession();
    session.metadata.lastModel = "glm-5.3";
    const keyA = fp("sk-account-one");
    const keyB = fp("sk-account-two");
    turn(session, "b1", keyA, T0 + 1000, 10_000, 9000);
    turn(session, "b2", keyA, T0 + 2000, 10_500, 10_000);
    turn(session, "b3", keyB, T0 + 3000, 11_000, 0); // the switch itself
    turn(session, "b4", keyB, T0 + 4000, 11_200, 3_000); // cold tail, same key
    turn(session, "b5", keyB, T0 + 5000, 11_400, 11_000); // warm → close
    turn(session, "b6", keyB, T0 + 6000, 11_600, 4_000); // cold again, no open window
    const led = (session.metadata as Record<string, { lines: Array<{ seq: number; cause?: string }> }> & object)["cacheLedger"]!;
    const causeOf = (n: number) => led.lines.find((l) => l.seq === n)?.cause;
    assert.equal(causeOf(4), "key");
    assert.equal(causeOf(5), undefined);
    assert.equal(causeOf(6), undefined);
    const r = buildSessionCacheReport(session);
    // One discrete event; the tail rides the cold-window charge.
    assert.equal(r.keySwitches.count, 1);
    assert.ok(r.keySwitches.missedTokens >= 10_500);
});

test("lanes without credential capture never fabricate switch events (#2131)", () => {
    const session = makeSession();
    session.metadata.lastModel = "glm-5.3";
    turn(session, "b1", undefined, T0 + 1000, 10_000, 9000);
    const keyA = fp("sk-account-one");
    turn(session, "b2", keyA, T0 + 2000, 10_500, 10_000);
    // First known fingerprint: no prior known → no switch possible.
    turn(session, "b3", undefined, T0 + 3000, 11_000, 0);
    // A↦unknown↦A with no real rotation: the unknown lane must not fabricate
    // a switch by advancing (or clearing) the known baseline.
    turn(session, "b4", keyA, T0 + 4000, 11_500, 10_500);
    const r = buildSessionCacheReport(session);
    assert.equal(r.keySwitches.count, 0);
    assert.equal(r.keySwitches.missedTokens, 0);
    assert.deepEqual(r.keySwitches.events, []);
});

test("a byte-identical re-note without headers inherits the prior fingerprint (#2131 non-streaming settle)", () => {
    const session = makeSession();
    session.metadata.lastModel = "glm-5.3";
    const keyA = fp("sk-account-one");
    noteForwardedBody(session, "same-body", 4, keyA);
    // The non-streaming settle re-notes the same wireBody without headers.
    noteForwardedBody(session, "same-body", 4);
    settleUsageReport(session, { total: 10_000, reportedCached: 9_000, protocol: "openai", upstream: "https://relay.example" }, undefined);
    const r = buildSessionCacheReport(session);
    const l1 = r.lines.find((l) => l.seq === 1)!;
    assert.equal(l1.keyFp, keyA);
});

test("a model change outranks a co-occurring key change; the shadowed counter stays silent (#2131 #2784)", () => {
    const session = makeSession();
    session.metadata.lastModel = "glm-5.3";
    const keyA = fp("sk-account-one");
    const keyB = fp("sk-account-two");
    turn(session, "b1", keyA, T0 + 1000, 10_000, 9_000);
    turn(session, "b2", keyA, T0 + 2000, 10_500, 10_000);
    session.metadata.lastModel = "deepseek-v4.1";
    turn(session, "b3", keyB, T0 + 3000, 11_000, 0);
    const r = buildSessionCacheReport(session);
    // ONE narrative cause per line (#2784): the model switch narrates it; the rotation that rode
    // along on the same request no longer books its own zero-token event. The raw observation
    // stays on the line itself (kw flag + fingerprint pair).
    assert.equal(r.modelSwitches.count, 1);
    assert.equal(r.keySwitches.count, 0);
    assert.deepEqual(r.keySwitches.events, []);
    // The partition charges the residual to the model only.
    assert.equal(r.modelSwitches.missedTokens, 10_500);
    assert.equal(r.keySwitches.missedTokens, 0);
    assert.equal(r.invalidation.model, 10_500);
    assert.equal(r.invalidation.key, 0);
    assert.equal(r.totals.residual, 0);
});

test("handleAcpCache surfaces a KEY SWITCHES section and never the raw credential (#2131)", () => {
    const session = makeSession();
    session.metadata.lastModel = "glm-5.3";
    const secret = "sk-live-rotation-secret";
    const keyA = fp(`${secret}-a`);
    const keyB = fp(`${secret}-b`);
    turn(session, "b1", keyA, T0 + 1000, 10_000, 9_000);
    turn(session, "b2", keyA, T0 + 2000, 10_500, 10_000);
    turn(session, "b3", keyB, T0 + 3000, 11_000, 0);

    const text = handleAcpCache(session, { detail: "full" }).text;
    assert.ok(text.includes("KEY SWITCHES (relay account rotation)"), "dedicated section expected");
    assert.ok(text.includes(`${keyA} → ${keyB}`), "fingerprint pair expected");
    assert.ok(text.includes("key switch:"), "invalidation line expected");
    assert.ok(!text.includes(secret), "raw credential must never render");

    const quiet = makeSession();
    quiet.metadata.lastModel = "glm-5.3";
    turn(quiet, "b1", fp("sk-single-account"), T0 + 1000, 10_000, 9_000);
    const text2 = handleAcpCache(quiet).text;
    assert.ok(!text2.includes("KEY SWITCHES"), "no rotation → no section");
});

test("long-idle OAuth key rotation past TTL books providerTtl, suppresses keySwitches, and retires prior invKey windows", () => {
    const keyA = fp("ya29-oauth-token-1");
    const keyB = fp("ya29-oauth-token-2");
    const keyC = fp("ya29-oauth-token-3");

    // 1. With forwarded body pair (Google tail append after 2h idle)
    const sBody = makeSession();
    sBody.metadata.lastModel = "gemini-4-neon-xhigh";
    const b1 = { contents: [{ role: "user", parts: [{ text: "hello " + "a".repeat(500) }] }] };
    const b2 = { contents: [...b1.contents, { role: "model", parts: [{ text: "hi" }] }, { role: "user", parts: [{ text: "back after 2h" }] }] };
    const now = Date.now();
    noteForwardedBody(sBody, JSON.stringify(b1), 1, keyA, undefined, b1);
    settleUsageReport(sBody, { total: 100_000, reportedCached: 98_000, protocol: "google", upstream: "https://oauth-idle.local" }, undefined);
    const ledBody = (sBody.metadata as Record<string, { lines: Array<{ at: number; kw?: number; prov?: string }> }>)["cacheLedger"]!;
    ledBody.lines[0]!.at = now - 7_200_000;
    noteForwardedBody(sBody, JSON.stringify(b2), 3, keyB, undefined, b2);
    settleUsageReport(sBody, { total: 100_500, reportedCached: 0, protocol: "google", upstream: "https://oauth-idle.local" }, undefined);

    const rBody = buildSessionCacheReport(sBody);
    assert.equal(rBody.keySwitches.count, 0, "idle-expired OAuth refresh must not count as key switch");
    assert.deepEqual(rBody.keySwitches.events, []);
    assert.equal(rBody.invalidation.key, 0);
    assert.equal(rBody.seam.suspects, 0);
    assert.equal(rBody.seam.providerTtl.count, 1);
    assert.equal(ledBody.lines[1]!.kw, 1, "raw kw forensic flag preserved");
    assert.equal(ledBody.lines[1]!.prov, "ttl");

    // 2. Without body capture + back-to-back key flip straddling an idle gap keeps count/events parity
    const sIdleChain = makeSession();
    sIdleChain.metadata.lastModel = "gemini-4-neon-xhigh";
    turn(sIdleChain, "c1", keyA, now - 7_210_000, 100_000, 98_000);
    // Short-gap real cold key switch opens invKey
    turn(sIdleChain, "c2", keyB, now - 7_200_000, 100_500, 0);
    // 2h idle + another key flip: must retire stale invKey and NOT claim continuation or break count/events parity
    noteForwardedBody(sIdleChain, "c3", 4, keyC);
    settleUsageReport(sIdleChain, { total: 101_000, reportedCached: 0, protocol: "google", upstream: "https://relay.example", at: now }, undefined);
    const rChain = buildSessionCacheReport(sIdleChain);
    assert.equal(rChain.keySwitches.count, 1);
    assert.equal(rChain.keySwitches.events.length, 1);
    assert.equal(rChain.keySwitches.events[0]!.to, keyB);
    assert.equal(rChain.keySwitches.missedTokens, 100_000);
});

test("co-occurring prompt rewrite outranks key rotation (including cold continuation rounds)", () => {
    const session = makeSession();
    session.metadata.lastModel = "gemini-4-neon-xhigh";
    const keyA = fp("ya29-token-a");
    const keyB = fp("ya29-token-b");
    session.metadata.systemFp = { fp: "sys-fp-1", size: 1234 };
    turn(session, "p1", keyA, T0 + 1000, 100_000, 98_000);
    turn(session, "p2", keyA, T0 + 2000, 101_000, 99_500);
    // Both system prompt and OAuth token flip on the same turn
    session.metadata.systemFp = { fp: "sys-fp-2", size: 1234 };
    turn(session, "p3", keyB, T0 + 3000, 102_000, 0);
    // Follow-up cold round on the same prompt/key continues charging prompt, not key
    turn(session, "p4", keyB, T0 + 4000, 102_500, 0);

    const r = buildSessionCacheReport(session);
    assert.equal(r.promptSwitches.count, 1);
    assert.equal(r.promptSwitches.events.length, 1);
    assert.equal(r.keySwitches.count, 0);
    assert.deepEqual(r.keySwitches.events, []);
    assert.equal(r.invalidation.key, 0);
    assert.equal(r.invalidation.prompt, r.promptSwitches.missedTokens);
    assert.ok(r.invalidation.prompt >= 203_000);
    assert.equal(r.totals.residual, 0);
});

test("warm Gemini-4 key rotation with large deltaInput and single-block tail residual (<=2050) stays out of keySwitches", () => {
    const session = makeSession();
    session.metadata.lastModel = "gemini-4-neon-xhigh";
    const keyA = fp("ya29-warm-1");
    const keyB = fp("ya29-warm-2");
    const keyC = fp("ya29-warm-3");
    turn(session, "w1", keyA, T0 + 1000, 188_889, 186_528);
    // Large new-content delta (8159 >= 2050) + warm 95.7% hit + 219-tok tail residual <= 2050
    turn(session, "w2", keyB, T0 + 15_000, 197_048, 188_670);
    let r = buildSessionCacheReport(session);
    assert.equal(r.keySwitches.count, 0, "warm Gemini-4 single-block residual must not blame keySwitches");
    assert.deepEqual(r.keySwitches.events, []);
    assert.equal(r.invalidation.key, 0);

    // Genuine cold key rotation still counts
    turn(session, "w3", keyC, T0 + 30_000, 198_000, 0);
    r = buildSessionCacheReport(session);
    assert.equal(r.keySwitches.count, 1);
    assert.equal(r.keySwitches.events.length, 1);
    assert.equal(r.keySwitches.events[0]!.to, keyC);
});

test("OAuth key refresh or restart coinciding with large new-content append stays warm via retained-prefix hit rate", () => {
    const keyA = fp("ya29-prefix-warm-a");
    const keyB = fp("ya29-prefix-warm-b");
    const keyC = fp("ya29-prefix-warm-c");

    // 1. Live 44ff3cb4 / 80356bd7 shape: 99.998% prior-prefix hit (tr=2) diluted below 85% by large append
    const s1 = makeSession();
    s1.metadata.lastModel = "gemini-4-neon-xhigh";
    turn(s1, "d1", keyA, T0 + 1000, 144_166, 97_676);
    turn(s1, "d2", keyB, T0 + 39_000, 177_269, 144_164); // hitPct=81.3% < 85%, prefixHit=99.999%, tr=2
    // Large append + Gemini-4 single-block tail granularity (<=2050) during another OAuth refresh
    turn(s1, "d3", keyC, T0 + 60_000, 220_000, 175_269); // hitPct=79.7% < 85%, prefixHit=98.9%, tr=2000
    // Subsequent genuine non-key provider eviction must NOT inherit a phantom invKey window
    turn(s1, "d4", keyC, T0 + 80_000, 221_000, 0);
    const r1 = buildSessionCacheReport(s1);
    assert.equal(r1.keySwitches.count, 0, "diluted 99.999% prefix hit on OAuth refresh must not count as keySwitches");
    assert.deepEqual(r1.keySwitches.events, []);
    assert.equal(r1.invalidation.key, 0, "must not open invKey cold window for subsequent unrelated miss");

    // 2. Restart coinciding with large new-content append and 99.998% prefix hit must not count as restart drop
    const s2 = makeSession();
    s2.metadata.lastModel = "gemini-4-neon-xhigh";
    turn(s2, "r1", keyA, T0 + 1000, 104_349, 87_425);
    getCacheLedger(s2).lastBoot = "prior-daemon-boot-id";
    turn(s2, "r2", keyA, T0 + 25_000, 125_000, 104_347); // hitPct=83.5% < 85%, prefixHit=99.998%, tr=2
    const r2 = buildSessionCacheReport(s2);
    assert.equal(getCacheLedger(s2).lines[1]!.rs, 1, "raw rs forensic flag must record the daemon restart");
    assert.equal(r2.restartDrops.count, 0, "diluted 99.998% prefix hit across daemon restart must not count as restart drop");
    assert.deepEqual(r2.restartDrops.events, []);
    assert.equal(r2.invalidation.restart, 0);

    // 2b. Cold restart with actual cache loss still counts as restart drop
    const s2Cold = makeSession();
    s2Cold.metadata.lastModel = "gemini-4-neon-xhigh";
    turn(s2Cold, "rc1", keyA, T0 + 1000, 104_349, 87_425);
    getCacheLedger(s2Cold).lastBoot = "prior-daemon-boot-id";
    turn(s2Cold, "rc2", keyA, T0 + 25_000, 125_000, 0);
    const r2Cold = buildSessionCacheReport(s2Cold);
    assert.equal(r2Cold.restartDrops.count, 1, "true cold restart drop must still count");
    assert.equal(r2Cold.invalidation.restart, 104_349);

    // 3. Genuine cold key switch retires invKey once the next turn re-caches 99.99% of prior prefix despite large append
    const s3 = makeSession();
    s3.metadata.lastModel = "gemini-4-neon-xhigh";
    turn(s3, "c1", keyA, T0 + 1000, 100_000, 98_000);
    turn(s3, "c2", keyB, T0 + 5000, 101_000, 0); // real cold key switch -> opens invKey
    turn(s3, "c3", keyB, T0 + 10_000, 130_000, 100_998); // hitPct=77.7%, prefixHit=99.998% -> retires invKey
    turn(s3, "c4", keyB, T0 + 15_000, 131_000, 0); // later unrelated miss after warm re-cache
    const r3 = buildSessionCacheReport(s3);
    assert.equal(r3.keySwitches.count, 1);
    assert.equal(r3.invalidation.key, 100_000, "retired invKey must not charge post-recache miss to key switch");

    // 4. Adversarial negatives: true partial/cold prefix drops MUST still attribute to keySwitches
    const sSmallCold = makeSession();
    sSmallCold.metadata.lastModel = "gemini-4-neon-xhigh";
    turn(sSmallCold, "sc1", keyA, T0 + 1000, 4_000, 3_900);
    turn(sSmallCold, "sc2", keyB, T0 + 5000, 4_500, 2_000); // prefixHit=50% < 85%, even though tr=2000 <= 2050
    const rSmallCold = buildSessionCacheReport(sSmallCold);
    assert.equal(rSmallCold.keySwitches.count, 1, "50% prefix drop on small session must still count as key switch");

    const sPartialBig = makeSession();
    sPartialBig.metadata.lastModel = "gemini-4-neon-xhigh";
    turn(sPartialBig, "pb1", keyA, T0 + 1000, 100_000, 98_000);
    turn(sPartialBig, "pb2", keyB, T0 + 5000, 130_000, 70_000); // prefixHit=70% < 85%, tr=30_000
    const rPartialBig = buildSessionCacheReport(sPartialBig);
    assert.equal(rPartialBig.keySwitches.count, 1, "30K prefix loss on key switch must still count");
    assert.equal(rPartialBig.invalidation.key, 30_000);
});
