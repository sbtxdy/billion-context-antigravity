import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type http from "node:http";
import { createCore, defaultConfig, resolvePrompts, type Config } from "acp-kernel";
import { loadOptions } from "../src/config.js";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.js";
import { prepareGoogle } from "../src/server/prepare-google.js";
import { _resetSessionsForTest, getSession } from "../src/session.js";
import { renderRetrievalNotes } from "../src/ccr-store.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { anthropicToCore, googleToCore, openaiToCore, responsesToCore, type BiliMessage } from "acp-kernel/wire";
import { createInitialState } from "acp-kernel";
import {
    buildIncomingImageIndex,
    describeRestorable,
    messageImageBytes,
    parseImageRef,
    restoreExportDir,
    writeRestoredImage,
    type IndexedImage,
    type RestorableImage,
} from "../src/image-restore.ts";
import { resolveDecompress, type ProxyToolCtx } from "../src/decompress-shared.ts";
import { imagePlaceholdersForSummary } from "../src/image-note.ts";
import { countImagesInParsedBody, countImagesInRawBody, imageTokensInParsedBody, imageTokensInRawBody } from "../src/image-tokens.ts";
import { executeReadOriginalImage } from "../src/image-rescale.ts";
import type { WireProtocol } from "../src/util.js";

// Isolate stateDir() (hence restoreExportDir()) under a throwaway dir before any
// write. node --test gives each file its own process, so the env mutation is safe.
process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "bili-img-restore-"));

// A valid 1x1 PNG so decodeImageDims() resolves real dimensions.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const pngImg: RestorableImage = { mediaType: "image/png", b64: PNG, bytes: Buffer.byteLength(PNG, "base64") };
const dataUrl = `data:image/png;base64,${PNG}`;

const RED_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAE0lEQVR4AWP8z8DwnwEImBigAAAfFwICgH3ifwAAAABJRU5ErkJggg==";
const BLUE_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAE0lEQVR4AWNkYPj/nwEImBigAAAdGQICxBbJ1AAAAABJRU5ErkJggg==";

function responseImage(b64: string) {
    return { type: "input_image", image_url: `data:image/png;base64,${b64}` };
}

// Each wire converter has a distinct concrete signature; the test drives them
// uniformly on already-shaped bodies, so they are widened at the single call
// site below rather than forced into one callable type here.
const TO_CORE = {
    anthropic: anthropicToCore,
    openai: openaiToCore,
    responses: responsesToCore,
    google: googleToCore,
};
function coreMsgs(r: unknown): Array<{ id?: string }> {
    const m = Array.isArray(r) ? r : (r as { msgs?: unknown }).msgs;
    return (Array.isArray(m) ? m : []) as Array<{ id?: string }>;
}
// Run the protocol parser, assign each produced core message a deterministic ref
// (m00001..), then build the index. excludeImaged leaves imaged messages unref'd to
// exercise the "unref'd tail messages are skipped" path.
function buildIndex(proto: WireProtocol, body: unknown, excludeImaged = false, sessionId = "s1") {
    const conv = TO_CORE[proto] as unknown as (b: unknown) => unknown;
    const msgs = coreMsgs(conv(body));
    const state = createInitialState();
    msgs.forEach((m, i) => {
        if (!m.id) return;
        if (excludeImaged && messageImageBytes(m as never).length > 0) return;
        state.messageRefs.byRaw[m.id] = `m${String(i + 1).padStart(5, "0")}`;
    });
    return buildIncomingImageIndex(body, proto, state, sessionId);
}
function ctxWith(index: Map<string, IndexedImage[]> | undefined): ProxyToolCtx {
    // Only the imageRef branch of resolveDecompress is exercised here; it touches
    // nothing but session.incomingImageIndex and log, so a minimal ctx suffices.
    return { session: { incomingImageIndex: index }, log: () => undefined } as unknown as ProxyToolCtx;
}

test("messageImageBytes: extracts base64 across all four wire sidecars", () => {
    const anthro = messageImageBytes({ rawAnthropicBlock: { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } } } as never);
    assert.equal(anthro.length, 1);
    assert.equal(anthro[0].b64, PNG);
    assert.equal(anthro[0].mediaType, "image/png");

    const anthroUrl = messageImageBytes({ rawAnthropicBlock: { type: "image", source: { type: "url", url: dataUrl } } } as never);
    assert.equal(anthroUrl.length, 1);
    assert.equal(anthroUrl[0].b64, PNG);

    // A tool_result block shares the sidecar field but is not an image.
    assert.deepEqual(messageImageBytes({ rawAnthropicBlock: { type: "tool_result", content: [] } } as never), []);

    const oaMulti = messageImageBytes({ rawOpenaiContentParts: [{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: dataUrl } }] } as never);
    assert.equal(oaMulti.length, 1);
    assert.equal(oaMulti[0].b64, PNG);

    const resp = messageImageBytes({ rawResponsesItem: { type: "message", role: "user", content: [{ type: "input_text", text: "see" }, { type: "input_image", image_url: dataUrl }] } } as never);
    assert.equal(resp.length, 1);
    assert.equal(resp[0].b64, PNG);

    const g = messageImageBytes({ rawGoogleParts: [{ text: "see" }, { inlineData: { mimeType: "image/png", data: PNG } }] } as never);
    assert.equal(g.length, 1);
    assert.equal(g[0].b64, PNG);

    // Singular fallback: the shared imageBase64 sidecar.
    const single = messageImageBytes({ imageBase64: PNG, imageMediaType: "image/jpeg" } as never);
    assert.equal(single.length, 1);
    assert.equal(single[0].mediaType, "image/jpeg");

    // Plain text carries nothing.
    assert.deepEqual(messageImageBytes({ role: "user", text: "hello" } as never), []);
});

test("messageImageBytes: multi-image yields every part, not just the first", () => {
    const two = messageImageBytes({ rawGoogleParts: [{ inlineData: { mimeType: "image/png", data: PNG } }, { inlineData: { mimeType: "image/gif", data: PNG } }] } as never);
    assert.equal(two.length, 2);
    assert.equal(two[0].mediaType, "image/png");
    assert.equal(two[1].mediaType, "image/gif");
});

test("buildIncomingImageIndex: indexes carried images by mNNNNN ref (all protocols)", () => {
    const openai = buildIndex("openai", { model: "gpt", messages: [
        { role: "user", content: [{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: dataUrl } }] },
        { role: "assistant", content: "ok" },
    ] });
    assert.equal(openai.size, 1, "exactly one imaged message indexed");
    const [ref, imgs] = [...openai.entries()][0];
    assert.match(ref, /^m\d+$/);
    assert.ok(existsSync(imgs[0].path), "image spilled to disk at index time");
    assert.deepEqual(readFileSync(imgs[0].path), Buffer.from(PNG, "base64"), "spilled bytes round-trip");
    assert.ok(!("b64" in imgs[0]), "index retains metadata + path only, never base64 (#1995 memory bound)");

    // Anthropic splits a multi-block message into one core msg per block; only the
    // image block is indexed.
    const anthro = buildIndex("anthropic", { model: "claude", messages: [
        { role: "user", content: [{ type: "text", text: "look" }, { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }] },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
    ] });
    assert.equal(anthro.size, 1);
    assert.deepEqual(readFileSync([...anthro.values()][0][0].path), Buffer.from(PNG, "base64"));

    const responses = buildIndex("responses", { model: "gpt", input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "see" }, { type: "input_image", image_url: dataUrl }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] },
    ] });
    assert.equal(responses.size, 1);
    assert.deepEqual(readFileSync([...responses.values()][0][0].path), Buffer.from(PNG, "base64"));

    const google = buildIndex("google", { contents: [{ role: "user", parts: [{ text: "see" }, { inlineData: { mimeType: "image/png", data: PNG } }] }] });
    assert.equal(google.size, 1);
    assert.deepEqual(readFileSync([...google.values()][0][0].path), Buffer.from(PNG, "base64"));
});

test("buildIncomingImageIndex: skips unref'd tail messages and image-free bodies", () => {
    const body = { model: "gpt", messages: [
        { role: "user", content: [{ type: "image_url", image_url: { url: dataUrl } }] },
        { role: "assistant", content: "ok" },
    ] };
    // Leave the imaged message unref'd -> nothing recoverable even though an image is present.
    assert.equal(buildIndex("openai", body, true).size, 0);
    // No images at all -> empty.
    assert.equal(buildIndex("openai", { model: "gpt", messages: [{ role: "user", content: "plain" }] }).size, 0);
});

test("describeRestorable: one line per image, sorted, capped", () => {
    const meta = (mediaType: string): IndexedImage => ({ mediaType, bytes: Buffer.byteLength(PNG, "base64"), width: 1, height: 1, path: "/nonexistent/x.png" });
    const idx = new Map<string, IndexedImage[]>([
        ["m00005", [meta("image/png"), meta("image/gif")]],
        ["m00002", [meta("image/png")]],
    ]);
    const lines = describeRestorable(idx);
    assert.equal(lines.length, 3);
    assert.match(lines[0], /^m00002 \[png 1x1 · \d+KB\]$/);
    assert.match(lines[1], /^m00005 \[png 1x1 · \d+KB\]$/);
    assert.match(lines[2], /^m00005\[-1\] \[gif 1x1 · \d+KB\]$/);
    assert.equal(describeRestorable(idx, 1).length, 1, "cap honored");
});

test("writeRestoredImage: writes decoded bytes 0600 under retrieve/img, idempotent", () => {
    const p = writeRestoredImage("m00042", 0, pngImg, "sess-A");
    assert.ok(p && /m00042-[0-9a-f]{8}\.png$/.test(p.replace(/\\/g, "/")), `path ${p}`);
    assert.ok(existsSync(p!));
    assert.deepEqual(readFileSync(p!), Buffer.from(PNG, "base64"), "decoded bytes round-trip");
    if (process.platform !== "win32") assert.equal(statSync(p!).mode & 0o777, 0o600, "not world-readable");
    // Multi-image suffix + extension mapping.
    const p2 = writeRestoredImage("m00042", 1, pngImg, "sess-A");
    assert.ok(/m00042-1-[0-9a-f]{8}\.png$/.test(p2!.replace(/\\/g, "/")));
    const jpg = writeRestoredImage("m00042", 0, { ...pngImg, mediaType: "image/jpeg" }, "sess-B");
    assert.ok(/m00042-[0-9a-f]{8}\.jpg$/.test(jpg!.replace(/\\/g, "/")));
    // Idempotent rewrite of identical bytes.
    assert.equal(writeRestoredImage("m00042", 0, pngImg, "sess-A"), p);
});

test("writeRestoredImage: a rebase that restarts refs never restores the previous generation's pixels (#1995)", () => {
    // resetSessionCompression clears the in-memory index/caches when refs are
    // renumbered from m00001, but old spill files survive on disk — a ref-only
    // filename plus skip-if-exists would hand the NEW image's ref back the OLD
    // generation's file. The content salt must discriminate the two generations
    // (same session id, same ref, same media type, different bytes).
    const PNG2 = PNG.slice(0, -8) + "YPhfDw" + PNG.slice(-2); // distinct bytes, same 1x1 PNG shape
    const png2: RestorableImage = { mediaType: "image/png", b64: PNG2, bytes: Buffer.byteLength(PNG2, "base64") };
    const gen1 = writeRestoredImage("m00001", 0, pngImg, "sess-rebase")!;
    const gen2 = writeRestoredImage("m00001", 0, png2, "sess-rebase")!;
    assert.notEqual(gen1, gen2, "different bytes must land in different files");
    assert.deepEqual(readFileSync(gen1), Buffer.from(PNG, "base64"), "old generation keeps its own bytes");
    assert.deepEqual(readFileSync(gen2), Buffer.from(PNG2, "base64"), "new generation is not served stale pixels");
    // Idempotency is preserved per content: re-spilling the SAME image returns
    // the same file, whichever generation it belongs to.
    assert.equal(writeRestoredImage("m00001", 0, png2, "sess-rebase"), gen2);
    assert.equal(writeRestoredImage("m00001", 0, pngImg, "sess-rebase"), gen1);
});

for (const length of [0, 8]) {
    test(`image index repairs an incomplete ${length}-byte spill when the original is resent`, () => {
        const body = { model: "gpt", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: dataUrl } }] }] };
        const sessionId = `sess-incomplete-${length}`;
        const original = buildIndex("openai", body, false, sessionId);
        const file = [...original.values()][0][0].path;
        writeFileSync(file, Buffer.from(PNG, "base64").subarray(0, length));
        const repaired = buildIndex("openai", body, false, sessionId);
        assert.equal([...repaired.values()][0][0].path, file, "stable refs retain the same spill path");
        assert.deepEqual(readFileSync(file), Buffer.from(PNG, "base64"), "resending the original must recover a partial write");
        const mtime = statSync(file).mtimeMs;
        buildIndex("openai", body, false, sessionId);
        assert.equal(statSync(file).mtimeMs, mtime, "complete files retain the skip-write fast path");
    });
}

test("resolveDecompress({ imageRef }): lists, restores to file, and reports misses", () => {
    const p = writeRestoredImage("m00042", 0, pngImg, "sess-A")!;
    const idx = new Map<string, IndexedImage[]>([["m00042", [{ mediaType: "image/png", bytes: Buffer.byteLength(PNG, "base64"), width: 1, height: 1, path: p }]]]);
    const list = resolveDecompress({ imageRef: "list" }, ctxWith(idx)).text;
    assert.match(list, /\[Restorable images \(1\):\]/);
    assert.match(list, /m00042/);

    const restored = resolveDecompress({ imageRef: "m00042" }, ctxWith(idx)).text;
    assert.match(restored, /Restored 1 image\(s\) for m00042/);
    assert.ok(existsSync(p), "restored file exists");
    assert.deepEqual(readFileSync(p), Buffer.from(PNG, "base64"));

    assert.match(resolveDecompress({ imageRef: "m99999" }, ctxWith(idx)).text, /no restorable image for ref "m99999"/);
    assert.equal(resolveDecompress({ imageRef: "m99999" }, ctxWith(idx)).outcome, "failure");
    // #2626: an empty/blank imageRef is NO LONGER treated as "list" — presence-
    // based dispatch hijacked the text path. With no blockId it now fails loudly
    // asking for one; only a non-blank string selects image mode.
    assert.match(resolveDecompress({ imageRef: "" }, ctxWith(idx)).text, /blockId is required/, "empty imageRef no longer means list");
    assert.equal(resolveDecompress({ imageRef: "" }, ctxWith(idx)).outcome, "failure");
    assert.match(resolveDecompress({ imageRef: "   " }, ctxWith(idx)).text, /blockId is required/, "whitespace imageRef no longer means list");
    assert.match(resolveDecompress({ imageRef: "list" }, ctxWith(undefined)).text, /No restorable images right now/, "absent index degrades gracefully");
});

test("cross-session isolation: same ref number in two sessions never collides", () => {
    // Regression for the review blocker: refs are per-session sequence numbers,
    // so a flat retrieve/img/ let session B's m00001 hit session A's file via
    // skip-if-exists — B's restore would return A's pixels. The session id is
    // now part of the directory, so each session spills under its own tree.
    const GIF = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
    const gifImg: RestorableImage = { mediaType: "image/gif", b64: GIF, bytes: Buffer.byteLength(GIF, "base64") };
    const pa = writeRestoredImage("m00001", 0, pngImg, "conv-alpha")!;
    const pb = writeRestoredImage("m00001", 0, gifImg, "conv-beta")!;
    assert.notEqual(pa, pb, "two sessions' m00001 must be distinct files");
    assert.ok(pa.includes(join("retrieve", "img", "conv-alpha")));
    assert.ok(pb.includes(join("retrieve", "img", "conv-beta")));
    assert.deepEqual(readFileSync(pa), Buffer.from(PNG, "base64"), "alpha's file holds alpha's pixels");
    assert.deepEqual(readFileSync(pb), Buffer.from(GIF, "base64"), "beta's file holds beta's pixels — not skipped as a duplicate");

    // End-to-end through the index builder: identical ref numbering, different
    // sessions -> each index's path resolves to that session's own bytes.
    const body = { model: "gpt", messages: [
        { role: "user", content: [{ type: "text", text: "see" }, { type: "image_url", image_url: { url: dataUrl } }] },
        { role: "assistant", content: "ok" },
    ] };
    const bodyGif = { model: "gpt", messages: [
        { role: "user", content: [{ type: "text", text: "see" }, { type: "image_url", image_url: { url: `data:image/gif;base64,${GIF}` } }] },
        { role: "assistant", content: "ok" },
    ] };
    const idxA = buildIndex("openai", body, false, "conv-alpha");
    const idxB = buildIndex("openai", bodyGif, false, "conv-beta");
    const a = [...idxA.entries()][0];
    const b = [...idxB.entries()][0];
    assert.equal(a[0], b[0], "both sessions legitimately number the image m00001-style");
    assert.notEqual(a[1][0].path, b[1][0].path, "but the spilled paths differ by session");
    assert.deepEqual(readFileSync(a[1][0].path), Buffer.from(PNG, "base64"));
    assert.deepEqual(readFileSync(b[1][0].path), Buffer.from(GIF, "base64"), "beta restores its own pixels, not alpha's");
});

test("messageImageBytes: tool-result-nested images are indexed on every wire that strips them", () => {
    // anthropic tool_result.content — strip side removes these (stripNestedImages),
    // so the index must see them or they are unrecoverable.
    const tr = messageImageBytes({ rawAnthropicBlock: { type: "tool_result", tool_use_id: "t1", content: [
        { type: "text", text: "screenshot attached" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
        { type: "image", source: { type: "url", url: dataUrl } },
    ] } } as never);
    assert.equal(tr.length, 2, "both nested images extracted, text part ignored");
    assert.equal(tr[0].b64, PNG);
    assert.equal(tr[1].mediaType, "image/png");

    // responses function_call_output keeps parts in `.output`, not `.content`.
    const fco = messageImageBytes({ rawResponsesItem: { type: "function_call_output", call_id: "c1", output: [
        { type: "output_text", text: "see" },
        { type: "input_image", image_url: dataUrl },
    ] } } as never);
    assert.equal(fco.length, 1, "image found in .output array");
    assert.equal(fco[0].b64, PNG);

    // google functionResponse.parts nested inlineData (image mime only).
    const fr = messageImageBytes({ rawGoogleParts: [{ functionResponse: { name: "shot", parts: [
        { inlineData: { mimeType: "image/png", data: PNG } },
        { inlineData: { mimeType: "application/pdf", data: "AAAA" } }, // document: stripped? no — not an image mime, strip keeps it
    ] } } ] } as never);
    assert.equal(fr.length, 1, "nested image-mime inlineData indexed, pdf part left alone");

    // google nested fileData is a remote reference with no bytes -> nothing indexable.
    const fd = messageImageBytes({ rawGoogleParts: [{ functionResponse: { name: "shot", parts: [
        { fileData: { mimeType: "image/png", fileUri: "https://files.example/x.png" } },
    ] } } ] } as never);
    assert.equal(fd.length, 0, "remote fileData carries no bytes to recover");
});

test("buildIncomingImageIndex: end-to-end nested tool_result recovery (anthropic)", () => {
    // A user turn with a tool_use, then a tool_result carrying a screenshot.
    // The strip side drops the nested image on the next turn; the index must
    // have spilled it under the tool message's ref before that happens.
    const idx = buildIndex("anthropic", { model: "claude", messages: [
        { role: "user", content: [{ type: "text", text: "run it" }, { type: "tool_use", id: "t1", name: "screenshot", input: {} }] },
        { role: "assistant", content: [{ type: "text", text: "running" }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
        ] }] },
    ] });
    assert.equal(idx.size, 1, "the tool_result message is indexed");
    const [ref, imgs] = [...idx.entries()][0];
    assert.match(ref, /^m\d+$/);
    assert.ok(existsSync(imgs[0].path), "nested image spilled at index time");
    assert.deepEqual(readFileSync(imgs[0].path), Buffer.from(PNG, "base64"), "nested pixels round-trip");
});

test("buildIncomingImageIndex: Gemini $ref image notes resolve to their inline pixels", () => {
    const body = { contents: [{ role: "user", parts: [{ functionResponse: {
        name: "screenshot", response: { image_ref: { $ref: "capture.png" } },
        parts: [{ inlineData: { mimeType: "image/png", displayName: "capture.png", data: PNG } }],
    } }] }] };
    const original = JSON.stringify(body);
    const message = googleToCore(body).msgs[0];
    const index = buildIndex("google", body);
    assert.equal(index.size, 1);
    const [ref, images] = [...index.entries()][0];
    assert.deepEqual(imagePlaceholdersForSummary(message, ref), [`[image: png 1x1 · ${ref}]`]);
    assert.match(resolveDecompress({ imageRef: ref }, ctxWith(index)).text, /Restored 1 image\(s\)/);
    assert.deepEqual(readFileSync(images[0].path), Buffer.from(PNG, "base64"));
    assert.equal(JSON.stringify(body), original, "indexing preserves the complete wire response");
});

test("buildIncomingImageIndex: a Gemini $ref without inline bytes adds no image", () => {
    const body = { contents: [{ role: "user", parts: [{ functionResponse: {
        name: "screenshot", response: { image_ref: { $ref: "capture.png" } },
    } }] }] };
    const message = googleToCore(body).msgs[0];
    assert.deepEqual(messageImageBytes(message), []);
    assert.deepEqual(imagePlaceholdersForSummary(message, "m00001"), []);
    assert.equal(buildIndex("google", body).size, 0);
});

test("Responses split image refs restore only their own pixels", () => {
    const index = buildIndex("responses", { model: "gpt", input: [{ type: "message", role: "user", content: [
        { type: "input_text", text: "Compare these two screenshots." }, responseImage(RED_PNG), responseImage(BLUE_PNG),
    ] }] }, false, "responses-split-own-image");
    const entries = [...index.entries()];
    assert.equal(entries.length, 2);
    assert.deepEqual(entries.map(([, images]) => images.map(image => readFileSync(image.path).toString("base64"))), [[RED_PNG], [BLUE_PNG]]);
    const [blueRef, blueImages] = entries[1];
    const receipt = resolveDecompress({ imageRef: blueRef }, ctxWith(index));
    assert.equal(receipt.outcome, "success");
    assert.match(receipt.text, /Restored 1 image\(s\)/);
    assert.ok(receipt.text.includes(blueImages[0].path));
    assert.ok(!receipt.text.includes(entries[0][1][0].path), "retrieving the second image must not return its sibling");
});

test("Responses remote image refs do not borrow a carried sibling image", () => {
    const body = { model: "gpt", input: [{ type: "message", role: "user", content: [
        { type: "input_image", image_url: "https://example.invalid/remote.png" }, responseImage(BLUE_PNG),
    ] }] };
    const index = buildIndex("responses", body, false, "responses-remote-own-image");
    assert.deepEqual([...index.keys()], ["m00002"], "the remote-only ref has no carried pixels");
    assert.deepEqual(readFileSync(index.get("m00002")![0].path), Buffer.from(BLUE_PNG, "base64"));
    assert.equal(resolveDecompress({ imageRef: "m00001" }, ctxWith(index)).outcome, "failure");
});

test("Responses repeated identical images remain distinct one-image occurrences", () => {
    const index = buildIndex("responses", { model: "gpt", input: [{ type: "message", role: "user", content: [responseImage(RED_PNG), responseImage(RED_PNG)] }] }, false, "responses-repeated-own-image");
    const images = [...index.values()];
    assert.deepEqual(images.map(value => value.length), [1, 1]);
    assert.notEqual(images[0][0].path, images[1][0].path);
    for (const value of images) assert.deepEqual(readFileSync(value[0].path), Buffer.from(RED_PNG, "base64"));
});

test("Responses image recovery creates one spill per split image, not a carrier cross-product", () => {
    const content = Array.from({ length: 20 }, (_, i) => responseImage(i % 2 === 0 ? RED_PNG : BLUE_PNG));
    const index = buildIndex("responses", { model: "gpt", input: [{ type: "message", role: "user", content }] }, false, "responses-twenty-own-images");
    assert.equal(index.size, 20);
    const files = [...index.values()].flatMap(images => images.map(image => image.path));
    assert.equal(files.length, 20);
    assert.equal(new Set(files).size, 20);
    assert.equal(files.reduce((total, file) => total + statSync(file).size, 0), 20 * Buffer.byteLength(RED_PNG, "base64"));
});

test("Responses unsplit carriers keep all images, including tool-result carriers", () => {
    for (const [label, item] of [
        ["unknown-part", { type: "message", role: "user", content: [{ type: "input_text", text: "keep opaque carrier" }, { type: "future_part", payload: "opaque" }, responseImage(RED_PNG), responseImage(BLUE_PNG)] }],
        ["tool-output", { type: "function_call_output", call_id: "tool-images", output: [responseImage(RED_PNG), responseImage(BLUE_PNG)] }],
    ] as const) {
        const index = buildIndex("responses", { model: "gpt", input: [item] }, false, `responses-unsplit-${label}`);
        assert.equal(index.size, 1, label);
        assert.deepEqual([...index.values()][0].map(image => readFileSync(image.path).toString("base64")), [RED_PNG, BLUE_PNG], label);
    }
});

test("AC-C3: deferred original image preserves toolName on attachedTailMessages and renderRetrievalNotes separates synthetic refs", async () => {
    const synthOnly = renderRetrievalNotes([{
        id: "n1",
        refs: ["acp_img_orig_1_1700000000"],
        reason: "upstream HTTP 400",
        createdAt: 1,
    }]);
    assert.ok(synthOnly, "synthetic drop note must still render");
    assert.ok(!synthOnly!.includes("acp_img_orig_1_1700000000"), `must not tell model to pass synthetic ref to acp_retrieve: ${synthOnly}`);
    assert.match(synthOnly!, /deferred proxy tool result\(s\)/i);

    const mixed = renderRetrievalNotes([{
        id: "n2",
        refs: ["m00042", "acp_deferred_99"],
        reason: "TTL expired",
        createdAt: 2,
    }]);
    assert.ok(mixed && mixed.includes("m00042") && mixed.includes("Re-issue acp_retrieve"));
    assert.ok(!mixed!.includes("acp_deferred_99"));
    assert.match(mixed!, /deferred proxy tool result\(s\)/i);

    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    try {
        const cfg: Config = defaultConfig(100_000);
        const core = createCore();
        const prompts = resolvePrompts(undefined);
        const opts = {
            ...loadOptions({}),
            modelContextLimit: 100_000,
            kernelConfig: cfg,
            compress: { injectTool: true, injectNudge: true, ccr: { enabled: true } },
        };
        const session = getSession("ac-c3-deferred-img");
        const body = {
            contents: [{ role: "user", parts: [{ text: "inspect screenshot" }] }],
            tools: [{ functionDeclarations: [{ name: "read_file", description: "read", parameters: { type: "object" } }] }],
        };
        const fakeReq = { headers: { "x-acp-session": "ac-c3-deferred-img" }, url: "/v1beta/models/gemini-2.5-pro:generateContent" } as unknown as http.IncomingMessage;
        await prepareGoogle(body, opts, core, cfg, prompts, {}, () => {}, session, false, 100_000, "gemini-2.5-pro", false, false, "http://127.0.0.1", fakeReq);
        session.pendingRetrievals = [{
            ref: "acp_img_orig_test_1",
            injection: {
                id: "acp_img_orig_test_1",
                role: "user",
                contentType: "text",
                text: "Original full-res image",
                toolName: "acp_read_original_image",
                rawGoogleParts: [
                    { text: "Original full-res image" },
                    { inlineData: { mimeType: "image/png", data: RED_PNG } },
                ],
            } as BiliMessage,
            queuedAt: Date.now(),
            tokens: 100,
            chars: 23,
            deferredProxy: true,
        }];
        const second = await prepareGoogle(body, opts, core, cfg, prompts, {}, () => {}, session, false, 100_000, "gemini-2.5-pro", false, false, "http://127.0.0.1", fakeReq);
        assert.ok(second.attachedTailMessages && second.attachedTailMessages.length === 1, "deferred original image must attach onto tail messages");
        assert.equal(second.attachedTailMessages![0]!.toolName, "acp_read_original_image", "toolName must survive so Round 2 rescale never re-shrinks restored originals");
    } finally {
        _resetSessionsForTest();
        _resetStoreForTest();
    }
});

test("AC-H4: multi-image describeRestorable handles round-trip through decompress and acp_read_original_image", async () => {
    // Pure parser matrix
    assert.deepEqual(parseImageRef("m00003"), { baseRef: "m00003" });
    assert.deepEqual(parseImageRef("m00003[-0]"), { baseRef: "m00003", index: 0 });
    assert.deepEqual(parseImageRef("m00003[-1]"), { baseRef: "m00003", index: 1 });
    assert.deepEqual(parseImageRef("m100005[-2]"), { baseRef: "m100005", index: 2 });
    assert.equal(parseImageRef("m00003[-1.5]"), null);
    assert.equal(parseImageRef("m00003[--1]"), null);
    assert.equal(parseImageRef("m00003[-abc]"), null);
    assert.equal(parseImageRef("m00003[1]"), null);
    assert.equal(parseImageRef("not-a-ref"), null);

    // 3 distinct images nested in one Google functionResponse.parts (mixing camelCase & snake_case)
    const body = {
        contents: [
            {
                role: "user",
                parts: [
                    {
                        functionResponse: {
                            id: "call_multi",
                            name: "browser_capture",
                            response: { output: "captured 3 screenshots" },
                            parts: [
                                { inlineData: { mimeType: "image/png", data: PNG } },
                                { inlineData: { mimeType: "image/png", data: RED_PNG } },
                                { inline_data: { mime_type: "image/png", data: BLUE_PNG } },
                            ],
                        },
                    },
                ],
            },
        ],
    };

    const index = buildIndex("google", body, false, "ac-h4-multi-img-fr");
    const lines = describeRestorable(index);
    assert.equal(lines.length, 3);
    const handles = lines.map((line) => line.split(" ")[0]!);
    assert.deepEqual(handles, ["m00001", "m00001[-1]", "m00001[-2]"]);

    const expectedB64 = [PNG, RED_PNG, BLUE_PNG];
    const entries = index.get("m00001")!;
    assert.equal(entries.length, 3);

    // Every individual handle round-trips through resolveDecompress without cross-talk
    for (let i = 0; i < handles.length; i++) {
        const handle = i === 0 ? "m00001[-0]" : handles[i]!;
        const dec = resolveDecompress({ imageRef: handle }, ctxWith(index));
        assert.equal(dec.outcome, "success", `decompress(${handle}) must succeed: ${dec.text}`);
        assert.match(dec.text, /Restored 1 image\(s\)/);
        assert.ok(dec.text.includes(entries[i]!.path), `${handle} must return entries[${i}].path`);
        for (let j = 0; j < entries.length; j++) {
            if (j !== i) assert.ok(!dec.text.includes(entries[j]!.path), `${handle} must not return sibling entries[${j}]`);
        }
        assert.equal(readFileSync(entries[i]!.path).toString("base64"), expectedB64[i]);
    }
    // Base handle without index keeps returning all 3 images
    const decAll = resolveDecompress({ imageRef: "m00001" }, ctxWith(index));
    assert.equal(decAll.outcome, "success");
    assert.match(decAll.text, /Restored 3 image\(s\)/);
    // Out-of-range & malformed handles fail clearly
    const decOob = resolveDecompress({ imageRef: "m00001[-3]" }, ctxWith(index));
    assert.equal(decOob.outcome, "failure");
    assert.match(decOob.text, /out of range/i);
    assert.ok(decOob.text.includes("m00001[-2]"));
    const decBad = resolveDecompress({ imageRef: "m00001[-bad]" }, ctxWith(index));
    assert.equal(decBad.outcome, "failure");

    // Every handle round-trips through executeReadOriginalImage with exact bytes
    const session = { id: "ac-h4-multi-img-fr", incomingImageIndex: index, metadata: {} } as unknown as import("../src/session.js").Session;
    for (let i = 0; i < handles.length; i++) {
        const res = await executeReadOriginalImage({ ref: handles[i]! }, session, () => {});
        assert.equal(res.outcome, "success", `executeReadOriginalImage(${handles[i]}) must succeed: ${res.text}`);
        assert.equal(res.image?.base64, expectedB64[i], `${handles[i]} must return exact original pixels`);
    }
    const readOob = await executeReadOriginalImage({ ref: "m00001[-3]" }, session, () => {});
    assert.equal(readOob.outcome, "failure");
    assert.match(readOob.text, /out of range/i);
});

test("AC-H4: host Google snake_case media fields match camelCase in imageTokensInParsedBody and imagePlaceholdersForSummary", () => {
    const camelBody = {
        contents: [
            {
                role: "user",
                parts: [
                    { text: "inspect both" },
                    { inlineData: { mimeType: "image/png", data: RED_PNG } },
                    { fileData: { mimeType: "image/jpeg", fileUri: "https://example.invalid/photo.jpg" } },
                    {
                        functionResponse: {
                            id: "call_1",
                            name: "screenshot",
                            response: { output: "ok" },
                            parts: [
                                { inlineData: { mimeType: "image/png", data: BLUE_PNG } },
                                { fileData: { mimeType: "image/png", fileUri: `data:image/png;base64,${PNG}` } },
                            ],
                        },
                    },
                ],
            },
        ],
    };
    const snakeBody = {
        contents: [
            {
                role: "user",
                parts: [
                    { text: "inspect both" },
                    { inline_data: { mime_type: "image/png", data: RED_PNG } },
                    { file_data: { mime_type: "image/jpeg", file_uri: "https://example.invalid/photo.jpg" } },
                    {
                        functionResponse: {
                            id: "call_1",
                            name: "screenshot",
                            response: { output: "ok" },
                            parts: [
                                { inline_data: { mime_type: "image/png", data: BLUE_PNG } },
                                { file_data: { mime_type: "image/png", file_uri: `data:image/png;base64,${PNG}` } },
                            ],
                        },
                    },
                ],
            },
        ],
    };

    assert.equal(
        imageTokensInParsedBody("google", snakeBody, "pixels"),
        imageTokensInParsedBody("google", camelBody, "pixels"),
        "pixels token estimate must match between snake_case and camelCase",
    );
    assert.equal(
        imageTokensInParsedBody("google", snakeBody, "bytes"),
        imageTokensInParsedBody("google", camelBody, "bytes"),
        "bytes token estimate must match between snake_case and camelCase",
    );
    assert.equal(
        imageTokensInRawBody("google", JSON.stringify(snakeBody), "pixels"),
        imageTokensInRawBody("google", JSON.stringify(camelBody), "pixels"),
        "raw-body probe & estimate must recognize inline_data/file_data",
    );
    assert.equal(countImagesInParsedBody("google", snakeBody), countImagesInParsedBody("google", camelBody));
    assert.equal(countImagesInRawBody("google", JSON.stringify(snakeBody)), countImagesInRawBody("google", JSON.stringify(camelBody)));
    assert.equal(countImagesInParsedBody("google", snakeBody), 4);

    // imagePlaceholdersForSummary parity on both top-level and functionResponse.parts
    const camelMsg: BiliMessage = {
        id: "m_camel",
        role: "user",
        contentType: "text",
        text: "inspect both",
        rawGoogleParts: camelBody.contents[0]!.parts as BiliMessage["rawGoogleParts"],
    };
    const snakeMsg: BiliMessage = {
        id: "m_snake",
        role: "user",
        contentType: "text",
        text: "inspect both",
        rawGoogleParts: snakeBody.contents[0]!.parts as BiliMessage["rawGoogleParts"],
    };
    assert.deepEqual(
        imagePlaceholdersForSummary(snakeMsg, "m00005"),
        imagePlaceholdersForSummary(camelMsg, "m00005"),
        "imagePlaceholdersForSummary must match between snake_case and camelCase Google media parts",
    );
    assert.equal(imagePlaceholdersForSummary(snakeMsg, "m00005").length, 4);
});

test("AC-R3-K1: messageImageBytes and buildIncomingImageIndex ignore non-image Google inlineData (PDF/audio) without shifting multi-image mNNNNN[-k] indices", async () => {
    const PDF_B64 = Buffer.from("%PDF-1.4\n%fake-pdf\n").toString("base64");
    const AUDIO_B64 = Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00").toString("base64");

    // 1. Mixed top-level rawGoogleParts: PDF + PNG1 + audio(snake_case) + PNG2(uppercase MIME)
    const mixedTop = messageImageBytes({
        rawGoogleParts: [
            { inlineData: { mimeType: "application/pdf", data: PDF_B64 } },
            { inlineData: { mimeType: "image/png", data: RED_PNG } },
            { inline_data: { mime_type: "audio/mpeg", data: AUDIO_B64 } },
            { inline_data: { mime_type: "IMAGE/PNG", data: BLUE_PNG } },
        ],
    } as never);
    assert.equal(mixedTop.length, 2, "PDF and audio inlineData must be excluded from top-level image bytes");
    assert.deepEqual(mixedTop.map((i) => i.b64), [RED_PNG, BLUE_PNG]);

    // 2. Mixed functionResponse.parts: PDF + omitted-MIME PNG1 + audio + explicit PNG2
    const mixedFr = messageImageBytes({
        rawGoogleParts: [{
            functionResponse: {
                name: "capture_bundle",
                parts: [
                    { inlineData: { mimeType: "application/pdf", data: PDF_B64 } },
                    { inlineData: { data: RED_PNG } },
                    { inline_data: { mime_type: "audio/wav", data: AUDIO_B64 } },
                    { inlineData: { mimeType: "image/png", data: BLUE_PNG } },
                ],
            },
        }],
    } as never);
    assert.equal(mixedFr.length, 2, "functionResponse.parts indexes omitted-MIME PNG and explicit PNG while skipping PDF/audio");
    assert.deepEqual(mixedFr.map((i) => i.b64), [RED_PNG, BLUE_PNG]);
    assert.equal(mixedFr[0]!.mediaType, "image/png");

    // 3. End-to-end buildIncomingImageIndex: PDF/audio-only Google body writes ZERO files under retrieve/img/
    const nonImgSessId = "ac-r3-k1-nonimg-only";
    const nonImgIdx = buildIndex("google", {
        contents: [{
            role: "user",
            parts: [
                { inlineData: { mimeType: "application/pdf", data: PDF_B64 } },
                { inline_data: { mime_type: "audio/mpeg", data: AUDIO_B64 } },
            ],
        }],
    }, false, nonImgSessId);
    assert.equal(nonImgIdx.size, 0, "PDF/audio inlineData must never be indexed");
    assert.equal(existsSync(restoreExportDir(nonImgSessId)), false, "non-image inlineData must not spill files to retrieve/img/");

    // 4. End-to-end functionResponse.parts mixed with PDF/audio + omitted-MIME PNG + explicit PNG
    const mixedSessId = "ac-r3-k1-mixed-fr";
    const mixedIdx = buildIndex("google", {
        contents: [{
            role: "user",
            parts: [{
                functionResponse: {
                    name: "capture_bundle",
                    response: { output: "captured" },
                    parts: [
                        { inlineData: { mimeType: "application/pdf", data: PDF_B64 } },
                        { inlineData: { data: RED_PNG } },
                        { inline_data: { mime_type: "audio/mpeg", data: AUDIO_B64 } },
                        { inlineData: { mimeType: "image/png", data: BLUE_PNG } },
                    ],
                },
            }],
        }],
    }, false, mixedSessId);
    assert.equal(mixedIdx.size, 1);
    const [ref, imgs] = [...mixedIdx.entries()][0]!;
    assert.equal(imgs.length, 2, "exactly 2 screenshots indexed (PDF/audio excluded)");
    assert.equal(readdirSync(restoreExportDir(mixedSessId)).length, 2, "retrieve/img/ receives only the 2 screenshots");
    const listed = describeRestorable(mixedIdx);
    assert.equal(listed.length, 2);
    assert.ok(listed[0]!.startsWith(`${ref} `), `first screenshot keeps base ref ${ref}: ${listed[0]}`);
    assert.ok(listed[1]!.startsWith(`${ref}[-1] `), `second screenshot keeps ${ref}[-1] without PDF/audio shift: ${listed[1]}`);

    const session = getSession(mixedSessId);
    session.incomingImageIndex = mixedIdx;
    const read0 = await executeReadOriginalImage({ ref }, session, () => {});
    const read1 = await executeReadOriginalImage({ ref: `${ref}[-1]` }, session, () => {});
    assert.equal(read0.outcome, "success");
    assert.equal(read1.outcome, "success");
    assert.equal(read0.image?.base64, RED_PNG, "omitted-MIME screenshot restores cleanly via base ref");
    assert.equal(read1.image?.base64, BLUE_PNG, "second screenshot restores cleanly via [-1] without shift");
});
