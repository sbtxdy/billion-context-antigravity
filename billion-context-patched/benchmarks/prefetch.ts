import type { SearchDoc } from "acp-kernel";
import { rankSearchCandidates } from "../src/search-ranking.js";

interface Archive {
    ref: string;
    preview: string; // Visible topic + summary or command + preview only.
    bytes: number;   // Logical size of one full archived item.
}
type Event = Archive | { query: string } | { read: string };

function counters() {
    return { hitTurns: 0, prefetchedBytes: 0, wastedBytes: 0, missedBytes: 0 };
}

/** Each turn starts cold. Freeze predictions at the query and score against
 *  subsequent reads up to the next query. A replaced version must miss even
 *  when its ref stayed the same. No raw archives or physical I/O are needed. */
export function evaluatePrefetch(events: readonly Event[]) {
    const visible = new Map<string, Archive>();
    const scores = { ranked1: counters(), ranked3: counters(), recent1: counters(), recent3: counters() };
    let turn: { picks: Record<keyof typeof scores, Archive[]>; reads: Set<Archive> } | undefined;
    let turns = 0, readTurns = 0, demandBytes = 0;

    function settle() {
        if (!turn) return;
        turns++;
        const { reads } = turn;
        if (reads.size) readTurns++;
        for (const item of reads) demandBytes += item.bytes;
        for (const policy of ["ranked1", "ranked3", "recent1", "recent3"] as const) {
            const picks = turn.picks[policy];
            const score = scores[policy];
            if (picks.some(item => reads.has(item))) score.hitTurns++;
            for (const item of picks) {
                score.prefetchedBytes += item.bytes;
                if (!reads.has(item)) score.wastedBytes += item.bytes;
            }
            for (const item of reads) if (!picks.includes(item)) score.missedBytes += item.bytes;
        }
    }

    for (const event of events) {
        if ("ref" in event) {
            visible.delete(event.ref); // Move the new version to the end for the recency baseline.
            visible.set(event.ref, { ...event });
        } else if ("query" in event) {
            settle();
            const items = [...visible.values()].reverse();
            const docs = items.map(({ ref, preview }): SearchDoc => ({ kind: "block", ref, title: "", text: preview }));
            const terms = event.query.toLowerCase().split(/\s+/).filter(Boolean);
            const { hits } = rankSearchCandidates(docs, event.query, terms);
            const ranked = hits.slice(0, 3).map(hit => visible.get(hit.ref)!);
            const picks = { ranked1: ranked.slice(0, 1), ranked3: ranked, recent1: items.slice(0, 1), recent3: items.slice(0, 3) };
            turn = { picks, reads: new Set() };
        } else {
            const item = visible.get(event.read);
            if (!turn || !item) throw new Error("Prefetch fixture read requires a query and a known archive");
            turn.reads.add(item);
        }
    }
    settle();
    const rate = (hits: number) => readTurns ? Number((100 * hits / readTurns).toFixed(2)) : null;
    const result = (s: ReturnType<typeof counters>) => ({
        ...s, hitPct: rate(s.hitTurns),
        readAmplification: demandBytes ? (s.prefetchedBytes + s.missedBytes) / demandBytes : null,
    });
    return {
        synthetic: true, turns, readTurns, demandBytes,
        ranked1: result(scores.ranked1), ranked3: result(scores.ranked3),
        recent1: result(scores.recent1), recent3: result(scores.recent3),
    };
}

export const prefetchFixture: readonly Event[] = [
    { ref: "b1", preview: "src/cache-ledger.ts Gemini 缓存前缀失效", bytes: 4096 },
    { ref: "b2", preview: "computePrefixDigest 字节边界", bytes: 2048 },
    { ref: "b3", preview: "deploy svc-42 degraded", bytes: 3072 },
    { ref: "b4", preview: "src/relay.ts request timeout", bytes: 1024 },
    { ref: "b5", preview: "Gemini 路由状态", bytes: 512 },
    { ref: "b6", preview: "test computePrefixDigest / computePrefixDigest assertion", bytes: 1536 },
    { query: "Gemini 缓存前缀失效" }, { read: "b1" }, { read: "b1" },
    { query: "computePrefixDigest" }, { read: "b2" }, // A test log outranks the definition.
    { query: "src/relay.ts" }, { read: "b4" },
    { query: "svc-42" }, { read: "b5" }, // The user actually needs routing status.
    { query: "Gemini" }, // No read. Any prefetch on this turn is wasted.
    { query: "src/cache-ledger.ts" },
    { ref: "b1", preview: "src/cache-ledger.ts Gemini 缓存前缀失效修正", bytes: 5120 },
    { read: "b1" },
    { query: "Gemini 缓存前缀失效" }, { read: "b1" }, { read: "b5" },
    { query: "svc-42" }, { read: "b3" },
    { ref: "b7", preview: "svc-42 svc-42 svc-42 recovered", bytes: 768 }, // A future distractor.
    { query: "svc-42" }, { read: "b7" },
];
