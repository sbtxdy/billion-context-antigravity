import { identityOfStoredContent } from "./identity.js";
import { sha256Hex, type IngestSessionInput, type MessageRow, type StoreHost } from "./store-types.js";
import { getContent, hydrateMedia, putContent, releaseContent } from "./store-cas.js";
import { deleteSessionExt, getSessionExt, setSessionExt } from "./store-meta.js";
import { googleMediaChange, type GoogleMediaSlot } from "./google-tool-media.js";

const MEDIA_PROOF_PREFIX = "google:evicted-media:";
// Match the bounded set of stabilized call ids. A proof falling out of
// this window leaves only the legacy canonical-id check available.
const MAX_MEDIA_PROOFS = 512;

export function forgetMediaProof(host: StoreHost, sessionId: string, seq: number): void {
    deleteSessionExt(host, sessionId, MEDIA_PROOF_PREFIX + seq);
}

function acceptMediaChange(host: StoreHost, sessionId: string, seq: number, storedHash: string, m: MessageRow): boolean {
    const stored = getContent(host, storedHash);
    if (!stored) return false;
    // The canonical media id covers the wire bytes, not CAS markers. The
    // returning payload isn't in the database until the subsequent insert.
    const pending = m.media ? new Map(m.media.map(md => [md.hash, md.bytes])) : undefined;
    const change = googleMediaChange(hydrateMedia(host, stored), hydrateMedia(host, m.content, pending));
    if (!change) return false;
    // Keep the evidence in the same transaction as the row replacement,
    // independent of sliding tail windows and process-local watermark trust.
    const key = MEDIA_PROOF_PREFIX + seq;
    if (!change.restoring) {
        setSessionExt(host, sessionId, key, change.digest);
        return true;
    }
    const digest = getSessionExt(host, sessionId, key);
    if (digest === undefined) return change.matchesLegacyId();
    if (digest !== change.digest) return false;
    forgetMediaProof(host, sessionId, seq);
    return true;
}

/** Full-ingest path of ingestSession, extracted for readability: the
 *  absolute-seq remap plus the #3133 watermark alignment decision.
 *  Mutates input.session.tailJson (pointer sequences become absolute). */
export function remapPlanToAbsolute(
    host: StoreHost,
    input: IngestSessionInput,
): { messages: MessageRow[]; watermark: number | null; existingActiveSeqs: Set<number> } {
    const s = input.session;
    // Absolute-seq remap (#2671 soak finding): planIngest assigns seq
    // RELATIVE to the current snapshot's log (pluginSnapshot first,
    // then tail). For a folded session whose tail slides every save
    // (and no pluginSnapshot to pin the prefix), plan seq 0 re-bases
    // to a DIFFERENT message each save — while messages is keyed
    // (session_id, seq) with INSERT OR IGNORE, so the FIRST row wins
    // forever and tail pointers resolve to stale turns. Remap to
    // stable absolute seqs: same identity (msgId + content hash)
    // keeps its old seq; new identities continue after max(seq).
    const existing = host.db
        .prepare("SELECT seq, msg_id, kind, identity, content_hash, retired_at, ref FROM messages WHERE session_id = ?")
        .all(s.sessionId) as { seq: number; msg_id: string; kind: string; identity: string; content_hash: string; retired_at: number | null; ref: string | null }[];
    const seqByIdentity = new Map<string, number>();
    const hashBySeq = new Map<number, string>();
    const storedRefBySeq = new Map<number, string | null>();
    const activeToolResultByMsgId = new Map<string, { seq: number; identity: string } | "ambiguous">();
    const retiredSeqs: number[] = [];
    const retiredSeqSet = new Set<number>();
    const existingActiveSeqs = new Set<number>();
    let nextSeq = 0;
    for (const row of existing) {
        // #4390: identity join — same logical message keeps its seq even
        // when its bytes were re-minted with shifted wire positions.
        // Retired rows still claim their seq (INSERT OR IGNORE would
        // silently drop a re-mint over their PK) and reactivation below
        // clears the tombstone when the identity comes back.
        if (row.retired_at !== null) {
            retiredSeqs.push(row.seq);
            retiredSeqSet.add(row.seq);
        } else if (row.kind === "tool-result") {
            activeToolResultByMsgId.set(
                row.msg_id,
                activeToolResultByMsgId.has(row.msg_id)
                    ? "ambiguous"
                    : { seq: row.seq, identity: row.identity },
            );
        }
        seqByIdentity.set(`${row.msg_id}\u0000${row.identity}`, row.seq);
        hashBySeq.set(row.seq, row.content_hash);
        storedRefBySeq.set(row.seq, row.ref);
        if (row.seq + 1 > nextSeq) nextSeq = row.seq + 1;
    }
    const planKeys = new Set<string>();
    for (const m of input.messages) {
        planKeys.add(`${m.msgId}\u0000${m.identity ?? identityOfStoredContent(m.content)}`);
    }
    // #3133 watermark gate (full path): the watermark names the abs seq
    // backing the plan's LAST tail message. It need not be the table's
    // max — a fold's summary lands above surviving old rows — because
    // delta appends anchor at max(seq)+1, never at watermark+1. NULL
    // when the plan carries no tail (envelope-only imports): the next
    // save runs the full ingest.
    const planToAbs = new Map<number, number>();
    const repairs: { seq: number; msgId: string; from: string; to: string; content: string; nextIdentity?: string }[] = [];
    const adoptedMediaSeqs = new Set<number>();
    // #6947: rows written by the turn-final handoff write-back carry
    // ref=NULL — their ref is minted only when a LATER request re-sends
    // the message. This join hit is the first moment the minted ref can
    // reach the stored row; backfill NULL only (a non-null stored ref is
    // the frozen index-time projection and must never be rewritten).
    const refBackfills: { seq: number; ref: string; refNum: number }[] = [];
    const messages = input.messages.map((m) => {
        // #3133: plan rows carry the intern-pass hash; only direct
        // callers without a planner pay the sha256 here.
        const freshIdentity = m.identity ?? identityOfStoredContent(m.content);
        const key = `${m.msgId}\u0000${freshIdentity}`;
        let abs = seqByIdentity.get(key);
        if (abs === undefined) {
            const candidate = m.kind === "tool-result" && m.content.includes('"functionResponse"')
                ? activeToolResultByMsgId.get(m.msgId)
                : undefined;
            const stored = candidate && candidate !== "ambiguous" ? hashBySeq.get(candidate.seq) : undefined;
            if (
                candidate !== undefined &&
                candidate !== "ambiguous" &&
                stored !== undefined &&
                !adoptedMediaSeqs.has(candidate.seq) &&
                !planKeys.has(`${m.msgId}\u0000${candidate.identity}`) &&
                acceptMediaChange(host, s.sessionId, candidate.seq, stored, m)
            ) {
                // Keep the same seq and covering block when the client
                // strips or restores the original nested media.
                abs = candidate.seq;
                adoptedMediaSeqs.add(abs);
                seqByIdentity.set(key, abs);
                const fresh = m.contentHash ?? sha256Hex(m.content);
                existingActiveSeqs.delete(abs);
                repairs.push({ seq: abs, msgId: m.msgId, from: stored, to: fresh, content: m.content, nextIdentity: freshIdentity });
            } else {
                abs = nextSeq++;
                seqByIdentity.set(key, abs);
            }
        } else {
            // #4390 review: identity match + changed bytes (a wireIndex
            // re-mint after head truncation, sidecar drift, or external
            // CAS corruption) — INSERT OR IGNORE would silently keep the
            // stored generation forever: the parity oracle then drifts on
            // every sampled save (stale wireIndex vs live view) and the
            // heal path can never converge. Adopt the fresher bytes at
            // the SAME seq instead: seq stability (D4-1) is preserved,
            // the replay matches the authoritative view again, and a
            // corrupted row heals on the next full ingest.
            const fresh = m.contentHash ?? sha256Hex(m.content);
            const stored = hashBySeq.get(abs);
            if (stored !== undefined && stored !== fresh) {
                existingActiveSeqs.delete(abs);
                repairs.push({ seq: abs, msgId: m.msgId, from: stored, to: fresh, content: m.content });
            } else if (stored !== undefined && !retiredSeqSet.has(abs)) {
                // Existing active row with identical content_hash: skip
                // redundant CAS put+release / INSERT OR IGNORE churn.
                existingActiveSeqs.add(abs);
            }
            // #6947: minted-ref backfill for turn-final write-back rows.
            // Never "BLOCKED" (a byRaw-only token, #ingest note) and never
            // over an already-stored ref.
            if (m.ref !== null && m.ref !== "BLOCKED" && m.refNum !== null && storedRefBySeq.get(abs) === null) {
                refBackfills.push({ seq: abs, ref: m.ref, refNum: m.refNum });
            }
        }
        planToAbs.set(m.seq, abs);
        return { ...m, seq: abs };
    });
    for (const b of refBackfills) {
        // The ref IS NULL re-check inside the statement keeps the update
        // idempotent if two plan rows join the same stored row.
        host.db.prepare("UPDATE messages SET ref = ?, ref_num = ? WHERE session_id = ? AND seq = ? AND ref IS NULL").run(b.ref, b.refNum, s.sessionId, b.seq);
    }
    for (const r of repairs) {
        // #4793: a sibling row may already hold the target bytes for this
        // msg_id — e.g. an old generation stamped with an EMPTY identity
        // by a pre-#4390 build while the plan re-derives the real one,
        // or two generations of the same edited message. identity is a
        // pure function of stable content, so any live row holding r.to
        // for this msg_id is a second generation of the SAME logical
        // message. UNIQUE(session_id, msg_id, content_hash) spans the
        // whole table including retired rows, so the UPDATE below would
        // throw and roll back the entire ingest unless those blockers are
        // cleared first; three such throws then trip the shadow's
        // process-wide 3-strike disable (one stuck session degraded every
        // other session's index, banner "SQLite storage degraded"). Same
        // content_hash ⇒ same CAS blob ⇒ retiring the sibling loses no
        // information, and our row keeps its stable seq (#4390 D4-1).
        host.db
            .prepare("UPDATE messages SET retired_at = ? WHERE session_id = ? AND msg_id = ? AND content_hash = ? AND seq <> ? AND retired_at IS NULL")
            .run(Date.now(), s.sessionId, r.msgId, r.to, r.seq);
        // A retired duplicate still occupies the triple (the constraint
        // is not partial): it is byte-identical, so dropping the row and
        // its media mappings loses nothing. Rare path; common case stays
        // single-statement above.
        const leftovers = host.db
            .prepare("SELECT seq FROM messages WHERE session_id = ? AND msg_id = ? AND content_hash = ? AND seq <> ? AND retired_at IS NOT NULL")
            .all(s.sessionId, r.msgId, r.to, r.seq) as { seq: number }[];
        if (leftovers.length > 0) {
            const selMedia = host.db.prepare("SELECT media_hash FROM message_media WHERE session_id = ? AND seq = ?");
            const delMedia = host.db.prepare("DELETE FROM message_media WHERE session_id = ? AND seq = ?");
            const delRow = host.db.prepare("DELETE FROM messages WHERE session_id = ? AND seq = ?");
            for (const l of leftovers) {
                const leftoverMedia = selMedia.all(s.sessionId, l.seq) as { media_hash: string }[];
                delMedia.run(s.sessionId, l.seq);
                delRow.run(s.sessionId, l.seq);
                forgetMediaProof(host, s.sessionId, l.seq);
                // Every deleted row owned one refcount on r.to (bumped at
                // its insert) and each of its mapping rows owned one on
                // its media hash. Deleting without releasing is a
                // permanent over-count — #4800's delete-on-zero GC can
                // then never reclaim the blob. Same per-row discipline as
                // deleteSession() and the retire path above.
                releaseContent(host, r.to);
                for (const lm of leftoverMedia) releaseContent(host, lm.media_hash);
            }
        }
        if (r.nextIdentity !== undefined) {
            const oldMedia = host.db
                .prepare("SELECT media_hash FROM message_media WHERE session_id = ? AND seq = ?")
                .all(s.sessionId, r.seq) as { media_hash: string }[];
            if (oldMedia.length > 0) {
                host.db.prepare("DELETE FROM message_media WHERE session_id = ? AND seq = ?").run(s.sessionId, r.seq);
                for (const om of oldMedia) releaseContent(host, om.media_hash);
            }
            if (r.from !== r.to) {
                putContent(host, r.content, r.to);
                host.db
                    .prepare("UPDATE messages SET content_hash = ?, identity = ? WHERE session_id = ? AND seq = ?")
                    .run(r.to, r.nextIdentity, s.sessionId, r.seq);
                releaseContent(host, r.from);
            } else {
                host.db
                    .prepare("UPDATE messages SET identity = ? WHERE session_id = ? AND seq = ?")
                    .run(r.nextIdentity, s.sessionId, r.seq);
            }
            continue;
        }
        putContent(host, r.content, r.to);
        host.db.prepare("UPDATE messages SET content_hash = ? WHERE session_id = ? AND seq = ?").run(r.to, s.sessionId, r.seq);
        releaseContent(host, r.from);
    }
    if (adoptedMediaSeqs.size > 0 && existing.length > MAX_MEDIA_PROOFS) {
        host.db.prepare(`DELETE FROM session_ext WHERE session_id = ? AND key IN (
            SELECT key FROM session_ext WHERE session_id = ? AND key GLOB ?
            ORDER BY updated_at DESC, length(key) DESC, key DESC LIMIT -1 OFFSET ?
        )`).run(s.sessionId, s.sessionId, MEDIA_PROOF_PREFIX + "*", MAX_MEDIA_PROOFS);
    }
    // #4390: a rewound message that comes back reactivates in place —
    // the tombstone clears, the original seq is reused, and the view
    // heals without a duplicate row even on completeLog-less saves.
    if (retiredSeqs.length > 0) {
        const presentedSeqs = new Set(messages.map((m) => m.seq));
        for (const seq of retiredSeqs) {
            if (presentedSeqs.has(seq)) host.db.prepare("UPDATE messages SET retired_at = NULL WHERE session_id = ? AND seq = ?").run(s.sessionId, seq);
        }
    }
    const remapSeqs = (seqs: number[] | null | undefined): number[] | null | undefined =>
        seqs === null || seqs === undefined ? seqs : seqs.map((p) => planToAbs.get(p) ?? p);
    const pluginSnapshotSeqs = remapSeqs(input.pluginSnapshotSeqs);
    const tailSeqsList = remapSeqs(input.tailSeqs);
    const watermark = tailSeqsList !== null && tailSeqsList !== undefined && tailSeqsList.length > 0 ? tailSeqsList[tailSeqsList.length - 1] : null;
    s.tailJson = JSON.stringify({
        ...(JSON.parse(s.tailJson) as Record<string, unknown>),
        ...(pluginSnapshotSeqs !== undefined ? { pluginSnapshotSeqs } : {}),
        ...(tailSeqsList !== undefined ? { tailSeqs: tailSeqsList } : {}),
    });
    return { messages, watermark, existingActiveSeqs };
}

/** #3133: the session's ingest watermark — the absolute seq backing the
 *  LAST message of the tail as ingested by the most recent save, plus
 *  that save's trusted tailSeqs (same transaction wrote both). NULL (or
 *  a shape that disagrees with tail_json — foreign write, partial
 *  upgrade) means "no trusted prefix": the next save runs the full
 *  ingest. Point read on the sessions PK. */
export function ingestWatermark(host: StoreHost, sessionId: string): { seq: number; tailSeqs: number[]; googleMediaSlots?: GoogleMediaSlot[] } | null {
    const row = host.db
        .prepare("SELECT last_ingested_seq, tail_json FROM sessions WHERE session_id = ?")
        .get(sessionId) as { last_ingested_seq: number | null; tail_json: string } | undefined;
    if (!row) return null;
    const seq = row.last_ingested_seq;
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) return null;
    const tail = JSON.parse(row.tail_json) as { tailSeqs?: number[] | null; googleMediaSlots?: GoogleMediaSlot[] };
    const seqs = tail.tailSeqs;
    if (!Array.isArray(seqs) || seqs.length === 0 || seqs[seqs.length - 1] !== seq) return null;
    return { seq, tailSeqs: seqs, ...(tail.googleMediaSlots ? { googleMediaSlots: tail.googleMediaSlots } : {}) };
}

/** #3756 snapshot render: the sessions row's tail_json view — the seq
 *  pointer list of the logical transcript view (lastMessages order at
 *  save time). Unlike ingestWatermark this does NOT require a trusted
 *  watermark; it just reads the pointer list. Null when absent/malformed
 *  — the render lane degrades to legacy. */
export function tailSeqs(host: StoreHost, sessionId: string): number[] | null {
    const row = host.db
        .prepare("SELECT tail_json FROM sessions WHERE session_id = ?")
        .get(sessionId) as { tail_json: string } | undefined;
    if (!row) return null;
    try {
        const tail = JSON.parse(row.tail_json) as { tailSeqs?: number[] | null };
        return Array.isArray(tail.tailSeqs) ? tail.tailSeqs : null;
    } catch {
        return null;
    }
}

/** #3166 review (heal half of the sampled-verify backstop): drop the
 *  durable watermark so the next save takes the exact full path and
 *  re-points every tail slot. Called when the read-back digest proves
 *  the stored prefix no longer matches the record of truth — without it
 *  every same-length save would re-take the unverified empty delta
 *  against a stale watermark and the divergence would be permanent. */
export function clearIngestWatermark(host: StoreHost, sessionId: string): void {
    host.db.prepare("UPDATE sessions SET last_ingested_seq = NULL WHERE session_id = ?").run(sessionId);
}

/** #3285 (2026-11-21 per-session rework): watermark trust does not cross
 *  process boundaries — a watermark vouches "the writer that set it
 *  verified this prefix" but carries no writer identity, so under the
 *  multi-process shared-directory contract (#2671) a restart-handoff
 *  overlap leaves a foreign process's rows AND its watermark behind,
 *  and inheriting that trust lets the new process take unverified empty
 *  deltas against rows it never wrote.
 *  The 2026-10-31 implementation dropped EVERY session's watermark in one
 *  global write at open — it touched every other session and made open
 *  itself a write (the #7156 first-write hazard). The trust boundary is
 *  actually per-session: a process only needs to distrust watermarks it
 *  did not set, for the session it is about to save. So the invalidation
 *  moved here — first touch of a session in THIS process drops any
 *  foreign-set watermark for that ONE session (→ the next save takes the
 *  exact full path, re-establishing trust from this process's own view);
 *  later touches trust this process's own watermarks. Per (process,
 *  session) the trust decision is byte-identical to the global reset;
 *  untouched sessions keep their watermarks, and open performs no write. */
export function primeIngestTrust(host: StoreHost, sessionId: string): void {
    if (host.state.ingestTouchedThisProcess.has(sessionId)) return;
    host.state.ingestTouchedThisProcess.add(sessionId);
    host.db.prepare("UPDATE sessions SET last_ingested_seq = NULL WHERE session_id = ?").run(sessionId);
}

/** #3133 boundary probe: the identity of the messages row at
 *  (session_id, seq) plus the session's current max seq — both lookups
 *  ride the PRIMARY KEY (session_id, seq) / idx_messages_session (no
 *  full existing-rows scan, no seqByIdentity map). null when the row is
 *  missing. The identity half is the trust decision; the max-seq half
 *  is the ANCHOR delta appends continue after (max+1, the same
 *  strictly-above discipline as the full path's remap, so appends can
 *  never collide with an existing slot — rows above the watermark,
 *  e.g. a fold's summary, are expected and harmless). */
export function probeIngestBoundary(
    host: StoreHost,
    sessionId: string,
    seq: number,
): { msgId: string; contentHash: string; maxSeq: number } | null {
    const row = host.db
        .prepare("SELECT msg_id, content_hash FROM messages WHERE session_id = ? AND seq = ?")
        .get(sessionId, seq) as { msg_id: string; content_hash: string } | undefined;
    if (!row) return null;
    const max = host.db
        .prepare("SELECT MAX(seq) AS m FROM messages WHERE session_id = ?")
        .get(sessionId) as { m: number | null };
    return { msgId: row.msg_id, contentHash: row.content_hash, maxSeq: max.m ?? -1 };
}

/** #3919: identity-only point read backing the delta path's head probe —
 *  msg_id at (session_id, seq), null when the row is missing. PK lookup;
 *  id-only by design (content-derived ids make a rewrite visible without
 *  re-serializing a potentially MB-sized row). */
export function headRowMsgId(host: StoreHost, sessionId: string, seq: number): string | null {
    const row = host.db
        .prepare("SELECT msg_id FROM messages WHERE session_id = ? AND seq = ?")
        .get(sessionId, seq) as { msg_id: string } | undefined;
    return row ? row.msg_id : null;
}
