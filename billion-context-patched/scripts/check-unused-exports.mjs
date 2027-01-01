#!/usr/bin/env node
// Unused-export gate (#1440 P6, extended to cover kernel/src internal modules):
// fails when a non-entry source file exports a symbol nobody references outside
// its declaring file. Two categories, both failures:
//   DEAD          — exactly one repo-wide reference: the definition line itself
//   INTERNAL_ONLY — every reference sits inside the declaring file
// Reference counting is textual (word-boundary) over all tracked/untracked
// .ts/.mts/.mjs/.cjs in src/, kernel/src/, tests/, kernel/tests/, benchmarks/,
// scripts/ and root *.ts — deliberately conservative: a name mentioned in a
// comment or string counts as used, so false positives are near-zero.
// Entry files and modules wildcard-reexported (`export * from`) by kernel entry
// files are external API surface and skipped automatically.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Keep in sync with tsup.config.ts and kernel/tsup.config.ts `entry`.
const ENTRY_FILES = new Set([
    "src/index.ts",
    "src/antigravity-post-tool.ts",
    "kernel/src/index.ts",
    "kernel/src/wire/index.ts",
    "kernel/src/persist/index.ts",
]);

function resolveLocalTsTarget(fromFile, spec) {
    const clean = spec.split(/[?#]/)[0];
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), clean));
    const candidates = base.endsWith(".ts")
        ? [base]
        : base.endsWith(".js")
            ? [`${base.slice(0, -3)}.ts`]
            : [`${base}.ts`, `${base}/index.ts`];
    for (const c of candidates) {
        if (existsSync(path.join(root, c))) return c;
    }
    return null;
}

function expandWildcardReexports(entries) {
    const surface = new Set(entries);
    const queue = [...entries];
    while (queue.length > 0) {
        const cur = queue.shift();
        const abs = path.join(root, cur);
        if (!existsSync(abs)) continue;
        const sf = ts.createSourceFile(cur, readFileSync(abs, "utf8"), ts.ScriptTarget.Latest);
        ts.forEachChild(sf, (node) => {
            const isWildcard = !node.exportClause || ts.isNamespaceExport(node.exportClause);
            if (
                ts.isExportDeclaration(node) &&
                isWildcard &&
                node.moduleSpecifier &&
                ts.isStringLiteralLike(node.moduleSpecifier) &&
                node.moduleSpecifier.text.startsWith(".")
            ) {
                const resolved = resolveLocalTsTarget(cur, node.moduleSpecifier.text);
                if (resolved && !surface.has(resolved)) {
                    surface.add(resolved);
                    queue.push(resolved);
                }
            }
        });
    }
    return surface;
}

const SURFACE_FILES = expandWildcardReexports(ENTRY_FILES);

const files = execFileSync(
    "git",
    [
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
        "--",
        "src/",
        "kernel/src/",
        "tests/",
        "kernel/tests/",
        "benchmarks/",
        "scripts/",
        "*.ts",
        "*.mjs",
        "*.cjs",
    ],
    { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
)
    .split("\0")
    .filter(
        (f) =>
            f &&
            /\.(?:ts|mts|mjs|cjs)$/.test(f) &&
            !f.endsWith(".d.ts") &&
            !f.endsWith(".d.mts") &&
            f !== "scripts/check-unused-exports.mjs" &&
            existsSync(path.join(root, f)),
    );

const texts = new Map();
const freqs = new Map();
for (const f of files) {
    const text = readFileSync(path.join(root, f), "utf8");
    texts.set(f, text);
    const freq = new Map();
    for (const m of text.matchAll(/[\w$]+/g)) {
        freq.set(m[0], (freq.get(m[0]) ?? 0) + 1);
    }
    freqs.set(f, freq);
}

const DECL_RE = /^export\s+(?:declare\s+)?(?:async\s+)?(?:function|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][\w$]*)/;

// Waivers: exports intentionally kept public although nothing outside their
// file references them directly. Every entry must carry its reason.
const WAIVERS = new Map([
    // #2170 lane-guard: behavior-neutral type exports pinned to avoid churning side-lane truth-table suites.
    ["src/server/side-request.ts", new Set(["DemoteGateSignals", "SideLaneSignals", "SideLaneDecision"])],
    // #R3 memory diagnostics: structural payload interfaces referenced via getMemoryReport().
    ["src/session.ts", new Set(["ResidentFieldBreakdown", "MemoryReport"])],
    // #5146 /__bili/upstreams read contract: structural payload interfaces returned by getUpstreamHealthReport().
    ["src/upstream-alerts.ts", new Set(["UpstreamHealthEntry", "UpstreamHealthReport"])],
    // kernel declaration:true signature types (required by `tsc --emitDeclarationOnly` TS4023):
    ["kernel/src/boundaries.ts", new Set(["BoundaryKind", "ParsedBoundary", "ResolveBoundariesInput"])],
    ["kernel/src/decompress.ts", new Set(["RestoredPreviewResult"])],
    ["kernel/src/instance-reid.ts", new Set(["ReconcileLiveIdsResult"])],
    ["kernel/src/nudge-text.ts", new Set(["NudgeProtocol"])],
    ["kernel/src/persist/store.ts", new Set(["LegacyAdoption"])],
    ["kernel/src/prune.ts", new Set(["PruneOptions"])],
    ["kernel/src/refs.ts", new Set(["AssignRefsResult", "AssignRefsOptions"])],
    ["kernel/src/render-refs.ts", new Set(["RenderWithSnapshotResult"])],
    ["kernel/src/sync.ts", new Set(["SyncResult"])],
    ["kernel/src/turn-integrity.ts", new Set(["IntegrityWithdrawals"])],
    ["kernel/src/unit-projection.ts", new Set(["UnitProjectionInput", "UnitProjectionFatal", "BlockIndexSpan"])],
]);

const findings = [];
for (const [file, freq] of freqs) {
    if (!file.startsWith("src/") && !file.startsWith("kernel/src/")) continue;
    if (SURFACE_FILES.has(file)) continue;
    const names = new Set();
    for (const line of texts.get(file).split("\n")) {
        const m = DECL_RE.exec(line.trimStart());
        if (!m) continue;
        names.add(m[1]);
    }
    for (const name of names) {
        let total = 0;
        for (const f of freqs.values()) total += f.get(name) ?? 0;
        const own = freq.get(name) ?? 0;
        if (total === 1) findings.push({ file, name, kind: "DEAD" });
        else if (total === own) findings.push({ file, name, kind: "INTERNAL_ONLY" });
    }
}

const waived = findings.filter((f) => WAIVERS.get(f.file)?.has(f.name));
const failures = findings.filter((f) => !WAIVERS.get(f.file)?.has(f.name));
for (const f of waived) console.log(`~ waived         ${f.file}: ${f.name} (see WAIVERS above)`);
if (failures.length > 0) {
    console.error(`✗ ${failures.length} unused export(s):\n`);
    for (const f of failures) console.error(`  ${f.kind.padEnd(13)} ${f.file}: ${f.name}`);
    console.error("\nFix: delete the declaration (DEAD) or drop the leading `export` (INTERNAL_ONLY). Or add a reasoned entry to WAIVERS.");
    console.error("Entry files and wildcard-reexported kernel surfaces are exempt — they are external API surface.");
    process.exit(1);
}
console.log("✓ unused-export gate: clean" + (waived.length ? ` (${waived.length} waived)` : ""));
