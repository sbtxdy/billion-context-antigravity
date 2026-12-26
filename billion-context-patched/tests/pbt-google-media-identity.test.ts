import assert from "node:assert/strict";
import type http from "node:http";
import { test } from "node:test";
import { createCore, defaultConfig, resolvePrompts } from "acp-kernel";
import { googleToCore, type BiliMessage, type GoogleContent, type GoogleRequestBody } from "acp-kernel/wire";
import { Jimp } from "jimp";
import { applyCompressSettings } from "../src/compress-settings.ts";
import { loadOptions } from "../src/config.ts";
import { planReconciliation, positionalFingerprint } from "../src/fold-reconcile.ts";
import { buildIncomingImageIndex, refreshIncomingImageIndex } from "../src/image-restore.ts";
import { _resetStoreForTest, _setStoreForTest, SessionStore } from "../src/persist.ts";
import { stabilizeGoogleStrippedMediaToolResults as stabilize } from "../src/server/google-media-stabilize.ts";
import { prepareGoogle } from "../src/server/prepare-google.ts";
import { createSession, resetSessionCompression } from "../src/session.ts";

function read(id: string, data?: string, output = "Showing image/png", name = "read_file"): GoogleContent[] {
    return [
        { role: "model", parts: [{ functionCall: { id, name, args: { path: "same.png" } } }] },
        { role: "user", parts: [{ functionResponse: {
            id, name, response: { output },
            ...(data ? { parts: [{ inlineData: { mimeType: "image/png", data } }] } : {}),
        } }] },
    ];
}

function resultIds(msgs: readonly BiliMessage[]): Map<string, string> {
    assert.equal(new Set(msgs.map(m => m.id)).size, msgs.length, "each occurrence needs its own ID");
    return new Map(msgs.filter(m => m.contentType === "tool-result").map(m => [m.toolCallId!, m.id]));
}

test("PBT: duplicate read identities survive removal, reorder, replay and metadata reload", t => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    t.after(_resetStoreForTest);
    const images = ["QUFB", "QUFB", "QkJC", "QUFB"];
    const baseline = googleToCore({ contents: images.flatMap((data, i) => read("c" + i, data)) }).msgs;
    const expected = resultIds(baseline);
    for (const order of [[0, 1, 2, 3], [3, 2, 0, 1], [1, 3]]) {
        for (let mask = 0; mask < 16; mask++) {
            const s = createSession("occurrences");
            stabilize(s, baseline);
            s.metadata = JSON.parse(JSON.stringify(s.metadata));
            const contents = [...order.flatMap(i => read("c" + i, mask & (1 << i) ? undefined : images[i])), ...read("new", images[0])];
            const raw = googleToCore({ contents }).msgs;
            const before = JSON.stringify(s.metadata);
            const preview = stabilize(s, raw, { readonly: true });
            assert.equal(JSON.stringify(s.metadata), before);
            const actual = resultIds(stabilize(s, raw).messages);
            assert.deepEqual(resultIds(preview.messages), actual);
            assert.deepEqual(resultIds(stabilize(s, raw).messages), actual);
            for (const i of order) assert.equal(actual.get("c" + i), expected.get("c" + i), "old call " + i);
            assert.ok(![...expected.values()].includes(actual.get("new")!), "new call must not inherit any old ID");
        }
    }
});

test("the bounded media table preserves a longer live transcript across eviction, reorder and stripped retries", () => {
    const s = createSession("long-image-history");
    const history = Array.from({ length: 520 }, (_, i) => read("r" + i, "QUFB")[1]!);
    function send(contents: GoogleContent[]) {
        const raw = googleToCore({ contents }).msgs;
        const preview = stabilize(s, raw, { readonly: true });
        const actual = stabilize(s, raw);
        assert.deepEqual(resultIds(preview.messages), resultIds(actual.messages));
        s.lastMessages = actual.messages;
        actual.messages.forEach((m, i) => s.state.messageRefs.byRaw[m.id] ??= "m" + String(i + 1).padStart(5, "0"));
        assert.equal(Object.keys(s.metadata.mediaToolResultIds as object).length, 512);
        return actual;
    }
    const ids = resultIds(send(history).messages);
    assert.equal(send(history).dirty, false, "an unchanged retry must not churn the bounded table");
    const stripped = history.map((m, i) => i < 12 ? read("r" + i)[1]! : m).reverse();
    for (const turn of [stripped, stripped, history]) {
        const current = resultIds(send([...turn, read("new", "QUFB")[1]!]).messages);
        assert.ok(![...ids.values()].includes(current.get("new")!));
        current.delete("new");
        assert.deepEqual(current, ids);
    }
});

test("cleaning a live image result beyond the metadata cap preserves the raw text witness without retaining its text", async t => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    t.after(_resetStoreForTest);
    const s = createSession("long-cleaned-media");
    const limit = 512000;
    const cfg = applyCompressSettings(defaultConfig(limit), limit, {
        ccr: { enabled: false },
        ingestClean: { enabled: true, redactSecrets: true, minChars: 1200, minSavedChars: 64, minSavedRatio: 0.02,
            maxConsecutiveBlankLines: 1, repeatLineThreshold: 3 },
    });
    const noise = ("noise ".repeat(10) + "\n").repeat(60);
    const history = Array.from({ length: 512 }, (_, i) => read("r" + i, "QUFB")).flat();
    const contents = (data?: string, output = noise) => [...read("evicted", data, output, "run_command"), ...history];
    const core = createCore();
    const send = (data?: string) => prepareGoogle({ contents: contents(data) }, loadOptions({}), core, cfg, resolvePrompts(), {},
        () => {}, s, false, limit, "gemini-4-argon-high", true, false, "http://127.0.0.1:9999", { headers: {} } as http.IncomingMessage);
    const first = await send("QUFB");
    const original = first.originalMessages[1]!.id;
    assert.ok(s.lastMessages![1]!.text!.length < noise.length);
    assert.ok(!Object.hasOwn(s.metadata.mediaToolResultIds as object, "evicted"));
    assert.ok(!JSON.stringify(s.lastMessages![1]).includes(JSON.stringify(noise).slice(1, -1)));
    const trial = (data?: string, output?: string) => stabilize(s, googleToCore({ contents: contents(data, output) }).msgs);
    assert.equal(trial("QUFB").dirty, false, "cleaned replays must not churn the capped metadata");
    assert.notEqual(trial(undefined, "edited").messages[1]!.id, original);
    for (const data of [undefined, undefined, "QUFB"]) {
        s.lastMessages = JSON.parse(JSON.stringify(s.lastMessages));
        assert.equal((await send(data)).originalMessages[1]!.id, original);
    }
});

function anonymous(data?: string, path = "same.png") {
    return read("drop", data).map(c => ({ ...c, parts: c.parts.map(p => {
        if (p.functionCall) {
            delete p.functionCall.id;
            p.functionCall.args = { path };
        }
        if (p.functionResponse) delete p.functionResponse.id;
        return p;
    }) }));
}

function resendWithRefs(s: ReturnType<typeof createSession>, contents: GoogleContent[]) {
    const raw = googleToCore({ contents }).msgs;
    const preview = stabilize(s, raw, { readonly: true }).messages;
    const live = stabilize(s, raw).messages;
    assert.deepEqual(preview.map(m => m.id), live.map(m => m.id));
    s.lastMessages = live;
    for (const m of live) s.state.messageRefs.byRaw[m.id] ??= "m" + String(Object.keys(s.state.messageRefs.byRaw).length + 1).padStart(5, "0");
    return live;
}

test("trimming an anonymous duplicate and appending as many messages never transfers folded media ownership", () => {
    for (const path of ["different.png", "same.png"]) {
        const s = createSession("anonymous-window");
        const full = [...anonymous("QUFB"), ...anonymous("QUFB", path)];
        const first = resendWithRefs(s, full);
        const old = first[1]!.id;
        s.state.blocks.push({ active: true, effectiveMessageIds: [old] } as typeof s.state.blocks[number]);
        assert.equal(resendWithRefs(s, full)[1]!.id, old);
        const shifted = [...anonymous("QUFB", path), { role: "model", parts: [{ text: "next" }] }, { role: "user", parts: [{ text: "more" }] }];
        const next = resendWithRefs(s, shifted)[1]!.id;
        assert.notEqual(next, old);
        assert.equal(resendWithRefs(s, shifted)[1]!.id, next);
    }
});

test("a head trim cannot transfer a folded picture through a repeated explicit tag, even after an append", () => {
    for (const seed of [false, true]) for (const append of [false, true]) {
        const s = createSession("duplicate-trim");
        if (seed) resendWithRefs(s, read("same", "QUFB"));
        const history = Array.from({ length: 3 }, () => read("same", "QUFB")).flat();
        const before = resendWithRefs(s, history);
        const old = before[1]!.id;
        s.state.blocks.push({ active: true, effectiveMessageIds: [old] } as typeof s.state.blocks[number]);
        const after = history.slice(2);
        if (append) after.push({ role: "model", parts: [{ text: "next" }] }, { role: "user", parts: [{ text: "more" }] });
        const next = resendWithRefs(s, after).map(m => m.id);
        assert.ok(!next.includes(old), "a folded sibling must not hide a later picture");
        assert.deepEqual(resendWithRefs(s, after).map(m => m.id), next);
    }
});

test("PBT: a trimmed mixed-media call group cannot donate a folded ID to any remaining sibling", () => {
    const variants = ["QUFB", "QkJC", undefined];
    for (const kind of ["repeated tag", "anonymous", "response only"]) {
        const pair = (data?: string) => {
            if (kind === "repeated tag") return read("same", data);
            const both = anonymous(data);
            return kind === "response only" ? both.slice(1) : both;
        };
        // The first image is folded. Exhaust all following image/shell
        // patterns and every non-empty head trim with an equal-size append.
        for (let length = 2; length <= 5; length++) {
            for (let mask = 0; mask < variants.length ** (length - 1); mask++) {
                const turns = [pair("QUFB")];
                for (let i = 0; i < length - 1; i++) turns.push(pair(variants[Math.floor(mask / variants.length ** i) % variants.length]));
                const full = turns.flat();
                for (let drop = 1; drop < length; drop++) {
                    const s = createSession("mixed-trim");
                    const old = resendWithRefs(s, full)[turns[0]!.length - 1]!.id;
                    s.state.blocks.push({ active: true, effectiveMessageIds: [old] } as typeof s.state.blocks[number]);
                    const tail = turns.slice(drop).flat();
                    const next = [...tail, ...Array.from({ length: full.length - tail.length }, (_, i) =>
                        ({ role: "user", parts: [{ text: "next " + i }] }))];
                    const ids = resendWithRefs(s, next).map(m => m.id);
                    assert.ok(!ids.includes(old), JSON.stringify({ kind, length, mask, drop }));
                    assert.equal(new Set(ids).size, ids.length);
                    assert.deepEqual(resendWithRefs(s, next).map(m => m.id), ids);
                }
            }
        }
    }
});

test("a later anonymous image edit or removal leaves an earlier unchanged fold intact", () => {
    for (const path of ["same.png", "b.png"]) for (const data of [undefined, "QkJC"]) {
        const s = createSession("anonymous-edit");
        const first = resendWithRefs(s, [...anonymous("QUFB"), ...anonymous("QUFB", path)]);
        const old = first[1]!.id;
        s.state.blocks.push({ active: true, effectiveMessageIds: [old] } as typeof s.state.blocks[number]);
        const edited = [...anonymous("QUFB"), ...anonymous(data, path)];
        for (let retry = 0; retry < 2; retry++) {
            const now = resendWithRefs(s, edited);
            assert.equal(now[1]!.id, old);
            assert.notEqual(now[3]!.id, old);
        }
    }
});

test("a repeated tag from the first turn keeps the second picture separate when its sibling loses media", () => {
    const s = createSession("initial-duplicates");
    const pair = resendWithRefs(s, [...read("same", "QUFB"), ...read("same", "QUFB")]);
    const old = pair[1]!.id;
    s.metadata.batchPrune = { committed: { [old]: { kind: "shed-old-media", toolCallId: "same" } } };
    for (const data of [undefined, undefined, "QUFB"]) {
        const now = resendWithRefs(s, [...read("same", data), ...read("same", "QUFB")]);
        assert.notEqual(now[3]!.id, old);
        assert.equal(now[3]!.id, pair[3]!.id);
    }
});

test("a displaced anonymous result cannot satisfy a missing image fold through a recycled positional call", () => {
    const initial = googleToCore({ contents: [...anonymous("QUFB"), ...read("explicit"), ...anonymous()] }).msgs;
    const after = googleToCore({ contents: anonymous() }).msgs;
    const image = initial[1]!, plain = initial[3]!;
    assert.equal(after[1]!.toolCallId, image.toolCallId);
    assert.equal(after[1]!.id, plain.id);
    const covered = [image, plain];
    const plan = planReconciliation(initial.map(m => m.id), Object.fromEntries(covered.map(m => [m.id, {
        t: m.toolCallId, r: m.role, c: m.contentType, b: m.text!.length,
    }])), after, new Set(covered.map(m => m.id)));
    assert.equal(plan.claims.has(image.id), false);
});

test("reused wire call IDs never alternate duplicate ordinals across identical retries", () => {
    const s = createSession("ambiguous-call");
    const raw = googleToCore({ contents: [...read("same", "QUFB"), ...read("same", "QUFB")] }).msgs;
    const ids = raw.map(m => m.id);
    for (let i = 0; i < 3; i++) {
        assert.deepEqual(stabilize(s, raw).messages.map(m => m.id), ids);
    }
});

test("a positional Google call ID must not turn a later id-less text result into an old image", () => {
    const s = createSession("no-wire-id");

    const initial = googleToCore({ contents: [...anonymous("QUFB"), ...anonymous()] }).msgs;
    const first = stabilize(s, initial).messages;
    assert.equal(s.metadata.mediaToolResultIds, undefined);
    const trimmed = googleToCore({ contents: anonymous() }).msgs;
    assert.equal(trimmed[1]!.toolCallId, first[1]!.toolCallId, "the parser reused a positional call ID");
    assert.equal(stabilize(s, trimmed).messages[1]!.id, first[3]!.id);
    const old = first[1]!;
    const ids = first.map(m => m.id);
    const turn = googleToCore({ contents: [...anonymous(), { role: "user", parts: [{ text: "next" }] }] }).msgs;
    const plan = planReconciliation(ids, {
        [old.id]: { t: old.toolCallId, r: old.role, c: old.contentType, b: old.text!.length },
    }, turn, new Set([old.id]), { ids, canon: first.map(positionalFingerprint) });
    assert.equal(plan.claims.has(old.id), false, "a matching slot and synthesized call are not a reliable fold anchor");
    const together = googleToCore({ contents: [...anonymous("QUFB"), ...read("explicit", "QUFB")] }).msgs;
    const mixed = stabilize(s, together).messages;
    assert.notEqual(mixed[1]!.id, mixed[3]!.id);
    assert.deepEqual(stabilize(s, together).messages.map(m => m.id), mixed.map(m => m.id));
});

test("a second occurrence of an explicit call cannot displace its unchanged first image or claim a stripped slot", () => {
    for (const second of ["QUFB", "QkJC"]) {
        const s = createSession("repeated-tag");
        const send = (contents: GoogleContent[]) => stabilize(s, googleToCore({ contents }).msgs).messages;
        const original = send(read("same", "QUFB"))[1]!.id;
        const full = [...read("same", "QUFB"), ...read("same", second)];
        const pair = send(full);
        assert.equal(pair[1]!.id, original);
        assert.notEqual(pair[3]!.id, original);
        assert.deepEqual(send(full).map(m => m.id), pair.map(m => m.id));
        const shell = send([...read("same"), ...read("same", "QUFB")]);
        assert.notEqual(shell[3]!.id, original);
    }
});

test("replacing a call's image does not free its old ref, fold or shed receipt for a different reader", () => {
    for (const owner of ["ref", "fold", "shed"]) {
        const s = createSession("old-owner-" + owner);
        const send = (contents: GoogleContent[]) => resultIds(stabilize(s, googleToCore({ contents }).msgs).messages);
        const old = send(read("c1", "QUFB")).get("c1")!;
        if (owner === "ref") s.state.messageRefs.byRaw[old] = "m00002";
        if (owner === "fold") s.state.blocks.push({ active: true, effectiveMessageIds: [old] } as typeof s.state.blocks[number]);
        if (owner === "shed") s.metadata.batchPrune = { committed: { [old]: { kind: "shed-old-media", toolCallId: "c1" } } };
        const changed = send(read("c1", "QkJC")).get("c1");
        const current = [...read("c1", "QkJC"), ...read("c2", "QUFB")];
        const result = send(current);
        assert.notEqual(result.get("c2"), old, owner);
        assert.equal(result.get("c1"), changed);
        assert.deepEqual(send(current), result);
    }
});

test("stripped shells do not shift unrelated plain text siblings with the same output", () => {
    const s = createSession("mixed");
    const send = (data?: string) => resultIds(stabilize(s, googleToCore({
        contents: [...read("img", data), ...read("plain"), ...read("another")],
    }).msgs).messages);
    assert.deepEqual(send("QUFB"), send());
});

test("a real media or output edit changes identity and reset clears media ownership", t => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    t.after(_resetStoreForTest);
    const s = createSession("replacement");
    const id = (contents: GoogleContent[]) => resultIds(stabilize(s, googleToCore({ contents }).msgs).messages).get("c1");
    const first = id(read("c1", "QUFB"));
    const next = id(read("c1", "QkJC"));
    assert.notEqual(next, first);
    assert.equal(id(read("c1")), next);
    assert.notEqual(id(read("c1", undefined, "different output")), next);
    resetSessionCompression(s);
    assert.notEqual(id(read("c1")), next);
});

test("prepareGoogle: re-reading a shed image after the host stripped it keeps actual pixels and a new ref", async t => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    t.after(_resetStoreForTest);
    const session = createSession("read-same-image");
    const core = createCore();
    const opts = loadOptions({});
    const limit = 512000;
    const cfg = applyCompressSettings(defaultConfig(limit), limit, {
        batchPrune: { enabled: true, shedOldMedia: true, idleColdMinutes: 30 },
    });
    const image = (await new Jimp({ width: 1350, height: 1200, color: 0x0080ffff }).getBuffer("image/png")).toString("base64");
    const contents = (data?: string) => [
        { role: "user", parts: [{ text: "inspect screenshot" }] }, ...read("old", data),
        ...Array.from({ length: 22 }, (_, i) => [
            { role: "model", parts: [{ text: "ack " + i }] },
            { role: "user", parts: [{ text: "turn " + i }] },
        ]).flat(),
    ];
    async function send(body: GoogleRequestBody) {
        const stabilizeIds = (msgs: BiliMessage[]) => stabilize(session, msgs, { readonly: true }).messages;
        session.incomingImageIndex = buildIncomingImageIndex(body, "google", session.state, session.id, stabilizeIds);
        const prep = await prepareGoogle(structuredClone(body), opts, core, cfg, resolvePrompts(), {}, () => {},
            session, false, limit, "gemini-4-argon-high", true, false, "http://127.0.0.1:9999", { headers: {} } as http.IncomingMessage);
        session.incomingImageIndex = refreshIncomingImageIndex(body, "google", session.state, session.id, session.incomingImageIndex, stabilizeIds);
        const results = (JSON.parse(String(prep.body)) as GoogleRequestBody).contents.flatMap(c => c.parts).map(p => p.functionResponse);
        return { ref: (id: string) => session.state.messageRefs.byRaw[resultIds(prep.originalMessages).get(id)!],
            response: (id: string) => results.find(r => r?.id === id) };
    }
    const first = await send({ contents: contents(image) });
    const old = first.ref("old");
    assert.ok(old);
    const ledger = session.metadata.batchPrune as { lastPassAtMs: number };
    ledger.lastPassAtMs = Date.now() - 3600000;
    const aged = await send({ contents: contents(image) });
    assert.ok(JSON.stringify(aged.response("old")).includes(old), "exercise a real shed commit");
    const next = await send({ contents: [...contents(), ...read("new", image)] });
    assert.equal(next.response("new")?.parts?.[0]?.inlineData?.data === image, true, "new read must reach the model");
    assert.equal(next.ref("old"), old);
    assert.notEqual(next.ref("new"), old);
    assert.deepEqual([...session.incomingImageIndex!.keys()], [next.ref("new")]);
});
