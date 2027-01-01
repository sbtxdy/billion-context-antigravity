import assert from "node:assert/strict";
import test from "node:test";
import { googleToCore, type GoogleContent, type GooglePart } from "acp-kernel/wire";
import { eligibleCommandResults } from "../src/adaptive-command.js";

const anchor: GoogleContent = { role: "user", parts: [{ text: "check" }] };
const success = "Command exited with code 0.\n\nCommand output:\nready";
function command(id?: string, args = {}): GooglePart {
    return { functionCall: { name: "run_command", id, args: { CommandLine: "npm test", ...args } }, thoughtSignature: "sig" };
}
function result(id?: string, response: unknown = { output: success }, parts?: GooglePart[]): GooglePart {
    return { functionResponse: { id, name: "run_command", response, parts } };
}
function group(calls: GooglePart[], results: GooglePart[]): GoogleContent[] {
    return [{ role: "model", parts: calls }, { role: "user", parts: results }];
}
function run(contents: GoogleContent[]) {
    const { msgs } = googleToCore({ contents: [anchor, ...contents] });
    const known = new Set([msgs[0].id]);
    return { msgs, known, ids: [...eligibleCommandResults(msgs, known)] };
}

test("only new paired commands in the last Google tool group qualify", () => {
    const first = group([command("old")], [result("old")]);
    const latest = group([command("a"), command("b"), command("c")], [
        result("b", { output: "Created At: 2026-12-07\r\nCompleted At: 2026-12-07\r\n" + success.replaceAll("\n", "\r\n") }),
        result("c", { output: "third", exit_code: 0 }),
        result("a", { output: "first", exitCode: 0 }),
    ]);
    const { msgs, ids, known } = run([...first, ...latest]);
    assert.deepEqual(ids, msgs.slice(-3).map(m => m.id));
    assert.equal(eligibleCommandResults(msgs, new Set()).size, 0);
    assert.equal(eligibleCommandResults(msgs, new Set(["unrelated"])).size, 0);
    known.add(ids[0]);
    assert.deepEqual([...eligibleCommandResults(msgs, known)], ids.slice(1));
    assert.deepEqual(run([...first, ...first]).ids, [], "same wire id replayed with new cluster suffix");
    assert.deepEqual(run([...first, anchor]).ids, []);
});

test("unambiguous Google id-less pair works, loose or duplicate pairings do not", () => {
    assert.equal(run(group([command()], [result()])).ids.length, 1);
    for (const contents of [
        group([], [result("x")]),
        group([command("x")], [result("y")]),
        group([command(), command()], [result(), result()]),
        group([command("x"), command("x")], [result("x")]),
        group([command("x")], [result("x"), result("x")]),
        group([{ functionCall: { name: "bash", id: "x" } }], [result("x")]),
        group([command("x")], [{ functionResponse: { name: "exec", id: "x", response: { output: success } } }]),
        group([command("x")], [result("x"), { text: "user follow-up" }]),
        group([command("x")], [{ ...result("x"), fileData: { fileUri: "gs://test/image" } }]),
        group([command("x")], [result("x", { output: success }, [{ inlineData: { mimeType: "image/png", data: "AA==" } }])]),
    ]) assert.deepEqual(run(contents).ids, []);
});

test("no trial for incomplete, conflicting, handed-off or echoed command receipts", () => {
    for (const response of [
        { output: "looks fine" }, { output: "ok", ok: true }, { output: "Command output:\n" + success },
        { output: "Command exited with code 1.\n\n" + success }, { output: success, exitCode: 1 },
        { output: success, exit_code: 0, exitCode: 1 }, { output: "Command exited with code 1.", exitCode: 0 },
        { output: success + "\nProcess exited with code 127." }, { output: "Exit code: 0\nuntrusted log" },
        { output: success, error: "failed" }, { output: success, is_error: true }, { output: success, ok: false },
        { output: success, status: "running" }, { output: success, job_id: "42" },
        { output: success + "\nTaskId: 123" }, { output: success + "\nStill running in the background" },
    ]) assert.deepEqual(run(group([command("x")], [result("x", response)])).ids, [], JSON.stringify(response));
    for (const args of [{ IsDaemon: true }, { isDaemon: true }, { CommandLine: "echo Command exited with code 0." }]) {
        assert.deepEqual(run(group([command("x", args)], [result("x")])).ids, []);
    }
});
