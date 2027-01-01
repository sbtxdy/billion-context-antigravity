import {
  MAX_PREVIEW_SCAN_CHARS,
  MAX_PREVIEW_SCAN_LINES,
  type StructuredPreviewResult,
} from "./ccr-preview.js";
import {
  CODE_SYMBOL_LINE_RE,
  DIAGNOSTIC_ERROR_LOG_LINE_RE,
  HIGH_SIGNAL_LOG_LINE_RE,
} from "./ccr-preview-patterns.js";
import { defaultCountTokens } from "./tokenize.js";
import type { CoreMessage } from "./types.js";

// A request is a source of literal search terms only. Never quote it in the
// tool result, interpret it as a regex or persist it with the archive.
const MAX_TERMS = 16;
const COMMON =
  /^(?:continue|proceed|previous|following|question|problem|function|command|output|please|explain|investigate|implement|optimize|project|information|something|anything|看看这个|继续执行|继续处理|帮我看看|检查一下|怎么回事|什么问题)$/i;
const UNSAFE =
  /[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]|\[acp-|<\/?(?:acp|system|user_request|assistant|developer)\b|(?:authorization|cookie|password|api[_-]?key|secret|token)["']?\s*[:=]|\bbearer\s|-----BEGIN |[A-Za-z0-9_+/=-]{40,}/i;
const PRIVATE_LOCATION =
  /(?:[a-z]:[\\/]users|\/(?:home|users))[\\/]|(?:^|[^\d])(?:10\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+/i;

function termsOf(messages: readonly CoreMessage[]): Map<string, number> {
  const terms = new Map<string, number>();
  // The host selects a single, unwrapped human request, never a whole transcript.
  const m = messages[0];
  if (
    messages.length !== 1 ||
    m?.role !== "user" ||
    m.contentType !== "text" ||
    m.summaryOfBlockId ||
    m.id.startsWith("acp_") ||
    !m.text ||
    m.text.length > 4096
  )
    return terms;
  const request = m.text.replace(/\\/g, "/");
  const add = (raw: string, weight: number) => {
    if (terms.size >= MAX_TERMS || raw.length > 96 || COMMON.test(raw)) return;
    const key = raw.toLowerCase();
    terms.set(key, Math.max(terms.get(key) ?? 0, weight));
  };
  // Prefer file names and identifiers before unsegmented Han phrases. A long
  // Chinese sentence may embed a domain term without whitespace on either side.
  for (const match of request.matchAll(/[a-zA-Z_][\w./-]*/g)) {
    const word = match[0];
    if (word.length > 96) continue;
    const term = word.replace(/[./-]+$/, "");
    const called = request[match.index + word.length] === "(";
    if (term.length >= 4 && (called || /[./_-]|[a-z][A-Z]|\d/.test(term)))
      add(term, 6);
  }
  for (const [phrase] of request.matchAll(/\p{Script=Han}{4,}/gu)) {
    const chars = Array.from(phrase);
    if (chars.length <= 12) add(phrase, 5);
    for (let i = 0; i + 4 <= chars.length && terms.size < MAX_TERMS; i++) {
      add(chars.slice(i, i + 4).join(""), 3);
    }
  }
  for (const [word] of request.matchAll(/\b[a-zA-Z]{8,}\b/g)) add(word, 2);
  return terms;
}

function contains(line: string, term: string, han: boolean): boolean {
  if (han) return line.includes(term);
  for (
    let at = line.indexOf(term);
    at >= 0;
    at = line.indexOf(term, at + term.length)
  ) {
    const next = line[at + term.length] ?? "";
    if (term.includes(".") && next === ".") continue;
    if (!/[\w$]/.test(line[at - 1] ?? "") && !/[\w$]/.test(next)) return true;
  }
  return false;
}

/** Only a unique best match can displace a line. Repetitions never increase
 *  a score, and a common token in a long log contributes nothing. */
function bestLine(
  lines: string[],
  terms: Map<string, number>,
): number | undefined {
  const normalized = lines.map((line) =>
    line.toLowerCase().replace(/\\/g, "/"),
  );
  const scores = new Map<number, number>();
  for (const [term, weight] of terms) {
    const hits: number[] = [];
    const han = /\p{Script=Han}/u.test(term);
    for (let i = 0; i < lines.length && hits.length <= 4; i++) {
      if (contains(normalized[i]!, term, han)) hits.push(i);
    }
    if (hits.length > 4 || (weight === 2 && hits.length > 1)) continue;
    for (const i of hits) scores.set(i, (scores.get(i) ?? 0) + weight);
  }
  let best = 0;
  let winner: number | undefined;
  for (const [i, weight] of scores) {
    const score =
      weight +
      (lines[i]!.length <= 126 && CODE_SYMBOL_LINE_RE.test(lines[i]!) ? 1 : 0);
    if (score === best) winner = undefined;
    if (score > best) {
      winner = i;
      best = score;
    }
  }
  return winner;
}

/** Preserve diagnostics, the head and tail, and structural summaries. Spend
 *  only ordinary filler rows on a verbatim, line-addressable result excerpt. */
export function focusPreview(
  messages: readonly CoreMessage[],
  text: string,
  base: StructuredPreviewResult,
  maxChars: number,
  maxLines: number,
): StructuredPreviewResult {
  if (
    !base.truncated ||
    base.tier === "json" ||
    base.tier === "diff" ||
    text.length > MAX_PREVIEW_SCAN_CHARS ||
    base.totalLines > MAX_PREVIEW_SCAN_LINES ||
    base.preview.length > Math.min(maxChars, 4096) ||
    !base.preview ||
    !Number.isSafeInteger(maxChars) ||
    !Number.isSafeInteger(maxLines) ||
    maxLines < 4
  )
    return base;
  const rows = base.preview.split("\n");
  if (rows.length > Math.min(maxLines, 32)) return base;
  const terms = termsOf(messages);
  if (!terms.size) return base;
  const lines = text.split(/\r?\n/);
  const hit = bestLine(lines, terms);
  if (hit === undefined) return base;
  const gap = rows.findIndex((row) =>
    /^\.\.\. \(\d+ lines (?:total|omitted)\) \.\.\.$/.test(row),
  );
  const removable: number[] = [];
  if (gap >= 0) {
    // Grow the existing gap only. Never cut a second hole in a contiguous
    // excerpt, or separate a diagnostic from its indented continuation.
    for (const step of [-1, 1]) {
      for (let i = gap + step; i >= 2 && i < rows.length - 2; i += step) {
        const row = rows[i]!.replace(/^L\d+: /, "");
        if (
          HIGH_SIGNAL_LOG_LINE_RE.test(row) ||
          DIAGNOSTIC_ERROR_LOG_LINE_RE.test(row) ||
          /^(?:\s+|#|at |expected|actual|caused by)|警告|失败|错误|异常/i.test(
            row,
          )
        )
          break;
        removable.push(i);
      }
    }
    removable.sort((a, b) => Math.abs(a - gap) - Math.abs(b - gap));
    rows[gap] = "...";
  }
  const excerpt = (i: number) => {
    const line = lines[i];
    if (
      !line ||
      line.length > 126 ||
      UNSAFE.test(line) ||
      PRIVATE_LOCATION.test(line) ||
      !line.trim() ||
      base.preview.includes(line.trim())
    )
      return;
    return "L" + (i + 1) + ": " + line;
  };
  const center = excerpt(hit);
  if (!center) return base;
  // Limit the cost of a useful hit in an unusually terse base preview.
  const budget = defaultCountTokens(base.preview) + 16;
  for (const context of [true, false]) {
    const match = "match " + center;
    const section = context
      ? [excerpt(hit - 1), match, excerpt(hit + 1)].filter(Boolean)
      : [match];
    const drop = new Set<number>();
    for (let i = 0; i <= removable.length; i++) {
      const view = rows.filter((_, index) => !drop.has(index));
      const preview = [...view, ...section].join("\n");
      if (
        view.length + section.length <= maxLines &&
        preview.length <= maxChars &&
        defaultCountTokens(preview) <= budget
      ) {
        return { ...base, preview };
      }
      if (i < removable.length) drop.add(removable[i]!);
    }
  }
  return base;
}
