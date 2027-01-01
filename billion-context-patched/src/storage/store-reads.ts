import type { MessageContentStore } from "acp-kernel";
import { hydrateSlimCcrStore } from "./slim.js";
import { provisionalColdRead, takePrefetchedBlock } from "./block-prefetch.js";
import {
    messageRowReads,
    type BlockRow,
    type CcrEntryRow,
    type MessageIdContentRow,
    type MessageRefContentRow,
    type MessageRow,
    type RefRow,
    type SessionRow,
    type StoreHost,
} from "./store-types.js";
import { decodeContentBytes, decodeInlineBlockBytes } from "./store-codec.js";
import { getContent, hydrateMedia, syncIngestCachesWithDataVersion } from "./store-cas.js";
import { mergeColdBlobsIntoMetadataJson, readColdBlobs } from "./cold-blobs.js";

/** #3301: message rows for the given ids — EVERY seq row matching an id
 *  (edits append; callers keep the latest per id) plus, when
 *  includeNeighbors, the seq±1 rows so split-form rc pairs stay adjacent
 *  for turn-key derivation. Content bytes resolved via CAS; rows whose
 *  blob is gone are skipped. Read-only. */
export function messagesForIds(
    host: StoreHost,
    sessionId: string,
    msgIds: readonly string[],
    includeNeighbors: boolean,
): { seq: number; msgId: string; content: string }[] {
    if (msgIds.length === 0) return [];
    const CHUNK = 500;
    const rows = new Map<number, { seq: number; msgId: string; contentHash: string }>();
    const neighborSeqs = new Set<number>();
    for (let i = 0; i < msgIds.length; i += CHUNK) {
        const chunk = msgIds.slice(i, i + CHUNK);
        const ph = chunk.map(() => "?").join(",");
        for (const r of host.db
            .prepare(`SELECT seq, msg_id, content_hash FROM messages WHERE session_id = ? AND msg_id IN (${ph})`)
            .all(sessionId, ...chunk) as { seq: number; msg_id: string; content_hash: string }[]) {
            if (!rows.has(r.seq)) rows.set(r.seq, { seq: r.seq, msgId: r.msg_id, contentHash: r.content_hash });
            if (includeNeighbors) {
                neighborSeqs.add(r.seq - 1);
                neighborSeqs.add(r.seq + 1);
            }
        }
    }
    if (neighborSeqs.size > 0) {
        const seqs = [...neighborSeqs];
        for (let i = 0; i < seqs.length; i += CHUNK) {
            const chunk = seqs.slice(i, i + CHUNK);
            const ph = chunk.map(() => "?").join(",");
            for (const r of host.db
                .prepare(`SELECT seq, msg_id, content_hash FROM messages WHERE session_id = ? AND seq IN (${ph})`)
                .all(sessionId, ...chunk) as { seq: number; msg_id: string; content_hash: string }[]) {
                if (!rows.has(r.seq)) rows.set(r.seq, { seq: r.seq, msgId: r.msg_id, contentHash: r.content_hash });
            }
        }
    }
    const out: { seq: number; msgId: string; content: string }[] = [];
    for (const r of [...rows.values()].sort((a, b) => a.seq - b.seq)) {
        const content = getContent(host, r.contentHash);
        if (content !== null) out.push({ seq: r.seq, msgId: r.msgId, content });
    }
    return out;
}

/** #4738: message bodies addressed by their ref number (the mNNNNN
 *  identity in the web UI). Storage outlives the resident `lastMessages`
 *  window — host-side native compaction prunes that window client-side,
 *  so "gone from the window" must not read as "gone". Unknown refs simply
 *  come back absent; retired rows (rewound/undo history) stay excluded,
 *  matching every other view-lane reader. */
export function messageContentByRefNums(host: StoreHost, sessionId: string, refNums: readonly number[]): MessageRefContentRow[] {
    if (refNums.length === 0) return [];
    const nums = [...new Set(refNums)];
    const CHUNK = 500;
    const out: MessageRefContentRow[] = [];
    for (let i = 0; i < nums.length; i += CHUNK) {
        const chunk = nums.slice(i, i + CHUNK);
        const ph = chunk.map(() => "?").join(",");
        for (const r of host.db
            .prepare(`SELECT ref_num, role, kind, content_hash FROM messages WHERE session_id = ? AND retired_at IS NULL AND ref_num IN (${ph})`)
            .all(sessionId, ...chunk) as { ref_num: number; role: string; kind: string; content_hash: string }[]) {
            const base = getContent(host, r.content_hash);
            if (base !== null) out.push({ refNum: r.ref_num, role: r.role, kind: r.kind, content: hydrateMedia(host, base) });
        }
    }
    return out.sort((a, b) => a.refNum - b.refNum);
}

/** #6029: message bodies addressed by their STABLE msg_id — the restamp-proof
 *  twin of messageContentByRefNums. restampRefsToLedger renumbers the LIVE
 *  refs at cold load (the #5196 parked band lands on fresh high numbers), but
 *  messages.ref_num is frozen at index time, so a ref-number join silently
 *  misses every renumbered row. msg_id never moves under a restamp; unknown
 *  ids come back absent and retired rows stay excluded, exactly like the
 *  ref-number sibling. */
export function messageContentByMsgIds(host: StoreHost, sessionId: string, msgIds: readonly string[]): MessageIdContentRow[] {
    if (msgIds.length === 0) return [];
    const ids = [...new Set(msgIds)];
    const CHUNK = 500;
    const out: MessageIdContentRow[] = [];
    for (let i = 0; i < ids.length; i += CHUNK) {
        const chunk = ids.slice(i, i + CHUNK);
        const ph = chunk.map(() => "?").join(",");
        for (const r of host.db
            .prepare(`SELECT msg_id, role, kind, content_hash FROM messages WHERE session_id = ? AND retired_at IS NULL AND msg_id IN (${ph})`)
            .all(sessionId, ...chunk) as { msg_id: string; role: string; kind: string; content_hash: string }[]) {
            const base = getContent(host, r.content_hash);
            if (base !== null) out.push({ msgId: r.msg_id, role: r.role, kind: r.kind, content: hydrateMedia(host, base) });
        }
    }
    return out;
}

/** Scalar drift arbitration without reading or decoding block CAS views.
 *  Count rows even when the session header is absent, as getBlocks does. */
export function activeBlockCount(host: StoreHost, sessionId: string): number {
    const row = host.db.prepare("SELECT COUNT(*) AS n FROM blocks WHERE session_id = ? AND active = 1")
        .get(sessionId) as { n: number };
    return row.n;
}

/** Small arbitration fields for lazy reads; no serialized session surfaces. */
export function getLoadHeader(
    host: StoreHost,
    sessionId: string,
): { requests: number; nextBlockId: number; activeBlockCount: number; mappedRefCount: number } | null {
    const row = host.db.prepare(`
        SELECT status, next_block_id, stats_json,
            (SELECT COUNT(*) FROM blocks WHERE session_id = ? AND active = 1) AS active_blocks,
            (SELECT COUNT(DISTINCT ref) FROM refs WHERE session_id = ? AND ref <> 'BLOCKED') AS mapped_refs
        FROM sessions WHERE session_id = ?
    `).get(sessionId, sessionId, sessionId) as {
        status: string; next_block_id: number; stats_json: string; active_blocks: number; mapped_refs: number;
    } | undefined;
    if (!row || row.status === "archived") return null;
    try {
        const stats = JSON.parse(row.stats_json) as { requests?: unknown };
        return {
            requests: Number(stats.requests ?? 0),
            nextBlockId: row.next_block_id,
            activeBlockCount: row.active_blocks,
            mappedRefCount: row.mapped_refs,
        };
    } catch {
        return null;
    }
}

export function getColdBlobs(host: StoreHost, sessionId: string): Record<string, string> | null {
    syncIngestCachesWithDataVersion(host);
    return readColdBlobs(host, sessionId);
}

export function getMetadataJson(host: StoreHost, sessionId: string): string | null {
    syncIngestCachesWithDataVersion(host);
    const row = host.db.prepare("SELECT metadata_json FROM sessions WHERE session_id = ?")
        .get(sessionId) as { metadata_json: string } | undefined;
    if (!row) return null;
    return mergeColdBlobsIntoMetadataJson(row.metadata_json, readColdBlobs(host, sessionId));
}

interface BlockViewBytes {
    block_id: string;
    one_hash: string | null;
    inline_summary_bytes: Buffer | Uint8Array | null;
    cas_summary_bytes: Buffer | Uint8Array | null;
    cas_summary_algo: string | null;
    one_bytes: Buffer | Uint8Array | null;
    one_algo: string | null;
}

function decodeBlockViews(row: BlockViewBytes): Pick<BlockRow, "blockId" | "summary" | "one"> {
    return {
        blockId: row.block_id,
        summary: row.inline_summary_bytes !== null
            ? decodeInlineBlockBytes(row.inline_summary_bytes)
            : row.cas_summary_bytes !== null
                ? decodeContentBytes(row.cas_summary_bytes, row.cas_summary_algo).toString("utf8")
                : "",
        one: row.one_hash && row.one_bytes !== null ? decodeContentBytes(row.one_bytes, row.one_algo).toString("utf8") : null,
    };
}

type SnapshotHeader = { stats_json: string; next_block_id: number; payload_json: string; protocol: string | null; origin: string | null };

function snapshotHeader(row: SnapshotHeader) {
    const stats = JSON.parse(row.stats_json) as { requests?: number };
    return { protocol: row.protocol, origin: row.origin, payloadJson: row.payload_json, requests: stats.requests ?? 0, nextBlockId: row.next_block_id };
}

/** The session status, progress, block identity and both views must come
 *  from the same SQLite snapshot. No COUNTs, pages, refs or orphan journal. */
export function getBlockSnapshot(host: StoreHost, sessionId: string, blockId: string) {
    const warm = takePrefetchedBlock(host, sessionId, blockId);
    if (warm) {
        // CAS views are immutable. Re-prove both references, availability,
        // precedence and the session progress together, without copying the
        // BLOBs back to JS or inflating either a second time.
        const header = host.db.prepare(`SELECT h.stats_json, h.next_block_id, h.protocol, h.origin, b.payload_json,
                length(s.bytes) + coalesce(length(o.bytes), 0) AS blob_bytes
            FROM blocks b JOIN sessions h ON h.session_id = b.session_id
            JOIN content s ON s.hash = b.summary_hash
            LEFT JOIN content o ON o.hash = b.one_hash
            WHERE b.session_id = ? AND b.block_id = ? AND h.status <> 'archived'
              AND b.summary_bytes IS NULL AND b.summary_hash = ? AND b.one_hash IS ?
              AND s.byte_len = ? AND o.byte_len IS ? AND length(s.bytes) > 0
              AND (b.one_hash IS NULL OR length(o.bytes) > 0)`)
            .get(sessionId, blockId, warm.summaryHash, warm.oneHash, warm.bytes, warm.oneBytes) as
                (SnapshotHeader & { blob_bytes: number }) | undefined;
        if (header) return provisionalColdRead({
            blockId, summary: warm.summary, one: warm.one, ...snapshotHeader(header),
        }, header.blob_bytes);
    }
    const row = host.db.prepare(`SELECT h.stats_json, h.next_block_id, h.protocol, h.origin, b.block_id, b.payload_json, b.one_hash,
            b.summary_bytes AS inline_summary_bytes, s.bytes AS cas_summary_bytes, s.algo AS cas_summary_algo,
            o.bytes AS one_bytes, o.algo AS one_algo
        FROM blocks b JOIN sessions h ON h.session_id = b.session_id
        LEFT JOIN content s ON s.hash = b.summary_hash
        LEFT JOIN content o ON o.hash = b.one_hash
        WHERE b.session_id = ? AND b.block_id = ? AND h.status <> 'archived'`)
        .get(sessionId, blockId) as (BlockViewBytes & SnapshotHeader) | undefined;
    if (!row || (row.inline_summary_bytes === null && row.cas_summary_bytes === null) ||
        (row.one_hash !== null && row.one_bytes === null)) return null;
    return { ...decodeBlockViews(row), ...snapshotHeader(row) };
}

/** #4739: one bounded page of block-content CAS bytes for batched view
 *  decoding (storage-bounded-load / issue4739-storage-read-snapshot pin
 *  this shape). */
export function getBlockContents(
    host: StoreHost,
    sessionId: string,
    opts: { limit: number; offset?: number },
): Pick<BlockRow, "blockId" | "summary" | "one">[] {
    const rows = host.db.prepare(`SELECT b.block_id, b.one_hash,
            b.summary_bytes AS inline_summary_bytes, s.bytes AS cas_summary_bytes, s.algo AS cas_summary_algo,
            o.bytes AS one_bytes, o.algo AS one_algo
        FROM (SELECT block_id, ord, summary_hash, one_hash, summary_bytes FROM blocks
            WHERE session_id = ? ORDER BY ord, block_id LIMIT ? OFFSET ?) b
        LEFT JOIN content s ON s.hash = b.summary_hash
        LEFT JOIN content o ON o.hash = b.one_hash
        ORDER BY b.ord, b.block_id`)
        .all(sessionId, opts.limit, opts.offset ?? 0) as BlockViewBytes[];
    return rows.map(decodeBlockViews);
}

export function getSessionRow(host: StoreHost, sessionId: string): SessionRow | null {
    syncIngestCachesWithDataVersion(host);
    const row = host.db
        .prepare(
            `SELECT session_id, parent_session_id, fork_point_seq, fork_egress_watermark, protocol, label, title, host_title, namespace, origin, status,
                    created_at, updated_at, next_block_id, next_run_id,
                    meta_json, stats_json, metadata_json, kstate_json, tail_json, ccr_json, last_ingested_seq, orphans_json
             FROM sessions WHERE session_id = ?`,
        )
        .get(sessionId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const coldBlobs = readColdBlobs(host, sessionId);
    return {
        sessionId: row.session_id as string,
        parentSessionId: (row.parent_session_id as string | null) ?? null,
        forkPointSeq: (row.fork_point_seq as number | null) ?? null,
        forkEgressWatermark: (row.fork_egress_watermark as number | null) ?? null,
        protocol: (row.protocol as string | null) ?? null,
        label: (row.label as string | null) ?? null,
        title: (row.title as string | null) ?? null,
        hostTitle: (row.host_title as string | null) ?? null,
        namespace: (row.namespace as string | undefined) ?? "proxy",
        origin: (row.origin as string | null | undefined) ?? null,
        status: row.status as string,
        createdAt: row.created_at as number,
        updatedAt: row.updated_at as number,
        nextBlockId: row.next_block_id as number,
        nextRunId: row.next_run_id as number,
        metaJson: row.meta_json as string,
        statsJson: row.stats_json as string,
        metadataJson: mergeColdBlobsIntoMetadataJson(row.metadata_json as string, coldBlobs),
        kstateJson: row.kstate_json as string,
        tailJson: row.tail_json as string,
        ccrJson: (row.ccr_json as string | null) ?? null,
        lastIngestedSeq: (row.last_ingested_seq as number | null | undefined) ?? null,
        orphansJson: (row.orphans_json as string | null | null | undefined) ?? null,
    };
}

/** #4316 PR3/3: live (non-retired) row count. */
export function liveRowCount(host: StoreHost, sessionId: string): number {
    const row = host.db
        .prepare("SELECT COUNT(*) AS n FROM messages WHERE session_id = ? AND retired_at IS NULL")
        .get(sessionId) as Record<string, unknown>;
    return (row.n as number) ?? 0;
}

/** #4730: highest live (non-retired) seq — the fork endpoint's inclusive
 *  throughSeq. NOT the live row count: tombstones keep their seq, so once
 *  any row is retired count < lastLiveSeq + 1 and count - 1 would silently
 *  drop the newest live rows from the cloned child. Null when the session
 *  has no live rows. */
export function lastLiveSeq(host: StoreHost, sessionId: string): number | null {
    const row = host.db
        .prepare("SELECT MAX(seq) AS m FROM messages WHERE session_id = ? AND retired_at IS NULL")
        .get(sessionId) as Record<string, unknown>;
    return (row.m as number | null) ?? null;
}

/** #4316 PR3/3: raw id → canonical seq for the ledger re-stamp. Only
 *  single-row msg_ids are returned: an id with several generations (an
 *  edit left both bytes in the log) has no single "the" seq — picking one
 *  would silently re-bind the citation to the wrong generation. Those
 *  stay on their legacy refs (kept honestly instead of re-bound wrongly). */
export function seqByRaw(host: StoreHost, sessionId: string): Map<string, number> {
    const rows = host.db
        .prepare(
            "SELECT msg_id, MIN(seq) AS seq, COUNT(*) AS n FROM messages WHERE session_id = ? AND retired_at IS NULL GROUP BY msg_id ORDER BY seq ASC, msg_id ASC",
        )
        .all(sessionId) as Record<string, unknown>[];
    const out = new Map<string, number>();
    for (const r of rows) {
        if ((r.n as number) === 1) out.set(r.msg_id as string, r.seq as number);
    }
    return out;
}

/** #D5-5 render windowing: identity-only rows (seq + msg_id) — no
 *  content bytes, no media hydration. The render lane needs every row's
 *  POSITION and id (block anchoring, seam chain byId), but covered rows'
 *  BYTES never ride the outbound — loading them per request is pure read
 *  amplification on big folded sessions. */
export function messageIdRows(host: StoreHost, sessionId: string): { seq: number; msgId: string; ts: number | null }[] {
    const rows = host.db
        .prepare("SELECT seq, msg_id, ts FROM messages WHERE session_id = ? AND retired_at IS NULL ORDER BY seq")
        .all(sessionId) as Record<string, unknown>[];
    return rows.map((r) => ({ seq: r.seq as number, msgId: r.msg_id as string, ts: (r.ts as number | null) ?? null }));
}

/** Fetch bodies for captured message rows in bounded batches. Keeping
 *  the metadata query separate avoids holding a whole history's BLOBs
 *  alongside all of its decoded strings. Hashes preserve row identity. */
function* messageContents(
    host: StoreHost,
    rows: readonly Record<string, unknown>[],
): Generator<readonly [Record<string, unknown>, string]> {
    const CHUNK = 500;
    for (let i = 0; i < rows.length; i += CHUNK) {
        const chunk = rows.slice(i, i + CHUNK);
        const hashes = [...new Set(chunk.map((row) => row.content_hash as string))];
        const contents = host.db.prepare(`SELECT hash, bytes, algo FROM content WHERE hash IN (${hashes.map(() => "?").join(",")})`)
            .all(...hashes) as { hash: string; bytes: Uint8Array; algo?: string }[];
        const byHash = new Map(contents.map((row) => [row.hash, row]));
        for (const row of chunk) {
            const entry = byHash.get(row.content_hash as string);
            yield [row, entry === undefined ? "" : decodeContentBytes(entry.bytes, entry.algo).toString("utf8")];
        }
    }
}

/** #D5-5 render windowing: full rows (content + media) ONLY for seqs
 *  outside the covered intervals. Inclusive [start, end] pairs; overlaps
 *  are merged before querying the uncovered gaps in bounded batches.
 *  Empty interval list = every live row. */
export function uncoveredRows(
    host: StoreHost,
    sessionId: string,
    intervals: readonly [number, number][],
): (MessageRow & { contentHash: string })[] {
    const merged: [number, number][] = [];
    for (const [start, end] of [...intervals].sort((a, b) => a[0] - b[0])) {
        if (start > end) continue;
        const last = merged.at(-1);
        if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
        else merged.push([start, end]);
    }
    const gaps: Array<[number | undefined, number | undefined]> = [];
    let lower: number | undefined;
    for (const [start, end] of merged) {
        gaps.push([lower, start]);
        lower = end;
    }
    gaps.push([lower, undefined]);
    const rows: Record<string, unknown>[] = [];
    for (let offset = 0; offset < gaps.length; offset += 200) {
        const params: unknown[] = [sessionId];
        const clauses = gaps.slice(offset, offset + 200).map(([lo, hi]) => {
            const bounds: string[] = [];
            if (lo !== undefined) { bounds.push("seq > ?"); params.push(lo); }
            if (hi !== undefined) { bounds.push("seq < ?"); params.push(hi); }
            return bounds.length > 0 ? `(${bounds.join(" AND ")})` : "1";
        });
        const sql = "SELECT seq, msg_id, ref, ref_num, role, kind, content_hash, ts FROM messages WHERE session_id = ? AND retired_at IS NULL"
            + ` AND (${clauses.join(" OR ")}) ORDER BY seq`;
        for (const row of host.db.prepare(sql).all(...params) as Record<string, unknown>[]) rows.push(row);
    }
    return Array.from(messageContents(host, rows), ([r, content]) => ({
        seq: r.seq as number,
        msgId: r.msg_id as string,
        ref: (r.ref as string | null) ?? null,
        refNum: (r.ref_num as number | null) ?? null,
        role: r.role as string,
        kind: r.kind as string,
        contentHash: r.content_hash as string,
        ts: (r.ts as number | null) ?? null,
        content: hydrateMedia(host, content),
    }));
}

export function getMessages(
    host: StoreHost,
    sessionId: string,
    opts?: { includeRetired?: boolean; seqs?: readonly number[]; fromSeqExclusive?: number },
): (MessageRow & { contentHash: string; retiredAt: number | null })[] {
    // #4390: retired rows (rewound/undo history) stay out of the unified
    // replay by default — they are history, not view. Callers that need
    // the full historian record (export/diagnostics) opt in.
    // #5155: fromSeqExclusive narrows the scan to rows appended after a
    // recorded pointer — hot-path pointer upkeep must not walk the table.
    if (opts?.seqs?.length === 0) return [];
    const seqFilter = opts?.seqs ? ` AND seq IN (${opts.seqs.map(() => "?").join(",")})` : "";
    const afterClause = !opts?.seqs && opts?.fromSeqExclusive !== undefined ? " AND seq > ?" : "";
    const retiredFilter = opts?.includeRetired === true ? "" : " AND retired_at IS NULL";
    const params: unknown[] = [sessionId];
    if (opts?.seqs) params.push(...opts.seqs);
    if (!opts?.seqs && opts?.fromSeqExclusive !== undefined) params.push(opts.fromSeqExclusive);
    const rows = host.db
        .prepare(
            `SELECT seq, msg_id, ref, ref_num, role, kind, content_hash, retired_at, ts FROM messages WHERE session_id = ?${retiredFilter}${seqFilter}${afterClause} ORDER BY seq`,
        )
        .all(...params) as Record<string, unknown>[];
    return Array.from(messageContents(host, rows), ([r, content]) => {
        messageRowReads.count++;
        return {
            seq: r.seq as number,
            msgId: r.msg_id as string,
            ref: (r.ref as string | null) ?? null,
            refNum: (r.ref_num as number | null) ?? null,
            role: r.role as string,
            kind: r.kind as string,
            contentHash: r.content_hash as string,
            retiredAt: (r.retired_at as number | null) ?? null,
            ts: (r.ts as number | null) ?? null,
            content: hydrateMedia(host, content),
        };
    });
}

export function getBlocks(
    host: StoreHost,
    sessionId: string,
    opts?: { limit: number; offset?: number },
): (BlockRow & { summaryHash: string; oneHash: string | null })[] {
    const rows = host.db
        .prepare(
            `SELECT b.block_id, b.ord, b.start_seq, b.end_seq, b.start_ref, b.end_ref, b.tier, b.summary_hash, b.one_hash,
                    b.supersedes_block_id, b.active, b.created_at, b.covered_hash, b.payload_json,
                    b.summary_bytes AS inline_summary_bytes, s.bytes AS cas_summary_bytes, s.algo AS cas_summary_algo,
                    o.bytes AS one_bytes, o.algo AS one_algo
             FROM (SELECT block_id, ord, start_seq, end_seq, start_ref, end_ref, tier, summary_hash, one_hash,
                          supersedes_block_id, active, created_at, covered_hash, payload_json, summary_bytes
                   FROM blocks WHERE session_id = ? ORDER BY ord, block_id${opts ? " LIMIT ? OFFSET ?" : ""}) b
             LEFT JOIN content s ON s.hash = b.summary_hash
             LEFT JOIN content o ON o.hash = b.one_hash
             ORDER BY b.ord, b.block_id`,
        )
        .all(sessionId, ...(opts ? [opts.limit, opts.offset ?? 0] : [])) as Record<string, unknown>[];
    return rows.map((r) => ({
        blockId: r.block_id as string,
        ord: r.ord as number,
        startSeq: r.start_seq as number,
        endSeq: r.end_seq as number,
        startRef: (r.start_ref as number | null) ?? null,
        endRef: (r.end_ref as number | null) ?? null,
        tier: r.tier as number,
        summaryHash: r.summary_hash as string,
        oneHash: (r.one_hash as string | null) ?? null,
        summary: r.inline_summary_bytes !== null
            ? decodeInlineBlockBytes(r.inline_summary_bytes as Buffer | Uint8Array | string)
            : r.cas_summary_bytes !== null
                ? decodeContentBytes(r.cas_summary_bytes as Buffer, r.cas_summary_algo as string | null).toString("utf8")
                : "",
        one: r.one_hash && r.one_bytes !== null ? decodeContentBytes(r.one_bytes as Buffer, r.one_algo as string | null).toString("utf8") : null,
        supersedesBlockId: (r.supersedes_block_id as string | null) ?? null,
        active: (r.active as number) === 1,
        createdAt: r.created_at as number,
        coveredHash: r.covered_hash as string,
        payloadJson: r.payload_json as string,
    }));
}

export function getDeadRefs(host: StoreHost, sessionId: string): { ord: number; ref: string; refNum: number; recordedAt: number }[] {
    const rows = host.db
        .prepare("SELECT ord, ref, ref_num, recorded_at FROM dead_refs WHERE session_id = ? ORDER BY ord")
        .all(sessionId) as Record<string, unknown>[];
    return rows.map((r) => ({
        ord: r.ord as number,
        ref: r.ref as string,
        refNum: r.ref_num as number,
        recordedAt: r.recorded_at as number,
    }));
}

export function getRefs(host: StoreHost, sessionId: string): RefRow[] {
    const rows = host.db
        .prepare("SELECT ord, raw_id, ref, ref_num FROM refs WHERE session_id = ? ORDER BY ord")
        .all(sessionId) as Record<string, unknown>[];
    return rows.map((r) => ({
        ord: r.ord as number,
        rawId: r.raw_id as string,
        ref: r.ref as string,
        refNum: (r.ref_num as number | null) ?? null,
    }));
}

export function getCcr(host: StoreHost, sessionId: string): MessageContentStore | null {
    const row = host.db
        .prepare("SELECT ccr_json FROM sessions WHERE session_id = ?")
        .get(sessionId) as { ccr_json: string | null } | undefined;
    if (!row || row.ccr_json === null) return null;
    try {
        const parsed = JSON.parse(row.ccr_json) as MessageContentStore & { ccrSlim?: number };
        // #6785 step 6: slim envelope — the column keeps key→hash only;
        // the bytes come back through the CAS via ccr_entries (same
        // reconstruction as the view leg, one definition in slim.ts).
        // A slim row with an empty ledger degrades to the file path.
        if (parsed.ccrSlim === 1) {
            const entries = getCcrEntries(host, sessionId);
            return hydrateSlimCcrStore(parsed, entries);
        }
        if (parsed && typeof parsed === "object" && parsed.version === 1
            && parsed.byHash && typeof parsed.byHash === "object"
            && parsed.byRef && typeof parsed.byRef === "object") {
            return parsed;
        }
    } catch {
        // fall through: a corrupt mirror degrades to the file path
    }
    return null;
}

export function getCcrEntries(host: StoreHost, sessionId: string): CcrEntryRow[] {
    const rows = host.db
        .prepare("SELECT ord, ccr_key, content_hash, orig_hash FROM ccr_entries WHERE session_id = ? ORDER BY ord")
        .all(sessionId) as Record<string, unknown>[];
    return rows.map((r) => ({
        ord: r.ord as number,
        key: r.ccr_key as string,
        content: getContent(host, r.content_hash as string) ?? "",
        contentHash: r.content_hash as string,
        // #6785 step 6: null (not "") marks pre-step-6 rows — callers
        // degrade to the full envelope / file lane instead of
        // reconstructing an empty original.
        origContent: r.orig_hash === null || r.orig_hash === undefined ? null : getContent(host, r.orig_hash as string) ?? null,
        origHash: r.orig_hash === null || r.orig_hash === undefined ? null : (r.orig_hash as string),
    }));
}
