import type { SearchAlgorithm, SearchDoc, ScoredBlock } from "../types.js";

const BM25_K1 = 1.2;
const BM25_B = 0.75;

const CJK_RUN_RE = /[\u3400-\u9fff\uf900-\ufaff\u{20000}-\u{2ffff}]+/gu;
const LATIN_TOKEN_RE = /[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*/g;

const STOPWORDS: ReadonlySet<string> = new Set([
  "a", "an", "the", "and", "or", "but", "in", "on", "at", "to", "for", "of",
  "with", "by", "from", "as", "is", "are", "was", "were", "be", "been",
  "being", "have", "has", "had", "do", "does", "did", "will", "would",
  "should", "could", "can", "may", "might", "not", "no", "this", "that",
  "these", "those", "it", "its", "we", "you", "they", "he", "she", "i", "my",
  "our", "your", "their", "if", "then", "else", "when", "where", "how",
  "what", "which", "who", "why", "about", "into", "over", "after", "before",
  "between", "under", "above", "just", "also", "so", "than", "too", "very",
  "的", "了", "和", "是", "在", "有", "就", "不", "也", "都", "而", "及",
  "与", "或", "把", "被", "让", "给", "从", "到", "对", "为", "以", "之",
  "吗", "呢", "吧", "啊", "这", "那", "这个", "那个", "什么", "怎么",
  "如何", "为什么", "可以", "需要", "已经", "还是", "但是", "因为", "所以",
  "如果",
]);

type QueryGroup =
  | { kind: "exact"; term: string }
  | { kind: "latin-stem"; full: string; stem: string }
  | {
      kind: "latin-compound";
      full: string;
      parts: string[];
      stems: Array<string | undefined>;
      minHits: number;
    }
  | { kind: "cjk-run"; full: string; bigrams: string[]; minHits: number }
  | { kind: "composite"; full: string; items: QueryGroup[]; minHits: number };

interface WeightedTerm {
  term: string;
  weight: number;
}

function splitCamelAndDigits(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const seg of raw.split(/[._-]+/)) {
    if (!seg) continue;
    const expanded = seg
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .replace(/([A-Za-z])(\d)/g, "$1 $2")
      .replace(/(\d)([A-Za-z])/g, "$1 $2");
    for (const piece of expanded.split(/\s+/)) {
      const lower = piece.toLowerCase();
      if (lower.length >= 2 && !seen.has(lower)) {
        seen.add(lower);
        out.push(lower);
      }
    }
  }
  return out;
}

function undoubleTrailingConsonant(s: string): string {
  return s.replace(/(bb|dd|gg|mm|nn|pp|rr|tt)$/, (m) => m[0]!);
}

function lightEnglishStem(word: string): string {
  if (!/^[a-z]{5,}$/.test(word)) return word;
  if (word.length >= 6 && word.endsWith("ing")) {
    const cand = undoubleTrailingConsonant(word.slice(0, -3));
    if (cand.length >= 4) return cand;
  }
  if (word.endsWith("ied")) {
    const cand = word.slice(0, -3) + "y";
    if (cand.length >= 4) return cand;
  }
  if (word.endsWith("ies")) {
    const cand = word.slice(0, -3) + "y";
    if (cand.length >= 4) return cand;
  }
  if (word.endsWith("ed")) {
    const cand = undoubleTrailingConsonant(word.slice(0, -2));
    if (cand.length >= 4) return cand;
  }
  if (/(?:shes|ches|xes|zes|sses)$/.test(word)) {
    const cand = word.slice(0, -2);
    if (cand.length >= 4) return cand;
  }
  if (word.endsWith("s") && !/(?:ss|us|is)$/.test(word)) {
    const cand = word.slice(0, -1);
    if (cand.length >= 4) return cand;
  }
  return word;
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
  rawLatin: string,
  addTerm: (term: string, weight: number) => void,
): QueryGroup {
  const full = rawLatin.toLowerCase();
  const splitParts = splitCamelAndDigits(rawLatin);
  const nonStopParts = splitParts.filter((p) => !STOPWORDS.has(p));
  const parts = nonStopParts.length > 0 ? nonStopParts : splitParts;

  if (parts.length >= 2) {
    const minHits = Math.ceil(parts.length * 0.6);
    addTerm(full, 1.5);
    const stems: Array<string | undefined> = [];
    for (const p of parts) {
      addTerm(p, 0.7);
      const stem = lightEnglishStem(p);
      if (stem !== p) {
        addTerm(stem, 0.5);
        stems.push(stem);
      } else {
        stems.push(undefined);
      }
    }
    return { kind: "latin-compound", full, parts, stems, minHits };
  }

  addTerm(full, 1.0);
  const stem = lightEnglishStem(full);
  if (stem !== full) {
    addTerm(stem, 0.6);
    return { kind: "latin-stem", full, stem };
  }
  return { kind: "exact", term: full };
}

function parseQuery(query: string): {
  groups: QueryGroup[];
  terms: WeightedTerm[];
} {
  const allTokens = query
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);
  const filteredTokens = allTokens.filter((t) => !STOPWORDS.has(t.toLowerCase()));
  const rawTokens = filteredTokens.length > 0 ? filteredTokens : allTokens;

  const groups: QueryGroup[] = [];
  const weightByTerm = new Map<string, number>();
  const addTerm = (term: string, weight: number) => {
    const prev = weightByTerm.get(term);
    if (prev === undefined || weight > prev) {
      weightByTerm.set(term, weight);
    }
  };

  for (const raw of rawTokens) {
    const rawLower = raw.toLowerCase();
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
      groups.push({ kind: "exact", term: rawLower });
      addTerm(rawLower, 1.0);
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
      groups.push({ kind: "exact", term: rawLower });
      addTerm(rawLower, 1.0);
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
      groups.push({ kind: "exact", term: rawLower });
      addTerm(rawLower, 1.0);
      continue;
    }
    if (kept.length === 1) {
      const single = kept[0]!;
      if (single.kind === "cjk" && Array.from(single.text).length < 2) {
        groups.push({ kind: "exact", term: rawLower });
        addTerm(rawLower, 1.0);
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
    addTerm(rawLower, 1.5);
    groups.push({
      kind: "composite",
      full: rawLower,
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
  if (group.kind === "latin-stem") {
    return docLower.includes(group.full) || docLower.includes(group.stem);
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
    for (let i = 0; i < group.parts.length; i++) {
      const part = group.parts[i]!;
      const stem = group.stems[i];
      if (docLower.includes(part) || (stem !== undefined && docLower.includes(stem))) {
        hits++;
      }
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
