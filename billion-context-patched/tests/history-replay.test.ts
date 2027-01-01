import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assignRefs, createInitialState } from "acp-kernel";
import { googleToCore, type BiliMessage, type GoogleContent, type GooglePart } from "acp-kernel/wire";
import { readHistory, type HistorySession } from "../benchmarks/history-reader.ts";
import { evaluateHistoryReplay } from "../benchmarks/history-replay.ts";
import { ALL_SCENARIOS } from "../benchmarks/scenarios.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { encodeContentBytes, encodeInlineBlockBytes } from "../src/storage/store-codec.ts";

const key = "private-fixture.ts";
function pair(id: string, name: string, output: string): GoogleContent[] {
    const args = { Path: "D:/sample/" + key };
    return [
        { role: "model", parts: [{ functionCall: { id, name, args } }] },
        { role: "user", parts: [{ functionResponse: { id, name, response: { output } } }] },
    ];
}

function fixture(): HistorySession {
    const { msgs: messages } = googleToCore({ contents: [
        ...pair("create", "write_file", "Created file."),
        ...pair("update", "edit_file", "Applied 1 edit"),
        ...pair("read", "read_file", "confidential sample"),
        ...pair("again", "read_file", "confidential sample"),
        ...pair("future", "edit_file", "Made 1 replacement"),
    ] });
    messages.forEach((m, i) => { m.ts = (i + 1) * 10; });
    const state = createInitialState();
    state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
    state.blocks = [0, 2, 8].map((start, i) => {
        const ids = messages.slice(start, start + 2).map(m => m.id);
        return {
            blockId: "b" + (i + 1), runId: "fixture", tier: 1, active: true, generation: "young",
            summary: (key + " ").repeat(i ? 1 : 8), createdAt: (start + 2) * 10 + 1, survivedCount: 0,
            directMessageIds: ids, effectiveMessageIds: ids, directBlockIds: [], compressedTokens: 0,
        };
    });
    return { messages, state, originals: state.blocks.map(b => ({ blockId: b.blockId, text: b.summary + " sample".repeat(100) })) };
}

test("replay uses the read-time snapshot, deduplicates versions within sessions and reports only counts", () => {
    const { groups, shared, failures } = evaluateHistoryReplay([fixture(), fixture()]);
    assert.deepEqual(failures, []);
    assert.equal(groups.uniqueReads.probes, 2);
    assert.equal(groups.uniqueReads.sessions, 2);
    assert.equal(groups.allReads.probes, 4);
    assert.equal(groups.multiVersion.probes, 2);
    assert.equal(groups.endFile.probes, 2);
    assert.equal(groups.allReads.baseline.staleFirst, 4);
    assert.equal(groups.allReads.current.top1, 4);
    assert.equal(groups.endFile.current.top1, 2);
    assert.deepEqual(shared, { probes: 2, changedFirst: 2, matchesLastWrite: 2 });
    assert.doesNotMatch(JSON.stringify({ groups, shared, failures }), /private-fixture|confidential|sample/);
    assert.ok(!ALL_SCENARIOS.some(s => s.id === "history-replay"));
});

test("ambiguous time, later edits to a summary and future coverage cannot manufacture passing probes", () => {
    for (const mutate of [
        (s: HistorySession) => { s.messages[0]!.ts = 500; },
        (s: HistorySession) => { s.state.blocks[0]!.rewrittenAt = 500; },
        (s: HistorySession) => { s.state.blocks[0]!.effectiveMessageIds.push(s.messages[8]!.id); },
    ]) {
        const s = fixture();
        mutate(s);
        const report = evaluateHistoryReplay([s]);
        assert.equal(report.skippedSnapshots, 2);
        assert.equal(report.groups.uniqueReads.probes, 0);
        assert.ok(report.failures.length);
    }
    const broken = fixture();
    broken.state.messageRefs.byRef = {};
    const report = evaluateHistoryReplay([broken]);
    assert.equal(report.groups.uniqueReads.current.staleFirst, 1);
    assert.ok(report.failures.length, "a regression to lexical order should fail");
});

test("failed and simulated edits do not label versions, and a duplicate receipt is not a second read", () => {
    for (const mode of ["failure", "dry-run", "duplicate"]) {
        const s = fixture();
        const wire = (i: number) => (s.messages[i] as BiliMessage).rawGoogleParts![0] as GooglePart;
        if (mode === "failure") wire(3).functionResponse!.response = { output: "Applied 1 edit", success: false };
        if (mode === "dry-run") (wire(2).functionCall!.args as Record<string, unknown>).dry_run = true;
        if (mode === "duplicate") s.messages.push({ ...s.messages[5]!, id: "duplicate" });
        const { groups, failures } = evaluateHistoryReplay([s]);
        assert.deepEqual(failures, [], mode);
        assert.equal(groups.allReads.probes, mode === "duplicate" ? 1 : 2, mode);
        assert.equal(groups.multiVersion.probes, mode === "duplicate" ? 1 : 0, mode);
    }
});

test("in-flight writes with later receipts exclude only the overlapping read", () => {
    const s = fixture();
    const late = s.messages.splice(8, 2);
    s.messages.splice(4, 0, late[0]!);
    s.messages.splice(7, 0, late[1]!);
    s.messages.forEach((m, i) => { m.ts = (i + 1) * 10; });
    s.state.blocks[2]!.createdAt = 81;
    const result = evaluateHistoryReplay([s]);
    assert.equal(result.skippedSnapshots, 1);
    assert.equal(result.groups.uniqueReads.probes, 1);
    assert.equal(result.groups.uniqueReads.current.top1, 1);
    assert.deepEqual(result.failures, []);
});

test("failed file reads are not evidence of a successful read-after-write", () => {
    for (const output of ["Error: file not found", "Permission denied", '{"error":"unavailable"}']) {
        const s = fixture();
        const m = s.messages[5] as BiliMessage;
        m.text = output;
        (m.rawGoogleParts![0] as GooglePart).functionResponse!.response = { output };
        const report = evaluateHistoryReplay([s]);
        assert.equal(report.groups.allReads.probes, 1, output);
        assert.equal(report.groups.allReads.current.top1, 1);
        assert.deepEqual(report.failures, []);
    }
});

test("earlier T2 and T3 merges are replayable, but an inactive child cannot be borrowed from a future merge", () => {
    const s = fixture();
    const child = s.state.blocks[1]!;
    child.active = false;
    const parent = { ...child, tier: 2 as const, blockId: "b4", directMessageIds: [], directBlockIds: ["b2"], createdAt: 43 };
    const root = { ...parent, tier: 3 as const, blockId: "b5", active: true, directBlockIds: ["b4"], createdAt: 44 };
    s.state.blocks.push(parent, root);
    const result = evaluateHistoryReplay([s]);
    assert.equal(result.groups.uniqueReads.current.top1, 1);
    assert.deepEqual(result.failures, []);
    root.createdAt = 49;
    parent.rewrittenAt = 65;
    assert.equal(evaluateHistoryReplay([s]).skippedSnapshots, 1);
});

test("a quoted search receipt in a summary is not an extra ranked result", () => {
    const s = fixture();
    s.state.blocks[0]!.summary += "\nb999 (T1) quoted response";
    s.state.blocks[1]!.topic = "prior\nb2 (T1) quoted response";
    const result = evaluateHistoryReplay([s]);
    assert.equal(result.groups.allReads.current.top3, 2);
    assert.deepEqual(result.failures, []);
});

test("native prefixes and path aliases count, ambiguous paths and unsupported basenames stay out of strict assertions", () => {
    const s = fixture();
    for (const m of s.messages as BiliMessage[]) {
        const p = m.rawGoogleParts![0] as GooglePart;
        m.toolName = "default_api:" + m.toolName;
        if (p.functionCall) {
            p.functionCall.name = m.toolName;
            p.functionCall.args = { AbsolutePath: "D:/sample/" + key };
        }
        if (p.functionResponse) p.functionResponse.name = m.toolName;
    }
    assert.equal(evaluateHistoryReplay([s]).groups.allReads.current.top1, 2);
    const other = googleToCore({ contents: pair("other", "view_file", "sample") }).msgs;
    (other[0]!.rawGoogleParts![0] as GooglePart).functionCall!.args = { AbsolutePath: "D:/different/" + key };
    s.messages.push(...other);
    assert.equal(evaluateHistoryReplay([s]).groups.uniqueReads.probes, 0);
    const rename = (file: string) => JSON.parse(JSON.stringify(fixture()).replaceAll(key, file)) as HistorySession;
    const report = evaluateHistoryReplay([fixture(), rename("Makefile"), rename("my doc.md")]);
    assert.equal(report.excludedFiles, 2);
    assert.equal(report.groups.allReads.probes, 2);
    assert.deepEqual(report.failures, []);
    const mixedCase = JSON.parse(JSON.stringify(fixture()).replaceAll("D:/sample/", "/sample/").replaceAll(key, "Main.ts")) as HistorySession;
    const result = evaluateHistoryReplay([mixedCase]);
    assert.equal(result.groups.uniqueReads.current.top1, 1);
    assert.equal(result.shared.matchesLastWrite, 1);
});

test("an unknown mutation suspends labels until a later confirmed write, without erasing earlier evidence", () => {
    const s = fixture();
    const intervening = googleToCore({ contents: pair("unsupported", "replace_file_content", "done") }).msgs;
    s.messages.splice(6, 0, ...intervening);
    s.messages.forEach((m, i) => { m.ts = (i + 1) * 10; });
    s.state.blocks[2]!.createdAt = 121;
    const { groups } = evaluateHistoryReplay([s]);
    assert.equal(groups.allReads.probes, 1);
    assert.equal(groups.endFile.current.top1, 1);
    s.messages.splice(-2);
    assert.equal(evaluateHistoryReplay([s]).groups.endFile.probes, 0);
});

function writeFixture(path: string) {
    const { db } = openSqliteDatabase(path);
    try {
        db.exec(`
            CREATE TABLE sessions(session_id, created_at, tail_json);
            CREATE TABLE blocks(session_id, ord, block_id, payload_json, summary_bytes, summary_hash);
            CREATE TABLE refs(session_id, ord, raw_id, ref);
            CREATE TABLE messages(session_id, seq, msg_id, ts, retired_at, content_hash);
            CREATE TABLE content(hash, bytes, algo);`);
        const { state, messages, originals } = fixture();
        const put = (hash: string, data: string) => {
            const { stored, algo } = encodeContentBytes(Buffer.from(data));
            db.prepare("INSERT INTO content VALUES (?,?,?)").run(hash, stored, algo);
        };
        const tailSeqs = messages.map((m, i) => {
            const seq = messages.length - i;
            put(m.id, JSON.stringify({ ...m, ts: 999 }));
            db.prepare("INSERT INTO messages VALUES (1,?,?,?,NULL,?)").run(seq, m.id, m.ts, m.id);
            db.prepare("INSERT INTO refs VALUES (1,?,?,?)").run(i, m.id, state.messageRefs.byRaw[m.id]);
            return seq;
        });
        db.exec("INSERT INTO messages VALUES (1,99,'retired',0,1,NULL)");
        db.prepare("INSERT INTO sessions VALUES (1,0,?)").run(JSON.stringify({ tailSeqs: [99, ...tailSeqs] }));
        for (const [i, b] of state.blocks.entries()) {
            const body = JSON.stringify(originals[i]);
            if (i) put(b.blockId, body);
            db.prepare("INSERT INTO blocks VALUES (1,?,?,?,?,?)").run(i, b.blockId, JSON.stringify(b),
                i ? null : encodeInlineBlockBytes(body), i ? b.blockId : null);
        }
    } finally {
        db.close();
    }
}

test("explicit benchmark reads inline and compressed originals without editing or leaking its input", t => {
    const dir = mkdtempSync(join(tmpdir(), "bili-replay-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "index.db");
    const run = () => spawnSync(process.execPath, [
        "--import", "tsx", "benchmarks/run.ts", "--scenario=history-replay", "--assert", "--json",
    ], { encoding: "utf8", env: { ...process.env, BILI_SESSIONS_DIR: dir } });
    const missing = run();
    assert.equal(missing.status, 2);
    assert.ok(!existsSync(path));
    assert.ok(!missing.stderr.includes(dir));
    writeFixture(path);
    const bytes = readFileSync(path);
    const [session] = [...readHistory(path)];
    assert.equal(Object.getPrototypeOf(session!.state.messageRefs.byRaw), null);
    assert.equal(Object.getPrototypeOf(session!.state.messageRefs.byRef), null);
    assert.deepEqual(session!.messages.map(m => m.ts), fixture().messages.map(m => m.ts));
    assert.deepEqual(session!.originals.map(e => e.text), fixture().originals.map(e => e.text));
    const ok = run();
    assert.equal(ok.status, 0);
    assert.equal(JSON.parse(ok.stdout).scenarios[0].history.groups.uniqueReads.current.top1, 1);
    assert.doesNotMatch(ok.stdout + ok.stderr, /private-fixture|confidential|bili-replay-/);
    assert.deepEqual(readFileSync(path), bytes);
    const { db } = openSqliteDatabase(path);
    try {
        db.exec("UPDATE sessions SET tail_json = '{\"tailSeqs\":null}'");
        assert.equal([...readHistory(path)][0]!.messages.length, 0);
        db.exec("UPDATE blocks SET payload_json = 'confidential sample'");
    } finally { db.close(); }
    assert.throws(() => [...readHistory(path)], (e: Error) => !e.message.includes("confidential") && !e.message.includes(dir));
});
