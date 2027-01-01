import assert from "node:assert/strict";
import type http from "node:http";
import { after, test } from "node:test";
import { createCore, defaultConfig, resolvePrompts } from "acp-kernel";
import { googleToCore, type GoogleContent } from "acp-kernel/wire";
import { planAdaptiveContext } from "../src/adaptive-context.ts";
import { getCacheLedger, noteForwardedBody, settleUsageReport, withCacheCapture } from "../src/cache-ledger.ts";
import { executeRetrieve, storeEffectiveCcr } from "../src/ccr-store.ts";
import { applyCompressSettings, mergeCompress } from "../src/compress-settings.ts";
import { loadOptions, parseCompressSettings } from "../src/config.ts";
import { confirmIngress, contextFeedbackSummary } from "../src/context-feedback.ts";
import { _resetStoreForTest, _setStoreForTest, SessionStore } from "../src/persist.ts";
import { prepareGoogle, prepareGoogleCountTokens } from "../src/server/prepare-google.ts";
import { createSession, resetSessionCompression } from "../src/session.ts";

_setStoreForTest(new SessionStore({ enabled: false }));
after(_resetStoreForTest);
const model = "gemini-4-neon-high";
const origin = "http://127.0.0.1:9912";
const core = createCore();
const opts = loadOptions({});
const ccr = { enabled: true, minToolTokens: 1250, previewMode: "structured" as const, exemptErrors: true };
const user: GoogleContent = { role: "user", parts: [{ text: "Check these command outputs" }] };

function addCommand(contents: GoogleContent[], id: string, size: number, exit = 0) {
    contents.push({ role: "model", parts: [{ functionCall: { id, name: "run_command", args: { CommandLine: "example " + id } }, thoughtSignature: "sig" }] });
    const output = "Command exited with code " + exit + ".\n\n" + id + "\n" + "sample ".repeat(size) + "\nlast-line-" + id;
    contents.push({ role: "user", parts: [{ functionResponse: { id, name: "run_command", response: { output } } }] });
}

type Mode = "off" | "observe" | "active";
function fixture(mode: Mode) {
    const session = createSession("adaptive-" + mode);
    const contents = [user];
    const config = applyCompressSettings(defaultConfig(512000), 512000, { adaptiveContext: mode, ccr,
        batchPrune: { enabled: true, horizonTurns: 6, dedupCommands: false } });
    storeEffectiveCcr(session, ccr);
    const feedback = () => contextFeedbackSummary(session.metadata);
    const count = () => prepareGoogleCountTokens({ contents: structuredClone(contents) }, core, config, () => {}, session, model).body.toString();
    const send = async (main = true, internal = false, headers = {}, reportedCached?: number | null) => {
        const out = await prepareGoogle({ contents: structuredClone(contents) }, opts, core, config, resolvePrompts(), {}, () => {},
            session, false, 512000, model, true, false, origin, { headers } as http.IncomingMessage, internal, true, main);
        const body = out.body.toString();
        // Both relay and loop settle first-round usage before acknowledging the stubs.
        if (reportedCached !== undefined) await withCacheCapture(session, async () => {
            noteForwardedBody(session, body);
            settleUsageReport(session, { total: 10000, reportedCached, output: 3, model, protocol: "google", upstream: origin });
        });
        confirmIngress(session.metadata, out.ingressReceipt);
        return body;
    };
    const report = (cached: number | null = 9800) => send(true, false, {}, cached);
    const train = async (cached: number | null = 9800) => {
        const bodies: string[] = [];
        for (let i = 0; i < 8; ++i) {
            addCommand(contents, "large-" + i, 900);
            bodies.push(await report(cached));
        }
        return bodies;
    };
    return { train, send, count, report, contents, session, config, feedback };
}

test("adaptive configuration is explicit, validated and model overrides take precedence", () => {
    for (const mode of ["observe", "active", "off"]) assert.equal(parseCompressSettings({ adaptiveContext: mode })?.adaptiveContext, mode);
    for (const mode of [true, null, "on", {}, 0]) assert.equal(parseCompressSettings({ adaptiveContext: mode }), undefined);
    assert.equal(mergeCompress({ adaptiveContext: "observe" }, { adaptiveContext: "active" }, { adaptiveContext: "off" }).adaptiveContext, "off");
    assert.equal(applyCompressSettings(defaultConfig(8000), 8000, {}).adaptiveContext, undefined);
});

test("observe compares a newly successful command without changing a single outbound byte or the store", async () => {
    const baseline = fixture("off"), trial = fixture("observe");
    assert.deepEqual(await trial.train(), await baseline.train());
    for (const f of [trial, baseline]) addCommand(f.contents, "candidate", 650);
    const original = await baseline.send();
    assert.equal(await trial.send(), original);
    assert.deepEqual(trial.session.contentStore, baseline.session.contentStore);
    assert.equal(baseline.feedback()?.adaptive, undefined);
    const a = trial.feedback()!.adaptive!;
    assert.equal(a.mode, "observe");
    assert.equal(a.extraArchives, 1);
    assert.ok(a.extraSaved > 0 && a.proposedFloor < a.baseFloor && a.proposedFloor >= a.baseFloor / 2);
    assert.ok(a.proposedHorizon > a.baseHorizon && a.proposedHorizon <= a.baseHorizon * 1.5);
    assert.equal(a.usageSamples, 8);
    assert.equal(a.shellReused, 0);
    assert.equal(a.shellSamples, 6);
    assert.doesNotMatch(JSON.stringify(a), /large-|127\.0|neon|scope|candidate/);
    trial.config.adaptiveContext = "active";
    assert.equal(await trial.send(), original, "turning on must not rewrite a prior inline result");
    assert.deepEqual(trial.feedback()?.adaptive, a);
});

test("active freezes the new projection, preserves errors and is inert on count, internal rebuild and non-main requests", async () => {
    const f = fixture("active");
    await f.train();
    const before = f.feedback();
    addCommand(f.contents, "candidate", 650);
    assert.match(f.count(), /last-line-candidate/);
    assert.deepEqual(f.feedback(), before);
    const countBefore = Object.keys(f.session.contentStore!.byRef).length;
    const first = await f.send();
    assert.equal(f.feedback()?.adaptive?.extraArchives, 1);
    assert.equal(Object.keys(f.session.contentStore!.byRef).length, countBefore + 1);
    assert.match(first, /acp-stored/);
    assert.ok(first.length < JSON.stringify(f.contents).length / 2);
    f.config.adaptiveContext = "off";
    assert.equal(await f.send(), first);
    assert.equal(Object.keys(f.session.contentStore!.byRef).length, countBefore + 1);
    f.config.adaptiveContext = "active";
    for (const [id, main, internal, exit] of [["failed", true, false, 1], ["replay", false, false, 0], ["internal", true, true, 0]] as const) {
        addCommand(f.contents, id, 650, exit);
        assert.match(await f.send(main, internal), new RegExp("last-line-" + id));
        assert.equal(Object.keys(f.session.contentStore!.byRef).length, countBefore + 1);
    }
    resetSessionCompression(f.session);
    assert.equal(f.feedback(), undefined);
});

test("a main request without a reachable retrieval tool cannot lower its archive threshold", async () => {
    const f = fixture("active");
    await f.train();
    const before = f.feedback();
    addCommand(f.contents, "no-loop", 650);
    const wire = await f.send(true, false, { "x-bili-zed-lane": "1" });
    assert.equal(wire.includes("sample ".repeat(500)), true);
    assert.equal(wire.includes("last-line-no-loop"), true);
    assert.deepEqual(f.feedback(), before);
});

test("unknown coverage, reordered history, stale or switched evidence cannot justify a lower threshold", async () => {
    const f = fixture("active");
    await f.train();
    addCommand(f.contents, "candidate", 650);
    const { msgs } = googleToCore({ contents: f.contents });
    const known = new Set(Object.keys(f.session.state.messageRefs.byRaw));
    const run = (m = model, u = origin, messages = msgs) => planAdaptiveContext(f.session, f.config, m, u, messages, known,
        { tokens: 10000, scale: 1, images: 0 });
    const summary = run();
    const prev = f.session.state.lastPassIds ?? [];
    assert.ok(summary?.config.ccr?.ingressTrial, JSON.stringify({
        assessment: summary?.assessment, trial: !!summary, config: f.config.adaptiveContext,
        usage: f.session.stats.lastInputTokensSource, model: f.session.stats.lastInputTokensModel,
        originMatches: f.session.stats.lastInputTokensOrigin === origin,
        old: prev.length, entered: msgs.length, diffAt: prev.findIndex((id, i) => id !== msgs[i]?.id),
        tail: msgs.slice(prev.length).map(m => known.has(m.id)), folded: f.session.lastMessagesFolded,
    }));
    assert.equal(run("claude-other")?.assessment, undefined);
    assert.equal(run(model, "http://127.0.0.1:9913")?.assessment, undefined);
    assert.equal(run(model, origin, msgs.slice(1))?.assessment, undefined);
    const ledger = getCacheLedger(f.session);
    const last = ledger.lines.at(-1)!;
    last.evidence = "out-of-order";
    assert.equal(run()?.config.ccr?.ingressTrial, undefined);
    delete last.evidence;
    for (const l of ledger.lines.slice(-5)) l.captureRound = 2;
    assert.equal(run()?.config.ccr?.ingressTrial, undefined);
    for (const l of ledger.lines) { l.captureRound = 1; l.hitPct = null; l.unk = 1; }
    assert.equal(run()?.config.ccr?.ingressTrial, undefined);
    assert.equal(run()?.horizonTrial, undefined);
    const wire = await f.send();
    assert.match(wire, /last-line-candidate/);
    assert.equal(f.feedback()?.adaptive?.usageSamples, 0);
});

test("an idle bounded snapshot still requires the entire previous inbound ID sequence", async () => {
    const f = fixture("active");
    await f.train();
    // Large tool outputs leave only the last pair in the persisted tail.
    f.session.lastMessages = f.session.lastMessages!.slice(-2);
    f.session.lastMessagesFolded = true;
    addCommand(f.contents, "after-fold", 650);
    const { msgs } = googleToCore({ contents: f.contents });
    const known = new Set(Object.keys(f.session.state.messageRefs.byRaw));
    const plan = (messages = msgs) => planAdaptiveContext(f.session, f.config, model, origin, messages, known,
        { tokens: 10000, scale: 1, images: 0 });
    assert.equal(plan()?.assessment?.usageWindow, 8);
    assert.ok(plan()?.config.ccr?.ingressTrial?.ids.has(msgs.at(-1)!.id));
    assert.equal(plan([msgs[1]!, msgs[0]!, ...msgs.slice(2)])?.assessment, undefined);
    assert.equal(plan(msgs.slice(-4))?.assessment, undefined);
    assert.equal(plan(msgs.slice(0, -2))?.assessment, undefined);
    delete f.session.state.lastPassIds;
    assert.equal(plan()?.assessment, undefined);
});

test("raw inbound pressure suspends both decisions before any trial can mask a snip or truncation", async () => {
    const f = fixture("active");
    await f.train();
    addCommand(f.contents, "candidate", 650);
    const { msgs } = googleToCore({ contents: f.contents });
    const known = new Set(Object.keys(f.session.state.messageRefs.byRaw));
    const plan = (tokens: number, images = 0) => planAdaptiveContext(f.session, f.config, model, origin, msgs, known, { tokens, images, scale: 1 });
    const safe = plan(10000)!;
    assert.ok(safe.config.ccr?.ingressTrial && safe.horizonTrial);
    for (const trial of [plan(512000), plan(485500), plan(480000, 10000)]) {
        assert.equal(trial?.config.ccr?.ingressTrial, undefined);
        assert.equal(trial?.horizonTrial, undefined);
    }
    f.config.batchPrune = { ...f.config.batchPrune, snipEnabled: true, snipTriggerRatio: 0.85 };
    assert.equal(plan(435000)?.assessment, undefined, "new result would cross the snip trigger");
    f.config.batchPrune.snipEnabled = false;
    f.config.nudge.emergencyThresholdPct = 0.8;
    assert.equal(plan(410000)?.assessment, undefined);
    f.config.truncate.threshold = 0.7;
    assert.equal(plan(360000)?.assessment, undefined);
});

test("a prior hot streak cannot survive the route's idle boundary", async () => {
    const f = fixture("active");
    await f.train();
    f.config.batchPrune = { ...f.config.batchPrune, idleColdMinutes: 5 };
    for (const l of getCacheLedger(f.session).lines) l.at -= 6 * 60_000;
    addCommand(f.contents, "after-idle", 650);
    const { msgs } = googleToCore({ contents: f.contents });
    const plan = planAdaptiveContext(f.session, f.config, model, origin, msgs, new Set(Object.keys(f.session.state.messageRefs.byRaw)),
        { tokens: 10000, scale: 1, images: 0 });
    assert.equal(plan?.assessment?.usageWindow, 0);
    assert.equal(plan?.config.ccr?.ingressTrial, undefined);
    assert.equal(plan?.horizonTrial, undefined);
});

test("only archives confirmed with measured usage in the fresh window can lower the command floor", async () => {
    for (const batch of ["before-idle", "first-fresh", "without-usage"] as const) {
        const f = fixture("active");
        f.config.batchPrune = { ...f.config.batchPrune, idleColdMinutes: 30, idleColdUseCalibratedTtl: false };
        const archive = () => {
            for (let i = 0; i < 4; i++) addCommand(f.contents, "batch-" + i, 900);
        };
        if (batch === "before-idle") archive();
        else addCommand(f.contents, "old-small", 20);
        await f.report();
        for (const l of getCacheLedger(f.session).lines) l.at -= 40 * 60_000;
        if (batch === "first-fresh") archive();
        else addCommand(f.contents, "first-small", 20);
        await f.report(0);
        if (batch === "without-usage") {
            archive();
            await f.send();
        }
        for (let i = 0; i < 3; i++) {
            addCommand(f.contents, "small-" + i, 20);
            await f.report();
        }
        assert.deepEqual(f.feedback()?.tools, [{ kind: "shell", archived: 4, reused: 0 }], batch);
        addCommand(f.contents, "candidate", 650);
        await f.send();
        const a = f.feedback()!.adaptive!;
        assert.equal(a.usageWindow, 4, batch);
        assert.equal(a.warmRun, 3, batch);
        assert.equal(a.shellSamples, batch === "first-fresh" ? 4 : 0, batch);
        assert.equal(a.proposedFloor < a.baseFloor, batch === "first-fresh", batch);
        assert.equal(a.extraArchives, batch === "first-fresh" ? 1 : 0, batch);
    }
});

test("real reuse and cold requests inhibit speculative command archival", async () => {
    for (const cached of [9800, 0]) {
        const f = fixture("active");
        await f.train(cached);
        if (cached) {
            for (const ref of Object.keys(f.session.contentStore!.byRef)) executeRetrieve({ ref, lineStart: 1, lineEnd: 1 }, f.session);
        }
        addCommand(f.contents, "candidate", 650);
        assert.match(await f.send(), /last-line-candidate/);
        const a = f.feedback()!.adaptive!;
        assert.equal(a.proposedFloor, a.baseFloor);
        if (cached) assert.ok(a.shellSamples > 0 && a.shellReused === a.shellSamples);
        else assert.ok(a.proposedHorizon < a.baseHorizon);
    }
});

function appendSearch(contents: GoogleContent[], id: string) {
    const name = "run_command";
    const path = "src/a/very/long/repeated/directory/commands-for-" + id + ".ts:";
    const output = "Command exited with code 0.\n\n" +
        Array.from({ length: 46 }, (_, i) => path + (i + 1) + ":matched " + i).join("\n");
    const args = { CommandLine: "rg -nH matched src/" + id };
    contents.push({ role: "model", parts: [{ functionCall: { name, id, args }, thoughtSignature: "signed" }] },
        { role: "user", parts: [{ functionResponse: { name, id, response: { output } } }] });
    return output;
}

test("only sustained costly confirmed preview reads pause new previews, with bounded recovery and inert observation", async () => {
    const f = fixture("active");
    const settings = { ...ccr, compactCommands: true };
    storeEffectiveCcr(f.session, settings);
    f.config.ccr = { ...f.config.ccr!, ...settings };
    await f.train();
    for (let i = 0; i < 6; i++) {
        appendSearch(f.contents, "search-" + i);
        await f.report();
    }
    const all = Object.keys(f.session.contentStore!.byRef);
    const refs = all.filter(ref => f.session.contentStore!.byRef[ref]!.previewTier === "command");
    assert.equal(refs.length, 6);
    const output = appendSearch(f.contents, "candidate");
    const { msgs } = googleToCore({ contents: f.contents });
    const known = new Set(Object.keys(f.session.state.messageRefs.byRaw));
    const run = (tokens = 10000) => planAdaptiveContext(f.session, f.config, model, origin, msgs, known, { tokens, scale: 1, images: 0 });
    assert.deepEqual(run()?.assessment?.commandPreviews, { samples: 4, reused: 0, pause: false });
    assert.ok(run()?.config.ccr?.ingressTrial, "ordinary non-reused archives qualify for a lower floor");
    for (const ref of refs) executeRetrieve({ ref, lineStart: 1, lineEnd: 1 }, f.session, msgs);
    assert.deepEqual(run()?.assessment?.commandPreviews, { samples: 4, reused: 4, pause: false }, "cheap slices are useful");
    for (const ref of refs) executeRetrieve({ ref }, f.session, msgs);
    assert.deepEqual(run()?.assessment?.commandPreviews, { samples: 4, reused: 4, pause: true });
    assert.equal(run()?.assessment?.shellSamples, 8);
    assert.equal(run()?.assessment?.shellReused, 0);
    assert.equal(run()?.config.ccr?.ingressTrial, undefined, "paused previews cannot turn into smaller speculative stubs");
    assert.equal(run()?.suppressCommandPreviews, true);
    assert.equal(run(512000)?.suppressCommandPreviews, undefined);
    f.config.adaptiveContext = "observe";
    assert.equal(run()?.assessment?.commandPreviews?.pause, true);
    assert.equal(run()?.suppressCommandPreviews, undefined);
    f.config.adaptiveContext = "active";
    const before = structuredClone(f.session.metadata.contextFeedback);
    assert.ok(f.count().includes(JSON.stringify(output).slice(1, -1)), "counting predicts the paused preview");
    const withMedia = structuredClone(f.contents);
    withMedia.splice(-2, 0, { role: "user", parts: Array.from({ length: 6 }, (_, i) => ({
        fileData: { mimeType: "image/png", fileUri: "gs://example/screen-" + i + ".png" },
    })) });
    const countMedia = prepareGoogleCountTokens({ contents: withMedia }, core, { ...f.config, modelContextLimit: 24000 },
        () => {}, f.session, model, true, undefined, origin, opts);
    assert.match(countMedia.body.toString(), /commands-for-candidate\.ts:\\n/,
        "the image reserve disables the pause near the context limit");
    assert.deepEqual(f.session.metadata.contextFeedback, before);
    assert.deepEqual(Object.keys(f.session.contentStore!.byRef), all);
    const first = await f.report();
    assert.ok(first.includes(JSON.stringify(output).slice(1, -1)), "retain the newly arrived output");
    assert.deepEqual(f.feedback()?.adaptive?.commandPreviews, { samples: 4, reused: 4, pause: true });
    assert.equal(await f.send(), first);
    assert.deepEqual(Object.keys(f.session.contentStore!.byRef), all);
    addCommand(f.contents, "baseline", 900);
    await f.report();
    assert.equal(Object.keys(f.session.contentStore!.byRef).length, all.length + 1, "normal large-result CCR remains active");
    for (let i = 0; i < 10; i++) {
        addCommand(f.contents, "small-" + i, 10);
        await f.report();
    }
    appendSearch(f.contents, "recovered");
    await f.report();
    assert.equal(f.feedback()?.adaptive?.commandPreviews, undefined);
    assert.equal(Object.keys(f.session.contentStore!.byRef).length, all.length + 2);
});
