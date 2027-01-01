import assert from "node:assert/strict";
import test from "node:test";
import { compactCommandLines } from "../src/command-lines.js";

const receipt = "Created At: 2026-12-05 09:15:00\r\nCompleted At: 2026-12-05 09:15:01\r\n" +
    "Command exited with code 0.\r\n\r\nCommand output:\r\n\r\n";

test("numbered searches preserve receipt, path spelling, match bytes, repeated groups and final newline", () => {
    const win = "D:\\Project Files\\src\\用户.ts:";
    const file = "src/tools/ingest.ts:";
    const a = ["11:9:  value: 12:34  ", "11:24:\tvalue: D:\\x:1:2"];
    const b = ["8:another:match", "9:", "15:3:🤖"];
    const rows = [win + a[0], win + a[1], file + b[0], win + b[1], win + b[2]];
    const expected = [win, ...a, file + b[0], win, b[1], b[2]];
    for (const [cmd, head, eol, end] of [
        ['rg.exe -n --column "value|another" src', receipt, "\r\n", "\r\n"],
        ["grep -rnH value .", "", "\n", ""],
    ]) {
        const original = head + rows.join(eol) + end;
        const compact = compactCommandLines(cmd, original);
        assert.equal(compact, head + expected.join(eol) + end);
        let prefix = "";
        const restored = compact!.slice(head.length).split(eol).flatMap(line => {
            if (/^(?:[a-z]:[\\/])?[^:]+:$/i.test(line) && !/^\d+:/.test(line)) {
                prefix = line;
                return [];
            }
            return [/^\d+:/.test(line) ? prefix + line : line];
        }).join(eol);
        assert.equal(restored, rows.join(eol) + end);
    }
});

test("un-numbered search logs and flags after -- cannot turn timestamps into path headings", () => {
    const log = "2026-12-01 10:15:30 INFO ready\n2026-12-01 10:16:45 INFO done";
    for (const command of ["grep -i INFO app.log", "rg INFO app.log", "rg -- -n app.log", "rg --no-heading INFO app.log"]) {
        assert.equal(compactCommandLines(command, log), undefined);
    }
    const src = "long/path/name.ts:1:x\nlong/path/name.ts:2:y";
    for (const command of ["rg -n -- -n", "rg --line-number x", "rg --vimgrep x"]) {
        assert.equal(compactCommandLines(command, src), "long/path/name.ts:\n1:x\n2:y");
    }
});

test("node, npm and Cargo fold only adjacent passed entries and keep the reporter's own totals", () => {
    const spec = "✔ first (1ms)\n✔ second (2ms)";
    assert.equal(compactCommandLines("node --import=tsx --test", spec), "[2 passed tests]");
    assert.equal(compactCommandLines("node --import --test", spec), undefined);
    const command = "node --import ./tests/preload-test-env.mjs --import tsx --test tests/a.test.ts";
    const node = "✔ verifies user input (1.25ms)\r\n✔ verifies context (4ms)\r\n";
    const tail = "\r\n✔ single item stays visible (15ms)\r\nℹ tests 3\r\nℹ pass 3\r\nℹ fail 0\r\nℹ duration_ms 42.55";
    assert.equal(compactCommandLines(command, receipt + node + tail), receipt + "[2 passed tests]\r\n" + tail);
    const preamble = "> example@1.0.0 test\n> node --test\n\nTAP version 13\n";
    const tap = ["alpha", "beta"].map((name, i) =>
        "# Subtest: " + name + "\nok " + (i + 1) + " - " + name + "\n  ---\n  duration_ms: 1.23\n  type: 'test'\n  ...\n",
    ).join("");
    const totals = "1..2\n# tests 2\n# pass 2\n# fail 0\n# skipped 0\n# duration_ms 10.42\n";
    assert.equal(compactCommandLines("npm test", preamble + tap + totals), preamble + "[2 passed tests]\n" + totals);
    const jest = "PASS src/a.test.js\nPASS src/b.test.ts (2.2 s)\n";
    const stats = "\nTest Suites: 2 passed, 2 total\nTests: 42 passed, 42 total\n";
    assert.equal(compactCommandLines("npm.cmd run test", jest + stats), "[2 passed suites]\n" + stats);
    const rust = "test auth::parse_user ... ok\ntest auth::parse_path ... ok\n";
    const cargo = "\ntest result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s\n";
    assert.equal(compactCommandLines("cargo test --lib", "running 2 tests\n" + rust + cargo),
        "running 2 tests\n[2 passed tests]\n" + cargo);
});

test("unsupported commands, failed, mixed, ambiguous or uneconomical output pass through", () => {
    const search = "src/a.ts:1:hit\nsrc/a.ts:2:hit";
    for (const cmd of [
        'rg -n "unterminated', "rg -n x && npm test", "rg x | head", "grep x; echo done", "git grep -n x",
        "rg -n x > log", "rg --json x", "rg --no-filename x", "rg --heading x", "rg $(echo x)", "grep -C 1 x",
    ]) assert.equal(compactCommandLines(cmd, search), undefined, cmd);
    for (const data of [
        search + "\nrg: file unreadable", search + "\nsrc/a.ts:truncated", "src/a.ts:1:x\nsrc/b.ts:2:x",
        "1:foo\n2:bar", "x:1:a\r\nx:2:b", "src/a.ts:1:x\r\nsrc/a.ts:2:y\n", "Command exited with code 1.\n" + search,
        '{"path":"src/a.ts","line":1}\n{"path":"src/a.ts","line":2}',
    ]) assert.equal(compactCommandLines("rg -n x", data), undefined, data);
    const ok = "ok 1 - passing test\nok 2 - another test\n";
    for (const diagnostic of [
        "not ok 3 - broken\n  ---\n  message: mismatch", "# fail 1", "ok 3 - pending # TODO later",
        "ok 3 - skipped # SKIP unsupported", "test cargo::mixed ... ok", "TypeError: missing value",
        "ok 3 - diagnostic\n  ---\n  error: ignored\n  ...", "# Subtest: x\nok 3 - different",
    ]) assert.equal(compactCommandLines("npm test", ok + diagnostic), undefined, diagnostic);
    for (const cmd of ["node -e 'console.log(1)' --test", "node --test --watch", "npm test && npm run build", "cargo test"]) {
        assert.equal(compactCommandLines(cmd, ok), undefined, cmd);
    }
    const rust = "test first ... ok\ntest second ... ok\ntest third ... FAILED\n";
    assert.equal(compactCommandLines("cargo test", rust), undefined);
});
