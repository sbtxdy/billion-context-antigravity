import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { googleToCore, type BiliMessage, type GooglePart } from "acp-kernel/wire";
import { ingestSerializations, type LegacySessionLike } from "../src/storage/ingest.ts";
import { UnifiedShadow } from "../src/storage/shadow.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";

const sid = "media-remap";

function round(id: string, parts?: GooglePart[]) {
    const name = "read_file";
    return [
        { role: "user", parts: [{ text: "open " + id }] },
        { role: "model", parts: [{ functionCall: { name, id, args: { file: id } } }] },
        { role: "user", parts: [{ functionResponse: { name, id, response: { output: "ok" }, parts } }] },
        { role: "model", parts: [{ text: "done " + id }] },
    ];
}

function save(shadow: UnifiedShadow, lastMessages: BiliMessage[], raw = true, refId?: string) {
    const record: LegacySessionLike = {
        id: sid, createdAt: 1, lastSeen: 1, meta: {}, stats: {}, metadata: {},
        state: { blocks: [], messageRefs: { byRaw: {}, byRef: {} }, nextBlockId: 1, nextRunId: 1 },
        blockContents: new Map(), lastMessages, lastMessagesFolded: !raw,
    };
    if (refId) record.state.messageRefs = { byRaw: { [refId]: "m00003" }, byRef: { m00003: refId } };
    assert.equal(shadow.record(record, raw ? { lastMessages } : undefined), true);
}

function roundTrip(write: (shadow: UnifiedShadow) => void, read: (store: UnifiedStore, dbPath: string) => void, resume?: (shadow: UnifiedShadow) => void) {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-media-remap-"));
    try {
        for (const run of [write, resume]) {
            if (!run) continue;
            const shadow = UnifiedShadow.maybeOpen(dir, { BILI_STORAGE_UNIFIED: "full" }, (r) => r as LegacySessionLike);
            assert.ok(shadow);
            try { run(shadow); } finally { shadow.close(); }
        }
        const dbPath = path.join(dir, "index.db");
        const store = UnifiedStore.open(dbPath);
        try { read(store, dbPath); } finally { store.close(); }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

test("same-output text results keep the original call's historical row after head truncation", () => {
    const before = googleToCore({ contents: [...round("first"), ...round("second")] }).msgs;
    const after = googleToCore({ contents: round("second") }).msgs;
    assert.equal(before[2].id, after[2].id);
    roundTrip((shadow) => {
        save(shadow, before);
        save(shadow, after);
    }, (store) => {
        const rows = store.messagesForIds(sid, [before[2].id], false);
        assert.deepEqual(rows.map(r => JSON.parse(r.content).toolCallId), ["first", "second"]);
        assert.equal(store.contentRefCountOfBody(JSON.stringify(before[2])), 1);
        assert.equal(store.messageContentByMsgIds(sid, [before[2].id]).length, 1);
    });
});

const image = { inlineData: { mimeType: "image/png", data: "AQID".repeat(1024) } };

test("legacy shells without a digest accept only the image matching the uncleaned canonical id", () => {
    const original = googleToCore({ contents: round("first", [image]) }).msgs;
    const shell = googleToCore({ contents: round("first", []) }).msgs;
    shell[2].id = original[2].id;
    roundTrip(shadow => save(shadow, shell), store => {
        assert.equal(store.getMessages(sid, { includeRetired: true }).length, 4);
        assert.equal(store.getMessages(sid, { seqs: [2] })[0].content, JSON.stringify(original[2]));
    }, shadow => save(shadow, original));
});

for (const lifecycle of ["retire", "delete"]) {
    test("eviction proof has no plaintext and is released on " + lifecycle, () => {
        const original = googleToCore({ contents: round("first", [image]) }).msgs;
        const shell = googleToCore({ contents: round("first", []) }).msgs;
        shell[2].id = original[2].id;
        roundTrip(shadow => {
            save(shadow, original);
            save(shadow, shell);
            if (lifecycle === "retire") save(shadow, shell.slice(0, 2));
        }, store => {
            if (lifecycle === "delete") {
                const entries = store.listSessionExt(sid);
                assert.equal(entries.length, 1);
                assert.match(String(entries[0].value), /^[0-9a-f]{64}$/);
                store.deleteSession(sid);
            }
            assert.equal(store.listSessionExt(sid).length, 0);
        });
    });
}

test("a synthesized call id reused after head truncation cannot authorize eviction", () => {
    function anonymous(withMedia: boolean) {
        const contents = round("repeat", withMedia ? [image] : []);
        for (const { parts } of contents) {
            for (const p of parts as GooglePart[]) {
                if (p.functionCall) delete p.functionCall.id;
                if (p.functionResponse) delete p.functionResponse.id;
            }
        }
        return contents;
    }
    const before = googleToCore({ contents: [...anonymous(true), ...anonymous(false)] }).msgs;
    const after = googleToCore({ contents: anonymous(false) }).msgs;
    assert.match(before[2].toolCallId!, /^h_/);
    assert.equal(before[2].toolCallId, after[2].toolCallId);
    after[2].id = before[2].id; // replay a shell previously stabilized by the older server
    roundTrip(shadow => {
        save(shadow, before);
        save(shadow, after);
    }, store => {
        const [historical] = store.getMessages(sid, { seqs: [2], includeRetired: true });
        assert.equal(historical.content, JSON.stringify(before[2]));
        assert.notEqual(historical.retiredAt, null);
    });
});

for (const lane of ["delta", "window", "restart"]) {
    test("restore original media when stored output was cleaned after id assignment via " + lane, () => {
        function cleaned(parts: GooglePart[]) {
            const msgs = googleToCore({ contents: round("first", parts) }).msgs;
            msgs[2].text = "[cleaned]";
            (msgs[2].rawGoogleParts![0] as GooglePart).functionResponse!.response = { output: "[cleaned]" };
            return msgs;
        }
        const original = cleaned([image]);
        const shell = cleaned([]);
        shell[2].id = original[2].id;
        const restore = (shadow: UnifiedShadow) => save(shadow, original, lane !== "window", original[2].id);
        roundTrip(shadow => {
            save(shadow, original, true, original[2].id);
            save(shadow, shell, true, original[2].id);
            assert.equal((shadow.viewFor(sid)!.lastMessages![2] as BiliMessage).text, "[cleaned]");
            if (lane === "window") save(shadow, shell.slice(0, 2), false);
            if (lane !== "restart") restore(shadow);
        }, store => {
            const rows = store.getMessages(sid, { includeRetired: true }).filter(m => m.msgId === original[2].id);
            assert.deepEqual(rows.map(r => [r.seq, r.ref, r.retiredAt]), [[2, "m00003", null]]);
            assert.equal(rows[0].content, JSON.stringify(original[2]));
        }, lane === "restart" ? restore : undefined);
    });
}

test("a changed media descriptor cannot replace the shell even when the payload-derived id matches", () => {
    const original = googleToCore({ contents: round("first", [image]) }).msgs;
    const shell = googleToCore({ contents: round("first", []) }).msgs;
    const changed = googleToCore({ contents: round("first", [{ inlineData: { ...image.inlineData, mimeType: "image/jpeg" } }]) }).msgs;
    shell[2].id = original[2].id;
    assert.equal(changed[2].id, original[2].id);
    roundTrip(shadow => {
        save(shadow, original);
        save(shadow, shell);
        save(shadow, changed);
    }, store => {
        const [historical] = store.getMessages(sid, { seqs: [2], includeRetired: true });
        assert.equal(historical.content, JSON.stringify(shell[2]));
        assert.notEqual(historical.retiredAt, null);
    });
});

for (const lane of ["delta", "window"]) {
    test("restoring original media after eviction keeps the same row and one reference via " + lane, () => {
        const url = { fileData: { fileUri: "data:image/png;base64," + image.inlineData.data } };
        const original = googleToCore({ contents: round("first", [lane === "delta" ? image : url]) }).msgs;
        const shell = googleToCore({ contents: round("first", []) }).msgs;
        const result = original[2];
        shell[2].id = result.id;
        const raw = lane === "delta";
        const restored = raw ? [...original, { ...original[0], id: "extra", text: "again" }] : original;
        roundTrip((shadow) => {
            save(shadow, original, true, result.id);
            save(shadow, shell, raw, result.id);
            assert.deepEqual((shadow.viewFor(sid)!.lastMessages![2] as BiliMessage).rawGoogleParts, shell[2].rawGoogleParts);
            save(shadow, restored, raw, result.id);
            save(shadow, restored, raw, result.id);
        }, (store, dbPath) => {
            const rows = store.messageContentByMsgIds(sid, [result.id]);
            assert.equal(rows.length, 1);
            assert.equal(rows[0].content, JSON.stringify(result));
            assert.equal(store.seqByRaw(sid).get(result.id), 2);
            assert.equal(store.tailSeqs(sid)![2], 2);
            const [row] = store.getMessages(sid, { seqs: [2] });
            assert.equal(row.ref, "m00003");
            const { db } = openSqliteDatabase(dbPath, undefined, { readOnly: true });
            try {
                const body = db.prepare("SELECT refcount FROM content WHERE hash = ?").get(row.contentHash) as { refcount: number };
                assert.equal(body.refcount, 1);
                // inlineData is embedded in the message CAS. The large data URL has a separate CAS reference.
                const links = db.prepare("SELECT refcount FROM message_media JOIN content ON media_hash = hash WHERE session_id = ? AND seq = ?").all(sid, 2);
                assert.deepEqual(links.map(row => (row as { refcount: number }).refcount), raw ? [] : [1]);
            } finally { db.close(); }
        });
    });
}

for (const change of ["call", "response", "non-media part"]) {
    test("matching id cannot authorize destructive media adoption after a change to " + change, () => {
        const parts = change === "non-media part" ? [image, { text: "keep this" }] : [image];
        const before = googleToCore({ contents: round("first", parts) }).msgs;
        const after = googleToCore({ contents: round(change === "call" ? "second" : "first") }).msgs;
        after[2].id = before[2].id;
        if (change === "response") {
            (after[2].rawGoogleParts![0] as GooglePart).functionResponse!.response = { output: "updated" };
        }
        roundTrip((shadow) => {
            save(shadow, before);
            save(shadow, after.slice(0, 3)); // shortened raw tail takes the full path
        }, (store) => {
            assert.equal(store.contentRefCountOfBody(JSON.stringify(before[2])), 1);
        });
    });
}

for (const lane of ["delta", "window", "return to window"]) {
    test("stripped media keeps one original row and releases stale bytes after " + lane + " save and reopen", () => {
        const before = googleToCore({ contents: round("first", [image]) }).msgs;
        const after = googleToCore({ contents: round("first", []) }).msgs;
        const result = before[2];
        after[2].id = result.id; // same stabilized id supplied by the server
        const extra: BiliMessage = { id: "extra", role: "user", contentType: "text", text: "next" };
        roundTrip((shadow) => {
            if (lane === "delta") save(shadow, before.slice(0, 2)); // media arrives in the first append
            save(shadow, before);
            if (lane === "delta") {
                assert.equal(shadow.stats.deltaIngests, 1);
                ingestSerializations.count = 0;
                save(shadow, [...before, extra]);
                assert.equal(ingestSerializations.count, 2, "unchanged media does not require serializing the prefix");
                after.push(extra, { ...extra, id: "later", text: "later" });
            } else if (lane === "return to window") {
                save(shadow, before.slice(0, 2), false);
                assert.equal(shadow.stats.deltaIngests, 1, "sliding window retained the old raw result");
            }
            save(shadow, after, lane === "delta");
            const read = shadow.viewFor(sid)!.lastMessages![2] as BiliMessage;
            assert.deepEqual(read.rawGoogleParts, after[2].rawGoogleParts);
        }, (store) => {
            assert.equal(store.messageContentByMsgIds(sid, [result.id]).length, 1);
            assert.equal(store.seqByRaw(sid).get(result.id), 2);
            assert.equal(store.contentRefCountOfBody(image.inlineData.data), 0);
            assert.equal(store.tailSeqs(sid)![2], 2);
        });
    });
}
