#!/usr/bin/env node
// Runtime cycle gate: detects strongly connected components (SCCs) over
// relative runtime import/export edges in src/**/*.ts and kernel/src/**/*.ts
// (excluding *.d.ts and type-only references). Enforces ratchet against
// BASELINE_RUNTIME_CYCLES: no new/expanded/merged cycles, and stale baseline
// groups or members must be pruned once broken.
// Zero dependencies — runs with plain Node >= 22.13 on Windows and Unix.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const BASELINE_RUNTIME_CYCLES = [
    [
        "src/billing.ts",
        "src/config.ts",
        "src/fetch-util.ts",
        "src/knobs.ts",
        "src/registry.ts",
        "src/request-body-budget.ts",
        "src/upstream-ca.ts",
        "src/upstream-proxy.ts",
    ],
    [
        "src/cache-ledger.ts",
        "src/conflict-watch.ts",
        "src/fold-reconcile.ts",
        "src/persist.ts",
        "src/session.ts",
        "src/store.ts",
        "src/ttl-calibration.ts",
    ],
    [
        "src/storage/ingest.ts",
        "src/storage/integrity-check.ts",
        "src/storage/runtime-status.ts",
        "src/storage/shadow.ts",
        "src/storage/slim.ts",
        "src/storage/store.ts",
    ],
    [
        "src/server.ts",
        "src/server/admin.ts",
        "src/server/handle.ts",
        "src/server/prepare-google.ts",
        "src/server/relay.ts",
    ],
    [
        "src/acp-status.ts",
        "src/preflight.ts",
        "src/server/budget.ts",
        "src/stream.ts",
    ],
];

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "tmp", ".tmp", ".esbuild-tmp"]);
const REGEX_PREV_CHARS = "(=[,:!?;!&|^~+-*%<>{}";
const REGEX_PREV_KEYWORDS = new Set([
    "return",
    "case",
    "throw",
    "typeof",
    "void",
    "delete",
    "await",
    "yield",
    "in",
    "of",
    "instanceof",
    "new",
    "else",
    "do",
]);

function discoverSourceFiles(patchedRoot) {
    const hasGit =
        existsSync(path.join(patchedRoot, ".git")) ||
        existsSync(path.join(patchedRoot, "..", ".git"));

    if (hasGit) {
        const raw = execFileSync(
            "git",
            ["ls-files", "--cached", "--others", "--exclude-standard", "--", "src", "kernel/src"],
            { cwd: patchedRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
        );
        const out = [];
        const seen = new Set();
        for (const line of raw.split("\n")) {
            const rel = line.replace(/\r$/, "");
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

function findRegexLiteralEnd(src, start) {
    const n = src.length;
    let i = start + 1;
    let inClass = false;
    while (i < n) {
        const c = src[i];
        if (c === "\n" || c === "\r") return -1;
        if (c === "\\") {
            if (i + 1 >= n || src[i + 1] === "\n" || src[i + 1] === "\r") return -1;
            i += 2;
            continue;
        }
        if (c === "[") {
            inClass = true;
            i++;
            continue;
        }
        if (c === "]" && inClass) {
            inClass = false;
            i++;
            continue;
        }
        if (c === "/" && !inClass) {
            return i;
        }
        i++;
    }
    return -1;
}

function stripCommentsAndTemplates(src) {
    let out = "";
    let i = 0;
    const n = src.length;
    let prevNonWs = "";
    let prevWord = "";

    while (i < n) {
        const ch = src[i];
        const next = src[i + 1];

        if (ch === "/" && next === "/") {
            i += 2;
            while (i < n && src[i] !== "\n") i++;
            continue;
        }
        if (ch === "/" && next === "*") {
            i += 2;
            while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
                if (src[i] === "\n") out += "\n";
                i++;
            }
            i += 2;
            continue;
        }
        if (ch === "/" && (prevNonWs === "" || REGEX_PREV_CHARS.includes(prevNonWs) || REGEX_PREV_KEYWORDS.has(prevWord))) {
            const end = findRegexLiteralEnd(src, i);
            if (end !== -1) {
                out += "/(?:)/";
                i = end + 1;
                prevNonWs = "/";
                prevWord = "";
                continue;
            }
        }
        if (ch === '"' || ch === "'") {
            const quote = ch;
            out += ch;
            i++;
            while (i < n) {
                const c = src[i];
                if (c === "\\") {
                    out += src.slice(i, i + 2);
                    i += 2;
                    continue;
                }
                if (c === "\n") {
                    out += c;
                    i++;
                    break;
                }
                out += c;
                i++;
                if (c === quote) break;
            }
            prevNonWs = quote;
            prevWord = "";
            continue;
        }
        if (ch === "`") {
            out += "``";
            i++;
            let depth = 0;
            while (i < n) {
                const c = src[i];
                if (c === "\\") {
                    i += 2;
                    continue;
                }
                if (c === "$" && src[i + 1] === "{") {
                    depth++;
                    i += 2;
                    continue;
                }
                if (depth > 0 && c === "}") {
                    depth--;
                    i++;
                    continue;
                }
                if (depth === 0 && c === "`") {
                    i++;
                    break;
                }
                if (c === "\n") out += "\n";
                i++;
            }
            prevNonWs = "`";
            prevWord = "";
            continue;
        }
        if (/[A-Za-z_$]/.test(ch)) {
            let j = i + 1;
            while (j < n && /[A-Za-z0-9_$]/.test(src[j])) j++;
            const word = src.slice(i, j);
            out += word;
            prevWord = word;
            prevNonWs = word[word.length - 1];
            i = j;
            continue;
        }
        out += ch;
        if (!/\s/.test(ch)) {
            prevNonWs = ch;
            prevWord = "";
        }
        i++;
    }
    return out;
}

function isAllTypeNamedClause(clause) {
    const trimmed = clause.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return true;
    const specs = inner.split(",").map((s) => s.trim()).filter(Boolean);
    return specs.length > 0 && specs.every((s) => /^type\s+/.test(s));
}

function extractRelativeRuntimeImports(src) {
    const clean = stripCommentsAndTemplates(src);
    const specs = new Set();

    // 1. Static import ... from "..." (handles multiline `{ ... }` without crossing `;` or `=`)
    const importFromRe = /(?:^|[;\n}])\s*import\s*(\*\s*as\s+[A-Za-z_$][\w$]*|\{[^};=]*\}|(?!(?:type(?:\s*[*{\s]|\s+(?!from\b)[A-Za-z_$]))\b)[A-Za-z_$][\w$]*(?:\s*,\s*(?:\*\s*as\s+[A-Za-z_$][\w$]*|\{[^};=]*\}))?)\s*from\s*["'](\.[^"'\n]+)["']/g;
    for (const m of clean.matchAll(importFromRe)) {
        const clause = m[1].trim();
        const spec = m[2];
        if (!clause || isAllTypeNamedClause(clause)) continue;
        specs.add(spec);
    }

    // 2. Static re-export: export * / export * as ns / export { ... } from "..."
    const exportFromRe = /(?:^|[;\n}])\s*export\s*(?!type(?:\s*[*{\s]))(\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^};=]*\})\s*from\s*["'](\.[^"'\n]+)["']/g;
    for (const m of clean.matchAll(exportFromRe)) {
        const clause = m[1].trim();
        const spec = m[2];
        if (!clause || isAllTypeNamedClause(clause)) continue;
        specs.add(spec);
    }

    // 3. Side-effect import "..."
    const sideEffectRe = /(?:^|[;\n}])\s*import\s*["'](\.[^"'\n]+)["']/g;
    for (const m of clean.matchAll(sideEffectRe)) {
        specs.add(m[1]);
    }

    // 4. Runtime dynamic import("...") — exclude TS inline type imports `import("./foo").TypeName`
    const dynamicRe = /\bimport\s*\(\s*["'](\.[^"'\n]+)["']\s*\)(?!\s*\.)/g;
    for (const m of clean.matchAll(dynamicRe)) {
        specs.add(m[1]);
    }

    return [...specs];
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

    for (const file of files) {
        const text = readFileSync(path.join(patchedRoot, file), "utf8");
        const deps = [];
        for (const spec of extractRelativeRuntimeImports(text)) {
            const dep = resolveSpecifier(file, spec, fileSet);
            if (dep) deps.push(dep);
        }
        adj.set(file, [...new Set(deps)].sort());
    }

    const sccs = findSccs(files, adj);
    const violations = [];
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
