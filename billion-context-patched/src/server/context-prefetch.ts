import { warmArchiveIndex } from "../archive-search-index.js";
import { predictArchive } from "../context-prediction.js";
import { recordPrediction } from "../retrieval-metrics.js";
import { blockContentSnapshot, LazyBlockContents } from "../session-lazy.js";
import type { Session } from "../session.js";
import type { Prepared } from "./prepared.js";

// The timer queues only a bounded in-memory ranking pass. A cold hit uses a
// separate read-only worker, never a synchronous lazy getter on the relay.
const pending = new WeakMap<Session, AbortController>();
let scheduled = 0;

export function scheduleContextPrefetch(
    prepared: Prepared, client: AbortSignal, foldEpoch: number,
): (() => void) | undefined {
    const { session } = prepared;
    if (!prepared.prefetchContext || prepared.protocol !== "google" || !prepared.compressInjected ||
        prepared.pluginMode || prepared.countTokensProbe || prepared.sidePassthrough || prepared.continuationReplay ||
        session.inFlight !== 1 || client.aborted || scheduled >= 4 || pending.has(session)) return;
    const seq = session.transient?.sendSeq;
    const contents = session.blockContents;
    const state = session.state;
    const controller = new AbortController();
    pending.set(session, controller);
    scheduled++;
    const finish = () => {
        client.removeEventListener("abort", cancel);
        if (pending.get(session) !== controller) return;
        pending.delete(session);
        scheduled--;
    };
    const cancel = () => {
        if (pending.get(session) !== controller) return;
        clearImmediate(timer);
        controller.abort();
        finish();
    };
    const timer = setImmediate(async () => {
        try {
            if (client.aborted || controller.signal.aborted || session.inFlight !== 1 ||
                session.state !== state || session.blockContents !== contents || session.transient?.sendSeq !== seq ||
                (session.transient?.foldEpoch ?? 0) !== foldEpoch) return;
            const target = predictArchive(session, prepared.originalMessages);
            recordPrediction(target !== undefined);
            if (!target) return;
            if ("entry" in target) {
                const raw = session.contentStore?.byHash[target.entry.hash];
                if (raw) warmArchiveIndex(target.entry, raw);
            } else if (contents instanceof LazyBlockContents && contents.isDropped) {
                // No speculative full restore on a missing or oversized block.
                await contents.prefetchSnapshot(target.block.blockId, controller.signal);
            } else {
                const view = blockContentSnapshot(contents, target.block)?.full;
                if (view) warmArchiveIndex(view, view.text);
            }
        } catch {
            // Speculation must never reject the real request. On demand the
            // regular reader still checks and reports actual storage errors.
        } finally {
            finish();
        }
    });
    timer.unref();
    client.addEventListener("abort", cancel, { once: true });
    return cancel;
}
