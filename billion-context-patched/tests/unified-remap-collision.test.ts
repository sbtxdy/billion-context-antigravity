import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { UnifiedStore, type IngestSessionInput, type SessionRow } from "../src/storage/store.ts";
import { identityOfStoredContent } from "../src/storage/identity.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";

const sha256Hex = (s: string): string => createHash("sha256").update(s).digest("hex");

process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "legacy"; // hermetic tier baseline; tests drive UnifiedStore directly
process.env.BILI_CONFIG_FILE = path.join(mkdtempSync(path.join(tmpdir(), "bili-4793-cfg-")), "no-config.json");

/**
 * #4793: UNIQUE(session_id, msg_id, content_hash) spans ALL rows including
 * retired ones. When a session's history contains an OLD GENERATION of a
 * message (same msg_id) that already holds the exact bytes the full-ingest
 * plan is about to adopt at its identity-matched seq — e.g. a row stamped
 * with an EMPTY identity by a pre-#4390 build — remapPlanToAbsolute's
 * adopting UPDATE throws and rolls back the entire ingest; three such throws
 * trip the shadow's process-wide 3-strike disable and every other session's
 * index degrades to JSON ("SQLite storage degraded" banner). Single instance,
 * one stuck session, reproducible (issue #4793).
 *
 * The fix clears byte-identical blockers before the adopting UPDATE: live
 * siblings are retired (same CAS blob ⇒ no information lost), retired
 * duplicates are dropped outright. The adopting row keeps its stable seq
 * (#4390 D4-1).
 */

const X = "msg-x-4793";
// Same logical message, different position stamp → SAME identity, different
// content_hash. This is exactly what makes the identity join pick seq 0 while
// a sibling still owns the target bytes.
const G1 = JSON.stringify({ id: X, role: "user", contentType: "text", text: "payload", wireIndex: 1 });
const G2 = JSON.stringify({ id: X, role: "user", contentType: "text", text: "payload", wireIndex: 2 });
const H2 = sha256Hex(G2);

function mkSessionRow(id: string): SessionRow {
    return {
        sessionId: id,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        nextBlockId: 0,
        nextRunId: 0,
        metaJson: "{}",
        statsJson: "{}",
        metadataJson: "{}",
        kstateJson: "{}",
        tailJson: "{}",
        ccrJson: "null",
    };
}

function fullInput(id: string, content: string): IngestSessionInput {
    return {
        session: mkSessionRow(id),
        messages: [{
            seq: 0,
            msgId: X,
            ref: null,
            refNum: 1,
            role: "user",
            kind: "text",
            content,
            contentHash: sha256Hex(content),
            identity: identityOfStoredContent(content),
        }],
        blocks: [],
        deadRefs: [],
        refs: [],
        ccrEntries: [],
        pluginSnapshotSeqs: [],
        tailSeqs: [],
    };
}

interface Fixture {
    dbPath: string;
    sessionId: string;
    openStore(): UnifiedStore;
    rawInsert(opts: { hash: string; bytes: string; retiredAt: number | null }): void;
    rawInsertMedia(opts: { hash: string; bytes: string; retiredAt: number | null; mediaHash: string; mediaBytes: string }): void;
    contentRefcount(hash: string): number;
    mediaRows(seq: number): number;
    closeAll(): void;
}

function openFixture(sessionId: string): Fixture {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-4793-"));
    const dbPath = path.join(dir, "index.db");
    // Seed generation 1 through the normal path so the session row + seq 0
    // exist exactly as a first save would have left them.
    const seed = UnifiedStore.open(dbPath);
    seed.ingestSession(fullInput(sessionId, G1));
    seed.close();

    const handles: { close?: () => void }[] = [];
    // Engine unpinned on purpose: the seeded store used auto-detect, and bun has
    // no node:sqlite to pin.
    const openedRaw = openSqliteDatabase(dbPath);
    const raw = openedRaw.db as unknown as { prepare(sql: string): { run(...args: unknown[]): unknown; get(...args: unknown[]): unknown }; close?(): void };
    handles.push(raw);
    return {
        dbPath,
        sessionId,
        openStore() {
            const s = UnifiedStore.open(dbPath);
            handles.push(s);
            return s;
        },
        rawInsert(opts) {
            raw.prepare("INSERT INTO content (hash, byte_len, algo, bytes, refcount) VALUES (?, ?, 'sha256', ?, 1)").run(opts.hash, Buffer.byteLength(opts.bytes), Buffer.from(opts.bytes));
            raw.prepare("INSERT INTO messages (session_id, seq, msg_id, ref, ref_num, role, kind, content_hash, identity, retired_at) VALUES (?, 1, ?, NULL, 2, 'user', 'text', ?, ?, ?)").run(sessionId, X, opts.hash, "", opts.retiredAt);
        },
        rawInsertMedia(opts) {
            raw.prepare("INSERT INTO content (hash, byte_len, algo, bytes, refcount) VALUES (?, ?, 'sha256', ?, 1)").run(opts.hash, Buffer.byteLength(opts.bytes), Buffer.from(opts.bytes));
            raw.prepare("INSERT INTO content (hash, byte_len, algo, bytes, refcount) VALUES (?, ?, 'sha256', ?, 1)").run(opts.mediaHash, Buffer.byteLength(opts.mediaBytes), Buffer.from(opts.mediaBytes));
            raw.prepare("INSERT INTO messages (session_id, seq, msg_id, ref, ref_num, role, kind, content_hash, identity, retired_at) VALUES (?, 1, ?, NULL, 2, 'user', 'text', ?, ?, ?)").run(sessionId, X, opts.hash, "", opts.retiredAt);
            raw.prepare("INSERT INTO message_media (session_id, seq, media_hash) VALUES (?, 1, ?)").run(sessionId, opts.mediaHash);
        },
        contentRefcount(hash) {
            const row = raw.prepare("SELECT refcount FROM content WHERE hash = ?").get(hash) as { refcount: number } | undefined;
            return row?.refcount ?? 0;
        },
        mediaRows(seq) {
            const row = raw.prepare("SELECT COUNT(*) AS n FROM message_media WHERE session_id = ? AND seq = ?").get(sessionId, seq) as { n: number };
            return row.n;
        },
        closeAll() {
            for (const h of [...handles].reverse()) { try { h.close?.(); } catch { /* no-op */ } }
            rmSync(dir, { recursive: true, force: true });
        },
    };
}

test("#4793: LIVE sibling holds the target bytes → retired before the adopting UPDATE, ingest succeeds", () => {
    const fx = openFixture("u4793-live");
    try {
        // Pre-#4793 shape of the real incident: same msg_id row holding G2's
        // bytes with an EMPTY identity stamp (older build era), still live.
        fx.rawInsert({ hash: H2, bytes: G2, retiredAt: null });

        const store = fx.openStore();
        const ok = store.ingestSession(fullInput(fx.sessionId, G2));
        assert.equal(ok, true, `ingest must succeed on collision class, got ${String(ok)}`);

        const rows = store.getMessages(fx.sessionId);
        assert.equal(rows.length, 1, "exactly one live row survives");
        assert.equal(rows[0].seq, 0, "the identity-joined stable seq is kept");
        assert.equal(rows[0].contentHash, H2, "the row adopts the fresher bytes");
        // The #4390 historian sweep may already have retired the empty-
        // identity sibling before the repairs loop ran; either way it must
        // not remain LIVE under the same msg_id + target hash.
        const all = store.getMessages(fx.sessionId, { includeRetired: true });
        assert.equal(all.filter((r) => r.seq !== 0 && r.retiredAt === null).length, 0, "no live sibling duplicate survives");
        const sib = all.find((r) => r.seq === 1);
        if (sib !== undefined) {
            assert.equal(sib.contentHash, H2);
            assert.ok(sib.retiredAt !== null, "a surviving duplicate carries a retire tombstone");
        }
    } finally {
        fx.closeAll();
    }
});

test("#4793: RETIRED duplicate holds the target bytes → constraint still spans it → dropped outright", () => {
    const fx = openFixture("u4793-dead");
    try {
        // A media blob attached to the doomed sibling row: its mapping and
        // its content refcount must go with it (#4800 delete-on-zero GC can
        // only reclaim blobs whose accounting is exact).
        const MEDIA = sha256Hex("sibling-media-bytes");
        fx.rawInsertMedia({ hash: H2, bytes: G2, retiredAt: Date.now(), mediaHash: MEDIA, mediaBytes: "sibling-media-bytes" });

        const store = fx.openStore();
        const ok = store.ingestSession(fullInput(fx.sessionId, G2));
        assert.equal(ok, true, `ingest must succeed on collision class, got ${String(ok)}`);

        const rows = store.getMessages(fx.sessionId, { includeRetired: true });
        assert.equal(rows.length, 1, "the retired byte-identical duplicate is dropped");
        assert.equal(rows[0].seq, 0);
        assert.equal(rows[0].contentHash, H2);

        // Refcount accounting: the adopter row owns EXACTLY ONE ref on H2
        // (its own); the deleted sibling's ref and its media mapping's ref
        // were both released. Pre-fix both leaked permanently — the blob
        // could never be GC'd (#4800).
        assert.equal(fx.contentRefcount(H2), 1, "adopted blob: one ref for one live row, sibling's ref released");
        assert.equal(fx.contentRefcount(sha256Hex(G1)), 0, "superseded G1 blob fully released");
        assert.equal(fx.contentRefcount(MEDIA), 0, "sibling media mapping's blob released to zero and swept");
        assert.equal(fx.mediaRows(1), 0, "the sibling's media mapping row is gone");
    } finally {
        fx.closeAll();
    }
});

test("#4793 regression guard: plain repair (no sibling holder) converges and re-ingest stays idempotent", () => {
    const fx = openFixture("u4793-plain");
    try {
        const G3 = JSON.stringify({ id: X, role: "user", contentType: "text", text: "payload", wireIndex: 99 });
        const store = fx.openStore();
        assert.ok(store.ingestSession(fullInput(fx.sessionId, G3)));
        let rows = store.getMessages(fx.sessionId);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].seq, 0);
        assert.equal(rows[0].contentHash, sha256Hex(G3));
        // Same plan again: pure no-op.
        assert.ok(store.ingestSession(fullInput(fx.sessionId, G3)));
        rows = store.getMessages(fx.sessionId);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].contentHash, sha256Hex(G3));
    } finally {
        fx.closeAll();
    }
});

test("stripped Google functionResponse.parts adopts in-place at original seq without stretching block end_seq or leaking old blob", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-stripped-fr-remap-"));
    const dbPath = path.join(dir, "index.db");
    const sid = "sess-stripped-fr-remap";
    const idUser = "h_user_0001";
    const idFr = "h_read_file_img_1";
    const idReply = "h_reply_0001";
    const idLater = "h_later_0002";

    const msgUser = JSON.stringify({ id: idUser, role: "user", contentType: "text", text: "open img" });
    const msgFrWithMedia = JSON.stringify({
        id: idFr,
        role: "tool",
        contentType: "tool-result",
        toolName: "read_file",
        toolCallId: "call_img_1",
        text: "Showing binary file of type image/png (MediaResolution=high)",
        rawGoogleParts: [{
            functionResponse: {
                id: "call_img_1",
                name: "read_file",
                response: { output: "Showing binary file of type image/png (MediaResolution=high)" },
                parts: [{ inlineData: { mimeType: "image/png", data: "A".repeat(4096) } }],
            },
        }],
    });
    const msgFrStripped = JSON.stringify({
        id: idFr,
        role: "tool",
        contentType: "tool-result",
        toolName: "read_file",
        toolCallId: "call_img_1",
        text: "Showing binary file of type image/png (MediaResolution=high)",
        rawGoogleParts: [{
            functionResponse: {
                id: "call_img_1",
                name: "read_file",
                response: { output: "Showing binary file of type image/png (MediaResolution=high)" },
            },
        }],
    });
    const msgReply = JSON.stringify({ id: idReply, role: "assistant", contentType: "text", text: "looks good" });
    const msgLater = JSON.stringify({ id: idLater, role: "user", contentType: "text", text: "next task" });

    const blockPayload = JSON.stringify({
        blockId: "b1",
        tier: 1,
        active: true,
        summary: "folded turn 1",
        directMessageIds: [idUser, idFr, idReply],
        effectiveMessageIds: [idUser, idFr, idReply],
        createdAt: 1_700_000_000_000,
    });
    const blockSummary = JSON.stringify({ text: "folded turn 1", count: 3 });

    const mkRow = (seq: number, msgId: string, role: string, kind: string, content: string) => ({
        seq,
        msgId,
        ref: `m${String(seq + 1).padStart(5, "0")}`,
        refNum: seq + 1,
        role,
        kind,
        content,
        contentHash: sha256Hex(content),
        identity: identityOfStoredContent(content),
    });

    const mkPlan = (frContent: string, includeLater: boolean): IngestSessionInput => {
        const rows = [
            mkRow(0, idUser, "user", "text", msgUser),
            mkRow(1, idFr, "tool", "tool-result", frContent),
            mkRow(2, idReply, "assistant", "text", msgReply),
            ...(includeLater ? [mkRow(3, idLater, "user", "text", msgLater)] : []),
        ];
        return {
            session: mkSessionRow(sid),
            messages: rows,
            blocks: [{
                blockId: "b1",
                ord: 0,
                startSeq: 0,
                endSeq: 2,
                startRef: 1,
                endRef: 3,
                tier: 1,
                summary: blockSummary,
                one: null,
                summaryHash: sha256Hex(blockSummary),
                oneHash: null,
                supersedesBlockId: null,
                active: true,
                createdAt: 1_700_000_000_000,
                coveredHash: sha256Hex(JSON.stringify({ effectiveMessageIds: [idUser, idFr, idReply], directMessageIds: [idUser, idFr, idReply] })),
                payloadJson: blockPayload,
            }],
            deadRefs: [],
            refs: [],
            ccrEntries: [],
            pluginSnapshotSeqs: rows.map((r) => r.seq),
            tailSeqs: rows.map((r) => r.seq),
        };
    };

    const store = UnifiedStore.open(dbPath);
    const raw = openSqliteDatabase(dbPath).db as unknown as {
        prepare(sql: string): { get(...args: unknown[]): unknown; all(...args: unknown[]): unknown[] };
        close?(): void;
    };
    try {
        // Save 1: full media-bearing functionResponse folded inside b1 [0..2], plus later message at seq 3.
        assert.equal(store.ingestSession(mkPlan(msgFrWithMedia, true), undefined, { completeLog: true }), true);
        let b1 = raw.prepare("SELECT start_seq, end_seq FROM blocks WHERE session_id = ? AND block_id = 'b1'").get(sid) as { start_seq: number; end_seq: number };
        assert.deepEqual({ start_seq: b1.start_seq, end_seq: b1.end_seq }, { start_seq: 0, end_seq: 2 });

        // Save 2: host stripped fr.parts while session stabilization preserved msgId=idFr; full ingest runs.
        assert.equal(store.ingestSession(mkPlan(msgFrStripped, true), undefined, { completeLog: true }), true);

        const allRows = raw.prepare("SELECT seq, msg_id, retired_at, content_hash FROM messages WHERE session_id = ? ORDER BY seq").all(sid) as Array<{ seq: number; msg_id: string; retired_at: number | null; content_hash: string }>;
        assert.equal(allRows.length, 4, "no new trailing seq allocated for stripped functionResponse");
        assert.equal(allRows.filter((r) => r.retired_at !== null).length, 0, "no retired row churn");
        const frRow = allRows.find((r) => r.msg_id === idFr)!;
        assert.equal(frRow.seq, 1, "stripped functionResponse keeps original seq 1 in place");
        assert.equal(frRow.content_hash, sha256Hex(msgFrStripped));

        b1 = raw.prepare("SELECT start_seq, end_seq FROM blocks WHERE session_id = ? AND block_id = 'b1'").get(sid) as { start_seq: number; end_seq: number };
        assert.deepEqual({ start_seq: b1.start_seq, end_seq: b1.end_seq }, { start_seq: 0, end_seq: 2 }, "b1 [start_seq, end_seq] stays compact and never stretches past later rows");

        const oldBlob = raw.prepare("SELECT refcount FROM content WHERE hash = ?").get(sha256Hex(msgFrWithMedia)) as { refcount: number } | undefined;
        assert.equal(oldBlob?.refcount ?? 0, 0, "old heavy inlineData blob refcount drops to 0 and is reclaimed");

        // Save 3: repeating the stripped full ingest is strictly idempotent.
        assert.equal(store.ingestSession(mkPlan(msgFrStripped, true), undefined, { completeLog: true }), true);
        const rowsAfterRepeat = store.getMessages(sid);
        assert.equal(rowsAfterRepeat.length, 4);
        assert.equal(rowsAfterRepeat[1]!.seq, 1);
    } finally {
        raw.close?.();
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
