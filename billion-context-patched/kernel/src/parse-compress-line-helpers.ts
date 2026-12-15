import { clampPrefix } from "./truncate.js";
import type { CompressRangeSpec } from "./types.js";

export type EntryOutcome = { range: CompressRangeSpec } | { reason: string };

// Accepted range separators: ASCII/Unicode dashes, ellipsis, ~, fullwidth ～,
// minus signs, arrows (→, ->), two/three dots, English "to", Chinese "至"/"到".
const REF_SEP_SRC =
  "(?:[-\\u2013\\u2014\\u2026~\\uFF5E\\u2212\\uFF0D\\u2192]|->|\\.{2,3}|to|至|到)";

// Line-form entries: first line "m00150–m00220 optional topic", remaining lines
// the markdown summary verbatim. Anchored (^) so citations inside prose cannot
// supply fake bounds. Tolerates optional `#` and backtick wrappers on refs.
const REF_PAIR_IN_LINE = new RegExp(
  `^\`?#?([mb]\\d{1,7})\`?\\s*${REF_SEP_SRC}\\s*\`?#?([mb]\\d{1,7})\\b\`?`,
  "i",
);

const SINGLE_REF_IN_LINE = /^\`?#?([mb]\d{1,7})\b\`?/i;

// Unrecognized punctuation divider between two refs (e.g. `m00150 => m00168`) —
// refuse to silently narrow a pair down to its first ref.
const UNRECOGNIZED_REF_SEP_RE =
  /^\s*[^\p{L}\p{N}\s]{1,3}\s*`?#?[mb]\d{1,7}\b/iu;

// Leading Markdown list prefix on a header line (`- `, `* `, `• `, `1. `).
const LIST_PREFIX_RE = /^(?:[-*\u2022]|\d+\.)\s+/;

const LINE_ENTRY_REFS_RE = new RegExp(
  `\`?#?[mb]\\d{1,7}\`?\\s*${REF_SEP_SRC}\\s*\`?#?[mb]\\d{1,7}\\b\`?`,
  "iy",
);

const WHITESPACE_RE = /\s/;

/** Strip leading Markdown list markers and matching outer backticks from a
 *  line-entry header so `#m00150`, `` `m00150–m00220` ``, and `- m00150–m00220`
 *  normalize cleanly before ref matching. */
function normalizeHeaderLine(rawHead: string): string {
  let head = rawHead.trim().replace(LIST_PREFIX_RE, "").trimStart();
  if (
    head.length >= 2 &&
    head.startsWith("`") &&
    head.endsWith("`") &&
    head.indexOf("`", 1) === head.length - 1
  ) {
    head = head.slice(1, -1).trim();
  }
  return head;
}

/** True when the first line of a string carries a valid ref-pair or single-ref
 *  line-entry header (after stripping optional list/backtick/`#` formatting). */
export function hasLineEntryHeader(rawHead: string): boolean {
  const head = normalizeHeaderLine(rawHead);
  return REF_PAIR_IN_LINE.test(head) || SINGLE_REF_IN_LINE.test(head);
}

/** Canonicalize a message or block ref:
 *  - `b05` → `b5` (strip leading zeros while preserving `b0`)
 *  - `m000001` → `m00001` (strip excess leading zeros then pad to width 5) */
function normalizeLineRef(raw: string): string {
  const lower = raw.toLowerCase();
  const stripped = lower.slice(1).replace(/^0+/, "") || "0";
  return lower[0]! === "b"
    ? `b${stripped}`
    : `m${stripped.padStart(5, "0")}`;
}

export function parseLineEntry(
  entry: string,
  callId: string | undefined,
): EntryOutcome {
  const nl = entry.indexOf("\n");
  const head = normalizeHeaderLine(nl === -1 ? entry : entry.slice(0, nl));
  const summary = (nl === -1 ? "" : entry.slice(nl + 1)).trim();
  const pair = REF_PAIR_IN_LINE.exec(head);
  let startRef: string;
  let endRef: string;
  let afterRefs: number;
  if (pair !== null) {
    startRef = normalizeLineRef(pair[1]!);
    endRef = normalizeLineRef(pair[2]!);
    afterRefs = pair.index + pair[0].length;
  } else {
    const single = SINGLE_REF_IN_LINE.exec(head);
    if (single === null) {
      return { reason: "line entry: no mNNNNN/bN refs in header" };
    }
    const rest = head.slice(single.index + single[0].length);
    if (UNRECOGNIZED_REF_SEP_RE.test(rest)) {
      return {
        reason:
          "line entry: refs separator not recognized — refusing to narrow a ref pair to its first ref (use -, –, —, …, ~, ～, .., ->, →, to, 至, or 到)",
      };
    }
    startRef = normalizeLineRef(single[1]!);
    endRef = startRef;
    afterRefs = single.index + single[0].length;
  }
  if (summary.length === 0) {
    return {
      reason:
        "line entry: missing summary after the refs header line (every entry needs refs THEN its summary text on the same or the next line; a note about an already-folded range does not belong in the batch — drop it; to rewrite an existing block use a bN..bM block-id header entry)",
    };
  }
  const explicitTopic = head.slice(afterRefs).trim();
  const range: CompressRangeSpec = {
    startRef,
    endRef,
    summary,
    topic:
      explicitTopic.length > 0
        ? explicitTopic
        : deriveTopicFromSummary(summary),
  };
  if (callId !== undefined) range.compressCallId = callId;
  return { range };
}

/** Display/retrieval label for line-form entries without an explicit topic:
 *  the summary's first markdown heading, else its first non-empty line,
 *  truncated. */
export function deriveTopicFromSummary(summary: string): string | undefined {
  const heading = /^#{1,6}\s+(.+)$/m.exec(summary);
  const source =
    heading !== null
      ? heading[1]!
      : (summary.split("\n").find((l) => l.trim().length > 0) ?? "");
  const text = source.trim().replace(/^[\u2022\-*]\s+/, "");
  if (text.length === 0) return undefined;
  return text.length > 60 ? clampPrefix(text, 60).trimEnd() : text;
}

function skipWhitespace(s: string, i: number): number {
  while (i < s.length && WHITESPACE_RE.test(s[i]!)) i++;
  return i;
}

function skipInlineSpaces(s: string, i: number): number {
  while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
  return i;
}

function isQuote(ch: string | undefined): boolean {
  return ch === '"' || ch === "'";
}

// Linear-time skip for optional Markdown list marker (`- `, `* `, `• `, `1. `).
function skipListPrefix(s: string, i: number): number {
  const ch = s[i];
  if (ch === "-" || ch === "*" || ch === "\u2022") {
    const after = skipInlineSpaces(s, i + 1);
    return after > i + 1 ? after : i;
  }
  if (ch !== undefined && ch >= "0" && ch <= "9") {
    let j = i;
    while (j < s.length && j - i < 6 && s[j]! >= "0" && s[j]! <= "9") j++;
    if (s[j] === ".") {
      const after = skipInlineSpaces(s, j + 1);
      if (after > j + 1) return after;
    }
  }
  return i;
}

function refsHeaderAt(s: string, i: number): boolean {
  const pos = skipListPrefix(s, i);
  LINE_ENTRY_REFS_RE.lastIndex = pos;
  return LINE_ENTRY_REFS_RE.test(s);
}

// Linear-time form of `\s*(?:["']\s*,\s*)?["']?\s*<listPrefix?><refs>` at `i`.
function startsLineEntry(s: string, i: number): boolean {
  if (!isQuote(s[i])) return refsHeaderAt(s, i);
  const afterQuote = skipWhitespace(s, i + 1);
  if (s[afterQuote] !== ",") return refsHeaderAt(s, afterQuote);
  const afterComma = skipWhitespace(s, afterQuote + 1);
  if (!isQuote(s[afterComma])) return refsHeaderAt(s, afterComma);
  return refsHeaderAt(s, skipWhitespace(s, afterComma + 1));
}

/** Split a bare string content (not a JSON array) into line-form entries: a
 *  line that starts a ref pair begins a new entry. Runs in strictly linear
 *  time over model-written input. */
export function splitLineEntries(content: string): unknown[] {
  const chunks: string[] = [];
  let chunkStart = 0;
  let nl = content.indexOf("\n");
  while (nl !== -1) {
    const runEnd = skipWhitespace(content, nl + 1);
    if (startsLineEntry(content, runEnd)) {
      for (let p = nl; p < runEnd; p++) {
        if (content[p] !== "\n") continue;
        chunks.push(content.slice(chunkStart, p));
        chunkStart = p + 1;
      }
    }
    nl = content.indexOf("\n", runEnd);
  }
  chunks.push(content.slice(chunkStart));
  const parts = chunks
    .map((p) =>
      p
        .trim()
        .replace(/^(?:["']\s*,?\s*)+/, "")
        .replace(/["']\s*$/, ""),
    )
    .filter((p) => p.length > 0);
  return parts.length > 0 ? parts : [content.trim()];
}

/** Remove the leftover shell of a stringified-but-unescaped array/element. */
export function stripJsonWrapperResidue(s: string): string {
  let t = s.trim();
  if (t.startsWith("[")) t = t.replace(/^\[+\s*/, "");
  t = t.replace(/^"/, "");
  if (t.endsWith("]")) {
    let end = t.length;
    while (end > 0 && t[end - 1] === "]") end--;
    t = t.slice(0, end).trimEnd();
  }
  t = t.replace(/"$/, "");
  return t.trim();
}
