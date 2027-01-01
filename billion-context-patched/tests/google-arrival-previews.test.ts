import assert from "node:assert/strict";
import type http from "node:http";
import { after, test } from "node:test";
import { createCore, defaultConfig, defaultCountTokens, parseStoredPlaceholder, resolvePrompts, retrieveByRef } from "acp-kernel";
import type { GoogleContent } from "acp-kernel/wire";
import { rebindClaimedMessageRefs, storeEffectiveCcr } from "../src/ccr-store.ts";
import { applyCompressSettings } from "../src/compress-settings.ts";
import { loadOptions, parseCompressSettings } from "../src/config.ts";
import { _resetStoreForTest, _setStoreForTest, SessionStore } from "../src/persist.ts";
import { prepareGoogle, prepareGoogleCountTokens } from "../src/server/prepare-google.ts";
import { createSession } from "../src/session.ts";

_setStoreForTest(new SessionStore({ enabled: false }));
after(_resetStoreForTest);
const core = createCore();
const opts = loadOptions({});
const model = "gemini-4-neon-high";
const defaults = {
    enabled: true, taskFocus: true, incrementalReads: true, compactCommands: true, exemptErrors: true,
    minToolTokens: 10000, excludeTools: ["read_file", "view_file"], previewMode: "structured" as const,
};
function fixture(tag: string, overrides: Partial<typeof defaults> = {}, protectedTools: string[] = []) {
    const session = createSession("preview-" + tag);
    const ccr = { ...defaults, ...overrides };
    storeEffectiveCcr(session, ccr);
    const config = applyCompressSettings(defaultConfig(512000), 512000, {
        ccr, protectedTools, ingestClean: { enabled: true, redactSecrets: true }, batchPrune: { enabled: true, dedupReads: true },
    });
    const contents: GoogleContent[] = [{ role: "user", parts: [{ text: "Please inspect the workspace" }] }];
    const add = (name: string, args: object, output: string) => {
        const id = "call-" + contents.length;
        contents.push({ role: "model", parts: [{ functionCall: { id, name, args }, thoughtSignature: "signed-" + id }] },
            { role: "user", parts: [{ functionResponse: { id, name, response: { output } } }] });
    };
    const read = (output: string) => add("view_file", { AbsolutePath: "D:/fixture/src/sample.ts" }, output);
    const results = (body: string | Buffer) => {
        const data = JSON.parse(body.toString()).contents as GoogleContent[];
        return data.flatMap(row => row.parts.flatMap(p => p.functionResponse ? [(p.functionResponse.response as { output: string }).output] : []));
    };
    const count = () => results(prepareGoogleCountTokens({ contents: structuredClone(contents) }, core, config, () => {}, session, model).body);
    const send = async (main = true) => results((await prepareGoogle({ contents: structuredClone(contents) }, opts, core,
        config, resolvePrompts(), {}, () => {}, session, false, 512000, model, true, false, "http://127.0.0.1:9901",
        { headers: {} } as http.IncomingMessage, false, true, main)).body);
    const original = (view: string) => {
        const stub = parseStoredPlaceholder(view);
        assert.ok(stub, "expected a recoverable result");
        const result = retrieveByRef(session.contentStore!, stub.ref);
        assert.ok(result.ok);
        return result;
    };
    return { contents, ccr, session, read, add, send, count, original };
}

const before = "Showing lines 1-120 of 120\n" +
    Array.from({ length: 120 }, (_, i) => (i + 1) + ": const value" + (i + 1) + " = " + i + ";").join("\n");
const changed = before.replace("value60 = 59", "value60 = 999");

test("an incremental read has a visible baseline and its own complete current version across count, replay and disable", async () => {
    const f = fixture("reread");
    f.read(before);
    assert.deepEqual(await f.send(), [before]);
    f.read(changed);
    const preview = f.count();
    assert.equal(Object.keys(f.session.contentStore!.byRef).length, 0);
    assert.equal(preview[0], before);
    assert.match(preview[1]!, /-L60: const value60 = 59;/);
    assert.match(preview[1]!, /\+L60: const value60 = 999;/);
    assert.ok(defaultCountTokens(preview[1]!) < defaultCountTokens(changed) / 2);
    assert.deepEqual(await f.send(), preview);
    const result = f.original(preview[1]!);
    assert.equal(result.text, changed);
    assert.equal(result.entry.baseId, f.session.lastMessages![2]!.id);
    assert.deepEqual(f.count(), preview);
    storeEffectiveCcr(f.session, { ...f.ccr, incrementalReads: false });
    assert.deepEqual(await f.send(), preview);
    assert.equal(f.original(preview[1]!).text, changed);
    const baseId = result.entry.baseId!;
    rebindClaimedMessageRefs(f.session, new Map([[baseId, ["reminted"]]]), new Map());
    assert.equal(f.original(preview[1]!).entry.baseId, "reminted");
    assert.equal(result.entry.baseId, baseId);
});

test("read diffs respect protected tools, clipped baselines, exclusions, utility lanes and changed history", async () => {
    for (const mode of ["protected", "hidden", "clipped", "disabled", "changed", "other", "glob"]) {
        const f = fixture(mode, { incrementalReads: mode !== "disabled", excludeTools: mode === "glob" ? ["view_*"] : ["view_file"] },
            mode === "protected" ? ["view_file"] : []);
        f.read(before);
        await f.send();
        const state = f.session.state;
        const ref = state.messageRefs.byRaw[f.session.lastMessages![2]!.id]!;
        if (mode === "hidden") state.viewLatches = { [ref]: { text: null, hidden: true } };
        if (mode === "clipped") state.emergencyTruncateLatch = [{ ref, text: "clipped" }];
        if (mode === "changed") f.contents[0]!.parts[0]!.text = "different history";
        f.read(changed);
        assert.equal((await f.send(mode !== "other")).at(-1), changed, mode);
        assert.equal(Object.keys(f.session.contentStore!.byRef).length, 0);
    }
});

test("focus uses the last human request and leaves archived views byte-stable after a task switch", async () => {
    const f = fixture("focus", { minToolTokens: 2000 });
    await f.send();
    f.contents.push({ role: "user", parts: [{ text: "<USER_REQUEST>检查 src/relay.ts 的 retryFrame 不要回显abcXYZ</USER_REQUEST>" }] },
        { role: "user", parts: [{ text: "<system-reminder>otherSymbol</system-reminder>" }] });
    const rows = Array.from({ length: 600 }, (_, i) => "routine payload " + i + " stored with status 200");
    rows[142] = "src/relay.ts:315: retryFrame(request, offset)";
    rows[250] = "otherSymbol appears here";
    const body = rows.join("\n");
    f.add("run_command", { CommandLine: "node check.js" }, body);
    const preview = f.count();
    assert.match(preview[0]!, /L143: src\/relay\.ts:315: retryFrame/);
    assert.doesNotMatch(preview[0]!, /abcXYZ|otherSymbol/);
    assert.deepEqual(await f.send(), preview);
    assert.equal(f.original(preview[0]!).text, body);
    assert.doesNotMatch(f.session.state.viewLatchConfigDigest ?? "", /abcXYZ|retryFrame/);
    f.contents.push({ role: "model", parts: [{ text: "done" }] }, { role: "user", parts: [{ text: "inspect otherSymbol" }] });
    assert.deepEqual(await f.send(), preview);
});

test("new command families keep full originals and include the retrieval hint in the savings check", async () => {
    const rows = (fn: (n: number) => string) => Array.from({ length: 40 }, (_, i) => fn(i + 1)).join("\n");
    const group = "src/project/feature/long-directory/";
    for (const [command, body, title] of [
        ["git status --short", rows(n => " M " + group + n + ".ts"), "git status"],
        ["Select-String -Path src/*.ts -Pattern found", rows(n => group + "main.ts:" + n + ":found " + n), "Select-String"],
        ["python -m pytest -v", rows(n => "tests/example/test_case.py::test_" + n + " PASSED    [" + Math.floor(n * 2.5) + "%]") + "\n40 passed in 0.12s", "pytest"],
        ["cmake --build out", rows(n => "[" + n + "/41] Building CXX object CMakeFiles/app.dir/src/file_" + n + ".cpp.obj") +
            "\n[41/41] Linking CXX executable app.exe", "cmake"],
    ] as const) {
        const f = fixture(title);
        await f.send();
        const raw = "Command exited with code 0.\n\nCommand output:\n" + body;
        f.add("run_command", { CommandLine: command }, raw);
        const preview = f.count();
        assert.equal(parseStoredPlaceholder(preview[0]!)?.title, title);
        assert.deepEqual(await f.send(), preview);
        assert.equal(f.original(preview[0]!).text, raw);
        assert.ok(defaultCountTokens(preview[0]!) <= defaultCountTokens(raw) - 32);
        assert.deepEqual(await f.send(), preview);
    }
});

test("preview knobs accept booleans only, and transient selections are not configurable", () => {
    for (const key of ["incrementalReads", "taskFocus"]) {
        for (const enabled of [true, false]) assert.deepEqual(parseCompressSettings({ ccr: { [key]: enabled } })?.ccr, { [key]: enabled });
        assert.equal(parseCompressSettings({ ccr: { [key]: "true" } }), undefined);
    }
    assert.equal(parseCompressSettings({ ccr: { ingressFocus: {} } }), undefined);
});
