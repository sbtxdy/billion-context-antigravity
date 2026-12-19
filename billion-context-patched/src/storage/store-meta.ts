import type { CheckpointRow, SessionSummaryRow, StoreHost, WebSummaryRow } from "./store-types.js";
import { decodeContentBytes, likeEscape, serializeExtValue, validateExtKey } from "./store-codec.js";
import { collectZeroRefIn, putContent, releaseContent } from "./store-cas.js";
import { COLD_CACHE_LEDGER_LINES_KEY, hasColdBlobsTable } from "./cold-blobs.js";
import { getBlocks, getMessages, getRefs, getSessionRow } from "./store-reads.js";
import { RETIRED_TEXT_GC_PLACEHOLDER } from "./store-gc.js";
import {
    isGeminiLongContextModel,
    parseGeminiLongContextAggregate,
    summarizeGeminiLongContextLines,
    type GeminiLongContextAggregate,
} from "../billing.js";

/** Freezes one session record as a checkpoint row + CAS blob. The row
 *  owns exactly one refcount on the blob; identical consecutive states
 *  dedup to a single CAS entry (the CoW behind cheap repeated
 *  checkpoints). Single transaction: the checkpoint is either fully
 *  visible or not at all. */
export function insertCheckpoint(
    host: StoreHost,
    cp: {
        cpId: string;
        sessionId: string;
        seqAt: number;
        blockSetHash: string;
        kind: "auto" | "manual" | "replica" | "fork_base";
        label?: string | null;
        pinned: boolean;
        createdAt: number;
        stateJson: string;
    },
): void {
    host.db.transaction(() => {
        const stateHash = putContent(host, cp.stateJson);
        host.db
            .prepare(
                "INSERT INTO checkpoints (cp_id, session_id, seq_at, block_set_hash, kind, created_at, pinned, label, state_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .run(cp.cpId, cp.sessionId, cp.seqAt, cp.blockSetHash, cp.kind, cp.createdAt, cp.pinned ? 1 : 0, cp.label ?? null, stateHash);
    });
}

export function listCheckpoints(host: StoreHost, sessionId?: string): CheckpointRow[] {
    const cols = "cp_id, session_id, seq_at, block_set_hash, kind, created_at, pinned, label";
    return sessionId
        ? (host.db.prepare(`SELECT ${cols} FROM checkpoints WHERE session_id = ? ORDER BY created_at, cp_id`).all(sessionId) as CheckpointRow[])
        : (host.db.prepare(`SELECT ${cols} FROM checkpoints ORDER BY created_at, cp_id`).all() as CheckpointRow[]);
}

// ------------------------------------------------------------------
// Extension namespaces (#3069 v4). Host/plugin/UI substrate — never
// kernel session state (that lives in kstate_json). Guards: key and
// namespace are non-empty printable strings <= 256 chars; the JSON
// payload is capped so a runaway caller cannot balloon index.db.
// ------------------------------------------------------------------

export function setSessionExt(host: StoreHost, sessionId: string, key: string, value: unknown): void {
    validateExtKey(sessionId, "session id");
    validateExtKey(key, "key");
    const valueJson = serializeExtValue(value);
    host.db
        .prepare(
            "INSERT INTO session_ext (session_id, key, value_json, updated_at) VALUES (?, ?, ?, ?) " +
                "ON CONFLICT (session_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        )
        .run(sessionId, key, valueJson, Date.now());
}

export function getSessionExt(host: StoreHost, sessionId: string, key: string): unknown {
    validateExtKey(sessionId, "session id");
    validateExtKey(key, "key");
    const row = host.db
        .prepare("SELECT value_json FROM session_ext WHERE session_id = ? AND key = ?")
        .get(sessionId, key) as { value_json: string } | undefined;
    return row === undefined ? undefined : JSON.parse(row.value_json);
}

export function listSessionExt(host: StoreHost, sessionId: string): { key: string; value: unknown; updatedAt: number }[] {
    validateExtKey(sessionId, "session id");
    return (
        host.db
            .prepare("SELECT key, value_json, updated_at FROM session_ext WHERE session_id = ? ORDER BY key")
            .all(sessionId) as { key: string; value_json: string; updated_at: number }[]
    ).map((r) => ({ key: r.key, value: JSON.parse(r.value_json), updatedAt: r.updated_at }));
}

/** Deletes one key (or every key of the session when omitted). Returns
 *  the number of rows removed. The deleteSession sweep calls this table
 *  too — session-bound state dies with the session. */
export function deleteSessionExt(host: StoreHost, sessionId: string, key?: string): number {
    validateExtKey(sessionId, "session id");
    if (key === undefined) {
        return Number(host.db.prepare("DELETE FROM session_ext WHERE session_id = ?").run(sessionId).changes);
    }
    validateExtKey(key, "key");
    return Number(host.db.prepare("DELETE FROM session_ext WHERE session_id = ? AND key = ?").run(sessionId, key).changes);
}

/** #4949: circuit-breaker re-enable probe — one REAL committed write
 *  through the production transaction path (proves lock acquisition +
 *  disk space, not just connectivity). A single fixed kv key keeps the
 *  trace constant; the row doubles as a liveness marker. Throws on failure. */
export function probeWritable(host: StoreHost): void {
    host.db.transaction(() => {
        setKv(host, "__bili", "writability-probe", { probedAt: Date.now() });
    });
}

export function setKv(host: StoreHost, namespace: string, key: string, value: unknown): void {
    validateExtKey(namespace, "namespace");
    validateExtKey(key, "key");
    const valueJson = serializeExtValue(value);
    host.db
        .prepare(
            "INSERT INTO kv_store (namespace, key, value_json, updated_at) VALUES (?, ?, ?, ?) " +
                "ON CONFLICT (namespace, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        )
        .run(namespace, key, valueJson, Date.now());
}

export function getKv(host: StoreHost, namespace: string, key: string): unknown {
    validateExtKey(namespace, "namespace");
    validateExtKey(key, "key");
    const row = host.db
        .prepare("SELECT value_json FROM kv_store WHERE namespace = ? AND key = ?")
        .get(namespace, key) as { value_json: string } | undefined;
    return row === undefined ? undefined : JSON.parse(row.value_json);
}

export function listKv(
    host: StoreHost,
    namespace?: string,
    keyPrefix?: string,
): { namespace: string; key: string; value: unknown; updatedAt: number }[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (namespace !== undefined) {
        validateExtKey(namespace, "namespace");
        where.push("namespace = ?");
        args.push(namespace);
    }
    if (keyPrefix !== undefined && keyPrefix !== "") {
        validateExtKey(keyPrefix, "key prefix");
        where.push("key LIKE ? ESCAPE '\\' AND instr(key, ?) = 1");
        args.push(likeEscape(keyPrefix) + "%", keyPrefix);
    }
    const sql =
        "SELECT namespace, key, value_json, updated_at FROM kv_store" +
        (where.length > 0 ? " WHERE " + where.join(" AND ") : "") +
        " ORDER BY namespace, key";
    return (
        host.db.prepare(sql).all(...(args as never[])) as { namespace: string; key: string; value_json: string; updated_at: number }[]
    ).map((r) => ({ namespace: r.namespace, key: r.key, value: JSON.parse(r.value_json), updatedAt: r.updated_at }));
}

/** Deletes one key of a namespace, or the whole namespace when the key
 *  is omitted ("retire a lane" = deleteKv("lane:18835")). Returns the
 *  number of rows removed. */
export function deleteKv(host: StoreHost, namespace: string, key?: string): number {
    validateExtKey(namespace, "namespace");
    if (key === undefined) {
        return Number(host.db.prepare("DELETE FROM kv_store WHERE namespace = ?").run(namespace).changes);
    }
    validateExtKey(key, "key");
    return Number(host.db.prepare("DELETE FROM kv_store WHERE namespace = ? AND key = ?").run(namespace, key).changes);
}

/** Sessions-row updated_at (ms epoch) — the ingest freshness watermark
 *  load-side imports compare the legacy payload against. null when the
 *  index has never seen the id. */
export function sessionUpdatedAt(host: StoreHost, sessionId: string): number | null {
    const row = host.db
        .prepare("SELECT updated_at FROM sessions WHERE session_id = ?")
        .get(sessionId) as { updated_at: number } | undefined;
    return row?.updated_at ?? null;
}

export function sessionIdentity(host: StoreHost, sessionId: string): { protocol?: string; origin?: string } | null {
    const row = host.db
        .prepare("SELECT protocol, origin FROM sessions WHERE session_id = ?")
        .get(sessionId) as { protocol: string | null; origin: string | null } | undefined;
    return row ? { protocol: row.protocol ?? undefined, origin: row.origin ?? undefined } : null;
}

export function getCheckpoint(host: StoreHost, cpId: string): CheckpointRow | undefined {
    return host.db
        .prepare("SELECT cp_id, session_id, seq_at, block_set_hash, kind, created_at, pinned, label FROM checkpoints WHERE cp_id = ?")
        .get(cpId) as CheckpointRow | undefined;
}

/** The frozen record blob (state_hash → CAS bytes). Throws if the row or
 *  the blob is missing — callers treat that as a corrupt checkpoint. */
export function checkpointState(host: StoreHost, cpId: string): { stateJson: string; byteLen: number } {
    const row = host.db.prepare("SELECT state_hash FROM checkpoints WHERE cp_id = ?").get(cpId) as
        | { state_hash: string }
        | undefined;
    if (!row) throw new Error(`checkpoint not found: ${cpId}`);
    const blob = host.db.prepare("SELECT bytes, algo, byte_len FROM content WHERE hash = ?").get(row.state_hash) as
        | { bytes: Uint8Array; algo?: string; byte_len: number }
        | undefined;
    if (!blob) throw new Error(`checkpoint blob missing (CAS leak): ${cpId}`);
    return { stateJson: decodeContentBytes(blob.bytes, blob.algo).toString("utf8"), byteLen: blob.byte_len };
}

/** Drops a checkpoint row and releases its CAS refcount. Explicit delete
 *  overrides `pinned` — pinning protects against GC, not the operator. */
export function deleteCheckpoint(host: StoreHost, cpId: string): boolean {
    return host.db.transaction((): boolean => {
        const row = host.db.prepare("SELECT state_hash FROM checkpoints WHERE cp_id = ?").get(cpId) as
            | { state_hash: string }
            | undefined;
        if (!row) return false;
        host.db.prepare("DELETE FROM checkpoints WHERE cp_id = ?").run(cpId);
        releaseContent(host, row.state_hash);
        collectZeroRefIn(host, [row.state_hash]);
        return true;
    });
}

/** Asserts every projection column equals its verbatim fact. Throws on
 *  the first disagreement with a field-labeled message. */
export function verifyProjections(host: StoreHost, sessionId: string): { ok: true; checks: number } | { ok: false; error: string } {
    const fail = (where: string, msg: string): { ok: false; error: string } => ({
        ok: false,
        error: `${sessionId}: ${where}: ${msg}`,
    });
    let checks = 0;
    const s = getSessionRow(host, sessionId);
    if (!s) return fail("sessions", "row missing");
    const meta = JSON.parse(s.metaJson) as Record<string, unknown>;
    checks++;
    if ((s.protocol ?? null) !== (meta.protocol ?? null)) return fail("sessions.protocol", `${s.protocol} vs ${String(meta.protocol)}`);
    if ((s.label ?? null) !== (meta.label ?? null)) return fail("sessions.label", `${s.label} vs ${String(meta.label)}`);
    if ((s.title ?? null) !== (meta.title ?? null)) return fail("sessions.title", `${s.title} vs ${String(meta.title)}`);
    if ((s.hostTitle ?? null) !== (meta.hostTitle ?? null)) return fail("sessions.hostTitle", `${s.hostTitle} vs ${String(meta.hostTitle)}`);

    const kstate = JSON.parse(s.kstateJson) as Record<string, unknown>;
    checks++;
    if (kstate.nextBlockId !== undefined || kstate.nextRunId !== undefined) {
        return fail("sessions.kstate_json", "must not carry nextBlockId/nextRunId (columns own them)");
    }

    // #4666: retired rows carry the same projections (tombstone-only) —
    // verifying them too closes the diagnostic gap where corruption on a
    // retired row was invisible.
    const messages = getMessages(host, sessionId, { includeRetired: true });
    const refByRaw = new Map(getRefs(host, sessionId).map((r) => [r.rawId, r.ref]));
    for (const m of messages) {
        checks++;
        if (m.ref !== (refByRaw.get(m.msgId) ?? null)) {
            return fail(`messages[${m.seq}].ref`, `${String(m.ref)} vs refs ledger ${String(refByRaw.get(m.msgId))}`);
        }
    }
    for (const m of messages) {
        checks++;
        if (m.content === RETIRED_TEXT_GC_PLACEHOLDER) {
            if (m.retiredAt === null) {
                return fail(`messages[${m.seq}].retired_at`, "retired-gc placeholder on non-retired row");
            }
            continue;
        }
        const parsed = JSON.parse(m.content) as { id?: string; role?: string; contentType?: string };
        if (parsed.id !== m.msgId) return fail(`messages[${m.seq}].msg_id`, `${m.msgId} vs ${String(parsed.id)}`);
        if (parsed.role !== m.role) return fail(`messages[${m.seq}].role`, `${m.role} vs ${String(parsed.role)}`);
        if ((parsed.contentType ?? "message") !== m.kind) {
            return fail(`messages[${m.seq}].kind`, `${m.kind} vs ${String(parsed.contentType)}`);
        }
    }

    const blocks = getBlocks(host, sessionId);
    for (const b of blocks) {
        checks++;
        const payload = JSON.parse(b.payloadJson) as Record<string, unknown>;
        if (payload.blockId !== b.blockId) return fail(`blocks[${b.blockId}].blockId`, "id mismatch");
        if (payload.tier !== b.tier) return fail(`blocks[${b.blockId}].tier`, `${b.tier} vs ${String(payload.tier)}`);
        if ((payload.active ?? true) !== b.active) {
            return fail(`blocks[${b.blockId}].active`, `${b.active} vs ${String(payload.active)}`);
        }
        // NOTE: summary/one CAS views are blockContents facts, not
        // projections of the block payload (payload.summary is a plain
        // string) — comparing them would be comparing different facts.
    }
    return { ok: true, checks };
}

export function counts(host: StoreHost): Record<string, number> {
    const out: Record<string, number> = {};
    for (const t of ["sessions", "messages", "refs", "blocks", "dead_refs", "ccr_entries", "content", "checkpoints"]) {
        const row = host.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number };
        out[t] = row.n;
    }
    return out;
}

export function contentDedupReport(host: StoreHost): { rows: number; bytesTotal: number; refcounted: number } {
    const row = host.db
        .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(byte_len),0) AS b, COALESCE(SUM(refcount),0) AS r FROM content")
        .get() as { n: number; b: number; r: number };
    return { rows: row.n, bytesTotal: row.b, refcounted: row.r };
}

export function listSessionIds(host: StoreHost): string[] {
    return (host.db.prepare("SELECT session_id FROM sessions ORDER BY session_id").all() as { session_id: string }[]).map(
        (r) => r.session_id,
    );
}

/** Identity lookup (#2960 R2.1): resolve the durable (namespace,
 *  conversation id) pair to its sessions row key. Null when the pair was
 *  never claimed. */
export function lookupConversation(host: StoreHost, namespace: string, conversationId: string): string | null {
    const row = host.db
        .prepare("SELECT session_id FROM conversations WHERE namespace = ? AND conversation_id = ?")
        .get(namespace, conversationId) as { session_id: string } | undefined;
    return row ? row.session_id : null;
}

/** All identity bindings, optionally filtered by namespace (test/web
 *  consumption face). */
export function listConversationBindings(
    host: StoreHost,
    namespace?: string,
): { namespace: string; conversationId: string; sessionId: string; claimedAt: number }[] {
    const rows = (namespace === undefined
        ? host.db.prepare("SELECT namespace, conversation_id, session_id, claimed_at FROM conversations ORDER BY namespace, conversation_id").all()
        : host.db
              .prepare(
                  "SELECT namespace, conversation_id, session_id, claimed_at FROM conversations WHERE namespace = ? ORDER BY conversation_id",
              )
              .all(namespace)
    ) as { namespace: string; conversation_id: string; session_id: string; claimed_at: number }[];
    return rows.map((r) => ({ namespace: r.namespace, conversationId: r.conversation_id, sessionId: r.session_id, claimedAt: r.claimed_at }));
}

/** Summary rows for the export/web list fast path (#2960 R2.1):
 *  one SQL over the sessions table + blocks aggregate — no legacy file
 *  parse, no Session hydration. Parity contract with the legacy walk
 *  (export.ts listSessions): display title = host_title ?? title;
 *  display time = latest block created_at; blocks = ALL blocks count.
 *  The first-block topic/summary lead (#7595) mirrors webSummaryRows'
 *  filter exactly — only blocks that actually carry a topic or summary
 *  count, so a leading block with neither defers to the next block
 *  (the MySQL sibling query carries the same filter). */
export function sessionSummaries(host: StoreHost): SessionSummaryRow[] {
    const rows = host.db
        .prepare(
            `WITH bl AS (
                 SELECT b.session_id, b.ord,
                        CASE WHEN json_valid(b.payload_json) THEN b.payload_json END AS payload
                 FROM blocks b
             )
             SELECT s.session_id AS sessionId, s.host_title AS hostTitle, s.title AS title, s.label AS label,
                    s.protocol AS protocol, s.origin AS origin, s.namespace AS namespace, s.stats_json AS statsJson,
                    s.status AS status, s.updated_at AS updatedAt,
                    (SELECT COUNT(*) FROM bl WHERE bl.session_id = s.session_id) AS blocks,
                    (SELECT MAX(b.created_at) FROM blocks b WHERE b.session_id = s.session_id) AS latestBlockAt,
                    (SELECT json_extract(bl.payload, '$.topic') FROM bl
                      WHERE bl.session_id = s.session_id
                        AND (json_extract(bl.payload, '$.topic') IS NOT NULL
                             OR json_extract(bl.payload, '$.summary') IS NOT NULL)
                      ORDER BY bl.ord LIMIT 1) AS firstTopic,
                    (SELECT json_extract(bl.payload, '$.summary') FROM bl
                      WHERE bl.session_id = s.session_id
                        AND (json_extract(bl.payload, '$.topic') IS NOT NULL
                             OR json_extract(bl.payload, '$.summary') IS NOT NULL)
                      ORDER BY bl.ord LIMIT 1) AS firstSummary
               FROM sessions s`,
        )
        .all() as {
        sessionId: string;
        hostTitle: string | null;
        title: string | null;
        label: string | null;
        protocol: string | null;
        origin: string | null;
        namespace: string;
        statsJson: string;
        status: string;
        updatedAt: number;
        blocks: number;
        latestBlockAt: number | null;
        firstTopic: string | null;
        firstSummary: string | null;
    }[];
    return rows.map((r) => {
        let contextTokens: number | undefined;
        try {
            const v = (JSON.parse(r.statsJson) as { contextTokens?: unknown }).contextTokens;
            if (typeof v === "number" && Number.isFinite(v)) contextTokens = v;
        } catch {
            /* malformed stats: leave undefined, same as a missing field */
        }
        return {
            sessionId: r.sessionId,
            title: r.hostTitle ?? r.title ?? undefined,
            label: r.label ?? undefined,
            protocol: r.protocol ?? undefined,
            origin: r.origin ?? undefined,
            namespace: r.namespace,
            blocks: r.blocks,
            latestBlockAt: r.latestBlockAt ?? undefined,
            contextTokens,
            status: r.status,
            updatedAt: r.updatedAt,
            // #7595: raw fields for the display-title fallback (merged
            // `title` above is unchanged for existing consumers).
            hostTitle: r.hostTitle ?? undefined,
            firstTopic: r.firstTopic ?? undefined,
            firstSummary: r.firstSummary ?? undefined,
        };
    });
}

/** #2960 R2.2: web list rows — sessions table + block aggregates in one
 *  SQL (payload json_extract for the first-block lead and active-block
 *  compressed-token sum). Replaces the bounded envelope-file decode the
 *  disk index performs per refresh. */
function loadLegacyGeminiLongContextMap(
    host: StoreHost,
    sessionIds: string[],
): Map<string, GeminiLongContextAggregate> {
    const out = new Map<string, GeminiLongContextAggregate>();
    if (sessionIds.length === 0) return out;
    const placeholders = sessionIds.map(() => "?").join(", ");
    const hasCold = hasColdBlobsTable(host);
    const sql = hasCold
        ? `SELECT s.session_id AS sessionId,
                  COALESCE(
                      b.value_json,
                      CASE WHEN json_valid(s.metadata_json) AND json_type(s.metadata_json) = 'object'
                           THEN json_extract(s.metadata_json, '$.cacheLedger.lines')
                      END
                  ) AS linesJson
             FROM sessions s
             LEFT JOIN session_cold_blobs b
               ON b.session_id = s.session_id AND b.blob_key = ?
            WHERE s.session_id IN (${placeholders})`
        : `SELECT s.session_id AS sessionId,
                  CASE WHEN json_valid(s.metadata_json) AND json_type(s.metadata_json) = 'object'
                       THEN json_extract(s.metadata_json, '$.cacheLedger.lines')
                  END AS linesJson
             FROM sessions s
            WHERE s.session_id IN (${placeholders})`;
    const params = hasCold ? [COLD_CACHE_LEDGER_LINES_KEY, ...sessionIds] : sessionIds;
    const rows = host.db.prepare(sql).all(...params) as Array<{ sessionId: string; linesJson: string | null }>;
    for (const r of rows) {
        if (typeof r.linesJson !== "string" || r.linesJson.length < 2) continue;
        try {
            const parsed = JSON.parse(r.linesJson);
            if (!Array.isArray(parsed)) continue;
            const agg = summarizeGeminiLongContextLines(parsed);
            if (agg) out.set(r.sessionId, agg);
        } catch {
            // Malformed lines JSON degrades cleanly to omitted fallback.
        }
    }
    return out;
}

export function webSummaryRows(host: StoreHost): WebSummaryRow[] {
    // #7156: a corrupt/empty payload_json (e.g. left by an interrupted
    // .recover) made json_extract throw "malformed JSON" and fail the WHOLE
    // .all() — the panel then silently fell back to 0 historical sessions.
    // Guard each extract with json_valid + json_type so a bad row degrades
    // cleanly instead of killing the list.
    //
    // Incremental cache: track PRAGMA data_version (invalidates on any
    // foreign-connection commit) plus per-session header signatures so
    // warm polls only fetch overflow metadata_json pages for sessions that
    // actually changed, while json_remove strips heavy non-summary blobs
    // (ingestClean, foldAnchors, foldPositions, cacheLedger.lines, etc.).
    const dvRow = host.db.prepare("PRAGMA data_version").get() as Record<string, unknown> | undefined;
    const dv = dvRow ? Number(Object.values(dvRow)[0]) : null;
    if (dv !== null && Number.isFinite(dv) && dv !== host.state.webSummaryDataVersion) {
        host.state.webSummaryCache.clear();
        host.state.webSummaryDataVersion = dv;
    }
    const headers = host.db
        .prepare(
            `SELECT s.session_id AS sessionId, s.title AS title, s.host_title AS hostTitle, s.label AS label,
                    s.protocol AS protocol, s.origin AS origin, s.status AS status, s.updated_at AS updatedAt,
                    s.next_block_id AS nextBlockId,
                    (SELECT COUNT(*) FROM blocks b WHERE b.session_id = s.session_id) AS blocks
               FROM sessions s`,
        )
        .all() as Array<{
        sessionId: string;
        title: string | null;
        hostTitle: string | null;
        label: string | null;
        protocol: string | null;
        origin: string | null;
        status: string;
        updatedAt: number;
        nextBlockId: number;
        blocks: number;
    }>;
    const WEB_SUMMARY_CACHE_MAX = 1024;
    const seenIds = new Set<string>();
    const dirtyIds: string[] = [];
    const sigById = new Map<string, string>();
    const rowById = new Map<string, WebSummaryRow>();
    for (const h of headers) {
        seenIds.add(h.sessionId);
        const sig = `${h.updatedAt}|${h.status}|${h.nextBlockId}|${h.blocks}|${h.title ?? ""}|${h.hostTitle ?? ""}|${h.label ?? ""}|${h.protocol ?? ""}|${h.origin ?? ""}`;
        sigById.set(h.sessionId, sig);
        const cached = host.state.webSummaryCache.get(h.sessionId);
        if (!cached || cached.sig !== sig) {
            dirtyIds.push(h.sessionId);
        } else {
            // LRU touch: re-insert so hot entries stay at the MRU tail.
            host.state.webSummaryCache.delete(h.sessionId);
            host.state.webSummaryCache.set(h.sessionId, cached);
            rowById.set(h.sessionId, cached.row);
        }
    }
    for (const cachedId of host.state.webSummaryCache.keys()) {
        if (!seenIds.has(cachedId)) host.state.webSummaryCache.delete(cachedId);
    }
    const BATCH = 500;
    for (let i = 0; i < dirtyIds.length; i += BATCH) {
        const batch = dirtyIds.slice(i, i + BATCH);
        const placeholders = batch.map(() => "?").join(", ");
        const rows = host.db
            .prepare(
                `WITH bl AS (
                     SELECT b.session_id, b.ord, b.active,
                            CASE WHEN json_valid(b.payload_json) AND json_type(b.payload_json) = 'object' THEN b.payload_json END AS payload
                     FROM blocks b
                     WHERE b.session_id IN (${placeholders})
                 ),
                 bl_agg AS (
                     SELECT session_id,
                            COUNT(*) AS blocks,
                            COALESCE(SUM(CASE WHEN active = 1 THEN json_extract(payload, '$.compressedTokens') ELSE 0 END), 0) AS activeCompressed
                     FROM bl GROUP BY session_id
                 ),
                 bl_first AS (
                     SELECT session_id,
                            json_extract(payload, '$.topic') AS firstTopic,
                            json_extract(payload, '$.summary') AS firstSummary
                     FROM (
                         SELECT session_id, payload,
                                ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY ord) AS rn
                         FROM bl
                         WHERE json_extract(payload, '$.topic') IS NOT NULL
                            OR json_extract(payload, '$.summary') IS NOT NULL
                     ) WHERE rn = 1
                 )
                 SELECT s.session_id AS sessionId, s.title AS title, s.host_title AS hostTitle, s.label AS label,
                        s.protocol AS protocol, s.origin AS origin, s.status AS status, s.updated_at AS updatedAt,
                        s.stats_json AS statsJson,
                        CASE
                            WHEN json_valid(s.metadata_json) AND json_type(s.metadata_json) = 'object'
                            THEN json_remove(
                                s.metadata_json,
                                '$.ingestClean',
                                '$.foldAnchors',
                                '$.foldAnchorOrder',
                                '$.foldPositions',
                                '$.cacheLedger.lines',
                                '$.handoffReply',
                                '$.handoffResponse',
                                '$.latchedTails',
                                '$.latchedNudges'
                            )
                            ELSE '{}'
                        END AS metadataJson,
                        COALESCE(ba.blocks, 0) AS blocks,
                        bf.firstTopic AS firstTopic,
                        bf.firstSummary AS firstSummary,
                        COALESCE(ba.activeCompressed, 0) AS activeCompressed
                   FROM sessions s
                   LEFT JOIN bl_agg ba ON ba.session_id = s.session_id
                   LEFT JOIN bl_first bf ON bf.session_id = s.session_id
                  WHERE s.session_id IN (${placeholders})`,
            )
            .all(...batch, ...batch) as Array<{
            sessionId: string;
            title: string | null;
            hostTitle: string | null;
            label: string | null;
            protocol: string | null;
            origin: string | null;
            status: string;
            updatedAt: number;
            statsJson: string;
            metadataJson: string;
            blocks: number;
            firstTopic: string | null;
            firstSummary: string | null;
            activeCompressed: number | null;
        }>;
        const legacyGeminiIds: string[] = [];
        for (const r of rows) {
            try {
                const m = JSON.parse(r.metadataJson) as {
                    lastModel?: unknown;
                    cacheLedger?: { agg?: { geminiLongContext?: unknown } };
                };
                if (
                    typeof m?.lastModel === "string" &&
                    isGeminiLongContextModel(m.lastModel) &&
                    !parseGeminiLongContextAggregate(m.cacheLedger?.agg?.geminiLongContext)
                ) {
                    legacyGeminiIds.push(r.sessionId);
                }
            } catch { /* malformed metadataJson degrades cleanly */ }
        }
        const legacyGeminiMap = loadLegacyGeminiLongContextMap(host, legacyGeminiIds);
        for (const r of rows) {
            const geminiLongContext = legacyGeminiMap.get(r.sessionId);
            const row: WebSummaryRow = {
                sessionId: r.sessionId,
                title: r.title ?? undefined,
                hostTitle: r.hostTitle ?? undefined,
                label: r.label ?? undefined,
                protocol: r.protocol ?? undefined,
                origin: r.origin ?? undefined,
                status: r.status,
                updatedAt: r.updatedAt,
                statsJson: r.statsJson,
                metadataJson: r.metadataJson,
                blocks: r.blocks,
                firstTopic: r.firstTopic,
                firstSummary: r.firstSummary,
                activeCompressedTokens: r.activeCompressed ?? 0,
                egressRecords: 0,
                ...(geminiLongContext ? { geminiLongContext } : {}),
            };
            rowById.set(r.sessionId, row);
            const sig = sigById.get(r.sessionId);
            if (sig !== undefined) {
                host.state.webSummaryCache.delete(r.sessionId);
                host.state.webSummaryCache.set(r.sessionId, { sig, row });
                if (host.state.webSummaryCache.size > WEB_SUMMARY_CACHE_MAX) {
                    const oldestKey = host.state.webSummaryCache.keys().next().value;
                    if (oldestKey !== undefined) host.state.webSummaryCache.delete(oldestKey);
                }
            }
        }
    }
    const out: WebSummaryRow[] = [];
    for (const h of headers) {
        const row = rowById.get(h.sessionId);
        if (row) out.push(row);
    }
    return out;
}
