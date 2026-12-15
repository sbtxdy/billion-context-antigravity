import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
    buildStoredPlaceholder,
    createCore,
    createInitialState,
    DEFAULT_CCR_CONFIG,
    defaultConfig,
    STORED_PLACEHOLDER_MARKER,
    type CoreMessage,
    type MessageContentStore,
} from "acp-kernel";
import { parseCompressSettings } from "../src/config.ts";
import { applyCompressSettings, mergeCompress } from "../src/compress-settings.ts";
import { adoptContentStore, commitRetrievalsWithRollback, drainPendingRetrievals, executeRetrieve, retrieveToolName, rollbackCommittedRetrievals, storeEffectiveCcr, contentStoreOf, snapshotPendingRetrievals, commitRetrievals, dropRetrievals, pruneExpiredRetrievals, reconcileReloadedRetrievals, snapshotRetrievalNotes, renderRetrievalNotes, commitRetrievalNotes, type CcrSettings } from "../src/ccr-store.ts";
import { RETRIEVE_TOOL_NAME } from "../src/compress-tool.ts";
import { restoreExportDirName } from "../src/image-restore.ts";
import { getSession, resetSessionCompression } from "../src/session.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { rmrf } from "./tmp-rm.ts";

// Unit tests never touch the real data/state trees: persistence off by
// default; the envelope round-trip builds its own throwaway SessionStore.
process.env.BILI_PERSIST = "0";
const PERSIST_TMP = mkdtempSync(path.join(tmpdir(), "bili-ccr-persist-"));
process.on("exit", () => {
    try { rmSync(PERSIST_TMP, { recursive: true, force: true, maxRetries: 3, retryDelay: 15 }); } catch { /* best-effort */ }
});

const BIG_TEXT = "line of build output ".repeat(700);

function toolResult(): CoreMessage[] {
    return [
        { id: "u1", role: "user", contentType: "text", text: "run a big build" },
        { id: "a-tc", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "call_1", text: JSON.stringify({ command: "npm run build" }) },
        { id: "t-res", role: "tool", contentType: "tool-result", toolCallId: "call_1", toolName: "bash", text: BIG_TEXT },
    ];
}

function ccrConfig() {
    return applyCompressSettings(defaultConfig(200000), 200_000, {
        absorb: { enabled: true, minToolTokens: 50 },
        ccr: { enabled: true, minToolTokens: 50 },
    });
}

function turnWith(cfg: ReturnType<typeof applyCompressSettings>, store?: MessageContentStore) {
    const core = createCore();
    return core.processTurn({ messages: toolResult(), state: createInitialState(), config: cfg, tokenCount: 0, renderTags: "text-only", ...(store ? { contentStore: store } : {}) });
}

// Two oversized results in ONE turn ⇒ two distinct refs in one content store.
// (Separate turns each start their own ref sequence, so their first stored
// refs collide — two loss events need one shared state.)
function turnTwoResults(cfg: ReturnType<typeof applyCompressSettings>) {
    const core = createCore();
    return core.processTurn({
        messages: [
            { id: "u1", role: "user", contentType: "text", text: "run two big builds" },
            { id: "a-tc1", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "call_1", text: JSON.stringify({ command: "npm run build" }) },
            { id: "t-res1", role: "tool", contentType: "tool-result", toolCallId: "call_1", toolName: "bash", text: BIG_TEXT },
            { id: "a-tc2", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "call_2", text: JSON.stringify({ command: "npm test" }) },
            { id: "t-res2", role: "tool", contentType: "tool-result", toolCallId: "call_2", toolName: "bash", text: "another very different build log ".repeat(700) },
        ],
        state: createInitialState(), config: cfg, tokenCount: 0, renderTags: "text-only",
    });
}

test("parseCompressSettings: ccr key validates shape and types", () => {
    const okFull = parseCompressSettings({
        ccr: { enabled: true, minToolTokens: 500, excludeTools: ["webfetch"], toolName: "fetch_original", maxHeadChars: 64 },
    });
    assert.ok(okFull);
    assert.deepEqual(okFull.ccr, { enabled: true, minToolTokens: 500, excludeTools: ["webfetch"], toolName: "fetch_original", maxHeadChars: 64 });

    // toolName is trimmed; empty after trim is invalid
    assert.equal(parseCompressSettings({ ccr: { toolName: "  lookup  " } })?.ccr?.toolName, "lookup");
    assert.equal(parseCompressSettings({ ccr: { toolName: "   " } }), undefined);
    // wrong types reject the whole settings block (fail loudly, #155)
    assert.equal(parseCompressSettings({ ccr: { enabled: "yes" } }), undefined);
    assert.equal(parseCompressSettings({ ccr: { minToolTokens: "500" } }), undefined);
    assert.equal(parseCompressSettings({ ccr: { maxHeadChars: NaN } }), undefined);
    assert.equal(parseCompressSettings({ ccr: { excludeTools: [42] } }), undefined);
    assert.equal(parseCompressSettings({ ccr: { excludeTools: "webfetch" } }), undefined);
    assert.equal(parseCompressSettings({ ccr: "on" }), undefined);
});

test("mergeCompress: ccr merges sub-field-wise across the three levels", () => {
    const global = parseCompressSettings({ ccr: { enabled: true, excludeTools: ["webfetch"] } })!;
    const model = parseCompressSettings({ ccr: { minToolTokens: 200 } })!;
    const merged = mergeCompress(global, undefined, model);
    assert.deepEqual(merged.ccr, { enabled: true, minToolTokens: 200, excludeTools: ["webfetch"] });

    // a deeper level can override a scalar without clobbering siblings
    const provider = parseCompressSettings({ ccr: { toolName: "lookup" } })!;
    const merged2 = mergeCompress(global, provider, model);
    assert.deepEqual(merged2.ccr, { enabled: true, minToolTokens: 200, excludeTools: ["webfetch"], toolName: "lookup" });

    assert.equal(mergeCompress(undefined, undefined, undefined).ccr, undefined);
});

test("applyCompressSettings: maps ccr onto kernel CcrConfig with DEFAULT_CCR_CONFIG defaults", () => {
    const base = defaultConfig(200000);
    const out = applyCompressSettings(base, 200_000, { ccr: { enabled: true, minToolTokens: 200 } });
    assert.deepEqual(out.ccr, { ...DEFAULT_CCR_CONFIG, minToolTokens: 200, enabled: true });
    // absent block → stays off (#1207 opt-in): no default-on flip, base.ccr
    // carries through untouched
    const defaulted = applyCompressSettings(base, 200_000, {});
    assert.ok(!defaulted.ccr?.enabled, "unset ccr resolves to off (#1207 opt-in)");
    // explicit false still wins (opt-out preserved)
    const off = applyCompressSettings(base, 200_000, { ccr: { enabled: false } });
    assert.equal(off.ccr?.enabled, false);
});

test("integration: kernel processTurn ID-references the oversized tool result (ccr+absorb enabled)", () => {
    const cfg = ccrConfig();
    const turn = turnWith(cfg);
    const res = turn.messages.find((m) => m.role === "tool" && m.toolCallId === "call_1")!;
    assert.ok(res, "tool-result message survived the turn");
    assert.notEqual(res.text, BIG_TEXT);
    assert.ok(res.text!.includes(STORED_PLACEHOLDER_MARKER), `placeholder expected: ${res.text!.slice(0, 160)}`);
    const ref = Object.keys(turn.contentStore.byRef)[0]!;
    assert.ok(res.text!.includes(ref), "placeholder cites the stored ref");
    assert.ok(res.text!.includes(RETRIEVE_TOOL_NAME), "placeholder names the retrieve tool");
    assert.equal(turn.contentStore.byRef[ref]!.rawId, "t-res");
    assert.equal(Object.keys(turn.contentStore.byHash).length, 1);
    // tool-call pairing survives substitution
    assert.equal(turn.messages.find((m) => m.id === "a-tc")!.text, JSON.stringify({ command: "npm run build" }));
});

test("integration: ccr stays inert with no explicit config; explicit enable arms the kernel store node", () => {
    const disarmed = applyCompressSettings(defaultConfig(200000), 200_000, {});
    assert.ok(!disarmed.ccr?.enabled, "unset ccr → off (#1207 opt-in)");
    const inert = turnWith(disarmed);
    const res0 = inert.messages.find((m) => m.role === "tool" && m.toolCallId === "call_1")!;
    assert.equal(res0.text, BIG_TEXT, "no placeholder without explicit opt-in");
    assert.equal(Object.keys(inert.contentStore.byRef).length, 0);

    const cfg = applyCompressSettings(defaultConfig(200000), 200_000, { ccr: { enabled: true } });
    assert.equal(cfg.ccr?.enabled, true, "explicit enable arms");
    const msgs: CoreMessage[] = [
        { id: "u1", role: "user", contentType: "text", text: "run a big build" },
        { id: "a-tc", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "call_1", text: JSON.stringify({ command: "npm run build" }) },
        { id: "t-res", role: "tool", contentType: "tool-result", toolCallId: "call_1", toolName: "bash", text: "line of build output ".repeat(3000) },
    ];
    const core = createCore();
    const turn = core.processTurn({ messages: msgs, state: createInitialState(), config: cfg, tokenCount: 0, renderTags: "text-only" });
    const res = turn.messages.find((m) => m.role === "tool" && m.toolCallId === "call_1")!;
    assert.ok(res.text!.includes(STORED_PLACEHOLDER_MARKER), `placeholder expected at the default threshold: ${res.text!.slice(0, 160)}`);
    assert.equal(Object.keys(turn.contentStore.byRef).length, 1, "one entry stored via the default minToolTokens");
});

test("integration: ccr explicitly off → byte-identical pass-through", () => {
    const cfg = applyCompressSettings(defaultConfig(200000), 200_000, { ccr: { enabled: false } });
    assert.equal(cfg.ccr?.enabled, false);
    const turn = turnWith(cfg);
    const res = turn.messages.find((m) => m.role === "tool" && m.toolCallId === "call_1")!;
    assert.equal(res.text, BIG_TEXT);
    assert.equal(Object.keys(turn.contentStore.byRef).length, 0);
});

test("executeRetrieve: hit returns the framed original IN the tool result (GHSA jc6g v2), miss self-corrects, tool name follows config", () => {
    const session = getSession(`t-ccr-${Math.random().toString(36).slice(2)}`);
    storeEffectiveCcr(session, { enabled: true, toolName: "lookup", minToolTokens: 50 });
    assert.equal(retrieveToolName(session), "lookup");
    adoptContentStore(session, turnWith(ccrConfig()).contentStore);
    const ref = Object.keys(session.contentStore!.byRef)[0]!;

    const out = executeRetrieve({ ref }, session).text;
    assert.match(out, new RegExp(`acp-retrieved #${ref}`), "framed as untrusted data");
    assert.ok(out.includes(BIG_TEXT.slice(0, 80)), "the tool result itself carries the full original");
    assert.equal(session.stats.retrieveCalls, 1);
    assert.equal(session.stats.retrieveHits, 1);
    assert.equal(session.stats.retrieveDelivered, 1, "delivered inline at retrieve time");
    assert.equal(session.pendingRetrievals.length, 0, "nothing queued — the injection channel is gone");
    assert.equal(drainPendingRetrievals(session).length, 0);

    const miss = executeRetrieve({ ref: "m99999" }, session).text;
    assert.match(miss, /not found/);
    assert.equal(session.stats.retrieveMisses, 1);
    assert.equal(session.stats.retrieveCalls, 2);
    assert.equal(drainPendingRetrievals(session).length, 0, "a miss queues nothing");
    // malformed arg is a miss, not a crash
    assert.match(executeRetrieve({}, session).text, /ref/);
    assert.equal(session.stats.retrieveMisses, 2);
});

test("executeRetrieve: 3rd+ sliced hit on oversized ref auto-exports full original and degrades cleanly if export write fails", () => {
    const stateTmp = mkdtempSync(path.join(tmpdir(), "bili-ccr-repeat-export-"));
    const prevXdgState = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = stateTmp;
    try {
        const bigLines = Array.from({ length: 420 }, (_, i) => `L-row-${i + 1}: ${"verbose-subagent-report-".repeat(8)}`);
        const fullText = bigLines.join("\n");
        const cfg = applyCompressSettings(defaultConfig(200_000), 200_000, {
            ccr: { enabled: true, minToolTokens: 1000 },
        });
        const core = createCore();
        const turn = core.processTurn({
            messages: [
                { id: "u1", role: "user", contentType: "text", text: "dump large output" },
                { id: "a-tc", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "call_big", text: JSON.stringify({ command: "dump" }) },
                { id: "t-res", role: "tool", contentType: "tool-result", toolCallId: "call_big", toolName: "bash", text: fullText },
            ],
            state: createInitialState(),
            config: cfg,
            tokenCount: 0,
            renderTags: "text-only",
        });
        const session = getSession(`t-ccr-repeat-${Math.random().toString(36).slice(2)}`);
        storeEffectiveCcr(session, { enabled: true, minToolTokens: 1000 });
        adoptContentStore(session, turn.contentStore);
        const ref = Object.keys(session.contentStore!.byRef)[0]!;
        const expectedExportPath = path.join(stateTmp, "billion-context", "retrieve", "text", restoreExportDirName(session.id), `${ref}.txt`);

        // 1st and 2nd sliced hits: inline only, no disk export
        const hit1 = executeRetrieve({ ref, lineStart: 1, lineEnd: 10 }, session);
        assert.equal(hit1.outcome, "success");
        assert.ok(hit1.text.includes("L1: L-row-1:"));
        assert.ok(!hit1.text.includes("<acp-retrieved-file"), "1st slice stays inline-only");
        assert.equal(existsSync(expectedExportPath), false);

        const hit2 = executeRetrieve({ ref, lineStart: 11, lineEnd: 20 }, session);
        assert.equal(hit2.outcome, "success");
        assert.ok(hit2.text.includes("L11: L-row-11:"));
        assert.ok(!hit2.text.includes("<acp-retrieved-file"), "2nd slice stays inline-only");
        assert.equal(existsSync(expectedExportPath), false);

        // 3rd sliced hit: auto-exports full original to disk and appends file pointer
        const hit3 = executeRetrieve({ ref, lineStart: 21, lineEnd: 30 }, session);
        assert.equal(hit3.outcome, "success");
        assert.ok(hit3.text.includes("L21: L-row-21:"), "3rd slice still returns requested lines");
        assert.ok(hit3.text.includes(`<acp-retrieved-file ref="${ref}"`), "3rd slice appends exported file pointer");
        assert.ok(hit3.text.includes("(3× this session)"), "3rd slice surfaces repeat count");
        assert.equal(existsSync(expectedExportPath), true, "full original written to disk");
        assert.equal(readFileSync(expectedExportPath, "utf8"), fullText, "exported file matches full original byte-for-byte");

        // Write failure degradation: replace export file with a directory to force EISDIR portably
        rmSync(expectedExportPath, { force: true });
        mkdirSync(expectedExportPath);
        const hit4 = executeRetrieve({ ref, lineStart: 31, lineEnd: 40 }, session);
        assert.equal(hit4.outcome, "success", "sliced retrieve degrades cleanly when repeat export write fails");
        assert.ok(hit4.text.includes("L31: L-row-31:"), "requested slice still delivered");
        assert.ok(!hit4.text.includes("<acp-retrieved-file"), "failed write must not emit a dead file pointer");

        // Non-sliced export write failure still returns explicit FAILED
        const fullFail = executeRetrieve({ ref }, session);
        assert.equal(fullFail.outcome, "failure");
        assert.match(fullFail.text, /FAILED: could not write/);
    } finally {
        if (prevXdgState === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevXdgState;
        rmrf(stateTmp);
    }
});

test("AC-R2-1: concurrent sessions isolate same-ref text exports, cross-generation rebase overwrites safely, and non-slice/invalid/out-of-range calls never advance slice auto-export count", () => {
    const stateTmp = mkdtempSync(path.join(tmpdir(), "bili-ccr-r2-1-"));
    const prevXdgState = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = stateTmp;
    try {
        const cfg = applyCompressSettings(defaultConfig(200_000), 200_000, {
            ccr: { enabled: true, minToolTokens: 1000 },
        });
        const makeOversizedStore = (label: string) => {
            const lines = Array.from({ length: 420 }, (_, i) => `${label}-row-${i + 1}: ${"payload-segment-".repeat(12)}`);
            const fullText = lines.join("\n");
            const turn = createCore().processTurn({
                messages: [
                    { id: "u1", role: "user", contentType: "text", text: `dump ${label}` },
                    { id: "a-tc", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "call_1", text: JSON.stringify({ command: label }) },
                    { id: "t-res", role: "tool", contentType: "tool-result", toolCallId: "call_1", toolName: "bash", text: fullText },
                ],
                state: createInitialState(),
                config: cfg,
                tokenCount: 0,
                renderTags: "text-only",
            });
            const ref = Object.keys(turn.contentStore.byRef)[0]!;
            return { store: turn.contentStore, ref, fullText };
        };

        // 1. Two sessions whose raw IDs sanitize to the same prefix ("acct/team-a" vs "acct-team-a")
        //    both land on the same mNNNNN ref and export concurrently without clobbering each other.
        const genA1 = makeOversizedStore("session-A-gen1");
        const genB1 = makeOversizedStore("session-B-gen1");
        assert.equal(genA1.ref, genB1.ref, "both sessions start at the same per-session mNNNNN ref");
        const sharedRef = genA1.ref;

        const sessionA = getSession(`acct/team-a-${Math.random().toString(36).slice(2)}`);
        const sessionB = getSession(sessionA.id.replace("/", "-"));
        storeEffectiveCcr(sessionA, { enabled: true, minToolTokens: 1000 });
        storeEffectiveCcr(sessionB, { enabled: true, minToolTokens: 1000 });
        adoptContentStore(sessionA, genA1.store);
        adoptContentStore(sessionB, genB1.store);

        const pathA = path.join(stateTmp, "billion-context", "retrieve", "text", restoreExportDirName(sessionA.id), `${sharedRef}.txt`);
        const pathB = path.join(stateTmp, "billion-context", "retrieve", "text", restoreExportDirName(sessionB.id), `${sharedRef}.txt`);
        assert.notEqual(pathA, pathB, "collision-salted session directories must never overlap");

        const expA1 = executeRetrieve({ ref: sharedRef }, sessionA);
        const expB1 = executeRetrieve({ ref: sharedRef }, sessionB);
        assert.equal(expA1.outcome, "success");
        assert.equal(expB1.outcome, "success");
        assert.ok(expA1.text.includes(pathA));
        assert.ok(expB1.text.includes(pathB));
        assert.equal(readFileSync(pathA, "utf8"), genA1.fullText, "session A export keeps session A bytes");
        assert.equal(readFileSync(pathB, "utf8"), genB1.fullText, "session B export keeps session B bytes");

        // 2. Cross-generation rebase on sessionA: two Gen-1 slices must NOT leak into Gen-2's slice
        //    count, and Gen-2 export overwrites sessionA's file while leaving sessionB untouched.
        assert.equal(executeRetrieve({ ref: sharedRef, lineStart: 1, lineEnd: 5 }, sessionA).outcome, "success");
        assert.equal(executeRetrieve({ ref: sharedRef, lineStart: 6, lineEnd: 10 }, sessionA).outcome, "success");
        resetSessionCompression(sessionA);
        const genA2 = makeOversizedStore("session-A-gen2");
        assert.equal(genA2.ref, sharedRef);
        adoptContentStore(sessionA, genA2.store);

        const gen2Slice1 = executeRetrieve({ ref: sharedRef, lineStart: 1, lineEnd: 5 }, sessionA);
        assert.equal(gen2Slice1.outcome, "success");
        assert.ok(gen2Slice1.text.includes("session-A-gen2-row-1"));
        assert.ok(!gen2Slice1.text.includes("<acp-retrieved-file"), "Gen 2 1st slice must not inherit Gen 1 slice count");

        const expA2 = executeRetrieve({ ref: sharedRef }, sessionA);
        assert.equal(expA2.outcome, "success");
        assert.equal(readFileSync(pathA, "utf8"), genA2.fullText, "Gen 2 export overwrites stale Gen 1 file");
        assert.equal(readFileSync(pathB, "utf8"), genB1.fullText, "session B file remains untouched");

        // 3. Mixed sequence: non-slice + invalid regex + out-of-range slices must NOT push
        //    valid slice auto-export threshold below 3 valid sliced hits.
        const genC = makeOversizedStore("session-C-mixed");
        const sessionC = getSession(`t-ccr-mixed-${Math.random().toString(36).slice(2)}`);
        storeEffectiveCcr(sessionC, { enabled: true, minToolTokens: 1000 });
        adoptContentStore(sessionC, genC.store);
        const pathC = path.join(stateTmp, "billion-context", "retrieve", "text", restoreExportDirName(sessionC.id), `${genC.ref}.txt`);

        // Non-sliced hit exports full file and increments general retrieveCountsByRef, NOT slice counter
        const fullC = executeRetrieve({ ref: genC.ref }, sessionC);
        assert.equal(fullC.outcome, "success");
        assert.equal(sessionC.retrieveCountsByRef?.get(genC.ref), 1);
        rmSync(pathC, { force: true });

        // Invalid regex slice fails and does not increment either counter
        const badRegex = executeRetrieve({ ref: genC.ref, pattern: "[unclosed" }, sessionC);
        assert.equal(badRegex.outcome, "failure");
        assert.equal(existsSync(pathC), false);

        // Out-of-range slice does not advance slice counter or write export
        const oor1 = executeRetrieve({ ref: genC.ref, lineStart: 99999 }, sessionC);
        assert.equal(oor1.outcome, "success");
        assert.ok(oor1.text.includes("out of range"));
        assert.ok(!oor1.text.includes("<acp-retrieved-file"));
        assert.equal(existsSync(pathC), false);

        // 1st and 2nd valid slices stay inline-only
        const s1 = executeRetrieve({ ref: genC.ref, lineStart: 1, lineEnd: 10 }, sessionC);
        assert.equal(s1.outcome, "success");
        assert.ok(!s1.text.includes("<acp-retrieved-file"), "1st valid slice after non-slice/bad/oor stays inline-only");
        assert.equal(existsSync(pathC), false);

        const s2 = executeRetrieve({ ref: genC.ref, lineStart: 11, lineEnd: 20 }, sessionC);
        assert.equal(s2.outcome, "success");
        assert.ok(!s2.text.includes("<acp-retrieved-file"), "2nd valid slice stays inline-only");
        assert.equal(existsSync(pathC), false);

        // Out-of-range slice when prior valid slice count is 2 must STILL not export
        const oor2 = executeRetrieve({ ref: genC.ref, lineStart: 99999 }, sessionC);
        assert.equal(oor2.outcome, "success");
        assert.ok(oor2.text.includes("out of range"));
        assert.ok(!oor2.text.includes("<acp-retrieved-file"), "out-of-range slice must not trigger repeat-slice export");
        assert.equal(existsSync(pathC), false);

        // 3rd valid slice triggers auto-export with exact (3× this session) repeat count
        const s3 = executeRetrieve({ ref: genC.ref, lineStart: 21, lineEnd: 30 }, sessionC);
        assert.equal(s3.outcome, "success");
        assert.ok(s3.text.includes(`<acp-retrieved-file ref="${genC.ref}"`), "3rd valid slice exports full original");
        assert.ok(s3.text.includes("(3× this session)"), "repeat count reflects valid slices only");
        assert.equal(readFileSync(pathC, "utf8"), genC.fullText);
    } finally {
        if (prevXdgState === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevXdgState;
        rmrf(stateTmp);
    }
});

test("buildStoredPlaceholder renders the kernel wire format the gates assert on", () => {
    const text = buildStoredPlaceholder({ ref: "m00423", kind: "shell output", tokens: 4213, head: "npm run build", command: "npm run build", retrieveToolName: RETRIEVE_TOOL_NAME });
    assert.ok(text.includes("[acp-stored #m00423"));
    assert.ok(text.includes("shell output"));
    assert.ok(text.includes("4,213 tok"));
    assert.ok(text.includes(`${RETRIEVE_TOOL_NAME}("m00423")`), "placeholder tells the model how to retrieve");
    assert.ok(text.includes("npm run build"));
});

test("envelope round-trip: dirty flag gates the write; reload restores the store", () => {
    const store = new SessionStore({ dir: PERSIST_TMP, debounceMs: 0 });
    _setStoreForTest(store);
    try {
        const session = getSession(`ccr-rt-${Math.random().toString(36).slice(2)}`);
        storeEffectiveCcr(session, { enabled: true, minToolTokens: 50 });
        adoptContentStore(session, turnWith(ccrConfig()).contentStore);
        const ref = Object.keys(session.contentStore!.byRef)[0]!;

        // clean store → no envelope write
        session.contentStoreDirty = false;
        store.flushSync(session);
        assert.equal(findEnvelope(PERSIST_TMP), null, "clean store must not write the envelope");

        // dirty → written; round-trip restores it verbatim
        session.contentStoreDirty = true;
        assert.ok(store.flushSync(session));
        const file = findEnvelope(PERSIST_TMP);
        assert.ok(file, "content-store.json written under the session dir");
        const fresh = getSession(session.id);
        const loaded = contentStoreOf(fresh);
        assert.equal(loaded.byRef[ref]!.rawId, "t-res");
        assert.equal(loaded.byHash[loaded.byRef[ref]!.hash], BIG_TEXT);

        // rebase reset: store cleared + dirty → file deleted
        session.contentStore = undefined;
        session.contentStoreDirty = true;
        store.flushSync(session);
        assert.equal(findEnvelope(PERSIST_TMP), null, "emptied store deletes the envelope");
    } finally {
        _setStoreForTest(new SessionStore({ enabled: false }));
        rmrf(PERSIST_TMP);
    }
});

test("flushAll retries a dirty content store after a transient write failure", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-ccr-flushall-"));
    const logs: string[] = [];
    const store = new SessionStore({ dir, debounceMs: 60_000, log: (level, msg) => logs.push(`${level}:${msg}`) });
    _setStoreForTest(store);
    try {
        const session = getSession(`ccr-flushall-${Math.random().toString(36).slice(2)}`);
        storeEffectiveCcr(session, { enabled: true, minToolTokens: 50 });
        adoptContentStore(session, turnWith(ccrConfig()).contentStore);
        assert.ok(store.flushSync(session));
        const file = findEnvelope(dir);
        assert.ok(file, "initial content-store envelope written");

        rmSync(file, { force: true });
        mkdirSync(file);
        adoptContentStore(session, turnTwoResults(ccrConfig()).contentStore);
        assert.ok(session.contentStore?.byRef.m00005, "second turn adds a new stored ref");
        store.scheduleSave(session);
        assert.equal(session.contentStoreDirty, true, "failed content-store write stays dirty for retry");
        assert.ok(logs.some((line) => line.includes("content-store write failed")), "transient write failure was observed");

        rmrf(file);
        await store.flushAll([session]);
        assert.equal(session.contentStoreDirty, false, "graceful flush retries the dirty content store");
        assert.ok(existsSync(file), "content-store envelope is restored once the transient failure clears");
        assert.ok(store.loadContentStore(session)?.byRef.m00005, "retry persists the ref added before the transient failure");
    } finally {
        store.cancelAll();
        _setStoreForTest(new SessionStore({ enabled: false }));
        rmrf(dir);
    }
});

test("#2298: boot scan silently skips co-resident CCR content-store files (no invalid-record warns)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-ccr-bootskip-"));
    try {
        const writer = new SessionStore({ dir, debounceMs: 0 });
        _setStoreForTest(writer);
        const session = getSession(`ccr-bootskip-${Math.random().toString(36).slice(2)}`);
        storeEffectiveCcr(session, { enabled: true, minToolTokens: 50 });
        adoptContentStore(session, turnWith(ccrConfig()).contentStore);
        assert.ok(writer.flushSync(session), "session + content-store envelope persisted");
        const envelope = findEnvelope(dir);
        assert.ok(envelope, "content-store envelope written next to the session JSON");

        // Fresh-process simulation: a NEW store boots over the same tree —
        // the pre-fix behavior logged one "skipping invalid record" warn per
        // content-store file here (711 in the #2293 field report).
        const logs: string[] = [];
        const booted = new SessionStore({ dir, debounceMs: 0, log: (level, msg) => logs.push(`${level}:${msg}`) });
        const loaded = await booted.boot();
        assert.ok(loaded.has(session.id), "the session itself still loads at boot");
        assert.equal(
            logs.filter((line) => line.includes("skipping invalid record")).length,
            0,
            `no invalid-record warns for the co-resident content store: ${logs.join(" | ")}`,
        );
        assert.ok(!logs.some((line) => line.includes(".content-store.json")), "content-store file never surfaces in boot logs");
    } finally {
        _setStoreForTest(new SessionStore({ enabled: false }));
        rmrf(dir);
    }
});

// #2674: the CCR content-store companion write is atomic (same-dir temp +
// rename, mirroring kernel StateStore.writeInner). Pin the contract end-to-end:
// a successful save leaves no temp orphans; a failed save preserves the previous
// envelope byte-identical and stays dirty; a crashed write (orphaned temp) leaves
// the live envelope retrievable; a hand-truncated file degrades loudly to fresh;
// and the boot sweep clears every leftover .tmp-* orphan (not just .tmp-enc-*).

function findTmpOrphans(root: string): string[] {
    const out: string[] = [];
    for (const d of readdirSync(root)) {
        const p = path.join(root, d);
        if (!statSync(p).isDirectory()) continue;
        for (const f of readdirSync(p)) {
            if (f.startsWith(".tmp-")) out.push(path.join(p, f));
        }
    }
    return out;
}

test("#2674: successful content-store save leaves no .tmp-* orphans (temp + rename)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-ccr-atomic-"));
    const store = new SessionStore({ dir, debounceMs: 0 });
    _setStoreForTest(store);
    try {
        const session = getSession(`ccr-atomic-${Math.random().toString(36).slice(2)}`);
        storeEffectiveCcr(session, { enabled: true, minToolTokens: 50 });
        adoptContentStore(session, turnWith(ccrConfig()).contentStore);
        const ref = Object.keys(session.contentStore!.byRef)[0]!;
        assert.ok(store.flushSync(session), "session + content-store persisted");
        assert.ok(findEnvelope(dir), "content-store envelope written");
        assert.deepEqual(findTmpOrphans(dir), [], "no .tmp-* orphan left behind after a successful save");
        assert.ok(store.loadContentStore(session)?.byRef[ref], "stored original still retrievable");
    } finally {
        store.cancelAll();
        _setStoreForTest(new SessionStore({ enabled: false }));
        rmrf(dir);
    }
});

// #2674: skipped on win32 — the forced failure below uses chmodSync(0o500),
// which NTFS ignores (POSIX-only); node:fs has no portable EACCES primitive, so
// the byte-identical assertion would flip there. Atomicity stays pinned on
// Windows by the no-orphan / crashed-temp / boot-sweep pins.
test("#2674: a failed content-store save leaves the previous envelope byte-identical and stays dirty", {
    skip: process.platform === "win32" ? "chmod-based EACCES injection is POSIX-only (NTFS ignores mode bits), #2674" : false,
}, () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-ccr-atomicfail-"));
    const logs: string[] = [];
    const store = new SessionStore({ dir, debounceMs: 60_000, log: (level, msg) => logs.push(`${level}:${msg}`) });
    _setStoreForTest(store);
    try {
        const session = getSession(`ccr-atomicfail-${Math.random().toString(36).slice(2)}`);
        storeEffectiveCcr(session, { enabled: true, minToolTokens: 50 });
        adoptContentStore(session, turnWith(ccrConfig()).contentStore);
        assert.ok(store.flushSync(session));
        const file = findEnvelope(dir)!;
        const protoDir = path.dirname(file);
        const v1 = readFileSync(file);

        adoptContentStore(session, turnTwoResults(ccrConfig()).contentStore);
        assert.ok(session.contentStore?.byRef.m00005, "second turn adds a new stored ref");
        chmodSync(protoDir, 0o500);
        try {
            store.scheduleSave(session);
            assert.ok(readFileSync(file).equals(v1), "previous envelope byte-identical after the failed write");
            assert.equal(session.contentStoreDirty, true, "failed save re-marks the store dirty for retry");
            assert.ok(logs.some((l) => l.includes("content-store write failed")), "the failure was warned");
            assert.deepEqual(findTmpOrphans(dir), [], "the failed temp was unlinked — none left behind");
        } finally {
            chmodSync(protoDir, 0o700);
        }
    } finally {
        store.cancelAll();
        _setStoreForTest(new SessionStore({ enabled: false }));
        rmrf(dir);
    }
});

test("#2674: a crashed content-store write (orphaned temp) leaves the live envelope retrievable", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-ccr-atomiccrash-"));
    const store = new SessionStore({ dir, debounceMs: 0 });
    _setStoreForTest(store);
    try {
        const session = getSession(`ccr-atomiccrash-${Math.random().toString(36).slice(2)}`);
        storeEffectiveCcr(session, { enabled: true, minToolTokens: 50 });
        adoptContentStore(session, turnWith(ccrConfig()).contentStore);
        const ref = Object.keys(session.contentStore!.byRef)[0]!;
        assert.ok(store.flushSync(session));
        const file = findEnvelope(dir)!;
        const liveBefore = readFileSync(file);

        // Simulate a process death BETWEEN the temp write and the rename: a
        // truncated temp sits beside the still-intact live envelope. Pre-fix the
        // crash truncated the live file itself and dropped every stored original.
        const orphan = path.join(path.dirname(file), `.tmp-${path.basename(file, ".json")}-99999-1`);
        writeFileSync(orphan, liveBefore.subarray(0, Math.floor(liveBefore.length / 2)), "utf8");
        assert.ok(existsSync(orphan), "post-crash state: truncated temp present");

        assert.ok(readFileSync(file).equals(liveBefore), "live envelope byte-identical — the crash hit the temp, not the file");
        assert.ok(store.loadContentStore(session)?.byRef[ref], "the stored original is still retrievable after the crash");
    } finally {
        store.cancelAll();
        _setStoreForTest(new SessionStore({ enabled: false }));
        rmrf(dir);
    }
});

test("#2674: a hand-truncated content-store file degrades to a fresh store, loudly warned", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-ccr-atomictrunc-"));
    const logs: string[] = [];
    const store = new SessionStore({ dir, debounceMs: 0, log: (level, msg) => logs.push(`${level}:${msg}`) });
    _setStoreForTest(store);
    try {
        const session = getSession(`ccr-atomictrunc-${Math.random().toString(36).slice(2)}`);
        storeEffectiveCcr(session, { enabled: true, minToolTokens: 50 });
        adoptContentStore(session, turnWith(ccrConfig()).contentStore);
        assert.ok(store.flushSync(session));
        const file = findEnvelope(dir)!;
        const full = readFileSync(file);

        writeFileSync(file, full.subarray(0, Math.floor(full.length / 2)), "utf8");
        const loaded = store.loadContentStore(session);
        assert.equal(loaded, null, "corrupt envelope degrades to a fresh store (retrieve misses, no crash)");
        assert.ok(logs.some((l) => l.includes("malformed, starting fresh") || l.includes("unreadable, starting fresh")), "the degradation was loudly warned");
    } finally {
        store.cancelAll();
        _setStoreForTest(new SessionStore({ enabled: false }));
        rmrf(dir);
    }
});

test("#2674: boot sweep removes leftover .tmp-* orphans (not just .tmp-enc-*)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-ccr-atomicsweep-"));
    const writer = new SessionStore({ dir, debounceMs: 0 });
    _setStoreForTest(writer);
    try {
        const session = getSession(`ccr-atomicsweep-${Math.random().toString(36).slice(2)}`);
        storeEffectiveCcr(session, { enabled: true, minToolTokens: 50 });
        adoptContentStore(session, turnWith(ccrConfig()).contentStore);
        assert.ok(writer.flushSync(session));
        const file = findEnvelope(dir)!;
        const protoDir = path.dirname(file);

        const csOrphan = path.join(protoDir, `.tmp-${path.basename(file, ".json")}-99999-1`);
        const encOrphan = `${file}.tmp-enc-99999-1700000000000`;
        writeFileSync(csOrphan, "stale content-store temp");
        writeFileSync(encOrphan, "stale codec temp");

        const booted = new SessionStore({ dir, debounceMs: 0 });
        const loaded = await booted.boot();
        assert.ok(loaded.has(session.id), "the session still loads at boot");
        assert.equal(existsSync(csOrphan), false, "leftover .tmp-* content-store temp swept");
        assert.equal(existsSync(encOrphan), false, "legacy .tmp-enc-* temp still swept");
        assert.ok(existsSync(file), "the live envelope itself is NOT swept");
    } finally {
        writer.cancelAll();
        _setStoreForTest(new SessionStore({ enabled: false }));
        rmrf(dir);
    }
});

// [#1343] Delivery-lifecycle coverage: every ack→loss path is observable
// (counter + corrective note), never silent. Sessions are in-memory
// (BILI_PERSIST=0); the durable ledger lives in session.metadata.
function seedCCR() {
    const session = getSession(`t-win-${Math.random().toString(36).slice(2)}`);
    storeEffectiveCcr(session, { enabled: true, toolName: "lookup", minToolTokens: 50 });
    adoptContentStore(session, turnWith(ccrConfig()).contentStore);
    const ref = Object.keys(session.contentStore!.byRef)[0]!;
    return { session, ref };
}

// GHSA jc6g v2: executeRetrieve no longer queues — it delivers inline. The
// lifecycle tests below exercise the SURVIVING carrier/ledger/note machinery
// against the legacy state a pre-v2 process could have left behind (an
// in-flight carrier at upgrade time, a ledger entry persisted across a
// restart), seeded directly the way old executeRetrieve did.
function seedLegacyCarrier(session: ReturnType<typeof getSession>, ref: string): void {
    session.pendingRetrievals.push({ ref, tokens: 2100, chars: 63000, queuedAt: Date.now(), ccr: true, injection: { id: `acp_retrieved_${ref}`, role: "user", contentType: "text", text: "legacy queued frame" } });
    session.metadata.ccrUndelivered = [{ ref, tokens: 2100, chars: 63000 }];
}

test("#1343 W1 restart: reload reconciles acked-but-undelivered ledger entries (counted + correctable)", () => {
    const { session, ref } = seedCCR();
    // Legacy pre-v2 state across a restart: the durable ledger survived, the
    // in-memory carrier did not (v2 delivery is the tool result itself).
    session.metadata.ccrUndelivered = [{ ref, tokens: 2100, chars: 63000 }];
    // Production ordering: persist's load arms ccrReconcilePending, then
    // getSession() clears `restored` BEFORE prepare runs the reconcile — so
    // the flag must fire even with restored === false (#1343 review).
    session.ccrReconcilePending = true;
    session.restored = false;
    reconcileReloadedRetrievals(session);
    assert.equal(session.ccrReconcilePending, false, "one-shot: consumed by the first reconcile");
    assert.equal(session.pendingRetrievals.length, 0);
    assert.deepEqual(session.metadata.ccrUndelivered, [], "ledger cleared after reconciliation");
    assert.equal(session.stats.retrieveDropped, 1, "loss counted, not silent");
    const snap = snapshotRetrievalNotes(session);
    const note = renderRetrievalNotes(snap);
    assert.ok(note && note.includes(ref), `corrective names the lost ref: ${note}`);
    assert.equal(snapshotRetrievalNotes(session).length, 1, "snapshot does not consume (#1457)");
    commitRetrievalNotes(session, snap.map((n) => n.id));
    assert.equal(renderRetrievalNotes(snapshotRetrievalNotes(session)), null, "committed notes are gone");
});

test("#1343 W1b restart: a re-retrieved ref with a live carrier is left for normal delivery", () => {
    const { session, ref } = seedCCR();
    seedLegacyCarrier(session, ref); // a live legacy carrier at upgrade time
    session.ccrReconcilePending = true;
    session.restored = false;
    reconcileReloadedRetrievals(session);
    assert.equal(session.pendingRetrievals.length, 1, "live carrier survives reconcile");
    assert.equal(session.stats.retrieveDropped, 0, "nothing lost while a carrier exists");
});

test("#1343 W2 post-drain failure: snapshot keeps items until drop; failure is dropped-and-logged (never vanishes)", () => {
    const { session, ref } = seedCCR();
    seedLegacyCarrier(session, ref);
    const attached = snapshotPendingRetrievals(session);
    assert.equal(attached.length, 1);
    assert.equal(session.pendingRetrievals.length, 1, "snapshot does not remove");
    dropRetrievals(session, attached.map((i) => i.ref), "upstream network failure");
    assert.equal(session.pendingRetrievals.length, 0);
    assert.deepEqual(session.metadata.ccrUndelivered, []);
    assert.equal(session.stats.retrieveDropped, 1);
    assert.ok((renderRetrievalNotes(snapshotRetrievalNotes(session)) ?? "").includes(ref));
    dropRetrievals(session, [ref], "upstream network failure");
    assert.equal(session.stats.retrieveDropped, 1, "idempotent: no double-count");
});

test("#1343 W3 disarm: pending deliveries terminate observably; no stale flush after re-arm", () => {
    const { session, ref } = seedCCR();
    seedLegacyCarrier(session, ref);
    assert.equal(session.pendingRetrievals.length, 1);
    storeEffectiveCcr(session, undefined);
    assert.equal(session.pendingRetrievals.length, 0, "carrier terminated");
    assert.deepEqual(session.metadata.ccrUndelivered, []);
    assert.equal(session.stats.retrieveDropped, 1);
    assert.ok((renderRetrievalNotes(snapshotRetrievalNotes(session)) ?? "").includes("disarmed"));
    storeEffectiveCcr(session, { enabled: true, toolName: "lookup", minToolTokens: 50 });
    assert.equal(snapshotPendingRetrievals(session).length, 0, "no stale injection after re-arm (#1273)");
});

test("#1343 W4 TTL: an old queued retrieval expires loudly; range-restore riders are exempt", () => {
    const { session, ref } = seedCCR();
    seedLegacyCarrier(session, ref);
    session.pendingRetrievals[0]!.queuedAt = Date.now() - 11 * 60 * 1000;
    session.pendingRetrievals.push({ ref: "range_b0_1-2", tokens: 0, chars: 10, queuedAt: Date.now() - 99 * 60 * 1000, ccr: false, injection: { id: "acp_range_x", role: "system", contentType: "text", text: "restored" } });
    pruneExpiredRetrievals(session);
    assert.equal(session.pendingRetrievals.length, 1, "only the expired CCR item dropped");
    assert.equal(session.pendingRetrievals[0]!.ref, "range_b0_1-2", "restore rider survives TTL");
    assert.equal(session.stats.retrieveDropped, 1, "only CCR counted");
    const note = renderRetrievalNotes(snapshotRetrievalNotes(session));
    assert.ok(note && note.includes(ref));
    assert.ok(!note!.includes("range_b0"), "exempt restore rider produces no note");
});

test("#1343 two-riders: commit counts only CCR; range-restore riders are removed but uncounted", () => {
    const { session, ref } = seedCCR();
    executeRetrieve({ ref }, session);
    session.pendingRetrievals.push({ ref: "range_b0_3-4", tokens: 0, chars: 5, queuedAt: Date.now(), ccr: false, injection: { id: "acp_range_y", role: "system", contentType: "text", text: "restored" } });
    commitRetrievals(session, [ref, "range_b0_3-4"]);
    assert.equal(session.stats.retrieveDelivered, 1, "restore rider not counted as a delivery");
    assert.equal(session.pendingRetrievals.length, 0, "both carriers removed at outcome");
});

test("#1343 proxy lane: drain still settles legacy carriers (delivered); a v2 retrieve settles inline", () => {
    const { session, ref } = seedCCR();
    seedLegacyCarrier(session, ref);
    const injections = drainPendingRetrievals(session);
    assert.equal(injections.length, 1, "legacy carrier drains on the proxy lane");
    assert.equal(injections[0]!.id, `acp_retrieved_${ref}`);
    assert.equal(session.stats.retrieveDelivered, 1, "proxy drain commits as delivered");
    assert.equal(session.stats.retrieveDropped, 0);
    assert.equal(drainPendingRetrievals(session).length, 0);
    // v2: a fresh retrieve is delivered by the tool result alone — no drain needed
    const out = executeRetrieve({ ref }, session).text;
    assert.ok(out.includes(BIG_TEXT.slice(0, 80)), "v2 tool result carries the original");
    assert.equal(session.stats.retrieveDelivered, 2, "inline retrieve counts as delivered immediately");
    assert.equal(session.pendingRetrievals.length, 0, "v2 retrieve queues nothing");
});

// ---- [#1457] corrective-note lifecycle: snapshot → attach → commit-on-2xx ----

test("#1457 drop buffers an id'd persistent note; snapshot renders without consuming", () => {
    const { session, ref } = seedCCR();
    seedLegacyCarrier(session, ref);
    const attached = snapshotPendingRetrievals(session);
    assert.equal(attached.length, 1);
    dropRetrievals(session, attached.map((i) => i.ref), "upstream network failure");
    const notes = session.metadata.ccrDropNotes as Array<{ id: string; refs: string[]; reason: string; createdAt: number }>;
    assert.equal(notes.length, 1, "one persistent correction note per loss event");
    assert.ok(typeof notes[0]!.id === "string" && notes[0]!.id.length > 0, "stable id assigned once at creation");
    assert.deepEqual(notes[0]!.refs, [ref]);
    assert.equal(notes[0]!.reason, "upstream network failure");
    assert.equal(typeof notes[0]!.createdAt, "number");

    const s1 = snapshotRetrievalNotes(session);
    const s2 = snapshotRetrievalNotes(session);
    assert.equal(s1.length, 1);
    assert.equal(s2.length, 1, "repeated snapshots do not consume");
    assert.equal(s2[0]!.id, s1[0]!.id, "same id across snapshots (stable across retries/restarts)");

    const text = renderRetrievalNotes(s1)!;
    assert.ok(text.includes(ref));
    assert.ok(text.includes("NOT delivered"));
    assert.ok(text.includes("Re-issue acp_retrieve"));
});

test("#1457 failed request keeps the note pending; next success delivers it exactly once", () => {
    const { session, ref } = seedCCR();
    seedLegacyCarrier(session, ref);
    dropRetrievals(session, snapshotPendingRetrievals(session).map((i) => i.ref), "upstream HTTP 503");

    // Request A attaches the note but upstream rejects → NO commit.
    const snapA = snapshotRetrievalNotes(session);
    assert.equal(snapA.length, 1);
    assert.equal(snapshotRetrievalNotes(session).length, 1, "note still pending after the failed request");

    // Request B re-carries the SAME note; upstream accepts → commit.
    const snapB = snapshotRetrievalNotes(session);
    assert.equal(snapB[0]!.id, snapA[0]!.id, "the re-carried note keeps its identity");
    commitRetrievalNotes(session, snapB.map((n) => n.id));
    assert.equal(renderRetrievalNotes(snapshotRetrievalNotes(session)), null, "delivered once, then gone");
    assert.equal(session.stats.retrieveDropped, 1, "note lifecycle never re-counts the loss");
    assert.equal(session.stats.retrieveDelivered ?? 0, 0, "a correction is not a delivery");
});

test("#1457 concurrency: committing a stale snapshot cannot remove notes created later", () => {
    const session = getSession(`t-conc-${Math.random().toString(36).slice(2)}`);
    storeEffectiveCcr(session, { enabled: true, toolName: "lookup", minToolTokens: 50 });
    adoptContentStore(session, turnTwoResults(ccrConfig()).contentStore);
    const [ref, ref2] = Object.keys(contentStoreOf(session).byRef).sort();
    assert.notEqual(ref2, ref, "two distinct oversized results ⇒ two distinct refs");

    // Loss event A → note A; request A snapshots it while still in flight…
    seedLegacyCarrier(session, ref);
    dropRetrievals(session, [ref], "upstream network failure");
    const stale = snapshotRetrievalNotes(session);
    assert.equal(stale.length, 1);
    // …and loss event B lands before request A settles.
    seedLegacyCarrier(session, ref2!);
    dropRetrievals(session, [ref2!], "upstream HTTP 500");
    const current = snapshotRetrievalNotes(session);
    assert.equal(current.length, 2);
    assert.notEqual(current[1]!.id, stale[0]!.id);

    commitRetrievalNotes(session, stale.map((n) => n.id));
    const after = snapshotRetrievalNotes(session);
    assert.equal(after.length, 1, "only the committed note removed");
    assert.equal(after[0]!.id, current[1]!.id, "later note untouched by the stale commit");
    commitRetrievalNotes(session, stale.map((n) => n.id));
    assert.equal(snapshotRetrievalNotes(session).length, 1, "double-commit is a no-op");
    commitRetrievalNotes(session, []);
    assert.equal(snapshotRetrievalNotes(session).length, 1, "empty id set is a no-op");
});

test("#1457 cap: the note buffer is bounded; oldest evicted first", () => {
    const { session, ref } = seedCCR();
    const filler: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 64; i++) filler.push({ refs: [`m999${String(i).padStart(2, "0")}`], reason: "legacy filler" });
    session.metadata.ccrDropNotes = filler;
    seedLegacyCarrier(session, ref);
    dropRetrievals(session, snapshotPendingRetrievals(session).map((i) => i.ref), "upstream HTTP 500");
    const notes = session.metadata.ccrDropNotes as Array<{ refs: string[] }>;
    assert.equal(notes.length, 64, "buffer stays bounded at the cap");
    assert.ok(!notes.some((n) => n.refs[0] === "m99900"), "oldest evicted first");
    assert.ok(notes.some((n) => n.refs[0] === "m99963"), "newest filler kept");
    assert.ok(notes.some((n) => n.refs[0] === ref), "fresh note kept");
});

test("#1457 legacy pre-fix notes (no id) ride the same path and clear on first confirmed delivery", () => {
    const { session } = seedCCR();
    session.metadata.ccrDropNotes = [{ refs: ["m00100"], reason: "persisted before ids existed" }];
    const snap = snapshotRetrievalNotes(session);
    assert.equal(snap.length, 1);
    assert.equal(snap[0]!.id, "", "missing id normalizes to ''");
    assert.ok(renderRetrievalNotes(snap)!.includes("m00100"));
    commitRetrievalNotes(session, snap.map((n) => n.id));
    assert.equal(renderRetrievalNotes(snapshotRetrievalNotes(session)), null, "legacy note clears on first confirmed delivery");
});

test("#1457 notes survive a restart (metadata round-trip through the session envelope)", () => {
    const store = new SessionStore({ dir: PERSIST_TMP, debounceMs: 0 });
    _setStoreForTest(store);
    try {
        const session = getSession(`ccr-note-${Math.random().toString(36).slice(2)}`);
        storeEffectiveCcr(session, { enabled: true, minToolTokens: 50 });
        adoptContentStore(session, turnWith(ccrConfig()).contentStore);
        const ref = Object.keys(session.contentStore!.byRef)[0]!;
        seedLegacyCarrier(session, ref);
        dropRetrievals(session, snapshotPendingRetrievals(session).map((i) => i.ref), "upstream network failure");
        const before = snapshotRetrievalNotes(session);
        assert.equal(before.length, 1);
        store.flushSync(session);

        const reloaded = getSession(session.id);
        const after = snapshotRetrievalNotes(reloaded);
        assert.equal(after.length, 1, "note survives the reload");
        assert.equal(after[0]!.id, before[0]!.id, "stable id survives the restart");
        assert.ok(renderRetrievalNotes(after)!.includes(ref));
    } finally {
        _setStoreForTest(new SessionStore({ enabled: false }));
    }
});

function findEnvelope(root: string): string | null {
    for (const d of readdirSync(root)) {
        const p = path.join(root, d);
        if (!statSync(p).isDirectory()) continue;
        for (const f of readdirSync(p)) {
            if (f.endsWith(".content-store.json")) return path.join(p, f);
        }
    }
    return null;
}

test("AC-R3-K3: ccr.retrieveInlineTokens merges across levels, propagates through applyCompressSettings, and governs executeRetrieve inline vs file export", () => {
    const asCcr = (ccr: CcrSettings) => ({ ccr: ccr as NonNullable<Parameters<typeof applyCompressSettings>[2]["ccr"]> });

    // 1. Three-level cascade merge (global -> provider -> model)
    const merged = mergeCompress(
        asCcr({ enabled: true, retrieveInlineTokens: 5000 }),
        asCcr({ minToolTokens: 200 }),
        asCcr({ retrieveInlineTokens: 120 }),
    );
    assert.equal((merged.ccr as CcrSettings | undefined)?.retrieveInlineTokens, 120, "model level overrides global retrieveInlineTokens");
    assert.equal(merged.ccr?.minToolTokens, 200, "provider minToolTokens preserved");
    assert.equal(merged.ccr?.enabled, true, "global enabled preserved");

    // 2. applyCompressSettings propagation + default/invalid fallback to 4000
    const cfgDefault = applyCompressSettings(defaultConfig(200_000), 200_000, asCcr({ enabled: true, minToolTokens: 50 }));
    assert.equal(cfgDefault.ccr?.retrieveInlineTokens, 4000, "unset retrieveInlineTokens defaults to 4000");

    const cfgLow = applyCompressSettings(defaultConfig(200_000), 200_000, asCcr({ enabled: true, minToolTokens: 50, retrieveInlineTokens: 120 }));
    assert.equal(cfgLow.ccr?.retrieveInlineTokens, 120);

    const cfgHigh = applyCompressSettings(defaultConfig(200_000), 200_000, asCcr({ enabled: true, minToolTokens: 50, retrieveInlineTokens: 10_000 }));
    assert.equal(cfgHigh.ccr?.retrieveInlineTokens, 10_000);

    const cfgInvalid = applyCompressSettings(defaultConfig(200_000), 200_000, asCcr({ enabled: true, retrieveInlineTokens: -10 }));
    assert.equal(cfgInvalid.ccr?.retrieveInlineTokens, 4000, "invalid negative retrieveInlineTokens falls back to default 4000");

    const runWithText = (sessionTag: string, text: string, cfg: ReturnType<typeof applyCompressSettings>) => {
        const core = createCore();
        const turn = core.processTurn({
            messages: [
                { id: "u1", role: "user", contentType: "text", text: "run command" },
                { id: "c1", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "call_1", text: "{}" },
                { id: "r1", role: "tool", contentType: "tool-result", toolName: "bash", toolCallId: "call_1", text },
            ],
            state: createInitialState(),
            config: cfg,
            tokenCount: 0,
            renderTags: "text-only",
        });
        const session = getSession(`${sessionTag}-${Math.random().toString(36).slice(2)}`);
        storeEffectiveCcr(session, cfg.ccr);
        adoptContentStore(session, turn.contentStore);
        const ref = Object.keys(contentStoreOf(session).byRef)[0]!;
        return { session, ref, res: executeRetrieve({ ref }, session) };
    };

    // 3. Low retrieveInlineTokens (120): ~500-token payload overflows to disk file export instead of staying inline
    const medText = "medium payload line for export check\n".repeat(60); // ~555 tok (<4000, >=120)
    const lowRun = runWithText("t-k3-low", medText, cfgLow);
    assert.equal(lowRun.res.outcome, "success");
    assert.ok(lowRun.res.text.includes("<acp-retrieved-file"), `retrieveInlineTokens=120 must export ~555-tok payload: ${lowRun.res.text}`);
    const matchPath = /path="([^"]+)"/.exec(lowRun.res.text);
    assert.ok(matchPath?.[1] && existsSync(matchPath[1]), "exported file must exist on disk");
    assert.equal(readFileSync(matchPath![1]!, "utf8"), medText, "exported file content must be byte-exact");

    // 4. High retrieveInlineTokens (10000): ~6000-token payload stays inline instead of overflowing at default 4000
    const largeText = "large payload line staying inline under 10k cap\n".repeat(500); // ~6000 tok (>=4000, <10000)
    const highRun = runWithText("t-k3-high", largeText, cfgHigh);
    assert.equal(highRun.res.outcome, "success");
    assert.ok(!highRun.res.text.includes("<acp-retrieved-file"), "retrieveInlineTokens=10000 must keep ~6000-tok payload inline");
    assert.ok(highRun.res.text.includes("<acp-retrieved "), "inline retrieval frame expected");
    assert.ok(highRun.res.text.includes(largeText.slice(0, 120)), "full payload returned inline");

    // 5. Default (unset -> 4000): same ~6000-token payload overflows to file export as before
    const defaultRun = runWithText("t-k3-default", largeText, cfgDefault);
    assert.equal(defaultRun.res.outcome, "success");
    assert.ok(defaultRun.res.text.includes("<acp-retrieved-file"), "unset retrieveInlineTokens must preserve 4000-tok default export");
});

test("commitRetrievalsWithRollback + rollbackCommittedRetrievals restores deferredProxy, ccrDropNotes, and lost CCR refs", () => {
    const { session, ref } = seedCCR();
    seedLegacyCarrier(session, ref);
    session.pendingRetrievals.push({
        ref: "acp_deferred_rb_1",
        tokens: 25,
        chars: 100,
        queuedAt: Date.now(),
        ccr: false,
        deferredProxy: true,
        injection: { id: "acp_deferred_rb_1", role: "user", contentType: "text", text: "[bili · acp_status result]\nfirst" },
    });
    session.metadata.ccrDropNotes = [
        { id: "note-old", refs: ["m00099"], reason: "earlier failure", createdAt: 100 },
    ];

    assert.equal(commitRetrievalsWithRollback(session, ["nonexistent"], ["no-such-note"]), undefined);

    const rb = commitRetrievalsWithRollback(session, ["acp_deferred_rb_1", ref], ["note-old"]);
    assert.ok(rb !== undefined, "matching commit must produce a rollback snapshot");
    assert.equal(session.pendingRetrievals.length, 0);
    assert.equal(session.metadata.ccrDropNotes, undefined);
    assert.equal(session.stats.retrieveDelivered, 1);

    // Concurrent new deferred item + new drop note arrive while response is streaming.
    session.pendingRetrievals.push({
        ref: "acp_deferred_new",
        tokens: 10,
        chars: 40,
        queuedAt: Date.now(),
        ccr: false,
        deferredProxy: true,
        injection: { id: "acp_deferred_new", role: "user", contentType: "text", text: "[bili · acp_status result]\nsecond" },
    });

    const rolledBack = rollbackCommittedRetrievals(session, rb!, "upstream stream truncated");
    assert.equal(rolledBack, true);
    assert.deepEqual(
        session.pendingRetrievals.map((p) => p.ref),
        ["acp_deferred_rb_1", "acp_deferred_new"],
        "restored deferredProxy item must prepend ahead of concurrent entries without duplication",
    );
    assert.equal(session.stats.retrieveDelivered, 0, "CCR delivered count must roll back");
    assert.equal(session.stats.retrieveDropped, 1, "lost CCR item must count as dropped");
    const notes = snapshotRetrievalNotes(session);
    assert.equal(notes.length, 2, "both old restored note and new CCR drop note must exist");
    assert.equal(notes[0]!.id, "note-old");
    assert.ok(notes[1]!.refs.includes(ref));
    assert.equal(notes[1]!.reason, "upstream stream truncated");
});
