import test from "node:test";
import assert from "node:assert/strict";
import {
    DEGENERATE_RETRY_NUDGE,
    degenerateTurnWarning,
    endsWithAnnouncement,
    endsWithDraftClose,
    lastUserSummaryInstruction,
    requestExpectsProseSummary,
} from "../src/degenerate-turn.ts";
import {
    SUBAGENT_PROMPT_PREFIX,
    displaySessionTitle,
    extractAntigravityTaskMessage,
    firstBlockTopicLead,
    isSubagentPrompt,
    stripAntigravityTitleEnvelope,
    subagentPromptTask,
    topicLeadFrom,
} from "../src/session-title.ts";

function makePrng(seedInit: number): () => number {
    let seed = seedInit >>> 0;
    return () => {
        seed = (seed + 0x6d2b79f5) >>> 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

test("PBT: degenerate-turn detectors enforce length cap, code-fence parity, max-output & prose-summary bounds", () => {
    const rng = makePrng(0xde6e1234);
    assert.ok(DEGENERATE_RETRY_NUDGE.length > 20);
    let degenerateHits = 0;
    let draftCloseHits = 0;
    let announceTrueHits = 0;
    let announceBlockedByFence = 0;
    let announceBlockedByLen = 0;
    let proseSummaryTrueHits = 0;

    const verbs = ["Let me", "I'll", "Running", "Testing", "Checking", "Inspecting"];
    const tails = [":", "...", "…"];
    const maxReasons = ["length", "max_tokens", "incomplete", "max_output_tokens"];

    for (let trial = 0; trial < 160; trial++) {
        const hasTool = rng() < 0.25;
        const outChars = rng() < 0.25 ? 10 : 0;
        const maxReason = rng() < 0.4 ? maxReasons[trial % maxReasons.length]! : undefined;
        const reason = maxReason ?? (rng() < 0.85 ? "end_turn" : "tool_use");
        const warn = degenerateTurnWarning({
            reason,
            terminalReason: "end_turn",
            toolCalls: hasTool ? 1 : 0,
            text: { inputChars: outChars > 0 ? outChars : 42, outputChars: outChars, dropCount: outChars === 0 && rng() < 0.5 ? 1 : 0, dropped: outChars === 0 && rng() < 0.5 },
            sawThinking: rng() < 0.5,
            wire: "anthropic",
        });
        const shouldWarn = !hasTool && outChars === 0 && (reason === "end_turn" || maxReason !== undefined);
        assert.equal(warn !== null, shouldWarn, `trial=${trial}: degenerateTurnWarning mismatch`);
        if (warn) degenerateHits++;

        // Draft close tags
        const tag = rng() < 0.5 ? "</Summary>" : "</ANALYSIS>";
        const draftSample = "Handoff prose\n" + tag + " ".repeat(Math.floor(rng() * 4));
        assert.equal(endsWithDraftClose(draftSample), true);
        assert.equal(endsWithDraftClose(draftSample + " extra"), false);
        assert.equal(endsWithDraftClose(""), false);
        draftCloseHits++;

        // Announcement tail invariants
        const verb = verbs[Math.floor(rng() * verbs.length)]!;
        const tail = tails[Math.floor(rng() * tails.length)]!;
        const cleanAnnounce = `${verb} verify the changes${tail}${" ".repeat(Math.floor(rng() * 3))}`;
        assert.equal(endsWithAnnouncement(cleanAnnounce), true, `trial=${trial}: expected announcement`);
        announceTrueHits++;

        const unclosedFence = "```ts\nconst x = 1;\n" + cleanAnnounce;
        assert.equal(endsWithAnnouncement(unclosedFence), false, `trial=${trial}: unclosed code fence must NOT match announcement`);
        announceBlockedByFence++;

        const closedFence = "```ts\nconst x = 1;\n```\n" + cleanAnnounce;
        assert.equal(endsWithAnnouncement(closedFence), true, `trial=${trial}: closed fence before short announcement stays matchable`);

        const overCap = `${verb} ` + "x".repeat(405) + tail;
        assert.equal(endsWithAnnouncement(overCap), false, `trial=${trial}: >400 chars must NOT match announcement`);
        announceBlockedByLen++;

        // Prose summary exemption
        const summaryReq = rng() < 0.5
            ? "Please wrap your summary in <SUMMARY></summary> tags now."
            : "Write an <Analysis> block followed by a <Summary> block without calling tools.";
        assert.equal(requestExpectsProseSummary(summaryReq), true);
        assert.equal(lastUserSummaryInstruction([
            { role: "user", text: "earlier" },
            { role: "assistant", text: "ok" },
            { role: "user", text: summaryReq },
        ]), summaryReq);
        assert.equal(requestExpectsProseSummary("normal question with <summary> tag only"), false);
        proseSummaryTrueHits++;
    }

    assert.ok(degenerateHits >= 40, `expected >=40 degenerate hits, got ${degenerateHits}`);
    assert.equal(draftCloseHits, 160);
    assert.equal(announceTrueHits, 160);
    assert.equal(announceBlockedByFence, 160);
    assert.equal(announceBlockedByLen, 160);
    assert.equal(proseSummaryTrueHits, 160);
});

test("PBT: session-title envelopes, subagent extraction & topicLeadFrom respect hostTitle precedence and clean formatting", () => {
    const rng = makePrng(0x7171e500);
    let envelopeHits = 0;
    let systemNoticeHits = 0;
    let subagentHits = 0;
    let leadClampHits = 0;

    for (let trial = 0; trial < 120; trial++) {
        const task = `Refactor module_${trial}   with  clean\n\ntypes`;
        const ws = " ".repeat(Math.floor(rng() * 3));
        const agEnvelope = `${ws}<USER_REQUEST>\n## ${task}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time=now</ADDITIONAL_METADATA><USER_SETTINGS_CHANGE>m</USER_SETTINGS_CHANGE>`;
        const stripped = stripAntigravityTitleEnvelope(agEnvelope);
        assert.equal(stripped, `Refactor module_${trial} with clean types`, `trial=${trial}: envelope strip mismatch`);
        envelopeHits++;

        // System notice with [Message] content=... extracts task; plain SessionStart yields undefined
        const sysTask = `Fix bug #${trial}`;
        const sysDispatch = `The following is a <SYSTEM_MESSAGE>\n[SessionStart]\n</SYSTEM_MESSAGE>\n<SYSTEM_MESSAGE>\n[Message] from=coord content=### ${sysTask}\n</SYSTEM_MESSAGE>`;
        assert.equal(extractAntigravityTaskMessage(sysDispatch), sysTask);
        assert.equal(extractAntigravityTaskMessage("<SYSTEM_MESSAGE>\n[agyrs startup snapshot]\n</SYSTEM_MESSAGE>"), undefined);
        systemNoticeHits++;

        // Subagent dispatch prompt fallback vs hostTitle override
        const subPrompt = `${SUBAGENT_PROMPT_PREFIX}\nAudit file ${trial}`;
        assert.equal(isSubagentPrompt(subPrompt), true);
        assert.equal(subagentPromptTask(subPrompt), `Audit file ${trial}`);
        assert.equal(displaySessionTitle("Host Title", subPrompt, "Block Topic"), "Host Title");
        assert.equal(displaySessionTitle(null, subPrompt, "Block Topic"), "Block Topic");
        assert.equal(displaySessionTitle(null, "<SYSTEM_MESSAGE>empty notice</SYSTEM_MESSAGE>", "Topic Fallback"), "Topic Fallback");
        assert.equal(displaySessionTitle(null, agEnvelope, "Fallback"), `Refactor module_${trial} with clean types`);
        subagentHits++;

        // topicLeadFrom clamps at 48 chars + ellipsis and normalizes whitespace
        const longText = `topic_${trial}_` + "w".repeat(40 + Math.floor(rng() * 40));
        const lead = topicLeadFrom(longText, "ignored summary");
        assert.ok(lead && lead.length <= 49, `trial=${trial}: lead exceeded 48 + ellipsis`);
        if (longText.length > 48) {
            assert.ok(lead.endsWith("…"));
            leadClampHits++;
        }
        assert.equal(firstBlockTopicLead([{ summary: "  a\n  b  " }]), "a b");
    }

    assert.equal(envelopeHits, 120);
    assert.equal(systemNoticeHits, 120);
    assert.equal(subagentHits, 120);
    assert.ok(leadClampHits >= 60, `expected >=60 clamped topic leads, got ${leadClampHits}`);
});
