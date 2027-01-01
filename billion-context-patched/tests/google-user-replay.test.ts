import assert from "node:assert/strict";
import type http from "node:http";
import { test, type TestContext } from "node:test";
import { createCore, defaultConfig, resolvePrompts } from "acp-kernel";
import type { BiliMessage, GoogleContent, GooglePart, GoogleRequestBody } from "acp-kernel/wire";
import { Jimp } from "jimp";
import { applyCompressSettings } from "../src/compress-settings.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import { loadOptions } from "../src/config.ts";
import { buildIncomingImageIndex, refreshIncomingImageIndex } from "../src/image-restore.ts";
import { _resetStoreForTest, _setStoreForTest, SessionStore } from "../src/persist.ts";
import { stabilizeGoogleMessageIds } from "../src/server/google-media-stabilize.ts";
import { prepareGoogle, prepareGoogleCountTokens } from "../src/server/prepare-google.ts";
import { createSession } from "../src/session.ts";
import { applyRanges } from "../src/stream.ts";

const user = (text: string, ...parts: GooglePart[]): GoogleContent => ({ role: "user", parts: [{ text }, ...parts] });
const model = (text: string): GoogleContent => ({ role: "model", parts: [{ text }] });
const repeated = "请继续。";
const middle = Array.from({ length: 24 }, (_, i) => [user("review " + i + " details".repeat(48)), model("answer " + i)]).flat();

function fixture(t: TestContext) {
    _setStoreForTest(new SessionStore({ enabled: false }));
    t.after(_resetStoreForTest);
    const session = createSession("user-replay");
    const core = createCore();
    const opts = loadOptions({});
    const limit = 512000;
    const config = applyCompressSettings(defaultConfig(limit), limit, {
        batchPrune: { enabled: true, shedOldMedia: true, idleColdMinutes: 30 },
    });
    config.compress.minCompressRange = 50;
    config.preserveRecentTokens = 200;
    async function send(contents: GoogleContent[]) {
        const body = { contents };
        const ids = (msgs: BiliMessage[]) => stabilizeGoogleMessageIds(session, msgs, { readonly: true }).messages;
        session.incomingImageIndex = buildIncomingImageIndex(body, "google", session.state, session.id, ids);
        const prep = await prepareGoogle(structuredClone(body), opts, core, config, resolvePrompts(), {}, () => {},
            session, false, limit, "gemini-4-hydrogen", true, false, "http://127.0.0.1:9999", { headers: {} } as http.IncomingMessage);
        session.incomingImageIndex = refreshIncomingImageIndex(body, "google", session.state, session.id, session.incomingImageIndex, ids);
        const wire = (prep.parsedBody as GoogleRequestBody).contents;
        const refs = prep.originalMessages.map(m => session.state.messageRefs.byRaw[m.id]);
        assert.equal(new Set(refs).size, refs.length, "all live messages have distinct refs");
        return { prep, wire, refs };
    }
    function fold(first: Awaited<ReturnType<typeof send>>) {
        const { prep, refs } = first;
        const result = applyRanges(parseCompressInput({ content: [{
            startId: refs[2], endId: refs[5], topic: "original discussion",
            summary: "The original discussion covered the first request and the initial project setup with several follow-ups.",
        }] }), { core, config, session, messages: prep.processedMessages, compressMessages: prep.originalMessages, log: () => {} });
        assert.equal(result.blocksCreated, 1, result.text);
    }
    return { send, fold, session, count: (contents: GoogleContent[]) =>
        prepareGoogleCountTokens(structuredClone({ contents }), core, config, () => {}, session) };
}

async function imageFixture(t: TestContext, kind: "fold" | "idle prune", large = false) {
    const base = fixture(t);
    const size = large ? { width: 1350, height: 1200 } : { width: 240, height: 160 };
    const data = (await new Jimp({ ...size, color: 0xff8000ff }).getBuffer("image/png")).toString("base64");
    const image = { inlineData: { mimeType: "image/png", data } };
    const full = [user("setup"), model("ok"), user("old", image), model("answer ".repeat(200)), ...middle, user("more")];
    const first = await base.send(full);
    if (kind === "fold") base.fold(first);
    else (base.session.metadata.batchPrune as { lastPassAtMs: number }).lastPassAtMs = Date.now() - 3600000;
    const pixels = (wire: GoogleContent[]) => wire.flatMap(m => m.parts).filter(p => p.inlineData?.data === data).length;
    assert.equal(pixels((await base.send(full)).wire), 0, "the original image must be hidden first");
    return { ...base, first, full, image, data, pixels };
}

test("counting replays committed media only with a recovery reference and never advances the ledger", async t => {
    const { session, count, full, pixels } = await imageFixture(t, "idle prune");
    const before = structuredClone(session.metadata.batchPrune);
    const peek = () => pixels(JSON.parse(String(count(full).body)).contents);
    assert.equal(peek(), 0);
    session.incomingImageIndex = undefined;
    assert.equal(peek(), 1, "a probe must not hide original bytes without recovery");
    assert.deepEqual(session.metadata.batchPrune, before);
});

test("a pending native reset counts the original image without consuming the old prune receipt", async t => {
    const { session, count, send, full, pixels } = await imageFixture(t, "idle prune");
    session.metadata.nativeCompactionBoundary = { at: Date.now(), pendingRebase: true };
    const before = structuredClone(session.metadata.batchPrune);
    assert.equal(pixels(JSON.parse(String(count(full).body)).contents), 1);
    assert.deepEqual(session.metadata.batchPrune, before);
    assert.equal(pixels((await send(full)).wire), 1);
});

test("cleaning a count probe is read-only and transform errors cannot revert to raw credentials", async t => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    t.after(_resetStoreForTest);
    const session = createSession("probe-redaction");
    const config = applyCompressSettings(defaultConfig(512000), 512000, { ingestClean: { enabled: true, redactSecrets: true } });
    const secret = ["synthetic", "789012", "abcDEF", "45678"].join("");
    const name = "run_command";
    const token = "Bearer " + secret;
    const body: GoogleRequestBody = { contents: [
        user("check"),
        { role: "model", parts: [{ functionCall: { name, id: "call" }, thoughtSignature: "sig" }] },
        { role: "user", parts: [{ functionResponse: { name, id: "call", response: { output: "log line\n".repeat(400) + token }, parts: [{ text: token }] } }] },
    ] };
    const core = createCore();
    const broken = { ...core, processTurn: () => { throw new Error(token); } };
    const messages: string[] = [];
    const log = (_: string, msg: string) => messages.push(msg);
    const before = structuredClone(session.state);
    for (const engine of [core, broken]) {
        const result = prepareGoogleCountTokens(body, engine, config, log, session);
        assert.ok(!result.body.includes(secret));
        assert.match(String(result.body), /REDACTED/);
        assert.equal(session.metadata.ingestClean, undefined);
        assert.equal(session.contentStore, undefined);
        assert.deepEqual(session.state, before);
    }
    const prep = await prepareGoogle(body, loadOptions({}), broken, config, resolvePrompts(), {}, log,
        session, false, 512000, "gemini-4-neon-high", true, false, "http://127.0.0.1:9999", { headers: {} } as http.IncomingMessage);
    assert.ok(!prep.body.includes(secret));
    assert.match(String(prep.body), /REDACTED/);
    assert.match(String(prep.body), /"thoughtSignature":"sig"/);
    assert.match(String(prep.body), /repeated 399 more times/);
    const replay = prepareGoogleCountTokens(body, core, config, log, session);
    assert.deepEqual(JSON.parse(String(prep.body)).contents.at(-1), JSON.parse(String(replay.body)).contents.at(-1));
    assert.ok(!messages.join("").includes(secret));
    assert.ok(JSON.stringify(body).includes(secret), "original caller input was not scrubbed in place");
});

for (const trim of ["same request", "earlier request", "no trim"]) {
    test("a repeated user instruction survives a folded history window, " + trim, async t => {
        const { send, fold, session, count } = fixture(t);
        const full = [user("setup"), model("ok"), user("plan"), model("working"), user(repeated), model("work ".repeat(240)), ...middle, user("more")];
        const first = await send(full);
        fold(first);
        assert.ok(!JSON.stringify((await send(full)).wire).includes(repeated), "the historical copy remains folded");
        const retained = trim === "no trim" ? full : full.slice(6);
        if (trim === "earlier request") await send(retained);
        const current = [...retained, model("ready"), user(repeated)];
        const next = await send(current);
        assert.ok(JSON.stringify(next.wire.at(-1)).includes(repeated), "actual last user instruction reached the wire");
        const ref = next.refs.at(-1);
        assert.ok(ref && ref !== first.refs[4], "the old fold does not own the fresh instruction");
        assert.equal(count(current).originalMessages.at(-1)?.id, next.prep.originalMessages.at(-1)?.id);
        session.lastMessages = undefined; // only the durable identity order is available on cold load
        const replay = await send([...current, model("done"), user("anything else?")]);
        assert.equal(replay.refs[current.length - 1], ref);
        assert.equal(JSON.stringify(replay.wire).split(repeated).length, 2, "exactly one live copy on the following turn");
    });
}

test("a replacement window ending in an old folded instruction keeps the instruction in token previews", async t => {
    const { send, fold, count } = fixture(t);
    const full = [user("setup"), model("ok"), user("plan"), model("working"), user(repeated), model("work ".repeat(240)), ...middle, user("more")];
    const first = await send(full);
    fold(first);
    await send(full);
    const current = [user("replacement"), model("ready"), user(repeated)];
    assert.ok(String(count(current).body).includes(repeated));
    assert.ok(JSON.stringify((await send(current)).wire.at(-1)).includes(repeated));
});

for (const mode of ["single", "split", "split with repeated text", "new turns"]) {
    test("a replaced window cannot inherit an idle image receipt, " + mode, async t => {
        const { send, session, count, first, image, pixels } = await imageFixture(t, "idle prune");
        session.lastMessages = undefined;
        const current: GoogleContent[] = mode === "single"
            ? [{ role: "user", parts: [image, { text: "look again" }] }]
            : [{ role: "user", parts: [image] }, user(mode === "split with repeated text" ? "more" : "look again")];
        if (mode === "new turns") current.push(model("new answer"), user("more details"));
        const preview = count(current);
        const next = await send(current);
        assert.equal(pixels(next.wire), 1);
        assert.notEqual(next.refs[0], first.refs[3]);
        assert.equal(next.prep.originalMessages[0]?.id, preview.originalMessages[0]?.id);
        assert.deepEqual([...session.incomingImageIndex!.keys()], [next.refs[0]]);
        const replay = await send([...current, model("done"), user("next")]);
        assert.equal(replay.refs[0], next.refs[0]);
        assert.equal(pixels(replay.wire), 1);
    });
}

test("a stripped user image restored in place without a newer copy keeps its folded identity", async t => {
    const { send, session, count, first, full, data } = await imageFixture(t, "fold");
    const stripped = full.slice();
    stripped[2] = user("old");
    await send(stripped);
    const oldId = first.prep.originalMessages[3]!.id;
    assert.ok(!session.state.lastPassIds?.includes(oldId));
    assert.equal(count(full).originalMessages[3]?.id, oldId);
    const restored = await send(full);
    assert.equal(restored.refs[3], first.refs[3]);
    assert.equal(session.state.lastPassIds?.[3], oldId);
    assert.ok(!JSON.stringify(restored.wire).includes(data));
    assert.deepEqual([...session.incomingImageIndex!.keys()], [first.refs[3]]);
});

for (const kind of ["fold", "idle prune"] as const) {
    test("a repeated prefix appended after an existing image keeps its live ref across " + kind, async t => {
        const { send, session, count, first, full, image, pixels } = await imageFixture(t, kind);
        const current = [...full, model("ready"), user("look again", image)];
        current[2] = user("old");
        const uploaded = await send(current);
        const next = [...current.slice(2), model("done"), user("setup")];
        assert.equal(count(next).originalMessages.at(-3)?.id, uploaded.prep.originalMessages.at(-1)?.id);
        const replay = await send(next);
        assert.equal(replay.refs.at(-3), uploaded.refs.at(-1));
        assert.deepEqual([...session.incomingImageIndex!.keys()], [uploaded.refs.at(-1)]);
        assert.equal(pixels(replay.wire), 1);
        // The client expands the window again. "setup" now occurs both at
        // the restored head and after the live image, with different IDs.
        const expanded = [...full, ...next.slice(-4), model("ok"), user("continue")];
        const back = await send(expanded);
        assert.equal(back.refs[3], first.refs[3]);
        assert.equal(back.refs.at(-5), uploaded.refs.at(-1));
        assert.equal(pixels(back.wire), 1);
    });

    test("an image before a repeated trimmed instruction escapes the old " + kind, async t => {
        const { send, session, count, first, full, image, data } = await imageFixture(t, kind);
        const stripped = full.slice();
        stripped[2] = user("old");
        await send(stripped);
        const current: GoogleContent[] = [...stripped.slice(2), model("ready"), { role: "user", parts: [image, { text: "setup" }] }];
        const oldId = first.prep.originalMessages[3]!.id;
        const newId = count(current).originalMessages.at(-2)?.id;
        assert.ok(newId && newId !== oldId, "a backwards neighbor cannot prove restoration");
        const next = await send(current);
        assert.equal(next.prep.originalMessages.at(-2)?.id, newId);
        assert.ok(JSON.stringify(next.wire.at(-1)).includes(data));
        assert.deepEqual([...session.incomingImageIndex!.keys()], [next.refs.at(-2)]);
        const replay = await send(current);
        assert.equal(replay.refs.at(-2), next.refs.at(-2));
        assert.ok(JSON.stringify(replay.wire.at(-1)).includes(data));
    });
}

for (const kind of ["fold", "idle prune", "fold with a legacy remint"]) {
    test("a newly uploaded copy of a stripped user image escapes the old " + kind, async t => {
        const { send, session, count, first, full, image, pixels } = await imageFixture(t, kind === "idle prune" ? kind : "fold", true);
        const current = [...full, model("ready"), user("look again", image)];
        current[2] = user("old");
        const next = await send(current);
        assert.equal(pixels(next.wire.slice(-1)), 1);
        const ref = next.refs.at(-1);
        assert.ok(ref && ref !== first.refs[3]);
        assert.deepEqual([...session.incomingImageIndex!.keys()], [ref]);
        const replay = await send(current);
        assert.equal(pixels(replay.wire), 1);
        assert.equal(replay.refs.at(-1), ref);
        const oldId = first.prep.originalMessages[3]!.id;
        const liveId = next.prep.originalMessages.at(-1)!.id;
        if (kind === "fold with a legacy remint") {
            // Earlier versions let the kernel reassign the live ID, keeping
            // the parser's raw ID in lastPassIds and a sticky binding on disk.
            session.state.lastPassIds = [...session.state.lastPassIds!.slice(0, -1), oldId];
            session.state.remintMap = { [oldId]: liveId };
        }
        current[2] = full[2]!;
        const preview = count(current);
        assert.equal(preview.originalMessages[3]?.id, oldId);
        assert.equal(preview.originalMessages.at(-1)?.id, liveId);
        if (kind === "fold with a legacy remint") assert.equal(session.state.remintMap?.[oldId], liveId);
        const restored = await send(current);
        assert.equal(pixels(restored.wire), 1, "restoring old pixels must not resurrect the old copy");
        assert.equal(restored.refs[3], first.refs[3]);
        assert.equal(restored.refs.at(-1), ref);
        assert.equal(session.state.remintMap?.[oldId], undefined);
    });
}
