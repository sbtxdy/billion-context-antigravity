import assert from "node:assert/strict";
import type http from "node:http";
import { test } from "node:test";
import { createCore, defaultConfig, resolvePrompts } from "acp-kernel";
import type { BiliMessage, GoogleContent, GooglePart, GoogleRequestBody } from "acp-kernel/wire";
import { applyCompressSettings } from "../src/compress-settings.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import { loadOptions } from "../src/config.ts";
import { planReconciliation, positionalFingerprint } from "../src/fold-reconcile.ts";
import { _resetStoreForTest, _setStoreForTest, SessionStore } from "../src/persist.ts";
import { prepareGoogle } from "../src/server/prepare-google.ts";
import { createSession } from "../src/session.ts";
import { applyRanges } from "../src/stream.ts";

const attachment = (v: string) => ({ fileData: { mimeType: "application/pdf", fileUri: "gs://fixture/" + v + ".pdf" } });

test("only identical result text, call and attachment boundaries permit positional re-anchoring", () => {
    const result = (id: string, texts: string[], call = "cmd", output = "ok"): BiliMessage => ({
        id, role: "tool", contentType: "tool-result", toolName: "run_command", toolCallId: call, text: output,
        rawGoogleParts: [{ functionResponse: { id: call, name: "run_command", response: { output }, parts: texts.map(text => ({ text })) } }],
    });
    const old = result("old", ["ab", "c"]);
    const claims = (next: BiliMessage) => planReconciliation(["old"], { old: { t: "cmd", r: "tool", b: 2 } },
        [next], new Set(["old"]), { ids: ["old"], canon: [positionalFingerprint(old)] }).claims;
    assert.deepEqual(claims(result("new", ["ab", "c"])).get("old"), ["new"]);
    for (const next of [result("new", ["a", "bc"]), result("new", []), result("new", ["ab", "c"], "other"),
        result("new", ["ab", "c"], "cmd", "no")]) assert.equal(claims(next).size, 0);
});

for (const order of ["text first", "PDF first", "tool", "text-only tool", "id-less tool", "multiple results tool"]) {
    test("changed " + order + " attachment is never hidden by the old fold, including on resend", async t => {
        _setStoreForTest(new SessionStore({ enabled: false }));
        t.after(_resetStoreForTest);
        const core = createCore({ countTokens: s => Math.ceil(s.length / 4) });
        const session = createSession("document-change");
        const limit = 512000;
        const opts = loadOptions({});
        const config = applyCompressSettings(defaultConfig(limit), limit, { ccr: { enabled: false } });
        config.compress.minCompressRange = 50;
        config.preserveRecentMessages = 2;
        config.preserveRecentTokens = 200;
        const user = (...parts: GooglePart[]) => ({ role: "user", parts });
        const model = (text: string) => ({ role: "model", parts: [{ text }] });
        const request = (name: string): GoogleContent[] => {
            const prompt = { text: "analyze " + "details ".repeat(230) };
            const pdf = attachment(name);
            const tool = { name: "read_file", ...(order === "id-less tool" ? {} : { id: "call-read" }) };
            const progress = order === "multiple results tool" ? [{ functionResponse: { ...tool, response: { output: "progress" } } }] : [];
            const image = { inlineData: { mimeType: "image/png", data: name === "old" ? "QUFB" : "QkJC" } };
            const payload = order === "text-only tool" ? { text: image.inlineData.data } : image;
            return [
                user({ text: "hello" }), model("hi"),
                ...(order.endsWith("tool") ? [
                    user(prompt),
                    { role: "model", parts: [{ functionCall: { ...tool, args: { path: "chart.png" } } }] },
                    user(...progress, { functionResponse: { ...tool, response: { output: "Showing image/png" }, parts: [payload] } }),
                ] : [order === "text first" ? user(prompt, pdf) : user(pdf, prompt)]),
                model("Issue 1: " + "response ".repeat(200)),
                ...Array.from({ length: 12 }, (_, i) => [user({ text: "review " + i + " more ".repeat(80) }), model("ok " + i)]).flat(),
                user({ text: "next " + name }),
            ];
        };
        const prepare = (name: string) => prepareGoogle({ contents: request(name) }, opts, core, config, resolvePrompts(), {},
            () => {}, session, false, limit, "gemini-4-argon-high", true, false, "http://127.0.0.1:9999", { headers: {} } as http.IncomingMessage);
        const files = (prep: Awaited<ReturnType<typeof prepare>>) => {
            const parts = (prep.parsedBody as GoogleRequestBody).contents.flatMap(c => c.parts);
            if (!order.endsWith("tool")) return parts.filter(p => p.fileData);
            return parts.flatMap(p => p.functionCall?.name === "read_file" ? ["call"] :
                p.functionResponse?.name === "read_file" ? [p.functionResponse.parts?.[0]?.inlineData?.data ?? p.functionResponse.parts?.[0]?.text ?? (p.functionResponse.response as { output?: string } | undefined)?.output] : []);
        };
        const first = await prepare("old");
        const initial = order === "multiple results tool" ? ["call", "progress", "QUFB"] : ["call", "QUFB"];
        assert.deepEqual(files(first), order.endsWith("tool") ? initial : [attachment("old")]);
        const refs = session.state.messageRefs.byRaw;
        const startId = refs[first.originalMessages[2].id];
        const endId = refs[first.originalMessages.find(m => m.text?.startsWith("Issue 1:"))!.id];
        const fold = applyRanges(parseCompressInput({ content: [{
            startId, endId, summary: "The original discussion covered the previous PDF, the initial setup and the baseline.", topic: "Original PDF",
        }] }), { core, config, session, messages: first.processedMessages, compressMessages: first.originalMessages, log: () => {} });
        assert.equal(fold.blocksCreated, 1, fold.text);
        assert.deepEqual(files(await prepare("old")), [], "control: unchanged PDF is folded");
        const expected = order.endsWith("tool") ? ["call", "QkJC"] : [attachment("new")];
        assert.deepEqual(files(await prepare("new")), expected);
        assert.deepEqual(files(await prepare("new")), expected);
    });
}
