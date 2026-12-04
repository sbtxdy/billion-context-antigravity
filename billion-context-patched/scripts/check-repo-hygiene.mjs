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
const SUBPATH_REF_RE = /(?:^|[\s`"'(])((?:\.\/)?(?:billion-context-patched\/)?(?:src|kernel\/src|kernel\/tests|tests|scripts|benchmarks|specs)\/[A-Za-z0-9._\-/]+)(?=[\s`"').,;:\]]|$)/g;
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
    "specs",
    "billion-context-patched",
]);

const REQUIRED_LICENSE_MARKERS = [
    "MIT License",
    "Additional Term — Attribution on Product Surfaces",
    "https://github.com/ranxianglei/billion-context",
    "https://github.com/ranxianglei/acp-kernel",
];

function listRepoFiles(repoRoot) {
    if (existsSync(path.join(repoRoot, ".git"))) {
        const raw = execFileSync(
            "git",
            ["ls-files", "--cached", "--others", "--exclude-standard"],
            { cwd: repoRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
        );
        const out = [];
        const seen = new Set();
        for (const line of raw.split("\n")) {
            const rel = line.replace(/\r$/, "");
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

function hasWildcardOrPlaceholder(ref) {
    return ref.includes("*") || ref.includes("{") || ref.includes("}") || ref.includes("<") || ref.includes(">") || ref.includes("..");
}

function resolveDocRef(repoRoot, docRel, ref, isRelativeLink) {
    const clean = ref.replace(/^\.\//, "");
    if (isRelativeLink) {
        const fromDoc = path.resolve(repoRoot, path.dirname(docRel), clean);
        if (existsSync(fromDoc)) return true;
        return false;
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
    const docFiles = [];
    for (const fixed of ["AGENTS.md", "README.md"]) {
        if (existsSync(path.join(repoRoot, fixed))) docFiles.push(fixed);
    }
    const specsDir = path.join(repoRoot, "specs");
    if (existsSync(specsDir)) {
        const specEntries = readdirSync(specsDir, { withFileTypes: true })
            .filter((e) => e.isFile() && e.name.endsWith(".md"))
            .map((e) => `specs/${e.name}`)
            .sort();
        docFiles.push(...specEntries);
    }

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
                if (hasWildcardOrPlaceholder(target)) continue;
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

export function checkRepoHygiene(repoRoot) {
    const enc = checkTextEncodings(repoRoot);
    const docs = checkDocPathRefs(repoRoot);
    const layout = checkRootLayoutAndLicenses(repoRoot);
    const violations = [...enc.violations, ...docs.violations, ...layout.violations];
    return {
        ok: violations.length === 0,
        checkedFiles: enc.checkedFiles,
        checkedRefs: docs.checkedRefs,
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
    console.log(`repo-hygiene: ok (${result.checkedFiles} text files, ${result.checkedRefs} doc refs verified)`);
}
