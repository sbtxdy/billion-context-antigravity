import { test } from "node:test";
import assert from "node:assert/strict";
import { bm25CjkAlgorithm } from "../src/search/algorithms/bm25-cjk.js";
import { detectErrorToolResult, sliceStoredText } from "../src/ccr-preview.js";
import { defaultCountTokens } from "../src/tokenize.js";
import type { SearchDoc } from "../src/search/types.js";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hasUnpairedSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1);
      if (!(n >= 0xdc00 && n <= 0xdfff)) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

test("PBT: bm25-cjk zero-noise gate and CJK / path slash-variant positive monotonicity", () => {
  const SEED = 0x1947c0ab;
  const rng = mulberry32(SEED);
  const cjkQueries = ["缓存击穿排查", "压缩审计规则", "读取去重逻辑", "上下文窗口估算"];
  const pathQueries = ["d:\\repo\\src\\batch-prune.ts", "kernel\\src\\ccr-preview.ts", "src\\fold-reconcile.ts"];

  for (let i = 0; i < 60; i++) {
    const q = i % 2 === 0
      ? cjkQueries[Math.floor(rng() * cjkQueries.length)]!
      : pathQueries[Math.floor(rng() * pathQueries.length)]!;
    const qForwardSlash = q.replace(/\\/g, "/");

    const docs: SearchDoc[] = [
      // Pure noise doc containing unrelated single chars / drive letter / punctuation
      {
        ref: "noise",
        kind: "block",
        text: "d: / : unrelated alpha beta gamma 999 ### 单 独 汉 字",
      },
      // Exact or slash-normalized match
      {
        ref: "match1",
        kind: "block",
        text: `prefix ${qForwardSlash} suffix`,
      },
      // Higher term-frequency match
      {
        ref: "match2",
        kind: "block",
        text: `prefix ${qForwardSlash} middle ${qForwardSlash} tail ${qForwardSlash}`,
      },
    ];

    const scores = new Map(bm25CjkAlgorithm.score(docs, q).map((s) => [s.ref, s.score]));
    assert.equal(scores.get("noise"), 0, `seed=${SEED} iter=${i}: noise doc must score 0 for query ${q}`);
    assert.ok((scores.get("match1") ?? 0) > 0, `seed=${SEED} iter=${i}: match1 must score > 0 for query ${q}`);
    assert.ok((scores.get("match2") ?? 0) >= (scores.get("match1") ?? 0), `seed=${SEED} iter=${i}: higher TF must not lose score`);
  }
});

test("PBT: sliceStoredText paginates without gaps, overlaps, or unpaired surrogates", () => {
  const SEED = 0x6280f31e;
  const rng = mulberry32(SEED);
  const emojis = ["🚀", "📦", "🔧", "🧪", "中", "文"];

  for (let c = 0; c < 40; c++) {
    const totalLines = 5 + Math.floor(rng() * 45);
    const lines: string[] = [];
    for (let i = 0; i < totalLines; i++) {
      const repeat = 1 + Math.floor(rng() * 20);
      const tok = emojis[Math.floor(rng() * emojis.length)]!;
      lines.push(`L${i + 1}:${tok.repeat(repeat)}`);
    }
    const fullText = lines.join("\n");
    const maxLines = 1 + Math.floor(rng() * 8);
    const maxChars = 40 + Math.floor(rng() * 160);

    const collected: string[] = [];
    let cursor = 1;
    let safety = 0;
    for (;;) {
      safety++;
      assert.ok(safety <= totalLines + 5, `seed=${SEED} case=${c}: infinite pagination loop`);
      const page = sliceStoredText(fullText, { lineStart: cursor, maxLines, maxChars });
      assert.equal(hasUnpairedSurrogate(page.text), false, `seed=${SEED} case=${c}: unpaired surrogate in slice`);
      if (page.outOfRange) break;
      if (page.text.length > 0) collected.push(...page.text.split("\n"));
      if (!page.truncated || page.lineEnd >= page.totalLines) break;
      assert.ok(page.lineEnd >= cursor, `seed=${SEED} case=${c}: pagination did not advance (cursor=${cursor}, lineEnd=${page.lineEnd})`);
      cursor = page.lineEnd + 1;
    }
    // Wait: when a single line exceeds maxChars, sliceStoredText truncates that single line with "…" so line counts match
    assert.equal(collected.length, totalLines, `seed=${SEED} case=${c}: pagination missed or duplicated lines`);
  }
});

test("PBT: detectErrorToolResult is invariant to JSON error key order and catches head/tail errors across 128KB boundary", () => {
  const SEED = 0x44e9b17c;
  const rng = mulberry32(SEED);
  const pad = "ok log line\n".repeat(12_000); // > 140KB

  for (let i = 0; i < 40; i++) {
    const keys = [
      ["ok", false],
      ["status", "error"],
      ["note", "some detail"],
      ["exit_code", 2],
    ] as Array<[string, unknown]>;
    for (let j = keys.length - 1; j > 0; j--) {
      const k = Math.floor(rng() * (j + 1));
      [keys[j], keys[k]] = [keys[k]!, keys[j]!];
    }
    const obj: Record<string, unknown> = {};
    for (const [k, v] of keys) obj[k] = v;
    const jsonRes = detectErrorToolResult(JSON.stringify(obj), "exec");
    assert.equal(jsonRes.isError, true, `seed=${SEED} iter=${i}: JSON key order broke error detection`);

    // Errors in tail beyond 128KB must still be caught on bash/run_command
    const tailErr = `${pad}\nProcess exited with code ${1 + Math.floor(rng() * 10)}\n`;
    const bigRes = detectErrorToolResult(tailErr, "run_command");
    assert.equal(bigRes.isError, true, `seed=${SEED} iter=${i}: tail error > 128KB missed`);

    // File read tool containing "TypeError:" mid-body (not leading) stays safe
    const readRes = detectErrorToolResult(`// file contents\nfunction demo() {\n  throw new TypeError("x");\n}\n`, "read_file");
    assert.equal(readRes.isError, false, `seed=${SEED} iter=${i}: read_file false positive`);
  }
});

test("PBT: defaultCountTokens charCodeAt loop matches calibrated CJK + symbol formula bit-for-bit", () => {
  const SEED = 0x51a9c3d7;
  const rng = mulberry32(SEED);
  const pool = [
    "", "abc", "1234", "  \n\t", "{}", '":,',
    "中", "文", "测", "试", "，", "。", "（", "）", "あ", "カ", "한", "글",
    "🚀", "📦", "CacheLedger", "src/batch-prune.ts",
  ];
  const referenceCountTokens = (text: string): number => {
    if (!text) return 0;
    const cjk = text.match(/[\u3000-\u30ff\u4e00-\u9fff\uac00-\ud7af\uff00-\uffef]/g);
    const cjkCount = cjk?.length ?? 0;
    const syms = text.match(/[!"&'()*+,/:;<=>?[\]\\{|}]/g);
    const symbolCount = syms?.length ?? 0;
    const other = text.length - cjkCount;
    return cjkCount + Math.ceil(Math.max(other * 2, other + symbolCount * 4 - 6) / 8);
  };

  assert.equal(defaultCountTokens(""), 0);
  for (let c = 0; c < 120; c++) {
    const parts: string[] = [];
    const len = Math.floor(rng() * 80);
    for (let j = 0; j < len; j++) {
      parts.push(pool[Math.floor(rng() * pool.length)]!);
    }
    const sample = parts.join("");
    assert.equal(
      defaultCountTokens(sample),
      referenceCountTokens(sample),
      `seed=${SEED} case=${c}: mismatch for length ${sample.length}`,
    );
  }
});
