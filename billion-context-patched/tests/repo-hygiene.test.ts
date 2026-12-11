import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    checkArchitectureBoundaries,
    checkDocNpmScripts,
    checkDocPathRefs,
    checkForbiddenTrackedArtifacts,
    checkRepoHygiene,
    checkRootLayoutAndLicenses,
    checkTextEncodings,
} from "../scripts/check-repo-hygiene.mjs";
import { loadOptions } from "../src/config.ts";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PATCHED_DIR = path.resolve(TEST_DIR, "..");
const REPO_ROOT = path.resolve(PATCHED_DIR, "..");

const VALID_LICENSE = [
    "MIT License",
    "Additional Term — Attribution on Product Surfaces",
    "https://github.com/ranxianglei/billion-context",
    "https://github.com/ranxianglei/acp-kernel",
].join("\n");

function makeTempRepo(): string {
    return mkdtempSync(path.join(os.tmpdir(), "bili-repo-hygiene-"));
}

test("real repository passes checkRepoHygiene cleanly", () => {
    const res = checkRepoHygiene(REPO_ROOT);
    assert.equal(res.ok, true, `Unexpected hygiene violations: ${JSON.stringify(res.violations, null, 2)}`);
    assert.equal(res.violations.length, 0);
    assert.ok(res.checkedFiles > 100);
    assert.ok(res.checkedRefs > 30);
    assert.ok(res.checkedScripts >= 10);
});

test("checkTextEncodings detects UTF-8 BOM and CRLF while skipping fixtures", () => {
    const tmp = makeTempRepo();
    try {
        mkdirSync(path.join(tmp, "billion-context-patched/src"), { recursive: true });
        mkdirSync(path.join(tmp, "billion-context-patched/tests/fixtures"), { recursive: true });

        writeFileSync(path.join(tmp, "AGENTS.md"), "# ok\nline2\n", "utf8");
        writeFileSync(
            path.join(tmp, "billion-context-patched/src/bom.ts"),
            Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("export const a = 1;\n", "utf8")]),
        );
        writeFileSync(
            path.join(tmp, "billion-context-patched/src/crlf.ts"),
            "export const b = 2;\r\n",
            "utf8",
        );
        // Fixtures may carry BOM/CRLF verbatim captures and must be skipped.
        writeFileSync(
            path.join(tmp, "billion-context-patched/tests/fixtures/raw.json"),
            Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("{\"k\":1}\r\n", "utf8")]),
        );

        const res = checkTextEncodings(tmp);
        assert.equal(res.checkedFiles, 3);
        assert.equal(res.violations.length, 2);
        assert.ok(res.violations.some((v) => v.file === "billion-context-patched/src/bom.ts" && v.message.includes("BOM")));
        assert.ok(res.violations.some((v) => v.file === "billion-context-patched/src/crlf.ts" && v.message.includes("CRLF")));
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("checkDocPathRefs detects broken paths/links while ignoring Non-Goals and wildcards", () => {
    const tmp = makeTempRepo();
    try {
        mkdirSync(path.join(tmp, "billion-context-patched/src"), { recursive: true });
        mkdirSync(path.join(tmp, "billion-context-patched/tests/fixtures/demo"), { recursive: true });
        writeFileSync(path.join(tmp, "billion-context-patched/src/real.ts"), "export const x = 1;\n", "utf8");
        writeFileSync(
            path.join(tmp, "billion-context-patched/tests/fixtures/demo/manifest.json"),
            "{\"ok\":true}\n",
            "utf8",
        );
        writeFileSync(
            path.join(tmp, "AGENTS.md"),
            [
                "# Rules",
                "- Valid code: `src/real.ts` and `src/stream*.ts` and `tests/pbt-*.test.ts`.",
                "- Missing link: [missing](tests/fixtures/missing-doc.md)",
                "- Missing code: `src/does-not-exist.ts`",
            ].join("\n") + "\n",
            "utf8",
        );
        writeFileSync(
            path.join(tmp, "billion-context-patched/tests/fixtures/demo/README.md"),
            [
                "# Demo Fixture",
                "## 核心职责与不可违反不变量",
                "- Uses `src/real.ts` and [`manifest.json`](./manifest.json).",
                "- Missing fixture link: [broken](../missing-fixture.md)",
                "## 明确不做什么（Non-Goals）",
                "- Does not keep `src/retired-old.ts` or `kernel/src/filter/*`.",
                "## 核心验证入口",
                "- `tests/missing-test.test.ts`",
            ].join("\n") + "\n",
            "utf8",
        );

        const res = checkDocPathRefs(tmp);
        assert.equal(res.checkedDocs, 2);
        assert.equal(res.violations.length, 4);
        const refs = res.violations.map((v) => v.ref);
        assert.ok(refs.includes("tests/fixtures/missing-doc.md"));
        assert.ok(refs.includes("src/does-not-exist.ts"));
        assert.ok(refs.includes("../missing-fixture.md"));
        assert.ok(refs.includes("tests/missing-test.test.ts"));
        assert.ok(!refs.includes("src/retired-old.ts"));
        assert.ok(!refs.includes("src/stream*.ts"));
        assert.ok(!refs.includes("tests/pbt-*.test.ts"));
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("checkRootLayoutAndLicenses detects unexpected root entries and stripped attribution", () => {
    const tmp = makeTempRepo();
    try {
        mkdirSync(path.join(tmp, "billion-context-patched"), { recursive: true });
        mkdirSync(path.join(tmp, "specs"), { recursive: true });
        writeFileSync(path.join(tmp, "AGENTS.md"), "# ok\n", "utf8");
        writeFileSync(path.join(tmp, "stray-notes.md"), "oops\n", "utf8");
        writeFileSync(path.join(tmp, "LICENSE"), VALID_LICENSE + "\n", "utf8");
        writeFileSync(path.join(tmp, "billion-context-patched/LICENSE"), "MIT License\n", "utf8");

        const res = checkRootLayoutAndLicenses(tmp);
        assert.ok(res.violations.some((v) => v.check === "root-layout" && v.file === "stray-notes.md"));
        assert.ok(res.violations.some((v) => v.check === "root-layout" && v.file === "specs"));
        assert.ok(res.violations.some((v) => v.check === "license" && v.file === "billion-context-patched/LICENSE"));
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("checkForbiddenTrackedArtifacts catches logs, pids, dist, .env, and tarballs", () => {
    const tmp = makeTempRepo();
    try {
        mkdirSync(path.join(tmp, "billion-context-patched/dist"), { recursive: true });
        writeFileSync(path.join(tmp, "bili.log"), "line\n", "utf8");
        writeFileSync(path.join(tmp, "bili-proxy.pid"), "1234\n", "utf8");
        writeFileSync(path.join(tmp, ".env.local"), "SECRET=1\n", "utf8");
        writeFileSync(path.join(tmp, "release.tgz"), "tar\n", "utf8");
        writeFileSync(path.join(tmp, "billion-context-patched/dist/index.js"), "// built\n", "utf8");

        const res = checkForbiddenTrackedArtifacts(tmp);
        const files = res.violations.map((v) => v.file);
        assert.ok(files.includes("bili.log"));
        assert.ok(files.includes("bili-proxy.pid"));
        assert.ok(files.includes(".env.local"));
        assert.ok(files.includes("release.tgz"));
        assert.ok(files.includes("billion-context-patched/dist/"));
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("checkArchitectureBoundaries enforces zero hard deps, native node:sqlite, retired paths, and dynamic benchmark keys", () => {
    const tmp = makeTempRepo();
    try {
        mkdirSync(path.join(tmp, "billion-context-patched/src/storage"), { recursive: true });
        mkdirSync(path.join(tmp, "billion-context-patched/benchmarks"), { recursive: true });
        mkdirSync(path.join(tmp, "pi-subagents"), { recursive: true });
        writeFileSync(
            path.join(tmp, "billion-context-patched/package.json"),
            JSON.stringify({
                dependencies: { "better-sqlite3": "^11.0.0" },
                engines: { node: ">=20.0" },
            }),
            "utf8",
        );
        writeFileSync(path.join(tmp, "billion-context-patched/src/storage/mysql.ts"), "export {};\n", "utf8");
        // Assemble sample secret dynamically in test source so this test itself has zero secret literals.
        const fakeAws = "AKIA" + "IOSFODNN7EXAMPLE";
        writeFileSync(
            path.join(tmp, "billion-context-patched/benchmarks/bad.ts"),
            `export const leaked = "${fakeAws}";\n`,
            "utf8",
        );

        const res = checkArchitectureBoundaries(tmp);
        assert.ok(res.violations.some((v) => v.message.includes("Runtime dependencies must stay empty")));
        assert.ok(res.violations.some((v) => v.message.includes("engines.node")));
        assert.ok(res.violations.some((v) => v.message.includes("better-sqlite3")));
        assert.ok(res.violations.some((v) => v.file === "pi-subagents"));
        assert.ok(res.violations.some((v) => v.file === "billion-context-patched/src/storage/mysql.ts"));
        assert.ok(res.violations.some((v) => v.file === "billion-context-patched/benchmarks/bad.ts" && v.message.includes("AWS")));
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("loadOptions defaults to loopback host 127.0.0.1 and Antigravity upstream", () => {
    const opts = loadOptions({});
    assert.equal(opts.host, "127.0.0.1");
    assert.equal(opts.upstream, "https://daily-cloudcode-pa.googleapis.com");
});

test("checkRepoHygiene allows root .ignore and NUL-splits non-ASCII git paths with core.quotepath=true", () => {
    const tmp = makeTempRepo();
    try {
        execFileSync("git", ["init", "-q"], { cwd: tmp });
        execFileSync("git", ["config", "core.quotepath", "true"], { cwd: tmp });
        mkdirSync(path.join(tmp, "billion-context-patched"), { recursive: true });
        mkdirSync(path.join(tmp, "体检报告"), { recursive: true });
        writeFileSync(path.join(tmp, "LICENSE"), VALID_LICENSE + "\n", "utf8");
        writeFileSync(path.join(tmp, "billion-context-patched/LICENSE"), VALID_LICENSE + "\n", "utf8");
        writeFileSync(path.join(tmp, ".ignore"), "体检报告/\n", "utf8");
        writeFileSync(path.join(tmp, "体检报告/2026-12-11.md"), "# 体检报告\r\n", "utf8");

        // Unignored non-ASCII directory must be detected verbatim (not octal-escaped) and its CRLF caught
        const before = checkRepoHygiene(tmp);
        assert.equal(before.ok, false);
        assert.ok(before.violations.some((v) => v.check === "root-layout" && v.file === "体检报告"), `expected verbatim root-layout violation: ${JSON.stringify(before.violations)}`);
        assert.ok(before.violations.some((v) => v.check === "encoding" && v.file === "体检报告/2026-12-11.md"), `expected verbatim encoding violation: ${JSON.stringify(before.violations)}`);

        // Once ignored via .gitignore, root .ignore stays allowed and the local report directory passes cleanly
        writeFileSync(path.join(tmp, ".gitignore"), "体检报告/\n", "utf8");
        const after = checkRepoHygiene(tmp);
        assert.equal(after.ok, true, `expected clean pass after ignoring report dir: ${JSON.stringify(after.violations)}`);
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("checkArchitectureBoundaries blocks singular plan/archive dirs and shadow HANDOFF/CLAUDE/CURSOR/nested AGENTS files", () => {
    const tmp = makeTempRepo();
    try {
        mkdirSync(path.join(tmp, "billion-context-patched/plan"), { recursive: true });
        mkdirSync(path.join(tmp, "billion-context-patched/archive"), { recursive: true });
        mkdirSync(path.join(tmp, "billion-context-patched/src"), { recursive: true });
        writeFileSync(path.join(tmp, "AGENTS.md"), "# root entry\n", "utf8");
        writeFileSync(path.join(tmp, "billion-context-patched/plan/draft.md"), "# draft\n", "utf8");
        writeFileSync(path.join(tmp, "billion-context-patched/archive/old.md"), "# old\n", "utf8");
        writeFileSync(path.join(tmp, "billion-context-patched/HANDOFF.md"), "# handoff\n", "utf8");
        writeFileSync(path.join(tmp, "billion-context-patched/CLAUDE.md"), "# claude\n", "utf8");
        writeFileSync(path.join(tmp, "billion-context-patched/CURSOR.md"), "# cursor\n", "utf8");
        writeFileSync(path.join(tmp, "billion-context-patched/AGENTS.md"), "# nested\n", "utf8");
        writeFileSync(path.join(tmp, "billion-context-patched/src/ok.ts"), "export const ok = 1;\n", "utf8");

        const res = checkArchitectureBoundaries(tmp);
        const files = res.violations.map((v) => v.file);
        assert.ok(files.includes("billion-context-patched/plan/draft.md"));
        assert.ok(files.includes("billion-context-patched/archive/old.md"));
        assert.ok(files.includes("billion-context-patched/HANDOFF.md"));
        assert.ok(files.includes("billion-context-patched/CLAUDE.md"));
        assert.ok(files.includes("billion-context-patched/CURSOR.md"));
        assert.ok(files.includes("billion-context-patched/AGENTS.md"));
        assert.ok(!files.includes("AGENTS.md"), "root AGENTS.md must stay allowed");
        assert.ok(!files.includes("billion-context-patched/src/ok.ts"));
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("checkDocNpmScripts validates npm run commands against package.json while ignoring Non-Goals and placeholders", () => {
    const tmp = makeTempRepo();
    try {
        mkdirSync(path.join(tmp, "billion-context-patched/kernel"), { recursive: true });
        writeFileSync(
            path.join(tmp, "billion-context-patched/package.json"),
            JSON.stringify({ scripts: { "check:fast": "node x.mjs", build: "tsup" } }),
            "utf8",
        );
        writeFileSync(
            path.join(tmp, "billion-context-patched/kernel/package.json"),
            JSON.stringify({ scripts: { build: "tsup" } }),
            "utf8",
        );
        writeFileSync(
            path.join(tmp, "AGENTS.md"),
            [
                "# Entry",
                "- Good: `npm run check:fast`, `npm --prefix kernel run build`, `npm run <placeholder>`.",
                "- Bad default: `npm run ghost:gate`",
                "- Bad prefix script: `npm --prefix kernel run ghost-kernel`",
                "- Bad prefix dir: `npm --prefix missing-pkg run build`",
                "## Non-Goals",
                "- Retired: `npm run old-retired-script`",
            ].join("\n") + "\n",
            "utf8",
        );

        const res = checkDocNpmScripts(tmp);
        assert.equal(res.checkedDocs, 1);
        assert.equal(res.checkedScripts, 5);
        assert.equal(res.violations.length, 3);
        const refs = res.violations.map((v) => v.ref);
        assert.ok(refs.includes("npm run ghost:gate"));
        assert.ok(refs.includes("npm --prefix kernel run ghost-kernel"));
        assert.ok(refs.includes("npm --prefix missing-pkg run build"));
        assert.ok(!refs.includes("npm run old-retired-script"));
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});
