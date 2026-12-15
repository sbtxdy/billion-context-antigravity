import assert from "node:assert/strict";
import { test } from "node:test";
import {
    createRunawayGuard,
    wrapStreamWithRunawayGuard,
    type RunawayVerdict,
} from "../src/runaway-guard.ts";
import {
    composeStreamFilters,
    createBiliArtifactFilter,
    createMarkerLineFilter,
    createTagEchoFilter,
    stripAcpTags,
    stripMarkerLines,
    type TagEchoFilter,
} from "../src/loop/tag-echo-filter.ts";
import { isSideRequest, isStructuredOutputCall } from "../src/server/side-request.ts";
import {
    MAX_EMERGENCY_LATCHED_NUDGES,
    MAX_HIGH_PRESSURE_BONUS_SLOTS,
    MAX_LATCHED_NUDGES,
    canLatchNudge,
    commitLatchedNudge,
    effectiveNudgeLatchCap,
    readLatchedNudges,
} from "../src/nudge-latch.ts";
import {
    IN_TURN_MAX_INLINE_RETRIEVE_TOKENS,
    IN_TURN_PER_REF_RETRIEVE_LIMIT,
    createRoundRetrieveTracking,
    createTurnRetrieveBudgetState,
    evaluateInTurnRetrieveOrSearchGate,
    finishRetrieveRound,
    recordExecutedProxyToolOutcome,
} from "../src/loop/retrieve-guard.ts";
import { toolOk } from "../src/proxy-tool-result.ts";

const enc = new TextEncoder();

async function collectStream(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
    const r = stream.getReader();
    const parts: Uint8Array[] = [];
    for (;;) {
        const { done, value } = await r.read();
        if (done) break;
        parts.push(value);
    }
    return Buffer.concat(parts);
}

function streamFromChunks(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
        start(c) {
            for (const p of chunks) c.enqueue(p);
            c.close();
        },
    });
}

function runFilterSplits(factory: () => TagEchoFilter, input: string, chunkSize: number): string {
    const f = factory();
    let out = "";
    for (let i = 0; i < input.length; i += chunkSize) {
        out += f.push(input.slice(i, i + chunkSize));
    }
    out += f.flush();
    return out;
}

// ─── 1. runaway-guard.ts ─────────────────────────────────────────────────────

test("runaway-guard: structured SSE/NDJSON/JSON functionCall.args XML/ACP does not false-trip, while parts[].text does", async () => {
    const xmlFlood = Array.from(
        { length: 360 },
        () => '<antml:invoke name="write"><antml:parameter name="k">v</antml:parameter></antml:invoke>',
    ).join("");
    const acpFlood = Array.from(
        { length: 60 },
        (_, i) => `<acp tokens="0" type="text">m${String(2040 + i).padStart(5, "0")}</acp>`,
    ).join("\n");

    // A) v1internal SSE functionCall.args (split in 13-byte chunks) -> must NOT trip
    {
        const sse =
            `data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "write_file", args: { content: xmlFlood } } }] } }] } })}\n\n` +
            `data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "write_file", args: { content: acpFlood } } }] } }] } })}\n\n`;
        const full = enc.encode(sse);
        const chunks: Uint8Array[] = [];
        for (let i = 0; i < full.length; i += 13) chunks.push(full.subarray(i, i + 13));
        const verdicts: RunawayVerdict[] = [];
        const out = await collectStream(wrapStreamWithRunawayGuard(streamFromChunks(chunks), (v) => verdicts.push(v)));
        assert.deepEqual(verdicts, [], "functionCall.args containing XML/ACP must not trip");
        assert.deepEqual(out, Buffer.from(full), "byte-exact passthrough");
    }

    // B) Single-shot JSON response with functionCall.args XML -> must NOT trip
    {
        const single = JSON.stringify({
            candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "write_file", args: { text: xmlFlood } } }] } }],
        });
        const full = enc.encode(single);
        const verdicts: RunawayVerdict[] = [];
        const out = await collectStream(wrapStreamWithRunawayGuard(streamFromChunks([full]), (v) => verdicts.push(v)));
        assert.deepEqual(verdicts, []);
        assert.deepEqual(out, Buffer.from(full));
    }

    // C) Same tool-XML flood in visible parts[].text across SSE frames -> MUST trip as tool-xml-flood
    {
        const sse =
            `data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: xmlFlood }] } }] } })}\n\n` +
            `data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "TAIL_AFTER_XML_TRIP" }] } }] } })}\n\n`;
        const verdicts: RunawayVerdict[] = [];
        const out = await collectStream(
            wrapStreamWithRunawayGuard(streamFromChunks([enc.encode(sse)]), (v) => verdicts.push(v)),
        );
        assert.equal(verdicts.length, 1);
        assert.equal(verdicts[0]?.reason, "tool-xml-flood");
        assert.equal(out.toString("utf8").includes("TAIL_AFTER_XML_TRIP"), false);
    }

    // D) Raw non-JSON text stream fallback -> MUST still trip on tool-xml-flood
    {
        const verdicts: RunawayVerdict[] = [];
        const rawParts = [enc.encode(xmlFlood), enc.encode("RAW_TAIL_NEVER_FORWARDED")];
        const out = await collectStream(
            wrapStreamWithRunawayGuard(streamFromChunks(rawParts), (v) => verdicts.push(v)),
        );
        assert.equal(verdicts.length, 1);
        assert.equal(verdicts[0]?.reason, "tool-xml-flood");
        assert.equal(out.toString("utf8").includes("RAW_TAIL_NEVER_FORWARDED"), false);
    }
});

test("runaway-guard: relaxed whitespace/separator threshold scales with base * 7.5 (>= 1500) and Google thought: true uses 2000 threshold without contaminating visible runs", async () => {
    // Base = 300 -> relaxed = max(300 * 7.5 = 2250, 1500) = 2250
    const saved = process.env.BILI_GUARDRAIL_TEXT_RUN_THRESHOLD;
    process.env.BILI_GUARDRAIL_TEXT_RUN_THRESHOLD = "300";
    try {
        const g = createRunawayGuard();
        assert.equal(g.feedText("-".repeat(2249)).tripped, false);
        const v = g.feedText("-");
        assert.equal(v.tripped, true);
        assert.equal(v.reason, "text-run");
        assert.equal(v.detail?.textRunChar, "-");
    } finally {
        if (saved === undefined) delete process.env.BILI_GUARDRAIL_TEXT_RUN_THRESHOLD;
        else process.env.BILI_GUARDRAIL_TEXT_RUN_THRESHOLD = saved;
    }

    // Google part.thought === true: 600 'x' does NOT trip, and does not combine with 199 visible 'x'
    {
        const frames = [
            `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ thought: true, text: "x".repeat(600) }] } }] })}\n\n`,
            `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "x".repeat(199) }] } }] })}\n\n`,
        ];
        const verdicts: RunawayVerdict[] = [];
        const out = await collectStream(
            wrapStreamWithRunawayGuard(streamFromChunks(frames.map((f) => enc.encode(f))), (v) => verdicts.push(v)),
        );
        assert.deepEqual(verdicts, [], "thought:true 600-run + visible 199-run must not trip");
        assert.equal(out.toString("utf8"), frames.join(""));
    }

    // Google part.thought === true: 2000 'x' trips as text-run
    {
        const frames = [
            `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ thought: true, text: "x".repeat(1200) }] } }] })}\n\n`,
            `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ thought: true, text: "x".repeat(800) }] } }] })}\n\n`,
            `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "THOUGHT_TAIL" }] } }] })}\n\n`,
        ];
        const verdicts: RunawayVerdict[] = [];
        const out = await collectStream(
            wrapStreamWithRunawayGuard(streamFromChunks(frames.map((f) => enc.encode(f))), (v) => verdicts.push(v)),
        );
        assert.equal(verdicts.length, 1);
        assert.equal(verdicts[0]?.reason, "text-run");
        assert.equal(out.toString("utf8").includes("THOUGHT_TAIL"), false);
    }
});

// ─── 2. tag-echo-filter.ts ───────────────────────────────────────────────────

test("tag-echo-filter: Markdown code fences (``` and ~~~) protect summary headers, marker lines, and <acp> examples in whole-text and streaming modes", () => {
    const sampleBacktick = [
        "Here is an example from the proxy source:",
        "```markdown",
        "[Compressed conversation section]",
        "[bili] context summary after compaction:",
        "\u{1F4E6} [ACP] Compressed m00001\u2013m00010 \u2192 1 block(s), ~5K tokens saved.",
        '<acp tokens="12" type="text">m00001</acp>',
        "```",
        "And this explanation after the fence must survive verbatim.",
    ].join("\n");

    const sampleTilde = [
        "Another example with tildes:",
        "~~~text",
        "[Compressed conversation section]",
        "\u{1F4E6} [ACP] Compressed m00020\u2013m00030 \u2192 1 block(s)",
        '<acp tokens="3">m00020</acp>',
        "~~~",
        "Trailing prose survives too.",
    ].join("\n");

    for (const sample of [sampleBacktick, sampleTilde]) {
        assert.equal(stripAcpTags(sample), sample, "stripAcpTags must preserve fenced examples and trailing prose");
        assert.equal(stripMarkerLines(sample), sample, "stripMarkerLines must preserve fenced marker lines");

        const mkPipeline = () =>
            composeStreamFilters(
                composeStreamFilters(createTagEchoFilter(), createMarkerLineFilter()),
                createBiliArtifactFilter(),
            );
        for (const chunkSize of [sample.length, 1, 2, 3, 7, 19]) {
            assert.equal(
                runFilterSplits(mkPipeline, sample, chunkSize),
                sample,
                `composed streaming pipeline (chunk=${chunkSize}) must preserve fenced block and trailing prose`,
            );
        }
    }

    // Outside-fence artifacts BEFORE and AFTER a fence still strip cleanly, while fenced content stays intact
    const mixed = [
        'Before <acp tokens="1" type="text">m00001</acp> ok.',
        "\u{1F4E6} [ACP] Forged before fence",
        "```ts",
        'const tag = \'<acp tokens="2" type="text">m00002</acp>\';',
        "[Compressed conversation section]",
        "\u{1F4E6} [ACP] Example inside fence",
        "```",
        'After <acp tokens="3" type="text">m00003</acp> ok.',
        "\u{1F4E6} [ACP] Forged after fence",
        "Final line.",
    ].join("\n");
    const expectedMixed = [
        "Before  ok.",
        "```ts",
        'const tag = \'<acp tokens="2" type="text">m00002</acp>\';',
        "[Compressed conversation section]",
        "\u{1F4E6} [ACP] Example inside fence",
        "```",
        "After  ok.",
        "Final line.",
    ].join("\n");
    assert.equal(stripAcpTags(mixed), expectedMixed);
    assert.equal(stripAcpTags(stripAcpTags(mixed)), expectedMixed, "idempotent with fences");

    const mkPipeline = () =>
        composeStreamFilters(
            composeStreamFilters(createTagEchoFilter(), createMarkerLineFilter()),
            createBiliArtifactFilter(),
        );
    for (const chunkSize of [mixed.length, 1, 2, 3, 5, 11]) {
        assert.equal(
            runFilterSplits(mkPipeline, mixed, chunkSize),
            expectedMixed,
            `mixed fenced/unfenced streaming must be chunk-split deterministic (chunk=${chunkSize})`,
        );
    }

    // Inline backtick span (```foo```) is NOT a CommonMark opening fence
    const inlineTicks = '```inline```\n<acp tokens="1" type="text">m00001</acp>\nkeep';
    assert.equal(stripAcpTags(inlineTicks), "```inline```\n\nkeep");
    assert.equal(runFilterSplits(() => createTagEchoFilter(), inlineTicks, 2), "```inline```\n\nkeep");

    // Re-entrancy safety of hoisted global regexes when onDrop invokes stripAcpTags
    const reentrantInput = '<acp tokens="1">m00001</acp> mid m00002</ap tail m00003</cp end';
    const reentrantFilter = createTagEchoFilter((snippet) => {
        stripAcpTags(`${snippet} m00099</ap`);
    });
    const reentrantOut = reentrantFilter.push(reentrantInput) + reentrantFilter.flush();
    assert.equal(reentrantOut, " mid  tail  end");
});

// ─── 3. side-request.ts ──────────────────────────────────────────────────────

test("side-request: isStructuredOutputCall recognizes Google generationConfig.responseMimeType / response_mime_type / body.request.generationConfig with tools veto", () => {
    // Google v1beta camelCase & snake_case
    assert.equal(
        isStructuredOutputCall({
            contents: [{ role: "user", parts: [{ text: "extract JSON" }] }],
            generationConfig: { responseMimeType: "application/json" },
        }),
        true,
    );
    assert.equal(
        isStructuredOutputCall({
            contents: [{ role: "user", parts: [{ text: "extract JSON" }] }],
            generationConfig: { response_mime_type: "application/json" },
        }),
        true,
    );
    assert.equal(
        isStructuredOutputCall({
            contents: [{ role: "user", parts: [{ text: "extract JSON" }] }],
            generation_config: { response_mime_type: "Application/JSON" },
        }),
        true,
    );

    // Google v1internal nested body.request.generationConfig
    const v1internalJson = {
        project: "proj",
        model: "gemini-4-argon-high",
        request: {
            contents: [{ role: "user", parts: [{ text: "extract" }] }],
            generationConfig: { responseMimeType: "application/json", maxOutputTokens: 8192 },
        },
    };
    assert.equal(isStructuredOutputCall(v1internalJson), true);
    assert.equal(isSideRequest(v1internalJson), true);

    assert.equal(
        isStructuredOutputCall({
            project: "proj",
            request: {
                contents: [{ role: "user", parts: [{ text: "extract" }] }],
                generationConfig: { response_mime_type: "application/json" },
            },
        }),
        true,
    );

    // Non-JSON mimeType -> false
    assert.equal(
        isStructuredOutputCall({
            request: {
                contents: [{ role: "user", parts: [{ text: "hi" }] }],
                generationConfig: { responseMimeType: "text/plain" },
            },
        }),
        false,
    );

    // Tools veto on both top-level and body.request.tools
    assert.equal(
        isStructuredOutputCall({
            contents: [{ role: "user", parts: [{ text: "hi" }] }],
            tools: [{ functionDeclarations: [{ name: "read_file" }] }],
            generationConfig: { responseMimeType: "application/json" },
        }),
        false,
    );
    assert.equal(
        isStructuredOutputCall({
            project: "proj",
            request: {
                contents: [{ role: "user", parts: [{ text: "hi" }] }],
                tools: [{ functionDeclarations: [{ name: "read_file" }] }],
                generationConfig: { responseMimeType: "application/json" },
            },
        }),
        false,
    );
    assert.equal(
        isSideRequest({
            project: "proj",
            request: {
                contents: [{ role: "user", parts: [{ text: "hi" }] }],
                tools: [{ functionDeclarations: [{ name: "read_file" }] }],
                generationConfig: { responseMimeType: "application/json" },
            },
        }),
        false,
    );
});

// ─── 4. nudge-latch.ts ───────────────────────────────────────────────────────

test("nudge-latch: preserves MAX_LATCHED_NUDGES=8 & MAX_EMERGENCY_LATCHED_NUDGES=4 while adding highPressure +2 bonus slots (cap 10)", () => {
    assert.equal(MAX_LATCHED_NUDGES, 8);
    assert.equal(MAX_HIGH_PRESSURE_BONUS_SLOTS, 2);
    assert.equal(MAX_EMERGENCY_LATCHED_NUDGES, 4);
    assert.equal(effectiveNudgeLatchCap(), 8);
    assert.equal(effectiveNudgeLatchCap({ highPressure: true }), 10);
    assert.equal(effectiveNudgeLatchCap({ emergency: true }), 12);
    assert.equal(effectiveNudgeLatchCap({ emergency: true, highPressure: true }), 12);

    const meta: Record<string, unknown> = {};
    for (let i = 0; i < MAX_LATCHED_NUDGES; i++) {
        assert.equal(canLatchNudge(meta), true);
        assert.equal(commitLatchedNudge(meta, { anchorId: `u_${i}`, text: `routine-${i}` }, 1000 + i), true);
    }
    // Routine cap full at 8
    assert.equal(canLatchNudge(meta), false);
    assert.equal(commitLatchedNudge(meta, { anchorId: "u_r_extra", text: "nope" }, 2000), false);

    // High-pressure grants +2 bonus slots (slots 9 and 10)
    assert.equal(canLatchNudge(meta, undefined, undefined, { highPressure: true }), true);
    assert.equal(
        commitLatchedNudge(meta, { anchorId: "u_hp_0", text: "hp-0", highPressure: true }, 2001),
        true,
    );
    assert.equal(canLatchNudge(meta, undefined, undefined, { highPressure: true }), true);
    assert.equal(
        commitLatchedNudge(meta, { anchorId: "u_hp_1", text: "hp-1" }, 2002, { highPressure: true }),
        true,
    );
    assert.equal(readLatchedNudges(meta).length, 10);

    // High-pressure cap full at 10 (no eviction of slot 0; idempotency still holds)
    assert.equal(canLatchNudge(meta, undefined, undefined, { highPressure: true }), false);
    assert.equal(canLatchNudge(meta, "u_hp_0", "hp-0", { highPressure: true }), true, "existing entry stays idempotent at cap");
    assert.equal(
        commitLatchedNudge(meta, { anchorId: "u_hp_2", text: "hp-2", highPressure: true }, 2003),
        false,
    );
    assert.equal(readLatchedNudges(meta)[0]?.anchorId, "u_0", "oldest latched entry never evicted");

    // Emergency still gets slots 11 and 12, then stops at 12
    assert.equal(canLatchNudge(meta, undefined, undefined, { emergency: true }), true);
    assert.equal(commitLatchedNudge(meta, { anchorId: "u_em_0", text: "em-0", emergency: true }, 3001), true);
    assert.equal(commitLatchedNudge(meta, { anchorId: "u_em_1", text: "em-1", emergency: true }, 3002), true);
    assert.equal(readLatchedNudges(meta).length, 12);
    assert.equal(canLatchNudge(meta, undefined, undefined, { emergency: true, highPressure: true }), false);
    assert.equal(
        commitLatchedNudge(meta, { anchorId: "u_em_2", text: "em-2", emergency: true, highPressure: true }, 3003),
        false,
    );
});

// ─── 5. retrieve-guard.ts ────────────────────────────────────────────────────

test("retrieve-guard: per-ref limit is 5 and in-turn inline token budget (default 32_000) pauses excessive inline paging without blocking 5 normal slices", () => {
    assert.equal(IN_TURN_PER_REF_RETRIEVE_LIMIT, 5);
    assert.equal(IN_TURN_MAX_INLINE_RETRIEVE_TOKENS, 32_000);

    // A) 5 normal small slices of one ref succeed; 6th pauses with 5x message
    {
        const state = createTurnRetrieveBudgetState();
        const roundState = createRoundRetrieveTracking();
        const logs: string[] = [];
        for (let i = 1; i <= 5; i++) {
            const gated = evaluateInTurnRetrieveOrSearchGate({
                state,
                roundState,
                round: 1,
                toolName: "acp_retrieve",
                isRetrieveCall: true,
                isSearchCall: false,
                rawRetrieveRef: "m00042",
                loopContextLimit: 200_000,
                currentLoopTokens: 50_000,
                log: (m) => logs.push(m),
            });
            assert.equal(gated, undefined, `slice ${i} of 5 must be allowed`);
            recordExecutedProxyToolOutcome({
                state,
                roundState,
                toolName: "acp_retrieve",
                argumentsText: JSON.stringify({ ref: "m00042", lineStart: i * 10, lineEnd: i * 10 + 9 }),
                isRetrieveCall: true,
                isSearchCall: false,
                rawRetrieveRef: "m00042",
                result: toolOk(`[acp-retrieved #m00042]\n${"slice line ".repeat(40)}`),
                calFactor: 1,
                resultIndex: i - 1,
            });
        }
        const sixth = evaluateInTurnRetrieveOrSearchGate({
            state,
            roundState,
            round: 1,
            toolName: "acp_retrieve",
            isRetrieveCall: true,
            isSearchCall: false,
            rawRetrieveRef: "m00042",
            loopContextLimit: 200_000,
            currentLoopTokens: 50_000,
            log: (m) => logs.push(m),
        });
        assert.ok(sixth && sixth.text.includes("already retrieved 5× in this turn"));
    }

    // B) Reaching default 32_000 inline tokens pauses next retrieve even when hits < 8 and per-ref < 5
    {
        const state = createTurnRetrieveBudgetState();
        const roundState = createRoundRetrieveTracking();
        const logs: string[] = [];
        const proxyResults: Array<{ name: string; result: string }> = [];
        // Two large inline chunks: ~17_000 tok each -> ~34_000 tok >= 32_000
        const bigPayload = "A".repeat(68_000);
        for (let i = 1; i <= 2; i++) {
            const ref = `m0010${i}`;
            const gated = evaluateInTurnRetrieveOrSearchGate({
                state,
                roundState,
                round: 1,
                toolName: "acp_retrieve",
                isRetrieveCall: true,
                isSearchCall: false,
                rawRetrieveRef: ref,
                loopContextLimit: 1_000_000,
                currentLoopTokens: 100_000,
                log: (m) => logs.push(m),
            });
            assert.equal(gated, undefined, `chunk ${i} before crossing cap must run`);
            const res = toolOk(`[acp-retrieved #${ref}]\n${bigPayload}`);
            proxyResults.push({ name: "acp_retrieve", result: res.text });
            recordExecutedProxyToolOutcome({
                state,
                roundState,
                toolName: "acp_retrieve",
                argumentsText: JSON.stringify({ ref }),
                isRetrieveCall: true,
                isSearchCall: false,
                rawRetrieveRef: ref,
                result: res,
                calFactor: 1,
                resultIndex: proxyResults.length - 1,
            });
        }
        // finishRetrieveRound proactively attaches inline-token budget warning
        finishRetrieveRound(state, roundState, proxyResults, 0);
        assert.ok(
            proxyResults[1]!.result.includes("BUDGET REACHED") && proxyResults[1]!.result.includes("inline tok"),
            "finishRetrieveRound must warn once inline token budget is reached",
        );

        // Next retrieve call is PAUSED by inline token budget
        const nextRound = createRoundRetrieveTracking();
        const paused = evaluateInTurnRetrieveOrSearchGate({
            state,
            roundState: nextRound,
            round: 2,
            toolName: "acp_retrieve",
            isRetrieveCall: true,
            isSearchCall: false,
            rawRetrieveRef: "m00103",
            loopContextLimit: 1_000_000,
            currentLoopTokens: 100_000,
            log: (m) => logs.push(m),
        });
        assert.ok(paused && paused.text.includes("acp_retrieve PAUSED: reached ~") && paused.text.includes("/32000 inline retrieval tokens"));
        assert.ok(logs.some((l) => l.includes("in-turn inline token budget")));

        // Custom maxInlineTokens override works too
        const tinyState = createTurnRetrieveBudgetState();
        const tinyRound = createRoundRetrieveTracking();
        recordExecutedProxyToolOutcome({
            state: tinyState,
            roundState: tinyRound,
            toolName: "acp_retrieve",
            argumentsText: '{"ref":"m00201"}',
            isRetrieveCall: true,
            isSearchCall: false,
            rawRetrieveRef: "m00201",
            result: toolOk("X".repeat(4000)), // ~1000 tok
            calFactor: 1,
            resultIndex: 0,
        });
        const customPaused = evaluateInTurnRetrieveOrSearchGate({
            state: tinyState,
            roundState: tinyRound,
            round: 1,
            toolName: "acp_retrieve",
            isRetrieveCall: true,
            isSearchCall: false,
            rawRetrieveRef: "m00202",
            loopContextLimit: 1_000_000,
            currentLoopTokens: 50_000,
            maxInlineTokens: 500,
            log: () => {},
        });
        assert.ok(customPaused && customPaused.text.includes("/500 inline retrieval tokens"));
    }
});
