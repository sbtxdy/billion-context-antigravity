#!/usr/bin/env node
// Test-import-graph & orphan-source gate (#2989, upgraded to TS AST + orphan enforcement):
// 1. Fails when a TEST file imports a src module UNREACHABLE from the production
//    import graph (tsup entries) without an explicit WHITELIST entry or
//    `// retired-module pin: <module-basename>` marker.
// 2. Fails when a production-unreachable orphan src module exists outside
//    WHITELIST (and is not explicitly pinned as a retired-module characterization target),
//    preventing dead modules from silently accumulating and misleading future edits.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// Both standalone executables are built by tsup and exercised in verify:e2e.
export const ENTRY_FILES = new Set(["src/index.ts", "src/antigravity-post-tool.ts"]);

// Intentionally-unreachable modules allowed without a retired-module pin.
const WHITELIST = new Map();
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "tmp", ".tmp", ".esbuild-tmp"]);

function discoverTsFiles(rootDir, dir) {
    const prefix = dir.endsWith("/") ? dir : `${dir}/`;
    const hasGit = existsSync(path.join(rootDir, ".git")) || existsSync(path.join(rootDir, "..", ".git"));
    if (hasGit) {
        const out = [];
        const seen = new Set();
        const raw = execFileSync(
            "git",
            ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", dir],
            { cwd: rootDir, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
        );
        for (const name of raw.split("\0")) {
            if (!name || seen.has(name) || !existsSync(path.join(rootDir, name))) continue;
            if (name.startsWith(prefix) && name.endsWith(".ts") && !name.endsWith(".d.ts")) {
                seen.add(name);
                out.push(name);
            }
        }
        return out.sort();
    }

    const out = [];
    const walk = (absDir) => {
        if (!existsSync(absDir)) return;
        for (const ent of readdirSync(absDir, { withFileTypes: true })) {
            if (SKIP_DIRS.has(ent.name)) continue;
            const full = path.join(absDir, ent.name);
            if (ent.isDirectory()) walk(full);
            else if (ent.isFile() && ent.name.endsWith(".ts") && !ent.name.endsWith(".d.ts")) {
                out.push(path.relative(rootDir, full).replace(/\\/g, "/"));
            }
        }
    };
    walk(path.join(rootDir, dir));
    return out.sort();
}

function localSpecifiersAst(file, text) {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    const specs = new Set();
    const visit = (node) => {
        let spec;
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
            spec = node.moduleSpecifier;
        } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
            spec = node.moduleReference.expression;
        } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
            spec = node.arguments[0];
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
            spec = node.argument.literal;
        }
        if (spec && ts.isStringLiteralLike(spec) && spec.text.startsWith(".")) {
            specs.add(spec.text);
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return [...specs];
}

function resolveSpec(fromFile, spec, srcSet) {
    const clean = spec.split(/[?#]/)[0];
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), clean));
    const candidates = base.endsWith(".ts")
        ? [base]
        : base.endsWith(".js")
            ? [`${base.slice(0, -3)}.ts`]
            : [`${base}.ts`, `${base}/index.ts`];
    for (const c of candidates) {
        if (srcSet.has(c)) return c;
    }
    return null;
}

export function checkTestImportGraph(rootDir, entryFiles = ENTRY_FILES, whitelist = WHITELIST) {
    const srcFiles = discoverTsFiles(rootDir, "src");
    const testFiles = discoverTsFiles(rootDir, "tests");
    const srcSet = new Set(srcFiles);

    const reachable = new Set();
    const queue = [...entryFiles];
    while (queue.length > 0) {
        const f = queue.shift();
        if (reachable.has(f) || !srcSet.has(f)) continue;
        reachable.add(f);
        let text;
        try { text = readFileSync(path.join(rootDir, f), "utf8"); } catch { continue; }
        for (const spec of localSpecifiersAst(f, text)) {
            const dep = resolveSpec(f, spec, srcSet);
            if (dep && !reachable.has(dep)) queue.push(dep);
        }
    }

    const unreachable = srcFiles.filter((f) => !reachable.has(f));
    const violations = [];
    const noted = [];
    const pinnedRetired = new Set();

    for (const testFile of testFiles) {
        let text;
        try { text = readFileSync(path.join(rootDir, testFile), "utf8"); } catch { continue; }
        for (const spec of localSpecifiersAst(testFile, text)) {
            const target = resolveSpec(testFile, spec, srcSet);
            if (!target || !target.startsWith("src/") || reachable.has(target)) continue;
            const base = path.basename(target, ".ts");
            if (whitelist.has(target)) {
                noted.push(`${testFile} → ${target} (whitelisted)`);
                continue;
            }
            const escapeRe = (s) => s.replace(/[-[\]{}()*+?.^$|]/g, "\\$&");
            const relNoExt = target.replace(/^src\//, "").replace(/\.ts$/, "");
            const pinTokens = base === "index" ? [relNoExt, target] : [base, relNoExt, target];
            const pinRe = new RegExp(
                `retired-module pin:[^\\n]*(?<![A-Za-z0-9_.-])(?:${pinTokens.map(escapeRe).join("|")})(?![A-Za-z0-9_.-])`,
            );
            if (pinRe.test(text)) {
                noted.push(`${testFile} → ${target} (retired-module pin labeled)`);
                pinnedRetired.add(target);
                continue;
            }
            violations.push(`${testFile} → ${target}`);
        }
    }

    const orphanSources = unreachable.filter((f) => !whitelist.has(f) && !pinnedRetired.has(f));
    return {
        ok: violations.length === 0 && orphanSources.length === 0,
        entryCount: entryFiles.size,
        srcCount: srcFiles.length,
        reachableCount: reachable.size,
        unreachable,
        noted,
        violations,
        orphanSources,
    };
}

const invoked = process.argv[1];
const isMain = !!invoked && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(invoked);
if (isMain) {
    const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const rootDir = process.argv[2] ? path.resolve(process.argv[2]) : defaultRoot;
    const res = checkTestImportGraph(rootDir);
    console.log(`production entries: ${res.entryCount}; src modules: ${res.srcCount}; reachable: ${res.reachableCount}`);
    console.log("\nunreachable from the production import graph:");
    for (const f of res.unreachable) console.log(`  ${f}${WHITELIST.has(f) ? `  [whitelisted: ${WHITELIST.get(f)}]` : ""}`);
    if (res.noted.length > 0) {
        console.log("\ntest imports of unreachable modules (permitted):");
        for (const n of res.noted) console.log(`  ${n}`);
    }
    if (!res.ok) {
        if (res.violations.length > 0) {
            console.error("\nFAIL: test files importing modules absent from the production import graph:");
            for (const v of res.violations) console.error(`  ${v}`);
            console.error("\nFix: dual-run the pinned behavior against the LIVE implementation,");
            console.error("or label the characterization pin with a comment line:  // retired-module pin: <module-basename>");
        }
        if (res.orphanSources.length > 0) {
            console.error("\nFAIL: orphan src modules unreachable from production entry points:");
            for (const o of res.orphanSources) console.error(`  ${o}`);
            console.error("\nFix: wire the module into a production entry, delete the dead file, or add a reasoned WHITELIST entry.");
        }
        process.exit(1);
    }
    console.log("\nok: all src modules are production-reachable (or explicitly whitelisted/pinned).");
}
