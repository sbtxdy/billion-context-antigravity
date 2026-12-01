#!/usr/bin/env node
import { performance } from "node:perf_hooks";
import { aggregateSuiteReport, formatMarkdownReport } from "./metrics.js";
import { ALL_SCENARIOS } from "./scenarios.js";

function parseArgs(argv: readonly string[]): { json: boolean; assertMode: boolean; scenarioFilter?: string } {
    let json = false;
    let assertMode = false;
    let scenarioFilter: string | undefined;
    for (const arg of argv) {
        if (arg === "--json") json = true;
        else if (arg === "--assert") assertMode = true;
        else if (arg.startsWith("--scenario=")) scenarioFilter = arg.slice("--scenario=".length).trim();
    }
    return { json, assertMode, scenarioFilter };
}

function main(): void {
    const opts = parseArgs(process.argv.slice(2));
    const selected = opts.scenarioFilter
        ? ALL_SCENARIOS.filter((s) => s.id === opts.scenarioFilter)
        : ALL_SCENARIOS;

    if (selected.length === 0) {
        console.error(`Unknown scenario "${opts.scenarioFilter}". Available: ${ALL_SCENARIOS.map((s) => s.id).join(", ")}`);
        process.exit(2);
    }

    const start = performance.now();
    const results = selected.map((s) => s.run());
    const report = aggregateSuiteReport(results, performance.now() - start);

    if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        console.log(formatMarkdownReport(report));
    }

    if (opts.assertMode && !report.allPassed) {
        process.exit(1);
    }
}

main();
