import test from "node:test";
import assert from "node:assert/strict";
import type { CompressionState } from "acp-kernel";
import type { WireProtocol } from "../src/util.ts";
import {
    bodyMightCarryImages,
    describeRestorable,
    parseImageRef,
    resolveGoogleInlineImageMime,
    restoreExportDirName,
    type IndexedImage,
} from "../src/image-restore.ts";
import { applyImageRescalePass, buildRescaleNote } from "../src/image-rescale.ts";
import { createSession } from "../src/session.ts";

function makePrng(seedInit: number): () => number {
    let seed = seedInit >>> 0;
    return () => {
        seed = (seed + 0x6d2b79f5) >>> 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function escapeRandomCharsAsJsonUnicode(s: string, rng: () => number, ratio: number): string {
    let out = "";
    for (let i = 0; i < s.length; i++) {
        const ch = s[i]!;
        const code = s.charCodeAt(i);
        if (code < 0x7f && ch !== "\\" && ch !== "\"" && rng() < ratio) {
            out += "\\u" + code.toString(16).padStart(4, "0");
        } else {
            out += ch;
        }
    }
    return out;
}

test("PBT: bodyMightCarryImages has zero false negatives under arbitrary JSON \\uXXXX Unicode escapes", () => {
    const rng = makePrng(0x1a9e0001);
    let checked = 0;

    for (let trial = 0; trial < 120; trial++) {
        const protoChoice = trial % 4;
        let protocol: WireProtocol;
        let markerRaw: string;
        if (protoChoice === 0) {
            protocol = "anthropic";
            markerRaw = trial % 8 === 0
                ? `"url":"data:image/png;base64,iVBORw0KGgo"`
                : `"type":"base64","media_type":"image/png","data":"iVBORw0KGgo"`;
        } else if (protoChoice === 1) {
            protocol = "google";
            markerRaw = rng() < 0.5
                ? `"inlineData":{"mimeType":"image/png","data":"iVBORw0KGgo"}`
                : `"inline_data":{"mime_type":"image/jpeg","data":"/9j/4AAQ"}`;
        } else if (protoChoice === 2) {
            protocol = "openai";
            markerRaw = `"image_url":{"url":"data:image/webp;base64,UklGR"}`;
        } else {
            protocol = "responses";
            markerRaw = `"type":"input_image","image_url":"data:image/png;base64,iVBORw0KGgo"`;
        }

        // Escape random ASCII letters inside key/prefix strings as \uXXXX
        const escapedBody = `{${markerRaw.replace(/"([^"]+)"/g, (_, inner: string) => `"${escapeRandomCharsAsJsonUnicode(inner, rng, 0.45)}"`)}}`;
        // Sanity check: escaped JSON still parses identically
        const parsed = JSON.parse(escapedBody);
        assert.ok(parsed);
        assert.equal(
            bodyMightCarryImages(escapedBody, protocol),
            true,
            `trial=${trial} (${protocol}): bodyMightCarryImages missed escaped body=${escapedBody}`,
        );
        checked++;
    }

    assert.equal(checked, 120);
});

test("PBT: parseImageRef <-> describeRestorable roundtrip, non-colliding restoreExportDirName, and JPEG/PNG mime sniff", () => {
    const rng = makePrng(0x1a9e0002);
    const seenDirs = new Map<string, string>();
    let roundtripLines = 0;
    let invalidRejected = 0;

    for (let trial = 0; trial < 100; trial++) {
        const index = new Map<string, IndexedImage[]>();
        const numRefs = 1 + Math.floor(rng() * 4);
        for (let r = 0; r < numRefs; r++) {
            const ref = `m${String(1 + trial * 5 + r).padStart(5, "0")}`;
            const count = 1 + Math.floor(rng() * 3);
            const list: IndexedImage[] = [];
            for (let k = 0; k < count; k++) {
                list.push({
                    mediaType: k % 2 === 0 ? "image/png" : "image/jpeg",
                    bytes: 4096 * (k + 1),
                    width: 800,
                    height: 600,
                    path: `/tmp/${ref}_${k}.img`,
                });
            }
            index.set(ref, list);
        }

        const lines = describeRestorable(index);
        for (const line of lines) {
            const handle = line.split(" ")[0]!;
            const parsed = parseImageRef(handle);
            assert.ok(parsed !== null, `trial=${trial}: failed to parse describeRestorable handle ${handle}`);
            assert.ok(index.has(parsed.baseRef));
            roundtripLines++;
        }

        assert.deepEqual(parseImageRef("m00001[-1]"), { baseRef: "m00001", index: 1 });
        // Malformed handles & negative indices must always reject
        for (const bad of ["", "m123", "m00001[--1]", "m00001[abc]", "../etc/passwd"]) {
            assert.equal(parseImageRef(bad), null, `expected reject for ${bad}`);
            invalidRejected++;
        }

        // Distinct session IDs with sanitizer collisions ("/" vs "-" or >100 chars) must map injectively
        const pairA = `sess/${"a".repeat(98)}_${trial}_A`;
        const pairB = `sess-${"a".repeat(98)}_${trial}_B`;
        const pairC = `sess-${"a".repeat(98)}_${trial}_A`;
        for (const sid of [pairA, pairB, pairC]) {
            const dir = restoreExportDirName(sid);
            const prev = seenDirs.get(dir);
            if (prev !== undefined) assert.equal(prev, sid, `collision on restoreExportDirName(${sid}) with ${prev}`);
            seenDirs.set(dir, sid);
        }
    }

    assert.equal(resolveGoogleInlineImageMime("application/octet-stream", "/9j/4AAQSkZJRg=="), undefined);
    assert.equal(resolveGoogleInlineImageMime("application/pdf", "iVBORw0KGgoAAAANSUhEUg=="), undefined);
    assert.equal(resolveGoogleInlineImageMime("", "/9j/4AAQSkZJRg=="), undefined);
    assert.equal(resolveGoogleInlineImageMime(undefined, "/9j/4AAQSkZJRg=="), "image/jpeg");
    assert.equal(resolveGoogleInlineImageMime(undefined, "iVBORw0KGgoAAAANSUhEUg=="), "image/png");
    assert.equal(resolveGoogleInlineImageMime("  image/webp  "), "image/webp");
    assert.ok(roundtripLines >= 150);
    assert.equal(invalidRejected, 500);
});

test("PBT: applyImageRescalePass skips acp_read_original_image structural loop-guard & formats rescale note cleanly", async () => {
    const prevEnabled = process.env.BILI_IMAGE_RESCALE_ENABLED;
    process.env.BILI_IMAGE_RESCALE_ENABLED = "1";
    try {
        const s = createSession("img-pbt", { protocol: "anthropic", upstreamOrigin: "http://127.0.0.1:8787" });
        const fakeState = {
            messageRefs: { byRaw: { u1: "m00001" }, byRef: { m00001: "u1" } },
            blocks: [],
        } as unknown as CompressionState;
        const guardMsg = {
            id: "orig_img_1",
            role: "tool" as const,
            contentType: "tool-result" as const,
            toolName: "acp_read_original_image",
            text: "restored image",
            imageBase64: "A".repeat(400),
            imageMediaType: "image/png",
        };
        const out = await applyImageRescalePass([guardMsg], {
            session: s,
            sessionId: s.id,
            log: () => {},
            maxDim: 512,
            toolArmed: true,
        });
        assert.equal(out.length, 1);
        assert.equal(out[0], guardMsg, "acp_read_original_image result must keep object identity untouched");

        const note = buildRescaleNote({
            ref: "m00001[-1]",
            toolArmed: true,
            width: 1024,
            height: 768,
            kb: 120,
            origWidth: 2048,
            origHeight: 1536,
            origKb: 480,
            ratio: 4,
        });
        assert.ok(note.includes("m00001[-1]"));
        assert.ok(note.includes("2048×1536"));
        assert.ok(note.includes("1024×768"));
    } finally {
        if (prevEnabled === undefined) delete process.env.BILI_IMAGE_RESCALE_ENABLED;
        else process.env.BILI_IMAGE_RESCALE_ENABLED = prevEnabled;
    }
});
