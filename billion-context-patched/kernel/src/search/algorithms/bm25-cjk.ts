import type { SearchAlgorithm, SearchDoc, ScoredBlock } from "../types.js";

const BM25_K1 = 1.2;
const BM25_B = 0.75;

const CJK_RUN_RE = /[\u3400-\u9fff\uf900-\ufaff\u{20000}-\u{2ffff}]+/gu;
const LATIN_TOKEN_RE = /[a-z0-9]+(?:[._-][a-z0-9]+)*/g;

type QueryGroup =
  | { kind: "exact"; term: string }
  | { kind: "latin-compound"; full: string; parts: string[]; minHits: number }
  | { kind: "cjk-run"; full: string; bigrams: string[]; minHits: number }
  | { kind: "composite"; full: string; items: QueryGroup[]; minHits: number };

interface WeightedTerm {
  term: string;
  weight: number;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    count++;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

function isCjkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x3400 && cp <= 0x9fff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x20000 && cp <= 0x2ffff)
  );
}

function estimateDocLength(lowerText: string): number {
  let len = 0;
  let inLatin = false;
  for (let i = 0; i < lowerText.length; i++) {
    const code = lowerText.charCodeAt(i);
    const isAsciiAlnum =
      (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39);
    if (isAsciiAlnum) {
      if (!inLatin) {
        len++;
        inLatin = true;
      }
      continue;
    }
    inLatin = false;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < lowerText.length) {
      const low = lowerText.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        const cp = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        if (isCjkCodePoint(cp)) len++;
        i++;
        continue;
      }
    }
    if (isCjkCodePoint(code)) len++;
  }
  return Math.max(1, len);
}

function buildCjkPiece(
  run: string,
  addTerm: (term: string, weight: number) => void,
): QueryGroup {
  const chars = Array.from(run);
  if (chars.length <= 2) {
    addTerm(run, 1.0);
    return { kind: "exact", term: run };
  }
  const bigrams: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < chars.length - 1; i++) {
    const bg = chars[i]! + chars[i + 1]!;
    if (!seen.has(bg)) {
      seen.add(bg);
      bigrams.push(bg);
    }
  }
  const minHits = Math.min(
    bigrams.length,
    Math.max(2, Math.ceil(bigrams.length * 0.4)),
  );
  addTerm(run, 1.5);
  for (const bg of bigrams) addTerm(bg, 0.7);
  return { kind: "cjk-run", full: run, bigrams, minHits };
}

function buildLatinPiece(
  full: string,
  addTerm: (term: string, weight: number) => void,
): QueryGroup {
  const parts = Array.from(
    new Set(full.split(/[._-]+/).filter((p) => p.length >= 2)),
  );
  if (parts.length >= 2) {
    const minHits = Math.ceil(parts.length * 0.6);
    addTerm(full, 1.5);
    for (const p of parts) addTerm(p, 0.7);
    return { kind: "latin-compound", full, parts, minHits };
  }
  addTerm(full, 1.0);
  return { kind: "exact", term: full };
}

function parseQuery(query: string): {
  groups: QueryGroup[];
  terms: WeightedTerm[];
} {
  const rawTokens = query
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);

  const groups: QueryGroup[] = [];
  const weightByTerm = new Map<string, number>();
  const addTerm = (term: string, weight: number) => {
    const prev = weightByTerm.get(term);
    if (prev === undefined || weight > prev) {
      weightByTerm.set(term, weight);
    }
  };

  for (const raw of rawTokens) {
    const pieces: Array<{
      kind: "cjk" | "latin";
      text: string;
      start: number;
      end: number;
    }> = [];

    CJK_RUN_RE.lastIndex = 0;
    let cjkMatch: RegExpExecArray | null;
    while ((cjkMatch = CJK_RUN_RE.exec(raw)) !== null) {
      pieces.push({
        kind: "cjk",
        text: cjkMatch[0],
        start: cjkMatch.index,
        end: cjkMatch.index + cjkMatch[0].length,
      });
    }

    LATIN_TOKEN_RE.lastIndex = 0;
    let latMatch: RegExpExecArray | null;
    while ((latMatch = LATIN_TOKEN_RE.exec(raw)) !== null) {
      pieces.push({
        kind: "latin",
        text: latMatch[0],
        start: latMatch.index,
        end: latMatch.index + latMatch[0].length,
      });
    }

    pieces.sort((a, b) => a.start - b.start);

    if (pieces.length === 0) {
      groups.push({ kind: "exact", term: raw });
      addTerm(raw, 1.0);
      continue;
    }

    // Detect non-ASCII alphanumeric characters (e.g. "α1") that neither CJK nor
    // ASCII-latin regexes captured so we never silently drop them.
    let remainder = "";
    let cursor = 0;
    for (const p of pieces) {
      if (p.start > cursor) remainder += raw.slice(cursor, p.start);
      cursor = Math.max(cursor, p.end);
    }
    if (cursor < raw.length) remainder += raw.slice(cursor);
    if (/[\p{L}\p{N}]/u.test(remainder)) {
      groups.push({ kind: "exact", term: raw });
      addTerm(raw, 1.0);
      continue;
    }

    // Pure single token (or wrapped only by outer punctuation) preserves exact single-piece rules.
    if (pieces.length === 1) {
      const only = pieces[0]!;
      groups.push(
        only.kind === "cjk"
          ? buildCjkPiece(only.text, addTerm)
          : buildLatinPiece(only.text, addTerm),
      );
      continue;
    }

    // Multi-piece token split by punctuation or CJK/Latin boundary (e.g. Windows paths, "f(x)", "第1章"):
    // drop 1-char ASCII pieces so drive letters ("d", "c") or single digits cannot match all docs via OR.
    const kept = pieces.filter(
      (p) => !(p.kind === "latin" && p.text.length < 2),
    );
    if (kept.length === 0) {
      groups.push({ kind: "exact", term: raw });
      addTerm(raw, 1.0);
      continue;
    }
    if (kept.length === 1) {
      const single = kept[0]!;
      if (single.kind === "cjk" && Array.from(single.text).length < 2) {
        groups.push({ kind: "exact", term: raw });
        addTerm(raw, 1.0);
      } else {
        groups.push(
          single.kind === "cjk"
            ? buildCjkPiece(single.text, addTerm)
            : buildLatinPiece(single.text, addTerm),
        );
      }
      continue;
    }

    const items = kept.map((p) =>
      p.kind === "cjk"
        ? buildCjkPiece(p.text, addTerm)
        : buildLatinPiece(p.text, addTerm),
    );
    addTerm(raw, 1.5);
    groups.push({
      kind: "composite",
      full: raw,
      items,
      minHits: Math.ceil(items.length * 0.6),
    });
  }

  const terms: WeightedTerm[] = [];
  for (const [term, weight] of weightByTerm.entries()) {
    terms.push({ term, weight });
  }
  return { groups, terms };
}

function docMatchesGroup(docLower: string, group: QueryGroup): boolean {
  if (group.kind === "exact") {
    return docLower.includes(group.term);
  }
  if (docLower.includes(group.full)) {
    return true;
  }
  if (group.kind === "composite") {
    let hits = 0;
    for (const sub of group.items) {
      if (docMatchesGroup(docLower, sub)) hits++;
      if (hits >= group.minHits) return true;
    }
    return false;
  }
  if (group.kind === "latin-compound") {
    let hits = 0;
    for (const part of group.parts) {
      if (docLower.includes(part)) hits++;
      if (hits >= group.minHits) return true;
    }
    return false;
  }
  let hits = 0;
  for (const bg of group.bigrams) {
    if (docLower.includes(bg)) hits++;
    if (hits >= group.minHits) return true;
  }
  return false;
}

/**
 * BM25 + CJK bigram lexical scorer.
 * Handles unsegmented CJK phrases and compound identifiers while enforcing a
 * per-group coherence gate so unrelated documents strictly score 0.
 */
export const bm25CjkAlgorithm: SearchAlgorithm = {
  name: "bm25-cjk",
  description:
    "Lucene BM25 with CJK 2-gram fallback and compound-identifier splitting.",
  score(docs: SearchDoc[], query: string): ScoredBlock[] {
    if (docs.length === 0) return [];
    const { groups, terms } = parseQuery(query);
    if (groups.length === 0 || terms.length === 0) {
      return docs.map((d) => ({ ref: d.ref, score: 0 }));
    }

    const n = docs.length;
    const lowered = docs.map((d) => d.text.toLowerCase());
    const qualified = lowered.map((txt) =>
      groups.some((g) => docMatchesGroup(txt, g)),
    );
    if (!qualified.some(Boolean)) {
      return docs.map((d) => ({ ref: d.ref, score: 0 }));
    }

    const lengths = lowered.map(estimateDocLength);
    let totalLen = 0;
    for (const l of lengths) totalLen += l;
    const avgdl = Math.max(1, totalLen / n);

    const tfsByTerm: number[][] = new Array(terms.length);
    const dfs: number[] = new Array(terms.length).fill(0);
    for (let tIdx = 0; tIdx < terms.length; tIdx++) {
      const needle = terms[tIdx]!.term;
      const counts = new Array<number>(n);
      let df = 0;
      for (let dIdx = 0; dIdx < n; dIdx++) {
        const tf = countOccurrences(lowered[dIdx]!, needle);
        counts[dIdx] = tf;
        if (tf > 0) df++;
      }
      tfsByTerm[tIdx] = counts;
      dfs[tIdx] = df;
    }

    return docs.map((doc, dIdx) => {
      if (!qualified[dIdx]) return { ref: doc.ref, score: 0 };
      const dl = lengths[dIdx]!;
      const norm = 1 - BM25_B + BM25_B * (dl / avgdl);
      let score = 0;
      for (let tIdx = 0; tIdx < terms.length; tIdx++) {
        const tf = tfsByTerm[tIdx]![dIdx]!;
        if (tf <= 0) continue;
        const df = dfs[tIdx]!;
        const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
        const denom = tf + BM25_K1 * norm;
        const bm25 = (idf * tf * (BM25_K1 + 1)) / denom;
        score += bm25 * terms[tIdx]!.weight;
      }
      return { ref: doc.ref, score };
    });
  },
};
