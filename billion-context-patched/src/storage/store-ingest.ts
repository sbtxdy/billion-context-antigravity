import type { SqliteDatabase } from "./driver.js";
import { log as loggerLog } from "../logger.js";
import {
    sha256Hex,
    type CcrEntryRow,
    type IngestSessionInput,
    type RefRow,
    type StoreHost,
} from "./store-types.js";
import { decodeInlineBlockBytes, encodeInlineBlockBytes } from "./store-codec.js";
import {
    applyOrphanBlocks,
    applyStateFields,
    maybeCheckpointWal,
    putContent,
    putContentRef,
    releaseContent,
    setRetiredCountMemo,
    syncIngestCachesWithDataVersion,
} from "./store-cas.js";
import { applyColdBlobs, mayContainColdMetadata, splitMetadataJson } from "./cold-blobs.js";
import { getSessionRow } from "./store-reads.js";
import { insertIngestedMessages, resolveAndRetireMessages } from "./store-ingest-messages.js";

/** PR #4725 N3: covered-seq span point queries chunk the msg_id IN (…) list
 *  to stay under SQLite's 999 bound-parameter limit (1 session id + 500). */
const SEQ_SPAN_QUERY_BATCH = 500;

/** Max bound parameters per generated statement (refs batching, #5744).
 *  Well under the conservative 999-parameter default some SQLite builds
 *  still ship with — see sqlite3.MAX_BIND_PARAMS. */
const REF_STMT_MAX_PARAMS = 700;

/** Ingests one session plan as a single transaction. Full path (no `delta`):
 *  identity-based absolute-seq remap of every plan row; the watermark becomes
 *  the abs seq backing the plan's LAST tail message (NULL when the plan carries
 *  no tail). Delta path (#3133, `delta` given): re-verifies boundary in-tx,
 *  strictly-append guards every new message, anchors at max(seq)+1, and falls
 *  back (returning false without writing) on any disagreement.
 *
 *  opts.envelopeImport (2026-11-21, #7156 incident follow-up): legacy envelope
 *  imports preserve stored block lineages when the index already has blocks and
 *  never regress stored lifetime stats counters. */
export function ingestSession(
    host: StoreHost,
    input: IngestSessionInput,
    delta?: { trustedSeq: number; boundaryMsgId: string; boundaryHash: string; trustedTailSeqs: number[] },
    opts?: { completeLog?: boolean; envelopeImport?: boolean; deferWalCheckpoint?: boolean },
    reanchor?: { trustedTailSeqs: number[] },
): boolean {
    const s = input.session;
    // Wave 4.3: ensure bulky cold metadata blobs NEVER land in sessions.metadata_json
    // even for direct IngestSessionInput callers (or mutated plan outputs).
    let hotMetadataJson = s.metadataJson;
    let resolvedColdBlobs: Record<string, string>;
    if (input.coldBlobs !== undefined) {
        if (mayContainColdMetadata(s.metadataJson)) {
            const extra = splitMetadataJson(s.metadataJson);
            hotMetadataJson = extra.hotMetadataJson;
            resolvedColdBlobs = extra.didSplit ? { ...extra.coldBlobs, ...input.coldBlobs } : input.coldBlobs;
        } else {
            resolvedColdBlobs = input.coldBlobs;
        }
    } else {
        const split = splitMetadataJson(s.metadataJson);
        hotMetadataJson = split.hotMetadataJson;
        resolvedColdBlobs = split.coldBlobs;
    }
    const runIngest = (): boolean => host.db.transaction((): boolean => {
        syncIngestCachesWithDataVersion(host);
        const resolved = resolveAndRetireMessages(host, input, delta, opts, reanchor);
        if (resolved === null) return false;
        const { messages, watermark, existingActiveSeqs } = resolved;

        // Lineage belongs to the first parent, including its nullable fork
        // point. Later metadata must not reparent or mix the stored pair.
        host.db
            .prepare(
                `INSERT INTO sessions (session_id, parent_session_id, fork_point_seq, protocol, label, title, host_title, namespace, origin,
                   status, created_at, updated_at, next_block_id, next_run_id,
                   meta_json, stats_json, metadata_json, kstate_json, tail_json, ccr_json, last_ingested_seq, orphans_json)
                 VALUES (@sessionId, @parentSessionId, @forkPointSeq, @protocol, @label, @title, @hostTitle, @namespace, @origin,
                   @status, @createdAt, @updatedAt, @nextBlockId, @nextRunId,
                   @metaJson, @statsJson, @metadataJson, @kstateJson, @tailJson, @ccrJson, @lastIngestedSeq, @orphansJson)
                 ON CONFLICT(session_id) DO UPDATE SET
                   parent_session_id = COALESCE(sessions.parent_session_id, excluded.parent_session_id),
                   fork_point_seq = CASE WHEN sessions.parent_session_id IS NULL THEN excluded.fork_point_seq ELSE sessions.fork_point_seq END,
                   protocol = excluded.protocol,
                   label = excluded.label,
                   title = excluded.title,
                   host_title = excluded.host_title,
                   namespace = excluded.namespace,
                   origin = excluded.origin,
                   status = excluded.status,
                   updated_at = excluded.updated_at,
                   next_block_id = excluded.next_block_id,
                   next_run_id = excluded.next_run_id,
                   meta_json = excluded.meta_json,
                   -- 2026-11-21 (#7156 incident): an ENVELOPE import must never
                   -- REGRESS the stored lifetime counters. The envelope's stats
                   -- come from whichever process last rendered it — a degraded
                   -- zero-copy instance carries only its own few requests, so a
                   -- blind overwrite replaced a 1563-request/169M-token row with
                   -- {"requests":2}. Counters are lifetime-monotonic within a
                   -- lineage, so a smaller incoming total names a partial or
                   -- foreign lineage: keep the stored row. Organic saves keep
                   -- the blind overwrite — the live writer IS the counter.
                   stats_json = CASE
                       WHEN @statsGuard = 1
                            AND json_valid(sessions.stats_json)
                            AND json_valid(excluded.stats_json)
                            AND json_extract(excluded.stats_json, '$.requests') IS NOT NULL
                            AND json_extract(sessions.stats_json, '$.requests')
                                >= json_extract(excluded.stats_json, '$.requests')
                       THEN sessions.stats_json
                       ELSE excluded.stats_json
                   END,
                   metadata_json = CASE WHEN metadata_json IS excluded.metadata_json THEN sessions.metadata_json ELSE excluded.metadata_json END,
                   kstate_json = CASE WHEN kstate_json IS excluded.kstate_json THEN sessions.kstate_json ELSE excluded.kstate_json END,
                   tail_json = excluded.tail_json,
                   ccr_json = CASE WHEN ccr_json IS excluded.ccr_json THEN sessions.ccr_json ELSE excluded.ccr_json END,
                   last_ingested_seq = excluded.last_ingested_seq,
                   -- #6780: no same-value skip here (or for the #6325 columns): an unchanged
                   -- OVERFLOW blob (a JSON column big enough to spill onto overflow pages) is
                   -- copied onto fresh pages whenever ANY column of this row changes, so a
                   -- CASE-when skip only saves inline-size values. Moving the big blobs out of
                   -- the row (table-ization) is the real byte-cost fix.
                   orphans_json = excluded.orphans_json`,
            )
            .run({
                sessionId: s.sessionId,
                parentSessionId: s.parentSessionId ?? null,
                forkPointSeq: s.forkPointSeq ?? null,
                protocol: s.protocol ?? null,
                label: s.label ?? null,
                title: s.title ?? null,
                hostTitle: s.hostTitle ?? null,
                namespace: s.namespace ?? "proxy",
                origin: s.origin ?? null,
                status: s.status ?? "active",
                createdAt: s.createdAt,
                updatedAt: s.updatedAt,
                nextBlockId: s.nextBlockId,
                nextRunId: s.nextRunId,
                metaJson: s.metaJson,
                statsJson: s.statsJson,
                metadataJson: hotMetadataJson,
                kstateJson: s.kstateJson,
                tailJson: s.tailJson,
                ccrJson: s.ccrJson,
                statsGuard: opts?.envelopeImport === true ? 1 : 0,
                lastIngestedSeq: watermark,
                // #4216/#4242: orphan journal rides the normal upsert with
                // MERGE semantics (existing entries survive — LazyBlockContents
                // means the live map may not carry trimmed entries).
                orphansJson: applyOrphanBlocks(host, s.sessionId, s.orphansJson ?? null),
            });

        // #6785 step 8: row-backed kstate fields ride the same tx (the
        // column keeps only the bounded fields — see splitKstate).
        applyStateFields(host, s.sessionId, input.stateFields ?? {});
        // Wave 4.3: bulky cold metadata blobs ride session_cold_blobs in the
        // same tx; unchanged blobs skip SQLite writes entirely.
        applyColdBlobs(host, s.sessionId, resolvedColdBlobs, s.updatedAt);

        // Identity index (#2960 R2.1): claim (namespace, conversation_id)
        // → session_id. ON CONFLICT DO NOTHING — first claimant wins; while
        // the v1 mapping is the identity a re-ingest is the same triple.
        host.db
            .prepare(
                "INSERT INTO conversations (namespace, conversation_id, session_id, claimed_at) VALUES (?, ?, ?, ?) " +
                    "ON CONFLICT(namespace, conversation_id) DO NOTHING",
            )
            .run(s.namespace ?? "proxy", s.sessionId, s.sessionId, s.updatedAt);

        insertIngestedMessages(host, s.sessionId, messages, existingActiveSeqs);

        // blocks: the incoming set is AUTHORITATIVE. Upsert alone leaves
        // rows for blocks that no longer exist (e.g. #2695 zombie reaping
        // via reapDestroyedSubstrate) — they would resurrect on every
        // unified load. Drop absent ids first, releasing their content
        // refs inside the same transaction (deleteSession discipline).
        // #5744: ONE full-row read serves both the stale sweep and the
        // unchanged-row skip below (previously: 1 hash-only sweep read +
        // 1 point read per block per save).
        type StoredBlockRow = {
            block_id: string; ord: number; start_seq: number; end_seq: number;
            start_ref: number | null; end_ref: number | null; tier: number;
            summary_hash: string; one_hash: string | null; supersedes_block_id: string | null;
            active: number; created_at: number; covered_hash: string; payload_json: string;
            summary_bytes: Buffer | null; start_msgid: string | null; end_msgid: string | null;
        };
        const storedBlocks = new Map<string, StoredBlockRow>();
        for (const row of host.db
            .prepare(
                "SELECT block_id, ord, start_seq, end_seq, start_ref, end_ref, tier, " +
                "summary_hash, one_hash, supersedes_block_id, active, created_at, covered_hash, payload_json, " +
                "summary_bytes, start_msgid, end_msgid " +
                "FROM blocks WHERE session_id = ?",
            )
            .all(s.sessionId) as StoredBlockRow[]) {
            storedBlocks.set(row.block_id, row);
        }
        // #5898 review (P3): rebuild the O(1) membership set the
        // pre-#5744 code had — a per-stored-block Array.some over the
        // incoming blocks is O(stored×incoming) string compares on the
        // sync record() path that #5744 exists to make cheaper.
        const incomingBlockIds = new Set(input.blocks.map((b) => b.blockId));
        // 2026-11-21 (#7156 incident): see the ingestSession envelopeImport
        // contract — an envelope's block set must not delete or replace a
        // stored lineage it never saw (a 32-block coarse render erased a
        // 103-block fine lineage whose summaries existed nowhere else).
        const skipIncomingBlocks =
            opts?.envelopeImport === true && storedBlocks.size > 0 && input.blocks.length > 0;
        if (skipIncomingBlocks) {
            loggerLog(
                "info",
                `[storage] envelope import for ${s.sessionId}: preserving the stored block lineage (stored ${storedBlocks.size}, incoming ${input.blocks.length} block(s)) — the envelope is a pruned render, possibly from another writer (#7156, 2026-11-21)`,
            );
        }
        for (const [blockId, stale] of storedBlocks) {
            if (skipIncomingBlocks || incomingBlockIds.has(blockId)) continue;
            // referencing row first, then release (#4242 delete-on-zero)
            host.db.prepare("DELETE FROM blocks WHERE session_id = ? AND block_id = ?").run(s.sessionId, blockId);
            releaseContent(host, stale.summary_hash);
            if (stale.one_hash !== null) releaseContent(host, stale.one_hash);
        }
        // #4316 layer 3: resolve each block's coverage to canonical seq
        // bounds from the append-only transcript. Final absolute seqs exist
        // only here (delta placeholders are renumbered in-transaction), so
        // the pure planner cannot know them. Coverage whose ids have no
        // transcript row (imported pre-fold) stores the -1 "no claim"
        // sentinel — a [0,0] would read back as a REAL claim over seq 0
        // and suppress the seq-0 message (PR #4725 N1); -1 keeps the
        // #4608 CASE guard honest (unknown < 0 → preserve stored bounds).
        // Steady-state detection — every incoming block matches the stored
        // row. Then nothing below can produce a write: the coverage span
        // queries (40-50k covered ids on a long session, 400-600 ms) and
        // the per-block re-stamp loop are both pure overhead.
        let blocksUnchanged = !skipIncomingBlocks && storedBlocks.size === input.blocks.length;
        if (blocksUnchanged) {
            for (const b of input.blocks) {
                const ex = storedBlocks.get(b.blockId);
                const explicitInline = typeof b.summaryBytes === "string" ? b.summaryBytes : null;
                const inlineMatches = explicitInline !== null
                    ? (ex?.summary_bytes !== null && ex?.summary_bytes !== undefined && decodeInlineBlockBytes(ex.summary_bytes) === explicitInline)
                    : (ex?.summary_bytes === null || (ex?.summary_bytes !== undefined && decodeInlineBlockBytes(ex.summary_bytes) === b.summary));
                if (
                    !ex ||
                    ex.start_seq < 0 ||
                    ex.end_seq < 0 ||
                    ex.ord !== b.ord ||
                    ex.tier !== b.tier ||
                    ex.summary_hash !== b.summaryHash ||
                    (ex.one_hash ?? null) !== (b.oneHash ?? null) ||
                    ex.active !== (b.active ? 1 : 0) ||
                    ex.created_at !== b.createdAt ||
                    ex.covered_hash !== b.coveredHash ||
                    ex.payload_json !== b.payloadJson ||
                    (ex.supersedes_block_id ?? null) !== (b.supersedesBlockId ?? null) ||
                    (ex.start_ref ?? null) !== (b.startRef ?? null) ||
                    (ex.end_ref ?? null) !== (b.endRef ?? null) ||
                    !inlineMatches
                ) {
                    blocksUnchanged = false;
                    break;
                }
            }
        }
        // #4801 guard: a retirement/reactivation re-demotes covered ids
        // (the stored bound may no longer be the live one), so always
        // track the retired signature and force the exact path on change.
        if (!skipIncomingBlocks && input.blocks.length > 0) {
            const retiredRow = host.db
                .prepare("SELECT COUNT(*) AS c, COALESCE(MAX(retired_at), 0) AS m FROM messages WHERE session_id = ? AND retired_at IS NOT NULL")
                .get(s.sessionId) as { c: number; m: number };
            const retiredSig = `${Number(retiredRow.c)}:${Number(retiredRow.m)}`;
            if (host.state.retiredCountMemo.get(s.sessionId) !== retiredSig) blocksUnchanged = false;
            setRetiredCountMemo(host, s.sessionId, retiredSig);
        }
        const seqSpanById = new Map<string, [number, number]>();
        const fastBlockBounds = new Map<string, [number, number]>();
        if (!blocksUnchanged && !skipIncomingBlocks && input.blocks.length > 0) {
            // point query over the covered ids only (PR #4725 N3): a
            // full-session scan per save taxed every session with blocks.
            // On verified append-only delta saves, unchanged blocks with valid
            // stored bounds and no overlap with newly appended msg_ids reuse
            // their stored bounds without re-querying the messages table.
            const deltaNewMsgIds = delta !== undefined ? new Set(messages.map((m) => m.msgId)) : null;
            const wanted = new Set<string>();
            for (const b of input.blocks) {
                const ex = storedBlocks.get(b.blockId);
                let covIds: string[] | undefined;
                try {
                    const cov = JSON.parse(b.payloadJson) as { effectiveMessageIds?: string[]; directMessageIds?: string[] };
                    covIds = [...(cov.effectiveMessageIds ?? []), ...(cov.directMessageIds ?? [])];
                } catch { /* malformed payload: no covered ids to resolve */ }
                if (
                    deltaNewMsgIds !== null &&
                    ex !== undefined &&
                    ex.covered_hash === b.coveredHash &&
                    ex.start_seq >= 0 &&
                    ex.end_seq >= 0 &&
                    (!covIds || covIds.every((id) => !deltaNewMsgIds.has(id)))
                ) {
                    fastBlockBounds.set(b.blockId, [ex.start_seq, ex.end_seq]);
                    continue;
                }
                if (covIds) {
                    for (const id of covIds) wanted.add(id);
                }
            }
            // LIVE rows only (#4801 review): block bounds describe what is
            // CURRENTLY covered in the unified replay — getMessages filters
            // retired rows, so a bound spanning a retired generation would
            // claim coverage over rows the replay never serves (a pinned-id
            // edit/rewind leaves the old generation tombstoned while its id
            // is re-covered at a new seq). An id whose rows are all retired
            // yields no span → boundsForCovered demotes it honestly; if that
            // empties the whole claim the -1 sentinel preserves stored bounds (#4608).
            const wantedIds = Array.from(wanted);
            for (let i = 0; i < wantedIds.length; i += SEQ_SPAN_QUERY_BATCH) {
                const ids = wantedIds.slice(i, i + SEQ_SPAN_QUERY_BATCH);
                const rows = host.db
                    .prepare(`SELECT msg_id, seq FROM messages WHERE session_id = ? AND msg_id IN (${ids.map(() => "?").join(", ")}) AND retired_at IS NULL`)
                    .all(s.sessionId, ...ids) as Array<{ msg_id: string; seq: number }>;
                for (const r of rows) {
                    const cur = seqSpanById.get(r.msg_id);
                    if (!cur) seqSpanById.set(r.msg_id, [r.seq, r.seq]);
                    else {
                        if (r.seq < cur[0]) cur[0] = r.seq;
                        if (r.seq > cur[1]) cur[1] = r.seq;
                    }
                }
            }
        }
        const boundsForCovered = (payloadJson: string): [number, number] => {
            let lo = Number.POSITIVE_INFINITY;
            let hi = -1;
            try {
                const cov = JSON.parse(payloadJson) as { effectiveMessageIds?: string[]; directMessageIds?: string[] };
                for (const id of [...(cov.effectiveMessageIds ?? []), ...(cov.directMessageIds ?? [])]) {
                    const sp = seqSpanById.get(id);
                    if (!sp) continue;
                    if (sp[0] < lo) lo = sp[0];
                    if (sp[1] > hi) hi = sp[1];
                }
            } catch { /* malformed payload: keep the no-claim sentinel */ }
            return hi < 0 ? [-1, -1] : [lo, hi];
        };
        const blocksUpsert = host.db.prepare(
            `INSERT INTO blocks (block_id, session_id, ord, start_seq, end_seq, start_ref, end_ref, tier,
               summary_hash, one_hash, supersedes_block_id, active, created_at, covered_hash, payload_json,
               summary_bytes, start_msgid, end_msgid)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(session_id, block_id) DO UPDATE SET
                ord = excluded.ord,
                start_seq = CASE WHEN excluded.start_seq >= 0 THEN excluded.start_seq ELSE blocks.start_seq END,
                end_seq = CASE WHEN excluded.end_seq >= 0 THEN excluded.end_seq ELSE blocks.end_seq END,
                start_ref = excluded.start_ref, end_ref = excluded.end_ref, tier = excluded.tier,
                summary_hash = excluded.summary_hash, one_hash = excluded.one_hash,
                supersedes_block_id = excluded.supersedes_block_id, active = excluded.active,
                created_at = excluded.created_at, covered_hash = excluded.covered_hash,
                payload_json = excluded.payload_json,
                summary_bytes = excluded.summary_bytes,
                start_msgid = COALESCE(excluded.start_msgid, blocks.start_msgid),
                end_msgid = COALESCE(excluded.end_msgid, blocks.end_msgid)`,
        );
        for (const b of input.blocks) {
            if (blocksUnchanged || skipIncomingBlocks) continue;
            const [bStartSeq, bEndSeq] = fastBlockBounds.get(b.blockId) ?? boundsForCovered(b.payloadJson);
            const ex = storedBlocks.get(b.blockId);
            const bStartMsgid = ex?.start_msgid ?? null;
            const bEndMsgid = ex?.end_msgid ?? null;
            const explicitInline = typeof b.summaryBytes === "string" ? b.summaryBytes : null;
            const inlineSummaryUnchanged = explicitInline !== null
                ? (ex?.summary_bytes !== null && ex?.summary_bytes !== undefined && decodeInlineBlockBytes(ex.summary_bytes) === explicitInline)
                : (ex?.summary_bytes === null || (ex?.summary_bytes !== undefined && decodeInlineBlockBytes(ex.summary_bytes) === b.summary));
            if (ex &&
                ex.ord === b.ord &&
                (bStartSeq < 0 || bStartSeq === ex.start_seq) &&
                (bEndSeq < 0 || bEndSeq === ex.end_seq) &&
                (ex.start_ref ?? null) === (b.startRef ?? null) &&
                (ex.end_ref ?? null) === (b.endRef ?? null) &&
                ex.tier === b.tier &&
                ex.summary_hash === b.summaryHash &&
                (ex.one_hash ?? null) === (b.oneHash ?? null) &&
                (ex.supersedes_block_id ?? null) === b.supersedesBlockId &&
                ex.active === (b.active ? 1 : 0) &&
                ex.created_at === b.createdAt &&
                ex.covered_hash === b.coveredHash &&
                ex.payload_json === b.payloadJson &&
                inlineSummaryUnchanged &&
                (ex.start_msgid ?? null) === bStartMsgid &&
                (ex.end_msgid ?? null) === bEndMsgid) {
                continue;
            }
            const summaryHash = putContent(host, b.summary, b.summaryHash);
            const oneHash = b.one === null ? null : putContent(host, b.one, b.oneHash ?? undefined);
            // Re-ingest of the same block id replaces the row (dry-run
            // idempotence). Refcount math must distinguish identical
            // re-ingest (bump then undo) from a true replacement (release
            // the old hash, keep the new bump) — otherwise identical
            // re-ingest drives the surviving refcount to zero.
            // #4242: redirect the row BEFORE the undo/release so a
            // released-to-zero old hash is no longer FK-referenced by
            // this blocks row when the content DELETE fires. The
            // identical-re-ingest undo (same hash) is a pure -1
            // against the +1 bump and cannot reach zero while the row
            // itself holds the reference.
            // Re-saves bind the TRANSCRIPT-resolved bounds, never the
            // plan-local b.startSeq/endSeq: those are positions in THIS
            // plan's log, and once a covered id's old generation is
            // tombstoned (an in-place edit lands the new one past
            // max(seq)) they no longer coincide with absolute seqs —
            // writing them would clobber the durable interval with
            // plan-relative numbers.
            blocksUpsert.run(
                b.blockId,
                s.sessionId,
                b.ord,
                bStartSeq,
                bEndSeq,
                b.startRef,
                b.endRef,
                b.tier,
                summaryHash,
                oneHash,
                b.supersedesBlockId,
                b.active ? 1 : 0,
                b.createdAt,
                b.coveredHash,
                b.payloadJson,
                explicitInline !== null ? encodeInlineBlockBytes(explicitInline) : null,
                bStartMsgid,
                bEndMsgid,
            );
            if (ex) {
                if (ex.summary_hash === summaryHash) releaseContent(host, summaryHash);
                else releaseContent(host, ex.summary_hash);
                if (ex.one_hash !== null) {
                    if (ex.one_hash === oneHash && oneHash !== null) releaseContent(host, oneHash);
                    else releaseContent(host, ex.one_hash);
                }
            }
        }

        // dead_refs: tombstones can be LIFTED (backing message
        // reappears) — the array is authoritative, so rows at ords the
        // incoming set no longer covers are stale and must go.
        host.db.prepare("DELETE FROM dead_refs WHERE session_id = ? AND ord >= ?").run(s.sessionId, input.deadRefs.length);
        for (const d of input.deadRefs) {
            host.db
                .prepare(
                    "INSERT INTO dead_refs (session_id, ord, ref, ref_num, recorded_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(session_id, ord) DO UPDATE SET ref = excluded.ref, ref_num = excluded.ref_num, recorded_at = excluded.recorded_at",
                )
                .run(s.sessionId, d.ord, d.ref, d.refNum, d.recordedAt);
        }

        // refs: the incoming array is AUTHORITATIVE — native compaction
        // and the #2695 zombie reap renumber byRaw/byRef (survivors move
        // to lower ords, pruned ids vanish). One indexed read of the
        // stored set, an in-memory diff, and writes ONLY for what changed;
        // steady-state saves reuse the refsSyncMemo digest+stamp shortcut.
        // Precondition (guaranteed by producers): a surviving raw_id's ord
        // never increases between saves.
        const refsParts: string[] = new Array(input.refs.length);
        let refsMaxOrd = -1;
        for (let i = 0; i < input.refs.length; i++) {
            const r = input.refs[i];
            if (r.ord > refsMaxOrd) refsMaxOrd = r.ord;
            refsParts[i] = `${r.ord}\u0000${r.rawId}\u0000${r.ref}\u0000${r.refNum ?? ""}`;
        }
        const refsDigest = sha256Hex(refsParts.join("\u0001"));
        const refsStampRow = host.db
            .prepare("SELECT COUNT(*) AS c, COALESCE(MAX(ord), -1) AS m FROM refs WHERE session_id = ?")
            .get(s.sessionId) as { c: number; m: number };
        const refsStamp = `${Number(refsStampRow.c)}:${Number(refsStampRow.m)}`;
        const refsMemo = host.state.refsSyncMemo.get(s.sessionId);
        const refsUnchanged =
            refsMemo !== undefined && refsMemo.digest === refsDigest && refsMemo.stamp === refsStamp;
        if (!refsUnchanged) {
            const oldRefs = new Map<string, { ord: number; ref: string; refNum: number | null }>();
            for (const row of host.db
                .prepare("SELECT raw_id, ord, ref, ref_num FROM refs WHERE session_id = ?")
                .all(s.sessionId) as Array<{ raw_id: string; ord: number; ref: string; ref_num: number | null }>) {
                oldRefs.set(row.raw_id, { ord: row.ord, ref: row.ref, refNum: row.ref_num });
            }
            const goneRefIds: string[] = [];
            const touchedRefs: RefRow[] = [];
            for (const r of input.refs) {
                const o = oldRefs.get(r.rawId);
                if (!o || o.ord !== r.ord || o.ref !== r.ref || o.refNum !== r.refNum) {
                    touchedRefs.push(r);
                } else {
                    oldRefs.delete(r.rawId); // matched and unmodified — consume it
                }
            }
            for (const rawId of oldRefs.keys()) goneRefIds.push(rawId);
            if (goneRefIds.length > 0) {
                const perChunk = REF_STMT_MAX_PARAMS - 1; // reserve the leading session_id slot
                for (let i = 0; i < goneRefIds.length; i += perChunk) {
                    const ids = goneRefIds.slice(i, i + perChunk);
                    host.db
                        .prepare(
                            "DELETE FROM refs WHERE session_id = ? AND raw_id IN (" + ids.map(() => "?").join(", ") + ")",
                        )
                        .run(s.sessionId, ...ids);
                }
            }
            if (touchedRefs.length > 0) {
                const colsPerRow = 5;
                const perChunk = Math.floor(REF_STMT_MAX_PARAMS / colsPerRow);
                for (let i = 0; i < touchedRefs.length; i += perChunk) {
                    const rows = touchedRefs.slice(i, i + perChunk);
                    const params: unknown[] = [];
                    for (const r of rows) params.push(s.sessionId, r.ord, r.rawId, r.ref, r.refNum);
                    host.db
                        .prepare(
                            "INSERT INTO refs (session_id, ord, raw_id, ref, ref_num) VALUES " +
                                rows.map(() => "(?, ?, ?, ?, ?)").join(", ") +
                                " ON CONFLICT(session_id, raw_id) DO UPDATE SET ord = excluded.ord, ref = excluded.ref, ref_num = excluded.ref_num",
                        )
                        .run(...params);
                }
            }
            host.state.refsSyncMemo.set(s.sessionId, {
                digest: refsDigest,
                stamp: `${input.refs.length}:${refsMaxOrd}`,
            });
            if (host.state.refsSyncMemo.size > 128) {
                const oldest = host.state.refsSyncMemo.keys().next();
                if (!oldest.done) host.state.refsSyncMemo.delete(oldest.value);
            }
        }

        // ccr_entries: the content store is a map whose keys can be
        // dropped — the final state must be EXACTLY the incoming set.
        // #5744: skip unchanged entries; delete changed/absent first, release
        // old hashes (#4242 redirect-then-release), then put+insert changed+new.
        const incomingCcr = new Map<string, CcrEntryRow>();
        for (const e of input.ccrEntries) incomingCcr.set(e.key, e);
        const storedCcr = host.db
            .prepare("SELECT ord, ccr_key, content_hash, orig_hash FROM ccr_entries WHERE session_id = ?")
            .all(s.sessionId) as Array<{ ord: number; ccr_key: string; content_hash: string; orig_hash: string | null }>;
        const changedCcrKeys: string[] = [];
        const unchangedCcrKeys = new Set<string>();
        const releasedOldCcrHashes: string[] = [];
        for (const row of storedCcr) {
            const inc = incomingCcr.get(row.ccr_key);
            if (!inc) {
                changedCcrKeys.push(row.ccr_key);
                releasedOldCcrHashes.push(row.content_hash);
                if (row.orig_hash !== null) releasedOldCcrHashes.push(row.orig_hash);
                continue;
            }
            // #6785 step 6: the orig half joins the unchanged test — a
            // pre-step-6 row (orig NULL) or an archived-restore row
            // re-puts its original on the next save and self-heals.
            if (row.ord !== inc.ord || row.content_hash !== inc.contentHash || row.orig_hash !== inc.origHash) {
                changedCcrKeys.push(row.ccr_key);
                releasedOldCcrHashes.push(row.content_hash);
                if (row.orig_hash !== null) releasedOldCcrHashes.push(row.orig_hash);
            } else {
                unchangedCcrKeys.add(row.ccr_key);
            }
        }
        if (changedCcrKeys.length > 0) {
            for (let i = 0; i < changedCcrKeys.length; i += SEQ_SPAN_QUERY_BATCH) {
                const keys = changedCcrKeys.slice(i, i + SEQ_SPAN_QUERY_BATCH);
                host.db
                    .prepare(`DELETE FROM ccr_entries WHERE session_id = ? AND ccr_key IN (${keys.map(() => "?").join(", ")})`)
                    .run(s.sessionId, ...keys);
            }
        }
        for (const hash of releasedOldCcrHashes) releaseContent(host, hash);
        let insertCcrStmt: ReturnType<SqliteDatabase["prepare"]> | null = null;
        for (const e of input.ccrEntries) {
            if (unchangedCcrKeys.has(e.key)) continue;
            const hash = putContent(host, e.content, e.contentHash);
            const orig = e.origContent === null ? null : putContent(host, e.origContent, e.origHash ?? undefined);
            insertCcrStmt ??= host.db.prepare(
                "INSERT INTO ccr_entries (session_id, ord, ccr_key, content_hash, orig_hash) VALUES (?, ?, ?, ?, ?)",
            );
            insertCcrStmt.run(s.sessionId, e.ord, e.key, hash, orig);
        }
        return true;
    });
    let ok = false;
    try {
        ok = runIngest();
    } finally {
        // A throw rolls the transaction back but skips the explicit
        // `ok === false` cleanup, leaving the caches holding values the
        // database no longer has; the next successful save would then
        // skip writing them.
        if (!ok) {
            host.state.stateFieldCache.delete(s.sessionId);
            host.state.coldBlobCache.delete(s.sessionId);
            host.state.refsSyncMemo.delete(s.sessionId);
            host.state.retiredCountMemo.delete(s.sessionId);
        }
    }
    if (ok) {
        host.state.webSummaryCache.delete(s.sessionId);
        maybeCheckpointWal(host, opts?.deferWalCheckpoint === true);
    }
    return ok;
}

/** #4316 PR3/3: fork adoption clones the parent's rows wholesale so the
 *  child's cloned kernel refs keep pointing at the same ledger positions
 *  (owner decision 2026-10-22: fork copies every number). The child
 *  session row records the lineage; content/media CAS refcounts are
 *  bumped per copied row. Idempotent: replaying the same clone is a no-op.
 *  throughSeq is inclusive (store seq is 0-based; the endpoint passes the
 *  parent's last live seq — #4730). Returns false when the parent session
 *  has no row (never mirrored — nothing to clone), true otherwise
 *  (including zero-row clones and idempotent replays). With initial, the
 *  child must be new and its snapshot is ingested in this same transaction,
 *  so neither ledger rows nor a half-initialized child survive failure.
 *  An unmirrored parent with initial still creates that snapshot and
 *  returns true, without inventing ledger lineage or copied rows. */
export function cloneSessionRows(
    host: StoreHost,
    parentId: string,
    childId: string,
    throughSeq: number,
    initial?: IngestSessionInput,
): boolean {
    if (initial && initial.session.sessionId !== childId) throw new Error("cloneSessionRows: initial session does not match child");
    if (parentId === childId) throw new Error("cloneSessionRows: conflicting fork lineage (child equals parent)");
    return host.db.transaction(() => {
        const existing = getSessionRow(host, childId);
        if (initial && existing !== null) throw new Error("cloneSessionRows: conflicting fork lineage (child already exists)");
        const parent = getSessionRow(host, parentId);
        if (parent === null) {
            if (!initial) return false;
            if (!host.ingestSession(initial, undefined, { completeLog: true })) throw new Error("cloneSessionRows: initial child ingest failed");
            return true;
        }
        if (existing !== null) {
            // The pair, not the presence of messages, identifies a replay.
            // Empty clones are completed clones too; never reparent them.
            if (existing.parentSessionId !== null || existing.forkPointSeq !== null) {
                if (existing.parentSessionId === parentId && existing.forkPointSeq === throughSeq) return true;
                throw new Error("cloneSessionRows: conflicting fork lineage");
            }
            const already = host.db
                .prepare("SELECT COUNT(*) AS n FROM messages WHERE session_id = ?")
                .get(childId) as Record<string, unknown>;
            if ((already.n as number) > 0) throw new Error("cloneSessionRows: conflicting fork lineage (child already has messages)");
        }
        host.db
            .prepare(
                `INSERT INTO messages (session_id, seq, msg_id, ref, ref_num, role, kind, content_hash, identity, retired_at, ts)
                 SELECT ?, seq, msg_id, ref, ref_num, role, kind, content_hash, identity, retired_at, ts FROM messages
                 WHERE session_id = ? AND seq <= ?`,
            )
            .run(childId, parentId, throughSeq);
        host.db
            .prepare(
                `INSERT INTO message_media (session_id, seq, media_hash)
                 SELECT ?, seq, media_hash FROM message_media
                 WHERE session_id = ? AND seq <= ?`,
            )
            .run(childId, parentId, throughSeq);
        // One refcount bump per COPIED ROW — the same discipline as the
        // insert path (putContent per landed row) and every release path
        // (deleteSession/gc/retire release per row).
        const hashes = host.db
            .prepare("SELECT content_hash AS h FROM messages WHERE session_id = ?")
            .all(childId) as Record<string, unknown>[];
        for (const row of hashes) putContentRef(host, row.h as string);
        const media = host.db
            .prepare("SELECT media_hash AS h FROM message_media WHERE session_id = ?")
            .all(childId) as Record<string, unknown>[];
        for (const row of media) putContentRef(host, row.h as string);
        host.db
            .prepare(
                `INSERT INTO sessions (session_id, created_at, updated_at, parent_session_id, fork_point_seq, fork_egress_watermark)
                 VALUES (?, ?, ?, ?, ?, NULL)
                 ON CONFLICT(session_id) DO UPDATE SET
                   parent_session_id = excluded.parent_session_id,
                   fork_point_seq = excluded.fork_point_seq,
                   fork_egress_watermark = NULL`,
            )
            .run(childId, Date.now(), Date.now(), parentId, throughSeq);
        if (initial && !host.ingestSession(initial, undefined, { completeLog: true })) throw new Error("cloneSessionRows: initial child ingest failed");
        return true;
    });
}
