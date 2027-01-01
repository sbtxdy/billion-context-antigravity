import { searchBlocks, type SearchDoc, type SearchResult } from "acp-kernel";

interface SearchRanking {
    hits: SearchResult[];
    usedBm25: boolean;
    phrase?: string;
    termFrequency?: Map<string, number>;
    /** Negative when the first ref has stronger query evidence. */
    compareEvidence?: (first: string, second: string) => number;
}

interface Evidence {
    phrase: boolean;
    covered: number;
    chinese: number;
    partialScore: number;
}

const HAN = /\p{Script=Han}/u;
// Bound the *additional* BM25 n-gram pass on large archives. A single lookup
// should not generate a document-by-term matrix for an entire pasted log.
const MAX_SUPPLEMENT_CHARS = 64;

// Only adjust already-matched substring hits. Repeated reads of an obsolete
// version count as one mention. Stable ties keep the existing lexical order.
export function rankHistoryHits<T extends { blockId?: string }>(
    hits: T[], latestId: string, score: (hit: T) => number, repeated?: ReadonlySet<string>,
): T[] {
    const weight = (hit: T) => hit.blockId === latestId ? Infinity
        : hit.blockId && repeated?.has(hit.blockId) ? 1 : score(hit);
    return [...hits].sort((a, b) => weight(b) - weight(a));
}

export function rankSearchCandidates(
    docs: SearchDoc[], query: string, terms: string[], completeCorpus?: () => SearchDoc[],
): SearchRanking {
    const options = { limit: docs.length, minScore: 1e-9 };
    const hits = searchBlocks(docs, query, { ...options, algorithm: "substring" });
    if (!hits.length) {
        const all = completeCorpus?.() ?? docs;
        const fallback = searchBlocks(all, query, { ...options, limit: all.length, algorithm: "bm25-cjk" });
        return { hits: fallback, usedBm25: fallback.length > 0 };
    }
    const distinct = [...new Set(terms)];
    const chinese = new Set(distinct.filter(t => HAN.test(t) && !/[\\/]/.test(t)));
    const mixed = chinese.size > 0 && distinct.some(t => /[a-z]/.test(t));
    if (!hits.length || distinct.length < 2 || (!mixed && chinese.size < 2)) {
        return { hits, usedBm25: false };
    }

    // Score the complete hit set before applying the caller's top-k. Raw
    // occurrence counts are only comparable within the same evidence class.
    const phrase = terms.join(" ");
    const byRef = new Map(hits.map(hit => [hit.ref, hit]));
    const evidence = new Map<string, Evidence>();
    const termFrequency = new Map<string, number>();
    let complete = false;
    for (const doc of docs) {
        if (!byRef.has(doc.ref)) continue;
        const lower = doc.text.toLowerCase();
        const matched = distinct.filter(term => lower.includes(term));
        for (const term of matched) termFrequency.set(term, (termFrequency.get(term) ?? 0) + 1);
        complete ||= matched.length === distinct.length;
        evidence.set(doc.ref, {
            phrase: lower.includes(phrase),
            covered: matched.length,
            chinese: matched.filter(term => chinese.has(term)).length,
            partialScore: 0,
        });
    }

    // If the exact pass found only partial answers, ask the kernel for the
    // Chinese phrases alone. Repeating "Gemini" cannot qualify a line here.
    const supplement = mixed && !complete ? [...chinese].flatMap(t => t.match(/\p{Script=Han}{3,}/gu) ?? []).join(" ") : "";
    let usedBm25 = false;
    if (supplement && supplement.length <= MAX_SUPPLEMENT_CHARS) {
        const candidates = (completeCorpus?.() ?? docs).filter(doc => !evidence.get(doc.ref)?.chinese && HAN.test(doc.text));
        const partial = searchBlocks(candidates, supplement, { ...options, limit: candidates.length, algorithm: "bm25-cjk" });
        for (const hit of partial) {
            const quality = evidence.get(hit.ref) ?? { phrase: false, covered: 0, chinese: 0, partialScore: 0 };
            // One supplementary pass can contribute at most one term, even
            // if the same bigrams occur hundreds of times in the same log.
            evidence.set(hit.ref, { ...quality, covered: quality.covered + 1, partialScore: hit.score });
            if (!byRef.has(hit.ref)) byRef.set(hit.ref, hit);
        }
        usedBm25 = partial.length > 0;
    }
    const compareEvidence = (first: string, second: string) => {
        const a = evidence.get(first)!;
        const b = evidence.get(second)!;
        return Number(b.phrase) - Number(a.phrase)
            || b.covered - a.covered
            || b.chinese - a.chinese
            || Number(b.partialScore > 0) - Number(a.partialScore > 0);
    };
    const ranked = [...byRef.values()].sort((a, b) =>
        compareEvidence(a.ref, b.ref)
        || evidence.get(b.ref)!.partialScore - evidence.get(a.ref)!.partialScore
        || b.score - a.score,
    );
    return { hits: ranked, usedBm25, phrase, compareEvidence, termFrequency: usedBm25 ? undefined : termFrequency };
}
