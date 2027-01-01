import { archiveIndexSnapshot } from "./archive-search-index.js";
import { recallSnapshot } from "./context-feedback.js";
import { coldPrefetchSnapshot } from "./storage/block-prefetch.js";

// One proxy process, independent of persisted session statistics. No keys,
// prompts, per-session events or content are retained for the dashboard.
let predictions = 0;
let selected = 0;
let searches = 0;
let elapsed = 0;
const recent = new Float64Array(128);

export function recordPrediction(found: boolean): void {
    predictions++;
    if (found) selected++;
}

export function recordSearchDuration(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    recent[searches % recent.length] = ms;
    searches++;
    elapsed += ms;
}

export function retrievalSnapshot(startedAt: number, defaults?: { prefetch?: boolean; proactiveRecall?: boolean }) {
    const index = archiveIndexSnapshot();
    const cold = coldPrefetchSnapshot();
    const hits = index.hits + cold.hits;
    const unused = index.unused + cold.unused;
    const settled = hits + unused;
    // A fully prepared candidate is not a miss while it can still be used.
    // In particular, cancellation or an already warm row never enters this denominator.
    const sorted = recent.slice(0, Math.min(searches, recent.length)).sort();
    return {
        startedAt,
        defaults: { prefetch: defaults?.prefetch === true, proactiveRecall: defaults?.proactiveRecall === true },
        prefetch: {
            predictions, selected, completed: index.completed + cold.completed,
            hits, unused, pending: index.pending + cold.pending,
            hitPct: settled ? hits * 100 / settled : null,
            unusedPct: settled ? unused * 100 / settled : null,
            index, cold,
        },
        recall: recallSnapshot(),
        search: {
            count: searches, averageMs: searches ? elapsed / searches : null,
            p95Ms: sorted.length ? sorted[Math.ceil(sorted.length * 0.95) - 1]! : null,
            window: recent.length,
        },
        estimatedBytes: index.estimatedBytes + cold.bytes,
    };
}
