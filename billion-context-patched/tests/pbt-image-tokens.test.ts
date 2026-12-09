import test from "node:test";
import assert from "node:assert/strict";
import { googleToCore, type GoogleRequestBody } from "acp-kernel/wire";
import {
    base64ImageCost,
    countImagesInParsedBody,
    decodeImageDims,
    googleInlineTextBytesInMessage,
    googleInlineTextCharsInMessage,
    googleInlineTextTokens,
    googleInlineTextTokensInMessage,
    imageTokensInParsedBody,
    isTextInlineMime,
    pixelTileEstimate,
} from "../src/image-tokens.ts";
import {
    estimateCoreMessages,
    estimateCoreMessagesUpper,
    estimateCoreMessagesUpperBytes,
} from "../src/preflight.ts";

function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const PNG_1X1_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const PDF_B64 = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n", "utf8").toString("base64");

function makeValidImageHeader(kind: "png" | "jpeg" | "webp" | "gif" | "bmp", w: number, h: number): Buffer {
    if (kind === "png") {
        const b = Buffer.alloc(24);
        b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
        b.writeUInt32BE(w, 16);
        b.writeUInt32BE(h, 20);
        return b;
    }
    if (kind === "jpeg") {
        // SOI (FF D8) + SOF0 (FF C0, len=11, prec=8, H, W)
        const b = Buffer.alloc(13);
        b.set([0xff, 0xd8, 0xff, 0xc0], 0);
        b.writeUInt16BE(9, 4);
        b[6] = 8;
        b.writeUInt16BE(h, 7);
        b.writeUInt16BE(w, 9);
        return b;
    }
    if (kind === "webp") {
        // RIFF....WEBP + "VP8 " + chunkLen(10) + frameTag(3) + sync(9D 01 2A) + W + H
        const b = Buffer.alloc(30);
        b.write("RIFF", 0, "ascii");
        b.writeUInt32LE(22, 4);
        b.write("WEBP", 8, "ascii");
        b.write("VP8 ", 12, "ascii");
        b.writeUInt32LE(10, 16);
        b.set([0x9d, 0x01, 0x2a], 23);
        b.writeUInt16LE(w & 0x3fff, 26);
        b.writeUInt16LE(h & 0x3fff, 28);
        return b;
    }
    if (kind === "gif") {
        const b = Buffer.alloc(10);
        b.write("GIF89a", 0, "ascii");
        b.writeUInt16LE(w, 6);
        b.writeUInt16LE(h, 8);
        return b;
    }
    const b = Buffer.alloc(26);
    b.write("BM", 0, "ascii");
    b.writeUInt32LE(40, 14);
    b.writeInt32LE(w, 18);
    b.writeInt32LE(h, 22);
    return b;
}

test("PBT: image container fuzzing never throws and returns positive finite costs", () => {
    const rng = mulberry32(0x41526374);
    const formats = ["png", "jpeg", "webp", "gif", "bmp"] as const;
    const prefixes: number[][] = [
        [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], // PNG
        [0xff, 0xd8, 0xff, 0xe0], // JPEG
        [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50], // RIFF....WEBP
        [0x47, 0x49, 0x46, 0x38, 0x39, 0x61], // GIF89a
        [0x42, 0x4d], // BM
    ];
    const decodedHits: Record<typeof formats[number], number> = {
        png: 0,
        jpeg: 0,
        webp: 0,
        gif: 0,
        bmp: 0,
    };
    let nonEmptyByteCostHits = 0;

    for (let i = 0; i < 180; i++) {
        const fmt = formats[i % formats.length]!;
        let b64: string;
        let expectedDims: { w: number; h: number } | undefined;
        if (i % 10 < 5) {
            const w = 16 + Math.floor(rng() * 2048);
            const h = 16 + Math.floor(rng() * 2048);
            const hdr = makeValidImageHeader(fmt, w, h);
            const pad = Buffer.alloc(Math.floor(rng() * 16));
            b64 = Buffer.concat([hdr, pad]).toString("base64");
            expectedDims = { w, h };
        } else {
            const hdr = prefixes[i % prefixes.length]!;
            const len = Math.floor(rng() * 48);
            const bytes = Buffer.alloc(len);
            for (let j = 0; j < len; j++) {
                bytes[j] = j < hdr.length ? hdr[j]! : Math.floor(rng() * 256);
            }
            b64 = bytes.toString("base64").slice(0, Math.floor(rng() * 72));
        }
        const dims = decodeImageDims(b64);
        if (expectedDims !== undefined) {
            assert.deepEqual(dims, expectedDims, `expected valid ${fmt} header to decode ${JSON.stringify(expectedDims)}`);
        }
        if (dims !== undefined) {
            decodedHits[fmt]++;
            assert.ok(Number.isInteger(dims.w) && dims.w > 0);
            assert.ok(Number.isInteger(dims.h) && dims.h > 0);
            const px = pixelTileEstimate(dims.w, dims.h);
            assert.ok(Number.isFinite(px) && px >= 255);
        }
        const pxCost = base64ImageCost(b64, "pixels");
        const byteCost = base64ImageCost(b64, "bytes");
        assert.ok(Number.isInteger(pxCost) && pxCost > 0);
        if (b64.length > 0) {
            assert.ok(Number.isInteger(byteCost) && byteCost > 0, `non-empty base64 must yield byteCost > 0`);
            nonEmptyByteCostHits++;
        } else {
            assert.equal(byteCost, 0);
        }
    }
    for (const fmt of formats) {
        assert.ok(decodedHits[fmt] >= 10, `expected >=10 decoded dim hits for ${fmt}, got ${decodedHits[fmt]}`);
    }
    assert.ok(nonEmptyByteCostHits >= 90);
});

test("PBT: text-MIME vs image lockstep invariants across Google inlineData/inline_data and CoreMessage bounds", () => {
    const rng = mulberry32(0x9a1b2c3d);
    const textMimes = [
        "text/plain",
        "TEXT/MARKDOWN; charset=utf-8",
        "application/json; charset=UTF-8",
        "application/yaml",
        "text/csv",
    ];
    const nonTextMimes = [
        "image/png",
        "IMAGE/JPEG",
        "application/pdf",
        "application/octet-stream",
    ];

    for (const tm of textMimes) assert.equal(isTextInlineMime(tm), true, `${tm} must be text inline MIME`);
    for (const nm of nonTextMimes) assert.equal(isTextInlineMime(nm), false, `${nm} must not be text inline MIME`);

    for (let trial = 0; trial < 80; trial++) {
        const parts: Array<Record<string, unknown>> = [{ text: `Prompt ${trial}` }];
        const nText = 1 + Math.floor(rng() * 3);
        let expectedTextParts = 0;
        for (let k = 0; k < nText; k++) {
            const mime = textMimes[Math.floor(rng() * textMimes.length)]!;
            const payload = `记录-${trial}-${k}-` + "line data ".repeat(10 + Math.floor(rng() * 40));
            const b64 = Buffer.from(payload, "utf8").toString("base64");
            const useSnake = rng() < 0.5;
            if (rng() < 0.45) {
                parts.push({
                    functionResponse: {
                        name: "read_attachment",
                        id: `fr_${trial}_${k}`,
                        response: { output: "ok" },
                        parts: [useSnake ? { inline_data: { mime_type: mime, data: b64 } } : { inlineData: { mimeType: mime, data: b64 } }],
                    },
                });
            } else {
                parts.push(useSnake ? { inline_data: { mime_type: mime, data: b64 } } : { inlineData: { mimeType: mime, data: b64 } });
            }
            expectedTextParts++;
        }

        const includeBinary = rng() < 0.45;
        if (includeBinary) {
            const isPdf = rng() < 0.5;
            const binMime = isPdf ? "application/pdf" : "image/png";
            const binData = isPdf ? PDF_B64 : PNG_1X1_B64;
            if (rng() < 0.5) {
                parts.push({
                    functionResponse: {
                        name: "load_bin",
                        id: `bin_${trial}`,
                        response: { output: "loaded" },
                        parts: [{ inlineData: { mimeType: binMime, data: binData } }],
                    },
                });
            } else {
                parts.push({ inlineData: { mimeType: binMime, data: binData } });
            }
        }

        const body = {
            contents: [{ role: "user", parts }],
        } as unknown as GoogleRequestBody;

        const imgCount = countImagesInParsedBody("google", body);
        const imgTokensPx = imageTokensInParsedBody("google", body, "pixels");
        const imgTokensBytes = imageTokensInParsedBody("google", body, "bytes");
        assert.equal(imgCount === 0, imgTokensPx === 0, `trial=${trial}: countImages==0 <=> imageTokens(pixels)==0`);
        assert.equal(imgCount === 0, imgTokensBytes === 0, `trial=${trial}: countImages==0 <=> imageTokens(bytes)==0`);
        assert.equal(imgCount > 0, includeBinary, `trial=${trial}: binary attachment mismatch`);

        const totalInlineText = googleInlineTextTokens(body);
        assert.ok(expectedTextParts > 0 && totalInlineText > 0);

        const { msgs } = googleToCore(body);
        const sumPerMsg = msgs.reduce((acc, m) => acc + googleInlineTextTokensInMessage(m), 0);
        assert.equal(sumPerMsg, totalInlineText, `trial=${trial}: per-message inline text tokens must match whole-body sum`);

        let inlineByteHits = 0;
        for (const m of msgs) {
            const inlineTokens = googleInlineTextTokensInMessage(m);
            const inlineBytes = googleInlineTextBytesInMessage(m);
            assert.ok(
                googleInlineTextCharsInMessage(m) >= inlineTokens,
                `trial=${trial}: inline chars bound must >= inline token estimate`,
            );
            if (inlineTokens > 0) {
                assert.ok(inlineBytes > 0, `trial=${trial}: positive inline tokens must imply positive byte count`);
                inlineByteHits++;
            } else {
                assert.equal(inlineBytes, 0);
            }
        }
        assert.ok(inlineByteHits >= 1, `trial=${trial}: expected at least 1 inline text byte hit`);

        const est = estimateCoreMessages(msgs);
        const estUpper = estimateCoreMessagesUpper(msgs);
        const estBytes = estimateCoreMessagesUpperBytes(msgs);
        assert.ok(est >= totalInlineText, `trial=${trial}: estimateCoreMessages (${est}) >= inline text (${totalInlineText})`);
        assert.ok(estUpper >= est, `trial=${trial}: upper (${estUpper}) >= estimateCoreMessages (${est})`);
        assert.ok(estBytes >= est && estBytes > 0, `trial=${trial}: upperBytes (${estBytes}) must exceed 0 and estimate (${est})`);
    }
});
