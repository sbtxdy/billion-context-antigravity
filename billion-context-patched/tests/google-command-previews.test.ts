import assert from "node:assert/strict";
import type http from "node:http";
import { after, test } from "node:test";
import { createCore, defaultConfig, defaultCountTokens, parseStoredPlaceholder, resolvePrompts } from "acp-kernel";
import { googleToCore, type GoogleContent } from "acp-kernel/wire";
import { executeRetrieve, storeEffectiveCcr } from "../src/ccr-store.ts";
import { postToolUse } from "../src/antigravity-search.ts";
import { applyCompressSettings } from "../src/compress-settings.ts";
import { loadOptions, parseCompressSettings } from "../src/config.ts";
import { _resetStoreForTest, _setStoreForTest, getStore, SessionStore } from "../src/persist.ts";
import { reconcileGoogleHistory } from "../src/server/google-ingress.ts";
import { prepareGoogle, prepareGoogleCountTokens } from "../src/server/prepare-google.ts";
import { createSession, dropSessionForGc, getSession, readV1CheckpointWitness, recordV1CheckpointWitness } from "../src/session.ts";

_setStoreForTest(new SessionStore({ enabled: false }));
after(_resetStoreForTest);
const core = createCore();
const opts = loadOptions({});
const model = "gemini-4-neon-high";
const receipt = "Command exited with code 0.\n\n";
const path = "src/very-long-directory/with-several-components/implementation.ts";
const rows = Array.from({ length: 48 }, (_, i) => path + ":" + (i + 1) + ":9:matched text " + i).join("\n");

function fixture(compactCommands = true, excludeTools: string[] = [], session = createSession("compact-commands")) {
    const ccr = { enabled: true, minToolTokens: 10000, compactCommands, excludeTools };
    storeEffectiveCcr(session, ccr);
    const config = applyCompressSettings(defaultConfig(512000), 512000, { ccr,
        ingestClean: { enabled: true, redactSecrets: true } });
    const contents: GoogleContent[] = [{ role: "user", parts: [{ text: "check output" }] }];
    const add = (command: string, output: string, args = {}, response = {}) => {
        const name = "run_command";
        const id = "call" + contents.length;
        contents.push({ role: "model", parts: [{ functionCall: { id, name, args: { CommandLine: command, ...args } }, thoughtSignature: "sig" }] });
        contents.push({ role: "user", parts: [{ functionResponse: { id, name, response: { output, ...response } } }] });
    };
    const extract = (body: string) => {
        const wire = JSON.parse(body).contents as GoogleContent[];
        const response = wire.flatMap(c => c.parts).find(p => p.functionResponse)?.functionResponse?.response;
        return (response as { output?: unknown } | undefined)?.output;
    };
    const count = (mode?: "off" | "warn" | "repair") => extract(prepareGoogleCountTokens({ contents: structuredClone(contents) },
        core, config, () => {}, session, model, true, mode).body.toString());
    const send = async (main = true) => {
        const result = await prepareGoogle({ contents: structuredClone(contents) }, opts, core, config,
            resolvePrompts(), {}, () => {}, session, false, 512000, model, true, false, "http://127.0.0.1:9912",
            { headers: {} } as http.IncomingMessage, false, true, main);
        return extract(result.body.toString());
    };
    return { session, contents, add, count, send };
}

test("command previews are an explicit, boolean-only CCR setting", () => {
    assert.equal(parseCompressSettings({ ccr: { compactCommands: true } })?.ccr?.compactCommands, true);
    assert.equal(parseCompressSettings({ ccr: { compactCommands: false } })?.ccr?.compactCommands, false);
    assert.equal(parseCompressSettings({ ccr: { compactCommands: "true" } }), undefined);
    assert.equal(parseCompressSettings({ ccr: { ingressPreviews: {} } }), undefined);
});

test("counting predicts a grouped command without persisting it, and a later turn replays its exact bytes", async () => {
    const f = fixture();
    await f.send();
    const output = receipt + rows;
    f.add("rg -n matched src", output);
    const view = f.count();
    assert.ok(typeof view === "string");
    assert.equal(Object.keys(f.session.contentStore!.byRef).length, 0);
    assert.equal(view, await f.send());
    assert.equal(view, f.count());
    const parsed = parseStoredPlaceholder(view);
    assert.ok(parsed);
    assert.equal(parsed.title, "rg");
    assert.equal(view.split(path).length, 2);
    assert.match(view, /48:9:matched text 47/);
    assert.ok(defaultCountTokens(view) < defaultCountTokens(output) * 0.75);
    f.contents.push({ role: "model", parts: [{ text: "done" }] }, { role: "user", parts: [{ text: "next" }] });
    assert.equal(await f.send(), view);
    assert.ok(executeRetrieve({ ref: parsed.ref }, f.session).text.includes(output));
});

test("counting a pending native rebase cannot promise a command preview or consume the boundary", async () => {
    const f = fixture();
    await f.send();
    const boundary = { at: Date.now(), pendingRebase: true };
    f.session.metadata.nativeCompactionBoundary = boundary;
    const output = receipt + rows;
    f.add("rg -nH matched src", output);
    const counted = f.count();
    assert.equal(f.session.metadata.nativeCompactionBoundary, boundary);
    assert.equal(boundary.pendingRebase, true);
    assert.equal(await f.send(), output);
    assert.equal(counted, output);
    assert.deepEqual(Object.keys(f.session.contentStore!.byRef), []);
});

test("a pending reset must not reuse a previous command archive when counting the identical history", async () => {
    const f = fixture();
    await f.send();
    const output = receipt + rows;
    f.add("rg -nH matched src", output);
    assert.match(await f.send() as string, /preview:command/);
    f.session.metadata.nativeCompactionBoundary = { at: Date.now(), pendingRebase: true };
    const storeBefore = structuredClone(f.session.contentStore);
    const counted = f.count();
    assert.deepEqual(f.session.contentStore, storeBefore);
    assert.equal(await f.send(), output);
    assert.equal(counted, output);
});

test("a direct fold probe never records lookup attempts or clears the live drift streak", t => {
    const session = createSession("fold-lookup-probe");
    session.metadata.foldAnchors = { absent: { r: "assistant" } };
    session.metadata.foldStoredTried = { old: 1 };
    session.metadata.foldDriftStreak = 2;
    const lookup = t.mock.method(getStore(), "unifiedMessageRows", () => []);
    const before = structuredClone(session.metadata);
    reconcileGoogleHistory(session, [], { mode: "repair", probe: true });
    assert.equal(lookup.mock.callCount(), 1);
    assert.deepEqual(session.metadata, before);
    reconcileGoogleHistory(session, [], { mode: "off", probe: true });
    assert.deepEqual(session.metadata, before);
    reconcileGoogleHistory(session, [], { mode: "repair" });
    assert.equal(lookup.mock.callCount(), 2);
    assert.deepEqual(session.metadata.foldStoredTried, { absent: 1 });
    assert.equal(session.metadata.foldDriftStreak, undefined);
});

test("a partly retained checkpoint uses missing folded messages without committing a reconciliation", async t => {
    const session = getSession("fold-checkpoint-probe", { protocol: "google" });
    t.after(() => { dropSessionForGc(session.id); });
    const f = fixture(true, [], session);
    for (let i = 0; i < 10; i++) {
        f.contents.push({ role: "model", parts: [{ text: "answer " + i + " old".repeat(400) }] },
            { role: "user", parts: [{ text: "topic " + i + " detail".repeat(300) }] });
    }
    const msgs = googleToCore({ contents: f.contents }).msgs;
    const config = { ...defaultConfig(512000), preserveRecentMessages: 1, preserveRecentTokens: 100 };
    const turn = core.processTurn({ messages: msgs, state: session.state, config, tokenCount: 12000, renderTags: "text-only" });
    const applied = core.applyCompression({
        ranges: [{ startRef: "m00001", endRef: "m00004", summary: "Initial review of topics zero and one, including their detailed answers and follow-up requests." }],
        state: turn.state, config, messages: turn.messages,
    });
    assert.deepEqual(applied.result.errors, []);
    session.state = applied.state;
    await f.send();
    assert.ok(session.state.blocks.some(b => b.active));
    assert.equal(recordV1CheckpointWitness(session.id, { model }), true);
    // Thirteen of twenty-one known messages survive. Only the missing folded
    // coverage distinguishes this from a routine edit or suffix resend.
    f.contents.splice(0, 8);
    const output = receipt + rows;
    f.add("rg -nH matched src", output);
    const before = structuredClone([session.state, session.metadata, session.revisionEpoch]);
    assert.match(f.count("off") as string, /preview:command/, "disabled reconciliation contributes no missing coverage");
    const counted = f.count();
    assert.deepEqual([session.state, session.metadata, session.revisionEpoch], before);
    assert.equal(await f.send(), output);
    assert.equal(session.state.blocks.length, 0);
    assert.equal(counted, output);
});

test("counting before and after a checkpoint lands never spends the witness", async t => {
    const session = getSession("compact-checkpoint-probe", { protocol: "google" });
    t.after(() => { dropSessionForGc(session.id); });
    const f = fixture(true, [], session);
    for (let i = 0; i < 6; i++) {
        f.contents.push({ role: "model", parts: [{ text: "answer " + i }] }, { role: "user", parts: [{ text: "next " + i }] });
    }
    await f.send();
    assert.equal(recordV1CheckpointWitness(session.id, { model }), true);
    const witness = readV1CheckpointWitness(session);
    const output = receipt + rows;
    f.add("rg -nH matched src", output);
    assert.match(f.count() as string, /preview:command/);
    assert.deepEqual(readV1CheckpointWitness(session), witness);
    f.contents.splice(1, 12);
    assert.equal(f.count(), output);
    assert.deepEqual(readV1CheckpointWitness(session), witness);
    assert.equal(await f.send(), output);
});

test("a search grouped before client history reaches the proxy unchanged and is never stored as a second compact preview", async () => {
    const command = "rg -nH matched src";
    const event = { hookEventName: "PostToolUse", toolCall: { name: "run_command", args: { CommandLine: command } },
        result: receipt + rows };
    const view = postToolUse(event).overwriteResult;
    assert.ok(view);
    const f = fixture();
    await f.send();
    f.add(command, view);
    assert.equal(f.count(), view);
    assert.equal(await f.send(), view);
    assert.equal(await f.send(), view);
    assert.deepEqual(Object.keys(f.session.contentStore!.byRef), []);
});

test("successful test and JSON views keep a recoverable, redacted original", async () => {
    const secret = ["synthetic", "12345678", "abcdefgh", "452876"].join("");
    const json = JSON.stringify(Array.from({ length: 40 }, (_, i) => ({
        extended_identifier: i, detailed_message: i ? "example" : "Bearer " + secret,
    })));
    const tests = Array.from({ length: 60 }, (_, i) => "test module::scenario_" + i + " ... ok").join("\n");
    for (const [command, body, marker] of [["cargo test", tests, "60 passed tests"], ["list --json", json, '"columns"']] as const) {
        const f = fixture();
        await f.send();
        f.add(command, receipt + body);
        const view = await f.send();
        assert.ok(typeof view === "string" && view.includes(marker));
        const parsed = parseStoredPlaceholder(view);
        assert.ok(parsed);
        const result = executeRetrieve({ ref: parsed.ref }, f.session).text;
        assert.ok(!JSON.stringify(f.session.contentStore).includes(secret) && !view.includes(secret) && !result.includes(secret));
        assert.ok(result.includes(body === json ? "REDACTED" : "module::scenario_59"));
    }
});

test("disabled, excluded, tiny, failed, async, uncertain and non-agent results stay visible", async () => {
    const good = receipt + rows;
    for (const c of [
        { enabled: false }, { exclude: true }, { output: receipt + "a:1:x\na:2:y" },
        { output: good.replace("code 0", "code 1") }, { response: { exitCode: 1 } },
        { args: { IsDaemon: true } }, { output: rows }, { main: false }, { output: good + "\nerror: invalid file" },
    ]) {
        const f = fixture(c.enabled ?? true, c.exclude ? ["run_command"] : []);
        await f.send();
        f.add("rg -n matched src", c.output ?? good, c.args, c.response);
        assert.equal(await f.send(c.main ?? true), c.output ?? good);
        assert.deepEqual(Object.keys(f.session.contentStore!.byRef), []);
    }
});
