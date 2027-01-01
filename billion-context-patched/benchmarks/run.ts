#!/usr/bin/env node
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { sessionsDir } from "../src/paths.js";
import { readHistory } from "./history-reader.js";
import { evaluateHistoryReplay } from "./history-replay.js";
import { aggregateSuiteReport, formatMarkdownReport, scenarioResult } from "./metrics.js";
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

// Never include local session data in ALL_SCENARIOS, check:fast or CI.
const historyReplay = {
    id: "history-replay",
    run() {
        const start = performance.now();
        const { failures, ...history } = evaluateHistoryReplay(readHistory(join(sessionsDir(), "index.db")));
        return scenarioResult({
            id: "history-replay", title: "Reconstructed local file queries", durationMs: performance.now() - start,
            failures, history,
        });
    },
};

function main(): void {
    const opts = parseArgs(process.argv.slice(2));
    const selected = opts.scenarioFilter
        ? [...ALL_SCENARIOS, historyReplay].filter((s) => s.id === opts.scenarioFilter)
        : ALL_SCENARIOS;

    if (selected.length === 0) {
        console.error(`Unknown scenario "${opts.scenarioFilter}". Available: ${ALL_SCENARIOS.map((s) => s.id).join(", ")}, history-replay (opt-in)`);
        process.exit(2);
    }

    const start = performance.now();
    const results = selected.map(s => {
        if (s !== historyReplay) return s.run();
        try {
            return s.run();
        } catch {
            // A parser, path resolver or search error may include transcript data.
            console.error("Local history replay failed. Check session database access, schema and data integrity.");
            process.exit(2);
        }
    });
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
