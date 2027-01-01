import assert from "node:assert/strict";
import test from "node:test";
import { compactStructuredCommand } from "../src/command-structured.js";

const receipt = "Created At: 2026-12-07\r\nCompleted At: 2026-12-07\r\nCommand exited with code 0.\r\n\r\nCommand output:\r\n\r\n";
const query = "tool list --json";

test("JSON columns retain wire order, precision, escapes and every scalar row", () => {
    const columns = ['"event_identifier"', '"20"', '"1"', '"optional"', '"display_name"', '"is_enabled"'];
    const rows = Array.from({ length: 12 }, (_, i) => [
        "900719925474099" + i, "-0", "1.230000000000000000001e+42", "null",
        JSON.stringify('line "A"\\[B],\n中文 ' + i), i % 2 ? "true" : "false",
    ]);
    const body = "[\n" + rows.map(row => "  {" + row.map((v, i) => columns[i] + ": " + v).join(", ") + "}").join(",\n") + "\n]";
    const expected = '{"columns":[' + columns.join(",") + '],"rows":[\n' + rows.map(row => "[" + row.join(",") + "]").join(",\n") + "\n]}";
    assert.equal(compactStructuredCommand(query, receipt + body), receipt + expected);
    assert.equal(compactStructuredCommand(query, body), expected);
    assert.ok(expected.length < body.length);
});

const clean = '{"event_identifier":12,"display_name":"ok"}';
function tableWith(row: string) {
    return "[" + [...Array(8).fill(clean), row, clean].join(",") + "]";
}

test("malformed JSON, duplicate keys, mismatched columns and nested values bypass the entire table", () => {
    const valid = tableWith(clean);
    for (const row of [
        '{"event_identifier":1,"event_identifier":2,"display_name":"x"}',
        '{"display_name":"x","event_identifier":1}',
        '{"event_identifier":1}', '{"event_identifier":1,"display_name":"x","extra":3}',
        '{"event_identifier":1,"display_name":["x"]}', '{"event_identifier":1,"display_name":{"nested":"x"}}',
        '{"event_identifier":01,"display_name":"x"}', '{"event_identifier":1,"display_name":"bad\\z"}',
        '{"event_identifier":1,"display_name":"x",}', '{"event_identifier":1 "display_name":"x"}',
        "true", "null", "[]", "{}",
    ]) assert.equal(compactStructuredCommand(query, tableWith(row)), undefined, row);
    const duplicate = '{"display_name":"one","display\\u005fname":"two"}';
    for (const body of [
        "[" + Array(12).fill(duplicate).join(",") + "]", valid.slice(0, -1), valid + "\nunrelated",
        valid.replace("[", "[,"), valid.replace("]", ",]"), valid.replace(",", "\u00a0,"),
        "Command exited with code 1.\n" + valid,
    ]) assert.equal(compactStructuredCommand(query, body), undefined);
});

test("failure details anywhere in an otherwise homogeneous array keep the original output", () => {
    for (const [key, healthy, failed] of [
        ["ok", "true", "false"], ["success", "true", "false"], ["is_error", "false", "true"],
        ["exitCode", "0", "127"], ["status_code", "200", "500"], ["status", '"OK"', '"FAILED"'],
        ["status", '"OK"', '"FAILED_PRECONDITION"'], ["code", '"OK"', '"PERMISSION_DENIED"'],
        ["conclusion", '"success"', '"cancelled"'], ["state", '"COMPLETED"', '"BUILD_FAILED"'],
        ["err\\u006fr", "null", '"service unavailable"'], ["message", '"done"', '"\\u0045rror: invalid"'],
    ]) {
        const body = "[" + Array.from({ length: 12 }, (_, i) =>
            '{"event_identifier":' + i + ',"' + key + '":' + (i === 7 ? failed : healthy) + "}").join(",") + "]";
        assert.equal(compactStructuredCommand(query, body), undefined, key);
    }
});

test("failure enum names in ordinary data do not disable successful JSON tables", () => {
    const body = tableWith('{"event_identifier":1,"display_name":"BUILD_FAILED"}');
    assert.ok(compactStructuredCommand(query, body));
    assert.ok(compactStructuredCommand(query, tableWith(clean).replaceAll('"display_name":"ok"', '"result":400')));
});

function file(path: string, hunk: string): string {
    const suffix = path.includes(" ") ? "\t" : "";
    return ["diff --git a/" + path + " b/" + path, "index a1bcdef..2345678 100644",
        "--- a/" + path + suffix, "+++ b/" + path + suffix, hunk].join("\n");
}

const context = Array.from({ length: 12 }, (_, i) => " unchanged source " + (i + 1));
const noNewline = "\\ No newline at end of file";
const patch = file("src/first.ts", [
    "@@ -10,15 +10,16 @@ function first()", ...context, "-old text  ", "+new text  ", "+\tmore", " a", " b",
    "@@ -30 +31 @@", "--- looks like metadata", noNewline, "+++ still code", noNewline,
].join("\n")) + "\n" + file("src/second file.ts", "@@ -0,0 +1 @@\n+initial\n@@ -2 +2,0 @@\n-deleted\n");

test("multi-file diff retains every edit, index, original hunk locator and EOF marker", () => {
    const expected = [
        "diff src/first.ts", "index a1bcdef..2345678 100644", "@@ -10,15 +10,16 @@ function first()",
        ...context.slice(0, 3), "... 6 unchanged lines ...", ...context.slice(-3),
        "-old text  ", "+new text  ", "+\tmore", " a", " b",
        "@@ -30 +31 @@", "--- looks like metadata", noNewline, "+++ still code", noNewline,
        "diff src/second file.ts", "index a1bcdef..2345678 100644", "@@ -0,0 +1 @@", "+initial", "@@ -2 +2,0 @@", "-deleted", "",
    ].join("\n");
    assert.equal(compactStructuredCommand("git diff -U12", patch), expected);
    assert.equal(compactStructuredCommand('git.exe -C "sample repo" --no-pager diff --cached', receipt + patch.replaceAll("\n", "\r\n")),
        receipt + expected.replaceAll("\n", "\r\n"));
});

test("a single uncertain file, unsupported format or inconsistent hunk bypasses all files", () => {
    for (const body of [
        patch + "diff --git a/a b/a\nindex 1234567..abcdef1 100644\nBinary files a/a and b/a differ\n",
        patch + "diff --git a/a b/b\nsimilarity index 100%\nrename from a\nrename to b\n",
        patch.replace("+++ b/src/second", "+++ b/src/different"), patch.replace("100644", "160000"),
        patch.replace("+10,16", "+10,99"), patch.replace("+31", "+30"), patch.replace("@@ -10", "@@@ -10"),
        patch.replace("-deleted\n", ""), patch + "unparsed footer", patch.replace("initial", "init\0ial"),
        patch.replace("initial", "\x1b[32minitial"), "Command exited with code 1.\n" + patch,
    ]) assert.equal(compactStructuredCommand("git diff", body), undefined);
    for (const command of ["cat saved.patch", "git diff --word-diff", "git diff | filter", "git diff --output-indicator-new=-"]) {
        assert.equal(compactStructuredCommand(command, patch), undefined, command);
    }
});
