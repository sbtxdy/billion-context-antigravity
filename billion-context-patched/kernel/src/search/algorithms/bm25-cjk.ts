import type { SearchAlgorithm, SearchDoc, ScoredBlock } from "../types.js";

const BM25_K1 = 1.2;
const BM25_B = 0.75;

const CJK_RUN_RE = /[\u3400-\u9fff\uf900-\ufaff\u{20000}-\u{2ffff}]+/gu;
const LATIN_TOKEN_RE = /[a-z0-9]+(?:[._-][a-z0-9]+)*/g;

type QueryGroup =
  | { kind: "exact"; term: string }
  | { kind: "latin-compound"; full: string; parts: string[]; minHits: number }
  | { kind: "cjk-run"; full: string; bigrams: string[]; minHits: number };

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

function estimateDocLength(lowerText: string): number {
  let len = 0;
  const cjk = lowerText.match(CJK_RUN_RE);
  if (cjk) {
    for (const run of cjk) {
      len += Array.from(run).length;
    }
  }
  const latin = lowerText.match(/[a-z0-9]+/g);
  if (latin) {
    len += latin.length;
  }
  return Math.max(1, len);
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
    let extractedAny = false;

    CJK_RUN_RE.lastIndex = 0;
    let cjkMatch: RegExpExecArray | null;
    while ((cjkMatch = CJK_RUN_RE.exec(raw)) !== null) {
      extractedAny = true;
      const run = cjkMatch[0];
      const chars = Array.from(run);
      if (chars.length <= 2) {
        groups.push({ kind: "exact", term: run });
        addTerm(run, 1.0);
      } else {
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
        groups.push({ kind: "cjk-run", full: run, bigrams, minHits });
        addTerm(run, 1.5);
        for (const bg of bigrams) addTerm(bg, 0.7);
      }
    }

    LATIN_TOKEN_RE.lastIndex = 0;
    let latMatch: RegExpExecArray | null;
    while ((latMatch = LATIN_TOKEN_RE.exec(raw)) !== null) {
      extractedAny = true;
      const full = latMatch[0];
      const parts = Array.from(
        new Set(full.split(/[._-]+/).filter((p) => p.length >= 2)),
      );
      if (parts.length >= 2) {
        const minHits = Math.ceil(parts.length * 0.6);
        groups.push({ kind: "latin-compound", full, parts, minHits });
        addTerm(full, 1.5);
        for (const p of parts) addTerm(p, 0.7);
      } else {
        groups.push({ kind: "exact", term: full });
        addTerm(full, 1.0);
      }
    }

    if (!extractedAny) {
      groups.push({ kind: "exact", term: raw });
      addTerm(raw, 1.0);
    }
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
    const lengths = lowered.map(estimateDocLength);
    let totalLen = 0;
    for (const l of lengths) totalLen += l;
    const avgdl = Math.max(1, totalLen / n);

    const qualified = lowered.map((txt) =>
      groups.some((g) => docMatchesGroup(txt, g)),
    );
    if (!qualified.some(Boolean)) {
      return docs.map((d) => ({ ref: d.ref, score: 0 }));
    }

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
