import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    checkDocPathRefs,
    checkRepoHygiene,
    checkRootLayoutAndLicenses,
    checkTextEncodings,
} from "../scripts/check-repo-hygiene.mjs";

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
        mkdirSync(path.join(tmp, "specs"), { recursive: true });
        mkdirSync(path.join(tmp, "billion-context-patched/src"), { recursive: true });
        writeFileSync(path.join(tmp, "billion-context-patched/src/real.ts"), "export const x = 1;\n", "utf8");
        writeFileSync(
            path.join(tmp, "AGENTS.md"),
            [
                "# Rules",
                "- Valid code: `src/real.ts` and `src/stream*.ts` and `specs/<module>.md`.",
                "- Missing link: [missing](specs/missing-doc.md)",
                "- Missing code: `src/does-not-exist.ts`",
            ].join("\n") + "\n",
            "utf8",
        );
        writeFileSync(
            path.join(tmp, "specs/demo.md"),
            [
                "# Demo",
                "## 核心职责与不可违反不变量",
                "- Uses `src/real.ts`.",
                "## 明确不做什么（Non-Goals）",
                "- Does not keep `src/retired-old.ts` or `kernel/src/filter/*`.",
                "## 核心验证入口",
                "- `tests/missing-test.test.ts`",
            ].join("\n") + "\n",
            "utf8",
        );

        const res = checkDocPathRefs(tmp);
        assert.equal(res.violations.length, 3);
        const refs = res.violations.map((v) => v.ref);
        assert.ok(refs.includes("specs/missing-doc.md"));
        assert.ok(refs.includes("src/does-not-exist.ts"));
        assert.ok(refs.includes("tests/missing-test.test.ts"));
        assert.ok(!refs.includes("src/retired-old.ts"));
        assert.ok(!refs.includes("src/stream*.ts"));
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
        assert.ok(res.violations.some((v) => v.check === "license" && v.file === "billion-context-patched/LICENSE"));
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});
