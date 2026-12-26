import type { SqliteDatabase } from "./driver.js";
import { identityOfStoredContent } from "./identity.js";
import type { IngestSessionInput, MessageRow, StoreHost } from "./store-types.js";
import { putContent, releaseContent } from "./store-cas.js";
import { forgetMediaProof, probeIngestBoundary, remapPlanToAbsolute } from "./store-ingest-remap.js";

/** #3248 lane-ownership probe for the message sweep (#3285): every ext
 *  key the incremental lane persists is "inc:"-prefixed, so any such key
 *  marks a session whose messages table the lane consumes positionally. */
function hasLaneExt(host: StoreHost, sessionId: string): boolean {
    return host.db.prepare("SELECT 1 FROM session_ext WHERE session_id = ? AND key LIKE 'inc:%' LIMIT 1").get(sessionId) !== undefined;
}

/** Phase 1 of ingestSession's transaction: resolve incoming message rows
 *  (reanchor / delta / full remap) and retire/reactivate stale rows on
 *  authoritative completeLog saves. Returns null when a reanchor or delta
 *  precondition fails so the caller aborts the fast path cleanly. */
export function resolveAndRetireMessages(
    host: StoreHost,
    input: IngestSessionInput,
    delta?: { trustedSeq: number; boundaryMsgId: string; boundaryHash: string; trustedTailSeqs: number[] },
    opts?: { completeLog?: boolean; envelopeImport?: boolean; deferWalCheckpoint?: boolean },
    reanchor?: { trustedTailSeqs: number[] },
): { messages: MessageRow[]; watermark: number | null; existingActiveSeqs: Set<number> | undefined } | null {
    const s = input.session;
    let messages: MessageRow[];
    let watermark: number | null;
    let existingActiveSeqs: Set<number> | undefined;
    // A host can resend a result without media after it slid out of the
    // window. Any same-id tool result needs the full path to distinguish
    // a tombstone, a safe in-place media repair and a different call.
    let knownResult: ReturnType<SqliteDatabase["prepare"]> | undefined;
    const hasToolResultId = (id: string) => {
        knownResult ??= host.db.prepare("SELECT 1 FROM messages WHERE session_id = ? AND msg_id = ?");
        return knownResult.get(s.sessionId, id) !== undefined;
    };
    if (reanchor) {
        // #7474 window re-anchor: the pf-window lane persists a
        // SLIDING tail window, so the delta planner's strict-append
        // assumption is structurally false and the full path paid
        // O(all session rows) per HIT turn. Resolve every window row
        // by ONE indexed identity point lookup instead (same
        // answer, O(window)); existing rows keep their seq, new
        // rows continue after max(seq) — byte-identical to what the
        // full path's remap would write for a window plan (which
        // also skips the sweep: completeLog is false). Every doubt
        // returns null → the exact full path.
        // The DEFENSE reads the STORED tail_json (the plan's
        // SessionRow carries the planner's placeholder seqs — the
        // stored row is the same-tick authority the watermark read
        // came from).
        const storedTailRow = host.db.prepare("SELECT tail_json FROM sessions WHERE session_id = ?").get(s.sessionId) as { tail_json: string } | undefined;
        if (!storedTailRow) return null;
        const tail = JSON.parse(storedTailRow.tail_json) as { tailSeqs?: number[] | null };
        const trusted = reanchor.trustedTailSeqs;
        if (
            !Array.isArray(tail.tailSeqs) ||
            tail.tailSeqs.length !== trusted.length ||
            !trusted.every((v, i) => tail.tailSeqs?.[i] === v)
        ) {
            return null;
        }
        const maxRow = host.db.prepare("SELECT MAX(seq) AS m FROM messages WHERE session_id = ?").get(s.sessionId) as { m: number | null };
        let nextSeq = maxRow.m === null ? 0 : maxRow.m;
        const resolve = host.db.prepare(
            "SELECT seq, content_hash, retired_at, ref FROM messages WHERE session_id = ? AND msg_id = ? AND identity = ?",
        );
        const mapped: { m: MessageRow; abs: number }[] = [];
        const anchoredSeqs = new Set<number>();
        let anchored = 0;
        for (const m of input.messages) {
            if (!m.contentHash) return null;
            const row = resolve.get(s.sessionId, m.msgId, m.identity ?? identityOfStoredContent(m.content)) as
                | { seq: number; content_hash: string; retired_at: number | null; ref: string | null }
                | undefined;
            if (row) {
                // A tombstoned row is the #4390 rewind-redo case —
                // the full path reactivates it in place; a pointer
                // at a retired seq would drop the row from the view.
                if (row.retired_at !== null) return null;
                // #4793: stable identity + changed bytes is the
                // repair case — only the full path adopts fresher
                // bytes at the same seq. Never keep the stale
                // generation silently.
                if (row.content_hash !== m.contentHash) return null;
                // #6947: minted-ref backfill at first join (the
                // IS NULL re-check keeps it idempotent).
                if (m.ref !== null && m.ref !== "BLOCKED" && m.refNum !== null && row.ref === null) {
                    host.db
                        .prepare("UPDATE messages SET ref = ?, ref_num = ? WHERE session_id = ? AND seq = ? AND ref IS NULL")
                        .run(m.ref, m.refNum, s.sessionId, row.seq);
                }
                mapped.push({ m, abs: row.seq });
                anchoredSeqs.add(row.seq);
                anchored++;
            } else {
                if (m.kind === "tool-result" && hasToolResultId(m.msgId)) return null;
                mapped.push({ m, abs: ++nextSeq });
            }
        }
        // Nothing anchored (first save / unknown session) — the full
        // path establishes the rows.
        if (anchored === 0) return null;
        existingActiveSeqs = anchoredSeqs;
        messages = mapped.map((x) => ({ ...x.m, seq: x.abs }));
        // tailSeqs = the window's absolute seqs in ENVELOPE order —
        // exactly the shape the full path writes for a window plan;
        // the sweep never ran on those (no completeLog claim). Base on
        // the PLAN's tailJson (not the stored one) so tailFolded /
        // pluginSnapshotSeqs track the current view — the stored copy
        // is stale for a folded save and would drift the replay header
        // (#7474 reanchor must be byte-identical to the full path).
        const planTail = JSON.parse(s.tailJson) as Record<string, unknown>;
        s.tailJson = JSON.stringify({ ...planTail, tailSeqs: mapped.map((x) => x.abs) });
        watermark = mapped[mapped.length - 1].abs;
    } else if (delta) {
        const probe = probeIngestBoundary(host, s.sessionId, delta.trustedSeq);
        if (!probe || probe.msgId !== delta.boundaryMsgId || probe.contentHash !== delta.boundaryHash) {
            return null;
        }
        // Strictly-append guard: a delta message whose identity
        // already has a row (rewound/re-derived tail) must not be
        // silently skipped by the UNIQUE(session_id, msg_id,
        // content_hash) constraint — its tailSeqs slot would point
        // at nothing and the read view would drop it. One indexed
        // probe per NEW message; any hit → full ingest instead.
        const existingIdentity = host.db.prepare(
            "SELECT 1 FROM messages WHERE session_id = ? AND msg_id = ? AND identity = ?",
        );
        for (const m of input.messages) {
            if (!m.contentHash) return null;
            // #4390: join on identity (position-independent). Retired
            // rows count as existing — a rewind-redo falls back to the
            // full path, which reactivates the tombstone in place.
            if (m.kind === "tool-result") {
                if (hasToolResultId(m.msgId)) return null;
            } else if (existingIdentity.get(s.sessionId, m.msgId, m.identity ?? identityOfStoredContent(m.content))) return null;
        }
        // Placeholder→absolute renumber: the plan emitted
        // watermark+1.. under the aligned assumption; anchoring at
        // the CURRENT max(seq)+1 (re-read inside this transaction)
        // is what makes slot collisions structurally impossible —
        // identical to the full path's nextSeq discipline, and it
        // keeps the delta valid even when a fold left rows above
        // the trusted tip.
        messages = input.messages.map((m, i) => ({ ...m, seq: probe.maxSeq + 1 + i }));
        const tail = JSON.parse(s.tailJson) as { tailSeqs?: number[] | null };
        // Defense: the plan's tailSeqs prefix must be exactly the
        // trusted prefix the watermark read produced (same-tick by
        // construction; disagreement means a stale plan).
        const prefixOk =
            Array.isArray(tail.tailSeqs) &&
            tail.tailSeqs.length === delta.trustedTailSeqs.length + input.messages.length &&
            delta.trustedTailSeqs.every((v, i) => tail.tailSeqs?.[i] === v);
        if (!prefixOk) return null;
        s.tailJson = JSON.stringify({
            ...tail,
            tailSeqs: [...delta.trustedTailSeqs, ...messages.map((m) => m.seq)],
        });
        watermark = messages.length > 0 ? messages[messages.length - 1].seq : delta.trustedSeq;
    } else {
        const full = remapPlanToAbsolute(host, input);
        messages = full.messages;
        watermark = full.watermark;
        existingActiveSeqs = full.existingActiveSeqs;
        // #3285: authoritative-set discipline for messages — same as
        // blocks / refs / dead_refs / ccr_entries, but ONLY when
        // completeLog says the plan IS the whole log (the raw tail).
        // Envelope-only plans are pruned renders (bounded folded view,
        // #2960 ⑤; folded-resident re-renders, persist ②a caveat), and
        // sweeping on those would delete raw rows that earlier saves
        // interned beyond the render window. With a complete plan,
        // rows whose identity is absent are stale — foreign-writer
        // leftovers from a restart-handoff overlap (#3285/#2671 shared
        // directory) or below-boundary rewrites the sampled digest
        // caught (#3166). INSERT OR IGNORE alone can never remove
        // them, so without this sweep they ride every unified replay
        // forever (permanent DIGEST DRIFT even after the #3166
        // watermark-clear heal). Release their CAS refs and drop them.
        //
        // LANE EXCLUSION (#3248): the incremental lane consumes this
        // table POSITIONALLY — its baseSeq epoch is an absolute row
        // count recorded at resync, and rejected-branch rows must stay
        // in the table as an audit floor the served history slices
        // past. Sweeping them would invalidate the epoch (cold rebuild
        // serves an empty canonical → 409 loop). Lane-owned sessions
        // therefore opt out; they keep #3166-class orphans (bounded —
        // the boot watermark reset still re-establishes delta trust).
        if (opts?.completeLog === true && !hasLaneExt(host, s.sessionId)) {
            const incomingIds = new Set<string>();
            for (const m of messages) {
                incomingIds.add(`${m.msgId}\u0000${m.identity ?? identityOfStoredContent(m.content)}`);
            }
            const staleRows = host.db
                .prepare("SELECT seq, msg_id, kind, identity, retired_at FROM messages WHERE session_id = ?")
                .all(s.sessionId) as { seq: number; msg_id: string; kind: string; identity: string; retired_at: number | null }[];
            for (const row of staleRows) {
                if (incomingIds.has(`${row.msg_id}\u0000${row.identity}`)) {
                    // #4390 rewind-redo: the identity came back —
                    // reactivate the tombstone at its original seq.
                    if (row.retired_at !== null) {
                        host.db
                            .prepare("UPDATE messages SET retired_at = NULL WHERE session_id = ? AND seq = ?")
                            .run(s.sessionId, row.seq);
                    }
                    continue;
                }
                // #4390 historian sweep: the row is absent from the
                // authoritative set — RETIRE it, don't delete. The
                // unified store is the durable record of everything
                // the client ever sent; a rewind/undo that drops a
                // message from the view must tombstone it, not
                // destroy the bytes (epoch-gate replays #3644 and
                // rewind-redo both need the row to still exist —
                // reactivation above restores it at the same seq).
                // Retired rows leave the unified replay (getMessages
                // filters them) so drift healing and the DIGEST
                // reconcile keep working exactly as the DELETE did.
                // TEXT CAS refs are NOT released: retired rows still
                // own their bytes. MEDIA refs ARE released (#4506):
                // image bytes are bulky and low-value as history —
                // keeping them until archive (365d default) is the
                // unbounded leak #3762/#3901 called out. The
                // re-ingest path below re-establishes mappings and
                // refcounts if the row ever reactivates.
                // #5756: a row that is ALREADY retired is pure
                // bookkeeping — every reader checks only
                // NULL/non-NULL, so re-stamping the tombstone and
                // re-sweeping its (already-empty) media mappings
                // costs O(history) statements per turn on stable
                // sessions for no effect. First retirement still
                // does the full work below; later sweeps skip the
                // row entirely.
                if (row.retired_at !== null) continue;
                host.db
                    .prepare("UPDATE messages SET retired_at = ? WHERE session_id = ? AND seq = ? AND retired_at IS NULL")
                    .run(Date.now(), s.sessionId, row.seq);
                if (row.kind === "tool-result") forgetMediaProof(host, s.sessionId, row.seq);
                const retiredMedia = host.db
                    .prepare("SELECT media_hash FROM message_media WHERE session_id = ? AND seq = ?")
                    .all(s.sessionId, row.seq) as { media_hash: string }[];
                host.db.prepare("DELETE FROM message_media WHERE session_id = ? AND seq = ?").run(s.sessionId, row.seq);
                for (const rm of retiredMedia) releaseContent(host, rm.media_hash);
            }
        }
    }
    return { messages, watermark, existingActiveSeqs };
}

/** Phase 3 of ingestSession's transaction: insert resolved message rows and
 *  their split media CAS mappings, skipping unchanged active seqs. */
export function insertIngestedMessages(
    host: StoreHost,
    sessionId: string,
    messages: readonly MessageRow[],
    existingActiveSeqs: ReadonlySet<number> | undefined,
): void {
    // #4313: one wall-clock sample per save batch — rows without a
    // per-message first-sight stamp all carry the same second.
    const batchTs = Date.now();
    const insertMessageStmt = host.db.prepare(
        "INSERT OR IGNORE INTO messages (session_id, seq, msg_id, ref, ref_num, role, kind, content_hash, identity, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    let insertMessageMediaStmt: ReturnType<SqliteDatabase["prepare"]> | null = null;
    for (const m of messages) {
        // Full/reanchor already verified that this seq is an existing,
        // non-retired row with identical content_hash (and intact media
        // mappings); skip the no-op putContent + INSERT OR IGNORE +
        // releaseContent CAS write amplification.
        if (existingActiveSeqs?.has(m.seq)) continue;
        const hash = putContent(host, m.content, m.contentHash);
        const res = insertMessageStmt.run(
            sessionId,
            m.seq,
            m.msgId,
            m.ref,
            m.refNum,
            m.role,
            m.kind,
            hash,
            m.identity ?? identityOfStoredContent(m.content),
            typeof m.ts === "number" ? m.ts : batchTs,
        );
        if (res.changes === 0) {
            // Idempotent re-receipt: the CAS row is still referenced
            // by the existing message row — undo our refcount bump.
            releaseContent(host, hash);
            // #4506: an existing row may be a tombstone REACTIVATING
            // (its message_media mappings were released at retire).
            // The same idempotent upsert below restores mapping +
            // refcount; for ordinary re-ingests (mapping still there)
            // the release-on-no-change undoes the bump — net zero.
            if (m.media && m.media.length > 0) {
                insertMessageMediaStmt ??= host.db.prepare(
                    "INSERT OR IGNORE INTO message_media (session_id, seq, media_hash) VALUES (?, ?, ?)",
                );
                for (const md of m.media) {
                    putContent(host, md.bytes, md.hash);
                    const mmr = insertMessageMediaStmt.run(sessionId, m.seq, md.hash);
                    if (mmr.changes === 0) releaseContent(host, md.hash);
                }
            }
        } else if (m.media && m.media.length > 0) {
            // #3762: put the media bytes + mapping rows; refcount per
            // message row that actually landed (INSERT OR IGNORE on
            // the mapping keeps re-ingest of the same (seq, hash)
            // from double-bumping).
            insertMessageMediaStmt ??= host.db.prepare(
                "INSERT OR IGNORE INTO message_media (session_id, seq, media_hash) VALUES (?, ?, ?)",
            );
            for (const md of m.media) {
                putContent(host, md.bytes, md.hash);
                const mm = insertMessageMediaStmt.run(sessionId, m.seq, md.hash);
                if (mm.changes === 0) releaseContent(host, md.hash);
            }
        }
    }
}
