import assert from "node:assert/strict";
import { test } from "node:test";
import { extractVisibleStreamTextForEchoCheck } from "../src/server/relay.ts";

test("extractVisibleStreamTextForEchoCheck ignores signed Google thought parts and detects visible echoes", () => {
    const thoughtOnlyChunk =
        "data: " +
        JSON.stringify({
            response: {
                candidates: [
                    {
                        content: {
                            role: "model",
                            parts: [
                                {
                                    text: 'Remember <acp tokens="12" type="text">m00001</acp> and <tool_call><name>read</name></tool_call>',
                                    thought: true,
                                    thoughtSignature: "sig_abc123",
                                },
                            ],
                        },
                    },
                ],
            },
        }) +
        "\n\n";

    const visibleThought = extractVisibleStreamTextForEchoCheck(thoughtOnlyChunk, "google");
    assert.equal(visibleThought, "", "thought: true part must be excluded from tag-echo warn check");

    const visibleTagChunk =
        "data: " +
        JSON.stringify({
            candidates: [
                {
                    content: {
                        role: "model",
                        parts: [
                            { text: "ignoring ", thought: true, thoughtSignature: "sig_1" },
                            { text: 'Here is <acp tokens="5" type="text">m00002</acp> leaked' },
                        ],
                    },
                },
            ],
        }) +
        "\n\n";

    const visibleText = extractVisibleStreamTextForEchoCheck(visibleTagChunk, "google");
    assert.ok(visibleText.includes("<acp "), "visible non-thought text must be inspected");
    assert.ok(!visibleText.includes("ignoring "), "thought part text must still be excluded");

    const anthropicRaw = 'data: {"delta":{"text":"<acp tokens=\\"1\\">m00001</acp>"}}\n\n';
    assert.equal(extractVisibleStreamTextForEchoCheck(anthropicRaw, "anthropic"), anthropicRaw);
});
