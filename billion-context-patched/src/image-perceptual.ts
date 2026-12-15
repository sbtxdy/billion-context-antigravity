/**
 * Wave 4.7 dual-path perceptual image classifier & JPEG sanity validator.
 *
 * Both exported functions are intentionally self-contained (zero outer closures
 * or imports inside their function bodies) so they can be unit-tested directly
 * on the main thread AND embedded verbatim via `.toString()` into the eval
 * Worker thread (`src/image-rescale-worker.ts`) in both tsx and single-file
 * tsup `dist/index.js` builds with zero drift and zero new dependencies.
 */

export type PerceptualImageKind = "photo" | "ui";

interface PerceptualMetrics {
    uniqueColors: number;
    uniqueLuma: number;
    transparentRatio: number;
    borderTransparentCount: number;
    top8ColorCoverage: number;
    top8LumaCoverage: number;
    colorEntropyBits: number;
    flatRatio: number;
    smoothRatio: number;
    sharpRatio: number;
    diverseQuadRatio: number;
}

interface PerceptualClassification {
    kind: PerceptualImageKind;
    reason: string;
    metrics: PerceptualMetrics;
}

/** Deterministic perceptual classifier over RGBA pixel buffers (`width * height * 4`).
 *  Distinguishes opaque photographic / high-color-depth / gradient-rich images
 *  (`"photo"`, eligible for JPEG q=88 when smaller than PNG) from sharp code,
 *  terminal, UI, diagram, or alpha-transparent screenshots (`"ui"`, preserve
 *  lossless PNG). Fails conservatively toward `"ui"` (lossless PNG) whenever
 *  signals are ambiguous or transparency is present. */
export function classifyImagePixels(
    data: Uint8Array,
    width: number,
    height: number,
): PerceptualClassification {
    const zeroMetrics = {
        uniqueColors: 0,
        uniqueLuma: 0,
        transparentRatio: 0,
        borderTransparentCount: 0,
        top8ColorCoverage: 1,
        top8LumaCoverage: 1,
        colorEntropyBits: 0,
        flatRatio: 1,
        smoothRatio: 0,
        sharpRatio: 0,
        diverseQuadRatio: 0,
    };
    if (!data || width <= 0 || height <= 0 || data.length < width * height * 4) {
        return { kind: "ui", reason: "invalid-bitmap", metrics: zeroMetrics };
    }

    // Check 4 corners + perimeter samples so rounded-corner OS window screenshots
    // and alpha-padded overlays are never transcoded into opaque JPEG.
    const alphaThreshold = 250;
    let borderTransparentCount = 0;
    const cornerCoords = [
        [0, 0],
        [width - 1, 0],
        [0, height - 1],
        [width - 1, height - 1],
    ];
    for (let c = 0; c < cornerCoords.length; c++) {
        const cx = cornerCoords[c]![0]!;
        const cy = cornerCoords[c]![1]!;
        if (data[(cy * width + cx) * 4 + 3]! < alphaThreshold) {
            borderTransparentCount++;
        }
    }
    const edgeSamplesX = Math.min(width, 64);
    for (let i = 0; i < edgeSamplesX; i++) {
        const x = Math.floor(((i + 0.5) * width) / edgeSamplesX);
        if (data[x * 4 + 3]! < alphaThreshold) borderTransparentCount++;
        if (data[((height - 1) * width + x) * 4 + 3]! < alphaThreshold) borderTransparentCount++;
    }
    const edgeSamplesY = Math.min(height, 64);
    for (let i = 0; i < edgeSamplesY; i++) {
        const y = Math.floor(((i + 0.5) * height) / edgeSamplesY);
        if (data[(y * width) * 4 + 3]! < alphaThreshold) borderTransparentCount++;
        if (data[(y * width + (width - 1)) * 4 + 3]! < alphaThreshold) borderTransparentCount++;
    }

    // Rational grid sampling (<= 192x192 = 36,864 pixels) avoids periodic
    // stride aliasing with monospace character pitches while running in ~1-3ms.
    const rows = Math.min(height, 192);
    const cols = Math.min(width, 192);
    const colorHist = new Uint32Array(32768);
    const lumaHist = new Uint32Array(256);
    let uniqueColors = 0;
    let uniqueLuma = 0;
    let sampled = 0;
    let transparent = 0;
    let pairs = 0;
    let flatPairs = 0;
    let smoothPairs = 0;
    let sharpPairs = 0;
    let quads = 0;
    let diverseQuads = 0;

    for (let ry = 0; ry < rows; ry++) {
        const y = Math.floor(((ry + 0.5) * height) / rows);
        const rowOffset = y * width;
        const hasBottom = y + 1 < height;
        for (let rx = 0; rx < cols; rx++) {
            const x = Math.floor(((rx + 0.5) * width) / cols);
            const idx = (rowOffset + x) * 4;
            const r = data[idx]!;
            const g = data[idx + 1]!;
            const b = data[idx + 2]!;
            const a = data[idx + 3]!;
            sampled++;
            if (a < alphaThreshold) transparent++;

            const k = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
            if (colorHist[k] === 0) uniqueColors++;
            colorHist[k] = colorHist[k]! + 1;

            const luma = (77 * r + 150 * g + 29 * b) >> 8;
            if (lumaHist[luma] === 0) uniqueLuma++;
            lumaHist[luma] = lumaHist[luma]! + 1;

            const hasRight = x + 1 < width;
            if (hasRight) {
                const j = idx + 4;
                const dr = Math.abs(r - data[j]!);
                const dg = Math.abs(g - data[j + 1]!);
                const db = Math.abs(b - data[j + 2]!);
                const d = dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);
                pairs++;
                if (d === 0) flatPairs++;
                else if (d <= 28) smoothPairs++;
                else if (d >= 40) sharpPairs++;
            }
            if (hasBottom) {
                const j = idx + width * 4;
                const dr = Math.abs(r - data[j]!);
                const dg = Math.abs(g - data[j + 1]!);
                const db = Math.abs(b - data[j + 2]!);
                const d = dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);
                pairs++;
                if (d === 0) flatPairs++;
                else if (d <= 28) smoothPairs++;
                else if (d >= 40) sharpPairs++;
            }
            if (hasRight && hasBottom) {
                quads++;
                const c0 = (r << 16) | (g << 8) | b;
                const i1 = idx + 4;
                const i2 = idx + width * 4;
                const i3 = i2 + 4;
                const c1 = (data[i1]! << 16) | (data[i1 + 1]! << 8) | data[i1 + 2]!;
                const c2 = (data[i2]! << 16) | (data[i2 + 1]! << 8) | data[i2 + 2]!;
                const c3 = (data[i3]! << 16) | (data[i3 + 1]! << 8) | data[i3 + 2]!;
                let distinct = 1;
                if (c1 !== c0) distinct++;
                if (c2 !== c0 && c2 !== c1) distinct++;
                if (c3 !== c0 && c3 !== c1 && c3 !== c2) distinct++;
                if (distinct >= 3) diverseQuads++;
            }
        }
    }

    const denomSampled = sampled > 0 ? sampled : 1;
    const denomPairs = pairs > 0 ? pairs : 1;
    const denomQuads = quads > 0 ? quads : 1;

    const top8Color = [0, 0, 0, 0, 0, 0, 0, 0];
    let colorEntropyBits = 0;
    for (let k = 0; k < 32768; k++) {
        const count = colorHist[k]!;
        if (count === 0) continue;
        const p = count / denomSampled;
        colorEntropyBits -= p * Math.log2(p);
        if (count > top8Color[7]!) {
            top8Color[7] = count;
            for (let m = 7; m > 0 && top8Color[m]! > top8Color[m - 1]!; m--) {
                const tmp = top8Color[m]!;
                top8Color[m] = top8Color[m - 1]!;
                top8Color[m - 1] = tmp;
            }
        }
    }
    let top8ColorSum = 0;
    for (let m = 0; m < 8; m++) top8ColorSum += top8Color[m]!;

    const top8Luma = [0, 0, 0, 0, 0, 0, 0, 0];
    for (let l = 0; l < 256; l++) {
        const count = lumaHist[l]!;
        if (count > top8Luma[7]!) {
            top8Luma[7] = count;
            for (let m = 7; m > 0 && top8Luma[m]! > top8Luma[m - 1]!; m--) {
                const tmp = top8Luma[m]!;
                top8Luma[m] = top8Luma[m - 1]!;
                top8Luma[m - 1] = tmp;
            }
        }
    }
    let top8LumaSum = 0;
    for (let m = 0; m < 8; m++) top8LumaSum += top8Luma[m]!;

    const transparentRatio = transparent / denomSampled;
    const top8ColorCoverage = top8ColorSum / denomSampled;
    const top8LumaCoverage = top8LumaSum / denomSampled;
    const flatRatio = flatPairs / denomPairs;
    const smoothRatio = smoothPairs / denomPairs;
    const sharpRatio = sharpPairs / denomPairs;
    const diverseQuadRatio = diverseQuads / denomQuads;

    const metrics = {
        uniqueColors,
        uniqueLuma,
        transparentRatio,
        borderTransparentCount,
        top8ColorCoverage,
        top8LumaCoverage,
        colorEntropyBits,
        flatRatio,
        smoothRatio,
        sharpRatio,
        diverseQuadRatio,
    };

    const hasTransparency =
        borderTransparentCount >= 2 ||
        transparentRatio >= 0.001 ||
        (sampled < 1000 && transparent > 0);
    if (hasTransparency) {
        return { kind: "ui", reason: "alpha-transparency", metrics };
    }
    if (width < 64 || height < 64) {
        return { kind: "ui", reason: "small-dimensions", metrics };
    }

    const isColorPhoto =
        uniqueColors >= 256 &&
        top8ColorCoverage < 0.35 &&
        colorEntropyBits >= 6.5 &&
        (smoothRatio >= 0.20 || diverseQuadRatio >= 0.45) &&
        !(sharpRatio > smoothRatio && flatRatio > 0.45);
    if (isColorPhoto) {
        return { kind: "photo", reason: "high-entropy-color-gradient", metrics };
    }

    const isGrayscalePhoto =
        uniqueLuma >= 96 &&
        top8LumaCoverage < 0.30 &&
        smoothRatio >= 0.35 &&
        diverseQuadRatio >= 0.40 &&
        flatRatio < 0.35 &&
        sharpRatio < 0.25;
    if (isGrayscalePhoto) {
        return { kind: "photo", reason: "continuous-grayscale-photo", metrics };
    }

    return {
        kind: "ui",
        reason: top8ColorCoverage >= 0.35 ? "dominant-flat-palette" : "sharp-ui-or-low-entropy",
        metrics,
    };
}

/** Verify minimal JPEG container framing: SOI (`FF D8`) and EOI (`FF D9`). */
export function isValidJpegBuffer(buf: Uint8Array): boolean {
    return (
        buf !== null &&
        buf !== undefined &&
        buf.length >= 4 &&
        buf[0] === 0xff &&
        buf[1] === 0xd8 &&
        buf[buf.length - 2] === 0xff &&
        buf[buf.length - 1] === 0xd9
    );
}
