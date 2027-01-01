import { test } from "node:test";
import assert from "node:assert/strict";
import type http from "node:http";
import { buildStoredPlaceholder, createContentStore, createCore, defaultConfig, defaultCountTokens, resolvePrompts, storeOriginal, type CoreMessage } from "acp-kernel";
import type { GoogleRequestBody } from "acp-kernel/wire";
import { commandPreviewReuse, commandReuse, confirmIngress, confirmReturns, contextFeedbackSummary, projectedIngress, recordIngressArchive, recordRetrieveResponse, type ReturnFeedback } from "../src/context-feedback.ts";
import { getCacheLedger } from "../src/cache-ledger.ts";
import { adoptContentStore, executeRetrieve, rebindClaimedMessageRefs, storeEffectiveCcr } from "../src/ccr-store.ts";
import { createSession, resetSessionCompression } from "../src/session.ts";
import { _resetStoreForTest, _setStoreForTest, SessionStore } from "../src/persist.ts";
import { prepareGoogle, prepareGoogleCountTokens } from "../src/server/prepare-google.ts";
import { loadOptions } from "../src/config.ts";

function instruction(id: string): CoreMessage {
    return { id, role: "user", contentType: "text", text: "请继续检查" };
}

const excerpt = "alpha\nbeta\n" + "detail ".repeat(400);
function store() {
    return storeOriginal(createContentStore(), {
        ref: "m00002", rawId: "private-source", kind: "shell output", toolName: "run_command",
        text: excerpt, tokens: defaultCountTokens(excerpt), head: "private-head", command: "private-command",
    });
}

function accept(session: ReturnType<typeof createSession>, measured = false) {
    const entry = session.contentStore!.byRef.m00002!;
    const text = buildStoredPlaceholder({ ...entry, tokens: Math.round(entry.tokens), ref: "m00002", retrieveToolName: "acp_retrieve" });
    const receipt = projectedIngress(session.metadata, session.contentStore, [{ id: entry.rawId, role: "tool", contentType: "tool-result", text }]);
    if (measured) getCacheLedger(session).sampleSeq++;
    return confirmIngress(session.metadata, receipt);
}

test("grouped command previews stay in archive and read totals but never train the command floor", () => {
    const session = createSession("feedback-command");
    const source = store();
    source.byRef.m00002!.previewTier = "command";
    source.byRef.m00002!.preview = "grouped output";
    adoptContentStore(session, source, "ingress", "scope");
    assert.equal(accept(session, true), true);
    const samples = () => commandReuse(session.metadata, "scope", new Set([1]));
    assert.deepEqual(samples(), { shellSamples: 0, shellReused: 0 });
    executeRetrieve({ ref: "m00002", lineStart: 1, lineEnd: 1 }, session, [instruction("u1")]);
    assert.deepEqual(samples(), { shellSamples: 0, shellReused: 0 });
    const summary = contextFeedbackSummary(session.metadata)!;
    assert.deepEqual(summary.tools, [{ kind: "shell", archived: 1, reused: 1 }]);
    assert.equal(summary.effectiveReads, 1);
    assert.ok(summary.layers.ccr.saved > 0 && summary.layers.ccr.returned > 0);
});

test("preview feedback requires delivery and a real inline payload, isolates scope and groups parallel results", () => {
    const session = createSession("feedback-preview-samples");
    const { metadata } = session;
    const source = store();
    const entry = source.byRef.m00002!;
    entry.previewTier = "command";
    entry.preview = "grouped output";
    const samples = () => commandPreviewReuse(metadata, "scope", new Set([1]));
    adoptContentStore(session, source, "ingress", "scope");
    assert.equal(samples().samples, 0);
    assert.ok(accept(session, true));
    const saved = samples().saved;
    assert.ok(saved > 0);
    assert.deepEqual(samples(), { samples: 1, reused: 0, saved, returned: 0 });
    const user = [instruction("actual-turn")];
    const events: ReturnFeedback[] = [];
    recordRetrieveResponse(metadata, user, entry, "export", null, events);
    assert.equal(samples().samples, 1);
    assert.ok(confirmReturns(metadata, events));
    assert.equal(samples().samples, 0, "a pointer without a real read is neutral");
    recordRetrieveResponse(metadata, user, entry, "not found", "", events);
    assert.ok(confirmReturns(metadata, events));
    assert.equal(samples().samples, 0);
    recordRetrieveResponse(metadata, user, entry, excerpt, excerpt, events);
    assert.equal(samples().reused, 0);
    assert.ok(confirmReturns(metadata, events));
    assert.equal(confirmReturns(metadata, events), false);
    metadata.contextFeedback = JSON.parse(JSON.stringify(metadata.contextFeedback));
    assert.deepEqual(samples(), { samples: 1, reused: 1, saved, returned: defaultCountTokens(excerpt) });
    assert.equal(commandPreviewReuse(metadata, "other", new Set([1])).samples, 0);
    assert.equal(commandPreviewReuse(metadata, "scope", new Set([2])).samples, 0);
    assert.doesNotMatch(JSON.stringify(metadata.contextFeedback), /private-|alpha|grouped|actual-turn/);

    const parallel = createSession("feedback-preview-parallel");
    const paired = storeOriginal(source, { ...entry, rawId: "second", ref: "m00003", text: excerpt });
    adoptContentStore(parallel, paired, "ingress", "scope");
    const projected = Object.entries(paired.byRef).map(([ref, value]) => ({
        id: value.rawId, role: "tool" as const, contentType: "tool-result" as const,
        text: buildStoredPlaceholder({ ...value, ref, retrieveToolName: "acp_retrieve" }),
    }));
    const receipt = projectedIngress(parallel.metadata, paired, projected);
    getCacheLedger(parallel).sampleSeq++;
    assert.ok(confirmIngress(parallel.metadata, receipt));
    for (const value of Object.values(paired.byRef)) recordRetrieveResponse(parallel.metadata, user, value, excerpt, excerpt);
    const batch = commandPreviewReuse(parallel.metadata, "scope", new Set([1]));
    assert.deepEqual(batch, { samples: 1, reused: 1, saved: saved * 2, returned: defaultCountTokens(excerpt) * 2 });
});

test("a confirmed export costs tokens but stays neutral until a real read, including after replay and export failure", () => {
    const session = createSession("feedback-export");
    const { metadata } = session;
    storeEffectiveCcr(session, { enabled: true, retrieveInlineTokens: 100 });
    adoptContentStore(session, store(), "ingress", "scope");
    assert.equal(accept(session, true), true);
    const ref = "m00002";
    const messages = [instruction("private-turn")];
    const samples = () => commandReuse(metadata, "scope", new Set([1]));
    const pending: ReturnFeedback[] = [];
    const pointer = executeRetrieve({ ref }, session, messages, pending);
    assert.ok(pointer.exportedPath);
    assert.match(pointer.text, /acp-retrieved-file/);
    assert.deepEqual(samples(), { shellSamples: 1, shellReused: 0 });
    assert.equal(contextFeedbackSummary(metadata)?.layers.ccr.returned, 0);
    assert.equal(confirmReturns(structuredClone(metadata), pending), false);
    assert.equal(confirmReturns(metadata, pending), true);
    assert.equal(confirmReturns(metadata, pending), false);
    const serialized = JSON.stringify(metadata.contextFeedback);
    assert.doesNotMatch(serialized, /private-|alpha|m00002|retrieve[\\/]/);
    metadata.contextFeedback = JSON.parse(serialized);
    const summary = contextFeedbackSummary(metadata)!;
    assert.equal(summary.effectiveReads, 0);
    assert.equal(summary.layers.ccr.returned, defaultCountTokens(pointer.text));
    assert.deepEqual(summary.tools, [{ kind: "shell", archived: 1, reused: 0 }]);
    assert.deepEqual(samples(), { shellSamples: 0, shellReused: 0 });
    const previous = process.env.XDG_STATE_HOME;
    try {
        // An existing file cannot be a parent directory for another export.
        process.env.XDG_STATE_HOME = pointer.exportedPath;
        assert.equal(executeRetrieve({ ref }, session, messages, pending).outcome, "failure");
        assert.equal(confirmReturns(metadata, pending), false);
        assert.deepEqual(contextFeedbackSummary(metadata), summary);
        const misses = ["absent-a", "absent-b"].map(pattern => executeRetrieve({ ref, pattern }, session, messages).text);
        assert.deepEqual(samples(), { shellSamples: 0, shellReused: 0 });
        const fallback = executeRetrieve({ ref, lineStart: 1, lineEnd: 1 }, session, messages, pending);
        assert.match(fallback.text, /alpha/);
        assert.equal(fallback.exportedPath, undefined);
        assert.equal(confirmReturns(metadata, pending), true);
        assert.equal(confirmReturns(metadata, pending), false);
        const costs = [pointer.text, ...misses, fallback.text].reduce((n, text) => n + defaultCountTokens(text), 0);
        assert.equal(contextFeedbackSummary(metadata)?.layers.ccr.returned, costs);
    } finally {
        if (previous === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = previous;
    }
    assert.deepEqual(samples(), { shellSamples: 1, shellReused: 1 });
    const later = executeRetrieve({ ref }, session, messages);
    assert.ok(later.exportedPath);
    assert.deepEqual(samples(), { shellSamples: 1, shellReused: 1 });
    assert.equal(contextFeedbackSummary(metadata)?.effectiveReads, 1);
});

test("feedback counts distinct source/turn reads but charges every returned page; raw counters stay compatible", () => {
    const session = createSession("feedback-reads");
    storeEffectiveCcr(session, { enabled: true, retrieveInlineTokens: 5000 });
    const source = store();
    adoptContentStore(session, source, "ingress");
    assert.equal(accept(session), true);
    adoptContentStore(session, source, "ingress");
    assert.equal(accept(session), false);
    session.lastMessages = [instruction("turn-a")];
    const get = (slice: object) => executeRetrieve({ ref: "m00002", ...slice }, session).text;
    const empty = [get({ lineStart: 200 }), get({ pattern: "never_there" })];
    assert.equal(session.stats.retrieveHits, 2);
    assert.equal(contextFeedbackSummary(session.metadata)?.effectiveReads, 0);
    const pages = [get({ lineStart: 1, lineEnd: 1 })];
    session.lastMessages.push({ ...instruction("tool-response"), contentType: "tool-result" }, instruction("acp_loop_10"));
    pages.push(get({ lineStart: 2, lineEnd: 2 }));
    const restored = JSON.parse(JSON.stringify(session.metadata));
    const first = contextFeedbackSummary(restored)!;
    assert.equal(first.effectiveReads, 1);
    assert.deepEqual(first.tools, [{ kind: "shell", archived: 1, reused: 1 }]);
    assert.equal(first.layers.ccr.returned, [...empty, ...pages].reduce((n, s) => n + defaultCountTokens(s), 0));
    assert.equal(first.layers.ccr.net, first.layers.ccr.saved - first.layers.ccr.returned);
    assert.doesNotMatch(JSON.stringify(restored.contextFeedback), /private-|alpha|turn-a|请继续/);
    // The loop must use its own request view, even after another request won the session snapshot.
    session.lastMessages.push(instruction("turn-b"));
    executeRetrieve({ ref: "m00002", lineStart: 1 }, session, [instruction("turn-a")]);
    assert.equal(contextFeedbackSummary(session.metadata)?.effectiveReads, 1);
    get({});
    assert.equal(contextFeedbackSummary(session.metadata)?.effectiveReads, 2);
    assert.equal(contextFeedbackSummary(session.metadata)?.tools[0]?.reused, 1);
    resetSessionCompression(session);
    assert.equal(contextFeedbackSummary(session.metadata), undefined);
});

test("notifications and a fold re-anchor keep the original source and turn; dispatches start a turn", () => {
    const session = createSession("feedback-rebind");
    const source = store();
    const ref = "m00002";
    const rawId = source.byRef[ref]!.rawId;
    session.state.messageRefs = { byRaw: { [rawId]: ref }, byRef: { [ref]: rawId } };
    adoptContentStore(session, source, "ingress");
    assert.equal(accept(session), true);
    const messages = [instruction("real-turn")];
    const read = () => executeRetrieve({ ref, lineStart: 1, lineEnd: 1 }, session, messages);
    rebindClaimedMessageRefs(session, new Map([[rawId, ["rebound"]]]), new Map([["rebound", instruction("rebound")]]));
    read();
    assert.equal(contextFeedbackSummary(session.metadata)?.tools[0]?.reused, 1);
    rebindClaimedMessageRefs(session, new Map([["rebound", ["rebound-again"]]]), new Map());
    messages.push({ ...instruction("notice"), text: "<acp id='x'>m00003</acp>\nThe following is a <SYSTEM_MESSAGE>\n<SYSTEM_MESSAGE>SessionStart</SYSTEM_MESSAGE>" });
    read();
    assert.equal(contextFeedbackSummary(session.metadata)?.effectiveReads, 1);
    messages.splice(0, messages.length, { ...instruction("delegation"), text: "<SYSTEM_MESSAGE>\n[Message] sender=parent content=Check the outputs\n</SYSTEM_MESSAGE>" });
    executeRetrieve({ ref, lineStart: 2, lineEnd: 2 }, session, messages);
    assert.equal(contextFeedbackSummary(session.metadata)?.effectiveReads, 2);
});

test("uncommitted transforms stay neutral and same-ref backup upgrades train once with integral savings", () => {
    const session = createSession("feedback-commit");
    const source = store();
    const entry = source.byRef.m00002!;
    entry.tokens += 0.25;
    const backup = structuredClone(source);
    backup.byRef.m00002!.foldBackupOnly = true;
    adoptContentStore(session, backup, "ingress");
    assert.equal(contextFeedbackSummary(session.metadata), undefined);
    adoptContentStore(session, source, "ingress");
    assert.deepEqual(contextFeedbackSummary(session.metadata)?.tools, []);
    assert.equal(contextFeedbackSummary(session.metadata)?.layers.ccr.saved, 0);
    assert.equal(accept(session), true);
    assert.deepEqual(contextFeedbackSummary(session.metadata)?.tools, [{ kind: "shell", archived: 1, reused: 0 }]);
    assert.ok(Number.isSafeInteger(contextFeedbackSummary(session.metadata)?.layers.ccr.saved));
});

test("incremental file previews account for savings and inline returns in CCR even on excluded tools", () => {
    const session = createSession("feedback-delta");
    const source = store();
    Object.assign(source.byRef.m00002!, {
        kind: "file read", toolName: "view_file", previewTier: "diff", preview: "delta",
        baseId: "private-original-id", reprojectExcluded: true,
    });
    adoptContentStore(session, source, "ingress", "scope");
    assert.ok(accept(session, true));
    const read = executeRetrieve({ ref: "m00002", lineStart: 1, lineEnd: 1 }, session, [instruction("u1")]);
    const summary = contextFeedbackSummary(session.metadata)!;
    assert.deepEqual(summary.tools, [{ kind: "read", archived: 1, reused: 1 }]);
    assert.ok(summary.layers.ccr.saved > 0);
    assert.equal(summary.layers.ccr.returned, defaultCountTokens(read.text));
    assert.equal(summary.layers.prune.returned, 0);
    assert.doesNotMatch(JSON.stringify(session.metadata.contextFeedback), /private-|alpha/);
});

test("only ingress archives train reuse; prune rollbacks, fold backups and file pointers are separate", () => {
    const metadata: Record<string, unknown> = { batchPrune: { totalSavedTokens: 500 } };
    const entry = store().byRef.m00002!;
    const messages = [instruction("u1")];
    const pruned = { ...entry, reprojectExcluded: true as const };
    const backup = { ...entry, foldBackupOnly: true as const };
    for (const e of [pruned, backup]) recordIngressArchive(metadata, e, "stub");
    recordRetrieveResponse(metadata, messages, pruned, "file pointer", null);
    recordRetrieveResponse(metadata, messages, backup, "slice", "abc");
    const summary = contextFeedbackSummary(metadata)!;
    assert.deepEqual(summary.tools, []);
    assert.equal(summary.effectiveReads, 1);
    assert.equal(summary.layers.prune.net, 500 - defaultCountTokens("file pointer"));
    assert.equal(summary.layers.fold.returned, defaultCountTokens("slice"));
    assert.equal(summary.layers.ccr.saved, 0);
    delete metadata.batchPrune;
    assert.equal(contextFeedbackSummary(metadata)?.layers.prune.saved, 0);
});

test("Google preparation learns only new ingress archives, never countTokens or repeated history", async t => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    t.after(_resetStoreForTest);
    const session = createSession("feedback-google");
    const core = createCore();
    const config = defaultConfig(512000);
    storeEffectiveCcr(session, { enabled: true, minToolTokens: 100 });
    const body: GoogleRequestBody = { contents: [
        { role: "user", parts: [{ text: "review the output" }] },
        { role: "model", parts: [{ functionCall: { name: "run_command", args: { CommandLine: "test" } } }] },
        { role: "user", parts: [{ functionResponse: { name: "run_command", response: { output: excerpt } } }] },
    ] };
    const send = () => prepareGoogle(structuredClone(body), loadOptions({}), core, config, resolvePrompts(), {}, () => {},
        session, false, 512000, "gemini-4-neon-high", true, false, "http://127.0.0.1:9999", { headers: {} } as http.IncomingMessage);
    prepareGoogleCountTokens(structuredClone(body), core, config, () => {}, session);
    assert.equal(contextFeedbackSummary(session.metadata), undefined);
    const first = await send();
    assert.match(first.body.toString(), /acp-stored/);
    assert.deepEqual(contextFeedbackSummary(session.metadata)?.tools, []);
    const second = await send(); // first request never accepted
    assert.equal(confirmIngress(session.metadata, second.ingressReceipt), true);
    assert.equal(confirmIngress(session.metadata, first.ingressReceipt), false);
    const snapshot = contextFeedbackSummary(session.metadata)!;
    assert.deepEqual(snapshot.tools, [{ kind: "shell", archived: 1, reused: 0 }]);
    assert.ok(snapshot.layers.ccr.saved > 0);
    await send();
    assert.deepEqual(contextFeedbackSummary(session.metadata), snapshot);
});
