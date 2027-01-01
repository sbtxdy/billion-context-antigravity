import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface CycleViolation {
    kind: string;
    rule?: string;
    files: string[];
    target?: string;
    forbidden?: string;
    message: string;
    reason?: string;
    rejected?: string;
    fix?: string;
}

interface LayerBoundaryRule {
    id: string;
    from: string;
    forbids: string[];
    reason: string;
    rejected: string;
    fix: string;
    verifiedBy: string[];
}

interface ContractVerifierResult {
    ok: boolean;
    checkedVerifiers: number;
    violations: CycleViolation[];
}

interface FileContract {
    file: string;
    packageBoundaries: string[];
    outgoingRules: LayerBoundaryRule[];
    incomingProtectedBy: Array<{ id: string; from: string; reason: string }>;
    verifiedBy: string[];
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
const {
    checkCycles,
    checkContractVerifiers,
    getFileContract,
    formatFileContract,
    BASELINE_RUNTIME_CYCLES,
    LAYER_BOUNDARY_RULES,
} = (await import(cyclesSpec)) as {
    BASELINE_RUNTIME_CYCLES: string[][];
    LAYER_BOUNDARY_RULES: LayerBoundaryRule[];
    checkCycles: (patchedRoot: string, baseline?: string[][], rules?: LayerBoundaryRule[]) => CheckCyclesResult;
    checkContractVerifiers: (patchedRoot: string, rules?: LayerBoundaryRule[]) => ContractVerifierResult;
    getFileContract: (inputPath: string, rules?: LayerBoundaryRule[], patchedRoot?: string | null) => FileContract;
    formatFileContract: (contract: FileContract) => string;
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

const e2eSpec = "../scripts/verify-e2e.mjs";
const { checkDistFreshness } = (await import(e2eSpec)) as {
    checkDistFreshness: (patchedRoot: string) => {
        ok: boolean;
        reason: string;
        newestFile?: string;
        message?: string;
    };
};

const fastSpec = "../scripts/check-fast.mjs";
const { formatFailureDigest, parseNodeTestSummary, REDLINE_TEST_SUITES } = (await import(fastSpec)) as {
    formatFailureDigest: (output: string, verbose?: boolean, maxLines?: number) => string;
    parseNodeTestSummary: (output: string) => { tests: number; pass: number; fail: number; skipped: number } | null;
    REDLINE_TEST_SUITES: string[];
};

const graphSpec = "../scripts/check-test-import-graph.mjs";
const { checkTestImportGraph } = (await import(graphSpec)) as {
    checkTestImportGraph: (rootDir: string) => {
        ok: boolean;
        srcCount: number;
        reachableCount: number;
        unreachable: string[];
        violations: string[];
        orphanSources: string[];
    };
};

const hygieneSpec = "../scripts/check-repo-hygiene.mjs";
const { checkArchitectureBoundaries } = (await import(hygieneSpec)) as {
    checkArchitectureBoundaries: (repoRoot: string) => {
        violations: Array<{ check: string; file: string; message: string }>;
    };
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
    assert.equal(BASELINE_RUNTIME_CYCLES.length, 0);
    assert.equal(MAX_LINES, 800);
    assert.equal(Object.keys(BASELINE_OVERSIZED_FILES).length, 34);

    const cycleRes = checkCycles(PATCHED_DIR);
    assert.equal(cycleRes.ok, true, `Unexpected cycle/boundary violations: ${JSON.stringify(cycleRes.violations, null, 2)}`);
    assert.equal(cycleRes.violations.length, 0);
    assert.equal(cycleRes.sccs.length, 0);
    assert.ok(cycleRes.checkedFiles > 250);

    const sizeRes = checkFileSize(PATCHED_DIR);
    assert.equal(sizeRes.ok, true, `Unexpected file-size violations: ${JSON.stringify(sizeRes.violations, null, 2)}`);
    assert.equal(sizeRes.violations.length, 0);
    assert.equal(sizeRes.oversizedCount, 34);
    assert.ok(sizeRes.checkedFiles > 250);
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
                'export { type BOther as Other } from "./b.js";',
                'export const example = \'import("./b.js")\';',
                'export const template = `import("./b.js")`;',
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

test("checkCycles follows runtime imports in template expressions and with literal backtick arguments", () => {
    const tmp = makeTempPatchedDir("bili-cycles-templates-");
    try {
        writeSource(tmp, "src/interpolation.ts", 'export const text = `loaded: ${(await import("./a.js")).value}`;');
        writeSource(tmp, "src/a.ts", 'import "./interpolation.js"; export const value = 1;');
        writeSource(tmp, "src/literal.ts", 'export const load = () => import(`./b.js`);');
        writeSource(tmp, "src/b.ts", 'import "./literal.js";');

        assert.deepEqual(checkCycles(tmp).sccs, [
            ["src/a.ts", "src/interpolation.ts"],
            ["src/b.ts", "src/literal.ts"],
        ]);
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("both gates check quoted non-ASCII Git paths, tracked and untracked", () => {
    const tmp = makeTempPatchedDir("bili-gates-git-");
    try {
        const git = (...args: string[]) => execFileSync("git", args, { cwd: tmp });
        git("init", "--quiet");
        git("config", "--local", "core.quotePath", "true");
        writeSource(tmp, "src/模块.ts", 'import "./入口.js";\n' + linesText(MAX_LINES));
        writeSource(tmp, "src/入口.ts", 'import "./模块.js";');
        git("add", "--", "src/模块.ts");

        assert.deepEqual(checkCycles(tmp).sccs, [["src/入口.ts", "src/模块.ts"]]);
        const sizes = checkFileSize(tmp, {});
        assert.equal(sizes.checkedFiles, 2);
        assert.deepEqual(sizes.violations.map(({ file, kind, lines }) => ({ file, kind, lines })), [
            { file: "src/模块.ts", kind: "exceeds-max-lines", lines: MAX_LINES + 1 },
        ]);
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
        writeSource(tmp, "kernel/src/too-big-kernel.ts", linesText(805));

        // 1. Non-baselined > 800 fails in both src/ and kernel/src/; <= 800 passes; *.d.ts ignored.
        const res1 = checkFileSize(tmp, { "src/baselined.ts": 900 }, 800);
        assert.equal(res1.ok, false);
        assert.equal(res1.checkedFiles, 4);
        assert.equal(res1.oversizedCount, 3);
        assert.equal(res1.violations.length, 2);
        assert.ok(res1.violations.some((v) => v.kind === "exceeds-max-lines" && v.file === "src/too-big.ts"));
        assert.ok(res1.violations.some((v) => v.kind === "exceeds-max-lines" && v.file === "kernel/src/too-big-kernel.ts"));

        // 2. Baselined file exceeding ceiling fails; <= ceiling passes.
        writeSource(tmp, "src/too-big.ts", linesText(800));
        writeSource(tmp, "kernel/src/too-big-kernel.ts", linesText(800));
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


test("checkDistFreshness requires fresh proxy and standalone hook executables", () => {
    const tmp = makeTempPatchedDir("bili-dist-fresh-");
    try {
        writeSource(tmp, "src/index.ts", "export const v = 1;\n");
        const missing = checkDistFreshness(tmp);
        assert.equal(missing.ok, false);
        assert.equal(missing.reason, "missing");

        writeSource(tmp, "dist/index.js", "// built\n");
        assert.equal(checkDistFreshness(tmp).reason, "missing");
        writeSource(tmp, "dist/antigravity-post-tool.js", "// built hook\n");
        const oldDate = new Date(Date.now() - 60_000);
        const newDate = new Date(Date.now() + 60_000);
        utimesSync(path.join(tmp, "dist/index.js"), oldDate, oldDate);
        utimesSync(path.join(tmp, "src/index.ts"), newDate, newDate);
        const stale = checkDistFreshness(tmp);
        assert.equal(stale.ok, false);
        assert.equal(stale.reason, "stale");
        assert.equal(stale.newestFile, "src/index.ts");

        utimesSync(path.join(tmp, "dist/index.js"), newDate, newDate);
        utimesSync(path.join(tmp, "dist/antigravity-post-tool.js"), oldDate, oldDate);
        assert.equal(checkDistFreshness(tmp).reason, "stale");
        utimesSync(path.join(tmp, "src/index.ts"), oldDate, oldDate);
        utimesSync(path.join(tmp, "dist/antigravity-post-tool.js"), newDate, newDate);
        const fresh = checkDistFreshness(tmp);
        assert.equal(fresh.ok, true);
        assert.equal(fresh.reason, "fresh");
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("check-fast wires redline suites and parses TAP/spec node:test summaries (anti-false-green)", () => {
    assert.ok(REDLINE_TEST_SUITES.includes("tests/arch-gates.test.ts"));
    assert.ok(REDLINE_TEST_SUITES.includes("tests/launcher-and-config-contract.test.ts"));
    assert.ok(REDLINE_TEST_SUITES.includes("tests/admin-origin.test.ts"));
    assert.ok(REDLINE_TEST_SUITES.includes("tests/issue6963-v1internal-continuation.test.ts"));
    assert.ok(REDLINE_TEST_SUITES.includes("tests/v1-continuation-replay-ttl.test.ts"));

    assert.deepEqual(
        parseNodeTestSummary("TAP version 13\n# tests 12\n# pass 12\n# fail 0\n# skipped 1\n"),
        { tests: 12, pass: 12, fail: 0, skipped: 1 },
    );
    assert.deepEqual(
        parseNodeTestSummary("ℹ tests 4\nℹ pass 3\nℹ fail 1\n"),
        { tests: 4, pass: 3, fail: 1, skipped: 0 },
    );
    assert.deepEqual(
        parseNodeTestSummary("\u001b[34mℹ tests 5\u001b[39m\n\u001b[32mℹ pass 5\u001b[39m\n\u001b[31mℹ fail 0\u001b[39m\n"),
        { tests: 5, pass: 5, fail: 0, skipped: 0 },
    );
    assert.equal(parseNodeTestSummary("no test summary here"), null);

    const noisyLog = [
        ...Array.from({ length: 15 }, (_, i) => `info line ${i}: harmless Error: logged during pass`),
        "src/foo.ts(10,3): error TS2353: unknown field",
        ...Array.from({ length: 20 }, (_, i) => `after line ${i}`),
    ].join("\n");
    const compact = formatFailureDigest(noisyLog, false, 8);
    assert.ok(compact.includes("error TS2353: unknown field"), "compact digest must keep first strong error anchor");
    const nodeFailLog = [
        ...Array.from({ length: 15 }, (_, i) => `log line ${i}: Error: expected error-path test`),
        "✖ failing suite case (9ms)",
        ...Array.from({ length: 15 }, (_, i) => `tail ${i}`),
    ].join("\n");
    assert.ok(formatFailureDigest(nodeFailLog, false, 8).includes("✖ failing suite case"), "compact digest must prioritize Node 22 ✖ anchor");
    assert.ok(compact.includes("re-run with --verbose"), "compact digest must point to verbose flag");
    assert.ok(compact.split("\n").length <= 12);
    const full = formatFailureDigest(noisyLog, true, 8);
    assert.ok(full.includes("info line 0") && full.includes("after line 19"), "verbose digest must keep full output");
});


test("checkCycles blocks src deep imports into kernel/src and kernel external/host escapes", () => {
    const tmp = makeTempPatchedDir("bili-boundaries-");
    try {
        writeSource(tmp, "src/bad-deep.ts", 'import { x } from "../kernel/src/state.js";\nexport const y = x;\n');
        writeSource(tmp, "src/bad-type-deep.ts", 'export type S = import("../kernel/src/state.js").State;\nexport interface Box { s: import("../kernel/src/state.js").State }\n');
        writeSource(tmp, "kernel/src/state.ts", "export interface State { x: number }\nexport const x = 1;\n");
        writeSource(tmp, "kernel/src/bad-ext.ts", 'import type { CoreMessage } from "acp-kernel";\nexport type M = CoreMessage;\n');
        writeSource(tmp, "kernel/src/bad-type-ext.ts", 'export type Cfg = import("acp-kernel").Config;\n');
        writeSource(tmp, "kernel/src/bad-host.ts", 'import { y } from "../../src/bad-deep.js";\nexport const z = y;\n');

        const res = checkCycles(tmp, []);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.kind === "src-deep-kernel-import" && v.files.includes("src/bad-deep.ts")));
        assert.ok(res.violations.some((v) => v.kind === "src-deep-kernel-import" && v.files.includes("src/bad-type-deep.ts")));
        assert.ok(res.violations.some((v) => v.kind === "kernel-host-escape" && v.files.includes("kernel/src/bad-ext.ts")));
        assert.ok(res.violations.some((v) => v.kind === "kernel-host-escape" && v.files.includes("kernel/src/bad-type-ext.ts")));
        assert.ok(res.violations.some((v) => v.kind === "kernel-host-escape" && v.files.includes("kernel/src/bad-host.ts")));
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("checkTestImportGraph parses imports via AST and blocks orphan unreachable src modules", () => {
    const tmp = makeTempPatchedDir("bili-orphan-src-");
    try {
        writeSource(tmp, "src/index.ts", 'import { live } from "./live.js";\n// import "./orphan.js";\nexport const run = () => live;\n');
        writeSource(tmp, "src/live.ts", "export const live = 42;\n");
        writeSource(tmp, "src/orphan.ts", "export const dead = 0;\n");
        writeSource(tmp, "tests/live.test.ts", 'import { live } from "../src/live.ts";\nexport const ok = live === 42;\n');

        const bad = checkTestImportGraph(tmp);
        assert.equal(bad.ok, false);
        assert.deepEqual(bad.orphanSources, ["src/orphan.ts"]);

        rmSync(path.join(tmp, "src/orphan.ts"));
        const good = checkTestImportGraph(tmp);
        assert.equal(good.ok, true);
        assert.deepEqual(good.orphanSources, []);
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});


test("checkArchitectureBoundaries recursively blocks plans/, archives/, and specs/changes/ anywhere", () => {
    const tmp = makeTempPatchedDir("bili-hygiene-recursive-");
    try {
        writeSource(tmp, "docs/plans/scratch.md", "# scratch\n");
        writeSource(tmp, "billion-context-patched/archives/old.md", "# old\n");
        writeSource(tmp, "billion-context-patched/specs/changes/c1.md", "# change\n");
        writeSource(tmp, "billion-context-patched/src/ok.ts", "export const ok = 1;\n");

        const res = checkArchitectureBoundaries(tmp);
        assert.ok(res.violations.some((v) => v.file === "docs/plans/scratch.md"), "must block nested plans/");
        assert.ok(res.violations.some((v) => v.file === "billion-context-patched/archives/old.md"), "must block nested archives/");
        assert.ok(res.violations.some((v) => v.file === "billion-context-patched/specs/changes/c1.md"), "must block nested specs/changes/");
        assert.equal(res.violations.filter((v) => v.file === "billion-context-patched/src/ok.ts").length, 0);
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("real repository layer boundary rules have complete metadata and live verifier tests", () => {
    assert.ok(LAYER_BOUNDARY_RULES.length >= 10);
    const ids = new Set<string>();
    for (const rule of LAYER_BOUNDARY_RULES) {
        assert.ok(rule.id.length > 0 && !ids.has(rule.id), `duplicate or empty rule id: ${rule.id}`);
        ids.add(rule.id);
        assert.ok(rule.from.length > 0, `empty from on ${rule.id}`);
        assert.ok(rule.forbids.length > 0, `empty forbids on ${rule.id}`);
        assert.ok(rule.reason.length > 10, `missing rationale on ${rule.id}`);
        assert.ok(rule.rejected.length > 10, `missing rejected alternative on ${rule.id}`);
        assert.ok(rule.fix.length > 10, `missing fix hint on ${rule.id}`);
        assert.ok(rule.verifiedBy.length > 0, `missing verifiedBy tests on ${rule.id}`);
    }

    const verifiers = checkContractVerifiers(PATCHED_DIR);
    assert.equal(verifiers.ok, true, `Missing contract verifiers: ${JSON.stringify(verifiers.violations, null, 2)}`);
    assert.ok(verifiers.checkedVerifiers >= 15);
});

test("checkCycles enforces internal layer boundaries with rationale and allows valid downward edges", () => {
    const tmp = makeTempPatchedDir("bili-layer-bounds-");
    try {
        // Valid downward imports must pass cleanly.
        writeSource(tmp, "src/secret-redact.ts", "export const redact = (s: string) => s;\n");
        writeSource(tmp, "src/config/file.ts", "export const cfg = { port: 8787 };\n");
        writeSource(tmp, "src/storage/store.ts", "export const readDb = () => 1;\n");
        writeSource(tmp, "src/persist/load.ts", 'import { readDb } from "../storage/store.js";\nexport const load = () => readDb();\n');
        writeSource(tmp, "src/web/index.ts", 'import { readDb } from "../storage/store.js";\nexport const render = () => readDb();\n');
        writeSource(
            tmp,
            "src/server/admin.ts",
            'import { render } from "../web/index.js";\nimport { load } from "../persist/load.js";\nexport const serve = () => render() + load();\n',
        );

        const clean = checkCycles(tmp, []);
        assert.equal(clean.ok, true, `Valid downward edges failed: ${JSON.stringify(clean.violations, null, 2)}`);

        // Forbidden upward/cross-layer imports (runtime, type-only, inline import(), barrel, and kernel subsystem cross-import).
        writeSource(tmp, "src/storage/bad-web.ts", 'import "../web";\nimport type { X } from "../server/admin.js";\nexport type Y = X;\n');
        writeSource(tmp, "src/web/bad-server.ts", 'export type A = import("../server/admin.js").Serve;\n');
        writeSource(tmp, "src/config/bad-storage.ts", 'import { readDb } from "../storage/store.js";\nexport const x = readDb();\n');
        writeSource(tmp, "src/persist/bad-server.ts", 'import { serve } from "../server/admin.js";\nexport const p = serve;\n');
        writeSource(tmp, "src/secret-redact.ts", 'import { serve } from "./server/admin.js";\nexport const redact = () => serve();\n');
        writeSource(tmp, "kernel/src/search/bm25.ts", "export const score = () => 1;\n");
        writeSource(tmp, "kernel/src/wire/bad-cross.ts", 'import { score } from "../search/bm25.js";\nexport const s = score();\n');

        const bad = checkCycles(tmp, []);
        assert.equal(bad.ok, false);

        const hasRule = (file: string, rule: string, forbidden: string) =>
            bad.violations.some(
                (v) =>
                    v.kind === "layer-boundary" &&
                    v.files.includes(file) &&
                    v.rule === rule &&
                    v.forbidden === forbidden &&
                    Boolean(v.reason) &&
                    Boolean(v.rejected) &&
                    Boolean(v.fix),
            );

        assert.ok(hasRule("src/storage/bad-web.ts", "storage-below-persist-and-http", "src/web/"));
        assert.ok(hasRule("src/storage/bad-web.ts", "storage-below-persist-and-http", "src/server/"));
        assert.ok(hasRule("src/web/bad-server.ts", "web-decoupled-from-server-and-loop", "src/server/"));
        assert.ok(hasRule("src/config/bad-storage.ts", "config-below-runtime", "src/storage/"));
        assert.ok(hasRule("src/persist/bad-server.ts", "persist-below-http-and-loop", "src/server/"));
        assert.ok(hasRule("src/secret-redact.ts", "secret-redact-pure-leaf", "src/server/"));
        assert.ok(hasRule("kernel/src/wire/bad-cross.ts", "kernel-wire-isolated", "kernel/src/search/"));

        // Missing contract verifier detection.
        const missingVerifiers = checkContractVerifiers(tmp, [
            {
                id: "synthetic-rule",
                from: "src/storage/",
                forbids: ["src/web/"],
                reason: "synthetic reason",
                rejected: "synthetic rejected",
                fix: "synthetic fix",
                verifiedBy: ["tests/does-not-exist.test.ts"],
            },
        ]);
        assert.equal(missingVerifiers.ok, false);
        assert.equal(missingVerifiers.violations[0]?.kind, "missing-contract-verifier");
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
});

test("getFileContract and CLI --contract normalize paths and print governing boundaries", () => {
    const storageContract = getFileContract("billion-context-patched\\src\\storage\\store.ts");
    assert.equal(storageContract.file, "src/storage/store.ts");
    assert.ok(storageContract.outgoingRules.some((r) => r.id === "storage-below-persist-and-http"));
    assert.ok(storageContract.verifiedBy.includes("tests/storage-durability.test.ts"));
    const formattedStorage = formatFileContract(storageContract);
    assert.ok(formattedStorage.includes("storage-below-persist-and-http"));
    assert.ok(formattedStorage.includes("why:"));
    assert.ok(formattedStorage.includes("rejected:"));
    assert.ok(formattedStorage.includes('"acp-kernel/persist"'));

    const serverContract = getFileContract("src/server/admin.ts");
    assert.equal(serverContract.outgoingRules.length, 0);
    assert.ok(serverContract.incomingProtectedBy.some((r) => r.id === "web-decoupled-from-server-and-loop"));
    assert.ok(serverContract.incomingProtectedBy.some((r) => r.id === "storage-below-persist-and-http"));

    const cliOut = execFileSync(
        process.execPath,
        [path.join(PATCHED_DIR, "scripts/check-cycles.mjs"), "--contract", "src/web/diagnostics.ts"],
        { cwd: PATCHED_DIR, encoding: "utf8" },
    );
    assert.ok(cliOut.includes("# File contract: src/web/diagnostics.ts"));
    assert.ok(cliOut.includes("web-decoupled-from-server-and-loop"));
    assert.ok(cliOut.includes("tests/web-storage-diagnostics-redaction.test.ts"));
});
