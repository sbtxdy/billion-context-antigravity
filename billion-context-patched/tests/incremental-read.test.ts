import assert from "node:assert/strict";
import test from "node:test";
import { defaultCountTokens } from "acp-kernel";
import { googleToCore, type BiliMessage, type GoogleContent } from "acp-kernel/wire";
import { incrementalReadPreviews } from "../src/incremental-read.ts";

const path = "D:\\repo\\目录\\main.ts";
const lines = Array.from({ length: 100 }, (_, i) => "    const line" + (i + 1) + " = 'value_" + i + "';");
const modified = lines.with(59, "    const line60 = '修改后';  ");
const render = (rows: string[], numbered = true, eol = "\n") =>
    ["Showing lines 1-" + rows.length + " of " + rows.length, ...rows.map((s, i) => numbered ? (i + 1) + ": " + s : s)].join(eol);

function pair(id: string | undefined, output: string, args: object = { Path: path }, name = "read_file"): GoogleContent[] {
    return [
        { role: "model", parts: [{ functionCall: { id, name, args }, thoughtSignature: "signature" }] },
        { role: "user", parts: [{ functionResponse: { id, name, response: { output } } }] },
    ];
}

const fixture = (...contents: GoogleContent[][]) => googleToCore({ contents: contents.flat() }).msgs;
const project = (msgs: BiliMessage[]) => {
    const prev = new Set(msgs.slice(0, -2).map(m => m.id));
    return incrementalReadPreviews(msgs, prev, prev).get(msgs.at(-1)!.id);
};

test("native reads compare the previous complete read without putting paths or tool IDs in the preview", () => {
    const stamps = "Created At: 2026-12-01 20:00:00\r\nCompleted At: 2026-12-01 20:00:01\r\n";
    for (const name of ["read_file", "view_file", "default_api:read_file", "default_api:view_file"]) {
        const receipt = (data: string[]) => stamps + "File Path: " + path + "\r\nTotal lines: 100\r\n" + render(data, true, "\r\n") + "\r\n";
        const before = pair(undefined, receipt(lines), { AbsolutePath: path, StartLine: 1, EndLine: 100 }, name);
        const after = pair(undefined, receipt(modified), { StartLine: 1, EndLine: 100, AbsolutePath: path }, name);
        const msgs = fixture(before, after);
        const snapshot = structuredClone(msgs);
        const view = project(msgs)!;
        assert.equal(view.baseId, msgs[1]!.id);
        assert.ok(!JSON.stringify(view).includes("main.ts"));
        assert.ok(!view.preview.includes(view.baseId));
        assert.match(view.preview, /previous complete read/);
        assert.match(view.preview, /@@ -57,7 \+57,7 @@/);
        assert.ok(view.preview.includes("-L60: " + lines[59] + "\n+L60: " + modified[59] + "\n"));
        assert.ok(defaultCountTokens(view.preview) < defaultCountTokens(receipt(modified)) / 4);
        assert.deepEqual(project(msgs), view);
        assert.deepEqual(msgs, snapshot);
    }
});

test("deltas reconstruct insertions, deletions and replacements including both file boundaries", () => {
    for (const numbered of [false, true]) {
        for (const pos of [0, 1, 2, 3, 15, 70, 97, 98, 99, 100]) {
            for (const [remove, insert] of [[0, 2], [1, 0], [3, 1], [2, 2]] as const) {
                if (remove + pos > lines.length) continue;
                const next = lines.toSpliced(pos, remove, ...["", "\t// inserted 中文"].slice(0, insert));
                const messages = fixture(pair("old", render(lines, numbered)), pair("new", render(next, numbered)));
                const view = project(messages);
                assert.ok(view, JSON.stringify({ numbered, pos, remove, insert }));
                const diff = view.preview.split("\n").slice(2);
                const rebuilt = [...lines];
                let deleted = 0;
                for (const row of diff) {
                    const [, mark, line, text] = /^([ +\-])L(\d+): (.*)$/.exec(row)!;
                    const idx = Number(line) - 1;
                    if (mark === "-") assert.equal(rebuilt.splice(idx - deleted++, 1)[0], text);
                    else if (mark === "+") rebuilt.splice(idx, 0, text);
                    else assert.equal(rebuilt[idx], text);
                }
                assert.deepEqual(rebuilt, next);
            }
        }
    }
});

test("native blank gutters retain their original coordinates in a Total lines receipt", () => {
    const body = (rows: string[]) => render(rows).replace(/^Showing lines 1-100 of 100/, "Total lines: 100\n")
        .replace(/^(\d+:) .*$/gm, (line, prefix: string) => prefix === "1:" || prefix === "59:" ? prefix : line);
    const view = project(fixture(pair("a", body(lines)), pair("b", body(modified))));
    assert.ok(view?.preview.includes(" L59: \n-L60: " + lines[59]));
});

test("replayed, ambiguous, hidden and interrupted reads cannot use stale or unrelated baselines", () => {
    const before = pair("a", render(lines));
    const after = pair("b", render(modified));
    const msgs = fixture(before, after);
    const known = new Set(msgs.slice(0, 2).map(m => m.id));
    assert.equal(incrementalReadPreviews(msgs, known, new Set()).size, 0);
    assert.equal(incrementalReadPreviews(msgs, new Set(), known).size, 0);
    assert.equal(incrementalReadPreviews(msgs, new Set(msgs.map(m => m.id)), known).size, 0);
    const intervening = fixture(before, pair("c", render(lines)), after);
    assert.equal(incrementalReadPreviews(intervening, known, known).size, 0);
    assert.equal(project(fixture(before, pair("c", "read failed"), after)), undefined);
    assert.equal(project(fixture(before, pair("a", render(modified)))), undefined);
    assert.equal(project(fixture(before, pair("b", render(lines)))), undefined);
    assert.equal(project(fixture(before, after, [{ role: "user", parts: [{ text: "next" }] }])), undefined);
    for (const extra of [{ isError: true }, { truncated: true }, { cursor: "more" }, { exit_code: 1 }]) {
        const response = structuredClone(after);
        Object.assign(response[1]!.parts[0]!.functionResponse!.response as object, extra);
        assert.equal(project(fixture(before, response)), undefined);
    }
    const media = structuredClone(after);
    media[1]!.parts[0]!.functionResponse!.parts = [{ inlineData: { mimeType: "image/png", data: "AA==" } }];
    assert.equal(project(fixture(before, media)), undefined);
    const parallel = structuredClone(after);
    parallel[0]!.parts.unshift({ functionCall: { name: "read_file", id: "extra", args: { Path: path } } });
    assert.equal(project(fixture(before, parallel)), undefined);
    assert.equal(project([msgs[0]!, ...msgs]), undefined);
});

test("require matching paths, ranges and Cwd and refuse unsafe inputs", () => {
    const a = render(lines), b = render(modified);
    const args = { Path: "src/main.ts", Cwd: "/project" };
    assert.ok(project(fixture(pair("a", a, args), pair("b", b, args))));
    for (const change of [{ Cwd: "/other" }, { Path: "src/other.ts" }, { EndLine: 120 }]) {
        assert.equal(project(fixture(pair("a", a, args), pair("b", b, { ...args, ...change }))), undefined);
    }
    for (const invalid of [
        { Path: "src/main.ts" }, { Path: path, StartLine: 2 }, { Path: path, EndLine: 50 }, { Path: path, ByteOffset: 10 },
        { Path: path, path }, { Path: path, symbol: "only" }, { Path: "/repo/.env.local" }, { Path: "/repo/.ssh/id_rsa" },
    ]) assert.equal(project(fixture(pair("a", a, invalid), pair("b", b, invalid))), undefined);
    for (const bad of [
        b.replace("1-100", "1-99"), b.replace("of 100", "of 200"), b.replace("50: ", "51: "), b.replace("1-100", "2-100"),
        b + "\n[truncated]", b.replace("line1 ", "api_key "), b.replace("line70 ", "[REDACTED:key] "),
        b.replace("line1 ", "AKIA" + "ABCD".repeat(4) + " "), b.replace("line60", "x".repeat(150_000)), b.replaceAll("\n", "\r\n"),
        render(modified.with(0, "unrelated edit")), render(modified.slice(0, 10)), "Error: permission denied\n" + b,
    ]) {
        assert.equal(project(fixture(pair("a", a), pair("b", bad))), undefined);
        assert.equal(project(fixture(pair("a", bad), pair("b", a))), undefined);
    }
});
