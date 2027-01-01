import type { ContextFeedbackSummary } from "../context-feedback.js";

/** The client embeds this function verbatim. Only fixed labels and numeric
 *  aggregates are shared between the dashboard and the masked report. */
export function renderContextFeedback(
    feedback: ContextFeedbackSummary | undefined,
    t: (key: string, vars?: Record<string, number | string>) => string,
    escapeHtml?: (s: string) => string,
): string {
    if (!feedback) return "";
    const title = t("det.feedback_title");
    const reads = t("det.feedback_reads", { n: Number(feedback.effectiveReads) });
    const rates: string[] = [];
    for (const kind of ["shell", "read", "search", "web", "other"] as const) {
        const tool = feedback.tools.find((e) => e.kind === kind);
        if (!tool || !(tool.archived > 0)) continue;
        const pct = (100 * tool.reused / tool.archived).toFixed(1);
        rates.push(t("det.feedback_rate", {
            kind: t("det.feedback_" + kind), reused: Number(tool.reused), archived: Number(tool.archived), pct,
        }));
    }
    const reuse = rates.length ? t("det.feedback_reuse", { n: Number(feedback.toolWindow) }) + " · " + rates.join(" · ") : "";
    const columns = [t("det.feedback_layer"), t("det.feedback_saved"), t("det.feedback_returned"), t("det.feedback_net")];
    const rows = (["ccr", "prune", "fold"] as const).map((layer) => {
        const { saved, returned, net } = feedback.layers[layer];
        return [t("det.feedback_" + layer), String(Number(saved)), String(Number(returned)), String(Number(net))];
    });
    const sections: string[] = [];
    function section(title: string, subtitle: string, intro: string, columns: string[], rows: string[][], note: string) {
        if (!escapeHtml) {
            const line = (cells: string[]) => "| " + cells.join(" | ") + " |";
            sections.push(["## " + title, "", subtitle, ...(intro ? ["", intro] : []), "",
                line(columns), "|---|" + "---:|".repeat(columns.length - 1), ...rows.map(line), "", note].join("\n"));
            return;
        }
        const row = (cells: string[], tag: "th" | "td") => "<tr>" + cells.map((cell, i) =>
            "<" + tag + (i ? ' class="num"' : "") + ">" + escapeHtml(cell) + "</" + tag + ">").join("") + "</tr>";
        sections.push('<div class="card" style="margin-top:16px"><div class="card-h"><span>' + escapeHtml(title)
            + '</span><span class="hint">' + escapeHtml(subtitle) + '</span></div><div class="card-b">'
            + (intro ? '<div class="small" style="margin-bottom:8px">' + escapeHtml(intro) + "</div>" : "")
            + '<div style="overflow:auto"><table class="mini"><thead>' + row(columns, "th")
            + "</thead><tbody>" + rows.map((cells) => row(cells, "td")).join("")
            + '</tbody></table></div><div class="dim small">' + escapeHtml(note) + "</div></div></div>");
    }

    const retry = feedback.retry;
    if (feedback.effectiveReads || rates.length || retry || Object.values(feedback.layers).some(layer => layer.saved || layer.returned)) {
        const cost = retry ? t("det.feedback_retries", {
            n: Number(retry.attempts), inputSamples: Number(retry.inputSamples), outputSamples: Number(retry.outputSamples),
            input: retry.inputSamples ? Number(retry.input) : t("det.adapt_empty"),
            output: retry.outputSamples ? Number(retry.output) : t("det.adapt_empty"),
        }) : "";
        section(title, reads, [reuse, cost].filter(Boolean).join(" · "), columns, rows, t("det.feedback_note"));
    }
    const snapshot = feedback.adaptive;
    if (snapshot && (snapshot.mode === "observe" || snapshot.mode === "active")) {
        const ratio = (count: number, total: number) => total > 0 ? Number(count) + "/" + Number(total) : t("det.adapt_empty");
        let samples = t("det.adapt_samples", {
            coverage: ratio(snapshot.usageSamples, snapshot.usageWindow), warm: Number(snapshot.warmRun), reuse: ratio(snapshot.shellReused, snapshot.shellSamples),
        });
        const views = snapshot.commandPreviews;
        if (views && views.samples > 0) {
            const action = snapshot.mode === "observe"
                ? t(views.pause ? "det.adapt_preview_suggest_pause" : "det.adapt_preview_suggest_keep")
                : t(views.pause ? "det.adapt_preview_paused" : "det.adapt_preview_allowed");
            samples += " · " + t("det.adapt_preview_reads", { reuse: ratio(views.reused, views.samples), action });
        }
        const options = [
            [t("det.adapt_floor"), String(Number(snapshot.baseFloor)), String(Number(snapshot.proposedFloor))],
            [t("det.adapt_horizon"), String(Number(snapshot.baseHorizon)), String(Number(snapshot.proposedHorizon))],
        ];
        if (snapshot.prune) options.push([t("det.adapt_prune"), String(Number(snapshot.prune.baseline)), String(Number(snapshot.prune.proposed))]);
        const estimate = t("det.adapt_ingress", { n: Number(snapshot.extraArchives), tokens: Number(snapshot.extraSaved) });
        section(t("det.adapt_title"), snapshot.mode === "observe" ? t("det.adapt_observe") : t("det.adapt_active"), samples,
            [t("det.adapt_metric"), t("det.adapt_base"), t("det.adapt_proposed")], options, estimate + t("det.adapt_note"));
    }
    return sections.join(escapeHtml ? "" : "\n\n");
}
