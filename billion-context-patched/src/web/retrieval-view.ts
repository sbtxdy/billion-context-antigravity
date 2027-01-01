import type { retrievalSnapshot } from "../retrieval-metrics.js";

// Embedded by the dashboard as a standalone function. Preserve the native
// details element (including focus and open state) across overview refreshes.
export function renderRetrievalMetrics(
    data: ReturnType<typeof retrievalSnapshot> | undefined,
    get: (id: string) => { hidden: boolean; className: string; textContent: string | null } | null,
    t: (key: string, vars?: Record<string, number | string>) => string,
    bytes: (n: number) => string,
    date: (ms: number) => string,
): void {
    const root = get("rt-overview");
    if (!root) return;
    root.hidden = !data;
    if (!data) return;
    const { defaults, prefetch: p, recall, search } = data;
    const none = t("common.none");
    const number = (v: number) => v.toLocaleString("zh-CN");
    const times = (v: number) => t("rt.times", { n: number(v) });
    const pct = (n: number | null) => n === null ? none : n.toFixed(1) + "%";
    const ms = (n: number | null) => n === null ? none : n > 0 && n < 0.01 ? "<0.01 ms" : n.toFixed(2) + " ms";
    const put = (id: string, value: string) => {
        const node = get("rt-" + id);
        if (node && node.textContent !== value) node.textContent = value;
    };
    const state = (id: string, enabled: boolean) => {
        const el = get("rt-" + id + "-state");
        if (!el) return;
        el.className = enabled ? "badge live" : "badge disk";
        el.textContent = enabled ? t("rt.on") : t("rt.off");
    };
    state("prefetch", defaults.prefetch);
    state("recall", defaults.proactiveRecall);
    put("since", t("rt.since", { time: date(data.startedAt) }));
    put("rate", pct(p.hitPct));
    put("forecast", number(p.predictions) + " / " + number(p.completed));
    put("outcome", number(p.hits) + " / " + number(p.pending));
    put("unused", pct(p.unusedPct));
    put("recall", times(recall.injected));
    put("conflicts", times(recall.conflicts));
    put("tokens", number(recall.tokens));
    put("per", recall.injected ? (recall.tokens / recall.injected).toFixed(1) : none);
    put("latency", ms(search.averageMs));
    put("count", times(search.count));
    put("p95", ms(search.p95Ms));
    put("reads", times(p.cold.hits) + " · " + bytes(p.cold.avoidedBytes));
    put("memory", bytes(data.estimatedBytes));
    put("index", bytes(p.index.estimatedBytes));
    put("cold", bytes(p.cold.bytes));
    put("peak", bytes(p.cold.peakBytes));
    put("breakdown", t("rt.breakdown", {
        selected: p.selected, index: p.index.completed, indexHits: p.index.hits,
        cold: p.cold.completed, coldHits: p.cold.hits, unused: p.unused,
    }));
    put("explain", t("rt.explain", { indexSec: p.index.ttlMs / 1000, coldSec: p.cold.ttlMs / 1000 }));
    put("timing", t("rt.timing", { window: search.window }));
}
