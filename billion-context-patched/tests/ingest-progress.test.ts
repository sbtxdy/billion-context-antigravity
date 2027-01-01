import assert from "node:assert/strict";
import test from "node:test";
import { detectErrorToolResult } from "acp-kernel";
import { coreToGoogle, googleToCore, type BiliMessage } from "acp-kernel/wire";
import { applyLiveZoneIngestClean } from "../src/ingest-clean.ts";

const config = { enabled: true, redactSecrets: true };
const progress = Array.from({ length: 80 }, (_, i) => "progress: compiling step " + i + " of 80").join("\r");
const diagnostic = "src/main.ts(14,7): error TS2322: Type number is not assignable to type string.";

test("Google command progress keeps diagnostics, other CR frames and redaction on the wire and replay", () => {
    const fakeKey = "AKIA" + "IOSFODNN7EXAMPLE";
    const frames = [
        progress, "\x1b[31m" + diagnostic + "\x1b[0m", "  at build (src/build.ts:7)",
        "progress 50%: retry delayed", "key=" + fakeKey, "progress 90%", "progress 100%",
    ];
    for (const ending of ["", "Command exited with code 1.\n"]) {
        const output = frames.join("\r") + "\r\r\n" + ending;
        const { msgs } = googleToCore({ contents: [
            { role: "model", parts: [{ functionCall: { name: "run_command", args: { CommandLine: "npm run build" } } }] },
            { role: "user", parts: [{ functionResponse: { name: "run_command", response: { output } } }] },
        ] });
        const first = applyLiveZoneIngestClean(msgs, { config });
        const wire = coreToGoogle(first.messages).flatMap((m) => m.parts).find((p) => p.functionResponse);
        const text = first.messages.find((m) => m.role === "tool")!.text!;
        assert.deepEqual(wire?.functionResponse?.response, { output: text });
        assert.ok(text.includes(diagnostic + "\n  at build (src/build.ts:7)\nprogress 50%: retry delayed\n"));
        assert.equal(detectErrorToolResult(text, "run_command").isError, true);
        assert.ok(text.endsWith("progress 100%\n" + ending));
        assert.ok(!text.includes("progress 90%") && !text.includes("step 1 of 80"));
        assert.equal(first.redactedCount, 1);
        assert.ok(!JSON.stringify(first).includes(fakeKey));
        const replay = applyLiveZoneIngestClean(msgs, { config: { enabled: true }, ledger: first.ledger });
        assert.deepEqual(replay.messages, first.messages);
    }
});

test("CR folding respects stage boundaries and replays both old and new large-output recipes", () => {
    const padding = "\n" + "unchanged output ".repeat(260);
    const text = progress + "\r" + diagnostic + "\rprogress 80%\rprogress 10%\rprogress 20%\rloading 30%" + padding;
    const msg: BiliMessage = { id: "cr", role: "tool", contentType: "tool-result", toolName: "run_command", text };
    const oldRecipe = JSON.stringify({
        __acpIngestCleanRecleanV1: "plain", noiseClean: true, redactSecrets: true, minChars: 1200,
        maxConsecutiveBlankLines: 2, repeatLineThreshold: 4, minSavedChars: 128, minSavedRatio: 0.05,
    });
    const old = applyLiveZoneIngestClean([msg], { config, ledger: { seenIds: ["cr"], cleanedById: { cr: oldRecipe } } });
    assert.equal(old.messages[0]!.text, "loading 30%" + padding);
    const first = applyLiveZoneIngestClean([msg], { config });
    const expected = "progress: compiling step 79 of 80\n" + diagnostic + "\nprogress 80%\nprogress 20%\nloading 30%" + padding;
    assert.equal(first.messages[0]!.text, expected);
    // Re-serialize the persisted recipe to force replay without the warm patch.
    const recipe = JSON.stringify(JSON.parse(first.ledger.cleanedById.cr!), null, 2);
    const replay = applyLiveZoneIngestClean([msg], {
        config: { enabled: true, minChars: 999_999 }, ledger: { seenIds: ["cr"], cleanedById: { cr: recipe } },
    });
    assert.equal(replay.messages[0]!.text, expected);
});
