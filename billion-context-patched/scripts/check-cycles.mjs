#!/usr/bin/env node
// Runtime cycle gate: detects strongly connected components (SCCs) over
// relative runtime import/export edges in src/**/*.ts and kernel/src/**/*.ts
// (excluding *.d.ts and type-only references). Enforces ratchet against
// BASELINE_RUNTIME_CYCLES: no new/expanded/merged cycles, and stale baseline
// groups or members must be pruned once broken.
// Parse runtime edges with the project's TypeScript compiler.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const BASELINE_RUNTIME_CYCLES = [];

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
                        files: [file],
                        message: `${file} imports "${spec}" directly across the kernel boundary — import from "acp-kernel" (or "acp-kernel/wire") instead`,
                    });
                }
            }
        } else if (file.startsWith("kernel/src/")) {
            if (cleanSpec.startsWith(".")) {
                const target = path.posix.normalize(path.posix.join(fromDir, cleanSpec));
                if (target !== "kernel/src" && !target.startsWith("kernel/src/")) {
                    violations.push({
                        kind: "kernel-host-escape",
                        files: [file],
                        message: `${file} imports "${spec}" escaping kernel/src/ (pure core must not depend on host modules)`,
                    });
                }
            } else if (!isNodeBuiltinSpecifier(cleanSpec)) {
                violations.push({
                    kind: "kernel-host-escape",
                    files: [file],
                    message: `${file} imports non-builtin external package "${spec}" (pure kernel must stay zero-dependency and use relative imports internally)`,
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

export function checkCycles(patchedRoot, baseline = BASELINE_RUNTIME_CYCLES) {
    const files = discoverSourceFiles(patchedRoot);
    const fileSet = new Set(files);
    const adj = new Map();

    const boundaryViolations = [];
    for (const file of files) {
        const text = readFileSync(path.join(patchedRoot, file), "utf8");
        const { runtimeRelative, allSpecs } = extractAllImportSpecs(file, text);
        boundaryViolations.push(...checkPackageBoundaries(file, allSpecs));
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
    const patchedRoot = process.argv[2] ? path.resolve(process.argv[2]) : defaultRoot;
    const result = checkCycles(patchedRoot);
    if (!result.ok) {
        console.error(`check-cycles: FAIL (${result.violations.length} violation(s)):`);
        for (const v of result.violations) {
            console.error(`  [${v.kind}] ${v.message}`);
        }
        process.exit(1);
    }
    console.log(`check-cycles: ok (${result.checkedFiles} files, ${result.sccs.length} baselined SCCs)`);
}
