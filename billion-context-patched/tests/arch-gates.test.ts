import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface CycleViolation {
    kind: string;
    files: string[];
    message: string;
}

interface CheckCyclesResult {
    ok: boolean;
    checkedFiles: number;
    sccs: string[][];
    violations: CycleViolation[];
}

interface FileSizeViolation {
    kind: string;
    file: string;
    lines: number;
    limit: number;
    message: string;
}

interface CheckFileSizeResult {
    ok: boolean;
    checkedFiles: number;
    oversizedCount: number;
    violations: FileSizeViolation[];
}

const cyclesSpec = "../scripts/check-cycles.mjs";
const { checkCycles, BASELINE_RUNTIME_CYCLES } = (await import(cyclesSpec)) as {
    BASELINE_RUNTIME_CYCLES: string[][];
    checkCycles: (patchedRoot: string, baseline?: string[][]) => CheckCyclesResult;
};

const sizeSpec = "../scripts/check-file-size.mjs";
const { checkFileSize, MAX_LINES, BASELINE_OVERSIZED_FILES } = (await import(sizeSpec)) as {
    MAX_LINES: number;
    BASELINE_OVERSIZED_FILES: Record<string, number>;
    checkFileSize: (
        patchedRoot: string,
        baseline?: Record<string, number>,
        maxLines?: number,
    ) => CheckFileSizeResult;
};

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PATCHED_DIR = path.resolve(TEST_DIR, "..");

function makeTempPatchedDir(prefix: string): string {
    return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSource(root: string, rel: string, content: string): void {
    const full = path.join(root, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
}

function linesText(count: number): string {
    return Array.from({ length: count }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
}

test("real repository passes checkCycles and checkFileSize cleanly", () => {
    assert.equal(BASELINE_RUNTIME_CYCLES.length, 2);
    assert.equal(MAX_LINES, 800);
    assert.equal(Object.keys(BASELINE_OVERSIZED_FILES).length, 28);

    const cycleRes = checkCycles(PATCHED_DIR);
    assert.equal(cycleRes.ok, true, `Unexpected cycle violations: ${JSON.stringify(cycleRes.violations, null, 2)}`);
    assert.equal(cycleRes.violations.length, 0);
    assert.equal(cycleRes.sccs.length, 2);
    assert.ok(cycleRes.checkedFiles > 150);

    const sizeRes = checkFileSize(PATCHED_DIR);
    assert.equal(sizeRes.ok, true, `Unexpected file-size violations: ${JSON.stringify(sizeRes.violations, null, 2)}`);
    assert.equal(sizeRes.violations.length, 0);
    assert.equal(sizeRes.oversizedCount, 28);
    assert.ok(sizeRes.checkedFiles > 100);
});

test("checkCycles detects a new 2-file runtime cycle across static/multiline imports", () => {
    const tmp = makeTempPatchedDir("bili-cycles-new-");
    try {
        writeSource(tmp, "src/a.ts", 'import {\n    bVal,\n} from "./b.js";\nexport const aVal = bVal + 1;\n');
        writeSource(tmp, "src/b.ts", 'import { aVal } from "./a";\nexport const bVal = 1;\nexport const useA = () => aVal;\n');

        const res = checkCycles(tmp, []);
        assert.equal(res.ok, false);
        assert.equal(res.sccs.length, 1);
        assert.deepEqual(res.sccs[0], ["src/a.ts", "src/b.ts"]);
        assert.equal(res.violations.length, 1);
        assert.equal(res.violations[0].kind, "new-or-expanded-cycle");
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("checkCycles ignores type-only cycles and comment mentions", () => {
    const tmp = makeTempPatchedDir("bili-cycles-type-");
    try {
        writeSource(
            tmp,
            "src/a.ts",
            [
                'import type { BType } from "./b.js";',
                'import { type BOther } from "./b.js";',
                'export type { BType as ReB } from "./b.js";',
                "// import { realCycle } from './b.js';",
                '/* import "./b.js"; */',
                'export type InlineB = import("./b.js").BType;',
                'export type ModB = typeof import("./b.js");',
                "export const aVal = 1;",
                "export type AType = { b?: BType; o?: BOther };",
            ].join("\n") + "\n",
        );
        writeSource(
            tmp,
            "src/b.ts",
            [
                'import { aVal } from "./a.js";',
                'import { type AType } from "./a.js";',
                'export type BType = { n: number };',
                'export type BOther = AType;',
                "export const bVal = aVal + 1;",
            ].join("\n") + "\n",
        );

        const res = checkCycles(tmp, []);
        assert.equal(res.ok, true, `Unexpected violations: ${JSON.stringify(res.violations)}`);
        assert.equal(res.sccs.length, 0);
        assert.equal(res.violations.length, 0);
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("checkCycles catches runtime export * from and dynamic import() cycles", () => {
    const tmp = makeTempPatchedDir("bili-cycles-exportstar-");
    try {
        writeSource(tmp, "src/a.ts", 'export const a = 1;\nexport * from "./b.js";\n');
        writeSource(tmp, "src/b.ts", 'export * from "./a.js";\n');
        writeSource(tmp, "kernel/src/k1.ts", 'export async function load() { return import("./k2/index.js").then((m) => m.ok); }\n');
        writeSource(tmp, "kernel/src/k2/index.ts", 'import "../k1";\nexport const ok = true;\n');

        const res = checkCycles(tmp, []);
        assert.equal(res.ok, false);
        assert.equal(res.sccs.length, 2);
        assert.deepEqual(res.sccs, [
            ["kernel/src/k1.ts", "kernel/src/k2/index.ts"],
            ["src/a.ts", "src/b.ts"],
        ]);
        assert.equal(res.violations.length, 2);
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("checkCycles enforces baseline ratchet for stale groups, stale members, and expanded cycles", () => {
    const tmp = makeTempPatchedDir("bili-cycles-ratchet-");
    try {
        writeSource(tmp, "src/a.ts", 'import { b } from "./b.js";\nexport const a = b;\n');
        writeSource(tmp, "src/b.ts", 'import { a } from "./a.js";\nexport const b = a;\n');
        writeSource(tmp, "src/c.ts", "export const c = 1;\n");

        // Stale member: src/c.ts is no longer part of the cycle.
        const staleMemberRes = checkCycles(tmp, [["src/a.ts", "src/b.ts", "src/c.ts"]]);
        assert.equal(staleMemberRes.ok, false);
        assert.ok(
            staleMemberRes.violations.some((v) => v.kind === "stale-baseline-member" && v.files.includes("src/c.ts")),
        );

        // Stale baseline group: group has zero intersecting SCCs.
        const staleGroupRes = checkCycles(tmp, [
            ["src/a.ts", "src/b.ts"],
            ["src/c.ts", "src/d.ts"],
        ]);
        assert.equal(staleGroupRes.ok, false);
        assert.ok(staleGroupRes.violations.some((v) => v.kind === "stale-baseline-group"));

        // Expanded cycle: a <-> b <-> c is not a subset of [a, b].
        writeSource(tmp, "src/b.ts", 'import { c } from "./c.js";\nexport const b = c;\n');
        writeSource(tmp, "src/c.ts", 'import { a } from "./a.js";\nexport const c = a;\n');
        const expandedRes = checkCycles(tmp, [["src/a.ts", "src/b.ts"]]);
        assert.equal(expandedRes.ok, false);
        assert.ok(expandedRes.violations.some((v) => v.kind === "new-or-expanded-cycle"));
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("checkFileSize enforces MAX_LINES, baseline ceilings, and stale-entry ratchet", () => {
    const tmp = makeTempPatchedDir("bili-file-size-");
    try {
        writeSource(tmp, "src/ok.ts", linesText(800));
        writeSource(tmp, "src/too-big.ts", linesText(801));
        writeSource(tmp, "src/baselined.ts", linesText(900));
        writeSource(tmp, "src/types.d.ts", linesText(950));
        writeSource(tmp, "kernel/src/ignored.ts", linesText(950));

        // 1. Non-baselined > 800 fails; <= 800 passes; *.d.ts & kernel/ ignored.
        const res1 = checkFileSize(tmp, { "src/baselined.ts": 900 }, 800);
        assert.equal(res1.ok, false);
        assert.equal(res1.checkedFiles, 3);
        assert.equal(res1.oversizedCount, 2);
        assert.equal(res1.violations.length, 1);
        assert.equal(res1.violations[0].kind, "exceeds-max-lines");
        assert.equal(res1.violations[0].file, "src/too-big.ts");

        // 2. Baselined file exceeding ceiling fails; <= ceiling passes.
        writeSource(tmp, "src/too-big.ts", linesText(800));
        const passRes = checkFileSize(tmp, { "src/baselined.ts": 900 }, 800);
        assert.equal(passRes.ok, true);
        assert.equal(passRes.violations.length, 0);

        writeSource(tmp, "src/baselined.ts", linesText(901));
        const ceilingFail = checkFileSize(tmp, { "src/baselined.ts": 900 }, 800);
        assert.equal(ceilingFail.ok, false);
        assert.equal(ceilingFail.violations.length, 1);
        assert.equal(ceilingFail.violations[0].kind, "exceeds-baseline-ceiling");

        // 3. Stale baseline entry: <= 800 lines or missing on disk.
        writeSource(tmp, "src/baselined.ts", linesText(800));
        const staleRes = checkFileSize(
            tmp,
            { "src/baselined.ts": 900, "src/missing.ts": 850 },
            800,
        );
        assert.equal(staleRes.ok, false);
        assert.ok(staleRes.violations.some((v) => v.kind === "stale-baseline" && v.file === "src/baselined.ts"));
        assert.ok(staleRes.violations.some((v) => v.kind === "stale-baseline-missing" && v.file === "src/missing.ts"));
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});
