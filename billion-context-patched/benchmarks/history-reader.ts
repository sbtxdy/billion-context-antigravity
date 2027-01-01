import { createInitialState, type CompressionBlock, type CompressionState, type CoreMessage } from "acp-kernel";
import { openSqliteDatabase, type SqliteDatabase } from "../src/storage/driver.js";
import { CONTENT_ALGO_DEFLATE, decodeContentBytes, decodeInlineBlockBytes } from "../src/storage/store-codec.js";

export interface HistorySession {
    state: CompressionState;
    messages: CoreMessage[];
    originals: Array<{ blockId: string; text: string; owner?: object }>;
}

type ContentRow = { bytes: Uint8Array | null; algo: string | null };
type BlockRow = ContentRow & { block_id: string; payload_json: string; summary_bytes: Uint8Array | null };
type MessageRow = ContentRow & { msg_id: string; ts: number | null; retired_at: number | null };

function decode(row: ContentRow): string {
    if (!row.bytes || (row.algo !== "sha256" && row.algo !== CONTENT_ALGO_DEFLATE)) {
        throw new Error("Missing or unsupported history content");
    }
    return decodeContentBytes(row.bytes, row.algo).toString("utf8");
}

function* readSnapshot(db: SqliteDatabase): Generator<HistorySession> {
    const sessions = db.prepare(`
        SELECT session_id FROM sessions s
        WHERE (SELECT count(*) FROM blocks b WHERE b.session_id = s.session_id) >= 2
        ORDER BY created_at, session_id`).all() as { session_id: string }[];
    const refs = db.prepare("SELECT raw_id, ref FROM refs WHERE session_id = ? ORDER BY ord");
    const blocks = db.prepare(`
        SELECT b.block_id, b.payload_json, b.summary_bytes, c.bytes, c.algo
        FROM blocks b LEFT JOIN content c ON b.summary_bytes IS NULL AND c.hash = b.summary_hash
        WHERE b.session_id = ? ORDER BY b.ord`);
    const tail = db.prepare("SELECT tail_json FROM sessions WHERE session_id = ?");
    const message = db.prepare(`
        SELECT m.msg_id, m.ts, m.retired_at, c.bytes, c.algo
        FROM messages m LEFT JOIN content c ON m.retired_at IS NULL AND c.hash = m.content_hash
        WHERE m.session_id = ? AND m.seq = ?`);

    for (const { session_id: id } of sessions) {
        const state = createInitialState();
        const originals: HistorySession["originals"] = [];
        const messages: CoreMessage[] = [];
        const ledger = refs.all(id) as { raw_id: string; ref: string }[];
        const byRaw: Record<string, string> = Object.create(null);
        const byRef: Record<string, string> = Object.create(null);
        for (const { raw_id, ref } of ledger) {
            // Match LegacyViewBuilder: BLOCKED is one-way and the first inverse wins.
            byRaw[raw_id] = ref;
            if (ref !== "BLOCKED" && !(ref in byRef)) byRef[ref] = raw_id;
        }
        state.messageRefs = { byRaw, byRef };
        for (const row of blocks.all(id) as BlockRow[]) {
            const block = JSON.parse(row.payload_json) as CompressionBlock;
            const full = JSON.parse(row.summary_bytes === null ? decode(row) : decodeInlineBlockBytes(row.summary_bytes));
            if (block.blockId !== row.block_id || typeof block.summary !== "string" || !Number.isSafeInteger(block.createdAt) ||
                !Array.isArray(block.effectiveMessageIds) || !Array.isArray(block.directMessageIds) ||
                !Array.isArray(block.directBlockIds) || typeof full.text !== "string") throw new Error("Invalid history block");
            state.blocks.push(block);
            if (full.text) originals.push({ blockId: block.blockId, text: full.text, owner: full });
        }

        // Durable seq order can differ from the envelope after a remap. Follow
        // the saved pointers and never silently shorten a broken transcript.
        const { tail_json } = tail.get(id) as { tail_json: string };
        const { tailSeqs } = JSON.parse(tail_json);
        // A session saved without lastMessages legitimately has a null
        // tail. Never substitute storage order for the missing transcript.
        if (tailSeqs !== null && !Array.isArray(tailSeqs)) throw new Error("Missing history tail");
        for (const seq of tailSeqs ?? []) {
            if (!Number.isSafeInteger(seq) || seq < 0) throw new Error("Invalid history pointer");
            const row = message.get(id, seq) as MessageRow | undefined;
            if (!row) throw new Error("Missing history message");
            if (row.retired_at !== null) continue;
            const m = JSON.parse(decode(row)) as CoreMessage;
            if (m.id !== row.msg_id || !m.role || !m.contentType) throw new Error("Invalid history message");
            m.ts = row.ts ?? undefined;
            messages.push(m);
        }
        yield { state, messages, originals };
    }
}

/** One deferred, read-only snapshot. Closing also releases it on an early break. */
export function* readHistory(databasePath: string): Generator<HistorySession> {
    try {
        const { db } = openSqliteDatabase(databasePath, undefined, { readOnly: true });
        try {
            db.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY; PRAGMA busy_timeout = 5000; BEGIN DEFERRED");
            yield* readSnapshot(db);
        } finally {
            db.close();
        }
    } catch {
        // SQLite and JSON parser exceptions can contain paths or user content.
        throw new Error("Cannot read history snapshot. Check database access, schema and content integrity.");
    }
}
