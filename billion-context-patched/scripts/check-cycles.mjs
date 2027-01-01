#!/usr/bin/env node
// Runtime cycle & architectural layer gate:
// 1. Detects strongly connected components (SCCs) over relative runtime
//    import/export edges in src/**/*.ts and kernel/src/**/*.ts (excluding
//    *.d.ts and type-only references), enforcing a ratchet against
//    BASELINE_RUNTIME_CYCLES.
// 2. Enforces package boundaries (src/ <-> kernel/src/) and directional
//    internal layer boundaries (LAYER_BOUNDARY_RULES) with embedded
//    architectural rationale, rejected alternatives, and fix guidance.
// 3. Supports `--contract <file>` to print the governing boundaries,
//    rationale, and verified contract test suites for any source file.
// Parse edges with the project's TypeScript compiler.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const BASELINE_RUNTIME_CYCLES = [];

const kernelPackage = JSON.parse(readFileSync(new URL("../kernel/package.json", import.meta.url), "utf8"));
const kernelEntrypoints = Object.keys(kernelPackage.exports)
    .map((key) => JSON.stringify(kernelPackage.name + key.slice(1)))
    .join(", ");

export const LAYER_BOUNDARY_RULES = [
    {
        id: "secret-redact-pure-leaf",
        from: "src/secret-redact.ts",
        forbids: [
            "src/server/",
            "src/web/",
            "src/storage/",
            "src/persist/",
            "src/loop/",
            "src/config/",
            "src/knobs/",
        ],
        reason: "Secret redaction is a security-critical pure transform called by live ingest, compress audit, logging, and diagnostics; coupling it to runtime subsystems risks init cycles or unredacted state leakage.",
        rejected: "Reading config or server globals inside src/secret-redact.ts (pass options explicitly as function arguments).",
        fix: "Keep src/secret-redact.ts pure and leaf-only; pass runtime options or policy flags from callers.",
        verifiedBy: [
            "tests/compress-audit-and-redact.test.ts",
            "tests/pbt-secret-redact-and-audit.test.ts",
            "tests/web-storage-diagnostics-redaction.test.ts",
        ],
    },
    {
        id: "config-below-runtime",
        from: "src/config/",
        forbids: [
            "src/server/",
            "src/web/",
            "src/storage/",
            "src/persist/",
            "src/loop/",
            "src/marker/",
        ],
        reason: "Config parsing, schema validation, and hot-reload diffing must stay pure and loadable before HTTP server, SQLite storage, or wire loop initialization.",
        rejected: "Importing live server state or SQLite stores into src/config/ validators.",
        fix: "Keep src/config/ focused on config schemas/parsing and inject live runtime state from src/server/ call sites.",
        verifiedBy: [
            "tests/launcher-and-config-contract.test.ts",
            "tests/config-file-cache.test.ts",
            "tests/knobs-config-precedence.test.ts",
        ],
    },
    {
        id: "storage-below-persist-and-http",
        from: "src/storage/",
        forbids: [
            "src/persist/",
            "src/server/",
            "src/web/",
            "src/loop/",
            "src/marker/",
        ],
        reason: "SQLite index.db storage and background worker threads (backup/maintenance/offline compaction) must stay strictly below persistence orchestration, HTTP proxy/admin routes, dashboard UI, and the streaming loop.",
        rejected: "Reaching upward from SQLite store/worker modules into src/persist/, src/server/, or src/web/.",
        fix: "Expose pure storage primitives or narrow callbacks in src/storage/ and wire orchestration in src/persist/ or src/server/.",
        verifiedBy: [
            "tests/storage-durability.test.ts",
            "tests/storage-auto-vacuum.test.ts",
            "tests/pbt-storage-codec-and-slim.test.ts",
        ],
    },
    {
        id: "persist-below-http-and-loop",
        from: "src/persist/",
        forbids: [
            "src/server/",
            "src/web/",
            "src/loop/",
            "src/marker/",
        ],
        reason: "Session persistence lifecycle (boot, load/save, migration, graceful drain flush) sits strictly between src/storage/ and src/server/; isolating it from HTTP handlers and streaming loops protects recovery and shutdown invariants.",
        rejected: "Calling HTTP server handlers or dashboard views directly from src/persist/ lifecycle hooks.",
        fix: "Invert control via callbacks/interfaces passed from src/server/ into src/persist/.",
        verifiedBy: [
            "tests/issue3157-persist-durability.test.ts",
            "tests/persist-rollback-guard.test.ts",
            "tests/proxy-persist.test.ts",
        ],
    },
    {
        id: "web-decoupled-from-server-and-loop",
        from: "src/web/",
        forbids: [
            "src/server/",
            "src/persist/",
            "src/loop/",
            "src/marker/",
        ],
        reason: "Local /__bili/ dashboard views, session summaries, and redacted diagnostics are mounted by src/server/admin.ts as read/presentation modules and must not reach back into live proxy relay or persistence mutators.",
        rejected: "Mutating HTTP server/proxy internals or persistence lifecycles directly from src/web/.",
        fix: "Pass narrow read snapshots or explicit action callbacks from src/server/admin.ts into src/web/.",
        verifiedBy: [
            "tests/admin-origin.test.ts",
            "tests/web-storage-diagnostics-redaction.test.ts",
            "tests/web-sessions.test.ts",
        ],
    },
    {
        id: "marker-below-http-and-storage",
        from: "src/marker/",
        forbids: [
            "src/server/",
            "src/web/",
            "src/storage/",
            "src/persist/",
        ],
        reason: "ACP marker anchoring and rewriting is a deterministic text/message transform that must stay independent of HTTP transport, dashboard UI, and SQLite I/O.",
        rejected: "Querying SQLite or server request context inside src/marker/.",
        fix: "Pass required marker metadata explicitly from src/server/ callers.",
        verifiedBy: [
            "tests/served-markers.test.ts",
            "tests/issue1029-acp-marker-stale-refs.test.ts",
        ],
    },
    {
        id: "knobs-below-http-and-persist",
        from: "src/knobs/",
        forbids: [
            "src/server/",
            "src/web/",
            "src/persist/",
            "src/loop/",
            "src/marker/",
        ],
        reason: "Runtime knob accessors are low-level parameter readers shared by storage, fetch, and proxy layers; depending upward on server/web/persist/loop inverts layering and risks startup cycles.",
        rejected: "Coupling knob readers to HTTP server or session persistence instances.",
        fix: "Keep src/knobs/ limited to env/config parsing and shared low-level constants.",
        verifiedBy: [
            "tests/knobs-config-precedence.test.ts",
        ],
    },
    {
        id: "loop-decoupled-from-storage-and-web",
        from: "src/loop/",
        forbids: [
            "src/storage/",
            "src/persist/",
            "src/web/",
        ],
        reason: "The streaming tool-call loop focuses on wire turn execution and must stay decoupled from SQLite storage and dashboard rendering.",
        rejected: "Importing SQLite store or dashboard modules directly inside src/loop/.",
        fix: "Report turn outputs to src/server/ and perform persistence or observability updates at the server boundary.",
        verifiedBy: [
            "tests/issue3280-v1internal-loop-rounds.test.ts",
            "tests/remint-and-loop-guards.test.ts",
        ],
    },
    {
        id: "kernel-persist-isolated",
        from: "kernel/src/persist/",
        forbids: [
            "kernel/src/wire/",
            "kernel/src/search/",
        ],
        reason: "Pure kernel persistence primitives must stay independent of wire format codecs and search indexing.",
        rejected: "Cross-importing wire or search internals from kernel/src/persist/.",
        fix: "Share pure types/helpers through kernel/src/ root modules instead of cross-importing kernel subsystems.",
        verifiedBy: [
            "tests/arch-gates.test.ts",
            "kernel/tests/ccr.test.ts",
        ],
    },
    {
        id: "kernel-wire-isolated",
        from: "kernel/src/wire/",
        forbids: [
            "kernel/src/persist/",
            "kernel/src/search/",
        ],
        reason: "Pure kernel wire adapters (Google v1internal) must stay decoupled from kernel persistence and search internals.",
        rejected: "Coupling wire codecs directly to kernel/src/persist/ or kernel/src/search/.",
        fix: "Keep wire codecs pure and compose them via kernel/src/ root entrypoints.",
        verifiedBy: [
            "kernel/tests/cross-protocol-identity.test.ts",
            "kernel/tests/group2b-ccr-bm25-nudge-wire-tok.test.ts",
        ],
    },
    {
        id: "kernel-search-isolated",
        from: "kernel/src/search/",
        forbids: [
            "kernel/src/wire/",
            "kernel/src/persist/",
        ],
        reason: "BM25-CJK search algorithms inside kernel/src/search/ must remain pure and independent of wire protocols and persistence I/O.",
        rejected: "Pulling wire schemas or filesystem persistence into kernel/src/search/.",
        fix: "Pass normalized text/block inputs into kernel/src/search/ from kernel/src/search.ts.",
        verifiedBy: [
            "kernel/tests/group2b-ccr-bm25-nudge-wire-tok.test.ts",
        ],
    },
];

const NODE_BUILTINS = new Set(builtinModules);

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "tmp", ".tmp", ".esbuild-tmp"]);

function discoverSourceFiles(patchedRoot) {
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
            if (!rel.startsWith("src/") && !rel.startsWith("kernel/src/")) continue;
            if (!rel.endsWith(".ts") || rel.endsWith(".d.ts")) continue;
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

function allTypeSpecifiers(clause) {
    return clause && (ts.isNamedImports(clause) || ts.isNamedExports(clause))
        && clause.elements.length > 0 && clause.elements.every(element => element.isTypeOnly);
}

function extractAllImportSpecs(file, src) {
    const source = ts.createSourceFile(file, src, ts.ScriptTarget.Latest);
    const runtimeRelative = new Set();
    const allSpecs = new Set();

    function visit(node, inTypeOnly = false) {
        if (ts.isImportTypeNode(node)) {
            if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
                allSpecs.add(node.argument.literal.text);
            }
            ts.forEachChild(node, (child) => visit(child, true));
            return;
        }
        const childTypeOnly =
            inTypeOnly ||
            ts.isInterfaceDeclaration(node) ||
            ts.isTypeAliasDeclaration(node) ||
            (ts.canHaveModifiers(node) && Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)));

        let specifier;
        let isRuntime = false;
        if (ts.isImportDeclaration(node)) {
            specifier = node.moduleSpecifier;
            const clause = node.importClause;
            isRuntime = !childTypeOnly && !clause?.isTypeOnly && Boolean(clause?.name || !allTypeSpecifiers(clause?.namedBindings));
        } else if (ts.isExportDeclaration(node)) {
            specifier = node.moduleSpecifier;
            isRuntime = !childTypeOnly && !node.isTypeOnly && !allTypeSpecifiers(node.exportClause);
        } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
            specifier = node.moduleReference.expression;
            isRuntime = !childTypeOnly && !node.isTypeOnly;
        } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
            specifier = node.arguments[0];
            isRuntime = !childTypeOnly;
        }
        if (specifier && ts.isStringLiteralLike(specifier)) {
            allSpecs.add(specifier.text);
            if (isRuntime && specifier.text.startsWith(".")) {
                runtimeRelative.add(specifier.text);
            }
        }
        ts.forEachChild(node, (child) => visit(child, childTypeOnly));
    }

    visit(source);
    return { runtimeRelative: [...runtimeRelative], allSpecs: [...allSpecs] };
}

function isNodeBuiltinSpecifier(spec) {
    if (spec.startsWith("node:")) return true;
    return NODE_BUILTINS.has(spec.split("/")[0]);
}

function normalizeRepoRelativePath(inputPath, patchedRoot = null) {
    let raw = String(inputPath ?? "").trim();
    if (!raw) return "";
    if (patchedRoot && path.isAbsolute(raw)) {
        const rel = path.relative(patchedRoot, raw);
        if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
            raw = rel;
        }
    }
    return raw
        .replace(/\\/g, "/")
        .replace(/^\.\//, "")
        .replace(/^billion-context-patched\//, "");
}

function matchesScope(relPath, scope) {
    if (scope.endsWith("/")) {
        return relPath.startsWith(scope) || relPath === scope.slice(0, -1);
    }
    if (relPath === scope) return true;
    return scope.endsWith(".ts") && relPath === scope.slice(0, -3);
}

function checkPackageBoundaries(file, allSpecs) {
    const violations = [];
    const fromDir = path.posix.dirname(file);

    for (const spec of allSpecs) {
        const cleanSpec = spec.split(/[?#]/)[0];
        if (file.startsWith("src/")) {
            if (cleanSpec.startsWith(".")) {
                const target = path.posix.normalize(path.posix.join(fromDir, cleanSpec));
                if (target === "kernel" || target.startsWith("kernel/") || target.includes("/kernel/")) {
                    violations.push({
                        kind: "src-deep-kernel-import",
                        rule: "src-uses-kernel-public-api",
                        files: [file],
                        message: `${file} imports "${spec}" directly across the kernel boundary`,
                        reason: "Host proxy modules must consume acp-kernel exclusively through its built public entrypoints so kernel internals remain encapsulated and build freshness stays deterministic.",
                        rejected: "Relative deep imports into ../kernel/src/* from src/.",
                        fix: `Import from one of the public kernel entrypoints (${kernelEntrypoints}). Export new public symbols through the appropriate entrypoint.`,
                    });
                }
            }
        } else if (file.startsWith("kernel/src/")) {
            if (cleanSpec.startsWith(".")) {
                const target = path.posix.normalize(path.posix.join(fromDir, cleanSpec));
                if (target !== "kernel/src" && !target.startsWith("kernel/src/")) {
                    violations.push({
                        kind: "kernel-host-escape",
                        rule: "kernel-pure-core",
                        files: [file],
                        message: `${file} imports "${spec}" escaping kernel/src/ (pure core must not depend on host modules)`,
                        reason: "acp-kernel is a pure, standalone compression core that must build and test independently of host proxy runtime modules.",
                        rejected: "Importing host proxy modules from inside kernel/src/.",
                        fix: "Move shared pure helpers into kernel/src/ or pass host behavior via callbacks/interfaces from src/.",
                    });
                }
            } else if (!isNodeBuiltinSpecifier(cleanSpec)) {
                violations.push({
                    kind: "kernel-host-escape",
                    rule: "kernel-zero-external-deps",
                    files: [file],
                    message: `${file} imports non-builtin external package "${spec}" (pure kernel must stay zero-dependency and use relative imports internally)`,
                    reason: "acp-kernel must stay zero-dependency (Node built-ins + internal relative imports only) for portability and supply-chain minimalism.",
                    rejected: "Adding third-party or workspace package imports inside kernel/src/.",
                    fix: "Use Node built-ins or relative imports within kernel/src/.",
                });
            }
        }
    }
    return violations;
}

function resolveSpecifier(fromFile, spec, fileSet) {
    const cleanSpec = spec.split(/[?#]/)[0];
    const fromDir = path.posix.dirname(fromFile);
    const target = path.posix.normalize(path.posix.join(fromDir, cleanSpec));
    const candidates = [];
    if (target.endsWith(".ts")) {
        candidates.push(target);
    } else if (target.endsWith(".js")) {
        candidates.push(target.slice(0, -3) + ".ts");
    } else {
        candidates.push(`${target}.ts`, `${target}/index.ts`);
    }
    for (const c of candidates) {
        if (fileSet.has(c)) return c;
    }
    return null;
}

function normalizeRelativeTarget(fromFile, spec, fileSet) {
    const cleanSpec = spec.split(/[?#]/)[0];
    if (!cleanSpec.startsWith(".")) return null;
    const resolved = resolveSpecifier(fromFile, cleanSpec, fileSet);
    if (resolved) return resolved;
    const fromDir = path.posix.dirname(fromFile);
    const raw = path.posix.normalize(path.posix.join(fromDir, cleanSpec));
    if (raw.endsWith(".js")) return `${raw.slice(0, -3)}.ts`;
    if (raw.endsWith(".mjs")) return `${raw.slice(0, -4)}.mts`;
    return raw;
}

export function checkLayerBoundaries(file, allSpecs, fileSet, rules = LAYER_BOUNDARY_RULES) {
    const matchingRules = rules.filter((rule) => matchesScope(file, rule.from));
    if (matchingRules.length === 0) return [];

    const violations = [];
    for (const spec of allSpecs) {
        const target = normalizeRelativeTarget(file, spec, fileSet);
        if (!target || target === file) continue;
        for (const rule of matchingRules) {
            const forbidden = rule.forbids.find((scope) => matchesScope(target, scope));
            if (!forbidden) continue;
            violations.push({
                kind: "layer-boundary",
                rule: rule.id,
                files: [file],
                target,
                forbidden,
                message: `${file} (${rule.id}) imports "${spec}" -> ${target}, violating forbidden target ${forbidden}`,
                reason: rule.reason,
                rejected: rule.rejected,
                fix: rule.fix,
            });
        }
    }
    return violations;
}

export function checkContractVerifiers(patchedRoot, rules = LAYER_BOUNDARY_RULES) {
    const violations = [];
    const seen = new Set();

    for (const rule of rules) {
        for (const testRel of rule.verifiedBy ?? []) {
            seen.add(testRel);
            if (!existsSync(path.join(patchedRoot, testRel))) {
                violations.push({
                    kind: "missing-contract-verifier",
                    rule: rule.id,
                    files: [testRel],
                    message: `Rule "${rule.id}" references missing verifier test: ${testRel}`,
                    reason: "Layer boundary contracts must point only to live, executable test suites so verification anchors never drift.",
                    fix: `Update verifiedBy for "${rule.id}" in scripts/check-cycles.mjs or restore ${testRel}.`,
                });
            }
        }
    }

    return {
        ok: violations.length === 0,
        checkedVerifiers: seen.size,
        violations,
    };
}

export function getFileContract(inputPath, rules = LAYER_BOUNDARY_RULES, patchedRoot = null) {
    const file = normalizeRepoRelativePath(inputPath, patchedRoot);
    const packageBoundaries = [];
    if (file.startsWith("src/")) {
        packageBoundaries.push(`Must not deep-import "../kernel/src/*" — use only public entrypoints (${kernelEntrypoints}).`);
    } else if (file.startsWith("kernel/src/")) {
        packageBoundaries.push("Pure zero-dependency kernel — must not escape kernel/src/ or import non-builtin external packages.");
    }

    const outgoingRules = rules.filter((rule) => matchesScope(file, rule.from));
    const incomingProtectedBy = rules
        .filter((rule) => !matchesScope(file, rule.from) && rule.forbids.some((scope) => matchesScope(file, scope)))
        .map((rule) => ({ id: rule.id, from: rule.from, reason: rule.reason }));

    const verifiedBy = [...new Set([
        "tests/arch-gates.test.ts",
        ...outgoingRules.flatMap((rule) => rule.verifiedBy ?? []),
    ])];

    return {
        file,
        packageBoundaries,
        outgoingRules,
        incomingProtectedBy,
        verifiedBy,
    };
}

export function formatFileContract(contract) {
    const lines = [`# File contract: ${contract.file || "(empty path)"}`];

    if (contract.packageBoundaries.length > 0) {
        lines.push("", "## Package boundary");
        for (const b of contract.packageBoundaries) lines.push(`- ${b}`);
    }

    lines.push("", "## Outgoing layer rules");
    if (contract.outgoingRules.length === 0) {
        lines.push("- No directional layer prohibitions on outgoing imports (standard zero-cycle and package rules still apply).");
    } else {
        for (const rule of contract.outgoingRules) {
            lines.push(`- [${rule.id}] (${rule.from}) forbids: ${rule.forbids.join(", ")}`);
            lines.push(`  why: ${rule.reason}`);
            if (rule.rejected) lines.push(`  rejected: ${rule.rejected}`);
            if (rule.fix) lines.push(`  fix: ${rule.fix}`);
        }
    }

    if (contract.incomingProtectedBy.length > 0) {
        lines.push("", "## Incoming isolation (lower layers forbidden from importing this file)");
        for (const inc of contract.incomingProtectedBy) {
            lines.push(`- ${inc.from} cannot import this file [${inc.id}] — avoid placing shared low-level helpers here.`);
        }
    }

    lines.push("", "## Verified by");
    for (const testRel of contract.verifiedBy) {
        lines.push(`- ${testRel}`);
    }

    return `${lines.join("\n")}\n`;
}

function findSccs(files, adj) {
    let index = 0;
    const indices = new Map();
    const lowlink = new Map();
    const onStack = new Set();
    const stack = [];
    const sccs = [];

    function strongConnect(v) {
        indices.set(v, index);
        lowlink.set(v, index);
        index++;
        stack.push(v);
        onStack.add(v);

        for (const w of adj.get(v) ?? []) {
            if (!indices.has(w)) {
                strongConnect(w);
                lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
            } else if (onStack.has(w)) {
                lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
            }
        }

        if (lowlink.get(v) === indices.get(v)) {
            const comp = [];
            while (true) {
                const w = stack.pop();
                onStack.delete(w);
                comp.push(w);
                if (w === v) break;
            }
            const hasSelfLoop = comp.length === 1 && (adj.get(comp[0]) ?? []).includes(comp[0]);
            if (comp.length > 1 || hasSelfLoop) {
                sccs.push(comp.sort());
            }
        }
    }

    for (const f of files) {
        if (!indices.has(f)) strongConnect(f);
    }
    return sccs.sort((a, b) => a[0].localeCompare(b[0]));
}

export function checkCycles(patchedRoot, baseline = BASELINE_RUNTIME_CYCLES, rules = LAYER_BOUNDARY_RULES) {
    const files = discoverSourceFiles(patchedRoot);
    const fileSet = new Set(files);
    const adj = new Map();

    const boundaryViolations = [];
    for (const file of files) {
        const text = readFileSync(path.join(patchedRoot, file), "utf8");
        const { runtimeRelative, allSpecs } = extractAllImportSpecs(file, text);
        boundaryViolations.push(...checkPackageBoundaries(file, allSpecs));
        boundaryViolations.push(...checkLayerBoundaries(file, allSpecs, fileSet, rules));
        const deps = [];
        for (const spec of runtimeRelative) {
            const dep = resolveSpecifier(file, spec, fileSet);
            if (dep) deps.push(dep);
        }
        adj.set(file, [...new Set(deps)].sort());
    }

    const sccs = findSccs(files, adj);
    const violations = [...boundaryViolations];
    const baselineGroups = baseline.map((group, idx) => ({
        idx,
        members: [...group].sort(),
        set: new Set(group),
    }));

    for (const scc of sccs) {
        const covered = baselineGroups.some((g) => scc.every((f) => g.set.has(f)));
        if (!covered) {
            violations.push({
                kind: "new-or-expanded-cycle",
                files: scc,
                message: `Runtime cycle outside baseline (${scc.length} files): ${scc.join(" <-> ")}`,
            });
        }
    }

    const allSccFiles = new Set(sccs.flat());
    for (const g of baselineGroups) {
        const intersecting = sccs.filter((scc) => scc.some((f) => g.set.has(f)));
        if (intersecting.length === 0) {
            violations.push({
                kind: "stale-baseline-group",
                files: g.members,
                message: `Stale baseline group #${g.idx + 1} has no remaining runtime cycle (remove from BASELINE_RUNTIME_CYCLES): ${g.members.join(", ")}`,
            });
            continue;
        }
        for (const member of g.members) {
            if (!allSccFiles.has(member)) {
                violations.push({
                    kind: "stale-baseline-member",
                    files: [member],
                    message: `Stale baseline member "${member}" in group #${g.idx + 1} is no longer in any runtime cycle (remove from BASELINE_RUNTIME_CYCLES)`,
                });
            }
        }
    }

    return {
        ok: violations.length === 0,
        checkedFiles: files.length,
        sccs,
        violations,
    };
}

const invoked = process.argv[1];
const isMain = !!invoked && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(invoked);
if (isMain) {
    const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const args = process.argv.slice(2);
    const contractIdx = args.indexOf("--contract");
    if (contractIdx >= 0) {
        const targetFile = args[contractIdx + 1];
        if (!targetFile || targetFile.startsWith("--")) {
            console.error("Usage: node scripts/check-cycles.mjs --contract <repo-relative-file>");
            process.exit(2);
        }
        const contract = getFileContract(targetFile, LAYER_BOUNDARY_RULES, defaultRoot);
        process.stdout.write(formatFileContract(contract));
        process.exit(0);
    }

    const patchedRoot = args[0] ? path.resolve(args[0]) : defaultRoot;
    const result = checkCycles(patchedRoot);
    const verifierResult = existsSync(path.join(patchedRoot, "tests"))
        ? checkContractVerifiers(patchedRoot)
        : { ok: true, checkedVerifiers: 0, violations: [] };
    const allViolations = [...result.violations, ...verifierResult.violations];
    if (allViolations.length > 0) {
        console.error(`check-cycles: FAIL (${allViolations.length} violation(s)):`);
        for (const v of allViolations) {
            console.error(`  [${v.kind}] ${v.message}`);
            if (v.reason) console.error(`    why: ${v.reason}`);
            if (v.rejected) console.error(`    rejected: ${v.rejected}`);
            if (v.fix) console.error(`    fix: ${v.fix}`);
        }
        process.exit(1);
    }
    console.log(
        `check-cycles: ok (${result.checkedFiles} files, ${result.sccs.length} baselined SCCs, ${LAYER_BOUNDARY_RULES.length} layer rules, ${verifierResult.checkedVerifiers} contract verifiers)`,
    );
}
