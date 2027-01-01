import type { evaluatePrefetch } from "./prefetch.js";
import type { evaluateStateTracking } from "./state-tracking.js";
import type { evaluateHistoryReplay } from "./history-replay.js";

/** Offline measurements. Unknown quantities stay null through JSON and render
 *  as N/A. A measured zero is distinct from an unobserved stage or cost. */
interface StageTokens {
    ingestCleanSavedTokens: number;
    ccrSavedTokens: number;
    batchPruneSavedTokens: number;
    foldSavedTokens: number;
    nudgeReplayAddedTokens: number;
}

interface CacheSample {
    promptTokens: number;
    cachedTokens: number;
}

interface RetrySample {
    attempts: number;
    inputTokens: number;
    outputTokens: number;
}

const emptyFidelity = {
    errorOutputsTotal: 0, errorOutputsPreserved: 0, finalErrorsVerbatim: 0,
    finalErrorSignalsTotal: 0, finalErrorSignalsRetained: 0,
    previewFactsTotal: 0, previewFactsRetained: 0,
    secretsInjected: 0, secretsRedacted: 0, benignSamples: 0, secretFalsePositives: 0,
    relativeDatesTotal: 0, relativeDatesGrounded: 0,
    auditBadCasesTotal: 0, auditBadCasesDetected: 0, auditGoodCasesTotal: 0, auditGoodCasesFalsePositive: 0,
};

interface Measurements {
    id: string;
    title: string;
    durationMs: number;
    failures: string[];
    efficiency?: { rawTokens: number; finalTokens: number; stages: Partial<StageTokens> };
    cacheStability?: { prefixByteChecks: number; prefixByteMatches: number };
    /** Observed upstream usage and synthetic decoder fixtures never share a denominator. */
    cacheUsage?: CacheSample;
    fixtureCacheUsage?: CacheSample;
    retryUsage?: RetrySample;
    prefetch?: ReturnType<typeof evaluatePrefetch>;
    stateTracking?: Omit<ReturnType<typeof evaluateStateTracking>, "failures">;
    history?: Omit<ReturnType<typeof evaluateHistoryReplay>, "failures">;
    fidelity?: Partial<typeof emptyFidelity>;
    recovery?: {
        archivedItemsTotal: number;
        losslessExactMatches: number;
        rawExactMatches: number;
        fullRetrieveTokens?: number | null;
        slicedRetrieveTokens?: number | null;
    };
}

function pct(numerator: number, denominator: number): number | null {
    return denominator > 0 ? Number(((numerator / denominator) * 100).toFixed(2)) : null;
}

function fidelityRates(f: typeof emptyFidelity) {
    return {
        errorPreservationPct: pct(f.errorOutputsPreserved, f.errorOutputsTotal),
        finalErrorSignalPct: pct(f.finalErrorSignalsRetained, f.finalErrorSignalsTotal),
        finalErrorVerbatimPct: pct(f.finalErrorsVerbatim, f.errorOutputsTotal),
        previewFactRetentionPct: pct(f.previewFactsRetained, f.previewFactsTotal),
        secretRedactionPct: pct(f.secretsRedacted, f.secretsInjected),
        secretFalsePositives: f.benignSamples || f.secretFalsePositives ? f.secretFalsePositives : null,
        dateGroundingPct: pct(f.relativeDatesGrounded, f.relativeDatesTotal),
        auditDetectionPct: pct(f.auditBadCasesDetected, f.auditBadCasesTotal),
        auditFalsePositivePct: pct(f.auditGoodCasesFalsePositive, f.auditGoodCasesTotal),
    };
}

function cacheTotals(samples: readonly CacheSample[]) {
    if (!samples.length) return null;
    const promptTokens = samples.reduce((n, s) => n + s.promptTokens, 0);
    const cachedTokens = samples.reduce((n, s) => n + s.cachedTokens, 0);
    return { promptTokens, cachedTokens, cacheHitPct: pct(cachedTokens, promptTokens) };
}

function retrieveCosts(full: number | null, sliced: number | null) {
    return {
        fullRetrieveTokens: full,
        slicedRetrieveTokens: sliced,
        sliceSavingsPct: full !== null && sliced !== null ? pct(full - sliced, full) : null,
    };
}

export function scenarioResult(m: Measurements) {
    const input = m.efficiency;
    const stages = input?.stages;
    const f = { ...emptyFidelity, ...m.fidelity };
    const { prefixByteChecks = 0, prefixByteMatches = 0 } = m.cacheStability ?? {};
    const { archivedItemsTotal = 0, losslessExactMatches = 0, rawExactMatches = 0 } = m.recovery ?? {};
    return {
        id: m.id, title: m.title, durationMs: m.durationMs, passed: m.failures.length === 0, failures: m.failures,
        efficiency: {
            rawTokens: input?.rawTokens ?? null,
            finalTokens: input?.finalTokens ?? null,
            tokenReductionPct: input ? pct(input.rawTokens - input.finalTokens, input.rawTokens) : null,
            stages: {
                ingestCleanSavedTokens: stages?.ingestCleanSavedTokens ?? null,
                ccrSavedTokens: stages?.ccrSavedTokens ?? null,
                batchPruneSavedTokens: stages?.batchPruneSavedTokens ?? null,
                foldSavedTokens: stages?.foldSavedTokens ?? null,
                nudgeReplayAddedTokens: stages?.nudgeReplayAddedTokens ?? null,
            },
        },
        cacheStability: { prefixByteChecks, prefixByteMatches, prefixStabilityPct: pct(prefixByteMatches, prefixByteChecks) },
        cacheUsage: m.cacheUsage ? cacheTotals([m.cacheUsage]) : null,
        fixtureCacheUsage: m.fixtureCacheUsage ? cacheTotals([m.fixtureCacheUsage]) : null,
        retryUsage: m.retryUsage ?? null,
        ...(m.prefetch && { prefetch: m.prefetch }),
        ...(m.stateTracking && { stateTracking: m.stateTracking }),
        ...(m.history && { history: m.history }),
        fidelity: { ...f, ...fidelityRates(f) },
        recovery: {
            archivedItemsTotal, losslessExactMatches, losslessRecoveryPct: pct(losslessExactMatches, archivedItemsTotal),
            rawExactMatches, rawRecoveryPct: pct(rawExactMatches, archivedItemsTotal),
            ...retrieveCosts(m.recovery?.fullRetrieveTokens ?? null, m.recovery?.slicedRetrieveTokens ?? null),
        },
    };
}

export type ScenarioResult = ReturnType<typeof scenarioResult>;

export function aggregateSuiteReport(scenarios: readonly ScenarioResult[], totalDurationMs: number) {
    const f = { ...emptyFidelity };
    const keys = Object.keys(f) as (keyof typeof f)[];
    let sumReduction = 0, compressionSamples = 0;
    let prefixChecks = 0, prefixMatches = 0;
    let archivedTotal = 0, losslessMatches = 0, rawExactMatches = 0;
    let retrievePairs = 0, fullRetTok = 0, sliceRetTok = 0;
    let retryUsage: RetrySample | null = null;
    const upstream: CacheSample[] = [];
    const fixtures: CacheSample[] = [];

    for (const s of scenarios) {
        const { rawTokens, finalTokens } = s.efficiency;
        if (rawTokens !== null && rawTokens > 0 && finalTokens !== null) {
            sumReduction += (rawTokens - finalTokens) / rawTokens;
            compressionSamples++;
        }
        prefixChecks += s.cacheStability.prefixByteChecks;
        prefixMatches += s.cacheStability.prefixByteMatches;
        if (s.cacheUsage) upstream.push(s.cacheUsage);
        if (s.fixtureCacheUsage) fixtures.push(s.fixtureCacheUsage);
        if (s.retryUsage) {
            retryUsage ??= { attempts: 0, inputTokens: 0, outputTokens: 0 };
            retryUsage.attempts += s.retryUsage.attempts;
            retryUsage.inputTokens += s.retryUsage.inputTokens;
            retryUsage.outputTokens += s.retryUsage.outputTokens;
        }
        for (const key of keys) f[key] += s.fidelity[key] ?? 0;
        archivedTotal += s.recovery.archivedItemsTotal;
        losslessMatches += s.recovery.losslessExactMatches;
        rawExactMatches += s.recovery.rawExactMatches;
        // A failed or absent slice cannot claim 100% savings against a full result.
        const { fullRetrieveTokens, slicedRetrieveTokens } = s.recovery;
        if (fullRetrieveTokens !== null && fullRetrieveTokens > 0 && slicedRetrieveTokens !== null) {
            retrievePairs++;
            fullRetTok += fullRetrieveTokens;
            sliceRetTok += slicedRetrieveTokens;
        }
    }

    return {
        schemaVersion: "metrics-v3",
        generatedAt: new Date().toISOString(),
        totalDurationMs: Number(totalDurationMs.toFixed(2)),
        allPassed: scenarios.length > 0 && scenarios.every((s) => s.passed),
        scenarios: [...scenarios],
        aggregate: {
            compressionSamples,
            avgTokenReductionPct: pct(sumReduction, compressionSamples),
            prefixChecks, prefixMatches, prefixStabilityPct: pct(prefixMatches, prefixChecks),
            cacheUsage: cacheTotals(upstream),
            fixtureCacheUsage: cacheTotals(fixtures),
            retryUsage,
            ...fidelityRates(f),
            archivedTotal, losslessMatches, losslessRecoveryPct: pct(losslessMatches, archivedTotal),
            rawExactMatches, rawRecoveryPct: pct(rawExactMatches, archivedTotal),
            retrievePairs,
            ...retrieveCosts(retrievePairs ? fullRetTok : null, retrievePairs ? sliceRetTok : null),
        },
    };
}

const percent = (n: number | null) => n === null ? "N/A" : `${n}%`;
const pair = (a: number | null, b: number | null) => a === null && b === null ? "N/A" : `${a ?? "N/A"} → ${b ?? "N/A"}`;
const cache = (s: ReturnType<typeof cacheTotals>) => s ? `${percent(s.cacheHitPct)} (${s.cachedTokens}/${s.promptTokens})` : "N/A";
const retries = (r: RetrySample | null) => r ? `${r.attempts} attempts, ${r.inputTokens} in / ${r.outputTokens} out` : "N/A";

export function formatMarkdownReport(report: ReturnType<typeof aggregateSuiteReport>): string {
    const a = report.aggregate;
    const passed = report.scenarios.filter(s => s.passed).length;
    const lines = [
        "# billion-context offline benchmarks · Metrics v3", "",
        `**${report.allPassed ? "PASS" : "FAIL"}** · ${passed}/${report.scenarios.length} scenarios · ${report.totalDurationMs} ms`,
        "",
        "Input and retrieve sizes estimate message text tokens. The long-session case measures its final turn. N/A means unmeasured.",
        "",
        `- Mean input reduction **${percent(a.avgTokenReductionPct)}** across ${a.compressionSamples} measured scenarios`,
        `- Byte-identical replay **${percent(a.prefixStabilityPct)}** across ${a.prefixChecks} checks`,
        `- Upstream cache hit **${cache(a.cacheUsage)}** · Synthetic SSE cache fixture **${cache(a.fixtureCacheUsage)}**`,
        `- Retrieve output, full → slice **${pair(a.fullRetrieveTokens, a.slicedRetrieveTokens)}** · Savings **${percent(a.sliceSavingsPct)}** across ${a.retrievePairs} paired checks`,
        `- Upstream retry tokens **${retries(a.retryUsage)}**`,
        "",
        "## Fidelity", "",
        `- CCR error exemption **${percent(a.errorPreservationPct)}** · Final error signals **${percent(a.finalErrorSignalPct)}** · Final error logs verbatim **${percent(a.finalErrorVerbatimPct)}**`,
        `- Preview facts **${percent(a.previewFactRetentionPct)}** · SHA-256 match against archive input **${percent(a.losslessRecoveryPct)}** and raw output **${percent(a.rawRecoveryPct)}** across ${a.archivedTotal} checks`,
        `- Credential redaction **${percent(a.secretRedactionPct)}** · False positives **${a.secretFalsePositives ?? "N/A"}** · Date grounding **${percent(a.dateGroundingPct)}**`,
        `- Summary audit detection **${percent(a.auditDetectionPct)}** · False-positive rate **${percent(a.auditFalsePositivePct)}**`,
        "",
        "## Scenarios", "",
        "| Scenario | Status | Input → final | Reduction | Byte replay | Full → slice | Archive match | Raw match | Duration |",
        "| --- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ];
    for (const s of report.scenarios) {
        const e = s.efficiency, r = s.recovery;
        const cells = [
            `\`${s.id}\``, s.passed ? "PASS" : "FAIL", pair(e.rawTokens, e.finalTokens), percent(e.tokenReductionPct),
            percent(s.cacheStability.prefixStabilityPct), pair(r.fullRetrieveTokens, r.slicedRetrieveTokens),
            percent(r.losslessRecoveryPct), percent(r.rawRecoveryPct), `${s.durationMs.toFixed(1)} ms`,
        ];
        lines.push(`| ${cells.join(" | ")} |`);
    }
    for (const { prefetch: p } of report.scenarios) {
        if (!p) continue;
        lines.push(
            "", "## Synthetic prefetch", "",
            `A hit means at least one matching read in a turn. ${p.readTurns}/${p.turns} turns read an archive. Demand alone uses ${p.demandBytes} logical bytes.`,
            "Each policy reads whole archived items, including unused predictions. Physical I/O is unmeasured.",
            "",
            "| Policy | Hit turns | Prefetched bytes | Wasted bytes | Miss bytes | Read amplification |",
            "| --- | ---: | ---: | ---: | ---: | ---: |",
        );
        for (const [policy, s] of [
            ["Ranked Top 1", p.ranked1], ["Ranked Top 3", p.ranked3],
            ["Recent 1", p.recent1], ["Recent 3", p.recent3],
        ] as const) {
            const cells = [
                policy, s.hitPct === null ? "N/A" : `${percent(s.hitPct)} (${s.hitTurns}/${p.readTurns})`,
                s.prefetchedBytes, s.wastedBytes, s.missedBytes,
                s.readAmplification === null ? "N/A" : `${s.readAmplification.toFixed(2)}×`,
            ];
            lines.push(`| ${cells.join(" | ")} |`);
        }
    }
    for (const { stateTracking: t } of report.scenarios) {
        if (!t) continue;
        lines.push(
            "", "## Synthetic decision tracking", "",
            "Four search points repeated with two authored summaries (with and without the value). Earlier settings tie on keyword frequency. The final distractor repeats the key.",
            "", "| Search by key | Probes | Latest top 1 | Latest top 3 | Stale first | Missing |",
            "| --- | ---: | ---: | ---: | ---: | ---: |",
            ...([["Baseline", t.baseline], ["With user history", t]] as const).map(([name, r]) =>
                `| ${name} | ${r.probes} | ${r.top1} | ${r.top3} | ${r.staleFirst} | ${r.missing} |`),
            "",
            `Named instructions (separate probes) — top 1 ${t.natural.baseline}/${t.natural.probes} without history, ${t.natural.top1}/${t.natural.probes} with history. Edits ${t.natural.edit}/2, withdrawals ${t.natural.undo}/2, rollbacks ${t.natural.rollback}/2.`,
            `Negative controls: ${t.controls.changed}/${t.controls.probes} unintended changes to the first result for ambiguous corrections, status lines or live updates.`,
            "", "Visibility counts the decision in its own summary or a verified note. No model answers or upstream cache hits measured.",
            "", "| Boundary recall | Immediate / 6 | Delayed / 2 | Notes | Added text tokens (est.) | Replay / 8 | Prefix changes on expiry |",
            "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
        );
        for (const mode of ["off", "on"] as const) {
            const r = t[mode];
            lines.push(`| ${mode} | ${r.immediate} | ${r.delayed} | ${r.notes} | ${r.addedTokens} | ${r.replayMatches} | ${r.expiryChanges} |`);
        }
    }
    for (const { history: h } of report.scenarios) {
        if (!h) continue;
        lines.push(
            "", "## Local history replay", "",
            `${h.sessionCount} multi-block sessions (${h.emptySessions} without messages). Queries reconstructed from file reads.`,
            `Excluded ${h.excludedFiles} ambiguous, unsupported or unconfirmed write targets and skipped ${h.skippedSnapshots} inconsistent or overlapping read snapshots.`,
            "Latest successful write scored by owning block. Groups overlap. End-of-session checks are separate from read-time snapshots.",
            "", "| Cohort | Ranking | Sessions | Probes | Top 1 | Top 3 | Stale first | Top 1 miss | Absent |",
            "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        );
        for (const [name, group] of Object.entries(h.groups)) {
            const { probes, sessions } = group;
            const count = (n: number) => `${n} (${percent(pct(n, probes))})`;
            for (const mode of ["baseline", "current"] as const) {
                const r = group[mode];
                lines.push(`| ${name} | ${mode} | ${sessions} | ${probes} | ${count(r.top1)} | ${count(r.top3)} | ${count(r.staleFirst)} | ${count(probes - r.top1)} | ${r.missing} |`);
            }
        }
        lines.push("", `Shared terms with a different first result: ${h.shared.changedFirst}/${h.shared.probes}. Of these, ${h.shared.matchesLastWrite} match a verified last write. Other changes are unlabelled.`);
    }
    const failed = report.scenarios.filter((s) => !s.passed);
    if (failed.length) {
        lines.push("", "## Failures", "");
        for (const s of failed) lines.push(`- **${s.id}** — ${s.failures.join(" · ")}`);
    }
    return lines.join("\n");
}
