#!/usr/bin/env node
// File-size gate: enforces MAX_LINES = 800 on src/**/*.ts and kernel/src/**/*.ts
// (excluding *.d.ts). Existing oversized files are capped at their recorded line
// counts in BASELINE_OVERSIZED_FILES with a ratchet: entries <= MAX_LINES or
// missing on disk must be removed from the baseline.
// Zero dependencies — runs with plain Node >= 22.13 on Windows and Unix.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const MAX_LINES = 800;

export const BASELINE_OVERSIZED_FILES = {
    "kernel/src/cache-report.ts": 820,
    "kernel/src/ccr-preview.ts": 1512,
    "kernel/src/ccr.ts": 1112,
    "kernel/src/compress-tools.ts": 838,
    "kernel/src/compress.ts": 3390,
    "kernel/src/parse-compress-input.ts": 1022,
    "kernel/src/persist/store.ts": 819,
    "kernel/src/protected.ts": 872,
    "kernel/src/recommend.ts": 879,
    "kernel/src/report.ts": 826,
    "kernel/src/types.ts": 917,
    "kernel/src/unit-projection.ts": 1431,
    "kernel/src/wire/google.ts": 947,
    "kernel/src/wire/responses.ts": 1214,
    "src/batch-prune.ts": 3270,
    "src/cache-ledger.ts": 3734,
    "src/compress-audit.ts": 1340,
    "src/decompress-shared.ts": 1361,
    "src/fold-reconcile.ts": 2937,
    "src/image-rescale.ts": 877,
    "src/ingest-clean.ts": 1362,
    "src/invariant-judge.ts": 1193,
    "src/loop/adapter-google.ts": 1220,
    "src/loop/core.ts": 2582,
    "src/loop/tag-echo-filter.ts": 1744,
    "src/prefix-affinity.ts": 1299,
    "src/preflight.ts": 3642,
    "src/server.ts": 1786,
    "src/server/admin.ts": 1437,
    "src/server/preflight-gate.ts": 1225, // Migrated verbatim from src/server.ts in Wave 1; scheduled for split in Wave 2/3
    "src/server/prepare-google.ts": 1633, // +3 import lines from splitting ../server.js barrel import in Wave 1B
    "src/session-gc.ts": 840,
    "src/session.ts": 2700,
    "src/storage-backup-repair.ts": 991,
    "src/stream.ts": 2188,
    "src/web/client.ts": 5059,
    "src/web/sessions-data.ts": 2185,
};

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "tmp", ".tmp", ".esbuild-tmp"]);

function discoverSrcFiles(patchedRoot) {
    const hasGit =
        existsSync(path.join(patchedRoot, ".git")) ||
        existsSync(path.join(patchedRoot, "..", ".git"));

    if (hasGit) {
        const raw = execFileSync(
            "git",
            ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "src", "kernel/src"],
            { cwd: patchedRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
        );
        const out = [];
        const seen = new Set();
        for (const rel of raw.split("\0")) {
            if (!rel || seen.has(rel)) continue;
            if ((!rel.startsWith("src/") && !rel.startsWith("kernel/src/")) || !rel.endsWith(".ts") || rel.endsWith(".d.ts")) continue;
            if (!existsSync(path.join(patchedRoot, rel))) continue;
            seen.add(rel);
            out.push(rel);
        }
        return out.sort();
    }

    const out = [];
    const walk = (dir) => {
        if (!existsSync(dir)) return;
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (SKIP_DIRS.has(entry.name)) continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
                out.push(path.relative(patchedRoot, full).replace(/\\/g, "/"));
            }
        }
    };
    walk(path.join(patchedRoot, "src"));
    walk(path.join(patchedRoot, "kernel", "src"));
    return out.sort();
}

function countLines(text) {
    return text.length === 0 ? 0 : (text.endsWith("\n") ? text.split("\n").length - 1 : text.split("\n").length);
}

export function checkFileSize(patchedRoot, baseline = BASELINE_OVERSIZED_FILES, maxLines = MAX_LINES) {
    const files = discoverSrcFiles(patchedRoot);
    const fileSet = new Set(files);
    const violations = [];
    let oversizedCount = 0;

    for (const file of files) {
        const text = readFileSync(path.join(patchedRoot, file), "utf8");
        const lines = countLines(text);
        if (lines > maxLines) oversizedCount++;

        const hasBaseline = Object.prototype.hasOwnProperty.call(baseline, file);
        if (!hasBaseline) {
            if (lines > maxLines) {
                violations.push({
                    kind: "exceeds-max-lines",
                    file,
                    lines,
                    limit: maxLines,
                    message: `${file} has ${lines} lines (exceeds MAX_LINES=${maxLines})`,
                });
            }
            continue;
        }

        const ceiling = baseline[file];
        if (lines > ceiling) {
            violations.push({
                kind: "exceeds-baseline-ceiling",
                file,
                lines,
                limit: ceiling,
                message: `${file} has ${lines} lines (exceeds baseline ceiling ${ceiling})`,
            });
        } else if (lines <= maxLines) {
            violations.push({
                kind: "stale-baseline",
                file,
                lines,
                limit: maxLines,
                message: `${file} is now ${lines} lines (<= ${maxLines}); remove from BASELINE_OVERSIZED_FILES`,
            });
        }
    }

    for (const file of Object.keys(baseline).sort()) {
        if (!fileSet.has(file)) {
            violations.push({
                kind: "stale-baseline-missing",
                file,
                lines: 0,
                limit: maxLines,
                message: `Baselined file "${file}" is missing on disk; remove from BASELINE_OVERSIZED_FILES`,
            });
        }
    }

    return {
        ok: violations.length === 0,
        checkedFiles: files.length,
        oversizedCount,
        violations,
    };
}

const invoked = process.argv[1];
const isMain = !!invoked && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(invoked);
if (isMain) {
    const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const patchedRoot = process.argv[2] ? path.resolve(process.argv[2]) : defaultRoot;
    const result = checkFileSize(patchedRoot);
    if (!result.ok) {
        console.error(`check-file-size: FAIL (${result.violations.length} violation(s)):`);
        for (const v of result.violations) {
            console.error(`  [${v.kind}] ${v.message}`);
        }
        process.exit(1);
    }
    console.log(`check-file-size: ok (${result.checkedFiles} files, ${result.oversizedCount} baselined > ${MAX_LINES} lines)`);
}
