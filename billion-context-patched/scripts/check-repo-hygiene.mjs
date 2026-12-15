#!/usr/bin/env node
// Repository hygiene gate: enforces UTF-8 (no BOM) + LF line endings across
// source/docs, validates doc path references outside Non-Goals, and enforces
// root layout boundaries + upstream attribution licenses.
// Zero dependencies — runs with plain Node >= 22.13 on Windows and Unix.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SKIP_DIRS = new Set([
    ".git",
    "node_modules",
    "dist",
    "tmp",
    ".tmp",
    ".esbuild-tmp",
    "bili.log.archive",
]);

const FIXTURE_PREFIX_RE = /(?:^|\/)(?:tests\/fixtures|tests\/golden|kernel\/tests\/fixtures)\//;
const ENCODING_EXT_RE = /\.(?:ts|mts|mjs|js|md|json)$/i;
const SUBPATH_REF_RE = /(?:^|[\s`"'(])((?:\.\/)?(?:billion-context-patched\/)?(?:src|kernel\/src|kernel\/tests|tests|scripts|benchmarks)\/[A-Za-z0-9._\-/]+)(?=[\s`"').,;:\]]|$)/g;
const BACKTICK_SPAN_RE = /`([^`\n]+)`/g;
const MD_LINK_RE = /\[[^\]]*\]\(([^)\s#]+)(?:#[^)]*)?\)/g;

const ROOT_NAMED_FILES = new Set([
    "AGENTS.md",
    "README.md",
    "LICENSE",
    "bili-antigravity.json",
    "launch-antigravity.ps1",
    "launch-antigravity.cmd",
    "launch-antigravity-silent.vbs",
    "stop-bili-proxy.ps1",
    "stop-bili-proxy.cmd",
    "open-bili-dashboard.cmd",
]);

const ROOT_ALLOWLIST = new Set([
    ...ROOT_NAMED_FILES,
    ".gitignore",
    ".gitattributes",
    ".ignore",
    "billion-context-patched",
]);

const REQUIRED_LICENSE_MARKERS = [
    "MIT License",
    "Additional Term — Attribution on Product Surfaces",
    "https://github.com/ranxianglei/billion-context",
    "https://github.com/ranxianglei/acp-kernel",
];

const FORBIDDEN_ARTIFACT_PATTERNS = [
    { re: /(?:^|\/)bili\.log(?:\..+)?$/i, label: "proxy log file" },
    { re: /\.log$/i, label: "log file" },
    { re: /\.pid$/i, label: "PID file" },
    { re: /(?:^|\/)dist\//, label: "build output (dist/)" },
    { re: /(?:^|\/)node_modules\//, label: "dependencies (node_modules/)" },
    { re: /(?:^|\/)\.env(?:\..+)?$/, label: "local env file (.env*)" },
    { re: /\.tgz$/i, label: "tarball archive (*.tgz)" },
    { re: /\.db-(?:wal|shm)$/i, label: "SQLite runtime sidecar (*.db-wal/*.db-shm)" },
];

const FORBIDDEN_DB_DEPS = new Set([
    "better-sqlite3",
    "sql.js",
    "mysql2",
    "pg",
    "@libsql/client",
]);

const RETIRED_PATHS = [
    "pi-subagents",
    "verif",
    "billion-context-patched/pi-subagents",
    "billion-context-patched/verif",
    "billion-context-patched/src/storage/mysql.ts",
    "billion-context-patched/src/encrypt.ts",
    "billion-context-patched/src/nudge-decide.ts",
    "billion-context-patched/src/fake-completion.ts",
    "billion-context-patched/src/attach-heartbeat.ts",
    "billion-context-patched/kernel/src/block-ops.ts",
    "billion-context-patched/kernel/src/filter",
    "billion-context-patched/kernel/src/panel",
    "billion-context-patched/kernel/src/wire/openai.ts",
    "billion-context-patched/kernel/src/wire/responses.ts",
    "billion-context-patched/kernel/src/wire/anthropic.ts",
];

// Ephemeral AI planning/archive directories and shadow rule/handoff files forbidden anywhere in the tree.
const FORBIDDEN_RECURSIVE_DIR_PATTERNS = [
    { re: /(?:^|\/)plans?\//i, label: "ephemeral plan(s)/ directory" },
    { re: /(?:^|\/)archives?\//i, label: "ephemeral archive(s)/ directory" },
    { re: /(?:^|\/)specs\/changes\//i, label: "ephemeral specs/changes/ directory" },
];

const FORBIDDEN_RECURSIVE_FILE_PATTERNS = [
    { re: /(?:^|\/)(?:HANDOFF|CLAUDE|CURSOR)\.md$/i, label: "shadow handoff/agent instruction file" },
    { re: /\/AGENTS\.md$/i, label: "nested AGENTS.md (root AGENTS.md is the single entry)" },
];

const DOC_NPM_RUN_RE = /\bnpm(?:\s+--prefix\s+([A-Za-z0-9._\-/]+))?\s+run\s+([A-Za-z0-9:._\-<>]+)/g;

// Detects unsplit secret literals inside benchmark source files (must be
// constructed dynamically at runtime so secret scanners never trip).
const BENCHMARK_SECRET_PATTERNS = [
    { re: /\bAKIA[0-9A-Z]{16}\b/, label: "AWS access key literal" },
    { re: /\bAIza[0-9A-Za-z_-]{35}\b/, label: "Google API key literal" },
    { re: /\bghp_[A-Za-z0-9]{36}\b/, label: "GitHub PAT literal" },
    { re: /\bsk-[A-Za-z0-9]{20,}\b/, label: "sk- API key literal" },
    { re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/, label: "PEM private key literal" },
];

function listRepoFiles(repoRoot) {
    if (existsSync(path.join(repoRoot, ".git"))) {
        const raw = execFileSync(
            "git",
            ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
            { cwd: repoRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
        );
        const out = [];
        const seen = new Set();
        for (const rel of raw.split("\0")) {
            if (!rel || seen.has(rel)) continue;
            if (!existsSync(path.join(repoRoot, rel))) continue;
            seen.add(rel);
            out.push(rel);
        }
        return out;
    }

    const out = [];
    const walk = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (SKIP_DIRS.has(entry.name)) continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else if (entry.isFile()) {
                out.push(path.relative(repoRoot, full).replace(/\\/g, "/"));
            }
        }
    };
    walk(repoRoot);
    return out;
}

function hasWildcardOrPlaceholder(ref, allowParentNav = false) {
    if (ref.includes("*") || ref.includes("{") || ref.includes("}") || ref.includes("<") || ref.includes(">")) {
        return true;
    }
    if (!ref.includes("..")) return false;
    if (!allowParentNav) return true;
    // Allow real parent-directory segments (`../`), while still skipping
    // ellipsis/range placeholders such as `m001..m002` or `foo...bar`.
    return ref.split("/").some((seg) => seg !== ".." && seg.includes(".."));
}

function resolveDocRef(repoRoot, docRel, ref, isRelativeLink) {
    const clean = ref.replace(/^\.\//, "");
    if (isRelativeLink) {
        const rootAbs = path.resolve(repoRoot);
        const fromDoc = path.resolve(rootAbs, path.dirname(docRel), clean);
        const relToRoot = path.relative(rootAbs, fromDoc);
        if (relToRoot.startsWith("..") || path.isAbsolute(relToRoot)) return false;
        return existsSync(fromDoc);
    }
    const candidates = [
        path.join(repoRoot, clean),
        path.join(repoRoot, "billion-context-patched", clean),
    ];
    return candidates.some((c) => existsSync(c));
}

export function checkTextEncodings(repoRoot) {
    const violations = [];
    let checkedFiles = 0;

    for (const rel of listRepoFiles(repoRoot)) {
        if (!ENCODING_EXT_RE.test(rel)) continue;
        if (FIXTURE_PREFIX_RE.test(rel)) continue;
        if (/(?:^|\/)(?:node_modules|dist|\.git|bili\.log\.archive|tmp|\.tmp)\//.test(rel)) continue;

        checkedFiles++;
        const buf = readFileSync(path.join(repoRoot, rel));
        if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
            violations.push({
                check: "encoding",
                file: rel,
                message: "UTF-8 BOM is forbidden (must be UTF-8 without BOM)",
            });
        }
        if (buf.includes(0x0d)) {
            violations.push({
                check: "encoding",
                file: rel,
                message: "CRLF line ending detected (must use LF)",
            });
        }
    }

    return { checkedFiles, violations };
}

export function checkDocPathRefs(repoRoot) {
    const docFiles = listRepoFiles(repoRoot)
        .filter((rel) => /\.md$/i.test(rel))
        .filter((rel) => !/(?:^|\/)(?:node_modules|dist|\.git|bili\.log\.archive|tmp|\.tmp)\//.test(rel))
        .sort();

    const violations = [];
    let checkedRefs = 0;

    for (const docRel of docFiles) {
        const lines = readFileSync(path.join(repoRoot, docRel), "utf8").split(/\r?\n/);
        let inNonGoals = false;

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (/^##\s+/.test(line)) {
                inNonGoals = /^##\s+(?:\d+\.\s*)?(?:明确不做什么(?=$|[\s（(:：])|Non-Goals\b)/i.test(line);
                continue;
            }
            if (inNonGoals) continue;

            const seenOnLine = new Set();

            MD_LINK_RE.lastIndex = 0;
            let m;
            while ((m = MD_LINK_RE.exec(line)) !== null) {
                const target = m[1].trim();
                if (!target || /^(?:https?:|mailto:|file:|#)/i.test(target)) continue;
                if (hasWildcardOrPlaceholder(target, true)) continue;
                if (seenOnLine.has(`link:${target}`)) continue;
                seenOnLine.add(`link:${target}`);
                checkedRefs++;
                if (!resolveDocRef(repoRoot, docRel, target, true)) {
                    violations.push({
                        check: "doc-ref",
                        file: docRel,
                        line: i + 1,
                        ref: target,
                        message: `Broken relative markdown link: ${target}`,
                    });
                }
            }

            // Mask markdown link targets so [label](path) is validated once by MD_LINK_RE above.
            const lineWithoutLinks = line.replace(MD_LINK_RE, "[]()");

            SUBPATH_REF_RE.lastIndex = 0;
            while ((m = SUBPATH_REF_RE.exec(lineWithoutLinks)) !== null) {
                const raw = m[1];
                if (hasWildcardOrPlaceholder(raw)) continue;
                const normalized = raw.replace(/^\.\//, "");
                if (seenOnLine.has(`sub:${normalized}`)) continue;
                seenOnLine.add(`sub:${normalized}`);
                checkedRefs++;
                if (!resolveDocRef(repoRoot, docRel, normalized, false)) {
                    violations.push({
                        check: "doc-ref",
                        file: docRel,
                        line: i + 1,
                        ref: raw,
                        message: `Referenced path does not exist: ${raw}`,
                    });
                }
            }

            BACKTICK_SPAN_RE.lastIndex = 0;
            while ((m = BACKTICK_SPAN_RE.exec(line)) !== null) {
                const span = m[1].trim();
                if (!ROOT_NAMED_FILES.has(span)) continue;
                if (seenOnLine.has(`root:${span}`)) continue;
                seenOnLine.add(`root:${span}`);
                checkedRefs++;
                if (!existsSync(path.join(repoRoot, span))) {
                    violations.push({
                        check: "doc-ref",
                        file: docRel,
                        line: i + 1,
                        ref: span,
                        message: `Referenced root file does not exist: ${span}`,
                    });
                }
            }
        }
    }

    return { checkedDocs: docFiles.length, checkedRefs, violations };
}

function loadPackageScripts(repoRoot, prefix) {
    const candidates = prefix
        ? [
            path.join(repoRoot, "billion-context-patched", prefix, "package.json"),
            path.join(repoRoot, prefix, "package.json"),
        ]
        : [
            path.join(repoRoot, "billion-context-patched", "package.json"),
            path.join(repoRoot, "package.json"),
        ];
    for (const pkgPath of candidates) {
        if (!existsSync(pkgPath)) continue;
        try {
            const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
            return { found: true, scripts: pkg?.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {} };
        } catch {
            return { found: true, scripts: {} };
        }
    }
    return { found: false, scripts: {} };
}

export function checkDocNpmScripts(repoRoot) {
    const docFiles = listRepoFiles(repoRoot)
        .filter((rel) => /\.md$/i.test(rel))
        .filter((rel) => !/(?:^|\/)(?:node_modules|dist|\.git|bili\.log\.archive|tmp|\.tmp)\//.test(rel))
        .sort();

    const pkgCache = new Map();
    const getScripts = (prefix) => {
        const key = prefix || "";
        if (!pkgCache.has(key)) pkgCache.set(key, loadPackageScripts(repoRoot, key));
        return pkgCache.get(key);
    };

    const violations = [];
    let checkedScripts = 0;

    for (const docRel of docFiles) {
        const lines = readFileSync(path.join(repoRoot, docRel), "utf8").split(/\r?\n/);
        let inNonGoals = false;

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (/^##\s+/.test(line)) {
                inNonGoals = /^##\s+(?:\d+\.\s*)?(?:明确不做什么(?=$|[\s（(:：])|Non-Goals\b)/i.test(line);
                continue;
            }
            if (inNonGoals) continue;

            const seenOnLine = new Set();
            DOC_NPM_RUN_RE.lastIndex = 0;
            let m;
            while ((m = DOC_NPM_RUN_RE.exec(line)) !== null) {
                const prefix = (m[1] ?? "").replace(/^\.\//, "");
                const script = m[2];
                if (hasWildcardOrPlaceholder(script) || (prefix && hasWildcardOrPlaceholder(prefix))) continue;
                const key = `${prefix}::${script}`;
                if (seenOnLine.has(key)) continue;
                seenOnLine.add(key);

                const target = getScripts(prefix);
                if (!target.found) {
                    checkedScripts++;
                    violations.push({
                        check: "doc-npm-script",
                        file: docRel,
                        line: i + 1,
                        ref: prefix ? `npm --prefix ${prefix} run ${script}` : `npm run ${script}`,
                        message: `Referenced npm prefix package.json does not exist: ${prefix || "(default)"}`,
                    });
                    continue;
                }
                checkedScripts++;
                if (!Object.prototype.hasOwnProperty.call(target.scripts, script)) {
                    violations.push({
                        check: "doc-npm-script",
                        file: docRel,
                        line: i + 1,
                        ref: prefix ? `npm --prefix ${prefix} run ${script}` : `npm run ${script}`,
                        message: `Referenced npm script "${script}" is not defined in ${prefix ? `${prefix}/` : ""}package.json`,
                    });
                }
            }
        }
    }

    return { checkedDocs: docFiles.length, checkedScripts, violations };
}

export function checkRootLayoutAndLicenses(repoRoot) {
    const violations = [];
    const topEntries = new Set();

    if (existsSync(path.join(repoRoot, ".git"))) {
        for (const rel of listRepoFiles(repoRoot)) {
            const top = rel.split("/")[0];
            if (top) topEntries.add(top);
        }
    } else {
        for (const entry of readdirSync(repoRoot, { withFileTypes: true })) {
            if (SKIP_DIRS.has(entry.name)) continue;
            if (/^(?:bili\.log(?:\..*)?|bili-proxy\.pid|.*\.log|.*\.pid)$/i.test(entry.name)) continue;
            topEntries.add(entry.name);
        }
    }

    for (const top of [...topEntries].sort()) {
        if (!ROOT_ALLOWLIST.has(top)) {
            violations.push({
                check: "root-layout",
                file: top,
                message: `Unexpected root entry outside whitelist: ${top}`,
            });
        }
    }

    for (const licRel of ["LICENSE", "billion-context-patched/LICENSE"]) {
        const licPath = path.join(repoRoot, licRel);
        if (!existsSync(licPath)) {
            violations.push({
                check: "license",
                file: licRel,
                message: `Missing required license file: ${licRel}`,
            });
            continue;
        }
        const text = readFileSync(licPath, "utf8");
        for (const marker of REQUIRED_LICENSE_MARKERS) {
            if (!text.includes(marker)) {
                violations.push({
                    check: "license",
                    file: licRel,
                    message: `Missing required attribution/license clause "${marker}" in ${licRel}`,
                });
            }
        }
    }

    return { checkedTopEntries: topEntries.size, violations };
}

export function checkForbiddenTrackedArtifacts(repoRoot) {
    const violations = [];
    let files;
    if (existsSync(path.join(repoRoot, ".git"))) {
        const raw = execFileSync(
            "git",
            ["ls-files", "-z", "--cached"],
            { cwd: repoRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
        );
        files = raw.split("\0").filter(Boolean);
    } else {
        files = [];
        const walk = (dir) => {
            for (const entry of readdirSync(dir, { withFileTypes: true })) {
                if (entry.name === ".git") continue;
                const full = path.join(dir, entry.name);
                const rel = path.relative(repoRoot, full).replace(/\\/g, "/");
                if (entry.isDirectory()) {
                    if (entry.name === "dist" || entry.name === "node_modules") {
                        files.push(`${rel}/`);
                        continue;
                    }
                    walk(full);
                } else if (entry.isFile()) {
                    files.push(rel);
                }
            }
        };
        walk(repoRoot);
    }

    for (const rel of files) {
        for (const { re, label } of FORBIDDEN_ARTIFACT_PATTERNS) {
            if (re.test(rel)) {
                violations.push({
                    check: "forbidden-artifact",
                    file: rel,
                    message: `Runtime/build artifact must never be tracked in repo (${label}): ${rel}`,
                });
                break;
            }
        }
    }

    return { checkedTrackedFiles: files.length, violations };
}

function parseMinNodeVersion(spec) {
    const m = />=\s*(\d+)\.(\d+)/.exec(String(spec ?? ""));
    if (!m) return null;
    return { major: Number(m[1]), minor: Number(m[2]) };
}

export function checkArchitectureBoundaries(repoRoot) {
    const violations = [];

    const pkgRel = "billion-context-patched/package.json";
    const pkgPath = path.join(repoRoot, pkgRel);
    if (existsSync(pkgPath)) {
        try {
            const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
            const runtimeDeps = Object.keys(pkg.dependencies ?? {});
            if (runtimeDeps.length > 0) {
                violations.push({
                    check: "arch-boundary",
                    file: pkgRel,
                    message: `Runtime dependencies must stay empty (zero hard deps); found: ${runtimeDeps.join(", ")}`,
                });
            }
            const nodeVer = parseMinNodeVersion(pkg.engines?.node);
            if (!nodeVer || nodeVer.major < 22 || (nodeVer.major === 22 && nodeVer.minor < 13)) {
                violations.push({
                    check: "arch-boundary",
                    file: pkgRel,
                    message: `engines.node must require >=22.13 (native node:sqlite); found: ${String(pkg.engines?.node ?? "<missing>")}`,
                });
            }
            for (const section of ["dependencies", "optionalDependencies", "devDependencies"]) {
                const deps = pkg[section] ?? {};
                for (const name of Object.keys(deps)) {
                    if (FORBIDDEN_DB_DEPS.has(name)) {
                        violations.push({
                            check: "arch-boundary",
                            file: pkgRel,
                            message: `Forbidden multi-driver DB dependency "${name}" in ${section} (native node:sqlite only)`,
                        });
                    }
                }
            }
        } catch (err) {
            violations.push({
                check: "arch-boundary",
                file: pkgRel,
                message: `Failed to parse ${pkgRel}: ${String(err)}`,
            });
        }
    }

    for (const retiredRel of RETIRED_PATHS) {
        if (existsSync(path.join(repoRoot, retiredRel))) {
            violations.push({
                check: "arch-boundary",
                file: retiredRel,
                message: `Retired non-Antigravity directory/module must not be restored: ${retiredRel}`,
            });
        }
    }

    for (const rel of listRepoFiles(repoRoot)) {
        for (const { re, label } of FORBIDDEN_RECURSIVE_DIR_PATTERNS) {
            if (re.test(rel)) {
                violations.push({
                    check: "arch-boundary",
                    file: rel,
                    message: `Forbidden ${label} must not be created or committed anywhere in the repository: ${rel}`,
                });
                break;
            }
        }
        for (const { re, label } of FORBIDDEN_RECURSIVE_FILE_PATTERNS) {
            if (re.test(rel)) {
                violations.push({
                    check: "arch-boundary",
                    file: rel,
                    message: `Forbidden ${label} must not be created or committed: ${rel}`,
                });
                break;
            }
        }
    }

    const benchDir = path.join(repoRoot, "billion-context-patched/benchmarks");
    if (existsSync(benchDir)) {
        const walkBench = (dir) => {
            for (const entry of readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    walkBench(full);
                    continue;
                }
                if (!entry.isFile() || !/\.(?:ts|mts|mjs|js)$/i.test(entry.name)) continue;
                const rel = path.relative(repoRoot, full).replace(/\\/g, "/");
                const lines = readFileSync(full, "utf8").split(/\r?\n/);
                for (let i = 0; i < lines.length; i++) {
                    for (const { re, label } of BENCHMARK_SECRET_PATTERNS) {
                        if (re.test(lines[i])) {
                            violations.push({
                                check: "arch-boundary",
                                file: rel,
                                line: i + 1,
                                message: `Plaintext ${label} forbidden in benchmarks source (assemble dynamically at runtime)`,
                            });
                        }
                    }
                }
            }
        };
        walkBench(benchDir);
    }

    return { violations };
}

export function checkRepoHygiene(repoRoot) {
    const enc = checkTextEncodings(repoRoot);
    const docs = checkDocPathRefs(repoRoot);
    const npmScripts = checkDocNpmScripts(repoRoot);
    const layout = checkRootLayoutAndLicenses(repoRoot);
    const artifacts = checkForbiddenTrackedArtifacts(repoRoot);
    const arch = checkArchitectureBoundaries(repoRoot);
    const violations = [
        ...enc.violations,
        ...docs.violations,
        ...npmScripts.violations,
        ...layout.violations,
        ...artifacts.violations,
        ...arch.violations,
    ];
    return {
        ok: violations.length === 0,
        checkedFiles: enc.checkedFiles,
        checkedRefs: docs.checkedRefs,
        checkedScripts: npmScripts.checkedScripts,
        violations,
    };
}

const invoked = process.argv[1];
const isMain = !!invoked && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(invoked);
if (isMain) {
    const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
    const repoRoot = process.argv[2] ? path.resolve(process.argv[2]) : defaultRoot;
    const result = checkRepoHygiene(repoRoot);
    if (!result.ok) {
        console.error(`repo-hygiene: FAIL (${result.violations.length} violation(s)):`);
        for (const v of result.violations) {
            const loc = v.line ? `${v.file}:${v.line}` : v.file;
            console.error(`  [${v.check}] ${loc}: ${v.message}`);
        }
        process.exit(1);
    }
    console.log(`repo-hygiene: ok (${result.checkedFiles} text files, ${result.checkedRefs} doc refs, ${result.checkedScripts} npm scripts verified)`);
}
