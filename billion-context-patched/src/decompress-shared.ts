import {
    blockDocs,
    collectBlockContent,
    defaultCountTokens,
    markBlockRestoredInline,
    matchToolMessagePattern,
    parseBoundary,
    retrieveByRef,
    retrievedMessageId,
    toolPathOf,
    type CompressionBlock,
    type CompressionCore,
    type CompressionState,
    type Config,
    type CoreMessage,
    type InlineRestoreResult,
    type SearchResult,
} from "acp-kernel";
import { existsSync } from "node:fs";
import { blockContentSnapshot, markDirty, preCompactionArchiveOf, peekSession, findSessionByCanonicalId, type Session } from "./session.js";
import { getStore } from "./persist.js";
import { ccrEnabled, contentStoreOf, retrieveToolName } from "./ccr-store.js";
import { recordFoldReturn, type ReturnFeedback } from "./context-feedback.js";
import { safePrefix } from "./text-safe.js";
import { rankHistoryHits, rankSearchCandidates } from "./search-ranking.js";
import { latestSettingBlock, mentionAt } from "./context-prediction.js";
import { fileHistoryForQuery } from "./file-history-ranking.js";
import { rankArchive } from "./archive-search-index.js";
import { recordSearchDuration } from "./retrieval-metrics.js";
import { decompressInlineCharLimit, spillDecompressBody, toFilePointer } from "./decompress-export.js";
import { toolFail, toolOk, type ProxyToolResult } from "./proxy-tool-result.js";
import { describeRestorable, parseImageRef, type IndexedImage } from "./image-restore.js";

/** Shared ctx shape used by both the chat and responses compress loops. */
export type ProxyToolCtx = {
    core: CompressionCore;
    config: Config;
    messages: CoreMessage[];
    /** Unfolded original history. Loop paths hand the folded view as
     *  `messages`; decompress's cache-miss fallback must scan this instead. */
    compressMessages?: CoreMessage[];
    session: Session;
    log: (msg: string) => void;
};

/** Resolve a decompress request to a result string, honoring the `full` flag
 *  and the cross-round original-content cache on the session.
 *
 *  STATELESS RETRIEVAL: decompress is copy-paste — the block stays active, the
 *  forwarded view keeps folding, the cache is kept (repeat decompresses are
 *  free), and there is no expand/re-fold cycle. The one exception is the
 *  inline whole-block path, which additionally flags the block restoredInline
 *  so a later compress may refold it in place (#1294 P2 / kernel K2) — a
 *  sidecar flag only; ids and refs never move.
 *
 *  - If the block has cached originals (captured at compress time), use the
 *    cached `one` or `full` view per the flag. This is the cross-round-safe
 *    path: ctx.messages only holds the folded view by the time decompress runs.
 *  - Otherwise fall back to collectBlockContent against the unfolded view
 *    (ctx.compressMessages ?? ctx.messages); if that yields nothing, return
 *    the block summary. */
/** A decompress call asks for a range restore only when at least one range
 *  field carries a non-blank value (#1712). */
function hasRangeArgs(args: Record<string, unknown>): boolean {
    const start = typeof args.startId === "string" ? args.startId.trim() : "";
    const end = typeof args.endId === "string" ? args.endId.trim() : "";
    return start !== "" || end !== "";
}

/** Whole blocks return the payload directly. A successful export returns
 *  only a pointer. Ranges travel separately on the ephemeral carrier. */
export function resolveDecompress(
    args: Record<string, unknown>,
    ctx: ProxyToolCtx,
    pending?: ReturnFeedback[],
): ProxyToolResult {
    const wholeBlockResult = (result: ProxyToolResult) => {
        if (result.outcome === "success") recordFoldReturn(ctx.session.metadata, defaultCountTokens(result.text), pending);
        return result;
    };
    // #1995: image recovery is a distinct mode selected by a VALID imageRef — a
    // non-blank string (mNNNNN ref or "list"), independent of blockId/range,
    // intercepted first so an image-ref call never trips the blockId gate below.
    // #2626: key on a NON-BLANK VALUE, not field presence — hosts/models emit
    // ""/whitespace/null for optional fields, and presence-based dispatch hijacked
    // the text path (valid blockId + imageRef:"" returned the image-list receipt
    // instead of restoring the block). Blank/null/undefined ⇒ unspecified → fall
    // through to block/range restore; a non-string non-null value is a loud param
    // error, not a silent default to the image list.
    const ir = args.imageRef;
    if (ir != null && typeof ir !== "string") {
        return toolFail('[decompress FAILED: imageRef must be a string (an mNNNNN ref or "list") — omit it to restore a text block]');
    }
    if (typeof ir === "string" && ir.trim() !== "") {
        return resolveImageRestore(args, ctx);
    }
    const rawBlockId = args.blockId;
    if (typeof rawBlockId !== "string" || rawBlockId.length === 0) {
        return toolFail("[decompress FAILED: blockId is required]");
    }
    const blockId = rawBlockId.trim();
    const block = ctx.core.decompress(blockId, ctx.session.state);
    if (!block) {
        // Removed-from-state blocks (the #2695 reap path, or a future archive
        // that drops blocks) still carry their preCompactionArchive entry: fail
        // with the real reason instead of the misleading "not found" — the
        // model got here by citing a ref from a summary it legitimately saw.
        const selfArchived = preCompactionArchiveOf(ctx.session)[blockId];
        if (selfArchived !== undefined) {
            return toolFail(`[decompress FAILED: block ${blockId} is an archived block (${selfArchived.reason}) — it was removed from live state along with its covered substrate and cannot be restored.]`);
        }
        // A borrowed block belongs to an ancestor, outside this session's fold ledger.
        return resolveDerivedDecompress(args, ctx, blockId);
    }
    const archived = preCompactionArchiveOf(ctx.session);
    if (archived[blockId] !== undefined) {
        return toolFail(`[decompress FAILED: block ${blockId} is a pre-compaction archive — its content was in the history BEFORE the client's native compaction and is no longer reachable (replaced by the client's compaction summary). decompress is unavailable for archived blocks.]`);
    }
    // #1712: blank/whitespace range fields mean "unspecified" — hosts and models
    // emit "" for optional fields, and treating that as a range request produced
    // an unsatisfiable retry loop (fill in a real range → refused in plugin mode).
    if (hasRangeArgs(args)) {
        return resolveDecompressRange(args, ctx, block);
    }

    const full = args.full === true || args.full === "true";
    const cached = blockContentSnapshot(ctx.session.blockContents, block);
    let body: string;
    let count: number;
    if (cached) {
        // Honor the full flag: `one` = direct msgs + nested child summaries,
        // `full` = all original messages. Returning the cached full text
        // unconditionally would break the default one-level semantics.
        // `one === null` means the two views were byte-identical at cache
        // time and deduped to one copy (#401).
        const view = full ? cached.full : (cached.one ?? cached.full);
        body = view.text;
        count = view.count;
    } else {
        const collected = collectBlockContent(ctx.session.state, block, ctx.compressMessages ?? ctx.messages, { full });
        body = collected.text || block.summary;
        count = collected.count;
    }
    // #1336: retrieve-quality proxy — a whole-block restore where a precise
    // path existed (per-message coverage recorded AND CCR armed ⇒ range-restore
    // or targeted acp_retrieve would have sufficed) is the failure shape plan-
    // aware search steering exists to prevent.
    ctx.session.stats.wholeBlockRestores = (ctx.session.stats.wholeBlockRestores ?? 0) + 1;
    if (coveredRefSpan(ctx.session.state, block) !== null && ccrEnabled(ctx.session)) {
        ctx.session.stats.wholeBlockRestoresPreciseAvailable = (ctx.session.stats.wholeBlockRestoresPreciseAvailable ?? 0) + 1;
    }

    const header = `[Block ${blockId} content — ${count} item(s)${full ? ", full" : ""}]`;
    const toFileOut = toFilePointer(args, ctx.log, header, body);
    if (toFileOut !== null) return wholeBlockResult(toFileOut);
    if (body.length > decompressInlineCharLimit(ctx.session)) {
        return wholeBlockResult(spillDecompressBody({ blockId, header, body }));
    }
    // #398/#403 + #1294 P2 wiring (dedup of #1316 × #1298): a successful INLINE
    // whole-block restore hands the block's re-summarization material back to
    // the model via this tool result, and the client keeps tool results in its
    // re-sent history — flag restoredInline so a later compress refolds the
    // block in place (kernel K2) instead of bouncing off "already
    // compressed". The toFile path above returns BEFORE this point and stays
    // byte-identical to pre-refold behavior (no flag, no hint — the material
    // lives in a temp file, not the conversation). Range restores
    // (startId/endId) return partial content and never reach here; inactive
    // blocks can never refold.
    if (!block.active) return wholeBlockResult(toolOk(`${header}\n${body}`));
    // The kernel result is idempotent — a repeat restore recomputes the same
    // span, so the hint stays byte-identical across repeats (old contract:
    // repeat decompress returns identical content). Only the FIRST restore
    // pays the state write + persist.
    const marked = markBlockRestoredInline(ctx.session.state, blockId);
    if (block.restoredInline !== true) {
        ctx.session.state = marked.state;
        markDirty(ctx.session);
        ctx.log(`[acp-decompress-inline] ${blockId}: flagged restoredInline${marked.result?.restoredStartRef ? ` (${marked.result.restoredStartRef}–${marked.result.restoredEndRef})` : ""}`);
    }
    return wholeBlockResult(toolOk(`${header}\n${body}\n\n${refoldHint(blockId, marked.result)}`));
}

// #1995: restore the original pixels of a stripped/folded image by ref. Delivery
// is file-first — images are spilled under <stateDir>/retrieve/img/ at index time
// and their paths returned for the model to open with its read tool — uniform
// across all four wires (no per-protocol inline-image rendering). "list" enumerates
// what is currently restorable instead of writing anything.
function resolveImageRestore(args: Record<string, unknown>, ctx: ProxyToolCtx): ProxyToolResult {
    const index = ctx.session.incomingImageIndex;
    const raw = typeof args.imageRef === "string" ? args.imageRef.trim() : "";
    if (raw === "" || raw.toLowerCase() === "list") {
        if (!index || index.size === 0) {
            return toolOk("[No restorable images right now — this request carries no indexed historical images (the client must resend history bytes for them to be indexed).]");
        }
        const lines = describeRestorable(index);
        return toolOk(`[Restorable images (${lines.length}):]\n${lines.join("\n")}\nRestore one with decompress({ imageRef: "<ref>" }); it is written to a file you open with the read tool.`);
    }
    if (!index) {
        return toolFail(`[decompress FAILED: no image history is indexed for this request — cannot restore "${raw}".]`);
    }
    const parsedRef = parseImageRef(raw);
    if (!parsedRef) {
        return toolFail(`[decompress FAILED: invalid imageRef "${raw}" — pass an mNNNNN ref (or mNNNNN[-k] for multi-image messages) or "list".]`);
    }
    let effectiveBaseRef = parsedRef.baseRef;
    let imgs = index.get(effectiveBaseRef);
    let redirectPrefix = "";
    if ((!imgs || imgs.length === 0) && ctx.session?.state?.messageRefs?.byRef?.[effectiveBaseRef] === undefined) {
        const supersededRaw = ctx.session?.restampSuperseded?.get(effectiveBaseRef);
        const liveRef = supersededRaw !== undefined ? ctx.session?.state?.messageRefs?.byRaw?.[supersededRaw] : undefined;
        const liveImgs = typeof liveRef === "string" && liveRef !== effectiveBaseRef ? index.get(liveRef) : undefined;
        if (liveImgs && liveImgs.length > 0 && typeof liveRef === "string") {
            redirectPrefix = `[Note: #${effectiveBaseRef} -> #${liveRef} after ledger alignment]\n`;
            effectiveBaseRef = liveRef;
            imgs = liveImgs;
        }
    }
    if (!imgs || imgs.length === 0) {
        return toolFail(`[decompress FAILED: no restorable image for ref "${raw}" (it carries no image, is URL-sourced with no stored bytes, or is not in this request's history). Call decompress({ imageRef: "list" }) to see what is available.]`);
    }
    const effectiveRefLabel = parsedRef.index !== undefined ? `${effectiveBaseRef}[-${parsedRef.index}]` : effectiveBaseRef;
    let selected: IndexedImage[];
    if (parsedRef.index !== undefined) {
        if (parsedRef.index < 0 || parsedRef.index >= imgs.length) {
            const available = imgs.map((_, i) => (i === 0 ? effectiveBaseRef : `${effectiveBaseRef}[-${i}]`)).join(", ");
            return toolFail(`[decompress FAILED: image index ${parsedRef.index} is out of range for "${effectiveBaseRef}" (${imgs.length} restorable image(s): ${available}).]`);
        }
        selected = [imgs[parsedRef.index]!];
    } else {
        selected = imgs;
    }
    // Files were spilled at index-time, so restoring is a pure lookup: return the
    // stored paths (verifying presence), never re-decoding or re-writing bytes.
    const paths: string[] = [];
    let missing = 0;
    for (const im of selected) {
        if (existsSync(im.path)) paths.push(im.path);
        else missing++;
    }
    if (paths.length === 0) {
        return toolFail(`[decompress FAILED: the restored image(s) for "${raw}" are no longer on disk (evicted/cleaned since indexing). They will be re-spilled automatically on the next request.]`);
    }
    ctx.log(`[acp-image-restore] ${effectiveRefLabel}: located ${paths.length} image(s) at ${paths.join(", ")}${missing ? ` (${missing} missing)` : ""}`);
    return toolOk(`${redirectPrefix}[Restored ${paths.length} image(s) for ${effectiveRefLabel}:\n${paths.map((p) => `  ${p}`).join("\n")}\nOpen them with the read tool to view the pixels.${missing ? `\n(${missing} image(s) could not be located on disk.)` : ""}]`);
}

// #1294 P2: close the loop on an inline restore — kernel K2 updates the
// inline-restored block IN PLACE when re-compressed (same id, replaced
// summary) instead of rejecting "already compressed". Degrades to a generic
// hint when the kernel could not derive exact refs (e.g. multi-segment span).
function refoldHint(blockId: string, result: InlineRestoreResult | null): string {
    if (result !== null && result.restoredStartRef && result.restoredEndRef) {
        return `Re-fold: call compress("${result.restoredStartRef}–${result.restoredEndRef}", <fresh summary>) → updates block ${blockId} in place (same id, new summary).`;
    }
    return `Re-fold: call compress over the restored messages with a fresh summary → updates block ${blockId} in place (same id, new summary).`;
}

type CoveredRefs = { raws: Array<{ raw: string; num: number }>; text: string };

function refNum(ref: string): number | null {
    const b = parseBoundary(ref);
    return b && b.kind === "message" ? b.numericId : null;
}

function coveredMessages(state: CompressionState, block: CompressionBlock): CoveredRefs | null {
    const byRaw = state.messageRefs.byRaw;
    const raws: Array<{ raw: string; num: number }> = [];
    for (const raw of block.effectiveMessageIds) {
        const ref = byRaw[raw];
        if (!ref) continue;
        const num = refNum(ref);
        if (num === null) continue;
        raws.push({ raw, num });
    }
    if (raws.length === 0) return null;
    raws.sort((a, z) => a.num - z.num);
    const runs: Array<[number, number]> = [];
    for (const { num } of raws) {
        const last = runs[runs.length - 1];
        if (last && num === last[1] + 1) last[1] = num;
        else runs.push([num, num]);
    }
    const fmtRun = ([a, z]: [number, number]) => (a === z ? `m${String(a).padStart(5, "0")}` : `m${String(a).padStart(5, "0")}–m${String(z).padStart(5, "0")}`);
    const head = runs.slice(0, 5);
    const shownCount = head.reduce((n, [a, z]) => n + (z - a + 1), 0);
    const rest = raws.length - shownCount;
    return { raws, text: head.map(fmtRun).join(", ") + (rest > 0 ? ` …+${rest} more` : "") };
}

/** #1179 CCR v2: the message refs a block covers, as compact span text
 *  ("m00044–m00097") plus count — or null when no individual refs are
 *  resolvable (older blocks whose raw ids left the map). */
export function coveredRefSpan(state: CompressionState, block: CompressionBlock): { text: string; count: number } | null {
    const cov = coveredMessages(state, block);
    return cov ? { text: cov.text, count: cov.raws.length } : null;
}

// #1179 CCR v2: range-level restore — return ONLY the block's messages whose
// refs fall within [startId, endId]. The content rides the ephemeral retrieval
// channel: ack now, full text queued as a request-only injection (same id/role
// shape as acp_retrieve injections, structurally excluded from fold space),
// never cached in blockContents. Gated on CCR being armed for the session.
function resolveDecompressRange(args: Record<string, unknown>, ctx: ProxyToolCtx, block: CompressionBlock): ProxyToolResult {
    const startRaw = typeof args.startId === "string" ? args.startId.trim() : "";
    const endRaw = typeof args.endId === "string" ? args.endId.trim() : "";
    if (!startRaw || !endRaw) return toolFail("[decompress FAILED: startId and endId must be given together — pass both mNNNNN refs, or omit both to restore the whole block]");
    if (!ccrEnabled(ctx.session)) {
        // Range restore needs the CCR content store; a CCR-off session has none.
        // In plugin mode the model cannot enable CCR itself (it lives in the
        // proxy's base config — plugin policy is the base block verbatim,
        // #1345), so pointing it at the setting sends it chasing a config it
        // cannot change (#1207 review F3). Give it the working call instead:
        // whole-block restore with just blockId (#1712).
        if (typeof ctx.session.metadata.pluginAgent === "string") {
            return toolFail(`[decompress FAILED: range restore (startId/endId) requires CCR, which this plugin-mode session does not have — omit startId/endId and restore the whole block: {"blockId":"${block.blockId}"}]`);
        }
        return toolFail("[decompress FAILED: range restore (startId/endId) requires CCR — enable compress.ccr.enabled]");
    }
    const resolveSupersededEndpoint = (ref: string): string => {
        const superseded = ctx.session.restampSuperseded;
        if (!superseded || superseded.size === 0) return ref;
        const byRef = ctx.session.state.messageRefs?.byRef;
        const byRaw = ctx.session.state.messageRefs?.byRaw;
        if (!byRef || !byRaw) return ref;
        if (byRef[ref] !== undefined) return ref;
        const rawId = superseded.get(ref);
        if (rawId === undefined) return ref;
        const next = byRaw[rawId];
        return typeof next === "string" && next !== ref && byRef[next] === rawId ? next : ref;
    };
    const startEff = resolveSupersededEndpoint(startRaw);
    const endEff = resolveSupersededEndpoint(endRaw);
    const sb = parseBoundary(startEff);
    const eb = parseBoundary(endEff);
    if (!sb || sb.kind !== "message" || !eb || eb.kind !== "message") {
        return toolFail(`[decompress FAILED: startId/endId must be mNNNNN message refs (got "${startRaw}", "${endRaw}") — block ids (bN) are not valid here]`);
    }
    if (sb.numericId > eb.numericId) return toolFail(`[decompress FAILED: startId ${startEff} is after endId ${endEff} — swap them]`);
    const state = ctx.session.state;
    const cov = coveredMessages(state, block);
    if (!cov) return toolFail(`[decompress FAILED: ${block.blockId} has no per-message coverage recorded (older block) — use plain decompress {blockId} for the whole block]`);
    const pickedSet = new Set(cov.raws.filter(({ num }) => num >= sb.numericId && num <= eb.numericId).map(({ raw }) => raw));
    if (pickedSet.size === 0) return toolFail(`[decompress FAILED: ${block.blockId} covers no messages in ${startEff}–${endEff} (its coverage is ${cov.text})]`);
    const parts: string[] = [];
    let restoredFromStore = 0;
    // [#1283] Per-ref source selection supersedes the all-or-nothing fallback
    // ([#1207 review F1]): store entries are immutable originals (append-only,
    // first write wins, refs never reissued), so the store wins whenever it has
    // the ref and the exec-time view is only the fallback (pre-CCR folds have
    // no entries). The old zero-items gate assumed view/store mutual exclusion
    // per ref that nothing enforces — a covered ref left visible in the view
    // contributed its view text, which for arrival-stored refs is the 📦
    // placeholder, not the original, and a partially visible span silently
    // dropped the missing refs. Iterating coverage in num order keeps the span
    // deterministic across both sources.
    const store = contentStoreOf(ctx.session);
    const viewById = new Map<string, CoreMessage>();
    for (const m of ctx.compressMessages ?? ctx.messages) {
        if (pickedSet.has(m.id)) viewById.set(m.id, m);
    }
    for (const { raw, num } of cov.raws) {
        if (!pickedSet.has(raw)) continue;
        const r = retrieveByRef(store, `m${String(num).padStart(5, "0")}`);
        // #4733: a ref whose stored entry belongs to a DIFFERENT raw id is a
        // post-restamp frozen alias — serving it here would silently restore
        // another message's original under this one's citation. Treat as
        // not-found and fall through to the view text.
        if (r.ok && r.entry.rawId === raw) {
            parts.push(r.entry.toolName ? `[${r.entry.toolName} • stored]\n${r.text}` : `[${r.entry.kind} • stored]\n${r.text}`);
            restoredFromStore++;
            continue;
        }
        const m = viewById.get(raw);
        if (!m) continue;
        parts.push(m.toolName && m.contentType !== "text" ? `[${m.role} • ${m.toolName}]\n${m.text ?? ""}` : `[${m.role}]\n${m.text ?? ""}`);
    }
    if (parts.length === 0) {
        return toolFail(`[decompress FAILED: originals for ${startEff}–${endEff} are neither in this request's view nor in the content store (pre-CCR fold) — whole-block decompress may still work from cache]`);
    }
    const redirectLabel = startEff !== startRaw || endEff !== endRaw ? ` (mapped from ${startRaw}–${endRaw})` : "";
    const header = `[Block ${block.blockId} content — ${startEff}–${endEff}${redirectLabel} — ${parts.length} item(s)]`;
    let injText: string;
    const body = parts.join("\n\n");
    const toFileOut = toFilePointer(args, ctx.log, header, body);
    if (toFileOut !== null) {
        // #2204: a refused or unwritable export is a hard failure — return the
        // receipt directly. Nothing reached the channel, so no injection is
        // queued and no restore is counted; the block stays untouched.
        if (toFileOut.outcome === "failure") return toFileOut;
        injText = toFileOut.text;
    } else if (body.length > decompressInlineCharLimit(ctx.session)) {
        const spilled = spillDecompressBody({ blockId: block.blockId, spanTag: `${startRaw}-${endRaw}`, header, body });
        if (spilled.outcome === "failure") return spilled;
        injText = spilled.text;
    } else {
        injText = `${header}\n${body}`;
    }
    // [#1207 review F5] A client retry re-executes this path; the injection id
    // is deterministic, so dedupe on it — retries re-ack without queueing a
    // duplicate full-text message or inflating rangeRestores.
    const injId = retrievedMessageId(`range_${block.blockId}_${startRaw}-${endRaw}`);
    if (!ctx.session.pendingRetrievals.some((p) => p.ref === injId)) {
        ctx.session.pendingRetrievals.push({ ref: injId, tokens: defaultCountTokens(injText), chars: body.length, queuedAt: Date.now(), ccr: false, injection: { id: injId, role: "user", contentType: "text", text: injText } });
        ctx.session.stats.rangeRestores = (ctx.session.stats.rangeRestores ?? 0) + 1;
    }
    markDirty(ctx.session);
    ctx.log(`[acp-decompress-range] ${block.blockId} ${startRaw}–${endRaw}: restored ${parts.length} item(s)${restoredFromStore ? ` (${restoredFromStore} from content store)` : ""} via ephemeral injection`);
    return toolOk(`[decompress ${block.blockId} ${startRaw}–${endRaw}: restored ${parts.length} item(s) — full content follows]`);
}



/** Shared search_context execution for all wire paths. Distinguishes "no active
 *  blocks at all" (searching is pointless until compress runs — an explicit
 *  message stops premature-search retry loops, #714) from "blocks exist but none
 *  matched". */
// #1333: read-only fallback for explicitly derived sessions (pi RLM child:
// the plugin reported its parent at register and the server recorded the
// link in metadata.derivedFromSessionId). Local miss → walk the parent chain
// (depth cap 8, cycle-guarded), resident-or-disk. Ancestor state is never
// mutated: no restoredInline flag, no cache write, no markDirty.
const DERIVED_CHAIN_MAX_DEPTH = 8;

export function derivedAncestorSessions(session: Session): Session[] {
    const out: Session[] = [];
    const seen = new Set<string>([session.id]);
    let cursor: Session = session;
    while (out.length < DERIVED_CHAIN_MAX_DEPTH) {
        const nextId: unknown = cursor.metadata.derivedFromSessionId;
        if (typeof nextId !== "string" || nextId.length === 0 || seen.has(nextId)) break;
        seen.add(nextId);
        const next: Session | undefined = peekSession(nextId) ?? getStore().loadSync(nextId) ?? undefined;
        if (!next) break;
        out.push(next);
        cursor = next;
    }
    return out;
}

// ===================== #1336 planning-aware retrieval =====================
// Policy layer over the kernel's lexical candidate surface: when enabled, the
// full candidate pool is re-ranked against the session's current todo/task
// state (latest protectedLatestTools snapshot in context + most recent user
// turn) and a short steering section is appended. No store/fold/injection
// mechanics are touched. Absent plan state or disabled ⇒ byte-identical
// output (the stable sort degrades to the kernel's lexical order).

const EFFECTIVE_SEARCH_PLAN_KEY = "searchPlanAware";

/** Stamp the last-resolved plan-aware flag onto the session (per-request,
 *  latest wins — same pattern as storeEffectiveCcr/storeEffectiveConfig). */
export function storeEffectiveSearchPlanAware(session: Session, on: boolean): void {
    session.metadata[EFFECTIVE_SEARCH_PLAN_KEY] = on;
}

function effectiveSearchPlanAware(session: Session | undefined): boolean {
    return session?.metadata[EFFECTIVE_SEARCH_PLAN_KEY] === true;
}

// Conservative built-ins for common agent task tools; user-configured
// protectedLatestTools patterns are added on top at search time.
const PLANNING_TOOL_PATTERNS = ["TodoWrite", "todowrite", "todo_list", "update_plan", "TaskCreate", "TaskUpdate"];
// Bounded scan window + per-snapshot char cap: stale todo state must not
// dominate ranking (risk mitigation from the issue).
const PLAN_WINDOW_MESSAGES = 40;
const PLAN_TEXT_CHAR_CAP = 4000;
// A ref retrieved this many times earns a range-restore hint in steering.
const REPEAT_RETRIEVE_HINT_THRESHOLD = 2;

const PLAN_STOPWORDS = new Set([
    "the", "and", "for", "with", "this", "that", "from", "have", "has", "had",
    "was", "were", "are", "will", "would", "should", "could", "can", "may",
    "into", "onto", "over", "under", "about", "after", "before", "between",
    "each", "all", "any", "some", "not", "but", "then", "than", "when",
    "while", "where", "which", "who", "what", "how", "why", "because",
    "being", "done", "todo", "todos", "task", "tasks", "status", "pending",
    "in_progress", "completed", "cancelled", "progress", "update", "updates",
    "step", "steps", "item", "items", "list", "plan",
]);

type PlanTerms = Map<string, number>;

function planTokenize(text: string): string[] {
    const out: string[] = [];
    // Rendered ref-tag markup () is proxy metadata, not plan content.
    const clean = text.replace(/\x3cacp\b[\s\S]*?\x3c\/acp\x3e/g, " ").toLowerCase();
    const re = /[a-z0-9]+|[\u4e00-\u9fff]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(clean)) !== null) {
        const t = m[0];
        const cjk = /[\u4e00-\u9fff]/.test(t);
        // Latin tokens need >= 3 chars to carry signal; CJK single chars count.
        if (!cjk && t.length < 3) continue;
        if (!cjk && PLAN_STOPWORDS.has(t)) continue;
        out.push(t);
    }
    return out;
}

function resolveDerivedDecompress(
    args: Record<string, unknown>,
    ctx: ProxyToolCtx,
    blockId: string,
): ProxyToolResult {
    for (const anc of derivedAncestorSessions(ctx.session)) {
        const block = ctx.core.decompress(blockId, anc.state);
        if (!block) {
            const ancArchived = preCompactionArchiveOf(anc)[blockId];
            if (ancArchived !== undefined) {
                return toolFail(`[decompress FAILED: block ${blockId} is an archived block in derived session ${anc.id} (${ancArchived.reason}) — it was removed from live state along with its covered substrate and cannot be restored.]`);
            }
            continue;
        }
        if (preCompactionArchiveOf(anc)[blockId] !== undefined) {
            return toolFail(`[decompress FAILED: block ${blockId} is a pre-compaction archive in derived session ${anc.id} — its content was replaced by the client's compaction summary and is no longer reachable.]`);
        }
        if (hasRangeArgs(args)) {
            return toolFail(`[decompress FAILED: range restore (startId/endId) of derived-parent blocks is not supported — decompress "${blockId}" without range args (#1333)]`);
        }
        const full = args.full === true || args.full === "true";
        const cached = blockContentSnapshot(anc.blockContents, block);
        const view = cached ? (full ? cached.full : (cached.one ?? cached.full)) : undefined;
        const body = view?.text || block.summary;
        const count = view?.count ?? 0;
        const header = `[Block ${blockId} content — ${count} item(s)${full ? ", full" : ""} · read-only from derived session ${anc.id} (#1333)]`;
        return toolOk(`${header}\n${body}`);
    }
    return toolFail(`[Block ${blockId} not found]`);
}

/** Extract the current plan state from the in-context message view: the LAST
 *  tool call matching each planning pattern (mirrors the kernel's
 *  collectLatestProtected latest-wins semantics — per projected path for
 *  slash patterns, so `skill/*` keeps one slot per skill, #1947) plus the
 *  most recent user turn. Returns null when nothing usable is in context. */
export function extractPlanState(messages: CoreMessage[], extraPatterns?: string[]): { terms: PlanTerms } | null {
    const patterns = [...new Set([...PLANNING_TOOL_PATTERNS, ...(extraPatterns ?? [])])];
    const start = Math.max(0, messages.length - PLAN_WINDOW_MESSAGES);
    const latestByPattern = new Map<string, CoreMessage>();
    let lastUserText: string | undefined;
    for (let i = start; i < messages.length; i++) {
        const msg = messages[i];
        if (msg.contentType === "tool-call" && msg.toolName) {
            for (const p of patterns) {
                if (matchToolMessagePattern(msg, p)) {
                    // Slash patterns protect per projected path in the kernel;
                    // keying by pattern would collapse every skill into one
                    // global-latest slot (#1947).
                    latestByPattern.set(p.includes("/") ? toolPathOf(msg) : p, msg);
                    break;
                }
            }
        } else if (msg.role === "user" && msg.contentType === "text" && msg.text) {
            lastUserText = msg.text;
        }
    }
    const sources: Array<{ text: string; weight: number }> = [];
    for (const msg of latestByPattern.values()) if (msg.text) sources.push({ text: msg.text, weight: 2 });
    if (lastUserText) sources.push({ text: lastUserText, weight: 1 });
    if (sources.length === 0) return null;
    const terms: PlanTerms = new Map();
    for (const { text, weight } of sources) {
        const capped = text.length > PLAN_TEXT_CHAR_CAP ? text.slice(0, PLAN_TEXT_CHAR_CAP) : text;
        for (const tok of planTokenize(capped)) {
            terms.set(tok, (terms.get(tok) ?? 0) + weight);
        }
    }
    return terms.size > 0 ? { terms } : null;
}

function planBlockScore(topic: string | undefined, summary: string, terms: PlanTerms): number {
    const hay = `${topic ?? ""}\n${summary}`.toLowerCase();
    let score = 0;
    for (const [term, w] of terms) {
        if (!hay.includes(term)) continue;
        let count = 0;
        let idx = hay.indexOf(term);
        while (idx !== -1) {
            count++;
            idx = hay.indexOf(term, idx + term.length);
        }
        score += w * count;
    }
    return score;
}

function buildSteering(
    scored: Array<{ block: CompressionBlock; score: number }>,
    state: CompressionState,
    session: Session,
): string {
    const parts: string[] = [];
    const boosted = scored.filter((s) => s.score > 0).slice(0, 3);
    if (boosted.length > 0) {
        parts.push(`top fetch targets: ${boosted.map((s) => {
            const span = coveredRefSpan(state, s.block);
            return span ? `${s.block.blockId} [${span.text} · ${span.count} msgs]` : s.block.blockId;
        }).join(", ")}`);
    }
    const counts = session.retrieveCountsByRef;
    if (counts && counts.size > 0) {
        const seen = new Set<string>();
        const hints: string[] = [];
        outer: for (const s of scored.slice(0, 5)) {
            const cov = coveredMessages(state, s.block);
            if (!cov) continue;
            for (const { num } of cov.raws) {
                const ref = `m${String(num).padStart(5, "0")}`;
                const n = counts.get(ref);
                if ((n ?? 0) >= REPEAT_RETRIEVE_HINT_THRESHOLD && !seen.has(ref)) {
                    seen.add(ref);
                    hints.push(`${ref} retrieved ${n} times this session — decompress({blockId:"${s.block.blockId}",startId:"${ref}",endId:"${ref}"}) may be cheaper than repeat acp_retrieve`);
                    if (hints.length >= 2) break outer;
                }
            }
        }
        if (hints.length > 0) parts.push(hints.join("; "));
    }
    return parts.length > 0 ? `\n\n[plan-aware] ${parts.join("\n")}` : "";
}

type SearchPlanOpts = {
    messages: CoreMessage[];
    session: Session;
    log: (msg: string) => void;
    protectedPatterns?: string[];
};

// #2751: preview windowing. The old fixed head-clamp (safePrefix 200) hid a hit
// whose only occurrence sat past char 200, and "Found N" was indistinguishable
// from "N is all that exists". Center the preview on the pool-rarest matched
// term (marking it) so unique-match evidence survives truncation; budget stays
// at the old 200-char total so output never grows unbounded.
const SNIPPET_TOTAL = 200;
const SNIPPET_AHEAD = 80;

// Code-unit-safe middle slice — never leaves a lone surrogate at an edge
// (#816/#828/#1615: hand-sliced model-visible text must reuse this discipline).
function safeMidSlice(text: string, start: number, end: number): string {
    let s = start;
    let e = end;
    if (s > 0 && s < text.length) {
        const c = text.charCodeAt(s);
        if (c >= 0xdc00 && c <= 0xdfff) s += 1;
    }
    if (e > 0 && e < text.length) {
        const c = text.charCodeAt(e - 1);
        if (c >= 0xd800 && c <= 0xdbff) e -= 1;
    }
    return text.slice(s, e);
}

function textTermFrequency(texts: readonly string[], terms: readonly string[]): Map<string, number> {
    const freq = new Map<string, number>();
    const lower = terms.map((t) => t.toLowerCase()).filter(Boolean);
    for (const t of lower) if (!freq.has(t)) freq.set(t, 0);
    for (const raw of texts) {
        const hay = raw.toLowerCase();
        for (const t of lower) if (hay.includes(t)) freq.set(t, (freq.get(t) ?? 0) + 1);
    }
    return freq;
}

function poolTermFrequency(pool: CompressionBlock[], terms: string[]): Map<string, number> {
    return textTermFrequency(
        pool.map((b) => `${b.topic ?? ""}\n${b.summary}`),
        terms,
    );
}

const HIGHLIGHT_CJK_RUN_RE = /[\u3400-\u9fff\uf900-\ufaff\u{20000}-\u{2ffff}]+/gu;
const HIGHLIGHT_LATIN_TOKEN_RE = /[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*/g;

function splitHighlightCamelAndDigits(raw: string): string[] {
    const out: string[] = [];
    for (const seg of raw.split(/[._-]+/)) {
        if (!seg) continue;
        const expanded = seg
            .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
            .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
            .replace(/([A-Za-z])(\d)/g, "$1 $2")
            .replace(/(\d)([A-Za-z])/g, "$1 $2");
        for (const piece of expanded.split(/\s+/)) {
            const lower = piece.toLowerCase();
            if (lower.length >= 2) out.push(lower);
        }
    }
    return out;
}

function lightHighlightStem(word: string): string {
    if (!/^[a-z]{5,}$/.test(word)) return word;
    const undouble = (s: string) => s.replace(/(bb|dd|gg|mm|nn|pp|rr|tt)$/, (m) => m[0]!);
    if (word.length >= 6 && word.endsWith("ing")) {
        const c = undouble(word.slice(0, -3));
        if (c.length >= 4) return c;
    }
    if (word.endsWith("ied") || word.endsWith("ies")) {
        const c = word.slice(0, -3) + "y";
        if (c.length >= 4) return c;
    }
    if (word.endsWith("ed")) {
        const c = undouble(word.slice(0, -2));
        if (c.length >= 4) return c;
    }
    if (/(?:shes|ches|xes|zes|sses)$/.test(word)) {
        const c = word.slice(0, -2);
        if (c.length >= 4) return c;
    }
    if (word.endsWith("s") && !/(?:ss|us|is)$/.test(word)) {
        const c = word.slice(0, -1);
        if (c.length >= 4) return c;
    }
    return word;
}

function highlightTermsForQuery(query: string, baseTerms: readonly string[], usedBm25: boolean): string[] {
    if (!usedBm25) return [...baseTerms];
    const seen = new Set(baseTerms);
    const out = [...baseTerms];
    const pushUnique = (term: string) => {
        if (term && !seen.has(term)) {
            seen.add(term);
            out.push(term);
        }
    };
    const lower = query.toLowerCase();
    HIGHLIGHT_CJK_RUN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = HIGHLIGHT_CJK_RUN_RE.exec(lower)) !== null) {
        const chars = Array.from(m[0]);
        if (chars.length >= 3) {
            for (let i = 0; i < chars.length - 1; i++) {
                pushUnique(chars[i]! + chars[i + 1]!);
            }
        }
    }
    HIGHLIGHT_LATIN_TOKEN_RE.lastIndex = 0;
    while ((m = HIGHLIGHT_LATIN_TOKEN_RE.exec(query)) !== null) {
        const fullLower = m[0].toLowerCase();
        const fullStem = lightHighlightStem(fullLower);
        if (fullStem !== fullLower) pushUnique(fullStem);
        const parts = splitHighlightCamelAndDigits(m[0]);
        if (parts.length >= 2) {
            for (const part of parts) {
                pushUnique(part);
                const stem = lightHighlightStem(part);
                if (stem !== part) pushUnique(stem);
            }
        }
    }
    return out;
}

// Only compare plan scores inside the same evidence class. A phrase must
// occur in one field; joining a topic to a summary cannot make an exact hit.
function planEvidence(pool: CompressionBlock[], terms: string[], partialOrder?: (a: string, b: string) => number) {
    const distinct = [...new Set(terms)];
    const phrase = terms.join(" ");
    const strength = new Map<string, number>();
    for (const b of pool) {
        const text = `${b.topic ?? ""}\n${b.summary}`.toLowerCase();
        strength.set(b.blockId, text.includes(phrase) ? distinct.length + 1 : distinct.filter(t => text.includes(t)).length);
    }
    const complete = (id: string) => strength.get(id)! >= distinct.length;
    const compare = (a: string, b: string) => {
        // Preserve BM25-CJK supplemental evidence among partial matches.
        if (partialOrder && !complete(a) && !complete(b)) return partialOrder(a, b);
        return strength.get(b)! - strength.get(a)!;
    };
    return { compare, complete };
}

function applyLatestUpdateAnchor(
    ranked: CompressionBlock[],
    limit: number,
    scoreByBlockId: ReadonlyMap<string, number>,
    terms: readonly string[],
    compareEvidence?: (first: string, second: string) => number,
    plan?: ReturnType<typeof planEvidence>,
): CompressionBlock[] {
    if (ranked.length <= limit || limit < 2) return ranked.slice(0, limit);
    const top = ranked.slice(0, limit);
    const rest = ranked.slice(limit);
    const updated = (b: CompressionBlock) => plan ? Math.max(b.createdAt, b.rewrittenAt ?? 0) : b.createdAt;
    let newest = 0;
    for (const b of top) newest = Math.max(newest, updated(b));
    if (newest <= 0) return top;

    const cutoffScore = scoreByBlockId.get(top[top.length - 1]!.blockId) ?? 0;
    const minScore = cutoffScore * 0.5;
    const exactPhrase = terms.length >= 2 ? terms.join(" ") : "";
    const hasExactPhrase = (b: CompressionBlock): boolean =>
        exactPhrase.length > 0 && `${b.topic ?? ""}\n${b.summary}`.toLowerCase().includes(exactPhrase);
    let bestNew: CompressionBlock | null = null;
    let bestNewScore = 0;
    for (const b of rest) {
        if (updated(b) <= newest) continue;
        if ((compareEvidence?.(b.blockId, top[top.length - 1]!.blockId) ?? 0) > 0) continue;
        const s = scoreByBlockId.get(b.blockId) ?? 0;
        // Repetition in an old plan must not suppress a later correction
        // that states every query term once. Reserve one non-leading slot.
        if (s <= 0 || (s < minScore && !plan?.complete(b.blockId))) continue;
        const timeDelta = bestNew ? updated(b) - updated(bestNew) : 0;
        const scoreDelta = s - bestNewScore;
        const better = plan ? timeDelta || scoreDelta : scoreDelta || timeDelta;
        if (!bestNew || better > 0) {
            bestNew = b;
            bestNewScore = s;
        }
    }
    if (!bestNew) return top;
    const bestHasExact = hasExactPhrase(bestNew);

    let victimIdx = -1;
    for (let i = top.length - 1; i >= 1; i--) {
        if (exactPhrase && !bestHasExact && hasExactPhrase(top[i]!)) {
            continue;
        }
        victimIdx = i;
        break;
    }
    if (victimIdx === -1) return top;
    top[victimIdx] = bestNew;
    return top;
}

// Search uses the whole-string lowercase form (including contextual final
// sigma), but its offsets cannot slice the original: e.g. İ becomes i + ◌̇.
// Walk code point widths to map a matched span back without splitting either
// an expanded lowercase character or an original surrogate pair.
function originalLowercaseSpan(text: string, lowerStart: number, lowerEnd: number): { start: number; end: number } {
    let lowerOffset = 0;
    let start = 0;
    let end = 0;
    for (const char of text) {
        const nextLower = lowerOffset + char.toLowerCase().length;
        if (nextLower <= lowerStart) start += char.length;
        end += char.length;
        if (nextLower >= lowerEnd) break;
        lowerOffset = nextLower;
    }
    return { start, end };
}

// Most distinctive query term present in this block's summary = fewest
// containing blocks, tie → earliest occurrence. Null when no term is in the
// summary body (hit then lives in the topic, already shown in the header line).
function pickAnchorTerm(summary: string, terms: string[], freq: Map<string, number>): { term: string; index: number } | null {
    const lower = summary.toLowerCase();
    let best: { term: string; index: number; freq: number } | null = null;
    for (const t of terms) {
        const tl = t.toLowerCase();
        if (!tl) continue;
        const i = lower.indexOf(tl);
        if (i === -1) continue;
        const f = freq.get(tl) ?? 0;
        if (!best || f < best.freq || (f === best.freq && i < best.index)) best = { term: tl, index: i, freq: f };
    }
    if (!best) return null;
    const span = originalLowercaseSpan(summary, best.index, best.index + best.term.length);
    return { term: best.term, index: span.start };
}

function markFirstMatch(text: string, needle: string): string {
    const idx = text.toLowerCase().indexOf(needle);
    if (idx === -1) return text;
    const { start, end } = originalLowercaseSpan(text, idx, idx + needle.length);
    return text.slice(0, start) + "\u3010" + text.slice(start, end) + "\u3011" + text.slice(end);
}

// Keep markup separate: highlighting "foo" in "foobar" must not turn a
// visible "foobar" into a missing term in the search narrowing hint.
type EvidenceSnippet = { plain: string; display: string };

// A file hit can follow hundreds of occurrences of e.g. main.ts.bak.
// Highlight the same complete name that qualified the block for promotion.
function exactHistorySnippet(text: string | undefined, term: string): EvidenceSnippet | undefined {
    if (!text) return;
    const lower = text.toLowerCase();
    let at = mentionAt(lower, term);
    while (at >= 0 && /[\\/]/.test(lower[at + term.length] ?? "")) at = mentionAt(lower, term, at + 1);
    if (at < 0) return;
    const { start } = originalLowercaseSpan(text, at, at + term.length);
    const from = Math.max(0, start - SNIPPET_AHEAD), end = Math.min(text.length, from + SNIPPET_TOTAL);
    const before = safeMidSlice(text, from, start), rest = safeMidSlice(text, start, end);
    const display = (from ? "... " : "") + before + markFirstMatch(rest, term) + (end < text.length ? " ..." : "");
    return { plain: before + rest, display };
}

function evidenceSnippet(summary: string, terms: string[], freq: Map<string, number>, phrase?: string): EvidenceSnippet {
    const exact = phrase ? pickAnchorTerm(summary, [phrase], freq) : null;
    const anchor = exact ?? pickAnchorTerm(summary, terms, freq);
    if (!anchor) {
        const plain = summary.length > SNIPPET_TOTAL ? safePrefix(summary, SNIPPET_TOTAL) + "..." : summary;
        return { plain, display: plain };
    }
    const start = Math.max(0, anchor.index - SNIPPET_AHEAD);
    const end = Math.min(summary.length, start + SNIPPET_TOTAL);
    const plain = safeMidSlice(summary, start, end);
    const display = (start > 0 ? "... " : "") + markFirstMatch(plain, anchor.term) + (end < summary.length ? " ..." : "");
    return { plain, display };
}

// Occurrence counts and BM25 scores are corpus-local. Upgrade a selected
// snippet only for an exact phrase or more distinct literal terms. Anchor
// on the new evidence so that earlier generic lines can't hide it.
function strongerOriginalSnippet(block: CompressionBlock, text: string, terms: string[], freq: Map<string, number>): EvidenceSnippet | undefined {
    const summary = `${block.topic ?? ""}\n${block.summary}`.toLowerCase();
    const phrase = terms.join(" ");
    if (summary.includes(phrase)) return;
    const original = text.toLowerCase();
    let anchors = [phrase];
    if (!original.includes(phrase)) {
        const distinct = [...new Set(terms)];
        const matched = distinct.filter(term => original.includes(term));
        if (matched.length <= distinct.filter(term => summary.includes(term)).length) return;
        anchors = matched.filter(term => !summary.includes(term));
    }
    return evidenceSnippet(text, anchors, freq);
}

// #2751: for a long multi-term query, if a term is absent from every returned
// block yet present in lower-ranked candidates, steer the model to narrow to it
// rather than reading "absent from top-N" as "absent from history". At most once.
function narrowingHint(
    terms: string[], returned: CompressionBlock[], ranked: CompressionBlock[], originals: ReadonlyMap<string, EvidenceSnippet>,
): string {
    if (terms.length < 3) return "";
    const returnedSet = new Set(returned);
    const lowerCands = ranked.filter((b) => !returnedSet.has(b));
    if (lowerCands.length === 0) return "";
    const contains = (b: CompressionBlock, tl: string): boolean =>
        (b.topic ?? "").toLowerCase().includes(tl) || (originals.get(b.blockId)?.plain ?? b.summary).toLowerCase().includes(tl);
    let best: { term: string; count: number } | null = null;
    for (const t of terms) {
        const tl = t.toLowerCase();
        if (!tl) continue;
        if (returned.some((b) => contains(b, tl))) continue;
        const count = lowerCands.filter((b) => contains(b, tl)).length;
        if (count === 0) continue;
        if (!best || count < best.count || (count === best.count && t.length > best.term.length)) best = { term: t, count };
    }
    if (!best) return "";
    return `[tip: none of the top ${returned.length} results contain "${best.term}" but ${best.count} lower-ranked candidate(s) do — try searching "${best.term}" alone to surface its block directly]`;
}

/** Folded-original-text provider: yields the full pre-fold text of every
 *  block the host still has content for (session.blockContents — resident or
 *  lazy-reloaded from the store). Used by search_context to look PAST the
 *  model-written summaries into the verbatim originals (#4154: a consumed
 *  block's content is reachable today only via decompress; search pretended
 *  it did not exist). Providers are an enhancement: failures degrade to
 *  summary-only search, never fail the tool call. */
type OriginalTextProvider = () => Array<{ blockId: string; text: string; owner?: object }>;

// Rank once before selecting either top-k. A folded write might be an exact
// hit only in its original, even when its summary has a weak lexical match.
function rankFoldedOriginals(
    originals: OriginalTextProvider | undefined, blocks: Map<string, CompressionBlock>, query: string, terms: string[],
) {
    if (!originals) return;
    try {
        const rows = originals().filter(e => blocks.has(e.blockId));
        const ranked = rankArchive(rows, query, terms, e => ({
            kind: "block",
            ref: e.blockId + "!orig",
            text: e.text,
            title: "original content of " + e.blockId,
            blockId: e.blockId,
            tier: blocks.get(e.blockId)?.tier ?? 1,
        }));
        if (ranked.entries.length) return { ...ranked, byId: new Map(ranked.entries.map(e => [e.blockId, e])) };
    } catch {
        // A failed lazy load must leave summary search available.
    }
}

function originalTextsOf(session: Session): OriginalTextProvider {
    return () => {
        const out: ReturnType<OriginalTextProvider> = [];
        for (const [blockId, content] of session.blockContents) {
            const text = content?.full?.text;
            if (typeof text === "string" && text.length > 0) out.push({ blockId, text, owner: content.full });
        }
        return out;
    };
}

interface StoredContentEntry {
    ref: string;
    rawId: string;
    kind: string;
    toolName?: string;
    tokens: number;
    command?: string;
    lines?: number;
    retrieveToolName: string;
    text: string;
    owner?: object;
}

type StoredContentProvider = () => StoredContentEntry[];

function storedContentsOf(session: Session): StoredContentProvider {
    return () => {
        // Guard against #4599: never materialize an empty content store when CCR is disarmed.
        if (!session.contentStore && !ccrEnabled(session)) return [];
        const store = session.contentStore ?? contentStoreOf(session);
        const retName = retrieveToolName(session);
        const out: StoredContentEntry[] = [];
        for (const [ref, entry] of Object.entries(store.byRef)) {
            const raw = store.byHash[entry.hash];
            if (typeof raw !== "string" || raw.length === 0) continue;
            out.push({
                ref,
                rawId: entry.rawId,
                kind: entry.kind,
                ...(entry.toolName ? { toolName: entry.toolName } : {}),
                tokens: entry.tokens,
                ...(entry.command ? { command: entry.command } : {}),
                ...(entry.lines !== undefined ? { lines: entry.lines } : {}),
                retrieveToolName: retName,
                text: raw,
                owner: entry,
            });
        }
        return out;
    };
}

export function executeSearchContext(
    args: Record<string, unknown>,
    _core: CompressionCore,
    state: CompressionState,
    foreignSessionId?: string,
    plan?: SearchPlanOpts,
    originals?: OriginalTextProvider,
    stored?: StoredContentProvider,
    sourceMessages?: readonly CoreMessage[],
): ProxyToolResult {
    const query = typeof args.query === "string" ? args.query : "";
    if (query.length === 0) return toolFail("[search_context FAILED: query is required]");
    const scope = foreignSessionId ? ` in session ${foreignSessionId}` : "";
    const rawLimit = typeof args.limit === "number" ? args.limit : typeof args.limit === "string" && /^\d+$/.test(args.limit.trim()) ? Number(args.limit.trim()) : NaN;
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 5;
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    // #4154: the pool is EVERY block (active + inactive/consumed), ranked by
    // the kernel's public search surface (blockDocs + searchBlocks) instead
    // of the active-only core.search wrapper. A consumed block's summary is
    // real history the model can still act on — it must stay findable, with
    // the render marking it inactive so decompress is the obvious next step.
    const blockById = new Map(state.blocks.map((b) => [b.blockId, b]));
    const summaryRanking = rankSearchCandidates(blockDocs(state), query, terms);
    const { hits: blockResults, usedBm25: blockUsedBm25, phrase, compareEvidence } = summaryRanking;
    const scoreByBlockId = new Map(blockResults.map((r) => [r.ref, r.score]));
    const pool = blockResults
        .map((r) => blockById.get(r.ref))
        .filter((b): b is CompressionBlock => b !== undefined);
    const blockHighlightTerms = highlightTermsForQuery(query, terms, blockUsedBm25);
    const freq = summaryRanking.termFrequency ?? poolTermFrequency(pool, blockHighlightTerms);
    let ranked = pool;
    let planned: { evidence: ReturnType<typeof planEvidence>; scores: Map<CompressionBlock, number> } | undefined;
    if (plan && !foreignSessionId && pool.length > limit) {
        const planState = extractPlanState(plan.messages, plan.protectedPatterns);
        if (planState) {
            const scores = new Map(pool.map(b => [b, planBlockScore(b.topic, b.summary, planState.terms)]));
            const relevant = pool.filter(b => scores.get(b)! > 0).length;
            if (relevant) {
                const evidence = planEvidence(pool, terms, compareEvidence);
                planned = { evidence, scores };
                ranked = [...pool].sort((a, b) => evidence.compare(a.blockId, b.blockId) || scores.get(b)! - scores.get(a)!);
                plan.log(`[acp-search-plan] ${relevant}/${pool.length} candidates plan-relevant`);
            }
        }
    }
    const archive = rankFoldedOriginals(originals, blockById, query, terms);
    const source = !foreignSessionId && terms.length === 1 && state.blocks.length > 1 &&
        (ranked.length > 1 || archive?.ranking.hits.length) ? sourceMessages : undefined;
    const setting = source && latestSettingBlock(terms[0]!, source, state);
    const file = source && !setting ? fileHistoryForQuery(query.trim(), source, state) : undefined;
    const candidate = setting ?? file?.latest;
    const summaryHit = candidate && !blockUsedBm25 && ranked.includes(candidate);
    const summaryPreview = summaryHit ? exactHistorySnippet(candidate.summary, terms[0]!) : undefined;
    const inSummary = summaryPreview || (summaryHit && exactHistorySnippet(candidate.topic, terms[0]!));
    const originalPreview = candidate && !inSummary && archive && !archive.ranking.usedBm25 &&
        archive.ranking.hits.some(r => r.blockId === candidate.blockId)
        ? exactHistorySnippet(archive.byId.get(candidate.blockId)?.text, terms[0]!) : undefined;
    const latest = inSummary || originalPreview ? candidate : undefined;
    // A confirmed modification is stronger evidence than fold timestamps.
    // Apply the read-frequency cap before truncating the candidate pool.
    const blocks = latest && file && !blockUsedBm25 && !planned
        ? rankHistoryHits(ranked, latest.blockId, b => scoreByBlockId.get(b.blockId)!, file.repeated).slice(0, limit)
        : applyLatestUpdateAnchor(ranked, limit, scoreByBlockId, terms, planned?.evidence.compare ?? compareEvidence, planned?.evidence);
    if (latest) {
        // Preserve an active plan's primary fetch target. Otherwise an exact
        // setting or file query can use the first slot even when limit is one.
        const slot = planned ? 1 : 0;
        if (blocks[0] !== latest && slot < blocks.length && ranked.includes(latest)) {
            const existing = blocks.indexOf(latest);
            blocks.splice(existing < 0 ? blocks.length - 1 : existing, 1);
            blocks.splice(slot, 0, latest);
        }
    }
    // #4154: second corpus — the verbatim pre-fold text of every block the
    // host still holds. A stronger original upgrades a selected block in
    // place, independently of the `limit` additional original-only hits.
    const originalPreviews = new Map<string, EvidenceSnippet>();
    const origHits: Array<{ r: SearchResult; spanText: string | null; count: number; snippet: string }> = [];
    if (archive) {
        const { entries, byId, ranking, returned } = archive;
        for (const block of blocks) {
            const entry = byId.get(block.blockId);
            if (!entry) continue;
            const snippet = originalPreview && block === latest
                ? originalPreview : strongerOriginalSnippet(block, entry.text, terms, freq);
            if (snippet) {
                originalPreviews.set(block.blockId, snippet);
                returned(entry);
            }
        }
        // #4154: only additional blocks consume the original-only quota.
        const already = new Set(blocks.map((b) => b.blockId));
        const { hits, usedBm25, phrase: origPhrase } = ranking;
        const results = latest && !usedBm25 && (file || originalPreview)
            ? rankHistoryHits(hits, latest.blockId, r => r.score, file?.repeated) : hits;
        const origHighlightTerms = highlightTermsForQuery(query, terms, usedBm25);
        const origFreq = usedBm25
            ? textTermFrequency(entries.map((e) => e.text), origHighlightTerms)
            : ranking.termFrequency;
        for (const r of results) {
            if (!r.blockId || already.has(r.blockId)) continue;
            const block = blockById.get(r.blockId);
            if (!block) continue;
            const span = coveredRefSpan(state, block);
            const entry = byId.get(r.blockId);
            const rawText = entry?.text;
            const preview = originalPreview && block === latest ? originalPreview
                : rawText && origFreq ? evidenceSnippet(rawText, origHighlightTerms, origFreq, origPhrase) : undefined;
            const snippet = preview ? preview.display.replace(/[\r\n\t]+/g, " ").trim() : r.preview;
            origHits.push({ r, spanText: span?.text ?? null, count: span?.count ?? 0, snippet });
            returned(entry);
            if (origHits.length >= limit) break;
        }
    }
    // Third corpus: CCR-archived tool outputs (contentStore.byRef), which may
    // be archived before any compress fold exists (or across active turns).
    let totalStoredCount = 0;
    let totalCcrMatches = 0;
    let ccrRetrieveTool = "acp_retrieve";
    const ccrLines: string[] = [];
    if (stored) {
        try {
            const { entries: storedEntries, ranking, total, returned } = rankArchive(stored(), query, terms, e => ({
                kind: "message",
                ref: e.ref,
                text: e.command ? `${e.command}\n${e.text}` : e.text,
                title: e.command || e.kind,
                tokens: e.tokens,
            }));
            totalStoredCount = total;
            if (storedEntries.length > 0) {
                ccrRetrieveTool = storedEntries[0]!.retrieveToolName;
                const entryByRef = new Map(storedEntries.map((e) => [e.ref, e]));
                const { hits: allCcrHits, usedBm25: ccrUsedBm25, phrase: ccrPhrase } = ranking;
                totalCcrMatches = allCcrHits.length;
                const ccrHits = allCcrHits.slice(0, limit);
                if (ccrHits.length > 0) {
                    const ccrHighlightTerms = highlightTermsForQuery(query, terms, ccrUsedBm25);
                    const matchedTexts = ccrHits
                        .map((h) => entryByRef.get(h.ref)?.text)
                        .filter((t): t is string => typeof t === "string");
                    const ccrFreq = textTermFrequency(matchedTexts, ccrHighlightTerms);
                    for (const hit of ccrHits) {
                        const entry = entryByRef.get(hit.ref);
                        if (!entry) continue;
                        const metaParts = [entry.kind, `${entry.tokens.toLocaleString("en-US")} tok`];
                        if (entry.lines !== undefined && entry.lines > 0) {
                            metaParts.push(`${entry.lines.toLocaleString("en-US")} lines`);
                        }
                        if (entry.command) {
                            metaParts.push(`\`${entry.command}\``);
                        }
                        const meta = metaParts.join(" · ");
                        const actionNote = foreignSessionId
                            ? ` [read-only in session ${foreignSessionId}]`
                            : ` — call ${entry.retrieveToolName}({ ref: "${entry.ref}", pattern: "..." })`;
                        const snippet = evidenceSnippet(entry.text, ccrHighlightTerms, ccrFreq, ccrPhrase).display
                            .replace(/[\r\n\t]+/g, " ")
                            .trim();
                        ccrLines.push(`#${entry.ref} (${meta})${actionNote}\n  ${snippet}`);
                        returned(entry);
                    }
                }
            }
        } catch {
            // stored CCR corpus is best-effort; never fail the search
        }
    }
    if (blocks.length === 0 && origHits.length === 0 && ccrLines.length === 0) {
        // #1875: an empty result is a valid answer to a query, not a failure.
        if (state.blocks.length === 0 && totalStoredCount === 0) {
            return toolOk(`[No compressed blocks exist yet${scope} — nothing to search.]`);
        }
        if (state.blocks.length === 0 && totalStoredCount > 0) {
            return toolOk(`[No stored CCR payloads matched "${query}" among ${totalStoredCount} stored payload(s)${scope} (no compressed blocks exist yet). Scope = CCR stored tool outputs — NOT visible messages or other sessions; absence here ≠ never-discussed.]`);
        }
        const origNote = originals ? " + the folded original text" : "";
        const ccrNote = totalStoredCount > 0 ? ` + ${totalStoredCount} stored CCR payload(s)` : "";
        return toolOk(`[No blocks matched "${query}" among ${state.blocks.length} block(s)${scope}. Scope = compressed topics/summaries (active + folded-away)${origNote}${ccrNote} — NOT visible messages or other sessions; absence here ≠ never-discussed.]`);
    }
    // Keep row boundaries unambiguous even if a topic or preview quotes an
    // older receipt with lines beginning with a block identifier.
    const oneLine = (text: string) => text.replace(/[\r\n\u2028\u2029]+/g, " ");
    const lines = blocks.map((b) => {
        const topic = oneLine(b.topic ?? "(no topic)");
        const original = originalPreviews.get(b.blockId);
        const preview = original
            ? original.display.replace(/[\r\n\t]+/g, " ").trim()
            : summaryPreview && b === latest ? summaryPreview.display
            : evidenceSnippet(b.summary, blockHighlightTerms, freq, phrase).display;
        // #1179 CCR v2: covered message-ref span(s) — connect block space to
        // store space so the model can target acp_retrieve / range decompress
        // at individual messages instead of whole blocks.
        const span = coveredRefSpan(state, b);
        const spanNote = span ? ` [${span.text} · ${span.count} msgs]` : "";
        // #4154: inactive = folded away by a later fold; still findable, and
        // decompress is the documented way back to its full summary.
        const inactiveNote = b.active ? "" : ` [inactive — folded away; decompress ${b.blockId} restores it]`;
        return `${b.blockId} (T${b.tier}) "${topic}"${spanNote}${inactiveNote}${original ? " [original text]" : ""}\n  ${oneLine(preview)}`;
    });
    const origLines = origHits.map(({ r, spanText, count, snippet }) =>
        `${r.blockId} (original text, not in any summary)${spanText ? ` [${spanText}${count ? ` · ${count} msgs` : ""}]` : ""}\n  ${oneLine(snippet)}`
    );
    // An edit can be omitted from its summary. Keep the original label and
    // independent quota, but put its row ahead of stale summary hits.
    if (originalPreview && lines.length && origHits[0]?.r.blockId === latest?.blockId && (!planned || limit > 1)) {
        lines.splice(planned ? 1 : 0, 0, origLines.shift()!);
    }
    let steering = "";
    if (planned && plan) {
        const selected = blocks.map(block => ({ block, score: planned.scores.get(block)! }));
        steering = buildSteering(selected, state, plan.session);
    }
    const truncNote = ranked.length > blocks.length
        ? `\n\n[truncated: showing ${blocks.length} of ${ranked.length} candidates by relevance — pass limit:${ranked.length} to see the rest]`
        : "";
    const tip = narrowingHint(terms, blocks, ranked, originalPreviews);
    const tipNote = tip ? `\n\n${tip}` : "";
    const origSection = origLines.length > 0
        ? `\n\nOriginal-text hit(s) — verbatim folded content that no summary mentions; decompress the block for the full record:\n${origLines.join("\n")}`
        : "";
    const ccrTruncSuffix = totalCcrMatches > ccrLines.length ? ` (showing top ${ccrLines.length} of ${totalCcrMatches})` : "";
    const ccrSection = ccrLines.length > 0
        ? `\n\nStored CCR tool-output hit(s)${ccrTruncSuffix} — archived verbatim originals${foreignSessionId ? "" : `; call ${ccrRetrieveTool}({ ref, pattern }) for a targeted slice`}:\n${ccrLines.join("\n")}`
        : "";
    const note = foreignSessionId
        ? `\n\n[Read-only search of historical session ${foreignSessionId}. Block ids are per-session namespaces — decompress acts on the current session only. For bulk content use bili export ${foreignSessionId} [--full].]`
        : "";
    if (blocks.length === 0 && origHits.length === 0 && ccrLines.length > 0) {
        const header = `Found 0 summary block(s) for "${query}"${scope} — but ${ccrLines.length} stored CCR payload(s) match${ccrTruncSuffix}:`;
        return toolOk(`${header}\n\n${ccrLines.join("\n")}${note}`);
    }
    const header = blocks.length === 0
        ? `Found 0 summary block(s) for "${query}"${scope} — but ${origHits.length} folded original(s) match:`
        : `Found ${lines.length} block(s) for "${query}"${scope}:`;
    return toolOk(`${header}\n\n${lines.join("\n\n")}${truncNote}${steering}${tipNote}${origSection}${ccrSection}${note}`);
}

// #841: resolve a requested session id to its compression state without
// touching it — resident memory first (verbatim id or canonical alias), then
// the persisted store. Never creates, reloads or marks anything dirty.
function resolveForeignSessionState(id: string): CompressionState | null {
    const resident = peekSession(id) ?? findSessionByCanonicalId(id);
    if (resident) return resident.state;
    return getStore().loadStateForSearch(id);
}

export function executeSearchContextTarget(...args: Parameters<typeof searchTarget>): ProxyToolResult {
    // One successful lookup may search the local session and several ancestors.
    // An empty result still counts, but a missing query or unknown target does not.
    const start = performance.now();
    const result = searchTarget(...args);
    if (result.outcome === "success") recordSearchDuration(performance.now() - start);
    return result;
}

function searchTarget(
    args: Record<string, unknown>,
    core: CompressionCore,
    sessionId: string,
    state: CompressionState,
    ctx?: { messages: CoreMessage[]; compressMessages?: CoreMessage[]; config: Config; session: Session; log: (msg: string) => void },
): ProxyToolResult {
    const requested = typeof args.conversation_id === "string" ? args.conversation_id.trim() : "";
    // #1336: plan-aware re-ranking applies to OWN-session searches only —
    // foreign lookups stay read-only lexical (no other session's plan state).
    const plan: SearchPlanOpts | undefined = ctx && effectiveSearchPlanAware(ctx.session)
        ? { messages: ctx.messages, session: ctx.session, log: ctx.log, protectedPatterns: ctx.config.protectedLatestTools }
        : undefined;
    // #4154: wherever a Session object backs the state being searched, its
    // blockContents (resident or lazy-reloaded from the store) feeds the
    // folded-original-text corpus.
    const ownOriginals = ctx ? originalTextsOf(ctx.session) : undefined;
    const ownStored = ctx ? storedContentsOf(ctx.session) : undefined;
    // #1125: honor the param description's "Defaults to the current conversation" —
    // the literal "current" (any case) resolves to this session, not the foreign lookup.
    if (!requested || requested === sessionId || requested.toLowerCase() === "current") {
        const local = executeSearchContext(args, core, state, undefined, plan, ownOriginals, ownStored, ctx?.compressMessages);
        // #1333: a derived session (pi RLM child) has no blocks of its own —
        // fall back to the recorded parent chain (read-only) instead of a
        // bare "nothing to search".
        if (
            local.text.startsWith("[No compressed blocks exist yet") ||
            local.text.startsWith('[No blocks matched "') ||
            local.text.startsWith('[No stored CCR payloads matched "')
        ) {
            const self2 = peekSession(sessionId);
            if (self2) {
                for (const anc of derivedAncestorSessions(self2)) {
                    const inherited = executeSearchContext(args, core, anc.state, anc.id, undefined, originalTextsOf(anc), storedContentsOf(anc));
                    if (inherited.text.startsWith("Found ")) return inherited;
                }
            }
        }
        return local;
    }
    // A self-reference under an alias form (canonical pfa-* id) keeps plain
    // current-session semantics — no "historical session" framing.
    const self = peekSession(requested) ?? findSessionByCanonicalId(requested);
    if (self?.id === sessionId) return executeSearchContext(args, core, state, undefined, plan, ownOriginals, ownStored, ctx?.compressMessages);
    const resident = self ?? undefined;
    const foreign = resolveForeignSessionState(requested);
    if (!foreign) return toolFail(`[search_context FAILED: unknown session "${requested}"]`);
    // Store-only sessions have no Session object in memory — their folded
    // originals are not reachable here; the search degrades to summaries.
    return executeSearchContext(
        args,
        core,
        foreign,
        requested,
        undefined,
        resident ? originalTextsOf(resident) : undefined,
        resident ? storedContentsOf(resident) : undefined,
    );
}
