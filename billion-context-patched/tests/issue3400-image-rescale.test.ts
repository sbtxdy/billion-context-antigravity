import { test } from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { Jimp } from "jimp";
import { coreToGoogle, googleToCore, type BiliMessage, type GoogleRequestBody } from "acp-kernel/wire";
import type { ProxyOptions } from "../src/config.js";

// #3400: egress image rescale (simplified re-do of #3295's removal). Contract:
// big images (>1600 longest edge or >100KB) are downscaled on the OUTBOUND
// copy only; originals stay in session storage; the model is told both sizes
// beside the image; acp_read_original_image returns the exact stored bytes and
// its results are structurally exempt from re-shrinking (the #3266 loop guard).
process.env.BILI_CONFIG_FILE = "/nonexistent/bili-issue3400-config.json";

const { createSession, peekSession } = await import("../src/session.js");
const { applyImageRescalePass, applyImageRescaleItems, executeReadOriginalImage,
    buildRescaleNote, clearRescaleEncodeCache,
} = await import("../src/image-rescale.js");
const { executeProxyToolAsync } = await import("../src/loop/core.js");
const { buildIncomingImageIndex, messageImageBytes, refreshIncomingImageIndex, restoreExportDir, writeRestoredImage } = await import("../src/image-restore.js");
const { storeEffectiveImageRescale, imageRescaleToolArmed } = await import("../src/ccr-store.js");
const { assignRefs, createCore, defaultConfig } = await import("acp-kernel");
const { judgeInboundOutbound } = await import("../src/invariant-judge.js");
const { startServer } = await import("../src/server.js");
const { SessionStore, _setStoreForTest } = await import("../src/persist.js");
const { _setForTest: setRegistryForTest } = await import("../src/registry.js");
const { startFakeUpstream } = await import("./wire-contract-fakes.js");

const root = mkdtempSync(path.join(tmpdir(), "issue3400-rescale-"));
const logLines: string[] = [];
const log = (level: string, msg: string): void => { logLines.push(`${level} ${msg}`); };

function ctxFor(sessionId: string, toolArmed = true) {
    const session = createSession(sessionId);
    return { session, ctx: { session, sessionId, log, maxDim: 1600, toolArmed } };
}

async function makePng(width: number, height: number): Promise<{ b64: string; bytes: number }> {
    const img = new Jimp({ width, height });
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const c = (((x % 256) << 16) | ((y % 256) << 8) | ((x + y) % 256)) >>> 0;
            img.setPixelColor((0xff000000 | c) >>> 0, x, y);
        }
    }
    const buf = await img.getBuffer("image/png");
    return { b64: buf.toString("base64"), bytes: buf.length };
}

async function makeBmp(width: number, height: number): Promise<{ b64: string; bytes: number }> {
    const seed = new Jimp({ width: 1, height: 1 });
    seed.setPixelColor(0xff8899aa, 0, 0);
    const img = await Jimp.read(await seed.getBuffer("image/bmp"));
    await img.resize({ w: width, h: height });
    const buf = await img.getBuffer("image/bmp");
    return { b64: buf.toString("base64"), bytes: buf.length };
}

test.beforeEach(() => {
    clearRescaleEncodeCache();
    logLines.length = 0;
    delete process.env.BILI_IMAGE_RESCALE;
});

const BIG = await makePng(2400, 1800);
const SMALL = await makePng(400, 300);
const BMP = await makeBmp(1601, 400);

function anthropicImageMsg(id: string, b64: string, mediaType = "image/png"): BiliMessage {
    return { id, role: "user", contentType: "text", text: "[image]", rawAnthropicBlock: { type: "image", source: { type: "base64", media_type: mediaType, data: b64 } } };
}

test("Google protected and mixed PDF results keep original images without sharing a BLOCKED restore handle", async () => {
    const { session, ctx } = ctxFor("blocked-image-handles");
    const body: GoogleRequestBody = { contents: [] };
    const ordinary = await makePng(640, 480);
    for (const [name, data] of [["report", BIG.b64], ["private", SMALL.b64], ["ordinary", ordinary.b64]] as const) {
        const parts = [{ inlineData: { mimeType: "image/png", data } }];
        if (name === "report") parts.unshift({ inlineData: { mimeType: "application/pdf", data: "JVBERi0xLjQ=" } });
        body.contents!.push(
            { role: "model", parts: [{ functionCall: { id: name, name, args: {} } }] },
            { role: "user", parts: [{ functionResponse: { id: name, name, response: { output: name }, parts } }] },
        );
    }
    const { msgs } = googleToCore(body);
    const turn = createCore().processTurn({ messages: msgs, state: session.state,
        config: { ...defaultConfig(200_000), protectedTools: ["private"] }, tokenCount: 1000, renderTags: "text-only" });
    session.state = turn.state;
    const results = msgs.filter(m => m.contentType === "tool-result");
    const [mixed, protectedRef, valid] = results.map(m => session.state.messageRefs.byRaw[m.id]);
    assert.deepEqual([mixed, protectedRef], ["BLOCKED", "BLOCKED"]);
    assert.match(valid, /^m\d{5,}$/);
    const index = buildIncomingImageIndex(body, "google", session.state, session.id);
    session.incomingImageIndex = refreshIncomingImageIndex(body, "google", session.state, session.id, index);
    const out = await applyImageRescalePass(results, { ...ctx, maxDim: 128 });
    assert.equal(out[0] === results[0] && out[1] === results[1], true, "both protected originals must pass through unchanged");
    assert.deepEqual([...index.keys()], [valid]);
    assert.deepEqual([...session.incomingImageIndex.keys()], [valid]);
    assert.equal(readdirSync(restoreExportDir(session.id)).length, 1, "only the numbered image may be written");
    const notes = out.filter(m => m.id.startsWith("acp_imgnote_"));
    assert.equal(notes.length, 1);
    assert.ok(notes[0].text?.includes(`acp_read_original_image("${valid}")`));
    const restored = await executeReadOriginalImage({ ref: valid }, session, log);
    assert.equal(restored.image?.base64 === ordinary.b64, true);
});

test("Google rescale keeps original pixels when a newly assigned handle cannot be archived", async () => {
    const { session, ctx } = ctxFor("new-spill-failure");
    const body: GoogleRequestBody = { contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: BIG.b64 } }] }] };
    const { msgs } = googleToCore(body);
    session.incomingImageIndex = buildIncomingImageIndex(body, "google", session.state, session.id);
    session.state.messageRefs = assignRefs(msgs, { existing: session.state.messageRefs, nextIndex: 1 }).map;
    const ref = session.state.messageRefs.byRaw[msgs[0]!.id]!;
    const dir = restoreExportDir(session.id);
    mkdirSync(path.dirname(dir), { recursive: true });
    writeFileSync(dir, "closed");
    assert.equal(await applyImageRescalePass(msgs, ctx) === msgs, true, "do not advertise an unavailable original");
    assert.equal(session.incomingImageIndex.has(ref), false);
    renameSync(dir, dir + ".aside");
    const retried = await applyImageRescalePass(msgs, ctx);
    assert.ok(messageImageBytes(retried[0]!)[0]!.bytes < BIG.bytes, "retry should now downscale");
    const restored = await executeReadOriginalImage({ ref }, session, () => {});
    assert.equal(restored.image?.base64 === BIG.b64, true);
});

test("big image shrunk: anthropic standalone gets copied block + adjacent note message", async () => {
    const { session, ctx } = ctxFor("s-anth");
    session.state.messageRefs.byRaw["msg_img_1"] = "m12345";
    const input = [anthropicImageMsg("msg_img_1", BIG.b64)];
    const out = await applyImageRescalePass(input, ctx);
    assert.equal(out.length, 2);
    const block = out[0].rawAnthropicBlock as { source: { data: string } };
    assert.notEqual(block.source.data, BIG.b64);
    const decoded = await Jimp.read(Buffer.from(block.source.data, "base64"));
    assert.ok(decoded.width <= 1600 && decoded.height <= 1600, `shrunk dims ${decoded.width}x${decoded.height}`);
    assert.notEqual(out[0], input[0], "input object not mutated in place");
    assert.equal(out[1].id, "acp_imgnote_msg_img_1");
    assert.equal(out[1].role, "user");
    assert.match(String(out[1].text), /^\[bili\]\[resized\] 本图已降采样\/downsampled: now \d+×\d+ \(\d+KB\), original 2400×1800 \(\d+KB\)\. \(≈[\d.]+×\) Call acp_read_original_image\("m12345"\) to read the original when full-resolution detail matters \(small text, colors, alignment\)\. 需要原分辨率细节时调用该工具读取原图,按需读取。$/);
    // original sidecar untouched in the input array
    assert.equal((input[0].rawAnthropicBlock as { source: { data: string } }).source.data, BIG.b64);
});

test("small image passes untouched (object identity preserved)", async () => {
    const { session, ctx } = ctxFor("s-small");
    const input = [anthropicImageMsg("msg_small", SMALL.b64)];
    const out = await applyImageRescalePass(input, ctx);
    assert.equal(out.length, 1);
    assert.equal(out[0], input[0]);
});

test("low-benefit image kept (re-encode saves <20% → keep-smaller)", async () => {
    const { session, ctx } = ctxFor("s-bmp");
    // 1601x400 flat BMP: gated by width, but BMP bytes scale ~linearly with
    // pixel count — the 1600x400 re-encode is ~0.999x of the original, above
    // the 0.8 keep-smaller threshold, so it must pass through byte-identical.
    const input = [anthropicImageMsg("msg_bmp", BMP.b64, "image/bmp")];
    const out = await applyImageRescalePass(input, ctx);
    assert.equal(out.length, 1);
    assert.equal(out[0], input[0]);
});

test("hash cache: same content encodes once, cache hits log nothing", async () => {
    const { session, ctx } = ctxFor("s-cache");
    const h1 = [anthropicImageMsg("msg_a", BIG.b64)];
    await applyImageRescalePass(h1, ctx);
    const firstLogs = logLines.filter((l) => l.includes("[image-rescale]")).length;
    assert.equal(firstLogs, 1);
    const h2 = [anthropicImageMsg("msg_b", BIG.b64)];
    await applyImageRescalePass(h2, ctx);
    assert.equal(logLines.filter((l) => l.includes("[image-rescale]")).length, 1, "second identical image must hit the cache without re-encoding or re-logging");
    const d1 = (h1[0].rawAnthropicBlock as { source: { data: string } }).source.data;
    const d2 = (h2[0].rawAnthropicBlock as { source: { data: string } }).source.data;
    assert.equal(d2, d1);
});

test("byte-stable: same history → identical outbound bytes across cache states", async () => {
    const build = (): BiliMessage[] => [anthropicImageMsg("msg_x", BIG.b64), { id: "msg_t", role: "user", contentType: "text", text: "hi" }];
    const s1 = createSession("s-stab");
    const c1 = { session: s1, sessionId: "s-stab", log, maxDim: 1600, toolArmed: true };
    const out1 = JSON.stringify(await applyImageRescalePass(build(), c1));
    clearRescaleEncodeCache();
    const s2 = createSession("s-stab");
    const c2 = { session: s2, sessionId: "s-stab", log, maxDim: 1600, toolArmed: true };
    const out2 = JSON.stringify(await applyImageRescalePass(build(), c2));
    assert.equal(out2, out1, "two independent encodes of the same history must be byte-identical (upstream prefix-cache protection)");
});

for (const [firstDim, nextDim] of [[1600, 800], [800, 1600]]) {
    test(`encode cache respects a changed dimension limit (${firstDim} to ${nextDim})`, async () => {
        const { ctx } = ctxFor(`s-cache-dim-${firstDim}`);
        const input = [anthropicImageMsg("msg_dim", BIG.b64)];
        const first = await applyImageRescalePass(input, { ...ctx, maxDim: firstDim });
        const next = await applyImageRescalePass(input, { ...ctx, maxDim: nextDim });
        const imageData = (messages: BiliMessage[]) => (messages[0].rawAnthropicBlock as { source: { data: string } }).source.data;
        const decoded = await Jimp.read(Buffer.from(imageData(next), "base64"));
        assert.equal(decoded.width, nextDim, "cached encodes must use the current policy");
        assert.notEqual(imageData(first), imageData(next));
        assert.deepEqual(await applyImageRescalePass(input, { ...ctx, maxDim: nextDim }), next, "the same policy still reuses byte-identical output");
        assert.equal(logLines.filter((line) => line.includes("[image-rescale]")).length, 2);
    });
}

test("a cached low-benefit result does not suppress a later stricter resize", async () => {
    const { ctx } = ctxFor("s-cache-null-dim");
    const input = [anthropicImageMsg("msg_null_dim", BMP.b64, "image/bmp")];
    assert.equal((await applyImageRescalePass(input, { ...ctx, maxDim: 1600 }))[0], input[0]);
    const next = await applyImageRescalePass(input, { ...ctx, maxDim: 800 });
    const block = next[0].rawAnthropicBlock as { source: { data: string } };
    const decoded = await Jimp.read(Buffer.from(block.source.data, "base64"));
    assert.equal(decoded.width, 800);
});

test("openai singular image_url converts to plural parts with inline note", async () => {
    const { session, ctx } = ctxFor("s-openai");
    session.state.messageRefs.byRaw["msg_o"] = "m20001";
    const input: BiliMessage[] = [{
        id: "msg_o", role: "user", contentType: "text", text: "look",
        rawOpenaiContent: { type: "image_url", image_url: { url: `data:image/png;base64,${BIG.b64}` } },
        imageBase64: BIG.b64, imageMediaType: "image/png",
    }];
    const out = await applyImageRescalePass(input, ctx);
    assert.equal(out.length, 1);
    const m = out[0];
    assert.equal(m.rawOpenaiContent, undefined);
    assert.equal(m.imageBase64, undefined);
    assert.ok(Array.isArray(m.rawOpenaiContentParts));
    const parts = m.rawOpenaiContentParts as Array<Record<string, unknown>>;
    assert.equal(parts.length, 2);
    const url = (parts[0].image_url as { url: string }).url;
    assert.match(url, /^data:image\/png;base64,/);
    assert.notEqual(url, `data:image/png;base64,${BIG.b64}`);
    assert.equal(parts[1].type, "text");
    assert.match(String(parts[1].text), /acp_read_original_image\("m20001"\)/);
});

test("google inlineData shrunk, note appended to core text (never a raw text part)", async () => {
    const { session, ctx } = ctxFor("s-google");
    session.state.messageRefs.byRaw["msg_g"] = "m30001";
    const input: BiliMessage[] = [{
        id: "msg_g", role: "user", contentType: "text", text: "hello",
        rawGoogleParts: [{ inlineData: { mimeType: "image/png", data: BIG.b64 } }],
    }];
    const out = await applyImageRescalePass(input, ctx);
    assert.equal(out.length, 1);
    const parts = out[0].rawGoogleParts as Array<{ inlineData?: { data?: string } }>;
    assert.equal(parts.length, 1);
    assert.notEqual(parts[0].inlineData?.data, BIG.b64);
    assert.match(String(out[0].text), /^hello\n\n\[bili\]\[resized\] 本图已降采样\/downsampled:.*acp_read_original_image\("m30001"\)/);
});

test("responses item: image url replaced, NO text part inside item, note rides separate message", async () => {
    const { session, ctx } = ctxFor("s-resp");
    session.state.messageRefs.byRaw["msg_r"] = "m40001";
    const input: BiliMessage[] = [{
        id: "msg_r", role: "user", contentType: "text", text: "[image]",
        rawResponsesItem: {
            type: "message", role: "user",
            content: [{ type: "input_text", text: "see" }, { type: "input_image", image_url: `data:image/png;base64,${BIG.b64}` }],
        },
    }];
    const out = await applyImageRescalePass(input, ctx);
    assert.equal(out.length, 2);
    const content = (out[0].rawResponsesItem as { content: Array<Record<string, unknown>> }).content;
    assert.equal(content.length, 2, "no note part may be inserted inside the item (verbatim round-trip condition)");
    assert.match(String(content[1].image_url), /^data:image\/png;base64,/);
    assert.notEqual(content[1].image_url, `data:image/png;base64,${BIG.b64}`);
    assert.equal(out[1].id, "acp_imgnote_msg_r");
    assert.match(String(out[1].text), /acp_read_original_image\("m40001"\)/);
});

test("items walker (responses steady path): shrinks + inserts input_text note after the image", async () => {
    const { session, ctx } = ctxFor("s-items");
    const items = [
        { type: "message", role: "user", content: [{ type: "input_text", text: "see" }, { type: "input_image", image_url: `data:image/png;base64,${BIG.b64}` }] },
    ];
    const out = (await applyImageRescaleItems(items, ctx)) as Array<{ content: Array<Record<string, unknown>> }>;
    assert.equal(out.length, 1);
    assert.equal(out[0].content.length, 3);
    assert.equal(out[0].content[2].type, "input_text");
    assert.match(String(out[0].content[2].text), /^\[bili\]\[resized\] 本图已降采样\/downsampled:/);
});

test("items walker exemption: output answering acp_read_original_image passes verbatim", async () => {
    const { session, ctx } = ctxFor("s-items-exempt");
    const items = [
        { type: "function_call", call_id: "call_1", name: "acp_read_original_image", arguments: '{"ref":"m12345"}' },
        { type: "function_call_output", call_id: "call_1", output: [{ type: "input_image", image_url: `data:image/png;base64,${BIG.b64}` }] },
    ];
    const out = (await applyImageRescaleItems(items, ctx)) as unknown[];
    assert.equal(out.length, 2);
    assert.equal(out[1], items[1], "exempt tool output must be the SAME object (untouched)");
});

test("structural loop guard: carrier message with toolName acp_read_original_image is never re-shrunk", async () => {
    const { session, ctx } = ctxFor("s-guard");
    const input: BiliMessage[] = [{
        id: "acp_loop_r2_img_call_1", role: "user", contentType: "text",
        text: "[bili] 原图已读取,完整分辨率的原始图片如下。",
        toolName: "acp_read_original_image", imageBase64: BIG.b64, imageMediaType: "image/png",
    }];
    const out = await applyImageRescalePass(input, ctx);
    assert.equal(out.length, 1);
    assert.equal(out[0], input[0], "the returned ORIGINAL must survive subsequent rounds byte-identical (#3266 regression pin)");
});

test("knob off (BILI_IMAGE_RESCALE=0): pass returns the same array untouched", async () => {
    process.env.BILI_IMAGE_RESCALE = "0";
    try {
        const { session, ctx } = ctxFor("s-off");
        const input = [anthropicImageMsg("msg_off", BIG.b64)];
        const out = await applyImageRescalePass(input, ctx);
        assert.equal(out, input);
    } finally {
        delete process.env.BILI_IMAGE_RESCALE;
    }
});

test("size-only note when the tool lane is not armed (codex/plugin lanes)", async () => {
    const { session, ctx } = ctxFor("s-codex", false);
    session.state.messageRefs.byRaw["msg_c"] = "m50001";
    const input = [anthropicImageMsg("msg_c", BIG.b64)];
    const out = await applyImageRescalePass(input, ctx);
    assert.equal(out.length, 2);
    assert.match(String(out[1].text), /^\[bili\]\[resized\] 本图已降采样\/downsampled: now \d+×\d+ \(\d+KB\), original 2400×1800 \(\d+KB\)。$/);
    assert.doesNotMatch(String(out[1].text), /acp_read_original_image/);
});

test("buildRescaleNote: deterministic templates (full + size-only)", () => {
    const full = buildRescaleNote({ ref: "m12345", toolArmed: true, width: 1600, height: 1173, kb: 73, origWidth: 2140, origHeight: 1560, origKb: 317, ratio: 4.3 });
    assert.equal(full, "[bili][resized] 本图已降采样/downsampled: now 1600×1173 (73KB), original 2140×1560 (317KB). (≈4.3×) Call acp_read_original_image(\"m12345\") to read the original when full-resolution detail matters (small text, colors, alignment). 需要原分辨率细节时调用该工具读取原图,按需读取。");
    assert.equal(full, buildRescaleNote({ ref: "m12345", toolArmed: true, width: 1600, height: 1173, kb: 73, origWidth: 2140, origHeight: 1560, origKb: 317, ratio: 4.3 }));
    const sizeOnly = buildRescaleNote({ ref: "m12345", toolArmed: false, width: 1600, height: 1173, kb: 73, origWidth: 2140, origHeight: 1560, origKb: 317, ratio: 4.3 });
    assert.equal(sizeOnly, "[bili][resized] 本图已降采样/downsampled: now 1600×1173 (73KB), original 2140×1560 (317KB)。");
    const noRef = buildRescaleNote({ ref: undefined, toolArmed: true, width: 1600, height: 1173, kb: 73, origWidth: 2140, origHeight: 1560, origKb: 317, ratio: 4.3 });
    assert.equal(noRef, sizeOnly);
});

test("gate stamping: storeEffectiveImageRescale/imageRescaleToolArmed", () => {
    const s = createSession("s-gate");
    assert.equal(imageRescaleToolArmed(s), false);
    storeEffectiveImageRescale(s, true);
    assert.equal(imageRescaleToolArmed(s), true);
    storeEffectiveImageRescale(s, undefined);
    assert.equal(imageRescaleToolArmed(s), false);
});

test("executeReadOriginalImage: returns EXACT stored bytes + cumulative counter", async () => {
    const session = createSession("s-read");
    const imgPath = path.join(root, "original.png");
    const buf = Buffer.from(BIG.b64, "base64");
    writeFileSync(imgPath, buf);
    session.incomingImageIndex = new Map([["m12345", [{ mediaType: "image/png", bytes: buf.length, width: 2400, height: 1800, path: imgPath }]]]);
    const r1 = await executeReadOriginalImage({ ref: "m12345" }, session, log);
    assert.equal(r1.outcome, "success");
    assert.equal(r1.image?.base64, BIG.b64, "returned bytes must equal the stored original exactly");
    assert.equal(r1.image?.mediaType, "image/png");
    assert.match(r1.text, new RegExp(imgPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    const counter = session.metadata.imageRescaleReads as { count: number; bytes: number };
    assert.deepEqual(counter, { count: 1, bytes: buf.length });
    await executeReadOriginalImage({ ref: "m12345" }, session, log);
    assert.deepEqual(session.metadata.imageRescaleReads, { count: 2, bytes: buf.length * 2 });
    assert.match(logLines.at(-1) ?? "", /session-cumulative 2 read\(s\)/);
});

test("executeReadOriginalImage: invalid / unknown / evicted refs fail cleanly", async () => {
    const session = createSession("s-read-fail");
    const bad = await executeReadOriginalImage({ ref: "not-a-ref" }, session, log);
    assert.equal(bad.outcome, "failure");
    const missing = await executeReadOriginalImage({ ref: "m99999" }, session, log);
    assert.equal(missing.outcome, "failure");
    assert.match(missing.text, /no original image stored/);
    session.incomingImageIndex = new Map([["m12345", [{ mediaType: "image/png", bytes: 10, width: 10, height: 10, path: path.join(root, "gone.png") }]]]);
    const evicted = await executeReadOriginalImage({ ref: "m12345" }, session, log);
    assert.equal(evicted.outcome, "failure");
    assert.match(evicted.text, /evicted/);
});

// #3400 spec goal 2 pin: the shrink must happen on the OUTBOUND COPY ONLY.
// Regression pinned: prepare-* once reassigned its local processedMessages to
// the rescaled array, and Prepared returned that local — leaking shrunken bytes
// plus synthetic acp_imgnote_* messages into rememberPluginMessages() →
// session.transient.pluginMessages (the tool-API compress anchor view), i.e.
// the session storage no longer kept what the wire received. This test drives
// one real request through startServer and checks BOTH halves: upstream saw the
// shrunken image, while the remembered session view keeps the original bytes
// byte-exact and contains no synthetic note messages.
test("persistence invariant: session incomingImageIndex keeps ORIGINAL image bytes while Google egress sends shrunken (#3400)", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const fake = await startFakeUpstream("google");
    const opts: ProxyOptions = {
        port: 0,
        host: "127.0.0.1",
        upstream: fake.url,
        routes: { [fake.url]: { models: { "gemini-test": { context: 100_000 } } } },
        modelContextLimit: 100_000,
        kernelConfig: defaultConfig(100_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        log: false,
        sessionHeader: "x-acp-session",
        debug: false,
        passthrough: false,
        autoUpdate: false,
        compat: { roles: {} },
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        streamErrorShape: "protocol",
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    };
    const proxy = await startServer(opts);
    try {
        await once(proxy, "listening");
        const port = (proxy.address() as { port: number }).port;
        const res = await fetch(`http://127.0.0.1:${port}/bili/${fake.url}/v1beta/models/gemini-test:streamGenerateContent?alt=sse`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-api-key": "test", "x-acp-session": "wc-persist-pin" },
            body: JSON.stringify({
                contents: [{ role: "user", parts: [
                    { text: "look at this" },
                    { inlineData: { mimeType: "image/png", data: BIG.b64 } },
                ] }],
            }),
        });
        assert.equal(res.status, 200);
        await res.text();

        // Egress half: the forwarded Google body carried the SHRUNKEN image.
        const fwdBody = fake.requests[0]?.body as { contents?: Array<{ parts?: Array<{ inlineData?: { data?: string } }> }> } | undefined;
        const fwdImage = fwdBody?.contents?.flatMap((c) => c.parts ?? []).find((p) => p.inlineData?.data);
        assert.ok(fwdImage, "forwarded body carries the inlineData image part");
        assert.notEqual(fwdImage.inlineData?.data, BIG.b64, "egress copy must be downscaled");

        // Storage half: session incomingImageIndex keeps the ORIGINAL bytes byte-exact.
        const session = peekSession("wc-persist-pin");
        assert.ok(session, "session exists after the turn");
        const indexedRefs = [...(session.incomingImageIndex?.keys() ?? [])];
        assert.ok(indexedRefs.length >= 1, "original image indexed on session");
        const restored = await executeReadOriginalImage({ ref: indexedRefs[0]! }, session, log);
        assert.equal(restored.image?.base64, BIG.b64, "restored original must match BIG.b64 byte-exact");
    } finally {
        await new Promise<void>((resolve, reject) => proxy.close((e) => (e ? reject(e) : resolve())));
        await fake.close();
    }
});

test("PTC original receipt: real restore survives an Anthropic ipython tool result", async () => {
    const { session, ctx } = ctxFor("s-ptc-original");
    const imgPath = path.join(root, "ptc-original.png");
    const buf = Buffer.from(BIG.b64, "base64");
    writeFileSync(imgPath, buf);
    session.incomingImageIndex = new Map([["m12345", [{ mediaType: "image/png", bytes: buf.length, width: 2400, height: 1800, path: imgPath }]]]);
    const restored = await executeReadOriginalImage({ ref: "m12345" }, session, log);
    assert.ok(restored.image);
    const input: BiliMessage[] = [{
        id: "ptc-result", role: "tool", contentType: "tool-result", toolName: "ipython", text: restored.text,
        rawAnthropicBlock: { type: "tool_result", tool_use_id: "ptc", content: [
            { type: "text", text: restored.text },
            { type: "image", source: { type: "base64", media_type: restored.image.mediaType, data: restored.image.base64 } },
        ] },
    }];
    const before = JSON.stringify(input);
    const out = await applyImageRescalePass(input, ctx);
    assert.equal(out[0], input[0], "receipt-bound original must survive PTC unchanged");
    assert.equal(JSON.stringify(input), before, "history remains byte-exact");
    assert.match(restored.text, /^Original image for m12345 restored .*\nBillion original image receipt v1 sha256=[a-f0-9]{64}$/);
});

const RECEIPT = `Billion original image receipt v1 sha256=${createHash("sha256").update(Buffer.from(BIG.b64, "base64")).digest("hex")}`;
const OTHER = (await makePng(2200, 1700)).b64;
type ImageTestPart = { type: string; text?: string; image_url?: string };
const responseImage = (b64: string): ImageTestPart => ({ type: "input_image", image_url: `data:image/png;base64,${b64}` });

test("PTC original receipt: Responses steady and rebuilt outputs protect only matching images", async () => {
    const { ctx } = ctxFor("s-ptc-responses");
    for (const type of ["function_call_output", "custom_tool_call_output"]) {
        const input = [{ type, call_id: "ptc", output: [
            { type: "input_text", text: RECEIPT }, responseImage(BIG.b64), responseImage(OTHER),
        ] }];
        const before = JSON.stringify(input);
        const steady = await applyImageRescaleItems(input, ctx) as typeof input;
        assert.ok(steady[0].output[1].image_url === responseImage(BIG.b64).image_url, "matching original survives steady egress");
        assert.ok(steady[0].output[2].image_url !== responseImage(OTHER).image_url, "unrelated PTC image still shrinks");
        assert.equal(JSON.stringify(input), before, "history is untouched");
    }
});

test("PTC original receipt: missing, malformed, mismatched and unrelated receipts never exempt", async () => {
    const { ctx } = ctxFor("s-ptc-negative");
    const cases = ["", RECEIPT.replace("v1", "v2"), RECEIPT.slice(0, -1), `${RECEIPT} extra`,
        `Billion original image receipt v1 sha256=${"0".repeat(64)}`];
    for (const receipt of cases) {
        const input = [{ type: "function_call_output", call_id: "ptc", output: [
            { type: "input_text", text: receipt }, responseImage(BIG.b64),
        ] }];
        const steady = await applyImageRescaleItems(input, ctx) as typeof input;
        assert.ok(steady[0].output[1].image_url !== responseImage(BIG.b64).image_url, "invalid receipt follows ordinary shrink");
        const anth: BiliMessage = { id: "negative", role: "tool", contentType: "tool-result", toolName: "run_code", text: receipt,
            rawAnthropicBlock: { type: "tool_result", tool_use_id: "ptc", content: [
                { type: "text", text: receipt }, { type: "image", source: { type: "base64", media_type: "image/png", data: BIG.b64 } },
            ] } };
        const out = await applyImageRescalePass([anth], ctx);
        assert.ok(out[0] !== anth, "Anthropic invalid receipt follows ordinary shrink");
    }
    const otherOutput = [
        { type: "function_call_output", call_id: "receipt-only", output: [{ type: "input_text", text: RECEIPT }] },
        { type: "function_call_output", call_id: "image-only", output: [responseImage(BIG.b64)] },
        { type: "message", role: "user", content: [{ type: "input_text", text: RECEIPT }, responseImage(BIG.b64)] },
    ];
    const before = JSON.stringify(otherOutput);
    const out = await applyImageRescaleItems(otherOutput, ctx);
    assert.ok(!JSON.stringify(out).includes(BIG.b64), "receipt elsewhere or in a user message grants no exemption");
    assert.equal(JSON.stringify(otherOutput), before);
    clearRescaleEncodeCache();
    const freshCtx = ctxFor("s-fresh-process").ctx;
    const valid = [{ type: "function_call_output", call_id: "ptc", output: [{ type: "input_text", text: RECEIPT }, responseImage(BIG.b64)] }];
    assert.deepEqual(await applyImageRescaleItems(valid, freshCtx), valid, "receipt is stateless after cache/session reset");
    const ordinary = [{ type: "function_call_output", call_id: "ordinary", output: [responseImage(BIG.b64)] }];
    const normal = await applyImageRescaleItems(ordinary, ctxFor("s-other-session").ctx) as typeof ordinary;
    assert.ok(normal[0].output[0].image_url !== responseImage(BIG.b64).image_url, "exemption never leaks into encode cache");
});

test("PTC original receipt: Google-wire tool results protect only matching images", async () => {
    const { ctx } = ctxFor("s-ptc-google");
    const pos: BiliMessage = {
        id: "g-pos", role: "tool", contentType: "tool-result", toolName: "ipython", text: "",
        rawGoogleParts: [
            { text: RECEIPT },
            { inlineData: { mimeType: "image/png", data: BIG.b64 } },
            { inlineData: { mimeType: "image/png", data: OTHER } },
        ],
    };
    const out = await applyImageRescalePass([pos], ctx);
    assert.equal(out.length, 1);
    assert.notEqual(out[0], pos, "unrelated image must still produce a rescaled copy");
    const gp = out[0].rawGoogleParts as Array<{ inlineData?: { data?: string } }>;
    assert.equal(gp[1].inlineData?.data, BIG.b64, "receipt-bound original survives Google egress byte-identical");
    assert.notEqual(gp[2].inlineData?.data, OTHER, "unrelated PTC image still shrinks");
    const neg: BiliMessage = {
        id: "g-neg", role: "tool", contentType: "tool-result", toolName: "ipython", text: "",
        rawGoogleParts: [
            { text: RECEIPT.replace("v1", "v2") },
            { inlineData: { mimeType: "image/png", data: BIG.b64 } },
        ],
    };
    const nout = await applyImageRescalePass([neg], ctx);
    assert.notEqual(nout[0], neg, "invalid receipt follows ordinary shrink on the Google wire");
});

test("AC-H4: multi-image Google functionResponse rescale annotates indexed refs and acp_read_original_image fetches each original", async () => {
    const { session, ctx } = ctxFor("s-multi-google-rescale");
    const BIG_B = await makePng(2000, 1500);
    const BIG_C = await makePng(1900, 1400);

    // Spill originals to disk in wire order: [SMALL (idx 0, NOT rescaled), BIG_B (idx 1), BIG_C (idx 2)]
    const p0 = path.join(root, "multi-0-small.png");
    const p1 = path.join(root, "multi-1-bigb.png");
    const p2 = path.join(root, "multi-2-bigc.png");
    writeFileSync(p0, Buffer.from(SMALL.b64, "base64"));
    writeFileSync(p1, Buffer.from(BIG_B.b64, "base64"));
    writeFileSync(p2, Buffer.from(BIG_C.b64, "base64"));
    session.state.messageRefs.byRaw["g_fr_multi"] = "m00010";
    session.incomingImageIndex = new Map([
        [
            "m00010",
            [
                { mediaType: "image/png", bytes: SMALL.bytes, width: 400, height: 300, path: p0 },
                { mediaType: "image/png", bytes: BIG_B.bytes, width: 2000, height: 1500, path: p1 },
                { mediaType: "image/png", bytes: BIG_C.bytes, width: 1900, height: 1400, path: p2 },
            ],
        ],
    ]);

    const msg: BiliMessage = {
        id: "g_fr_multi",
        role: "tool",
        contentType: "tool-result",
        toolName: "browser_capture",
        text: "3 screenshots",
        rawGoogleParts: [
            {
                functionResponse: {
                    id: "call_3",
                    name: "browser_capture",
                    response: { output: "3 screenshots" },
                    parts: [
                        { inlineData: { mimeType: "image/png", data: SMALL.b64 } },
                        { inlineData: { mimeType: "image/png", data: BIG_B.b64 } },
                        { inline_data: { mime_type: "image/png", data: BIG_C.b64 } },
                    ] as unknown as Array<{ inlineData?: { mimeType: string; data: string } }>,
                },
            },
        ],
    };

    const out = await applyImageRescalePass([msg], ctx);
    assert.equal(out.length, 2, "rescaled functionResponse emits [copy, noteMsg]");
    const noteText = out[1]!.text ?? "";
    assert.ok(!noteText.includes('acp_read_original_image("m00010")'), `un-rescaled image 0 must not shift indices: ${noteText}`);
    assert.ok(noteText.includes('acp_read_original_image("m00010[-1]")'), `second image must quote m00010[-1]: ${noteText}`);
    assert.ok(noteText.includes('acp_read_original_image("m00010[-2]")'), `third image must quote m00010[-2]: ${noteText}`);

    // Round-trip every image via executeReadOriginalImage
    const orig0 = await executeReadOriginalImage({ ref: "m00010" }, session, log);
    const orig1 = await executeReadOriginalImage({ ref: "m00010[-1]" }, session, log);
    const orig2 = await executeReadOriginalImage({ ref: "m00010[-2]" }, session, log);
    assert.equal(orig0.outcome, "success");
    assert.equal(orig1.outcome, "success");
    assert.equal(orig2.outcome, "success");
    assert.equal(orig0.image?.base64, SMALL.b64, "m00010 returns image 0");
    assert.equal(orig1.image?.base64, BIG_B.b64, "m00010[-1] returns image 1");
    assert.equal(orig2.image?.base64, BIG_C.b64, "m00010[-2] returns image 2");

    // Out of bounds fails cleanly
    const oob = await executeReadOriginalImage({ ref: "m00010[-3]" }, session, log);
    assert.equal(oob.outcome, "failure");
    assert.match(oob.text, /out of range/i);
});

test("AC-H4 (reviewer P1): Responses split multi-image user cores rescale own imagePart with bare ref and update rawResponseImagePart", async () => {
    const BIG_R1 = await makePng(1950, 1400);
    const BIG_R2 = await makePng(1850, 1300);
    const url1 = `data:image/png;base64,${BIG_R1.b64}`;
    const url2 = `data:image/png;base64,${BIG_R2.b64}`;
    const sharedItem = {
        type: "message",
        role: "user",
        content: [
            { type: "input_text", text: "compare both" },
            { type: "input_image", image_url: url1 },
            { type: "input_image", image_url: url2 },
        ],
    };
    const { session, ctx } = ctxFor("s-responses-split-multi", true);
    session.state.messageRefs.byRaw["resp_img_1"] = "m00021";
    session.state.messageRefs.byRaw["resp_img_2"] = "m00022";
    const core1: BiliMessage = {
        id: "resp_img_1",
        role: "user",
        contentType: "text",
        text: "[image]",
        imagePart: true,
        imageMediaType: "image/png",
        imageBase64: BIG_R1.b64,
        rawResponseImagePart: { type: "input_image", image_url: url1 },
        rawResponsesItem: sharedItem,
    };
    const core2: BiliMessage = {
        id: "resp_img_2",
        role: "user",
        contentType: "text",
        text: "[image]",
        imagePart: true,
        imageMediaType: "image/png",
        imageBase64: BIG_R2.b64,
        rawResponseImagePart: { type: "input_image", image_url: url2 },
        rawResponsesItem: sharedItem,
    };
    const out = await applyImageRescalePass([core1, core2], ctx);
    assert.equal(out.length, 4, "each split image core produces [rescaledCore, noteMsg]");
    const [out1, note1, out2, note2] = out as [BiliMessage, BiliMessage, BiliMessage, BiliMessage];
    assert.ok(String(note1.text).includes('acp_read_original_image("m00021")'), `core1 must quote bare m00021: ${note1.text}`);
    assert.ok(!String(note1.text).includes("m00021[-1]"), `core1 must never emit bogus m00021[-1]: ${note1.text}`);
    assert.ok(String(note2.text).includes('acp_read_original_image("m00022")'), `core2 must quote bare m00022: ${note2.text}`);
    assert.ok(!String(note2.text).includes("m00022[-1]"), `core2 must never emit bogus m00022[-1]: ${note2.text}`);
    assert.notEqual(out1.rawResponseImagePart?.image_url, url1, "core1 rawResponseImagePart must reflect rescaled bytes");
    assert.notEqual(out2.rawResponseImagePart?.image_url, url2, "core2 rawResponseImagePart must reflect rescaled bytes");
    assert.equal(out1.rawResponseImagePart?.image_url, `data:image/png;base64,${out1.imageBase64}`);
    assert.equal(out2.rawResponseImagePart?.image_url, `data:image/png;base64,${out2.imageBase64}`);
});

test("AC-R2-2: googleToCore -> applyImageRescalePass -> coreToGoogle preserves [bili][resized] + exact handles and passes invariant-judge across user inlineData, snake_case inline_data, model inlineData, and functionResponse.parts", async () => {
    const BIG_USER_CAMEL = await makePng(2100, 1500);
    const BIG_MODEL = await makePng(2000, 1450);
    const BIG_USER_SNAKE = await makePng(1950, 1400);
    const BIG_FR = await makePng(1900, 1350);

    const body: GoogleRequestBody = {
        contents: [
            {
                role: "user",
                parts: [
                    { text: "inspect camelCase user screenshot" },
                    { inlineData: { mimeType: "image/png", data: BIG_USER_CAMEL.b64 } },
                ],
            },
            {
                role: "model",
                parts: [
                    { text: "here is the generated diagram" },
                    { inlineData: { mimeType: "image/png", data: BIG_MODEL.b64 } },
                ],
            },
            {
                role: "user",
                parts: [
                    { text: "inspect snake_case user screenshot" },
                    { inline_data: { mime_type: "image/png", data: BIG_USER_SNAKE.b64 } },
                ],
            },
            {
                role: "model",
                parts: [
                    { functionCall: { id: "call_cap_1", name: "capture_view", args: { tab: 1 } } },
                ],
            },
            {
                role: "user",
                parts: [
                    {
                        functionResponse: {
                            id: "call_cap_1",
                            name: "capture_view",
                            response: { output: "captured viewport" },
                            parts: [{ inlineData: { mimeType: "image/png", data: BIG_FR.b64 } }],
                        },
                    },
                ],
            },
        ],
    };

    const { msgs: inbound } = googleToCore(body);
    const inlineCores = inbound.filter((m) => m.imagePart === true);
    assert.equal(inlineCores.length, 3, "googleToCore marks all three inlineData/inline_data cores with imagePart: true");
    assert.deepEqual(inlineCores.map((m) => m.role), ["user", "assistant", "user"]);

    const { session, ctx } = ctxFor("s-ac-r2-2-google-roundtrip", true);
    session.state.messageRefs = assignRefs(inbound, {
        existing: session.state.messageRefs,
        nextIndex: 1,
    }).map;

    const userCamelCore = inlineCores[0]!;
    const modelImgCore = inlineCores[1]!;
    const userSnakeCore = inlineCores[2]!;
    const frCore = inbound.find((m) => m.contentType === "tool-result")!;
    const refUserCamel = session.state.messageRefs.byRaw[userCamelCore.id]!;
    const refModelImg = session.state.messageRefs.byRaw[modelImgCore.id]!;
    const refUserSnake = session.state.messageRefs.byRaw[userSnakeCore.id]!;
    const refFr = session.state.messageRefs.byRaw[frCore.id]!;
    assert.match(refUserCamel, /^m\d{5}$/);
    assert.match(refModelImg, /^m\d{5}$/);
    assert.match(refUserSnake, /^m\d{5}$/);
    assert.match(refFr, /^m\d{5}$/);

    const rescaled = await applyImageRescalePass(inbound, ctx);
    const imgNotes = rescaled.filter((m) => m.id.startsWith("acp_imgnote_"));
    assert.equal(imgNotes.length, 4, "all four rescaled Google image cores emit adjacent acp_imgnote_* messages");
    assert.deepEqual(
        imgNotes.map((m) => m.role),
        ["user", "assistant", "user", "user"],
        "adjacent note preserves m.role for user/model inline images and uses user for functionResponse",
    );

    const outboundContents = coreToGoogle(rescaled, { model: "gemini-2.5-pro" });
    assert.deepEqual(
        outboundContents.map((c) => c.role),
        ["user", "model", "user", "model", "user"],
        "coreToGoogle merges adjacent same-role note messages without breaking role alternation",
    );

    // 1. User camelCase inlineData shrunk + [bili][resized] note with exact handle
    const c0Img = outboundContents[0]!.parts.find((p) => p.inlineData?.data);
    const c0Note = outboundContents[0]!.parts.find((p) => typeof p.text === "string" && p.text.includes("[bili][resized]"));
    assert.ok(c0Img?.inlineData?.data && c0Img.inlineData.data.length < BIG_USER_CAMEL.b64.length, "user inlineData bytes shrunk");
    assert.ok(c0Note?.text?.includes(`acp_read_original_image("${refUserCamel}")`), `user camelCase note missing handle ${refUserCamel}: ${c0Note?.text}`);

    // 2. Model inlineData shrunk + [bili][resized] note with exact handle inside role:"model"
    const c1Img = outboundContents[1]!.parts.find((p) => p.inlineData?.data);
    const c1Note = outboundContents[1]!.parts.find((p) => typeof p.text === "string" && p.text.includes("[bili][resized]"));
    assert.ok(c1Img?.inlineData?.data && c1Img.inlineData.data.length < BIG_MODEL.b64.length, "model inlineData bytes shrunk");
    assert.ok(c1Note?.text?.includes(`acp_read_original_image("${refModelImg}")`), `model note missing handle ${refModelImg}: ${c1Note?.text}`);

    // 3. User snake_case inline_data shrunk + [bili][resized] note with exact handle
    const c2Img = outboundContents[2]!.parts.find((p) => p.inline_data?.data);
    const c2Note = outboundContents[2]!.parts.find((p) => typeof p.text === "string" && p.text.includes("[bili][resized]"));
    assert.ok(c2Img?.inline_data?.data && c2Img.inline_data.data.length < BIG_USER_SNAKE.b64.length, "user snake_case inline_data bytes shrunk");
    assert.ok(c2Note?.text?.includes(`acp_read_original_image("${refUserSnake}")`), `user snake_case note missing handle ${refUserSnake}: ${c2Note?.text}`);

    // 4. functionResponse.parts inlineData shrunk + [bili][resized] note ordered safely before functionResponse
    const c4Parts = outboundContents[4]!.parts;
    const c4NoteIdx = c4Parts.findIndex((p) => typeof p.text === "string" && p.text.includes("[bili][resized]"));
    const c4FrIdx = c4Parts.findIndex((p) => p.functionResponse !== undefined);
    assert.ok(c4NoteIdx >= 0 && c4FrIdx >= 0 && c4NoteIdx < c4FrIdx, "Gemini user part order places note before functionResponse");
    const c4FrImg = c4Parts[c4FrIdx]!.functionResponse?.parts?.[0]?.inlineData?.data;
    assert.ok(c4FrImg && c4FrImg.length < BIG_FR.b64.length, "functionResponse.parts inlineData bytes shrunk");
    assert.ok(c4Parts[c4NoteIdx]!.text?.includes(`acp_read_original_image("${refFr}")`), `functionResponse note missing handle ${refFr}: ${c4Parts[c4NoteIdx]!.text}`);

    // 5. Full inbound vs re-parsed outbound invariant-judge verification (including assistant rescale note)
    const { msgs: outboundCore } = googleToCore({ contents: outboundContents });
    const verdict = judgeInboundOutbound(inbound, outboundCore);
    assert.equal(verdict.ok, true, `invariant-judge must pass cleanly: ${JSON.stringify(verdict.violations)}`);
    assert.deepEqual(verdict.violations, []);
});

test("AC-R3-K1: rescaleGoogle skips non-image inlineData (PDF/audio) verbatim without shifting multi-image mNNNNN[-k] handles", async () => {
    const BIG1 = await makePng(2000, 1400);
    const BIG2 = await makePng(1900, 1500);
    const PDF_B64 = Buffer.from("%PDF-1.4\n" + "x".repeat(200_000)).toString("base64");
    const AUDIO_B64 = Buffer.from("ID3\x03\x00" + "y".repeat(200_000)).toString("base64");

    const { session, ctx } = ctxFor("s-ac-r3-k1-mixed-nonimg", true);
    const pdfPart = { inlineData: { mimeType: "application/pdf", data: PDF_B64 } };
    const audioPart = { inline_data: { mime_type: "audio/mpeg", data: AUDIO_B64 } };
    const msg: BiliMessage = {
        id: "g-mixed-top",
        role: "user",
        contentType: "text",
        text: "compare shots",
        rawGoogleParts: [
            pdfPart,
            { inlineData: { mimeType: "image/png", data: BIG1.b64 } },
            audioPart,
            { inline_data: { mime_type: "IMAGE/PNG", data: BIG2.b64 } },
        ] as BiliMessage["rawGoogleParts"],
    };
    const ref = "m00007";
    session.state.messageRefs = { byRaw: { [msg.id]: ref }, byRef: { [ref]: msg.id } };

    // Index through real messageImageBytes + writeRestoredImage
    const extracted = messageImageBytes(msg);
    assert.equal(extracted.length, 2, "only the 2 PNGs are extracted; PDF and audio are ignored");
    session.incomingImageIndex = new Map([
        [ref, extracted.map((im, i) => ({
            mediaType: im.mediaType,
            bytes: im.bytes,
            path: writeRestoredImage(ref, i, im, session.id)!,
        }))],
    ]);

    const out = await applyImageRescalePass([msg], ctx);
    const outParts = out[0]!.rawGoogleParts as Array<Record<string, unknown>>;
    assert.equal(outParts.length, 4);
    assert.deepEqual(outParts[0], pdfPart, "PDF inlineData must pass through byte-identical");
    assert.deepEqual(outParts[2], audioPart, "audio inline_data must pass through byte-identical");
    assert.ok(((outParts[1]!.inlineData as { data: string }).data).length < BIG1.b64.length, "first screenshot shrunk");
    assert.ok(((outParts[3]!.inline_data as { data: string }).data).length < BIG2.b64.length, "second screenshot shrunk");

    const notesText = out.map((m) => m.text ?? "").join("\n");
    assert.ok(notesText.includes(`acp_read_original_image("${ref}")`), `first screenshot must keep base handle ${ref}: ${notesText}`);
    assert.ok(notesText.includes(`acp_read_original_image("${ref}[-1]")`), `second screenshot must keep ${ref}[-1] without PDF/audio shift: ${notesText}`);
    assert.ok(!notesText.includes(`${ref}[-2]`), `must not shift to [-2]: ${notesText}`);

    const orig0 = await executeReadOriginalImage({ ref }, session, log);
    const orig1 = await executeReadOriginalImage({ ref: `${ref}[-1]` }, session, log);
    assert.equal(orig0.outcome, "success");
    assert.equal(orig1.outcome, "success");
    assert.equal(orig0.image?.base64, BIG1.b64, "base ref returns exact original BIG1");
    assert.equal(orig1.image?.base64, BIG2.b64, "[-1] ref returns exact original BIG2");
});

test("AC-R3-K1: functionResponse.parts with omitted mimeType stays consistent between buildIncomingImageIndex, rescaleGoogle, and acp_read_original_image", async () => {
    const BIG1 = await makePng(2000, 1300);
    const BIG2 = await makePng(1850, 1450);
    const PDF_B64 = Buffer.from("%PDF-1.4\n" + "z".repeat(160_000)).toString("base64");
    const pdfPart = { inlineData: { mimeType: "application/pdf", data: PDF_B64 } };

    const body: GoogleRequestBody = {
        contents: [
            { role: "model", parts: [{ functionCall: { id: "fc_omitted", name: "capture", args: {} } }] },
            {
                role: "user",
                parts: [{
                    functionResponse: {
                        id: "fc_omitted",
                        name: "capture",
                        response: { output: "captured two views + report.pdf" },
                        parts: [
                            pdfPart,
                            // Omitted mimeType on first image part:
                            { inlineData: { data: BIG1.b64 } } as unknown as { inlineData: { mimeType: string; data: string } },
                            { inlineData: { mimeType: "image/png", data: BIG2.b64 } },
                        ],
                    },
                }],
            },
        ],
    };

    const { session, ctx } = ctxFor("s-ac-r3-k1-fr-omitted-mime", true);
    const { msgs } = googleToCore(body);
    session.state.messageRefs = assignRefs(msgs, { existing: session.state.messageRefs, nextIndex: 1 }).map;

    // Build restore index via the real production entry point
    session.incomingImageIndex = buildIncomingImageIndex(body, "google", session.state, session.id);
    const frMsg = msgs.find((m) => m.contentType === "tool-result")!;
    const ref = session.state.messageRefs.byRaw[frMsg.id]!;
    const indexed = session.incomingImageIndex.get(ref);
    assert.equal(indexed?.length, 2, "both omitted-MIME PNG and explicit PNG must be indexed (PDF skipped)");
    assert.equal(indexed![0]!.mediaType, "image/png");

    // Rescale pass must shrink both images, leave PDF verbatim, and quote matching handles
    const rescaled = await applyImageRescalePass(msgs, ctx);
    const outFrMsg = rescaled.find((m) => m.id === frMsg.id)!;
    const outFrFirst = (outFrMsg.rawGoogleParts as Array<{ functionResponse?: { parts?: Array<Record<string, unknown>> } }> | undefined)?.[0];
    const outFrParts = outFrFirst?.functionResponse?.parts!;
    assert.equal(outFrParts.length, 3);
    assert.deepEqual(outFrParts[0], pdfPart, "PDF inside functionResponse.parts stays verbatim");
    assert.ok(((outFrParts[1]!.inlineData as { data: string }).data).length < BIG1.b64.length, "omitted-MIME screenshot shrunk");
    assert.ok(((outFrParts[2]!.inlineData as { data: string }).data).length < BIG2.b64.length, "explicit-MIME screenshot shrunk");

    const noteMsg = rescaled.find((m) => m.id.startsWith("acp_imgnote_"))!;
    assert.ok(noteMsg.text!.includes(`acp_read_original_image("${ref}")`), `missing base handle ${ref}: ${noteMsg.text}`);
    assert.ok(noteMsg.text!.includes(`acp_read_original_image("${ref}[-1]")`), `missing [-1] handle: ${noteMsg.text}`);

    // Round-trip both handles through acp_read_original_image
    const read0 = await executeReadOriginalImage({ ref }, session, log);
    const read1 = await executeReadOriginalImage({ ref: `${ref}[-1]` }, session, log);
    assert.equal(read0.outcome, "success");
    assert.equal(read1.outcome, "success");
    assert.equal(read0.image?.base64, BIG1.b64, "omitted-MIME screenshot round-trips exact original bytes");
    assert.equal(read0.image?.mediaType, "image/png");
    assert.equal(read1.image?.base64, BIG2.b64, "second screenshot round-trips exact original bytes");
});

test("executeProxyToolAsync forwards acp_read_original_image log without double [info]/[sessionId] prefix", async () => {
    const session = createSession("s-log-prefix");
    const imgPath = path.join(root, "original-log-prefix.png");
    const buf = Buffer.from(BIG.b64, "base64");
    writeFileSync(imgPath, buf);
    session.incomingImageIndex = new Map([["m12345", [{ mediaType: "image/png", bytes: buf.length, width: 2400, height: 1800, path: imgPath }]]]);

    const relayedLogs: string[] = [];
    const res = await executeProxyToolAsync(
        "acp_read_original_image",
        { ref: "m12345" },
        {
            core: {} as never,
            config: defaultConfig(400_000),
            messages: [],
            session,
            // Mirrors relay.ts ctx.log: prepends [session.id] on top of logger's [info]/[warn]
            log: (msgLine: string) => {
                const lvl = msgLine.startsWith("[warn:") ? "warn" : "info";
                relayedLogs.push(`[${lvl}] [${session.id}] ${msgLine}`);
            },
        },
    );
    assert.equal(res.outcome, "success");
    assert.equal(relayedLogs.length, 1);
    const line = relayedLogs[0]!;
    assert.match(line, /^\[info\] \[s-log-prefix\] \[image-rescale\] acp_read_original_image /);
    assert.equal(line.split("[info]").length - 1, 1, `must not duplicate [info]: ${line}`);
    assert.equal(line.split(`[${session.id}]`).length - 1, 1, `must not duplicate [sessionId]: ${line}`);
});

function makeSyntheticJpegWithSize(width: number, height: number, targetBytes: number): string {
    // Valid minimal JPEG header with SOF0 marker declaring width x height, padded to targetBytes.
    const buf = Buffer.alloc(Math.max(32, targetBytes), 0x42);
    buf[0] = 0xff; buf[1] = 0xd8; // SOI
    buf[2] = 0xff; buf[3] = 0xc0; // SOF0
    buf[4] = 0x00; buf[5] = 0x11; // segment length 17
    buf[6] = 0x08; // precision
    buf.writeUInt16BE(height, 7);
    buf.writeUInt16BE(width, 9);
    buf[11] = 0x03; // components
    buf[buf.length - 2] = 0xff; buf[buf.length - 1] = 0xd9; // EOI
    return buf.toString("base64");
}

test("same-dimension already-compact JPEG (<=0.20 B/px) skips Jimp decode at 0ms while high-bpp or oversized JPEGs still run", async (t) => {
    const { ctx } = ctxFor("s-jpeg-bpp-skip", true);
    let jimpReads = 0;
    const pixels = new Jimp({ width: 1024, height: 1018 });
    t.mock.method(pixels, "resize", () => pixels);
    t.mock.method(pixels, "getBuffer", async () => Buffer.alloc(30 * 1024));
    t.mock.method(Jimp, "read", async () => { jimpReads++; return pixels; });

    // 1024x1018 at 157KB (~0.154 B/px <= 0.20) with maxDim=1600 -> fast-skip without touching Jimp.
    const compactScreenshot = makeSyntheticJpegWithSize(1024, 1018, 157 * 1024);
    const compactMsg = anthropicImageMsg("msg_compact_jpg", compactScreenshot, "image/jpeg");
    const compactOut = await applyImageRescalePass([compactMsg], ctx);
    assert.equal(compactOut.length, 1);
    assert.equal(compactOut[0], compactMsg, "compact same-dim JPEG must pass through untouched");
    assert.equal(jimpReads, 0, "compact same-dim JPEG must not invoke Jimp decode");

    // 1024x1018 at 320KB (~0.314 B/px > 0.20) -> still enters Jimp re-encode.
    const heavySameDim = makeSyntheticJpegWithSize(1024, 1018, 320 * 1024);
    const heavyOut = await applyImageRescalePass([anthropicImageMsg("msg_heavy_jpg", heavySameDim, "image/jpeg")], ctx);
    assert.equal(jimpReads, 1, "high-bpp same-dim JPEG must still rescale");
    assert.equal(heavyOut.length, 2, "high-bpp same-dim JPEG rescaled + note attached");

    // 2048x1018 at 157KB (~0.077 B/px, but exceeds maxDim=1600) -> still enters Jimp resize.
    const oversizedCompact = makeSyntheticJpegWithSize(2048, 1018, 157 * 1024);
    const oversizedOut = await applyImageRescalePass([anthropicImageMsg("msg_big_jpg", oversizedCompact, "image/jpeg")], ctx);
    assert.equal(jimpReads, 2, "oversized JPEG exceeding maxDim must still rescale regardless of B/px");
    assert.equal(oversizedOut.length, 2);
});

test("applyImageRescalePass preserves deterministic message and log order across concurrent multi-image batches", async () => {
    const img1 = await makePng(2000, 1400);
    const img2 = await makePng(1950, 1350);
    const img3 = await makePng(1900, 1300);
    const { session, ctx } = ctxFor("s-concurrent-batch", true);
    session.state.messageRefs.byRaw["m_1"] = "m00001";
    session.state.messageRefs.byRaw["m_2"] = "m00002";
    session.state.messageRefs.byRaw["m_3"] = "m00003";
    const input = [
        anthropicImageMsg("m_1", img1.b64),
        anthropicImageMsg("m_2", img2.b64),
        anthropicImageMsg("m_3", img3.b64),
    ];
    const out = await applyImageRescalePass(input, ctx);
    assert.equal(out.length, 6);
    assert.deepEqual(
        out.map((m) => m.id),
        ["m_1", "acp_imgnote_m_1", "m_2", "acp_imgnote_m_2", "m_3", "acp_imgnote_m_3"],
    );
    const rescaleLogs = logLines.filter((l) => l.includes("[image-rescale]"));
    assert.equal(rescaleLogs.length, 3);
    assert.match(rescaleLogs[0]!, /m00001/);
    assert.match(rescaleLogs[1]!, /m00002/);
    assert.match(rescaleLogs[2]!, /m00003/);
});
