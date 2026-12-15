import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { GoogleRequestBody } from "acp-kernel/wire";
import {
    getCacheLedger,
    handleAcpCache,
    noteCalibrationPair,
    noteForwardedBody,
    noteForwardedImageFacts,
    noteUpstreamErrorForTtl,
    settleUsageReport,
    withCacheCapture,
} from "../src/cache-ledger.ts";
import { googleToCore } from "acp-kernel/wire";
import {
    countImagesInParsedBody,
    countImagesInRawBody,
    estimateBase64TextTokens,
    googleInlineTextTokens,
    imageTokensInParsedBody,
    imageTokensInRawBody,
    isTextInlineMime,
} from "../src/image-tokens.ts";
import { _resetStoreForTest, _setStoreForTest, SessionStore } from "../src/persist.ts";
import { estimateCoreMessages } from "../src/preflight.ts";
import { estimateWireOverhead } from "../src/server/budget.ts";
import { sideRequestGuard } from "../src/server/side-request.ts";
import { createSession } from "../src/session.ts";
import {
    _resetTtlCalibrationForTest,
    getConfirmedColdThresholdMs,
    getEffectiveTtlThresholdMs,
    getTtlStatus,
    hydrateTtlCalibration,
    recordTtlObservation,
} from "../src/ttl-calibration.ts";
import { CALIBRATION_PROVENANCE_TEXT_ONLY } from "../src/util.ts";
import { truncateV1ContentsForBudget } from "../src/v1internal.ts";
import { rmrf } from "./tmp-rm.ts";

const PNG_1X1_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const PDF_B64 = "JVBERi0xLjQKJcOkw7zDtsOfCg==";

test("Google text-MIME inlineData is priced as text rather than an image, keeping text-only calibration active", async () => {
    assert.equal(isTextInlineMime("text/plain"), true);
    assert.equal(isTextInlineMime("text/markdown; charset=utf-8"), true);
    assert.equal(isTextInlineMime("application/json; charset=utf-8"), true);
    assert.equal(isTextInlineMime("image/png"), false);
    assert.equal(isTextInlineMime("application/pdf"), false);
    assert.equal(isTextInlineMime("application/octet-stream"), false);
    assert.equal(isTextInlineMime(undefined), false);

    const plainText = "Hello diagnostic world\n".repeat(250);
    const plainB64 = Buffer.from(plainText, "utf8").toString("base64");
    const mdB64 = Buffer.from("# Title\n\nSome markdown content.", "utf8").toString("base64");
    const jsonB64 = Buffer.from(JSON.stringify({ ok: true, count: 42 }), "utf8").toString("base64");

    const textOnlyBody = {
        contents: [
            {
                role: "user",
                parts: [
                    { text: "Review attached files." },
                    { inlineData: { mimeType: "text/plain", data: plainB64 } },
                    { inline_data: { mime_type: "text/markdown; charset=utf-8", data: mdB64 } },
                    {
                        functionResponse: {
                            name: "read_attachment",
                            response: { ok: true },
                            parts: [{ inlineData: { mimeType: "application/json", data: jsonB64 } }],
                        },
                    },
                ],
            },
        ],
    } as unknown as GoogleRequestBody;

    const rawTextOnly = JSON.stringify(textOnlyBody);
    assert.equal(countImagesInParsedBody("google", textOnlyBody), 0);
    assert.equal(countImagesInRawBody("google", rawTextOnly), 0);
    assert.equal(imageTokensInParsedBody("google", textOnlyBody, "pixels"), 0);
    assert.equal(imageTokensInParsedBody("google", textOnlyBody, "bytes"), 0);
    assert.equal(imageTokensInRawBody("google", rawTextOnly, "pixels"), 0);

    const expectedInlineText =
        estimateBase64TextTokens(plainB64) +
        estimateBase64TextTokens(mdB64) +
        estimateBase64TextTokens(jsonB64);
    assert.equal(googleInlineTextTokens(textOnlyBody), expectedInlineText);
    assert.ok(expectedInlineText > 100 && expectedInlineText < 2_500, `expected realistic text token count, got ${expectedInlineText}`);
    // estimateWireOverhead keeps only fold-invariant overhead (system + tools),
    // while live message text-MIME inlineData is priced on CoreMessage[] via estimateCoreMessages.
    const liveCoreMsgs = googleToCore(textOnlyBody).msgs;
    assert.ok(estimateWireOverhead("google", textOnlyBody) < expectedInlineText);
    assert.ok(estimateCoreMessages(liveCoreMsgs) >= expectedInlineText);
    const postFoldMsgs = [{ id: "acp_summary_b1", role: "user" as const, contentType: "text" as const, text: "folded summary" }];
    assert.ok(
        estimateCoreMessages(postFoldMsgs) + estimateWireOverhead("google", textOnlyBody) < expectedInlineText,
        "folding text inlineData message must shed its token cost instead of remaining pinned as wire overhead",
    );

    const v1Res = truncateV1ContentsForBudget(textOnlyBody.contents, 5_000, { imageBilling: "pixels" });
    assert.equal(v1Res.truncated, false);
    assert.equal(v1Res.fits, true);

    const guardRes = sideRequestGuard(textOnlyBody, "google", 10_000, "pixels");
    assert.equal(guardRes.blocked, false);
    assert.ok(guardRes.estimate >= expectedInlineText && guardRes.estimate < 5_000, `unexpected sideRequestGuard estimate ${guardRes.estimate}`);

    const mixedBody = {
        contents: [
            {
                role: "user",
                parts: [
                    { inlineData: { mimeType: "text/plain", data: plainB64 } },
                    { inlineData: { mimeType: "image/png", data: PNG_1X1_B64 } },
                    { inlineData: { mimeType: "application/pdf", data: PDF_B64 } },
                ],
            },
        ],
    } as unknown as GoogleRequestBody;
    assert.equal(countImagesInParsedBody("google", mixedBody), 2);
    assert.ok(imageTokensInParsedBody("google", mixedBody, "pixels") > 0);

    const s = createSession("text-inline-cal");
    const origin = "https://daily-cloudcode-pa.googleapis.com";
    const model = "gemini-4-hydrogen-xhigh";
    s.metadata.lastModel = model;

    for (let i = 0; i < 2; i++) {
        await withCacheCapture(s, async () => {
            noteCalibrationPair(s, {
                estimate: 3_000,
                imageTokens: imageTokensInParsedBody("google", textOnlyBody, "pixels"),
                origin,
                model,
            });
            settleUsageReport(s, {
                total: 4_500,
                reportedCached: 0,
                output: 20,
                protocol: "google",
                upstream: origin,
                model,
            });
        });
    }

    assert.equal(s.stats.calibratedEstimate, 1.5);
    assert.equal(s.stats.calibratedEstimateProvenance, CALIBRATION_PROVENANCE_TEXT_ONLY);
    assert.equal(s.stats.calibratedEstimateModel, model);
});

test("settleImageLearning scales textSide by calibrated text multiplier before attributing image residual", async () => {
    const origin = "https://daily-cloudcode-pa.googleapis.com";
    const host = "daily-cloudcode-pa.googleapis.com";
    const model = "gemini-4-hydrogen-xhigh";

    const sCal = createSession("img-learn-calibrated");
    sCal.metadata.lastModel = model;
    sCal.stats.calibratedEstimate = 1.5;
    sCal.stats.calibratedEstimateOrigin = origin;
    sCal.stats.calibratedEstimateModel = model;
    sCal.stats.calibratedEstimateProvenance = CALIBRATION_PROVENANCE_TEXT_ONLY;
    await withCacheCapture(sCal, async () => {
        noteForwardedImageFacts(sCal, { nImages: 1, textSide: 10_000, host, fp: "pixels:0" });
        settleUsageReport(sCal, { total: 17_000, reportedCached: 0, output: 10, protocol: "google", upstream: origin, model });
    });
    const learnedCal = (sCal.metadata.learnedImageCosts as Record<string, { cost: number }>)[`${host}::gemini-4`];
    assert.equal(learnedCal?.cost, 2_000);

    const sUncal = createSession("img-learn-uncalibrated");
    sUncal.metadata.lastModel = model;
    await withCacheCapture(sUncal, async () => {
        noteForwardedImageFacts(sUncal, { nImages: 1, textSide: 10_000, host, fp: "pixels:0" });
        settleUsageReport(sUncal, { total: 17_000, reportedCached: 0, output: 10, protocol: "google", upstream: origin, model });
    });
    const learnedUncal = (sUncal.metadata.learnedImageCosts as Record<string, { cost: number }>)[`${host}::gemini-4`];
    assert.equal(learnedUncal?.cost, 7_000);

    const sMismatch = createSession("img-learn-mismatch");
    sMismatch.metadata.lastModel = model;
    sMismatch.stats.calibratedEstimate = 1.5;
    sMismatch.stats.calibratedEstimateOrigin = origin;
    sMismatch.stats.calibratedEstimateModel = "gemini-4-neon-xhigh";
    sMismatch.stats.calibratedEstimateProvenance = CALIBRATION_PROVENANCE_TEXT_ONLY;
    await withCacheCapture(sMismatch, async () => {
        noteForwardedImageFacts(sMismatch, { nImages: 1, textSide: 10_000, host, fp: "pixels:0" });
        settleUsageReport(sMismatch, { total: 17_000, reportedCached: 0, output: 10, protocol: "google", upstream: origin, model });
    });
    const learnedMismatch = (sMismatch.metadata.learnedImageCosts as Record<string, { cost: number }>)[`${host}::gemini-4`];
    assert.equal(learnedMismatch?.cost, 7_000);
});

test("noteUpstreamErrorForTtl suppresses false cold TTL sample on failover turn and clears afterwards", () => {
    _resetTtlCalibrationForTest();
    try {
        const upstream = "https://daily-cloudcode-pa.googleapis.com";
        const model = "gemini-4-hydrogen-xhigh";
        const s = createSession("ttl-503-suppress");
        s.metadata.lastModel = model;
        const tail = {
            systemInstruction: { parts: [{ text: "sys ".repeat(300) }] },
            generationConfig: { maxOutputTokens: 4096 },
        };
        const body1 = JSON.stringify({ ...tail, contents: [{ role: "user", parts: [{ text: "p1 ".repeat(1000) }] }] });
        const body2 = JSON.stringify({
            ...tail,
            contents: [
                { role: "user", parts: [{ text: "p1 ".repeat(1000) }] },
                { role: "model", parts: [{ text: "ok" }] },
                { role: "user", parts: [{ text: "retry after 503" }] },
            ],
        });
        const body3 = JSON.stringify({
            ...tail,
            contents: [
                { role: "user", parts: [{ text: "p1 ".repeat(1000) }] },
                { role: "model", parts: [{ text: "ok" }] },
                { role: "user", parts: [{ text: "retry after 503" }] },
                { role: "model", parts: [{ text: "ok2" }] },
                { role: "user", parts: [{ text: "genuine 7m cold turn" }] },
            ],
        });

        const realNow = Date.now;
        let nowMs = 1_700_500_000_000;
        Date.now = () => nowMs;
        try {
            noteForwardedBody(s, body1, 1);
            settleUsageReport(s, { total: 50_000, reportedCached: 48_000, output: 50, protocol: "google", upstream, model });

            nowMs += 79_000;
            noteUpstreamErrorForTtl(s);
            noteForwardedBody(s, body2, 3);
            settleUsageReport(s, { total: 52_000, reportedCached: 0, output: 50, protocol: "google", upstream, model });
            assert.equal(getTtlStatus(upstream, model).coldSamples, 0, "cold failover after 503 must not poison TTL calibration");
            assert.equal(s.transient?.upstreamErrorSinceLastSettle, undefined, "flag must clear once measurable turn settles");

            nowMs += 420_000;
            noteForwardedBody(s, body3, 5);
            settleUsageReport(s, { total: 54_000, reportedCached: 0, output: 50, protocol: "google", upstream, model });
            assert.equal(getTtlStatus(upstream, model).coldSamples, 1, "subsequent clean cold miss must still record");

            nowMs += 45_000;
            noteUpstreamErrorForTtl(s);
            noteForwardedBody(s, body3, 5);
            settleUsageReport(s, { total: 54_000, reportedCached: 50_000, output: 50, protocol: "google", upstream, model });
            assert.equal(getTtlStatus(upstream, model).warmSamples, 1, "warm recovery after 503 still proves cache survival");
        } finally {
            Date.now = realNow;
        }
    } finally {
        _resetTtlCalibrationForTest();
    }
});

test("TTL computeInterval resists mid-window cold outlier collapse and cleans legacy ttl-calibration/v1", async () => {
    _resetTtlCalibrationForTest();
    const dir = mkdtempSync(path.join(tmpdir(), "bili-ttl-v1-"));
    const sessDir = path.join(dir, "sessions");
    mkdirSync(sessDir, { recursive: true });
    let store: SessionStore | null = null;
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    try {
        const origin = "https://daily-cloudcode-pa.googleapis.com";
        const model = "gemini-4-hydrogen-xhigh";
        let ts = 1_700_600_000_000;

        for (const sec of [40, 50, 60, 70, 80, 90, 100, 110, 115, 120, 125, 130, 135, 138, 188]) {
            recordTtlObservation({ upstream: origin, model, gapMs: sec * 1_000, outcome: "warm", ts: (ts += 1_000) });
        }
        for (const sec of [79, 175, 198, 210, 318, 344, 362, 586]) {
            recordTtlObservation({ upstream: origin, model, gapMs: sec * 1_000, outcome: "cold", ts: (ts += 1_000) });
        }

        const st = getTtlStatus(origin, model);
        assert.equal(st.source, "calibrated");
        assert.equal(st.confidence, "high");
        assert.equal(st.lowerBoundSec, 138);
        assert.equal(st.upperBoundSec, 198);
        assert.equal(st.effectiveTtlSec, 300);
        assert.equal(getEffectiveTtlThresholdMs(origin, model), 300_000);

        const noisy = "gemini-4-noisy-xhigh";
        for (const min of [5, 15, 25]) {
            recordTtlObservation({ upstream: origin, model: noisy, gapMs: min * 60_000, outcome: "warm", ts: (ts += 1_000) });
        }
        for (const min of [2, 4, 6, 35, 38]) {
            recordTtlObservation({ upstream: origin, model: noisy, gapMs: min * 60_000, outcome: "cold", ts: (ts += 1_000) });
        }
        const noisyStatus = getTtlStatus(origin, noisy);
        assert.equal(noisyStatus.source, "lower-bound");
        assert.equal(noisyStatus.confidence, "low");
        assert.equal(getEffectiveTtlThresholdMs(origin, noisy), 600_000);
        assert.equal(getConfirmedColdThresholdMs(origin, noisy), null);

        _resetTtlCalibrationForTest();
        process.env.BILI_STORAGE_UNIFIED = "full";
        store = new SessionStore({ dir: sessDir, debounceMs: 0, enabled: true });
        _setStoreForTest(store);
        await store.setKvAsync("ttl-calibration", "v1", { version: 1, buckets: { stale: [] } });
        await store.setKvAsync("ttl-calibration", "v2", {
            version: 2,
            buckets: {
                [`${origin}|gemini-4-hydrogen`]: [
                    { gapMs: 120_000, outcome: "warm", ts },
                    { gapMs: 138_000, outcome: "warm", ts: ts + 1 },
                    { gapMs: 188_000, outcome: "warm", ts: ts + 2 },
                    { gapMs: 240_000, outcome: "cold", ts: ts + 3 },
                    { gapMs: 360_000, outcome: "cold", ts: ts + 4 },
                ],
            },
        });

        await hydrateTtlCalibration();
        assert.equal(await store.getKvAsync("ttl-calibration", "v1"), undefined, "legacy v1 row should be cleaned on hydrate");
        assert.ok(await store.getKvAsync("ttl-calibration", "v2"), "v2 row must remain intact");
        assert.equal(getTtlStatus(origin, model).source, "calibrated");
    } finally {
        _resetTtlCalibrationForTest();
        _resetStoreForTest();
        store?.closeQuietly();
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        rmrf(dir);
    }
});

test("formatStability distinguishes expected fold/switch mid divergences from unexplained seams", () => {
    const makeLine = (seq: number, extra: Record<string, unknown> = {}) => ({
        seq,
        at: 1_700_000_000_000 + seq * 1_000,
        input: 50_000,
        cached: 10_000,
        output: 100,
        hitPct: 20,
        missed: 40_000,
        nc: 0,
        cr: 0,
        tr: 40_000,
        foldSeq: null,
        be: 0,
        bs: "mid",
        ...extra,
    });

    const expectedOnly = createSession("stability-expected-mid");
    const expectedLed = getCacheLedger(expectedOnly);
    expectedLed.lines.push(
        makeLine(1, { sw: 1, cause: "model" }) as never,
        makeLine(2, { foldSeq: 1 }) as never,
    );
    const expectedText = handleAcpCache(expectedOnly).text;
    assert.equal(expectedText.includes("⚠"), false, `expected-only mid divergences must not emit warning: ${expectedText}`);
    assert.equal(expectedText.includes("real prefix rewrites"), false);
    assert.ok(expectedText.includes("all expected from recorded fold/switch/prune events (0 unexplained seams)"));

    const unexplainedOnly = createSession("stability-unexplained-mid");
    const unexplainedLed = getCacheLedger(unexplainedOnly);
    unexplainedLed.lines.push(makeLine(1) as never);
    const unexplainedText = handleAcpCache(unexplainedOnly).text;
    assert.ok(unexplainedText.includes("⚠ 1 mid-history divergence(s) — real prefix rewrites; inspect the seam events above"));

    const mixed = createSession("stability-mixed-mid");
    const mixedLed = getCacheLedger(mixed);
    mixedLed.lines.push(
        makeLine(1, { foldSeq: 1 }) as never,
        makeLine(2) as never,
    );
    const mixedText = handleAcpCache(mixed).text;
    assert.ok(mixedText.includes("⚠ 2 mid-history divergence(s) (1 expected from fold/switch/prune, 1 unexplained — inspect the seam events above)"));
});
