import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { createInitialState } from "acp-kernel";
import {
    currentContextObservation, noteForwardedBody, noteOutboundContextEstimates,
    restoreOutboundContextEstimatesOnAbort, settleUsageReport, snapshotOutboundContextEstimates,
} from "../src/cache-ledger.ts";
import { SessionStore } from "../src/persist.ts";
import { nextSendSeq, type Session } from "../src/session.ts";
import { rmrf } from "./tmp-rm.ts";

function makeSession(id: string): Session {
    return {
        id,
        meta: {},
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
        metadata: {},
        state: createInitialState(),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
        pendingRetrievals: [],
    };
}

// #1336: the retrieval-quality ratio (wholeBlockRestores vs cheaper precise
// path available) is a LONG-RUN metric — if the loader forgets the counters,
// every restart silently resets the denominator/numerator and acp_status
// reports a bogus ratio. Persist → fresh store → same numbers.
test("stats retrieval-quality counters survive a reload round-trip", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-pq-"));
    try {
        const store = new SessionStore({ dir, debounceMs: 5, enabled: true });
        const s = makeSession("pq-1");
        s.stats.wholeBlockRestores = 3;
        s.stats.wholeBlockRestoresPreciseAvailable = 7;
        s.stats.rangeRestores = 2;
        await store.writeNow(s);
        await store.flushAll([]);

        const reloaded = new SessionStore({ dir, debounceMs: 5, enabled: true });
        const back = reloaded.loadSync("pq-1");
        assert.ok(back, "session reloaded");
        assert.equal(back.stats.wholeBlockRestores, 3, "wholeBlockRestores round-trips");
        assert.equal(back.stats.wholeBlockRestoresPreciseAvailable, 7, "wholeBlockRestoresPreciseAvailable round-trips");
        assert.equal(back.stats.rangeRestores, 2, "control counter still round-trips");
        await reloaded.flushAll([]);
    } finally {
        rmrf(dir);
    }
});

async function sqliteRoundTrip(s: Session) {
    const dir = mkdtempSync(join(tmpdir(), "bili-cancel-context-"));
    const previous = process.env.BILI_STORAGE_UNIFIED;
    process.env.BILI_STORAGE_UNIFIED = "full";
    let store: SessionStore | undefined;
    try {
        store = new SessionStore({ dir, enabled: true });
        await store.writeNow(s);
        await store.flushAll();
        store = new SessionStore({ dir, enabled: true });
        const back = store.loadSync(s.id);
        assert.ok(back);
        assert.equal(back.metadata.storageMode, "full");
        return back;
    } finally {
        if (previous === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = previous;
        store?.closeStorage();
        rmrf(dir);
    }
}

function forward(s: Session) {
    const snap = snapshotOutboundContextEstimates(s, nextSendSeq(s));
    noteOutboundContextEstimates(s, { upperBound: 165_055, scaledText: 42_000, imageTokens: 0, calibrated: true });
    noteForwardedBody(s, '{"contents":[]}');
    assert.equal(currentContextObservation(s)?.tokens, 165_055);
    return snap;
}

for (const credit of [0, 8_000]) {
    test(`cancel before and after SQLite restart preserves the settled context (credit=${credit})`, async () => {
        const s = makeSession("cancel-context");
        s.stats.compressCreditTokens = credit;
        forward(s);
        settleUsageReport(s, { total: 32_000, reportedCached: 28_000, protocol: "google" });
        const original = currentContextObservation(s);
        assert.equal(original?.source, credit ? "estimate" : "usage");
        const snap = forward(s);
        assert.ok(restoreOutboundContextEstimatesOnAbort(s, snap));
        const back = await sqliteRoundTrip(s);
        assert.equal(back.stats.contextTokens, 32_000 - credit);
        assert.equal(back.stats.lastUsagePayloadUpper, 165_055);
        assert.equal(back.stats.contextTokensSource, "usage", "the last send settled, even when its net size includes a credit");
        assert.equal(back.stats.compressCreditTokens, 0, "a credit must not be deducted twice");
        assert.deepEqual(currentContextObservation(back), original);
        const next = forward(back);
        assert.ok(restoreOutboundContextEstimatesOnAbort(back, next));
        assert.deepEqual(currentContextObservation(back), original);
        assert.equal(back.stats.inputTokens, 32_000);
    });
}

test("a first-send cancellation with no settled baseline keeps an estimate without inventing usage", async () => {
    const s = makeSession("cancel-no-reports");
    const snap = forward(s);
    assert.equal(restoreOutboundContextEstimatesOnAbort(s, snap), false);
    const original = currentContextObservation(s);
    const back = await sqliteRoundTrip(s);
    assert.deepEqual(currentContextObservation(back), original);
    assert.equal(back.stats.contextTokensSource, "estimate");
    assert.equal(back.stats.inputTokens, 0);
    assert.equal(back.stats.lastInputTokensSource, undefined);
});

test("a completed send without usage retains its estimate and freshness after a SQLite restart", async () => {
    const s = makeSession("unreported-context");
    settleUsageReport(s, { total: 32_000, reportedCached: 28_000, protocol: "google" });
    forward(s);
    const original = currentContextObservation(s);
    const back = await sqliteRoundTrip(s);
    assert.equal(back.stats.contextTokensSource, "estimate");
    assert.equal(back.stats.contextTokens, 165_055);
    assert.equal(back.stats.contextEstimateTokens, 42_000);
    assert.equal(back.stats.contextEstimateCalibrated, true);
    assert.deepEqual(currentContextObservation(back), original);
});

test("a repeated abort cannot replace a newer send or a settled usage record", () => {
    const s = makeSession("cancel-no-seq");
    settleUsageReport(s, { total: 24_000, reportedCached: 0 });
    const old = snapshotOutboundContextEstimates(s);
    noteOutboundContextEstimates(s, { upperBound: 30_000, scaledText: 9_000, imageTokens: 0, calibrated: false });
    assert.ok(restoreOutboundContextEstimatesOnAbort(s, old));
    const latest = forward(s);
    assert.equal(restoreOutboundContextEstimatesOnAbort(s, old), false);
    settleUsageReport(s, { total: 26_000, reportedCached: 10_000 });
    assert.equal(restoreOutboundContextEstimatesOnAbort(s, latest), false);
    assert.equal(currentContextObservation(s)?.tokens, 26_000);
    assert.equal(s.stats.inputTokens, 50_000);
});

test("abort respects a later send's observation and restores absence for old sessions", () => {
    const s = makeSession("cancel-legacy");
    s.stats.contextTokensSource = "usage";
    s.stats.contextTokens = 16_000;
    const snap = snapshotOutboundContextEstimates(s, nextSendSeq(s));
    const newer = snapshotOutboundContextEstimates(s, nextSendSeq(s));
    noteOutboundContextEstimates(s, { upperBound: 80_000, scaledText: 20_000, imageTokens: 0, calibrated: false });
    noteForwardedBody(s, '{"contents":[]}');
    assert.equal(restoreOutboundContextEstimatesOnAbort(s, snap), false);
    assert.equal(currentContextObservation(s)?.tokens, 80_000);
    assert.ok(restoreOutboundContextEstimatesOnAbort(s, newer));
    assert.equal(currentContextObservation(s), undefined);
});
