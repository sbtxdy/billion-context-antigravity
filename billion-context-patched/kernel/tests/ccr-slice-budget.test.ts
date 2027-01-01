import assert from "node:assert/strict";
import { test } from "node:test";
import { applyRetrieve } from "../src/ccr.js";
import { sliceStoredText } from "../src/ccr-preview.js";
import { createContentStore, storeOriginal } from "../src/content-store.js";
import { defaultCountTokens } from "../src/tokenize.js";

const ref = "m00042";
function stored(text: string) {
  const store = storeOriginal(createContentStore(), {
    ref, rawId: "raw-42", kind: "shell output", head: "report",
    tokens: defaultCountTokens(text), text,
  });
  return { store, ref };
}

test("CCR pattern keeps the actual match in an oversized line and offers a valid way back", () => {
  const payload = JSON.stringify({ data: "x".repeat(45_000), result: "TAILMATCH" });
  const input = stored(payload);
  const hit = applyRetrieve({ ...input, pattern: "TAILMATCH" });
  assert.ok(hit.ok);
  assert.match(hit.text, /TAILMATCH/);
  assert.ok(hit.text.length < 600, "a small hit should not consume the whole inline budget");
  assert.ok(hit.toolResultText.includes("column " + (payload.indexOf("TAILMATCH") + 1)));
  assert.doesNotMatch(hit.toolResultText, /lineStart=2/);
  assert.match(hit.toolResultText, /omit slice arguments/);
  assert.ok(defaultCountTokens(hit.toolResultText) <= 4_000);
  const full = applyRetrieve({ ...input, exportDir: "/exports" });
  assert.ok(full.ok);
  assert.equal(full.export?.text, payload);
});

test("CCR pattern spends line and character budgets on hits before surrounding context", () => {
  const text = ["A".repeat(8_000), "needle-a", "separator", "needle-b", "tail"].join("\n");
  const one = sliceStoredText(text, { pattern: "needle", maxLines: 1 });
  assert.equal(one.text, "L2: needle-a");
  const next = sliceStoredText(text, { pattern: "needle", maxLines: 1, lineStart: one.lineEnd + 1 });
  assert.equal(next.text, "L4: needle-b");
  assert.equal(next.truncated, false);
  const two = sliceStoredText(text, { pattern: "needle", maxChars: 29 });
  assert.equal(two.text, "L2: needle-a\n---\nL4: needle-b");
  assert.equal(two.text.length, 29);
  assert.equal(two.matchedLines, 2);
});

test("CCR matches straddling scan windows and clips safely around astral characters", () => {
  const text = "🚀".repeat(4095) + "needle" + "🔧".repeat(9000);
  for (const maxChars of [23, 24, 25, 26, 70]) {
    const found = sliceStoredText(text, { pattern: "needle", maxChars });
    assert.match(found.text, /needle/);
    assert.ok(found.text.length <= maxChars);
    assert.doesNotMatch(found.text, /[\ud800-\udfff]/u);
  }
});

test("CCR window boundaries are not line anchors", () => {
  const fakeStart = "x".repeat(4_096) + "needle" + "x".repeat(6_000);
  const fakeEnd = "x".repeat(4_352 - 6) + "needle" + "x".repeat(6_000);
  assert.equal(sliceStoredText(fakeStart, { pattern: "^needle" }).matchedLines, 0);
  assert.equal(sliceStoredText(fakeEnd, { pattern: "needle$" }).matchedLines, 0);
  const actual = "needle" + fakeEnd + "needle";
  assert.equal(sliceStoredText(actual, { pattern: "^needle" }).matchedLines, 1);
  assert.equal(sliceStoredText(actual, { pattern: "needle$" }).matchedLines, 1);
});
test("CCR quantified suffixes only match at the end of the original long line", () => {
  const fake = "x".repeat(4352) + "needle" + "b".repeat(6000);
  for (const pattern of ["x{300}$", "x+$", "^x+$"]) {
    assert.equal(sliceStoredText(fake, { pattern }).matchedLines, 0, pattern);
  }
  const actual = "b".repeat(4096 * 2 + 256 + 1 - 300) + "x".repeat(300);
  const suffix = sliceStoredText(actual, { pattern: "x{300}$", maxChars: 600 });
  assert.equal(suffix.matchColumn, actual.length - 300 + 1);
  assert.ok(suffix.text.includes("x".repeat(300)));
  assert.equal(sliceStoredText(fake, { pattern: "^x+" }).matchedLines, 1);
});

test("CCR clips dense text to the token budget including framing, escapes and export footers", () => {
  for (const source of ["当前版本".repeat(20), '["{}",{},[],[]]'.repeat(20), "</acp-retrieved>".repeat(20)]) {
    const raw = Array(200).fill(source).join("\n");
    const input = stored(raw);
    const ordinary = applyRetrieve({ ...input, lineStart: 1 });
    assert.ok(ordinary.ok);
    assert.ok(defaultCountTokens(ordinary.toolResultText) <= 4_000);
    const page = applyRetrieve({
      ...input, lineStart: 1, exportDir: "/exports", exportAlongsideSlice: true,
      repeatCount: 3, sliceTokenBudget: 500,
    });
    assert.ok(page.ok);
    assert.ok(defaultCountTokens(page.toolResultText) <= 500);
    assert.equal(page.export?.text, raw);
    assert.match(page.toolResultText, /<acp-retrieved-file/);
    assert.equal(page.toolResultText.match(/<\/acp-retrieved>/g)?.length, 1);
    const last = page.text.split("\n").length;
    assert.ok(page.toolResultText.includes("pass lineStart=" + (last + 1)));
  }
});

test("CCR distinguishes exhausted slice budget from invalid or empty slices", () => {
  const input = stored("first\nmatch\nlast");
  const result = applyRetrieve({ ...input, pattern: "match", sliceTokenBudget: 5, exportDir: "/exports" });
  assert.ok(!result.ok);
  assert.equal(result.reason, "slice-budget");
  const denied = applyRetrieve({ ...input, pattern: "(a+)+$", sliceTokenBudget: 500 });
  assert.ok(!denied.ok);
  assert.equal(denied.reason, "invalid-slice");
  const empty = applyRetrieve({ ...input, pattern: "missing", sliceTokenBudget: 500 });
  assert.ok(empty.ok);
  assert.match(empty.toolResultText, /0 matches/);
  const unsliced = applyRetrieve({ ...input, sliceTokenBudget: 0 });
  assert.ok(unsliced.ok);
  assert.equal(unsliced.text, "first\nmatch\nlast");
});

test("CCR clipped ranges never point beyond the requested end or the end of the original", () => {
  const input = stored("中".repeat(20_000) + "\nsecond");
  const last = applyRetrieve({ ...input, lineStart: 1, lineEnd: 1, sliceTokenBudget: 200 });
  assert.ok(last.ok);
  assert.ok(defaultCountTokens(last.toolResultText) <= 200);
  assert.match(last.toolResultText, /omit slice arguments/);
  assert.doesNotMatch(last.toolResultText, /lineStart=2/);
  const more = applyRetrieve({ ...input, lineStart: 1, sliceTokenBudget: 200 });
  assert.ok(more.ok);
  assert.match(more.toolResultText, /pass lineStart=2/);
  assert.ok(defaultCountTokens(more.toolResultText) <= 200);
});
