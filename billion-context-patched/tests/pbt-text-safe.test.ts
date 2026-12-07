import test from "node:test";
import assert from "node:assert/strict";
import {
    safePrefix,
    safeSuffix,
    scrubLoneSurrogates,
    scrubLoneSurrogateEscapesOnJson,
    scrubLoneSurrogatesOnWire,
} from "../src/text-safe.ts";

function makePrng(seedInit: number): () => number {
    let seed = seedInit >>> 0;
    return () => {
        seed = (seed + 0x6d2b79f5) >>> 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function hasLoneSurrogate(s: string): boolean {
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
            const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
            if (next < 0xdc00 || next > 0xdfff) return true;
            i++;
        } else if (c >= 0xdc00 && c <= 0xdfff) {
            return true;
        }
    }
    return false;
}

const VALID_PAIRS = ["😀", "🚀", "𐐷", "𝄞", "🧪", "🪤"];
const HIGH_HALVES = ["\ud800", "\ud83d", "\udbff"];
const LOW_HALVES = ["\udc00", "\ude00", "\udfff"];
const HEX_HIGH = ["d800", "D83D", "dbff"];
const HEX_LOW = ["dc00", "DE00", "dfff"];

test("PBT: safePrefix, safeSuffix & scrubLoneSurrogates eliminate lone surrogates without splitting pairs", () => {
    const rng = makePrng(0x5e71a001);
    let prefixTrimHits = 0;
    let suffixTrimHits = 0;
    let loneScrubHits = 0;

    for (let trial = 0; trial < 200; trial++) {
        const pieces: string[] = [];
        const len = 5 + Math.floor(rng() * 30);
        for (let i = 0; i < len; i++) {
            const roll = rng();
            if (roll < 0.45) pieces.push("abcxyz012"[Math.floor(rng() * 9)]!);
            else if (roll < 0.85) pieces.push(VALID_PAIRS[Math.floor(rng() * VALID_PAIRS.length)]!);
            else if (roll < 0.93) pieces.push(HIGH_HALVES[Math.floor(rng() * HIGH_HALVES.length)]!);
            else pieces.push(LOW_HALVES[Math.floor(rng() * LOW_HALVES.length)]!);
        }
        const raw = pieces.join("");
        const scrubbed = scrubLoneSurrogates(raw);
        if (scrubbed !== raw) loneScrubHits++;
        assert.equal(hasLoneSurrogate(scrubbed), false, `trial=${trial}: scrubbed must contain zero lone surrogates`);
        assert.equal(JSON.parse(JSON.stringify(scrubbed)), scrubbed, `trial=${trial}: valid UTF-16 JSON roundtrip`);

        // Cut clean surrogate-rich string at arbitrary code-unit boundaries
        const cleanPieces: string[] = [];
        for (let i = 0; i < 16; i++) {
            cleanPieces.push(rng() < 0.5 ? VALID_PAIRS[Math.floor(rng() * VALID_PAIRS.length)]! : "x");
        }
        const clean = cleanPieces.join("");
        const cut = Math.floor(rng() * (clean.length + 2));
        const p = safePrefix(clean, cut);
        const s = safeSuffix(clean, cut);
        assert.ok(p.length <= cut, `trial=${trial}: safePrefix exceeded cap`);
        assert.ok(s.length <= cut, `trial=${trial}: safeSuffix exceeded cap`);
        assert.equal(hasLoneSurrogate(p), false, `trial=${trial}: safePrefix left lone surrogate`);
        assert.equal(hasLoneSurrogate(s), false, `trial=${trial}: safeSuffix left lone surrogate`);
        if (p.length < Math.min(cut, clean.length)) prefixTrimHits++;
        if (s.length < Math.min(cut, clean.length)) suffixTrimHits++;
    }

    assert.ok(loneScrubHits >= 40, `expected >=40 lone-surrogate scrub hits, got ${loneScrubHits}`);
    assert.ok(prefixTrimHits >= 15, `expected >=15 surrogate-pair prefix trims, got ${prefixTrimHits}`);
    assert.ok(suffixTrimHits >= 15, `expected >=15 surrogate-pair suffix trims, got ${suffixTrimHits}`);
});

test("PBT: scrubLoneSurrogateEscapesOnJson & scrubLoneSurrogatesOnWire preserve even slashes/valid pairs and rewrite odd lone escapes", () => {
    const rng = makePrng(0x5e71b002);
    let evenPreservedHits = 0;
    let validPairPreservedHits = 0;
    let oddLoneReplacedHits = 0;
    let wireRawAndEscapeHits = 0;

    for (let trial = 0; trial < 200; trial++) {
        const expectedParts: string[] = [];
        const inputParts: string[] = [];
        const chunks = 4 + Math.floor(rng() * 8);
        let sawEven = false;
        let sawPair = false;
        let sawOddLone = false;

        for (let i = 0; i < chunks; i++) {
            const kind = Math.floor(rng() * 5);
            if (kind === 0) {
                const txt = "prose_" + trial + "_" + i + " ";
                inputParts.push(txt);
                expectedParts.push(txt);
            } else if (kind === 1) {
                // Even backslash count: literal text \\uD800 MUST stay untouched
                const slashCount = 2 * (1 + Math.floor(rng() * 3));
                const hex = HEX_HIGH[Math.floor(rng() * HEX_HIGH.length)]!;
                const seq = "\\".repeat(slashCount) + "u" + hex;
                inputParts.push(seq);
                expectedParts.push(seq);
                sawEven = true;
            } else if (kind === 2) {
                // Valid escaped surrogate pair on odd slash count: MUST stay untouched
                const slashCount = 1 + 2 * Math.floor(rng() * 2);
                const hi = HEX_HIGH[Math.floor(rng() * HEX_HIGH.length)]!;
                const lo = HEX_LOW[Math.floor(rng() * HEX_LOW.length)]!;
                const seq = "\\".repeat(slashCount) + "u" + hi + "\\u" + lo;
                inputParts.push(seq);
                expectedParts.push(seq);
                sawPair = true;
            } else if (kind === 3) {
                // Lone high escape (followed by plain char, NOT \uDC00..\uDFFF)
                const slashCount = 1 + 2 * Math.floor(rng() * 2);
                const hi = HEX_HIGH[Math.floor(rng() * HEX_HIGH.length)]!;
                const seq = "\\".repeat(slashCount) + "u" + hi + "Z";
                inputParts.push(seq);
                expectedParts.push("\\".repeat(slashCount) + "ufffdZ");
                sawOddLone = true;
            } else {
                // Lone low escape
                const slashCount = 1 + 2 * Math.floor(rng() * 2);
                const lo = HEX_LOW[Math.floor(rng() * HEX_LOW.length)]!;
                const seq = "\\".repeat(slashCount) + "u" + lo;
                inputParts.push(seq);
                expectedParts.push("\\".repeat(slashCount) + "ufffd");
                sawOddLone = true;
            }
        }

        const input = inputParts.join("");
        const expected = expectedParts.join("");
        const actualJson = scrubLoneSurrogateEscapesOnJson(input);
        assert.equal(actualJson, expected, `trial=${trial}: escape scrubber mismatch`);
        assert.equal(scrubLoneSurrogateEscapesOnJson(actualJson), actualJson, `trial=${trial}: escape scrubber must be idempotent`);
        if (sawEven) evenPreservedHits++;
        if (sawPair) validPairPreservedHits++;
        if (sawOddLone) oddLoneReplacedHits++;

        // Wire pass must simultaneously clean raw lone code units and unpaired \uXXXX escapes
        const rawPlusEscape = HIGH_HALVES[trial % HIGH_HALVES.length]! + input + LOW_HALVES[trial % LOW_HALVES.length]!;
        const wired = scrubLoneSurrogatesOnWire(rawPlusEscape);
        assert.equal(hasLoneSurrogate(wired), false, `trial=${trial}: wired must contain zero raw lone surrogates`);
        assert.equal(wired, "\ufffd" + expected + "\ufffd");
        assert.equal(scrubLoneSurrogatesOnWire(wired), wired, `trial=${trial}: wire scrubber must be idempotent`);
        wireRawAndEscapeHits++;
    }

    assert.ok(evenPreservedHits >= 40, `expected >=40 even-slash trials, got ${evenPreservedHits}`);
    assert.ok(validPairPreservedHits >= 40, `expected >=40 valid-pair trials, got ${validPairPreservedHits}`);
    assert.ok(oddLoneReplacedHits >= 40, `expected >=40 odd-lone trials, got ${oddLoneReplacedHits}`);
    assert.equal(wireRawAndEscapeHits, 200);
});
