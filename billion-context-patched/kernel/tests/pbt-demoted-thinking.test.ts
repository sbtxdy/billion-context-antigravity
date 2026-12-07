import { test } from "node:test";
import assert from "node:assert/strict";
import { FORMS, splitDemotedThinking } from "../src/wire/demoted-thinking.js";

function makePrng(seedInit: number): () => number {
  let seed = seedInit >>> 0;
  return () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("PBT: splitDemotedThinking extracts stacked well-formed blocks losslessly and returns null on empty/unterminated forms", () => {
  const rng = makePrng(0xde307ed0);
  let matchedTrials = 0;
  let stackedTrials = 0;
  let rejectedMalformed = 0;

  for (let trial = 0; trial < 150; trial++) {
    const count = 1 + Math.floor(rng() * 3);
    const expectedThinking: string[] = [];
    let built = "";
    for (let i = 0; i < count; i++) {
      const form = FORMS[Math.floor(rng() * FORMS.length)]!;
      const body = `thought_${trial}_${i}_` + (rng() < 0.5 ? "detail" : "line1\nline2");
      expectedThinking.push(body);
      built += form.open + body + form.close + "\n";
    }
    const tail = rng() < 0.7 ? `Visible answer ${trial}` : "";
    const split = splitDemotedThinking(built + tail);
    assert.ok(split !== null, `trial=${trial}: well-formed demoted thinking must split`);
    assert.equal(split.reasoning, expectedThinking.join("\n"), `trial=${trial}: extracted thinking mismatch`);
    assert.equal(split.text, tail, `trial=${trial}: visible remainder mismatch`);
    matchedTrials++;
    if (count > 1) stackedTrials++;

    // Malformed: unterminated opener or empty body or mid-string opener must return null
    const form = FORMS[trial % FORMS.length]!;
    const badCase = trial % 3;
    const malformed = badCase === 0
      ? form.open + `unterminated_${trial}`
      : badCase === 1
        ? form.open + form.close + "\nrest"
        : `Normal prose prefix ${form.open}inner${form.close}`;
    assert.equal(splitDemotedThinking(malformed), null, `trial=${trial}: malformed case ${badCase} must return null`);
    rejectedMalformed++;
  }

  assert.equal(matchedTrials, 150);
  assert.ok(stackedTrials >= 50, `expected >=50 stacked multi-block trials, got ${stackedTrials}`);
  assert.equal(rejectedMalformed, 150);
});
