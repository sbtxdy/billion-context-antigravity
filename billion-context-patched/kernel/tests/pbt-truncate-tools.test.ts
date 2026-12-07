import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultConfig, defaultCountTokens, type CoreMessage } from "../src/index.js";
import { retrievedMessageId } from "../src/ccr.js";
import { truncateLargeToolOutputs } from "../src/truncate-tools.js";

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

test("PBT: truncateLargeToolOutputs shrinks tokens, preserves protected/CCR messages, and never splits UTF-16 surrogates", () => {
  const rng = makePrng(0x7472756e);
  const emoji = "😀🚀🧪";
  let truncatedTrials = 0;
  let surrogateBoundaryHits = 0;
  let protectedPreservedHits = 0;

  for (let trial = 0; trial < 80; trial++) {
    const cfg = defaultConfig(20_000, {
      truncate: { enabled: true, threshold: 0.4, maxToolOutputTokens: 2000 },
    });
    const messages: CoreMessage[] = [];
    const totalTurns = 6 + Math.floor(rng() * 5);

    for (let i = 0; i < totalTurns; i++) {
      messages.push({ id: `u_${i}`, role: "user", contentType: "text", text: `req ${i}` });
      const callId = `call_${i}`;
      messages.push({
        id: `tc_${i}`,
        role: "assistant",
        contentType: "tool-call",
        toolName: "read_file",
        toolCallId: callId,
        text: "{}",
      });
      // Place emojis around character boundary 1995..2005 and suffix boundary to stress surrogate-safe slicing
      const padFront = "A".repeat(1996 + Math.floor(rng() * 8));
      const padMid = emoji.repeat(400 + Math.floor(rng() * 300));
      const padTail = emoji.repeat(3) + "Z".repeat(1996 + Math.floor(rng() * 8));
      const rawText = padFront + padMid + padTail;
      const trMsg: CoreMessage = i === 1
        ? {
          id: retrievedMessageId(`m0000${i}`),
          role: "user",
          contentType: "text",
          text: rawText,
        }
        : {
          id: `tr_${i}`,
          role: "tool",
          contentType: "tool-result",
          toolName: "read_file",
          toolCallId: callId,
          text: rawText,
        };
      messages.push(trMsg);
    }

    const totalTokens = messages.reduce((sum, m) => sum + defaultCountTokens(m.text ?? ""), 0);
    const res = truncateLargeToolOutputs(messages, totalTokens, cfg, defaultCountTokens, {
      keepPrefixChars: 2000,
      keepSuffixChars: 2000,
      protectRecentMessages: 3,
      minOutputTokens: 300,
      includeTextMessages: true,
    });

    if (res.truncatedCount > 0) {
      truncatedTrials++;
      assert.ok(res.savedTokens > 0, `trial=${trial}: truncated output must report positive savedTokens`);
      const afterTokens = res.messages.reduce((sum, m) => sum + defaultCountTokens(m.text ?? ""), 0);
      assert.ok(afterTokens < totalTokens, `trial=${trial}: afterTokens=${afterTokens} must be < totalTokens=${totalTokens}`);
    }

    // Invariant 1: No message may ever gain a lone UTF-16 surrogate
    for (const m of res.messages) {
      const txt = m.text ?? "";
      assert.equal(hasLoneSurrogate(txt), false, `trial=${trial}: msg ${m.id} produced lone UTF-16 surrogate after truncation`);
      if (m.text && m.text.includes("[truncated for context space]") && m.text.includes("😀")) {
        surrogateBoundaryHits++;
      }
    }

    // Invariant 2: Retrieved CCR message (acp_retrieved_m00001) and protected tail (last 3 messages) stay untouched
    const ccrId = retrievedMessageId("m00001");
    const ccrBefore = messages.find((m) => m.id === ccrId)!;
    const ccrAfter = res.messages.find((m) => m.id === ccrId)!;
    assert.equal(ccrAfter.text, ccrBefore.text, `trial=${trial}: CCR retrieved message must never be truncated`);
    for (let k = messages.length - 3; k < messages.length; k++) {
      assert.equal(res.messages[k]!.text, messages[k]!.text, `trial=${trial}: protected tail message ${messages[k]!.id} must not be truncated`);
    }
    protectedPreservedHits++;
  }

  assert.ok(truncatedTrials >= 60, `expected >=60 truncated trials, got ${truncatedTrials}`);
  assert.ok(surrogateBoundaryHits >= 30, `expected >=30 surrogate-containing truncations, got ${surrogateBoundaryHits}`);
  assert.equal(protectedPreservedHits, 80);
});
