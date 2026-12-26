import { statSync } from "node:fs";
import { log as loggerLog } from "../logger.js";
import { sha256Hex, type StoreHost } from "./store-types.js";
import { decodeContentBytes, encodeContentBytes, formatDbSize } from "./store-codec.js";

/** #3250: run a PASSIVE wal_checkpoint every N successful ingests. The
 *  built-in autocheckpoint alone cannot guarantee reclamation in a long-lived
 *  process: while a foreign connection holds a read snapshot (dashboard /
 *  export / second lane sharing the directory — #2671 topology) WAL backfill
 *  is blocked at that snapshot and frames pile up. PASSIVE moves committed
 *  frames into the main db WITHOUT touching the WAL file (no floor reclaim
 *  under live peers — the #7156/#7674 discipline) and never blocks the
 *  ingest path; a failed checkpoint is logged and forgotten — the next tick
 *  retries. File-size reclamation is a separate concern: an explicit
 *  journal_size_limit (when configured) or an operator's ?vacuum=full. */
const WAL_CHECKPOINT_EVERY_INGESTS = 20;

/** #4796 follow-up: statement size of the lifecycle-scoped zero-ref sweep
 *  (collectZeroRefIn) — well under SQLite's variable-count limit; a
 *  session's distinct released hashes exceed it only pathologically, and
 *  the loop simply continues with the next chunk. */
const ZERO_REF_SWEEP_CHUNK = 500;

/** Content CAS: insert-if-absent + refcount bump; returns hash. */
export function putContent(host: StoreHost, content: string | Buffer, precomputedHash?: string): string {
    const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    // #3133: planner-produced rows carry the digest from their intern or
    // delta pass — skip the per-message re-hash here (same value: sha256
    // over the same utf8 bytes). Only direct callers without a planner
    // pay the hash at this layer.
    const hash = precomputedHash ?? sha256Hex(bytes);
    const existing = host.db.prepare("SELECT refcount FROM content WHERE hash = ?").get(hash) as
        | { refcount: number }
        | undefined;
    if (existing) {
        host.db.prepare("UPDATE content SET refcount = refcount + 1 WHERE hash = ?").run(hash);
    } else {
        const { algo, stored } = encodeContentBytes(bytes);
        host.db
            .prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, ?, ?)")
            .run(hash, bytes.byteLength, algo, stored);
    }
    return hash;
}

export function releaseContent(host: StoreHost, hash: string | null): void {
    if (!hash) return;
    // #3987 / #4242: delete-on-zero. The old decrement-only update left
    // zero-refcount rows behind (11.32 GB of orphans on a real corpus)
    // because the only sweeps lived in deleteSession()/gc(), which nobody
    // runs on a schedule. Releasing the LAST reference now removes the
    // row in the same statement — orphans cannot structurally accumulate.
    // Re-putContent of the same bytes re-inserts cleanly (putContent is
    // upsert), so no correctness change, only no-leak.
    if (host.state.releaseDecrement === null) {
        host.state.releaseDecrement = host.db.prepare(
            "UPDATE content SET refcount = refcount - 1 WHERE hash = ? AND refcount > 0 RETURNING refcount",
        );
    }
    if (host.state.releaseDelete === null) {
        host.state.releaseDelete = host.db.prepare("DELETE FROM content WHERE hash = ? AND refcount <= 0");
    }
    const decrement = host.state.releaseDecrement;
    const remove = host.state.releaseDelete;
    decrement.all(hash).forEach((row) => {
        if ((row as { refcount: number }).refcount <= 0) {
            remove.run(hash);
        }
    });
}

export function putContentRef(host: StoreHost, hash: string): void {
    const res = host.db
        .prepare(
            "UPDATE content SET refcount = refcount + 1 WHERE hash = ?",
        )
        .run(hash);
    if (res.changes === 0) {
        // A dangling reference would otherwise be an uncounted clone row:
        // every later delete releases a ref nobody took (negative count →
        // delete-on-zero GC sweeps bytes other sessions still reference).
        throw new Error(`putContentRef: content row missing for hash ${hash.slice(0, 16)}… — refusing to fork with an uncounted ref`);
    }
}

export function getContent(host: StoreHost, hash: string): string | null {
    const row = host.db.prepare("SELECT bytes, algo FROM content WHERE hash = ?").get(hash) as
        | { bytes: Buffer | Uint8Array; algo?: string }
        | undefined;
    if (!row) return null;
    return decodeContentBytes(row.bytes, row.algo).toString("utf8");
}

/** #3762: swap {"$media": hash} references back to the CAS bytes. Only
 *  touches content that carries the marker; key order is preserved by
 *  parse/stringify so the result is byte-identical to the pre-split
 *  serialization. A missing CAS row (corruption / manual surgery) falls
 *  back to the split form rather than throwing — visible, not silent. */
export function hydrateMedia(host: StoreHost, content: string, pending?: ReadonlyMap<string, string>): string {
    let out = content;
    if (out.includes("\"$media\"")) {
        try {
            const parsed = JSON.parse(out) as { imageBase64?: unknown };
            const slot = parsed.imageBase64;
            if (slot !== null && typeof slot === "object" && typeof (slot as { $media?: unknown }).$media === "string") {
                const hash = (slot as { $media: string }).$media;
                const bytes = pending?.get(hash) ?? getContent(host, hash);
                if (typeof bytes === "string" && bytes.length > 0) {
                    parsed.imageBase64 = bytes;
                    out = JSON.stringify(parsed);
                }
            }
        } catch {
            // fall through: raw-sidecar pass below still runs
        }
    }
    // #4069: restore data-URL payloads swapped out of raw wire sidecars.
    if (out.includes(";base64,{$media:")) {
        out = out.replace(
            /data:([a-zA-Z0-9.+\/\-]+);base64,\{\$media:([0-9a-f]{64})\}/g,
            (all: string, mime: string, hash: string) => {
                const bytes = pending?.get(hash) ?? getContent(host, hash);
                return typeof bytes === "string" && bytes.length > 0 ? `data:${mime};base64,${bytes}` : all;
            },
        );
    }
    return out;
}

/** #3762 test/ops helper: refcount of the content row holding exactly
 *  these media bytes. */
export function mediaRefCount(host: StoreHost, bytes: string): number {
    const hash = sha256Hex(Buffer.from(bytes, "utf8"));
    const byHash = host.db.prepare("SELECT refcount FROM content WHERE hash = ?").get(hash) as { refcount: number } | undefined;
    if (byHash) return byHash.refcount;
    const rows = host.db.prepare("SELECT refcount, algo, bytes FROM content").all() as { refcount: number; algo?: string; bytes: Buffer | Uint8Array }[];
    for (const r of rows) {
        if (decodeContentBytes(r.bytes, r.algo).toString("utf8") === bytes) return r.refcount;
    }
    return 0;
}

export function getOrphansJson(host: StoreHost, sessionId: string): string | null {
    const row = host.db.prepare("SELECT orphans_json FROM sessions WHERE session_id = ?")
        .get(sessionId) as { orphans_json: string | null } | undefined;
    return row?.orphans_json ?? null;
}

/** #6785 step 7: the orphan journal moved OFF the sessions row — one
 *  row per block in orphan_blocks (immutable content; a refreshed view
 *  for the same id is an UPDATE). Keeps the #4242 merge semantics exactly:
 *  incoming entries win on key collision, entries the live session no
 *  longer carries (trimmed by LazyBlockContents) survive — the table is
 *  only ever INSERT/UPDATE, never DELETE within a session. The legacy
 *  orphans_json column migrates onto the table on first ingest and is
 *  then cleared, so the column stops growing and stops being re-written
 *  on every save. Returns null: the column is deprecated. */
export function applyOrphanBlocks(host: StoreHost, sessionId: string, incomingJson: string | null): null {
    const existing = host.db
        .prepare("SELECT block_id, one_json, full_json FROM orphan_blocks WHERE session_id = ?")
        .all(sessionId) as { block_id: string; one_json: string | null; full_json: string }[];
    const rowMap = new Map(existing.map((r) => [r.block_id, r]));
    const all: Record<string, unknown> = {};
    const col = host.getOrphansJson(sessionId);
    if (col !== null) {
        try {
            const parsed = JSON.parse(col) as Record<string, unknown>;
            if (parsed && typeof parsed === "object") Object.assign(all, parsed);
        } catch { /* corrupt journal → start fresh (the read path skips bad entries too) */ }
    }
    if (incomingJson !== null) {
        try {
            const parsed = JSON.parse(incomingJson) as Record<string, unknown>;
            if (parsed && typeof parsed === "object") Object.assign(all, parsed);
        } catch { /* corrupt incoming → keep existing only */ }
    }
    const upsert = host.db.prepare(
        "INSERT INTO orphan_blocks (session_id, block_id, one_json, full_json) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(session_id, block_id) DO UPDATE SET one_json = excluded.one_json, full_json = excluded.full_json",
    );
    for (const [blockId, view] of Object.entries(all)) {
        const one = (view as { one?: unknown }).one;
        const full = (view as { full?: unknown }).full;
        const oneJson = one === undefined ? null : JSON.stringify(one);
        const fullJson = JSON.stringify(full);
        const row = rowMap.get(blockId);
        if (row && row.one_json === oneJson && row.full_json === fullJson) continue;
        upsert.run(sessionId, blockId, oneJson, fullJson);
    }
    if (col !== null) {
        // Only the legacy migration step writes; steady-state columns are
        // already NULL (PR#6785 review: the unconditional UPDATE made
        // every ingest a sessions-row writer, contradicting the
        // steady-state zero-write design).
        host.db.prepare("UPDATE sessions SET orphans_json = NULL WHERE session_id = ?").run(sessionId);
    }
    return null;
}

function readStateFieldRows(host: StoreHost, sessionId: string): Record<string, string> {
    const rows = host.db
        .prepare("SELECT field, value_json FROM state_fields WHERE session_id = ?")
        .all(sessionId) as { field: string; value_json: string }[];
    const out: Record<string, string> = {};
    for (const r of rows) out[r.field] = r.value_json;
    return out;
}

function setStateFieldCache(host: StoreHost, sessionId: string, val: Record<string, string>): void {
    host.state.stateFieldCache.delete(sessionId);
    host.state.stateFieldCache.set(sessionId, val);
    if (host.state.stateFieldCache.size > 128) {
        const oldest = host.state.stateFieldCache.keys().next();
        if (!oldest.done) host.state.stateFieldCache.delete(oldest.value);
    }
}

/** #6785 step 8: row-backed CompressionState fields — one row per field,
 *  upserted only on change (a steady-state flush writes zero rows) and
 *  a row for a row-backed field that becomes undefined is DROPPED (the
 *  column-merge drop-undefined semantics, bounded ≤ 9). Legacy sessions
 *  with no incoming rows keep their column copy (the read path falls
 *  back to it); rows always win over the column on read. */
export function applyStateFields(host: StoreHost, sessionId: string, fields: Record<string, string>): void {
    const existing = host.state.stateFieldCache.get(sessionId) ?? readStateFieldRows(host, sessionId);
    const upsert = host.db.prepare(
        "INSERT INTO state_fields (session_id, field, value_json) VALUES (?, ?, ?) " +
        "ON CONFLICT(session_id, field) DO UPDATE SET value_json = excluded.value_json",
    );
    for (const field of Object.keys(existing)) {
        if (fields[field] === undefined) {
            host.db.prepare("DELETE FROM state_fields WHERE session_id = ? AND field = ?").run(sessionId, field);
        }
    }
    for (const [field, valueJson] of Object.entries(fields)) {
        if (existing[field] === valueJson) continue;
        upsert.run(sessionId, field, valueJson);
    }
    setStateFieldCache(host, sessionId, { ...fields });
}

/** #6785 step 8: the unbounded CompressionState field rows (null when
 *  the session has none — legacy sessions read from the column). */
export function getStateFields(host: StoreHost, sessionId: string): Record<string, string> | null {
    syncIngestCachesWithDataVersion(host);
    const out = readStateFieldRows(host, sessionId);
    const keys = Object.keys(out);
    if (keys.length === 0) return null;
    setStateFieldCache(host, sessionId, { ...out });
    return out;
}

/** #6785 step 7: the merged orphan journal — orphan_blocks table rows
 *  plus legacy column entries the migration has not reached yet (defence
 *  in depth: after any ingest the column is NULL). null = no orphans
 *  anywhere (callers keep their "null ⇒ skip merge" semantics). */
export function getOrphanViews(host: StoreHost, sessionId: string): Record<string, { one: unknown; full: unknown }> | null {
    const rows = host.db
        .prepare("SELECT block_id, one_json, full_json FROM orphan_blocks WHERE session_id = ?")
        .all(sessionId) as { block_id: string; one_json: string | null; full_json: string }[];
    let out: Record<string, { one: unknown; full: unknown }> | null = null;
    for (const r of rows) {
        if (out === null) out = {};
        out[r.block_id] = { one: r.one_json === null ? null : JSON.parse(r.one_json), full: JSON.parse(r.full_json) };
    }
    const col = host.getOrphansJson(sessionId);
    if (col !== null) {
        try {
            const parsed = JSON.parse(col) as Record<string, { one: unknown; full: unknown }>;
            if (parsed && typeof parsed === "object") {
                for (const [id, view] of Object.entries(parsed)) {
                    if (out === null) out = {};
                    if (out[id] === undefined) out[id] = view;
                }
            }
        } catch { /* corrupt legacy column → the table rows remain */ }
    }
    return out;
}

export function setRetiredCountMemo(host: StoreHost, sessionId: string, sig: string): void {
    host.state.retiredCountMemo.delete(sessionId);
    host.state.retiredCountMemo.set(sessionId, sig);
    if (host.state.retiredCountMemo.size > 128) {
        const oldest = host.state.retiredCountMemo.keys().next();
        if (!oldest.done) host.state.retiredCountMemo.delete(oldest.value);
    }
}

export function syncIngestCachesWithDataVersion(host: StoreHost): void {
    const dvRow = host.db.prepare("PRAGMA data_version").get() as Record<string, unknown> | undefined;
    const dv = dvRow ? Number(Object.values(dvRow)[0]) : null;
    if (dv !== null && Number.isFinite(dv) && dv !== host.state.ingestDataVersion) {
        host.state.stateFieldCache.clear();
        host.state.coldBlobCache.clear();
        if (host.state.hasColdBlobsTable === false) host.state.hasColdBlobsTable = null;
        host.state.refsSyncMemo.clear();
        host.state.retiredCountMemo.clear();
        host.state.ingestDataVersion = dv;
    }
}

function runPeriodicWalCheckpoint(host: StoreHost): void {
    if (!host.db.open) return;
    try {
        // Log the result: operators tuning storage.walJournalSizeLimitBytes
        // need to see whether ticks are actually reclaiming frames.
        const t0 = performance.now();
        const row = host.db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() as { busy: number; log: number; checkpointed: number };
        const ms = Math.round(performance.now() - t0);
        host.state.lastWalTick = { busy: row.busy, log: row.log, checkpointed: row.checkpointed, ms };
        loggerLog(
            "debug",
            `[storage] periodic WAL checkpoint at ingest ${host.state.ingestCount}: busy=${row.busy} log=${row.log} checkpointed=${row.checkpointed} took=${ms}ms`,
        );
    } catch (err) {
        loggerLog("debug", `[storage] periodic WAL checkpoint failed at ingest ${host.state.ingestCount}: ${String(err)}`);
    }
}

export function maybeCheckpointWal(host: StoreHost, defer = false): void {
    host.state.ingestCount += 1;
    if (host.state.ingestCount % WAL_CHECKPOINT_EVERY_INGESTS !== 0) return;
    if (!defer) {
        if (host.state.pendingWalCheckpointTimer !== null) {
            clearTimeout(host.state.pendingWalCheckpointTimer);
            host.state.pendingWalCheckpointTimer = null;
        }
        runPeriodicWalCheckpoint(host);
        return;
    }
    if (host.state.pendingWalCheckpointTimer !== null) return;
    host.state.pendingWalCheckpointTimer = setTimeout(() => {
        host.state.pendingWalCheckpointTimer = null;
        runPeriodicWalCheckpoint(host);
    }, 150);
    host.state.pendingWalCheckpointTimer.unref();
}

/** #5744: read-only WAL forensics for the slow-ingest warn line — current
 * WAL size plus the last periodic checkpoint's (busy, log, checkpointed)
 * triple and duration. A slow save whose window contains a multi-second
 * tick is a checkpoint burst, not per-row statement cost; the two must be
 * told apart from the log alone. Returns null when there is nothing to
 * report (no WAL file). Never throws into the caller. */
export function walDiagnosticsSuffix(host: StoreHost): string | null {
    let walBytes: number;
    try {
        walBytes = statSync(`${host.state.dbPath}-wal`).size;
    } catch {
        return null;
    }
    const tick = host.state.lastWalTick
        ? ` lastCheckpoint=(busy=${host.state.lastWalTick.busy} log=${host.state.lastWalTick.log} checkpointed=${host.state.lastWalTick.checkpointed} took=${host.state.lastWalTick.ms}ms)`
        : "";
    return `, ${formatDbSize(walBytes)} WAL${tick}`;
}

/** #4796 follow-up (PR #4800 review): lifecycle-scoped zero-ref
 *  collection. deleteSession/archiveSession/deleteCheckpoint used to
 *  finish with a full-table `DELETE ... WHERE refcount <= 0` — on a
 *  bloated store that re-created the exact pathology of the old gc
 *  sweep (one giant commit inside the lifecycle transaction: unbounded
 *  WAL growth, long write-lock hold) while adding nothing these ops
 *  need: every hash they release already went through releaseContent's
 *  delete-on-zero. This collects only within the operation's own
 *  released-hash set — bounded work, same-transaction atomicity kept —
 *  which also catches a pre-existing orphan row the op happens to
 *  touch. Orphans from other sources stay for gc(). */
export function collectZeroRefIn(host: StoreHost, hashes: Iterable<string>): number {
    const list = [...new Set(hashes)];
    let deleted = 0;
    for (let i = 0; i < list.length; i += ZERO_REF_SWEEP_CHUNK) {
        const chunk = list.slice(i, i + ZERO_REF_SWEEP_CHUNK);
        const ph = chunk.map(() => "?").join(", ");
        deleted += Number(host.db.prepare(`DELETE FROM content WHERE refcount <= 0 AND hash IN (${ph})`).run(...chunk).changes);
    }
    return deleted;
}
