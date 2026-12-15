import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { log as loggerLog } from "../logger.js";
import { identityOfStoredContent } from "./identity.js";
import { ARCHIVE_LOG_NAME, BLOCK_ARCHIVE_LOG_NAME, type SessionRow, type StoreHost } from "./store-types.js";
import { decodeContentBytes, rewriteArchiveLog } from "./store-codec.js";
import { applyOrphanBlocks, collectZeroRefIn, getContent, putContent, releaseContent } from "./store-cas.js";
import { applyColdBlobs, deleteColdBlobsForSession, splitMetadataJson } from "./cold-blobs.js";
import { getSessionRow } from "./store-reads.js";

/** #3841 reap journal: targeted update for the orphan shape (#2695 reap —
 *  state.blocks loses the entry, blockContents keeps the text). The full
 *  ingest skips orphan-shaped records (envelope-served, owner-pinned
 *  semantics: imports 0, never gutted into the index), which used to
 *  leave the REAPED block rows in the table — a restart's viewFor rebuild
 *  resurrected them and the next save polluted the envelope. Instead:
 *  drop exactly the reaped rows (releasing their content refs,
 *  deleteSession discipline) and journal the orphan contents into
 *  sessions.orphans_json so loadLegacyView can rebuild blockContents
 *  without resurrecting state.blocks. Idempotent; unknown ids no-op. */
export function reapBlocks(
    host: StoreHost,
    sessionId: string,
    reapedIds: Set<string>,
    orphanContents: Map<string, { one: unknown; full: unknown }>,
): void {
    if (reapedIds.size === 0 && orphanContents.size === 0) return;
    host.db.transaction(() => {
        for (const blockId of reapedIds) {
            const row = host.db
                .prepare("SELECT summary_hash, one_hash FROM blocks WHERE session_id = ? AND block_id = ?")
                .get(sessionId, blockId) as { summary_hash: string; one_hash: string | null } | undefined;
            if (!row) continue;
            host.db.prepare("DELETE FROM blocks WHERE session_id = ? AND block_id = ?").run(sessionId, blockId);
            releaseContent(host, row.summary_hash);
            if (row.one_hash !== null) releaseContent(host, row.one_hash);
        }
        // #6785 step 7: the reaped-block journal lives in orphan_blocks
        // now (same merge semantics the column had — incoming entries win
        // on key collision, trimmed entries survive).
        applyOrphanBlocks(host, sessionId, orphanContents.size > 0 ? JSON.stringify(Object.fromEntries(orphanContents)) : null);
    });
    host.state.webSummaryCache.delete(sessionId);
}

/** Deletes one session and releases every CAS refcount it holds
 *  (GC parity with the legacy path's file removal). Rows that other
 *  sessions also reference survive via their own refcounts. Checkpoints
 *  of the session: PINNED ones survive (their state blob keeps its
 *  refcount — replica GC protection, #2671 Phase 2); unpinned ones are
 *  swept here together with the session. */
export function deleteSession(host: StoreHost, sessionId: string): void {
    host.db.transaction(() => {
        const refs: string[] = [];
        for (const m of host.db
            .prepare("SELECT content_hash FROM messages WHERE session_id = ?")
            .all(sessionId) as { content_hash: string }[]) refs.push(m.content_hash);
        // #3762: media mappings ride the message sweep — one release per
        // mapping row, then the rows go.
        for (const mm of host.db
            .prepare("SELECT media_hash FROM message_media WHERE session_id = ?")
            .all(sessionId) as { media_hash: string }[]) refs.push(mm.media_hash);
        for (const b of host.db
            .prepare("SELECT summary_hash, one_hash FROM blocks WHERE session_id = ?")
            .all(sessionId) as { summary_hash: string; one_hash: string | null }[]) {
            refs.push(b.summary_hash);
            if (b.one_hash !== null) refs.push(b.one_hash);
        }
        for (const e of host.db
            .prepare("SELECT content_hash, orig_hash FROM ccr_entries WHERE session_id = ?")
            .all(sessionId) as { content_hash: string; orig_hash: string | null }[]) {
            refs.push(e.content_hash);
            if (e.orig_hash !== null) refs.push(e.orig_hash);
        }
        // Checkpoints: pinned replicas keep their rows + CAS refcounts; the
        // rest die with the session.
        for (const cp of host.db
            .prepare("SELECT cp_id, state_hash FROM checkpoints WHERE session_id = ? AND pinned = 0")
            .all(sessionId) as { cp_id: string; state_hash: string }[]) {
            host.db.prepare("DELETE FROM checkpoints WHERE cp_id = ?").run(cp.cp_id);
            refs.push(cp.state_hash);
        }
        host.db.prepare("DELETE FROM messages WHERE session_id = ?").run(sessionId);
        host.db.prepare("DELETE FROM message_media WHERE session_id = ?").run(sessionId);
        host.db.prepare("DELETE FROM blocks WHERE session_id = ?").run(sessionId);
        host.db.prepare("DELETE FROM orphan_blocks WHERE session_id = ?").run(sessionId);
        host.db.prepare("DELETE FROM state_fields WHERE session_id = ?").run(sessionId);
        deleteColdBlobsForSession(host, sessionId);
        host.state.stateFieldCache.delete(sessionId);
        host.state.refsSyncMemo.delete(sessionId);
        host.state.retiredCountMemo.delete(sessionId);
        host.db.prepare("DELETE FROM dead_refs WHERE session_id = ?").run(sessionId);
        host.db.prepare("DELETE FROM refs WHERE session_id = ?").run(sessionId);
        host.db.prepare("DELETE FROM ccr_entries WHERE session_id = ?").run(sessionId);
        host.db.prepare("DELETE FROM conversations WHERE session_id = ?").run(sessionId);
        if (host.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'l1_world'").get()) {
            host.db.prepare("DELETE FROM l1_world WHERE ledger_id = ?").run(sessionId);
        }
        host.db.prepare("DELETE FROM session_ext WHERE session_id = ?").run(sessionId);
        host.db.prepare("DELETE FROM sessions WHERE session_id = ?").run(sessionId);
        for (const hash of refs) releaseContent(host, hash);
        // #4796 follow-up: scoped collection over this session's own
        // released hashes (see collectZeroRefIn) — never the whole table.
        collectZeroRefIn(host, refs);
    });
    host.state.webSummaryCache.delete(sessionId);
}

export function clearConflictEventsInDb(
    host: StoreHost,
    sessionId?: string,
): { events: number; sessions: number; found: boolean; clearedById: Record<string, number> } {
    const rows = sessionId !== undefined
        ? (host.db.prepare("SELECT session_id, metadata_json FROM sessions WHERE session_id = ?").all(sessionId) as Array<{ session_id: string; metadata_json: string }>)
        : (host.db.prepare(`SELECT session_id, metadata_json FROM sessions WHERE metadata_json LIKE '%"conflictEvents"%'`).all() as Array<{ session_id: string; metadata_json: string }>);
    const found = sessionId !== undefined ? rows.length > 0 : true;
    const updates: Array<{ sessionId: string; metadataJson: string; clearedEvents: number }> = [];
    const clearedById: Record<string, number> = {};
    let events = 0;
    for (const r of rows) {
        let meta: Record<string, unknown>;
        try {
            const parsed: unknown = JSON.parse(r.metadata_json);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
            meta = parsed as Record<string, unknown>;
        } catch {
            continue;
        }
        const raw = meta.conflictEvents;
        if (!Array.isArray(raw) || raw.length === 0) continue;
        delete meta.conflictEvents;
        updates.push({
            sessionId: r.session_id,
            metadataJson: JSON.stringify(meta),
            clearedEvents: raw.length,
        });
        clearedById[r.session_id] = raw.length;
        events += raw.length;
    }
    if (updates.length > 0) {
        const stmt = host.db.prepare("UPDATE sessions SET metadata_json = ? WHERE session_id = ?");
        host.db.transaction(() => {
            for (const u of updates) stmt.run(u.metadataJson, u.sessionId);
        });
        for (const u of updates) {
            host.state.webSummaryCache.delete(u.sessionId);
            host.state.stateFieldCache.delete(u.sessionId);
        }
    }
    return { events, sessions: updates.length, found, clearedById };
}

/** #3901/#3463: archive one session. The full row bodies (messages,
 *  blocks, refs, dead refs, ccr, session_ext, unpinned checkpoints) are
 *  exported verbatim — content bodies included — as ONE JSON line
 *  appended to `<archiveDir>/archive.jsonl` (the single append-only log;
 *  a crash mid-append leaves at most one truncated line which the
 *  restore reader skips), then swept with the deleteSession refcount
 *  discipline. Unlike deleteSession the sessions row survives as a
 *  tombstone (status 'archived', label intact — the web list keeps
 *  showing it) and the conversations identity binding survives (identity
 *  is forever; a restore must land on the same session id). Pinned
 *  checkpoints keep their rows + refs. Idempotent: an already-archived
 *  session is a no-op returning the log path. */
export function archiveSession(
    host: StoreHost,
    sessionId: string,
    opts: { archiveDir: string },
): { ok: boolean; exportPath?: string; reason?: string; contentRowsDeleted?: number } {
    const row = getSessionRow(host, sessionId);
    if (!row) return { ok: false, reason: "not-found" };
    // #3901 review: sessions are small and numerous — a per-session file
    // per archive would spray tiny files across the archive dir. One
    // append-only JSONL holds every archived session, one line each.
    const exportPath = join(opts.archiveDir, ARCHIVE_LOG_NAME);
    if (row.status === "archived") return { ok: true, exportPath };
    // --- read everything the session owns (before any mutation) ---
    // #4665: carry the v8 row state (identity JOIN key + historian
    // tombstone) across archive/restore — dropping them made restored
    // rows re-mint on the next full ingest and resurrect retired rows.
    // #4313: ts rides along so restored rows keep their wall-clock stamps.
    const messages = (host.db.prepare("SELECT seq, msg_id, ref, ref_num, role, kind, content_hash, identity, retired_at, ts FROM messages WHERE session_id = ? ORDER BY seq").all(sessionId) as Record<string, unknown>[]);
    const mediaMaps = (host.db.prepare("SELECT seq, media_hash FROM message_media WHERE session_id = ?").all(sessionId) as Record<string, unknown>[]);
    const blocks = (host.db.prepare("SELECT block_id, ord, start_seq, end_seq, start_ref, end_ref, tier, summary_hash, one_hash, supersedes_block_id, active, created_at, covered_hash, payload_json FROM blocks WHERE session_id = ? ORDER BY ord").all(sessionId) as Record<string, unknown>[]);
    const refsRows = (host.db.prepare("SELECT ord, raw_id, ref, ref_num FROM refs WHERE session_id = ? ORDER BY ord").all(sessionId) as Record<string, unknown>[]);
    const deadRefs = (host.db.prepare("SELECT ord, ref, ref_num, recorded_at FROM dead_refs WHERE session_id = ? ORDER BY ord").all(sessionId) as Record<string, unknown>[]);
    const ccr = (host.db.prepare("SELECT ord, ccr_key, content_hash, orig_hash FROM ccr_entries WHERE session_id = ? ORDER BY ord").all(sessionId) as Record<string, unknown>[]);
    const ext = (host.db.prepare("SELECT key, value_json, updated_at FROM session_ext WHERE session_id = ?").all(sessionId) as Record<string, unknown>[]);
    const checkpoints = (host.db.prepare("SELECT cp_id, seq_at, block_set_hash, kind, created_at, pinned, label, state_hash FROM checkpoints WHERE session_id = ?").all(sessionId) as Record<string, unknown>[]);
    // #6785 step 7: the reaped-block journal rides the archive too.
    const orphans = (host.db.prepare("SELECT block_id, one_json, full_json FROM orphan_blocks WHERE session_id = ?").all(sessionId) as Record<string, unknown>[]);
    const stateFields = (host.db.prepare("SELECT field, value_json FROM state_fields WHERE session_id = ?").all(sessionId) as Record<string, unknown>[]);
    // --- collect the distinct CAS bodies referenced by those rows ---
    const wanted = new Set<string>();
    for (const m of messages) wanted.add(m.content_hash as string);
    for (const mm of mediaMaps) wanted.add(mm.media_hash as string);
    for (const b of blocks) { wanted.add(b.summary_hash as string); if (b.one_hash !== null && b.one_hash !== undefined) wanted.add(b.one_hash as string); }
    for (const e of ccr) { wanted.add(e.content_hash as string); if (e.orig_hash !== null && e.orig_hash !== undefined) wanted.add(e.orig_hash as string); }
    for (const cp of checkpoints) if (cp.pinned === 0) wanted.add(cp.state_hash as string);
    const content: Record<string, string> = {};
    for (const hash of wanted) {
        const c = host.db.prepare("SELECT bytes, algo FROM content WHERE hash = ?").get(hash) as { bytes: Buffer | Uint8Array; algo?: string } | undefined;
        if (c) content[hash as string] = decodeContentBytes(c.bytes, c.algo).toString("utf8");
    }
    mkdirSync(opts.archiveDir, { recursive: true });
    // One JSONL line per archived session: append-only (cheap, crash =
    // at worst one truncated line which the reader skips), restore
    // rewrites the file without the restored session's lines.
    // Serialized here, appended as the LAST step inside the sweep
    // transaction below: a sweep that cannot start or fails midway
    // (write lock held by another process, constraint error) must not
    // leave a line behind for a session that is still active — that
    // stale line would shadow the next successful archive on restore,
    // and every failed attempt would add another full copy. The line
    // still reaches the log before COMMIT, so a committed sweep always
    // has its export.
    const archiveLine = JSON.stringify({ version: 1, sessionId, archivedAt: Date.now(), session: row, content, messages, mediaMaps, blocks, refs: refsRows, deadRefs, ccrEntries: ccr, sessionExt: ext, checkpoints, orphanBlocks: orphans, stateFields }) + "\n";
    // --- sweep the row bodies (refcount discipline; pinned checkpoints survive) ---
    let contentRowsDeleted = 0;
    host.db.transaction(() => {
        const rel: string[] = [];
        for (const m of messages) rel.push(m.content_hash as string);
        for (const mm of mediaMaps) rel.push(mm.media_hash as string);
        for (const b of blocks) { rel.push(b.summary_hash as string); if (b.one_hash !== null && b.one_hash !== undefined) rel.push(b.one_hash as string); }
        for (const e of ccr) { rel.push(e.content_hash as string); if (e.orig_hash !== null && e.orig_hash !== undefined) rel.push(e.orig_hash as string); }
        for (const cp of checkpoints) if (cp.pinned === 0) { rel.push(cp.state_hash as string); host.db.prepare("DELETE FROM checkpoints WHERE cp_id = ?").run(cp.cp_id); }
        host.db.prepare("DELETE FROM messages WHERE session_id = ?").run(sessionId);
        host.db.prepare("DELETE FROM message_media WHERE session_id = ?").run(sessionId);
        host.db.prepare("DELETE FROM blocks WHERE session_id = ?").run(sessionId);
        host.db.prepare("DELETE FROM orphan_blocks WHERE session_id = ?").run(sessionId);
        host.db.prepare("DELETE FROM state_fields WHERE session_id = ?").run(sessionId);
        deleteColdBlobsForSession(host, sessionId);
        host.state.stateFieldCache.delete(sessionId);
        host.state.refsSyncMemo.delete(sessionId);
        host.state.retiredCountMemo.delete(sessionId);
        host.db.prepare("DELETE FROM dead_refs WHERE session_id = ?").run(sessionId);
        host.db.prepare("DELETE FROM refs WHERE session_id = ?").run(sessionId);
        host.db.prepare("DELETE FROM ccr_entries WHERE session_id = ?").run(sessionId);
        host.db.prepare("DELETE FROM session_ext WHERE session_id = ?").run(sessionId);
        // Ensure archived tombstone row keeps only compact hot metadata.
        const archivedHot = splitMetadataJson(row.metadataJson).hotMetadataJson;
        host.db.prepare("UPDATE sessions SET status = 'archived', metadata_json = ? WHERE session_id = ?").run(archivedHot, sessionId);
        for (const hash of rel) releaseContent(host, hash);
        // #4796 follow-up: scoped collection (see collectZeroRefIn) —
        // the reported count is what THIS archive collected.
        contentRowsDeleted = collectZeroRefIn(host, rel);
        appendFileSync(exportPath, archiveLine);
    });
    host.state.webSummaryCache.delete(sessionId);
    loggerLog("info", `[#3901] archived ${sessionId} → ${exportPath} (${contentRowsDeleted} content rows collected)`);
    return { ok: true, exportPath, contentRowsDeleted };
}

function clearResidualSessionRowsForRestore(host: StoreHost, sessionId: string): void {
    const rel: string[] = [];
    for (const m of host.db.prepare("SELECT content_hash FROM messages WHERE session_id = ?").all(sessionId) as { content_hash: string }[]) {
        rel.push(m.content_hash);
    }
    for (const mm of host.db.prepare("SELECT media_hash FROM message_media WHERE session_id = ?").all(sessionId) as { media_hash: string }[]) {
        rel.push(mm.media_hash);
    }
    for (const b of host.db.prepare("SELECT summary_hash, one_hash FROM blocks WHERE session_id = ?").all(sessionId) as { summary_hash: string; one_hash: string | null }[]) {
        rel.push(b.summary_hash);
        if (b.one_hash !== null) rel.push(b.one_hash);
    }
    for (const e of host.db.prepare("SELECT content_hash, orig_hash FROM ccr_entries WHERE session_id = ?").all(sessionId) as { content_hash: string; orig_hash: string | null }[]) {
        rel.push(e.content_hash);
        if (e.orig_hash !== null) rel.push(e.orig_hash);
    }
    for (const cp of host.db.prepare("SELECT cp_id, state_hash FROM checkpoints WHERE session_id = ? AND pinned = 0").all(sessionId) as { cp_id: string; state_hash: string }[]) {
        host.db.prepare("DELETE FROM checkpoints WHERE cp_id = ?").run(cp.cp_id);
        rel.push(cp.state_hash);
    }
    host.db.prepare("DELETE FROM messages WHERE session_id = ?").run(sessionId);
    host.db.prepare("DELETE FROM message_media WHERE session_id = ?").run(sessionId);
    host.db.prepare("DELETE FROM blocks WHERE session_id = ?").run(sessionId);
    host.db.prepare("DELETE FROM orphan_blocks WHERE session_id = ?").run(sessionId);
    host.db.prepare("DELETE FROM state_fields WHERE session_id = ?").run(sessionId);
    deleteColdBlobsForSession(host, sessionId);
    host.state.stateFieldCache.delete(sessionId);
    host.state.refsSyncMemo.delete(sessionId);
    host.state.retiredCountMemo.delete(sessionId);
    host.db.prepare("DELETE FROM dead_refs WHERE session_id = ?").run(sessionId);
    host.db.prepare("DELETE FROM refs WHERE session_id = ?").run(sessionId);
    host.db.prepare("DELETE FROM ccr_entries WHERE session_id = ?").run(sessionId);
    host.db.prepare("DELETE FROM session_ext WHERE session_id = ?").run(sessionId);
    for (const hash of rel) releaseContent(host, hash);
    if (rel.length > 0) collectZeroRefIn(host, rel);
}

/** #3901/#3463: byte-exact restore from an archive export. Re-puts the
 *  content bodies (same sha256 → same hashes), re-inserts every row,
 *  flips the tombstone back to 'active'. The conversations binding
 *  re-claims ON CONFLICT DO NOTHING (first claimant wins; the binding
 *  never left, so this is normally a no-op). */
export function restoreArchived(
    host: StoreHost,
    sessionId: string,
    opts: { archiveDir: string },
): { ok: boolean; reason?: string } {
    const exportPath = join(opts.archiveDir, ARCHIVE_LOG_NAME);
    if (!existsSync(exportPath)) return { ok: false, reason: "export-missing" };
    let dump: {
        session: SessionRow | null;
        content: Record<string, string>;
        messages: Record<string, unknown>[];
        blocks: Record<string, unknown>[];
        refs: Record<string, unknown>[];
        deadRefs: Record<string, unknown>[];
        ccrEntries: Record<string, unknown>[];
        sessionExt: Record<string, unknown>[];
        checkpoints: Record<string, unknown>[];
        orphanBlocks?: Record<string, unknown>[];
        stateFields?: Record<string, unknown>[];
    };
    // Scan the JSONL for the session's NEWEST line (#6317: a pre-fix
    // failed archive can leave stale lines behind; a later successful
    // archive appends the newest dump). Skip malformed/truncated
    // trailing lines — an archive append interrupted by a crash must not
    // block restoring OTHER sessions). Newest first: when the log holds
    // more than one line for this session (an archive whose sweep never
    // committed, then a later successful one), the last line appended is
    // the state the session was actually archived in.
    let lineNo = -1;
    let matchCount = 0;
    let rawLines: string[] = [];
    try {
        rawLines = readFileSync(exportPath, "utf8").split("\n");
        for (let i = rawLines.length - 1; i >= 0; i--) {
            if (!rawLines[i].trim()) continue;
            let candidate: unknown;
            try {
                candidate = JSON.parse(rawLines[i]) as unknown;
            } catch {
                continue;
            }
            // #6317: count ALL entries for this session. The reverse scan
            // meets the NEWEST line first — keep that; a plain
            // `lineNo = i` without break would end on the OLDEST.
            if (candidate && typeof candidate === "object" && "sessionId" in candidate && candidate.sessionId === sessionId) { if (lineNo === -1) lineNo = i; matchCount += 1; }
        }
    } catch {
        return { ok: false, reason: "export-corrupt" };
    }
    if (lineNo === -1) return { ok: false, reason: "export-missing" };
    try {
        dump = JSON.parse(rawLines[lineNo]) as typeof dump;
    } catch {
        return { ok: false, reason: "export-corrupt" };
    }
    if (!dump.session || dump.session.sessionId !== sessionId) return { ok: false, reason: "export-mismatch" };
    if (matchCount > 1) {
        loggerLog("warn", `[#6317] archive log contained ${matchCount} entries for session ${sessionId}; restoring the newest entry and removing all entries`);
    }
    const sess: NonNullable<typeof dump.session> = dump.session;
    host.db.transaction(() => {
        // Clear any residual child rows (e.g. if an archived tombstone was
        // previously reopened into a partial session) while leaving pinned
        // checkpoints intact, preventing PK collisions and refcount leaks.
        clearResidualSessionRowsForRestore(host, sessionId);
        const references = new Map<string, number>();
        const addRef = (hash: unknown): void => {
            if (typeof hash === "string") references.set(hash, (references.get(hash) ?? 0) + 1);
        };
        for (const m of dump.messages) addRef(m.content_hash);
        for (const mm of (dump as { mediaMaps?: Record<string, unknown>[] }).mediaMaps ?? []) addRef(mm.media_hash);
        for (const b of dump.blocks) {
            if (host.db.prepare("SELECT 1 FROM blocks WHERE session_id = ? AND block_id = ?").get(sessionId, b.block_id)) continue;
            addRef(b.summary_hash);
            addRef(b.one_hash);
        }
        for (const e of dump.ccrEntries) {
            addRef(e.content_hash);
            const eh = (e as { orig_hash?: unknown }).orig_hash;
            if (typeof eh === "string") addRef(eh);
        }
        for (const cp of dump.checkpoints) {
            if (!host.getCheckpoint(cp.cp_id as string)) addRef(cp.state_hash);
        }
        for (const [hash, count] of references) {
            const body = dump.content[hash] ?? getContent(host, hash);
            if (body === null || body === undefined) throw new Error(`archive content missing: ${hash}`);
            putContent(host, body, hash);
            if (count > 1) host.db.prepare("UPDATE content SET refcount = refcount + ? WHERE hash = ?").run(count - 1, hash);
        }
        const insMsg = host.db.prepare("INSERT INTO messages (session_id, seq, msg_id, ref, ref_num, role, kind, content_hash, identity, retired_at, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
        for (const m of dump.messages) {
            // #4665: pre-fix dumps lack both fields — recompute identity
            // from the CAS body (same formula as the v8 migration
            // backfill); retire state is unrecoverable there → live.
            // #4313: ts passes through when present (NULL on older dumps).
            const stored = typeof m.content_hash === "string" ? dump.content[m.content_hash] : undefined;
            const identity = typeof m.identity === "string" && m.identity !== "" ? m.identity : stored !== undefined ? identityOfStoredContent(stored) : "";
            insMsg.run(sessionId, m.seq, m.msg_id, m.ref ?? null, m.ref_num ?? null, m.role, m.kind ?? "message", m.content_hash, identity, typeof m.retired_at === "number" ? m.retired_at : null, typeof m.ts === "number" ? m.ts : null);
        }
        const insMedia = host.db.prepare("INSERT OR IGNORE INTO message_media (session_id, seq, media_hash) VALUES (?, ?, ?)");
        for (const mm of (dump as { mediaMaps?: Record<string, unknown>[] }).mediaMaps ?? []) insMedia.run(sessionId, mm.seq, mm.media_hash);
        const insBlock = host.db.prepare(`INSERT INTO blocks (block_id, session_id, ord, start_seq, end_seq, start_ref, end_ref, tier, summary_hash, one_hash, supersedes_block_id, active, created_at, covered_hash, payload_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session_id, block_id) DO NOTHING`);
        for (const b of dump.blocks) insBlock.run(b.block_id, sessionId, b.ord, b.start_seq, b.end_seq, b.start_ref ?? null, b.end_ref ?? null, b.tier, b.summary_hash, b.one_hash ?? null, b.supersedes_block_id ?? null, b.active, b.created_at, b.covered_hash, b.payload_json);
        const insRef = host.db.prepare("INSERT INTO refs (session_id, ord, raw_id, ref, ref_num) VALUES (?, ?, ?, ?, ?)");
        for (const r of dump.refs) insRef.run(sessionId, r.ord, r.raw_id, r.ref, r.ref_num ?? null);
        const insDead = host.db.prepare("INSERT INTO dead_refs (session_id, ord, ref, ref_num, recorded_at) VALUES (?, ?, ?, ?, ?)");
        for (const d of dump.deadRefs) insDead.run(sessionId, d.ord, d.ref, d.ref_num, d.recorded_at);
        const insCcr = host.db.prepare("INSERT INTO ccr_entries (session_id, ord, ccr_key, content_hash, orig_hash) VALUES (?, ?, ?, ?, ?)");
        for (const e of dump.ccrEntries) insCcr.run(sessionId, e.ord, e.ccr_key, e.content_hash, typeof (e as { orig_hash?: unknown }).orig_hash === "string" ? (e as { orig_hash: string }).orig_hash : null);
        const insExt = host.db.prepare("INSERT INTO session_ext (session_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)");
        for (const x of dump.sessionExt) {
            insExt.run(sessionId, x.key, x.value_json, typeof x.updated_at === "number" && Number.isFinite(x.updated_at) ? x.updated_at : Date.now());
        }
        const insCp = host.db.prepare("INSERT INTO checkpoints (cp_id, session_id, seq_at, block_set_hash, kind, created_at, pinned, label, state_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(cp_id) DO NOTHING");
        for (const cp of dump.checkpoints) insCp.run(cp.cp_id, sessionId, cp.seq_at, cp.block_set_hash, cp.kind, cp.created_at, cp.pinned, cp.label ?? null, cp.state_hash);
        // #6785 step 7: the journal round-trips through the archive.
        const insOrphan = host.db.prepare("INSERT INTO orphan_blocks (session_id, block_id, one_json, full_json) VALUES (?, ?, ?, ?) ON CONFLICT(session_id, block_id) DO NOTHING");
        for (const o of dump.orphanBlocks ?? []) insOrphan.run(sessionId, o.block_id, o.one_json ?? null, o.full_json);
        const insStateField = host.db.prepare("INSERT INTO state_fields (session_id, field, value_json) VALUES (?, ?, ?) ON CONFLICT(session_id, field) DO NOTHING");
        for (const f of dump.stateFields ?? []) insStateField.run(sessionId, f.field, f.value_json);
        const nowMs = Date.now();
        const restoredMetaSplit = splitMetadataJson(sess.metadataJson ?? "{}");
        const sessRes = host.db
            .prepare(
                `INSERT INTO sessions (session_id, parent_session_id, fork_point_seq, fork_egress_watermark, protocol, label, title, host_title, namespace, origin,
                    status, created_at, updated_at, next_block_id, next_run_id,
                    meta_json, stats_json, metadata_json, kstate_json, tail_json, ccr_json, last_ingested_seq, orphans_json)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(session_id) DO UPDATE SET
                    parent_session_id = excluded.parent_session_id,
                    fork_point_seq = excluded.fork_point_seq,
                    fork_egress_watermark = excluded.fork_egress_watermark,
                    protocol = excluded.protocol,
                    label = excluded.label,
                    title = excluded.title,
                    host_title = excluded.host_title,
                    namespace = excluded.namespace,
                    origin = excluded.origin,
                    status = 'active',
                    created_at = excluded.created_at,
                    updated_at = excluded.updated_at,
                    next_block_id = excluded.next_block_id,
                    next_run_id = excluded.next_run_id,
                    meta_json = excluded.meta_json,
                    stats_json = excluded.stats_json,
                    metadata_json = excluded.metadata_json,
                    kstate_json = excluded.kstate_json,
                    tail_json = excluded.tail_json,
                    ccr_json = excluded.ccr_json,
                    last_ingested_seq = excluded.last_ingested_seq,
                    orphans_json = excluded.orphans_json`,
            )
            .run(
                sessionId,
                sess.parentSessionId ?? null,
                sess.forkPointSeq ?? null,
                sess.forkEgressWatermark ?? null,
                sess.protocol ?? null,
                sess.label ?? null,
                sess.title ?? null,
                sess.hostTitle ?? null,
                sess.namespace ?? "proxy",
                sess.origin ?? null,
                sess.createdAt ?? nowMs,
                sess.updatedAt ?? nowMs,
                sess.nextBlockId ?? 1,
                sess.nextRunId ?? 1,
                sess.metaJson ?? "{}",
                sess.statsJson ?? "{}",
                restoredMetaSplit.hotMetadataJson,
                sess.kstateJson ?? "{}",
                sess.tailJson ?? "{}",
                sess.ccrJson ?? null,
                sess.lastIngestedSeq ?? null,
                sess.orphansJson ?? null,
            );
        if (sessRes.changes < 1) {
            throw new Error(`restore failed to upsert session row for ${sessionId}`);
        }
        applyColdBlobs(host, sessionId, restoredMetaSplit.coldBlobs, sess.updatedAt ?? nowMs);
        host.db
            .prepare(
                "INSERT INTO conversations (namespace, conversation_id, session_id, claimed_at) VALUES (?, ?, ?, ?) " +
                    "ON CONFLICT(namespace, conversation_id) DO NOTHING",
            )
            .run(sess.namespace ?? "proxy", sessionId, sessionId, sess.updatedAt ?? nowMs);
    });
    // Drop the restored session's line(s) from the JSONL. #6317: a
    // pre-fix failed archive can leave more than one line; restore now
    // already used the newest match and removes all matches, warning when
    // stale lines were present so the loss pattern is diagnosable.
    const kept: string[] = [];
    let ownLines = 0;
    for (const l of rawLines) {
        if (!l.trim()) continue;
        try {
            const head = JSON.parse(l) as { sessionId?: string };
            if (head.sessionId === sessionId) {
                if (++ownLines === 2) loggerLog("warn", `[storage] archive log holds more than one line for session ${sessionId}: the newest was restored, older ones are dropped`);
                continue;
            }
        } catch { continue; }
        kept.push(l);
    }
    rewriteArchiveLog(exportPath, kept.length > 0 ? kept.join("\n") + "\n" : "");
    host.state.webSummaryCache.delete(sessionId);
    host.state.stateFieldCache.delete(sessionId);
    host.state.coldBlobCache.delete(sessionId);
    host.state.refsSyncMemo.delete(sessionId);
    host.state.retiredCountMemo.delete(sessionId);
    loggerLog("info", `[#3901] restored archived session ${sessionId} from ${exportPath} (line removed from the archive log)`);
    return { ok: true };
}

/** #5312: full historical transcript ids for a session — live AND retired
 *  rows. Unlike messageIdRows (live-only, render-lane) this returns every
 *  message identity ever ingested, the conservative basis for judging
 *  whether a fold block's covered ids ever belonged to THIS session. A
 *  legitimate fold's covered rows always persist here (retire-don't-delete,
 *  #4390), so only a genuinely foreign block reads zero intersection. */
export function allMessageIds(host: StoreHost, sessionId: string): string[] {
    const rows = host.db.prepare("SELECT msg_id FROM messages WHERE session_id = ?").all(sessionId) as Record<string, unknown>[];
    return rows.map((r) => r.msg_id as string);
}

/** #5312: reversibly archive ONE fold block out of a session's live set.
 *  Block-granularity mirror of archiveSession: capture the row verbatim
 *  plus its CAS bodies into `<archiveDir>/block-archive.jsonl` BEFORE
 *  releasing refs, so restoreBlock re-puts them byte-exact (same sha256 →
 *  same hashes). Unlike reapBlocks (orphan-gc) this is REVERSIBLE — content
 *  is preserved, not journaled-lossy. Idempotent: an already-absent block
 *  no-ops with reason 'not-found'. */
export function archiveBlock(
    host: StoreHost,
    sessionId: string,
    blockId: string,
    opts: { archiveDir: string },
): { ok: boolean; exportPath?: string; reason?: string; contentRowsDeleted?: number } {
    const row = host.db.prepare(
        "SELECT block_id, ord, start_seq, end_seq, start_ref, end_ref, tier, summary_hash, one_hash, supersedes_block_id, active, created_at, covered_hash, payload_json FROM blocks WHERE session_id = ? AND block_id = ?",
    ).get(sessionId, blockId) as Record<string, unknown> | undefined;
    if (!row) return { ok: false, reason: "not-found" };
    const exportPath = join(opts.archiveDir, BLOCK_ARCHIVE_LOG_NAME);
    const wanted: string[] = [row.summary_hash as string];
    if (row.one_hash !== null && row.one_hash !== undefined) wanted.push(row.one_hash as string);
    const content: Record<string, string> = {};
    for (const hash of wanted) {
        const c = host.db.prepare("SELECT bytes, algo FROM content WHERE hash = ?").get(hash) as { bytes: Buffer | Uint8Array; algo?: string } | undefined;
        if (c) content[hash] = decodeContentBytes(c.bytes, c.algo).toString("utf8");
    }
    mkdirSync(opts.archiveDir, { recursive: true });
    const archiveLine = JSON.stringify({ version: 1, sessionId, blockId, archivedAt: Date.now(), block: row, content }) + "\n";
    let contentRowsDeleted = 0;
    host.db.transaction(() => {
        host.db.prepare("DELETE FROM blocks WHERE session_id = ? AND block_id = ?").run(sessionId, blockId);
        const released: string[] = [row.summary_hash as string];
        releaseContent(host, row.summary_hash as string);
        if (row.one_hash !== null && row.one_hash !== undefined) {
            released.push(row.one_hash as string);
            releaseContent(host, row.one_hash as string);
        }
        contentRowsDeleted = collectZeroRefIn(host, released);
        // Publish only after the sweep, while append failures can still roll it back.
        appendFileSync(exportPath, archiveLine);
    });
    host.state.webSummaryCache.delete(sessionId);
    loggerLog("info", `[#5312] archived block ${blockId} from ${sessionId} → ${exportPath} (${contentRowsDeleted} content rows collected)`);
    return { ok: true, exportPath, contentRowsDeleted };
}

/** #5312: inverse of archiveBlock — re-put the block's CAS bodies and
 *  re-insert its row from the block archive log, then drop the restored
 *  line(s). A live twin, if any, stays authoritative (first claimant wins,
 *  matching restoreArchived) and the CAS bodies are NOT re-put: doing so
 *  would inflate each body's refcount by 1 permanently (slow content-table
 *  leak; #5312 review, non-blocking finding 1). putContent still precedes
 *  the insert on the conflict-free path because the blocks row carries a
 *  foreign key onto content; ON CONFLICT DO NOTHING stays as belt-and-
 *  braces behind the explicit twin probe. */
export function restoreBlock(
    host: StoreHost,
    sessionId: string,
    blockId: string,
    opts: { archiveDir: string },
): { ok: boolean; reason?: string } {
    const exportPath = join(opts.archiveDir, BLOCK_ARCHIVE_LOG_NAME);
    if (!existsSync(exportPath)) return { ok: false, reason: "export-missing" };
    let rawLines: string[];
    try { rawLines = readFileSync(exportPath, "utf8").split("\n"); } catch { return { ok: false, reason: "export-corrupt" }; }
    let lineNo = -1;
    for (let i = rawLines.length - 1; i >= 0; i--) {
        if (!rawLines[i].trim()) continue;
        let head: unknown;
        try { head = JSON.parse(rawLines[i]) as unknown; } catch { continue; }
        if (head && typeof head === "object" && "sessionId" in head && "blockId" in head && head.sessionId === sessionId && head.blockId === blockId) { lineNo = i; break; }
    }
    if (lineNo === -1) return { ok: false, reason: "not-found" };
    let dump: { block: Record<string, unknown>; content: Record<string, string> };
    try { dump = JSON.parse(rawLines[lineNo]) as typeof dump; } catch { return { ok: false, reason: "export-corrupt" }; }
    host.db.transaction(() => {
        // Twin probe FIRST: a pre-existing live block keeps authority and we
        // must not touch content refcounts (the reviewed leak path). The FK
        // blocks→content is why the conflict-free path still puts content
        // before its insert.
        const twin = host.db.prepare(
            "SELECT 1 AS one FROM blocks WHERE session_id = ? AND block_id = ?",
        ).get(sessionId, blockId);
        if (twin) return;
        for (const hash of [dump.block.summary_hash, dump.block.one_hash]) {
            if (typeof hash !== "string") continue;
            const body = dump.content[hash];
            if (body === undefined) throw new Error(`archive content missing: ${hash}`);
            putContent(host, body, hash);
        }
        host.db.prepare(
            `INSERT INTO blocks (block_id, session_id, ord, start_seq, end_seq, start_ref, end_ref, tier, summary_hash, one_hash, supersedes_block_id, active, created_at, covered_hash, payload_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session_id, block_id) DO NOTHING`,
        ).run(
            dump.block.block_id as string, sessionId, dump.block.ord as number, dump.block.start_seq as number, dump.block.end_seq as number,
            (dump.block.start_ref as number | null) ?? null, (dump.block.end_ref as number | null) ?? null, dump.block.tier as number,
            dump.block.summary_hash as string, (dump.block.one_hash as string | null) ?? null, (dump.block.supersedes_block_id as string | null) ?? null,
            dump.block.active as number, dump.block.created_at as number, dump.block.covered_hash as string, dump.block.payload_json as string,
        );
    });
    const kept: string[] = [];
    for (const l of rawLines) {
        if (!l.trim()) continue;
        try {
            const head = JSON.parse(l) as { sessionId?: string; blockId?: string };
            if (head.sessionId === sessionId && head.blockId === blockId) continue;
        } catch { continue; }
        kept.push(l);
    }
    rewriteArchiveLog(exportPath, kept.length > 0 ? kept.join("\n") + "\n" : "");
    host.state.webSummaryCache.delete(sessionId);
    loggerLog("info", `[#5312] restored block ${blockId} into ${sessionId} from ${exportPath}`);
    return { ok: true };
}
