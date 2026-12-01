/**
 * Metrics v2 evaluation model and Markdown/JSON report formatter for
 * billion-context offline deterministic benchmarks.
 *
 * Four orthogonal dimensions:
 * 1. Compression & Pruning Efficiency (token reduction across pipeline stages)
 * 2. Prompt Cache Prefix Stability (byte-identical replay across rounds & folds)
 * 3. Fidelity & Audit Quality (error preservation, structured preview retention,
 *    credential redaction accuracy, relative date grounding, compress-audit TPR/FPR)
 * 4. Lossless Recovery & Slice Efficiency (SHA-256 exact restore + sliced token savings)
 */

export interface StageTokenBreakdown {
    ingestCleanSavedTokens: number;
    ccrSavedTokens: number;
    batchPruneSavedTokens: number;
    foldSavedTokens: number;
}

export interface EfficiencyMetrics {
    rawTokens: number;
    finalTokens: number;
    tokenReductionPct: number;
    stages: StageTokenBreakdown;
}

export interface CacheStabilityMetrics {
    prefixByteChecks: number;
    prefixByteMatches: number;
    prefixStabilityPct: number;
}

export interface FidelityMetrics {
    errorOutputsTotal: number;
    errorOutputsPreserved: number;
    errorPreservationPct: number;
    previewFactsTotal: number;
    previewFactsRetained: number;
    previewFactRetentionPct: number;
    secretsInjected: number;
    secretsRedacted: number;
    secretFalsePositives: number;
    relativeDatesTotal: number;
    relativeDatesGrounded: number;
    auditBadCasesTotal: number;
    auditBadCasesDetected: number;
    auditGoodCasesTotal: number;
    auditGoodCasesFalsePositive: number;
}

export interface RecoveryMetrics {
    archivedItemsTotal: number;
    losslessExactMatches: number;
    losslessRecoveryPct: number;
    fullRetrieveTokens: number;
    slicedRetrieveTokens: number;
    sliceSavingsPct: number;
}

export interface ScenarioResult {
    id: string;
    title: string;
    durationMs: number;
    passed: boolean;
    failures: string[];
    efficiency: EfficiencyMetrics;
    cacheStability: CacheStabilityMetrics;
    fidelity: FidelityMetrics;
    recovery: RecoveryMetrics;
}

export interface BenchmarkSuiteReport {
    schemaVersion: "metrics-v2";
    generatedAt: string;
    totalDurationMs: number;
    allPassed: boolean;
    scenarios: ScenarioResult[];
    aggregate: {
        avgTokenReductionPct: number;
        prefixStabilityPct: number;
        errorPreservationPct: number;
        previewFactRetentionPct: number;
        secretRedactionPct: number;
        secretFalsePositives: number;
        dateGroundingPct: number;
        auditDetectionPct: number;
        auditFalsePositivePct: number;
        losslessRecoveryPct: number;
        sliceSavingsPct: number;
    };
}

export function pct(numerator: number, denominator: number): number {
    if (denominator <= 0) return 100;
    return Number(((numerator / denominator) * 100).toFixed(2));
}

export function aggregateSuiteReport(scenarios: readonly ScenarioResult[], totalDurationMs: number): BenchmarkSuiteReport {
    let sumReduction = 0;
    let reductionCount = 0;
    let prefixChecks = 0;
    let prefixMatches = 0;
    let errTotal = 0;
    let errPreserved = 0;
    let factsTotal = 0;
    let factsRetained = 0;
    let secInjected = 0;
    let secRedacted = 0;
    let secFp = 0;
    let datesTotal = 0;
    let datesGrounded = 0;
    let badTotal = 0;
    let badDetected = 0;
    let goodTotal = 0;
    let goodFp = 0;
    let archivedTotal = 0;
    let losslessMatches = 0;
    let fullRetTok = 0;
    let sliceRetTok = 0;

    for (const s of scenarios) {
        if (s.efficiency.rawTokens > 0) {
            sumReduction += s.efficiency.tokenReductionPct;
            reductionCount++;
        }
        prefixChecks += s.cacheStability.prefixByteChecks;
        prefixMatches += s.cacheStability.prefixByteMatches;
        errTotal += s.fidelity.errorOutputsTotal;
        errPreserved += s.fidelity.errorOutputsPreserved;
        factsTotal += s.fidelity.previewFactsTotal;
        factsRetained += s.fidelity.previewFactsRetained;
        secInjected += s.fidelity.secretsInjected;
        secRedacted += s.fidelity.secretsRedacted;
        secFp += s.fidelity.secretFalsePositives;
        datesTotal += s.fidelity.relativeDatesTotal;
        datesGrounded += s.fidelity.relativeDatesGrounded;
        badTotal += s.fidelity.auditBadCasesTotal;
        badDetected += s.fidelity.auditBadCasesDetected;
        goodTotal += s.fidelity.auditGoodCasesTotal;
        goodFp += s.fidelity.auditGoodCasesFalsePositive;
        archivedTotal += s.recovery.archivedItemsTotal;
        losslessMatches += s.recovery.losslessExactMatches;
        fullRetTok += s.recovery.fullRetrieveTokens;
        sliceRetTok += s.recovery.slicedRetrieveTokens;
    }

    return {
        schemaVersion: "metrics-v2",
        generatedAt: new Date().toISOString(),
        totalDurationMs: Number(totalDurationMs.toFixed(2)),
        allPassed: scenarios.every((s) => s.passed),
        scenarios: [...scenarios],
        aggregate: {
            avgTokenReductionPct: reductionCount > 0 ? Number((sumReduction / reductionCount).toFixed(2)) : 0,
            prefixStabilityPct: pct(prefixMatches, prefixChecks),
            errorPreservationPct: pct(errPreserved, errTotal),
            previewFactRetentionPct: pct(factsRetained, factsTotal),
            secretRedactionPct: pct(secRedacted, secInjected),
            secretFalsePositives: secFp,
            dateGroundingPct: pct(datesGrounded, datesTotal),
            auditDetectionPct: pct(badDetected, badTotal),
            auditFalsePositivePct: goodTotal > 0 ? Number(((goodFp / goodTotal) * 100).toFixed(2)) : 0,
            losslessRecoveryPct: pct(losslessMatches, archivedTotal),
            sliceSavingsPct: fullRetTok > 0 ? pct(fullRetTok - sliceRetTok, fullRetTok) : 0,
        },
    };
}

export function formatMarkdownReport(report: BenchmarkSuiteReport): string {
    const a = report.aggregate;
    const lines: string[] = [
        `# billion-context Metrics v2 Benchmark Report`,
        ``,
        `- Status: **${report.allPassed ? "PASS" : "FAIL"}** (${report.scenarios.filter((s) => s.passed).length}/${report.scenarios.length} scenarios passed in ${report.totalDurationMs} ms)`,
        `- Avg Token Reduction: **${a.avgTokenReductionPct}%**`,
        `- Prompt Cache Prefix Stability: **${a.prefixStabilityPct}%**`,
        `- Error Preservation: **${a.errorPreservationPct}%** | Preview Fact Retention: **${a.previewFactRetentionPct}%**`,
        `- Credential Redaction: **${a.secretRedactionPct}%** (false positives: ${a.secretFalsePositives}) | Relative Date Grounding: **${a.dateGroundingPct}%**`,
        `- Compress Audit TPR: **${a.auditDetectionPct}%** | Audit FPR: **${a.auditFalsePositivePct}%**`,
        `- Lossless Recovery (SHA-256): **${a.losslessRecoveryPct}%** | Sliced Retrieve Savings: **${a.sliceSavingsPct}%**`,
        ``,
        `## Scenario Breakdown`,
        ``,
        `| Scenario | Status | Raw → Final (tok) | Reduction | Cache Stability | Lossless | Duration |`,
        `| --- | :---: | ---: | ---: | ---: | ---: | ---: |`,
    ];

    for (const s of report.scenarios) {
        lines.push(
            `| \`${s.id}\` | ${s.passed ? "PASS" : "FAIL"} | ${s.efficiency.rawTokens} → ${s.efficiency.finalTokens} | ${s.efficiency.tokenReductionPct}% | ${s.cacheStability.prefixStabilityPct}% | ${s.recovery.losslessRecoveryPct}% | ${s.durationMs.toFixed(1)} ms |`,
        );
    }

    const failed = report.scenarios.filter((s) => !s.passed);
    if (failed.length > 0) {
        lines.push(``, `## Failures`, ``);
        for (const s of failed) {
            lines.push(`- **${s.id}**: ${s.failures.join("; ")}`);
        }
    }

    return lines.join("\n");
}
