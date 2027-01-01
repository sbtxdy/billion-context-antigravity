import assert from "node:assert/strict";
import test from "node:test";
import { compactPsGit } from "../src/command-ps-git.ts";

const header = "Command exited with code 0.\r\n\r\nCommand output:\r\n\r\n";
const ps = 'Select-String -Path ".\\src\\*.ts" -Pattern "count|value"';
const path = "D:\\Test Files\\src\\反重力工具.ts:";
const hits = ["2:const count = 2;", "8:\tvalue = '12:34';  ", "33:9:value", "41:throw new Error('count');"];
const search = hits.map(hit => path + hit).join("\r\n");

test("Select-String keeps host receipt, exact Windows paths, line numbers and formatter blank lines", () => {
    const raw = header + search + "\r\n\r\n";
    const expected = header + [path, ...hits].join("\r\n") + "\r\n\r\n";
    for (const cmd of [ps, "Select-String 'count' -LiteralPath 'D:\\Test Files\\src\\反重力工具.ts' -SimpleMatch"]) {
        assert.equal(compactPsGit(cmd, raw), expected);
    }
    const formatted = "\r\nsrc\\command-lines.ts:125:    let count = 0;\r\nsrc\\command-lines.ts:129:        count = 0;\r\n\r\n";
    assert.equal(compactPsGit("select-string -pattern count -path ./src/command-lines.ts", formatted),
        "\r\nsrc\\command-lines.ts:\r\n125:    let count = 0;\r\n129:        count = 0;\r\n\r\n");
});

test("Select-String declines pipeline, custom output, wrapped lines, diagnostics and mixed line endings", () => {
    for (const cmd of [ps + " -Context 1,3", ps + " -Raw", ps + " | Select-Object -First 5", ps + "; pwd",
        ps + " >file", "Select-String -Pattern count", "Select-String -Path file -Pattern $(test)", "Write-Output foo"]) {
        assert.equal(compactPsGit(cmd, search), undefined, cmd);
    }
    for (const suffix of ["\r\nWARNING: file missing", "\r\ncontinuation", "\r\n" + path + "line without number", "\n", "\x1b[0m"]) {
        assert.equal(compactPsGit(ps, search + suffix), undefined, suffix);
    }
});

const git = "git status --short";
const dir = "billion-context-patched/src/server/";
const files = [" M one.ts", "M  two.ts", "MM three.ts", "?? new item.ts", "UU split.ts", "D  old.ts", "!! 生成.ts"];
const entries = files.map(file => file.slice(0, 3) + dir + file.slice(3));

test("Git short status preserves branch, XY columns, conflicts, directory boundaries and order", () => {
    for (const [cmd, eol, end] of [
        ["git status -sb", "\n", ""],
        ['git.exe -C "D:\\Test Files" status --short --branch', "\r\n", "\r\n"],
        ["git status --porcelain=v1 -b --ignored", "\n", "\n"],
    ] as const) {
        const branch = "## main...origin/main [ahead 5]";
        const rows = [branch, ...entries, " M README.md", "?? tests/", ...entries.slice(0, 2)];
        const raw = rows.join(eol) + end;
        const view = compactPsGit(cmd, raw);
        const grouped = files.map(file => "  " + file);
        assert.equal(view, [branch, dir + ":", ...grouped, " M README.md", "?? tests/", dir + ":", ...grouped.slice(0, 2)].join(eol) + end);
        assert.ok(view.length < raw.length);
        let prefix = "";
        const restored = view.split(eol).flatMap(line => {
            if (line.endsWith("/:")) {
                prefix = line.slice(0, -1);
                return [];
            }
            return [line.startsWith("  ") ? line.slice(2, 5) + prefix + line.slice(5) : line];
        }).join(eol);
        assert.equal(restored, raw);
    }
});

test("Git rejects ambiguous formats and never discards diagnostics following a long valid prefix", () => {
    const body = entries.join("\n");
    for (const cmd of ["git status", "git status --porcelain=v2", "git status -s -z", "git status -s && pwd",
        "git log --short", "git status -- --short", "git status --short | more"]) {
        assert.equal(compactPsGit(cmd, body), undefined, cmd);
    }
    for (const row of ["fatal: ownership mismatch", "warning: inaccessible directory", "R  old -> new", '?? "escaped\\path"',
        " M truncated\x00", "   unknown.txt", "## duplicate branch", " M "]) {
        assert.equal(compactPsGit(git, body + "\n" + row), undefined, row);
    }
    assert.equal(compactPsGit(git, " M a/b\n M a/c"), undefined);
    assert.equal(compactPsGit(git, "Command exited with code 1.\n" + body), undefined);
    assert.ok(compactPsGit("git status --porcelain", header + body)?.startsWith(header));
});
