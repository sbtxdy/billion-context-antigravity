/**
 * Unified storage read-path reconstruction and pure message-serialization
 * helpers split out of src/storage/ingest.ts.
 */

import type { CoreMessage } from "acp-kernel";
import type { BlockView } from "../session.js";
import type { LegacySessionLike } from "./ingest.js";
import { type CcrLedgerRow, hydrateSlimCcrStore, isEmptyStateValue } from "./slim.js";
import { log as loggerLog } from "../logger.js";
import { identityOfStoredContent } from "./identity.js";
import { COMPRESSION_STATE_FIELDS as MERGE_STATE_FIELDS } from "../state-hydration.js";

/** Adapts any Session-shaped object (persist loadSync output) to the
 *  ingest input type. Structural on purpose: no import of src/session.ts
 *  (avoids a module cycle through persist.ts). */
export function toLegacyLike(s: {
    id: string;
    createdAt: number;
    lastSeen: number;
    meta: Record<string, unknown>;
    stats: Record<string, unknown>;
    metadata: Record<string, unknown>;
    state: unknown;
    blockContents: LegacySessionLike["blockContents"];
    lastMessages?: LegacySessionLike["lastMessages"];
    lastMessagesFolded?: boolean;
    pluginSnapshot?: LegacySessionLike["pluginSnapshot"];
    decompositionLog?: LegacySessionLike["decompositionLog"];
    contentStore?: LegacySessionLike["contentStore"];
}): LegacySessionLike {
    return {
        id: s.id,
        createdAt: s.createdAt,
        lastSeen: s.lastSeen,
        meta: s.meta,
        stats: s.stats,
        metadata: s.metadata,
        state: s.state as unknown as LegacySessionLike["state"],
        blockContents: s.blockContents,
        lastMessages: s.lastMessages,
        lastMessagesFolded: s.lastMessagesFolded,
        pluginSnapshot: s.pluginSnapshot,
        decompositionLog: s.decompositionLog,
        contentStore: s.contentStore,
    };
}

/** #4313: storage serialization of a message — ts rides the dedicated
 *  column, NEVER the content bytes: stored content stays byte-identical to
 *  what a pre-feature save wrote for the same logical message, so content
 *  hash / identity / boundary probes cannot churn when stamps attach.
 *  ts is appended last by its producers (stamper node, row hydration), so
 *  deleting it restores the pre-feature key order exactly. */
export function serializeForStore(m: CoreMessage): string {
    if (m.ts === undefined && m.toolPolicy === undefined) return stringifyForStore(m);
    const copy = { ...m };
    delete copy.ts;
    // The policy view comes from paired wire calls. Never persist it, duplicate
    // call arguments on result rows or change the content hash of old sessions.
    delete copy.toolPolicy;
    return stringifyForStore(copy);
}

export function identityForStore(m: CoreMessage, content: string): string {
    try {
        return identityOfStoredContent(content);
    } catch (err) {
        if (err instanceof RangeError) {
            throw new RangeError(`message ${m.id}: nesting too deep for JSON serialization (engine call-stack overflow) — remove or flatten this message to unblock the unified store`);
        }
        throw err;
    }
}

/** #5627: V8's serializer recurses into arbitrarily nested data, so a
 *  pathologically nested message dies as the generic "Maximum call stack
 *  size exceeded" naming nothing. Re-throw naming the OFFENDING MESSAGE so
 *  the failure forensics point at the exact row to remove or flatten. */
function stringifyForStore(m: CoreMessage): string {
    try {
        return JSON.stringify(m);
    } catch (err) {
        if (err instanceof RangeError) {
            throw new RangeError(`message ${m.id}: nesting too deep for JSON serialization (engine call-stack overflow) — remove or flatten this message to unblock the unified store`);
        }
        throw err;
    }
}

/** Rebuilds the legacy load view from unified rows alone. */
/** Digest/enrichment symmetry (#2960 R2.2): sessions MAY carry state.blocks
 *  entries with no blockContents map slot (hand-built records, web seeds —
 *  real compression always populates both). planIngest synthesizes a view for
 *  such blocks ({text: block.summary, count: 0}, one: null) so the index can
 *  replay every block row; the replay side (loadLegacyView) then shows MORE
 *  than the sparse original and the shadow digest would false-alarm. The
 *  expect leg must apply the same completion — single source, both legs. */
export function completeBlockContents(
    views: Map<string, { one: BlockView | null; full: BlockView }>,
    blocks: ReadonlyArray<{ blockId: string; summary?: string | undefined }>,
): Map<string, { one: BlockView | null; full: BlockView }> {
    if (blocks.length === 0 || (views.size >= blocks.length && blocks.every((b) => views.has(b.blockId)))) return views;
    const out = new Map(views);
    for (const b of blocks) {
        if (!out.has(b.blockId)) out.set(b.blockId, { one: null, full: (b.summary === undefined ? { count: 0 } : { text: b.summary, count: 0 }) as BlockView });
    }
    return out;
}

interface LegacyViewRows {
    session: {
        sessionId: string;
        createdAt: number;
        updatedAt: number;
        nextBlockId: number;
        nextRunId: number;
        metaJson: string;
        statsJson: string;
        metadataJson: string;
        kstateJson: string;
        tailJson: string;
        ccrJson: string | null;
        orphansJson?: string | null;
    };
    messages: { seq: number; msgId: string; ref: string | null; content: string }[];
    blocks: { blockId: string; summary: string; one: string | null; payloadJson: string }[];
    deadRefs: { ord: number; ref: string }[];
    refs: { ord: number; rawId: string; ref: string }[];
}

interface LegacyView {
    id: string;
    createdAt: number;
    lastSeen: number;
    meta: Record<string, unknown>;
    stats: Record<string, unknown>;
    metadata: Record<string, unknown>;
    state: Record<string, unknown>;
    blockContents: Map<string, { one: BlockView | null; full: BlockView }>;
    lastMessages?: CoreMessage[];
    lastMessagesFolded?: boolean;
    pluginSnapshot?: CoreMessage[];
    contentStore?: LegacySessionLike["contentStore"];
    /** #4390: tail/pluginSnapshot pointers whose backing row is missing. */
    tailGaps?: number;
}

type BlockContents = LegacyView["blockContents"];

/** Shared by full-view and resident-field reads; each page is released after parsing. */
export function appendBlockContents(contents: BlockContents, rows: Pick<LegacyViewRows["blocks"][number], "blockId" | "summary" | "one">[]): void {
    for (const b of rows) {
        contents.set(b.blockId, {
            one: b.one === null ? null : (JSON.parse(b.one) as BlockView),
            full: JSON.parse(b.summary) as BlockView,
        });
    }
}

export function mergeOrphanBlockContents(contents: BlockContents, orphansJson: string | null | undefined): void {
    // Reaped originals survive without resurrecting their state.blocks rows.
    if (orphansJson !== null && orphansJson !== undefined && orphansJson !== "") {
        try {
            const orphans = JSON.parse(orphansJson) as Record<string, { one: BlockView | null; full: BlockView }>;
            for (const [blockId, view] of Object.entries(orphans)) {
                if (!contents.has(blockId)) contents.set(blockId, view);
            }
        } catch {
            // corrupt journal → skip; the JSON envelope still carries the text
        }
    }
}

/** Incremental cold-load assembly keeps raw CAS strings to one page at a time. */
export class LegacyViewBuilder {
    readonly messageSeqs: number[];
    private readonly tail: {
        pluginSnapshotSeqs: number[] | null;
        tailSeqs: number[] | null;
        tailFolded: boolean;
    };
    private readonly state: Record<string, unknown> = {};
    private readonly blocks: unknown[] = [];
    private readonly blockContents: BlockContents = new Map();
    private readonly messagesBySeq = new Map<number, CoreMessage>();
    private ccrRows: readonly CcrLedgerRow[] = [];
    private orphanViews?: Record<string, { one: unknown; full: unknown }>;
    private stateFieldsRows: Record<string, string> | null = null;
    /** The kstate column as stored — needed by applyStateFieldsRows to
     *  tell an older build's default from a value written after the rows
     *  (#7574 rollback). */
    private columnKstate: Record<string, unknown> = {};

    private readonly session: LegacyViewRows["session"];

    constructor(
        session: LegacyViewRows["session"],
        refs: LegacyViewRows["refs"],
        deadRefs: LegacyViewRows["deadRefs"],
    ) {
        this.session = session;
        const kstate = JSON.parse(session.kstateJson) as Record<string, unknown>;
        this.columnKstate = kstate;
        this.tail = JSON.parse(session.tailJson);
        this.messageSeqs = [...new Set([...(this.tail.tailSeqs ?? []), ...(this.tail.pluginSnapshotSeqs ?? [])])];

        // messageRefs rebuilt from the ref ledger verbatim: ord preserves the
        // persisted map's key order (digest-sensitive), and ghost ids survive
        // even though no message row backs them (#2362 Kernel Contract).
        const byRaw: Record<string, string> = {};
        const byRef: Record<string, string> = {};
        for (const r of refs) {
            byRaw[r.rawId] = r.ref;
            // "BLOCKED" is a byRaw-only token: the in-memory map keeps the
            // inverse projection strictly mNNNNN→rawId. Admitting it into byRef
            // mints a key the persisted state never had (#2671 soak: sub-agent
            // sessions with protected messages drifted on every save).
            if (r.ref !== "BLOCKED" && byRef[r.ref] === undefined) byRef[r.ref] = r.rawId;
        }

        const state = this.state;
        for (const field of MERGE_STATE_FIELDS) {
            switch (field) {
                case "blocks":
                    state.blocks = this.blocks;
                    break;
                case "messageRefs":
                    state.messageRefs = { byRaw, byRef };
                    break;
                case "deadRefs":
                    state.deadRefs = deadRefs.length > 0 ? deadRefs.map((d) => d.ref) : undefined;
                    break;
                case "nextBlockId":
                    state.nextBlockId = session.nextBlockId;
                    break;
                case "nextRunId":
                    state.nextRunId = session.nextRunId;
                    break;
                default:
                    // #6785 step 8: row-backed fields ride state_fields and
                    // are overlaid at finish() (addStateFields); the legacy
                    // column (pre-upgrade rows) still carries them, so the
                    // column value is the base either way.
                    if (kstate[field] !== undefined) state[field] = kstate[field];
                    break;
            }
        }
    }

    /** #6785 step 8: the unbounded CompressionState field rows (state_fields
     *  table). Call AFTER constructing, BEFORE finish(); rows overlay the
     *  column values (legacy sessions have no rows → column serves). */
    addStateFields(fields: Record<string, string>): void {
        this.stateFieldsRows = fields;
    }

    /** #6785 step 8: apply the row-backed state fields OVER the column
     *  values (rows win; corrupt row → column value, if any, stays).
     *  #7574 (rollback): a build that predates the rows does not know the
     *  nine fields moved out of the column — it loads a session WITHOUT
     *  them and writes the column back. When this build returns, a column
     *  that carries one of the fields means "written by the older build
     *  after the rows": a NON-EMPTY column value is newer than the row
     *  (something was added while the older build ran) and stays; an EMPTY
     *  one (the older build's default) gives way to the row, which still
     *  holds the value from before. Every row used to win unconditionally,
     *  so a rule or a token-snapshot entry added while the older build ran
     *  silently vanished on the next load. */
    private applyStateFieldsRows(): void {
        if (this.stateFieldsRows === null) return;
        for (const [field, valueJson] of Object.entries(this.stateFieldsRows)) {
            let value: unknown;
            try {
                value = JSON.parse(valueJson);
            } catch { continue; /* corrupt row → column value (if any) stays */ }
            const column = this.columnKstate[field];
            if (column !== undefined && !isEmptyStateValue(column)) continue;
            this.state[field] = value;
        }
    }

    addBlocks(rows: LegacyViewRows["blocks"]): void {
        for (const b of rows) this.blocks.push(JSON.parse(b.payloadJson));
        appendBlockContents(this.blockContents, rows);
    }

    addMessages(rows: LegacyViewRows["messages"]): void {
        for (const m of rows) this.messagesBySeq.set(m.seq, JSON.parse(m.content) as CoreMessage);
    }

    /** #6785 step 6: the ccr_entries ledger (CAS content) that backs a slim
     *  ccr_json envelope — finish() hydrates the store from these rows. */
    addCcrEntries(rows: readonly CcrLedgerRow[]): void {
        this.ccrRows = rows;
    }

    /** #6785 step 7: the merged orphan journal (orphan_blocks table ∪
     *  legacy column, pre-merged by the caller). finish() merges these into
     *  blockContents INSTEAD of sessions.orphans_json once provided.
     *  undefined = not provided (callers without table access fall back to
     *  the column). */
    addOrphanViews(views: Record<string, { one: unknown; full: unknown }>): void {
        this.orphanViews = views;
    }

    finish(): LegacyView {
        const s = this.session;
        const tail = this.tail;
        this.applyStateFieldsRows();
        // #6785 step 7: the table-backed journal (addOrphanViews) wins over
        // the legacy orphans_json column; no views fed ⇒ column fallback.
        if (this.orphanViews !== undefined) {
            if (Object.keys(this.orphanViews).length > 0) mergeOrphanBlockContents(this.blockContents, JSON.stringify(this.orphanViews));
        } else {
            mergeOrphanBlockContents(this.blockContents, s.orphansJson);
        }
        // #4390: a tail pointer whose row is gone used to be silently filtered
        // out — the view shrank with no trace. Count the gaps so callers can
        // warn (persist logs them); the surviving members still load.
        let tailGaps = 0;
        const resolveSeqs = (seqs: number[]): CoreMessage[] => {
            const out: CoreMessage[] = [];
            for (const seq of seqs) {
                const m = this.messagesBySeq.get(seq);
                if (m === undefined) tailGaps++;
                else out.push(m);
            }
            return out;
        };
        const lastMessages = tail.tailSeqs ? resolveSeqs(tail.tailSeqs) : undefined;
        const pluginSnapshot = tail.pluginSnapshotSeqs ? resolveSeqs(tail.pluginSnapshotSeqs) : undefined;

        const out: LegacyView = {
            id: s.sessionId,
            createdAt: s.createdAt,
            lastSeen: s.updatedAt,
            tailGaps,
            meta: JSON.parse(s.metaJson),
            stats: JSON.parse(s.statsJson),
            metadata: JSON.parse(s.metadataJson),
            state: this.state,
            blockContents: this.blockContents,
            lastMessages,
            lastMessagesFolded: tail.tailFolded,
        };
        if (pluginSnapshot) out.pluginSnapshot = pluginSnapshot;
        out.contentStore = resolveCcrContentStore(s.ccrJson, this.ccrRows, s.sessionId);
        return out;
    }
}

/**
 * #6785 step 6: the ONE definition of "what does a sessions.ccr_json column
 * mean" — shared by the builder (finish), the verifier header and
 * loadLegacyView, so the slim/full/legacy degradation rule cannot drift
 * between legs. Slim envelope → hydrate from the CAS-backed ledger; a slim
 * row whose ledger is empty or still carries legacy NULL-orig rows is an
 * inconsistency: no store (the file lane still has it), never a partial one.
 * Full (pre-step-6) envelopes parse verbatim. Corrupt JSON → undefined.
 *
 * #7574: no longer a SILENT degradation. The one way this shape arises in
 * practice is a rollback: an older build (everything before the unified
 * storage) parses the slim column as if it were the old full envelope, so
 * its save rewrites the ledger rows to the bare `{ hash }` stubs it saw and
 * drops the link to the original text. Those texts cannot be linked back —
 * the session loads without its content store and the log says why (the
 * nine row-backed state fields DO come back, see applyStateFieldsRows).
 */
export function resolveCcrContentStore(
    ccrJson: string | null,
    ccrRows: readonly CcrLedgerRow[],
    sessionId = "?",
): LegacyView["contentStore"] {
    if (ccrJson === null) return undefined;
    try {
        const head = JSON.parse(ccrJson) as { ccrSlim?: number };
        if (head.ccrSlim === 1) {
            const store = hydrateSlimCcrStore(JSON.parse(ccrJson) as Parameters<typeof hydrateSlimCcrStore>[0], ccrRows);
            if (store === null && ccrRows.length > 0) {
                const linkDropped = ccrRows.some((r) => r.origContent === null);
                loggerLog("warn", `[storage] session=${sessionId}: the content store could not be rebuilt from its ${ccrRows.length} ledger row(s) (${linkDropped
                    ? "the rows carry no original text — this is what an older build leaves behind after it saved this session; those tool-output and file-read texts cannot be restored"
                    : "a body the content table no longer has, or a key the ledger no longer lists"}) — the session is loaded without it`);
            }
            return store ?? undefined;
        }
        return JSON.parse(ccrJson) as LegacyView["contentStore"];
    } catch {
        return undefined;
    }
}

/** Compatibility wrapper for callers that already hold all rows. */
export function loadLegacyView(rows: LegacyViewRows, ccrRows?: readonly CcrLedgerRow[], stateFieldsRows?: Record<string, string> | null, orphanViews?: Record<string, { one: unknown; full: unknown }>): LegacyView {
    const builder = new LegacyViewBuilder(rows.session, rows.refs, rows.deadRefs);
    builder.addBlocks(rows.blocks);
    builder.addMessages(rows.messages);
    if (ccrRows) builder.addCcrEntries(ccrRows);
    if (stateFieldsRows) builder.addStateFields(stateFieldsRows);
    if (orphanViews !== undefined) builder.addOrphanViews(orphanViews);
    return builder.finish();
}
