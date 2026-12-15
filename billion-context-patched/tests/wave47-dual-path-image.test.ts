import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { Jimp } from "jimp";
import type { BiliMessage } from "acp-kernel/wire";
import { classifyImagePixels, isValidJpegBuffer } from "../src/image-perceptual.js";
import { applyImageRescalePass, clearRescaleEncodeCache } from "../src/image-rescale.js";
import { rescaleImageInWorker } from "../src/image-rescale-worker.js";
import { decodeImageDims } from "../src/image-tokens.js";
import { createSession } from "../src/session.js";

process.env.BILI_CONFIG_FILE = "/nonexistent/bili-wave47-image-config.json";

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47] as const;

function hasPngMagic(buf: Uint8Array): boolean {
    return buf.length >= 4 && PNG_MAGIC.every((b, i) => buf[i] === b);
}

function makePhotoJimp(width: number, height: number): InstanceType<typeof Jimp> {
    const img = new Jimp({ width, height });
    const d = img.bitmap.data;
    let s = 0x13579bdf;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
            const noise = ((s >>> 24) - 128) * 0.14;
            const i = (y * width + x) * 4;
            d[i] = Math.max(0, Math.min(255, Math.round(128 + 90 * Math.sin(x / 140) * Math.cos(y / 110) + 28 * Math.sin((x + y) / 43) + noise)));
            d[i + 1] = Math.max(0, Math.min(255, Math.round(122 + 85 * Math.cos(x / 115 + 0.4) * Math.sin(y / 135) + 24 * Math.cos((x - y) / 51) + noise)));
            d[i + 2] = Math.max(0, Math.min(255, Math.round(132 + 82 * Math.sin((x - y) / 170) + 32 * Math.cos(y / 59) + noise)));
            d[i + 3] = 255;
        }
    }
    return img;
}

function makeSmoothGradientJimp(width: number, height: number): InstanceType<typeof Jimp> {
    const img = new Jimp({ width, height });
    const d = img.bitmap.data;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const i = (y * width + x) * 4;
            d[i] = Math.round((x / Math.max(1, width - 1)) * 255);
            d[i + 1] = Math.round((y / Math.max(1, height - 1)) * 255);
            d[i + 2] = Math.round(((x + y) / Math.max(1, width + height - 2)) * 255);
            d[i + 3] = 255;
        }
    }
    return img;
}

function makeGrayscalePhotoJimp(width: number, height: number): InstanceType<typeof Jimp> {
    const img = new Jimp({ width, height });
    const d = img.bitmap.data;
    let s = 0x2468ace1;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
            const noise = ((s >>> 24) - 128) * 0.12;
            const lum = Math.max(0, Math.min(255, Math.round(128 + 95 * Math.sin(x / 130) * Math.cos(y / 120) + 20 * Math.cos((x + y) / 37) + noise)));
            const i = (y * width + x) * 4;
            d[i] = lum;
            d[i + 1] = lum;
            d[i + 2] = lum;
            d[i + 3] = 255;
        }
    }
    return img;
}

function makeCodeEditorUiJimp(width: number, height: number): InstanceType<typeof Jimp> {
    const img = new Jimp({ width, height, color: 0x1e1e1eff });
    const d = img.bitmap.data;
    const setPx = (x: number, y: number, r: number, g: number, b: number): void => {
        if (x < 0 || x >= width || y < 0 || y >= height) return;
        const i = (y * width + x) * 4;
        d[i] = r;
        d[i + 1] = g;
        d[i + 2] = b;
        d[i + 3] = 255;
    };
    const sidebarW = Math.floor(width * 0.18);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < sidebarW; x++) setPx(x, y, 0x25, 0x25, 0x26);
        setPx(sidebarW, y, 0x3c, 0x3c, 0x3c);
    }
    for (let y = 0; y < 38; y++) {
        for (let x = 0; x < width; x++) setPx(x, y, 0x32, 0x32, 0x33);
    }
    const palette: Array<[number, number, number]> = [
        [212, 212, 212],
        [86, 156, 214],
        [206, 145, 120],
        [78, 201, 176],
        [220, 220, 170],
        [106, 153, 85],
    ];
    for (let row = 0; row < Math.floor((height - 60) / 22); row++) {
        const baseY = 54 + row * 22;
        const indent = (row % 5) * 28;
        for (let tok = 0; tok < 8; tok++) {
            const col = palette[(row + tok) % palette.length]!;
            const baseX = sidebarW + 28 + indent + tok * 120;
            for (let ch = 0; ch < 10; ch++) {
                const cx = baseX + ch * 9;
                if (cx + 7 >= width - 20) break;
                for (let dy = 0; dy < 12; dy++) {
                    // Crisp vertical + horizontal strokes with subtle 1px anti-alias halo
                    setPx(cx, baseY + dy, col[0], col[1], col[2]);
                    setPx(cx - 1, baseY + dy, Math.round(30 + (col[0] - 30) * 0.3), Math.round(30 + (col[1] - 30) * 0.3), Math.round(30 + (col[2] - 30) * 0.3));
                    if (dy === 0 || dy === 6 || dy === 11) {
                        for (let dx = 1; dx < 6; dx++) setPx(cx + dx, baseY + dy, col[0], col[1], col[2]);
                    }
                }
            }
        }
    }
    return img;
}

function ctxFor(sessionId: string, maxDim = 1536) {
    const session = createSession(sessionId);
    return { session, ctx: { session, sessionId, log: () => {}, maxDim, toolArmed: true } };
}

beforeEach(() => {
    clearRescaleEncodeCache();
    delete process.env.BILI_IMAGE_RESCALE;
});

afterEach(() => {
    clearRescaleEncodeCache();
    delete process.env.BILI_IMAGE_RESCALE;
});

test("classifyImagePixels: accurately separates photos/gradients from code/UI/hybrid/transparent screenshots", () => {
    const photo = makePhotoJimp(640, 480);
    assert.equal(classifyImagePixels(photo.bitmap.data, 640, 480).kind, "photo");

    const grad = makeSmoothGradientJimp(640, 480);
    assert.equal(classifyImagePixels(grad.bitmap.data, 640, 480).kind, "photo");

    const gray = makeGrayscalePhotoJimp(640, 480);
    assert.equal(classifyImagePixels(gray.bitmap.data, 640, 480).kind, "photo");

    // Letterboxed photo (20% black bars + 80% photo) -> still photo
    const letterbox = photo.clone();
    for (let y = 0; y < 48; y++) {
        for (let x = 0; x < 640; x++) {
            const top = (y * 640 + x) * 4;
            const bot = ((479 - y) * 640 + x) * 4;
            letterbox.bitmap.data[top] = 0;
            letterbox.bitmap.data[top + 1] = 0;
            letterbox.bitmap.data[top + 2] = 0;
            letterbox.bitmap.data[bot] = 0;
            letterbox.bitmap.data[bot + 1] = 0;
            letterbox.bitmap.data[bot + 2] = 0;
        }
    }
    assert.equal(classifyImagePixels(letterbox.bitmap.data, 640, 480).kind, "photo");

    // Code editor / terminal UI -> lossless PNG ("ui")
    const codeUi = makeCodeEditorUiJimp(800, 600);
    assert.equal(classifyImagePixels(codeUi.bitmap.data, 800, 600).kind, "ui");

    // Hybrid (30% photo header + 70% dark code editor) -> preserves PNG for text readability
    const hybrid = makeCodeEditorUiJimp(640, 480);
    for (let y = 0; y < 144; y++) {
        for (let x = 0; x < 640; x++) {
            const i = (y * 640 + x) * 4;
            hybrid.bitmap.data[i] = photo.bitmap.data[i]!;
            hybrid.bitmap.data[i + 1] = photo.bitmap.data[i + 1]!;
            hybrid.bitmap.data[i + 2] = photo.bitmap.data[i + 2]!;
            hybrid.bitmap.data[i + 3] = 255;
        }
    }
    assert.equal(classifyImagePixels(hybrid.bitmap.data, 640, 480).kind, "ui");

    // Rounded-corner window screenshot (transparent corners over photo) -> preserves PNG
    const rounded = photo.clone();
    for (const [cx, cy] of [[0, 0], [639, 0], [0, 479], [639, 479]] as const) {
        rounded.bitmap.data[(cy * 640 + cx) * 4 + 3] = 0;
    }
    const roundedCls = classifyImagePixels(rounded.bitmap.data, 640, 480);
    assert.equal(roundedCls.kind, "ui");
    assert.equal(roundedCls.reason, "alpha-transparency");

    // Small icon -> ui
    const tiny = makePhotoJimp(32, 32);
    assert.equal(classifyImagePixels(tiny.bitmap.data, 32, 32).kind, "ui");

    // JPEG buffer sanity helper
    assert.equal(isValidJpegBuffer(new Uint8Array([0xff, 0xd8, 0x00, 0xff, 0xd9])), true);
    assert.equal(isValidJpegBuffer(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0xd9])), false);
    assert.equal(isValidJpegBuffer(new Uint8Array([0xff, 0xd8, 0x00, 0x00])), false);
});

test("dual-path worker: large opaque photographic PNG -> valid JPEG quality=88 + mimeType updated across Google/Anthropic/OpenAI/Responses", async () => {
    const photoImg = makePhotoJimp(1920, 1200);
    const photoPngBuf = await photoImg.getBuffer("image/png");
    const photoB64 = photoPngBuf.toString("base64");

    // Ground-truth expected resized JPEG q=88 from Jimp directly
    const refImg = await Jimp.read(photoPngBuf);
    await refImg.resize({ w: 1536, h: 960 });
    const refPng = await refImg.getBuffer("image/png");
    const refJpg88 = await refImg.getBuffer("image/jpeg", { quality: 88 });
    assert.ok(refJpg88.length < refPng.length, "JPEG q=88 must be significantly smaller than resized PNG");

    const { session, ctx } = ctxFor("s-photo-google", 1536);
    session.state.messageRefs.byRaw["g_photo"] = "m00101";

    const googleMsg: BiliMessage = {
        id: "g_photo",
        role: "user",
        contentType: "text",
        text: "describe this photo",
        rawGoogleParts: [
            { inlineData: { mimeType: "image/png", data: photoB64 } },
            { inline_data: { mime_type: "image/png", data: photoB64 } },
        ],
    };
    const outGoogle = await applyImageRescalePass([googleMsg], ctx);
    assert.equal(outGoogle.length, 1);
    const outParts = outGoogle[0]!.rawGoogleParts as Array<{
        inlineData?: { mimeType?: string; data?: string };
        inline_data?: { mime_type?: string; data?: string };
    }>;
    assert.equal(outParts[0]!.inlineData?.mimeType, "image/jpeg", "Google camelCase mimeType updated to image/jpeg");
    assert.equal(outParts[1]!.inline_data?.mime_type, "image/jpeg", "Google snake_case mime_type updated to image/jpeg");

    const outJpgBuf = Buffer.from(outParts[0]!.inlineData!.data!, "base64");
    assert.equal(isValidJpegBuffer(outJpgBuf), true, "output starts with JPEG SOI FF D8 and ends with EOI FF D9");
    assert.equal(outJpgBuf.equals(refJpg88), true, "output matches deterministic JPEG quality=88 encoding byte-for-byte");
    assert.ok(outJpgBuf.length < photoPngBuf.length && outJpgBuf.length < refPng.length, "never enlarges and strictly beats PNG");

    // Roundtrip decode + header dims check
    const decoded = await Jimp.read(outJpgBuf);
    assert.deepEqual([decoded.width, decoded.height], [1536, 960]);
    assert.deepEqual(decodeImageDims(outParts[0]!.inlineData!.data!), { w: 1536, h: 960 });

    // Input message untouched (immutability invariant)
    assert.equal((googleMsg.rawGoogleParts as Array<{ inlineData?: { mimeType?: string; data?: string } }>)[0]!.inlineData?.mimeType, "image/png");
    assert.equal((googleMsg.rawGoogleParts as Array<{ inlineData?: { data?: string } }>)[0]!.inlineData?.data, photoB64);

    // Anthropic + OpenAI + bare sidecar carriers also update mimeType to image/jpeg
    const anthMsg: BiliMessage = {
        id: "a_photo",
        role: "user",
        contentType: "text",
        text: "[image]",
        rawAnthropicBlock: { type: "image", source: { type: "base64", media_type: "image/png", data: photoB64 } },
    };
    const outAnth = await applyImageRescalePass([anthMsg], ctx);
    assert.equal((outAnth[0]!.rawAnthropicBlock as { source: { media_type: string } }).source.media_type, "image/jpeg");

    const openaiMsg: BiliMessage = {
        id: "o_photo",
        role: "user",
        contentType: "text",
        text: "look",
        rawOpenaiContentParts: [{ type: "image_url", image_url: { url: `data:image/png;base64,${photoB64}` } }],
    };
    const outOpenai = await applyImageRescalePass([openaiMsg], ctx);
    const oUrl = (outOpenai[0]!.rawOpenaiContentParts as Array<{ image_url: { url: string } }>)[0]!.image_url.url;
    assert.match(oUrl, /^data:image\/jpeg;base64,/);

    const sidecarMsg: BiliMessage = {
        id: "sc_photo",
        role: "user",
        contentType: "text",
        text: "look",
        imageBase64: photoB64,
    };
    const outSidecar = await applyImageRescalePass([sidecarMsg], ctx);
    assert.equal(outSidecar[0]!.imageMediaType, "image/jpeg", "bare sidecar without prior imageMediaType stamps image/jpeg on transcode");
});

test("dual-path worker: within-1536px large opaque photographic PNG transcodes to JPEG q=88 at same dimensions", async () => {
    const photoImg = makePhotoJimp(960, 640);
    const photoPng = await photoImg.getBuffer("image/png");
    assert.ok(photoPng.length > 100 * 1024, `expected >100KB photo PNG, got ${photoPng.length}`);
    assert.ok(photoPng.length < 960 * 640 * 3.5, "compressed PNG is below raw-like 3.5 B/px threshold");

    const { ctx } = ctxFor("s-photo-within", 1536);
    const msg: BiliMessage = {
        id: "g_photo_within",
        role: "user",
        contentType: "text",
        text: "photo",
        rawGoogleParts: [{ inlineData: { mimeType: "image/png", data: photoPng.toString("base64") } }],
    };
    const out = await applyImageRescalePass([msg], ctx);
    const inline = (out[0]!.rawGoogleParts as Array<{ inlineData: { mimeType: string; data: string } }>)[0]!.inlineData;
    assert.equal(inline.mimeType, "image/jpeg");
    const jpgBuf = Buffer.from(inline.data, "base64");
    assert.equal(isValidJpegBuffer(jpgBuf), true);
    assert.ok(jpgBuf.length < photoPng.length * 0.5, `expected strong compression: ${jpgBuf.length} vs ${photoPng.length}`);
    assert.deepEqual(decodeImageDims(inline.data), { w: 960, h: 640 });
});

function makeRetinaCodeUiJimp(width: number, height: number): InstanceType<typeof Jimp> {
    const img = new Jimp({ width, height, color: 0x1e1e1eff });
    const d = img.bitmap.data;
    const setPx = (x: number, y: number, r: number, g: number, b: number): void => {
        if (x < 0 || x >= width || y < 0 || y >= height) return;
        const i = (y * width + x) * 4;
        d[i] = r;
        d[i + 1] = g;
        d[i + 2] = b;
        d[i + 3] = 255;
    };
    const sidebarW = Math.floor(width * 0.14);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < sidebarW; x++) setPx(x, y, 0x25, 0x25, 0x26);
        setPx(sidebarW, y, 0x3c, 0x3c, 0x3c);
    }
    for (let y = 0; y < 56; y++) {
        for (let x = 0; x < width; x++) setPx(x, y, 0x32, 0x32, 0x33);
    }
    const palette: Array<[number, number, number]> = [
        [212, 212, 212],
        [86, 156, 214],
        [206, 145, 120],
        [78, 201, 176],
        [220, 220, 170],
        [106, 153, 85],
    ];
    let s = 12345;
    for (let row = 0; row < Math.floor((height - 80) / 32); row++) {
        const by = 76 + row * 32;
        const indent = (row % 5) * 44;
        for (let col = 0; col < 90; col++) {
            s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
            if ((s >>> 28) < 4) continue;
            const c = palette[(s >>> 24) % palette.length]!;
            const bx = sidebarW + 40 + indent + col * 24;
            if (bx + 18 >= width - 40) break;
            const mask = s & 0xffff;
            for (let dy = 0; dy < 20; dy++) {
                for (let dx = 0; dx < 14; dx++) {
                    if ((mask >>> (((dy >> 1) * 3 + (dx >> 1)) & 15)) & 1) {
                        setPx(bx + dx, by + dy, c[0], c[1], c[2]);
                    }
                }
            }
        }
    }
    return img;
}

test("dual-path worker: sharp code/UI PNG (>1536px) preserves lossless PNG and rescales to max 1536px long edge", async () => {
    // Realistic 2x Retina 3072x1920 code editor screenshot: downscales to 1536x960 lossless PNG.
    const uiImg = makeRetinaCodeUiJimp(3072, 1920);
    assert.equal(classifyImagePixels(uiImg.bitmap.data, 3072, 1920).kind, "ui");
    const uiPng = await uiImg.getBuffer("image/png");
    const uiB64 = uiPng.toString("base64");

    const { ctx } = ctxFor("s-code-ui", 1536);
    const msg: BiliMessage = {
        id: "g_code_ui",
        role: "user",
        contentType: "text",
        text: "debug this code",
        rawGoogleParts: [{ inlineData: { mimeType: "image/png", data: uiB64 } }],
    };
    const out = await applyImageRescalePass([msg], ctx);
    const inline = (out[0]!.rawGoogleParts as Array<{ inlineData: { mimeType: string; data: string } }>)[0]!.inlineData;
    assert.equal(inline.mimeType, "image/png", "code/UI screenshot must stay lossless image/png");

    const outBuf = Buffer.from(inline.data, "base64");
    assert.equal(hasPngMagic(outBuf), true, "output must be valid PNG, never lossy JPEG");
    const dims = decodeImageDims(inline.data);
    assert.ok(dims && Math.max(dims.w, dims.h) <= 1536, `long edge <= 1536px, got ${JSON.stringify(dims)}`);
    assert.deepEqual(dims, { w: 1536, h: 960 });
    assert.ok(outBuf.length < uiPng.length, "never enlarges byte size");

    // Sparse repeating synthetic UI PNG whose bilinear downscale would inflate size must stay untouched (never enlarge).
    const sparseUi = makeCodeEditorUiJimp(2400, 1500);
    const sparsePng = await sparseUi.getBuffer("image/png");
    const sparseMsg: BiliMessage = {
        id: "g_sparse_ui",
        role: "user",
        contentType: "text",
        text: "sparse ui",
        rawGoogleParts: [{ inlineData: { mimeType: "image/png", data: sparsePng.toString("base64") } }],
    };
    const outSparse = await applyImageRescalePass([sparseMsg], ctx);
    assert.equal(outSparse[0], sparseMsg, "must keep original untouched when rescaled PNG would not shrink");
});

test("dual-path worker: transparent photo preserves lossless PNG (alpha never flattened into JPEG)", async () => {
    const transImg = makePhotoJimp(1800, 1200);
    // Transparent rounded corners + top strip
    for (let y = 0; y < 80; y++) {
        for (let x = 0; x < 1800; x++) {
            transImg.bitmap.data[(y * 1800 + x) * 4 + 3] = 0;
        }
    }
    const transPng = await transImg.getBuffer("image/png");
    const { ctx } = ctxFor("s-trans-photo", 1536);
    const msg: BiliMessage = {
        id: "g_trans",
        role: "user",
        contentType: "text",
        text: "transparent screenshot",
        rawGoogleParts: [{ inlineData: { mimeType: "image/png", data: transPng.toString("base64") } }],
    };
    const out = await applyImageRescalePass([msg], ctx);
    const inline = (out[0]!.rawGoogleParts as Array<{ inlineData: { mimeType: string; data: string } }>)[0]!.inlineData;
    assert.equal(inline.mimeType, "image/png", "transparent image must remain PNG");
    const outBuf = Buffer.from(inline.data, "base64");
    assert.equal(hasPngMagic(outBuf), true);
    const decoded = await Jimp.read(outBuf);
    assert.equal(decoded.width, 1536);
    assert.equal(decoded.bitmap.data[3], 0, "alpha channel preserved");
});

test("dual-path worker: never-enlarge invariant, determinism across cache clear, and non-blocking main thread", async () => {
    // 1. Determinism + non-blocking worker execution
    const photo = makePhotoJimp(1800, 1200);
    const photoBuf = await photo.getBuffer("image/png");
    const photoB64 = photoBuf.toString("base64");

    let ticks = 0;
    const ticker = setInterval(() => {
        ticks++;
    }, 5);
    const res1 = await rescaleImageInWorker({
        mime: "image/png",
        b64: photoB64,
        origBytes: photoBuf.length,
        maxDim: 1536,
        keepRatio: 0.8,
        jpegQuality: 80,
        photoJpegQuality: 88,
        triggerBytes: 100 * 1024,
    });
    clearInterval(ticker);

    assert.ok(res1 !== null);
    assert.equal(res1.mime, "image/jpeg");
    assert.equal(res1.classification, "photo");
    assert.ok(ticks >= 1, `event loop stayed responsive while worker encoded photo (ticks=${ticks})`);

    const res2 = await rescaleImageInWorker({
        mime: "image/png",
        b64: photoB64,
        origBytes: photoBuf.length,
        maxDim: 1536,
        keepRatio: 0.8,
        jpegQuality: 80,
        photoJpegQuality: 88,
        triggerBytes: 100 * 1024,
    });
    assert.deepEqual(res2, res1, "independent worker runs are byte-identical (prefix-cache deterministic)");

    // 2. Never-enlarge invariant: artificially tiny origBytes floor forces worker to reject larger output
    const noGrow = await rescaleImageInWorker({
        mime: "image/png",
        b64: photoB64,
        origBytes: 1024,
        maxDim: 1536,
        keepRatio: 0.8,
        jpegQuality: 80,
        photoJpegQuality: 88,
        triggerBytes: 512,
    });
    assert.equal(noGrow, null, "worker must return null rather than enlarge byte size");
});
