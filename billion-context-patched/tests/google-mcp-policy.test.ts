import assert from "node:assert/strict";
import type http from "node:http";
import { after, test } from "node:test";
import { createCore, defaultConfig, defaultCountTokens, resolvePrompts, retrieveByRef } from "acp-kernel";
import { coreToGoogle, googleToCore, type GoogleContent, type GoogleRequestBody } from "acp-kernel/wire";
import { applyBatchPrunePass, createBatchPruneLedger, pairToolCallsAndResults } from "../src/batch-prune.ts";
import { storeEffectiveCcr } from "../src/ccr-store.ts";
import { applyCompressSettings } from "../src/compress-settings.ts";
import { loadOptions } from "../src/config.ts";
import { _resetStoreForTest, _setStoreForTest, SessionStore } from "../src/persist.ts";
import { stabilizeGoogleMessageIds } from "../src/server/google-media-stabilize.ts";
import { prepareGoogle, prepareGoogleCountTokens } from "../src/server/prepare-google.ts";
import { createSession } from "../src/session.ts";
import { serializeForStore } from "../src/storage/ingest-view.ts";

_setStoreForTest(new SessionStore({ enabled: false }));
after(_resetStoreForTest);

const core = createCore();
const opts = loadOptions({});
const model = "gemini-4-neon-high";
const direct = "mcp_agyrs_agyrs_read_slices";
const wrapper = "call_mcp_tool";
const inner = { slices: [{ path: "src/example.ts", start_line: 12, end_line: 321 }] };
const output = "const x = '参数输入和返回值需要逐行核对';\r\n".repeat(750);
const wrap = (Arguments: unknown, ToolName = "agyrs_read_slices") => ({ ServerName: "agyrs", ToolName, Arguments });

function pair(name: string, args: unknown, id: string, text: string, failed = false): GoogleContent[] {
    return [
        { role: "model", parts: [{ functionCall: { id, name, args }, thoughtSignature: "sig-" + id }] },
        { role: "user", parts: [{ functionResponse: { id, name, response: { output: text, ...(failed && { isError: true }) } } }] },
    ];
}

function fixture(id: string, name: string, args: unknown, excludeTools = [direct], protectedTools: string[] = [], text = output) {
    const session = createSession("mcp-policy-" + id);
    const ccr = { enabled: true, excludeTools, minToolTokens: 10_000, previewMode: "structured" as const };
    storeEffectiveCcr(session, ccr);
    const config = applyCompressSettings(defaultConfig(512_000), 512_000, {
        ccr, protectedTools, ingestClean: { enabled: true, redactSecrets: true }, batchPrune: { enabled: true },
    });
    const contents: GoogleContent[] = [
        { role: "user", parts: [{ text: "Check the file." }] },
        ...pair(name, args, "lookup", text),
    ];
    const body = () => ({ contents: structuredClone(contents) });
    const count = () => prepareGoogleCountTokens(body(), core, config, () => {}, session, model);
    const send = () => prepareGoogle(body(), opts, core, config, resolvePrompts(), {}, () => {}, session,
        false, 512_000, model, true, false, "http://127.0.0.1:9912", { headers: {} } as http.IncomingMessage, false, true, true);
    return { session, contents, count, send };
}

function wireTools(prepared: ReturnType<typeof prepareGoogleCountTokens>) {
    const body = JSON.parse(prepared.body.toString()) as GoogleRequestBody;
    return body.contents.flatMap(c => c.parts).filter(p => p.functionCall || p.functionResponse);
}

test("wrapped results with equal response bodies keep the right attachment after trimming, editing and replay", async () => {
    const f = fixture("attachments", wrapper, wrap(inner), [], [], "ok");
    const first = f.contents[2]!.parts[0]!.functionResponse!;
    first.parts = [{ text: "FIRST\n" + output }];
    const next = pair(wrapper, wrap(inner), "second", "ok");
    const second = next[1]!.parts[0]!.functionResponse!;
    second.parts = [{ text: "SECOND\n" + output }];
    f.contents.push(...next);
    const responses = (p: ReturnType<typeof prepareGoogleCountTokens>) =>
        wireTools(p).flatMap(part => part.functionResponse ? [part.functionResponse] : []);
    const initial = responses(await f.send());
    const original = structuredClone(initial[1]!);
    assert.match(JSON.stringify(original), /acp-stored/);
    const refs = Object.keys(f.session.contentStore!.byRef);
    assert.equal(refs.length, 2);
    assert.equal(f.session.metadata.mediaToolResultIds, undefined);
    f.contents.splice(1, 2);
    assert.deepEqual(responses(f.count()), [original]);
    assert.deepEqual(responses(await f.send()), [original]);
    second.parts = [{ text: "EDITED\n" + output }];
    const preview = responses(f.count());
    assert.equal(Object.keys(f.session.contentStore!.byRef).length, 2);
    assert.deepEqual(responses(await f.send()), preview);
    assert.match(JSON.stringify(preview), /EDITED/);
    const archived = Object.keys(f.session.contentStore!.byRef).map(ref => {
        const hit = retrieveByRef(f.session.contentStore!, ref);
        assert.ok(hit.ok);
        return hit.text;
    });
    assert.deepEqual(archived, ["FIRST", "SECOND", "EDITED"].map(label => "ok\n\n" + label + "\n" + output));
    delete second.parts;
    assert.deepEqual(responses(await f.send()), [second]);
});

test("ordinary siblings and exact duplicates use separate attachment ordinals without mutating Google parts", () => {
    const session = createSession("attachment-ordinals");
    const ids = (texts: string[]) => {
        const contents = texts.flatMap((text, i) => {
            const items = pair(wrapper, wrap(inner), String(i), "ok");
            if (text) items[1]!.parts[0]!.functionResponse!.parts = [{ text }];
            return items;
        });
        const raw = googleToCore({ contents }).msgs;
        const before = structuredClone(raw);
        const stable = stabilizeGoogleMessageIds(session, raw, { readonly: true }).messages;
        assert.deepEqual(raw, before);
        assert.deepEqual(coreToGoogle(stable), contents);
        return stable.filter(m => m.role === "tool").map(m => m.id);
    };
    const [plain] = ids([""]);
    const [a, b] = ids(["alpha", "beta"]);
    assert.notEqual(a, b);
    assert.deepEqual(ids(["beta", "", "alpha", "beta", ""]), [b, plain, a, b + "_1", plain + "_1"]);
});

test("legacy CCR refs stay retrievable without masking a later bare response", async () => {
    const f = fixture("legacy-attachment", wrapper, wrap(inner), [], [], "ok");
    const before = structuredClone(f.contents);
    before[2]!.parts[0]!.functionResponse!.parts = [{ text: output }];
    // Direct kernel conversion represents the old, attachment-blind IDs.
    const turn = core.processTurn({
        messages: googleToCore({ contents: before }).msgs, state: f.session.state, tokenCount: 20_000,
        config: applyCompressSettings(defaultConfig(512_000), 512_000, {
            ccr: { enabled: true, minToolTokens: 10_000, excludeTools: [] },
        }),
    });
    f.session.state = turn.state;
    f.session.contentStore = turn.contentStore;
    const [ref] = Object.keys(turn.contentStore.byRef);
    assert.ok(ref);
    const expected = f.contents.slice(1).flatMap(c => c.parts);
    for (const p of [f.count(), await f.send(), await f.send()]) assert.deepEqual(wireTools(p), expected);
    const hit = retrieveByRef(f.session.contentStore!, ref);
    assert.ok(hit.ok);
    assert.equal(hit.text, "ok\n\n" + output);
});

test("mixed media and text attachments retain independent identities when only the text changes", () => {
    const session = createSession("mixed-attachment");
    const contents = pair(wrapper, wrap(inner), "one", "ok");
    const fr = contents[1]!.parts[0]!.functionResponse!;
    const id = () => stabilizeGoogleMessageIds(session, googleToCore({ contents }).msgs).messages[1]!.id;
    const bare = id();
    fr.parts = [{ text: "old" }, { inlineData: { mimeType: "image/png", data: "QUFB" } }];
    const old = id();
    assert.equal(id(), old);
    fr.parts[0]!.text = "new";
    const changed = id();
    assert.notEqual(changed, old);
    assert.equal(id(), changed);
    delete fr.parts;
    assert.equal(id(), bare);
});

test("direct and wrapped Agyrs reads retain the full signed pair across Google counting and replay", async () => {
    assert.ok(output.length >= 20_000 && defaultCountTokens(output) > 10_000);
    for (const [id, name, args] of [
        ["direct", direct, inner], ["object", wrapper, wrap(inner)], ["string", wrapper, wrap(JSON.stringify(inner))],
    ] as const) {
        const f = fixture(id, name, args);
        const expected = f.contents.slice(1).flatMap(c => c.parts);
        const ids = googleToCore({ contents: f.contents }).msgs.filter(m => m.toolName).map(m => m.id);
        for (let turn = 0; turn < 2; ++turn) {
            for (const prepared of [f.count(), await f.send()]) {
                assert.deepEqual(wireTools(prepared), expected, id);
                const tools = prepared.originalMessages.filter(m => m.toolName);
                assert.deepEqual(tools.map(m => m.id), ids);
                const { calls, resultByCall } = pairToolCallsAndResults(tools);
                assert.equal(calls.length, 1);
                assert.equal(calls[0]!.toolName, direct);
                assert.deepEqual(calls[0]!.args, inner);
                assert.equal(resultByCall.get(calls[0]!)?.toolName, direct);
                for (const m of tools) {
                    const { toolPolicy, ts: _ts, ...legacy } = m;
                    assert.equal(m.toolName, name);
                    assert.equal(m.toolCallId, "lookup");
                    assert.deepEqual(toolPolicy, name === wrapper ? { name: direct, args: inner } : undefined);
                    assert.equal(serializeForStore(m), JSON.stringify(legacy));
                    assert.equal(serializeForStore({ ...m, ts: 42 }), JSON.stringify(legacy));
                    assert.equal(m.toolPolicy, toolPolicy);
                }
            }
            assert.equal(Object.keys(f.session.contentStore?.byRef ?? {}).length, 0);
            f.contents.push({ role: "model", parts: [{ text: "Read." }] }, { role: "user", parts: [{ text: "Continue." }] });
        }
    }
});

test("MCP policy honors protection and CCR independently, preserving redaction and ordinary cleanup", async () => {
    const control = fixture("archive", wrapper, wrap(inner), []);
    assert.match(control.count().body.toString(), /acp-stored/);
    assert.equal(Object.keys(control.session.contentStore?.byRef ?? {}).length, 0);
    const sent = await control.send();
    assert.match(sent.body.toString(), /acp-stored/);
    assert.equal(Object.values(control.session.contentStore!.byRef)[0]?.kind, "file read");

    const protectedRead = fixture("protected", wrapper, wrap(inner), [], [direct]);
    assert.deepEqual(wireTools(await protectedRead.send()), protectedRead.contents.slice(1).flatMap(c => c.parts));
    const unknown = fixture("unknown", wrapper, { ...wrap(inner), ServerName: "unknown" });
    assert.match((await unknown.send()).body.toString(), /repeated \d+ more times/);

    const fake = "AKIA" + "ABCD".repeat(4);
    const redacted = fixture("redaction", wrapper, wrap(inner), [direct], [], "key=" + fake + "\n" + output);
    for (const prepared of [redacted.count(), await redacted.send()]) {
        assert.equal(prepared.body.toString().includes(fake), false);
        const response = wireTools(prepared)[1]!.functionResponse!.response as { output: string };
        assert.ok(response.output.endsWith(output), "redaction must leave the excluded read's repeated lines intact");
    }
});

test("pruning failed edits never projects an inner field patch onto a signed MCP envelope", () => {
    const edit = { path: "src/example.ts", replacement: "failed-edit".repeat(700) };
    const failure = "Error: target not found";
    const contents: GoogleContent[] = [
        { role: "user", parts: [{ text: "Edit this file." }] },
        ...pair("mcp_agyrs_agyrs_apply_edits", edit, "direct", failure, true),
        ...pair(wrapper, wrap(edit, "agyrs_apply_edits"), "object", failure, true),
        ...pair(wrapper, wrap(JSON.stringify(edit), "agyrs_apply_edits"), "string", failure, true),
        { role: "model", parts: [{ text: "Failed." }] }, { role: "user", parts: [{ text: "Continue." }] },
    ];
    const expected = structuredClone(contents.flatMap(c => c.parts).filter(p => p.functionCall?.name === wrapper));
    const { msgs } = googleToCore({ contents });
    const { calls, resultByCall } = pairToolCallsAndResults(msgs);
    assert.equal(calls.length, 3);
    for (const call of calls) {
        assert.deepEqual(call.args, edit);
        assert.equal(resultByCall.get(call)?.isError, true);
    }
    const result = applyBatchPrunePass(msgs, {
        config: { enabled: true, dedupReads: false, dedupCommands: false, purgeErrorInputs: true, shedOldMedia: false,
            preserveRecentMessages: 1, errorMinAgeTurns: 0, errorInputMinChars: 500, minSavingsTokens: 100 },
        ledger: createBatchPruneLedger(), foldJustCommitted: true, nowMs: 1_700_000_000_000,
    });
    assert.deepEqual(Object.keys(result.ledger.committed), [msgs[1]!.id]);
    assert.match(result.messages[1]!.text!, /acp-pruned: oversized input field/);
    const wire = coreToGoogle(result.messages, { model }).flatMap(c => c.parts);
    assert.deepEqual(wire.filter(p => p.functionCall?.name === wrapper), expected);
});
