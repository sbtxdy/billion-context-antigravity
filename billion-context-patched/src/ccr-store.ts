import {
    applyRetrieve,
    buildStoredPlaceholder,
    contentStoreStats,
    createContentStore,
    DEFAULT_CCR_CONFIG,
    defaultCountTokens,
    noteRetrieval,
    RETRIEVE_TOOL_NAME,
    type Config as KernelConfig,
    type CoreMessage,
    type MessageContentStore,
    type RetrievalExport,
} from "acp-kernel";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { log as loggerLog } from "./logger.js";
import { stateDir } from "./paths.js";
import { restoreExportDirName } from "./image-restore.js";
import { confirmReturns, rebindFeedbackSource, recordFoldReturn, recordIngressArchive, recordRetrieveResponse, type ReturnFeedback } from "./context-feedback.js";
import { getStore } from "./persist.js";
import type { CompressSettings } from "./config.js";
import { ccrRetrievalTtlMs as knobCcrRetrievalTtlMs } from "./knobs.js";
import type { PendingRetrieval, Session } from "./session.js";
import { toolFail, toolOk, type ProxyToolResult } from "./proxy-tool-result.js";
import {
    clearSessionRetrieveLoopState,
    consumeJustDeliveredDeferredRetrieveKeys,
    EXACT_REPEAT_RETRIEVE_BLOCK_THRESHOLD,
    exactRetrieveCountsBySession,
    getSessionHashCount,
    lookupVerifiedExportedPath,
    normalizeRetrieveRef,
    parseRetrieveSliceArgs,
    recordJustDeliveredDeferredRetrieveKey,
    recordRetrieveHit,
    recordSessionExportedPath,
    recordSessionHashCount,
    resolveEffectiveRetrieveTargetFromStore,
    retrieveCallKey,
    rollbackJustDeliveredDeferredRetrieveKeys,
    sliceRetrieveCountsBySession,
} from "./ccr-retrieve-state.js";

export {
    clearSessionRetrieveLoopState,
    consumeJustDeliveredDeferredRetrieveKeys,
    normalizeRetrieveRef,
    parseRetrieveSliceArgs,
    retrieveCallKey,
};

export type CcrSettings = NonNullable<CompressSettings["ccr"]> & { retrieveInlineTokens?: number };

const EFFECTIVE_CCR_KEY = "effectiveCcr";

/** Stamp the last-resolved CCR policy onto the session (per-request; the
 *  processTurn loop config must match or be stripped, mirroring absorb). */
export function storeEffectiveCcr(session: Session, ccr: CcrSettings | undefined): void {
    session.metadata[EFFECTIVE_CCR_KEY] = ccr ?? null;
    // [review #1273] Disarming must also drop any queued full-text injection:
    // a retrieve issued on a lane that later switches to a non-CCR wire
    // (responses/google, or the plugin base-config gate above) would otherwise
    // flush as a stale trailing full-text message whenever the lane re-arms at
    // an unrelated conversation point. [#1343] The drop is now OBSERVABLE —
    // every acked-but-undelivered ref is logged with its reason and a
    // corrective note is queued, instead of a silent truncate.
    if (!ccr) {
        const carrierRefs = carrierOf(session).map((p) => p.ref);
        const ledgerRefs = readLedger(session).map((e) => e.ref);
        const allRefs = [...new Set([...carrierRefs, ...ledgerRefs])];
        if (allRefs.length > 0) dropRetrievals(session, allRefs, "CCR disarmed before delivery");
    }
}

/** Read back the CCR policy stamped by {@link storeEffectiveCcr}. */
export function effectiveCcr(session: Session | undefined): CcrSettings | undefined {
    const meta = session?.metadata[EFFECTIVE_CCR_KEY];
    if (meta && typeof meta === "object" && typeof (meta as CcrSettings).enabled === "boolean") {
        return meta as CcrSettings;
    }
    return undefined;
}

export function ccrEnabled(session: Session | undefined): boolean {
    return effectiveCcr(session)?.enabled === true;
}

// #3400: per-request stamp of the acp_read_original_image TOOL registration gate.
// The rescale PASS itself runs on every lane (governed by the BILI_IMAGE_RESCALE
// knob); only the manifest registration and the annotation's invocation entry
// follow this stamp — codex/plugin lanes get size-only notes.
const EFFECTIVE_IMAGE_RESCALE_KEY = "effectiveImageRescale";

/** Stamp whether acp_read_original_image may be registered for this session's
 *  lane (per-request; mirrors the storeEffectiveCcr site). */
export function storeEffectiveImageRescale(session: Session, armed: boolean | undefined): void {
    // Absent == not armed (imageRescaleToolArmed reads === true). Writing only the
    // armed state keeps non-armed lanes' metadata byte-identical to pre-#3400
    // (storage-render digests pin that shape).
    if (armed === true) session.metadata[EFFECTIVE_IMAGE_RESCALE_KEY] = true;
    else delete session.metadata[EFFECTIVE_IMAGE_RESCALE_KEY];
}

/** Read back the #3400 tool-registration stamp. */
export function imageRescaleToolArmed(session: Session | undefined): boolean {
    return session?.metadata[EFFECTIVE_IMAGE_RESCALE_KEY] === true;
}

/** Model-facing retrieve tool name for this session: the config `ccr.toolName`
 *  override when set, else the kernel default. */
export function retrieveToolName(session: Session | undefined): string {
    return effectiveCcr(session)?.toolName ?? RETRIEVE_TOOL_NAME;
}

function retrieveInlineTokenLimit(session: Session | undefined): number | undefined {
    const raw = effectiveCcr(session)?.retrieveInlineTokens;
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return undefined;
    return Math.floor(raw);
}

/** [#1345] The loop config's ccr block must be exactly what the session stamp
 *  says — the stamp is the single CCR policy source for the whole pipeline:
 *  disarmed → stripped; armed → resolved (defaults filled) from the stamped
 *  block, NOT from the request-resolved config. In plugin mode the two can
 *  differ by design: the static manifest governs, so the entire plugin-mode
 *  ccr block follows the base config (see the stamp site in server.ts). */
export function ccrLoopConfig(session: Session | undefined, config: KernelConfig): KernelConfig {
    if (!ccrEnabled(session)) return { ...config, ccr: undefined };
    const eff = effectiveCcr(session);
    if (!eff) return config;
    return { ...config, ccr: { ...DEFAULT_CCR_CONFIG, ...eff } };
}


/** Lazily materialize the session's kernel content-store envelope: loaded
 *  from the session's content-store.json on first touch, fresh when the file
 *  is absent; corrupt originals are refused under bounded startup (#2803)
 *  and degrade to a warned fresh store for legacy direct callers. */
export function contentStoreOf(session: Session): MessageContentStore {
    if (!session.contentStore) {
        // #2960 ③: unified-first. In full mode the index row's ccr mirror is
        // at least as fresh as the sidecar (the sidecar saves payload-first
        // in the same persist cycle that ingests the row), and it survives a
        // lost/deleted sidecar. Legacy/shadow modes and rollback keep the
        // file path unchanged.
        session.contentStore = getStore().unifiedCcrFor(session.id)
            ?? getStore().loadContentStore(session)
            ?? createContentStore();
    }
    return session.contentStore;
}

/** Preserve citation ordinals and archived originals for unambiguous fold re-anchors. */
export function rebindClaimedMessageRefs(session: Session, claims: ReadonlyMap<string, string[]>, incoming: ReadonlyMap<string, CoreMessage>): void {
    const targetCounts = new Map<string, number>();
    for (const targets of claims.values()) {
        for (const id of targets) targetCounts.set(id, (targetCounts.get(id) ?? 0) + 1);
    }
    const refs = session.state.messageRefs;
    if (!refs) return;
    let nextRefs: typeof refs | undefined;
    let nextStore: MessageContentStore | undefined;
    for (const [oldId, targets] of claims) {
        const newId = targets[0];
        if (incoming.has(oldId) || targets.length !== 1 || targetCounts.get(newId) !== 1 || refs.byRaw[newId]) continue;
        const ref = refs.byRaw[oldId];
        if (!ref || refs.byRef[ref] !== oldId) continue;
        const store = contentStoreOf(session);
        const entry = store.byRef[ref];
        if (entry && entry.rawId !== oldId) continue;
        nextRefs ??= { byRaw: { ...refs.byRaw }, byRef: { ...refs.byRef } };
        delete nextRefs.byRaw[oldId];
        nextRefs.byRaw[newId] = ref;
        nextRefs.byRef[ref] = newId;
        // startRef and endRef keep the same ordinals across a re-anchor.
        if (entry) {
            nextStore ??= { ...store, byRef: { ...store.byRef } };
            nextStore.byRef[ref] = { ...entry, rawId: newId };
            rebindFeedbackSource(session.metadata, entry, newId);
        }
    }
    if (nextRefs) {
        // The baseline may itself have no archive. Follow the surviving ref
        // only on a verified one-to-one claim, without mutating prior snapshots.
        const store = contentStoreOf(session);
        for (const [ref, delta] of Object.entries(store.byRef)) {
            if (!delta.baseId || nextRefs.byRaw[delta.baseId]) continue;
            const baseRef = refs.byRaw[delta.baseId];
            const rebound = baseRef && nextRefs.byRef[baseRef];
            if (!rebound || rebound === delta.baseId) continue;
            nextStore ??= { ...store, byRef: { ...store.byRef } };
            nextStore.byRef[ref] = { ...nextStore.byRef[ref]!, baseId: rebound };
        }
        session.state.messageRefs = nextRefs;
    }
    if (nextStore) {
        session.contentStore = nextStore;
        session.contentStoreDirty = true;
    }
}

/** Adopt the store returned by kernel processTurn (append-only, first write
 *  wins — refs are never rewritten). Stats and the persist dirty flag move
 *  only when new entries appeared, so a no-growth turn costs nothing.
 *  Stage ingress metrics until an upstream accepts these placeholders. */
export function adoptContentStore(session: Session, store: MessageContentStore, source?: "ingress", scope?: string): void {
    const prev = session.contentStore;
    // #4788 phase-2 dropped prev can be a lazy re-materialize proxy whose disk
    // proof vanished after the drop (envelope lost/corrupted). Touching it
    // throws by design (#2674 payload-first discipline) — but nothing READABLE
    // lived in that proxy (its loader already failed), so an unrecoverable
    // prev degrades to "no prior refs" instead of aborting the turn: the
    // incoming store stays authoritative and the session survives to its next
    // save instead of hard-erroring on every subsequent touch.
    let prevRefs: Set<string> | null = null;
    if (prev) {
        try {
            prevRefs = new Set(Object.keys(prev.byRef));
        } catch (err) {
            loggerLog("warn", `[ccr] lazy content store for ${session.id} could not be re-materialized during adopt (${String(err instanceof Error ? err.message : err)}) — proceeding with the incoming store as the full set`);
        }
    }
    const added = !prev || prevRefs === null
        ? Object.entries(store.byRef)
        : Object.entries(store.byRef).filter(([ref, entry]) => !prevRefs!.has(ref) ||
            (prev.byRef[ref]?.foldBackupOnly && !entry.foldBackupOnly));
    session.contentStore = store;
    if (added.length === 0) return;
    let saved = 0;
    for (const [ref, entry] of added) {
        const placeholder = buildStoredPlaceholder({ ...entry, ref, retrieveToolName: retrieveToolName(session) });
        if (!prevRefs?.has(ref)) saved += Math.max(0, entry.chars - Buffer.byteLength(placeholder, "utf8"));
        if (source === "ingress" && (!prev || prevRefs)) {
            recordIngressArchive(session.metadata, entry, placeholder, { scope });
        }
    }
    session.stats.storedBytes = contentStoreStats(store).totalChars;
    session.stats.storeBytesSaved = (session.stats.storeBytesSaved ?? 0) + saved;
    session.contentStoreDirty = true;
}

/** Ref-filtered independent clone of a content store (#1341): copies exactly
 *  the byRef entries named in `refs` plus their byHash payloads (content-
 *  addressed, so two refs sharing a hash copy one payload). Entry objects are
 *  shallow-copied — the result shares no mutable state with the source.
 *  Returns null when nothing matches: callers must not seed an empty store
 *  (no artifact, no dirty flag). */
export function cloneStoreForRefs(store: MessageContentStore, refs: Iterable<string>): MessageContentStore | null {
    const wanted = new Set(refs);
    const byRef: MessageContentStore["byRef"] = {};
    const byHash: MessageContentStore["byHash"] = {};
    for (const [ref, entry] of Object.entries(store.byRef)) {
        if (!wanted.has(ref)) continue;
        byRef[ref] = { ...entry };
        const text = store.byHash[entry.hash];
        if (text !== undefined && !(entry.hash in byHash)) byHash[entry.hash] = text;
    }
    return Object.keys(byRef).length > 0 ? { version: 1, byHash, byRef } : null;
}

/** Execute a retrieve-tool call against the kernel store: resolve the ref,
 *  count hit/miss, and return the framed original IN THE TOOL RESULT ITSELF
 *  (GHSA jc6g v2: untrusted data rides back at the trust tier it came from,
 *  never as a host-synthesized system message). Originals at or above the
 *  inline threshold are exported to
 *  <stateDir>/retrieve/text/<sessionDir>/<ref>.txt and the tool result carries
 *  a file pointer the model reads with its file tool.
 *  When slice parameters (lineStart/lineEnd/pattern) are given, returns a
 *  bounded inline slice directly. A hallucinated ref costs one tool call. */
/** Number of valid sliced hits on the same oversized ref at which sliced
 *  `acp_retrieve` also exports the full original to disk and appends a file
 *  pointer, breaking cross-turn amnesia paging loops and their prompt-cache
 *  resets. */
const REPEAT_SLICE_EXPORT_THRESHOLD = 3;

export function executeRetrieve(
    args: Record<string, unknown>, session: Session, messages = session.lastMessages ?? [],
    pending?: ReturnFeedback[], replyTokens?: number,
): ProxyToolResult {
    session.stats.retrieveCalls = (session.stats.retrieveCalls ?? 0) + 1;
    const ref = normalizeRetrieveRef(args.ref);
    if (!ref) {
        session.stats.retrieveMisses = (session.stats.retrieveMisses ?? 0) + 1;
        return toolFail(`[${retrieveToolName(session)} FAILED: ref (an mNNNNN id) is required]`);
    }
    const sliceArgs = parseRetrieveSliceArgs(args);
    const hasSlice =
        sliceArgs.lineStart !== undefined
        || sliceArgs.lineEnd !== undefined
        || sliceArgs.pattern !== undefined;
    const store = contentStoreOf(session);
    let effectiveRef = ref;
    let redirectNote = "";
    if (!store.byRef[effectiveRef] && session.state.messageRefs?.byRef?.[effectiveRef] === undefined) {
        const rawId = session.restampSuperseded?.get(effectiveRef);
        const liveRef = rawId !== undefined ? session.state.messageRefs?.byRaw?.[rawId] : undefined;
        if (typeof liveRef === "string" && liveRef !== effectiveRef && store.byRef[liveRef]) {
            redirectNote = `[Note: #${effectiveRef} was renumbered to #${liveRef} after ledger alignment — serving #${liveRef}]\n`;
            effectiveRef = liveRef;
        }
    }
    const entry = store.byRef[effectiveRef];
    const entryHash = entry?.hash;
    const nextSliceCount = hasSlice ? getSessionHashCount(sliceRetrieveCountsBySession, session, effectiveRef, entryHash) + 1 : 0;
    const exactKey = retrieveCallKey(effectiveRef, sliceArgs);
    const nextExactCount = entryHash !== undefined
        ? getSessionHashCount(exactRetrieveCountsBySession, session, exactKey, entryHash) + 1
        : 0;
    const inlineTokenLimit = retrieveInlineTokenLimit(session);
    const toolName = retrieveToolName(session);
    if (
        entry !== undefined &&
        entryHash !== undefined &&
        store.byHash[entryHash] !== undefined &&
        nextExactCount >= EXACT_REPEAT_RETRIEVE_BLOCK_THRESHOLD
    ) {
        recordSessionHashCount(exactRetrieveCountsBySession, session, exactKey, entryHash);
        const subject = entry.command || entry.head;
        const limit = inlineTokenLimit ?? DEFAULT_CCR_CONFIG.retrieveInlineTokens ?? 4000;
        let exportHint = "";
        let exportedPath: string | undefined;
        if (entry.tokens >= limit) {
            const exportPath = join(retrievalExportDir(session.id), `${effectiveRef}.txt`);
            const rawText = store.byHash[entryHash]!;
            if (writeRetrievalExport({ path: exportPath, text: rawText })) {
                recordSessionExportedPath(session, effectiveRef, entryHash, exportPath);
                exportHint = ` Exported file: ${exportPath}.`;
                exportedPath = exportPath;
            }
        }
        loggerLog("warn", `[ccr] blocked repeated identical retrieve ${effectiveRef} (${nextExactCount}× this session)`);
        return {
            ...toolFail(
                `[${toolName} BLOCKED: #${effectiveRef} was already retrieved ${nextExactCount - 1}× with identical parameters this session (${entry.kind}${subject ? ` · ${subject}` : ""}). Retrieved payloads are ephemeral across turns and repeated identical calls waste context/cache. Use facts already gathered, pass narrower lineStart/lineEnd/pattern slices, or read the source/exported file directly.${exportHint}]`,
            ),
            ...(exportedPath !== undefined ? { exportedPath } : {}),
        };
    }
    // Keep the same budget on export failure. A plain retry must not restore
    // the full slice or charge a read for a result we had to pause.
    const request = {
        store, ref: effectiveRef, inlineTokenLimit, ...sliceArgs,
        sliceTokenBudget: replyTokens === undefined ? undefined : Math.max(0, replyTokens - defaultCountTokens(redirectNote)),
    };
    const result = applyRetrieve({
        ...request, exportDir: retrievalExportDir(session.id),
        ...(hasSlice && nextSliceCount >= REPEAT_SLICE_EXPORT_THRESHOLD
            ? { exportAlongsideSlice: true, repeatCount: nextSliceCount }
            : {}),
        ...(nextExactCount >= 2 ? { exactRepeatCount: nextExactCount, retrieveToolName: toolName } : {}),
    });
    // Whole originals and file receipts are indivisible. Never truncate a
    // path, untrusted-data frame or diagnostic to fit the remainder.
    if ((!result.ok && result.reason === "slice-budget") ||
        (result.ok && replyTokens !== undefined && defaultCountTokens(redirectNote + result.toolResultText) > replyTokens)) {
        return toolOk(`[${toolName} PAUSED: result exceeds the remaining inline retrieval budget. Use a smaller slice or the information already returned.]`);
    }
    if (!result.ok) {
        session.stats.retrieveMisses = (session.stats.retrieveMisses ?? 0) + 1;
        loggerLog("info", `[ccr] retrieve ${effectiveRef}: miss (${result.reason})`);
        return toolFail(result.toolResultText);
    }
    session.stats.retrieveHits = (session.stats.retrieveHits ?? 0) + 1;
    session.state = noteRetrieval(session.state);
    recordRetrieveHit(session, effectiveRef);
    const delivered = (text: string, inlineBody: string | null) => {
        const receipt = redirectNote + text;
        recordRetrieveResponse(session.metadata, messages, result.entry, receipt, inlineBody, pending);
        return toolOk(receipt);
    };
    const isOutOfRangeSlice =
        hasSlice
        && result.text === ""
        && result.toolResultText.includes("· out of range:");
    if (isOutOfRangeSlice) {
        const plain = result.export !== undefined
            ? applyRetrieve(request)
            : result;
        const text = plain.ok ? plain.toolResultText : result.toolResultText;
        recordSessionHashCount(exactRetrieveCountsBySession, session, exactKey, result.entry.hash);
        session.stats.retrieveDelivered = (session.stats.retrieveDelivered ?? 0) + 1;
        loggerLog("info", `[ccr] retrieve ${effectiveRef} (${result.entry.tokens} tok, ${result.entry.chars} chars, out-of-range slice)`);
        return delivered(text, "");
    }
    if (hasSlice) {
        recordSessionHashCount(sliceRetrieveCountsBySession, session, effectiveRef, result.entry.hash);
    }
    if (result.export !== undefined && !writeRetrievalExport(result.export)) {
        if (hasSlice) {
            // Degrade cleanly to the requested inline slice without a dead file pointer.
            const fallback = applyRetrieve(request);
            if (fallback.ok) {
                recordSessionHashCount(exactRetrieveCountsBySession, session, exactKey, fallback.entry.hash);
                session.stats.retrieveDelivered = (session.stats.retrieveDelivered ?? 0) + 1;
                loggerLog("info", `[ccr] retrieve ${effectiveRef} (${fallback.entry.tokens} tok, ${fallback.entry.chars} chars, repeat-slice export failed — delivered slice only)`);
                return delivered(fallback.toolResultText, fallback.text);
            }
        }
        // The pointer names a file we could not write — degrade to a bounded
        // head preview instead of handing the model a dead path.
        return toolFail(`[${retrieveToolName(session)} FAILED: could not write ${result.export.path} — head preview follows]\n${result.entry.head}`);
    }
    if (result.export !== undefined) {
        recordSessionExportedPath(session, effectiveRef, result.entry.hash, result.export.path);
    }
    recordSessionHashCount(exactRetrieveCountsBySession, session, exactKey, result.entry.hash);
    // Delivery is the tool result itself (the #1343 queued-injection
    // lifecycle is retired for CCR): the hit is delivered the moment this
    // returns, so it counts as delivered now — nothing left to queue.
    session.stats.retrieveDelivered = (session.stats.retrieveDelivered ?? 0) + 1;
    loggerLog("info", `[ccr] retrieve ${effectiveRef} (${result.entry.tokens} tok, ${result.entry.chars} chars${result.export ? `, exported ${result.export.path}` : ""})`);
    return {
        ...delivered(result.toolResultText, result.export && (!hasSlice || !result.text.trim()) ? null : result.text),
        ...(result.export ? { exportedPath: result.export.path } : {}),
    };
}

/** Host side of the kernel RetrievalExport effect: exports land under
 *  <stateDir>/retrieve/text/<sessionDir>/<ref>.txt with 0600 (folded
 *  conversation content is not world-readable on multi-user hosts), parents
 *  created on demand. mNNNNN refs are per-session sequence numbers (and reset
 *  on rebase), so exports are partitioned by session id via restoreExportDirName
 *  and overwritten on export. */
function retrievalExportDir(sessionId: string): string {
    return join(stateDir(), "retrieve", "text", restoreExportDirName(sessionId));
}

function writeRetrievalExport(exported: RetrievalExport): boolean {
    try {
        mkdirSync(dirname(exported.path), { recursive: true });
        writeFileSync(exported.path, exported.text, { encoding: "utf8", mode: 0o600 });
        return true;
    } catch (e) {
        loggerLog("warn", `[ccr] retrieve export write failed (${exported.path}): ${String(e)}`);
        return false;
    }
}

// [#1343] Delivery lifecycle for queued retrievals. The ack is committed the
// moment executeRetrieve returns, but the full text only reaches the model on a
// LATER upstream request — so every item is tracked through
//   queued → attached (snapshot onto a Prepared) → delivered | dropped
// and NO loss may be silent: each drop logs refs+count+reason and queues a
// corrective note. Durable bookkeeping lives in session.metadata (round-trips
// to disk unchanged); the injection payloads stay in-memory only.

type UndeliveredEntry = { ref: string; tokens: number; chars: number };
// [#1457] A corrective note carries a stable id assigned ONCE at creation:
// notes are snapshotted onto outgoing requests without being consumed, and
// committed by id only after upstream confirms delivery (2xx). The id
// round-trips in session.metadata, so it survives restarts, and concurrent
// same-session requests can't clobber each other's commits. Pre-#1457
// persisted notes carry no id — readers normalize them to "" so they ride
// the same path and clear on the first confirmed delivery.
type DropNote = { id: string; refs: string[]; reason: string; createdAt: number };
const MAX_DROP_NOTES = 64;

function readLedger(session: Session): UndeliveredEntry[] {
    const v = session.metadata.ccrUndelivered;
    return Array.isArray(v) ? (v as UndeliveredEntry[]) : [];
}

// Some session paths (and test harnesses) leave the in-memory carrier unset;
// treat an absent carrier as empty rather than crash (preserves the pre-#1343
// `pendingRetrievals?.length` tolerance). Writers assign a defined array.
function carrierOf(session: Session): PendingRetrieval[] {
    return session.pendingRetrievals ?? [];
}

function retrievalTtlMs(): number {
    return knobCcrRetrievalTtlMs();
}

function bufferDropNote(session: Session, refs: string[], reason: string): void {
    const existing = session.metadata.ccrDropNotes;
    const arr = Array.isArray(existing) ? (existing as DropNote[]) : [];
    arr.push({ id: randomUUID(), refs, reason, createdAt: Date.now() });
    // Bounded: undelivered notes are rare (one per loss event); the cap only
    // guards a pathological never-delivered loop from growing metadata forever.
    while (arr.length > MAX_DROP_NOTES) {
        const evicted = arr.shift();
        loggerLog("warn", `[ccr] corrective note buffer full (${MAX_DROP_NOTES}) — evicting oldest (${evicted?.refs.join(", ") ?? "?"}: ${evicted?.reason ?? "?"})`);
    }
    session.metadata.ccrDropNotes = arr;
}

/** Snapshot the currently-queued items WITHOUT removing them. Plugin-lane
 *  prepares attach these to the outgoing request; the items stay in the queue
 *  until commit/drop, so an overflow-refold re-prepare re-sends them and a
 *  concurrent same-session request is resolved by ref-set filtering. */
export function snapshotPendingRetrievals(session: Session): PendingRetrieval[] {
    return carrierOf(session).slice();
}

function rangeReturnTokens(items: readonly PendingRetrieval[], requested?: ReadonlySet<string>): number {
    let tokens = 0;
    for (const p of items) {
        if (!p.ccr && p.ref.startsWith("acp_retrieved_range_") && (!requested || requested.has(p.ref))) tokens += p.tokens;
    }
    return tokens;
}

/** Confirmed upstream success: remove the delivered refs from carrier + ledger
 *  and count them. Idempotent (a concurrent prior removal is a no-op). */
export function commitRetrievals(session: Session, refs: Iterable<string>): void {
    const requested = [...new Set(refs)];
    if (requested.length === 0) return;
    const reqSet = new Set(requested);
    const carrier = carrierOf(session);
    const ledger = readLedger(session);
    const inCarrier = carrier.filter((p) => reqSet.has(p.ref));
    const inLedger = ledger.filter((e) => reqSet.has(e.ref));
    if (inCarrier.length === 0 && inLedger.length === 0) return;
    session.pendingRetrievals = carrier.filter((p) => !reqSet.has(p.ref));
    session.metadata.ccrUndelivered = ledger.filter((e) => !reqSet.has(e.ref));
    recordFoldReturn(session.metadata, rangeReturnTokens(inCarrier));
    // Only CCR retrieves count as delivered; plain carriers (#1207 range restore) are removed without touching the metric.
    const ccr = new Set<string>([...inCarrier.filter((p) => p.ccr).map((p) => p.ref), ...inLedger.map((e) => e.ref)]);
    if (ccr.size > 0) session.stats.retrieveDelivered = (session.stats.retrieveDelivered ?? 0) + ccr.size;
}

function isRetryableRetrievalDropReason(reason: string): boolean {
    if (reason === "upstream circuit open" || reason === "upstream network failure") return true;
    const m = /^upstream HTTP (\d{3})$/.exec(reason);
    if (!m) return false;
    const status = Number(m[1]);
    return status === 429 || (status >= 500 && status <= 599);
}

/** Undelivered loss: remove the refs from carrier + ledger, log refs+count+
 *  reason at warn, bump the failure counter, and queue a corrective note for
 *  the next round. Deferred proxy-loop items (`deferredProxy: true`) stay
 *  queued across retryable failures (429/5xx/network/circuit-open) so the
 *  client's immediate retry still delivers them, and drop loudly with a
 *  corrective note on non-retryable 4xx, eviction, or TTL expiry. Idempotent. */
export function dropRetrievals(session: Session, refs: Iterable<string>, reason: string): void {
    const requested = [...new Set(refs)];
    if (requested.length === 0) return;
    const reqSet = new Set(requested);
    const carrier = carrierOf(session);
    const ledger = readLedger(session);
    const inCarrier = carrier.filter((p) => reqSet.has(p.ref));
    const inLedger = ledger.filter((e) => reqSet.has(e.ref));
    if (inCarrier.length === 0 && inLedger.length === 0) return;
    const retryable = isRetryableRetrievalDropReason(reason);
    const keptDeferred = retryable ? inCarrier.filter((p) => p.deferredProxy && !p.ccr) : [];
    const keptRefs = new Set(keptDeferred.map((p) => p.ref));
    if (keptDeferred.length > 0) {
        loggerLog("warn", `[ccr] keeping ${keptDeferred.length} deferred proxy retrieval(s) queued for retry (${reason}): ${keptDeferred.map((p) => p.ref).join(", ")}`);
    }
    const droppedCarrier = inCarrier.filter((p) => !keptRefs.has(p.ref));
    session.pendingRetrievals = carrier.filter((p) => !reqSet.has(p.ref) || keptRefs.has(p.ref));
    session.metadata.ccrUndelivered = ledger.filter((e) => !reqSet.has(e.ref));
    // Plain carriers (#1207 range restore without deferredProxy) lose on failure silently as before.
    // CCR acks AND non-retryable/expired deferredProxy items get observable loss (log + counter + corrective note).
    const observableRefs = [
        ...new Set([
            ...droppedCarrier.filter((p) => p.ccr || p.deferredProxy).map((p) => p.ref),
            ...inLedger.map((e) => e.ref),
        ]),
    ];
    if (observableRefs.length === 0) return;
    const tok = droppedCarrier.filter((p) => p.ccr || p.deferredProxy).reduce((s, p) => s + p.tokens, 0);
    session.stats.retrieveDropped = (session.stats.retrieveDropped ?? 0) + observableRefs.length;
    loggerLog("warn", `[ccr] ${observableRefs.length} retrieval(s) not delivered (${reason}): ${observableRefs.join(", ")}${tok ? ` (${tok} tok)` : ""}`);
    bufferDropNote(session, observableRefs, reason);
}

/** Loud TTL expiry: drop items still waiting for a qualifying request past the
 *  window (window 4 — no silent multi-turn leakage). */
export function pruneExpiredRetrievals(session: Session, now = Date.now()): void {
    const ttl = retrievalTtlMs();
    if (ttl <= 0) return;
    const expired = carrierOf(session).filter((p) => (p.ccr || p.deferredProxy) && now - p.queuedAt > ttl).map((p) => p.ref);
    if (expired.length > 0) dropRetrievals(session, expired, `still queued after ${ttl}ms without a delivery request`);
}

/** Restart detection: after a reload the in-memory carrier is empty but the
 *  durable ledger may still hold acked-but-never-delivered refs. Any such ref
 *  with NO live carrier was lost across the restart — report it. Refs that DO
 *  have a live carrier (re-retrieved post-load) are left alone for normal
 *  delivery. Keyed off ccrReconcilePending (set at load), NOT `restored`:
 *  getSession() clears the latter on the first request — the very request
 *  this reconcile must run in (#1343 review). */
export function reconcileReloadedRetrievals(session: Session): void {
    if (!session.ccrReconcilePending) return;
    session.ccrReconcilePending = false;
    const carried = new Set(carrierOf(session).map((p) => p.ref));
    const lost = readLedger(session).filter((e) => !carried.has(e.ref)).map((e) => e.ref);
    if (lost.length > 0) dropRetrievals(session, lost, "proxy restarted before delivery");
}

/** [#1457] Non-destructive snapshot of buffered drop notes: reading them must
 *  not consume them — consumption happens ONLY when upstream confirms delivery
 *  of the request that carried them (commitRetrievalNotes). Returns [] when
 *  nothing is pending. Legacy entries without an id normalize to "". */
export function snapshotRetrievalNotes(session: Session): DropNote[] {
    const v = session.metadata.ccrDropNotes;
    if (!Array.isArray(v) || v.length === 0) return [];
    return (v as DropNote[]).map((n) => ({ ...n, id: typeof n.id === "string" ? n.id : "" }));
}

const CANONICAL_CCR_REF_RE = /^m\d{5,}$/;

/** Render buffered drop notes into ONE model-facing correction (pure — does
 *  not consume them). Returns null when nothing is pending. Rides as an
 *  ephemeral trailing user message (same channel as nudges). */
export function renderRetrievalNotes(notes: DropNote[]): string | null {
    if (notes.length === 0) return null;
    const ccrParts: string[] = [];
    const deferredParts: string[] = [];
    for (const n of notes) {
        const ccrRefs = n.refs.filter((r) => CANONICAL_CCR_REF_RE.test(r));
        const synthRefs = n.refs.filter((r) => !CANONICAL_CCR_REF_RE.test(r));
        if (ccrRefs.length > 0) ccrParts.push(`${ccrRefs.join(", ")}: ${n.reason}`);
        if (synthRefs.length > 0) deferredParts.push(`${synthRefs.length} deferred proxy tool result(s) (${n.reason})`);
    }
    const sections: string[] = [];
    if (ccrParts.length > 0) {
        sections.push(
            `[billion-context] Earlier acp_retrieve result(s) were NOT delivered, so their acks are stale and you do NOT have that content: ${ccrParts.join("; ")}. Re-issue acp_retrieve for any ref above to fetch it.`,
        );
    }
    if (deferredParts.length > 0) {
        sections.push(
            `[billion-context] Earlier deferred proxy result(s) were NOT delivered (${deferredParts.join("; ")}). Re-run the needed context tool if you still require that output.`,
        );
    }
    return sections.length > 0 ? sections.join("\n") : null;
}

/** Confirmed upstream success for the request that carried these notes: remove
 *  exactly the given ids (idempotent — a note created after the snapshot is
 *  untouched, a double-commit is a no-op). Notes that were never attached stay
 *  pending for the next request. */
export function commitRetrievalNotes(session: Session, ids: Iterable<string>): void {
    const requested = [...new Set(ids)];
    if (requested.length === 0) return;
    const v = session.metadata.ccrDropNotes;
    if (!Array.isArray(v) || v.length === 0) return;
    const reqSet = new Set(requested);
    const remaining = (v as DropNote[]).filter((n) => !reqSet.has(typeof n.id === "string" ? n.id : ""));
    if (remaining.length === v.length) return;
    if (remaining.length === 0) delete session.metadata.ccrDropNotes;
    else session.metadata.ccrDropNotes = remaining;
    loggerLog("info", `[ccr] ${v.length - remaining.length} corrective note(s) confirmed delivered`);
}

export interface CommittedRetrievalRollback {
    rangeReturn?: { epoch: unknown; tokens: number };
    deferredItems: PendingRetrieval[];
    deliveredDeferredKeys: Array<{ callKey: string; hash: string }>;
    ccrRefs: string[];
    ccrTokens: number;
    notes: DropNote[];
}

/** Snapshot deliverable retrievals + corrective notes before committing them at
 *  HTTP 2xx header arrival, so a subsequent 2xx body/stream failure can restore
 *  deferred items and unconfirmed corrective notes without leaking duplicates
 *  into an in-turn Round 2 drain. */
export function commitRetrievalsWithRollback(
    session: Session,
    refs?: Iterable<string>,
    noteIds?: Iterable<string>,
): CommittedRetrievalRollback | undefined {
    const requestedRefs = refs ? [...new Set(refs)] : [];
    const reqSet = new Set(requestedRefs);
    const carrier = carrierOf(session);
    const ledger = readLedger(session);
    const deferredItems = reqSet.size > 0
        ? carrier.filter((p) => reqSet.has(p.ref) && p.deferredProxy === true && !p.ccr)
        : [];
    const ccrRefs = reqSet.size > 0
        ? [
              ...new Set([
                  ...carrier.filter((p) => reqSet.has(p.ref) && p.ccr).map((p) => p.ref),
                  ...ledger.filter((e) => reqSet.has(e.ref)).map((e) => e.ref),
              ]),
          ]
        : [];
    const ccrTokens = reqSet.size > 0
        ? carrier.filter((p) => reqSet.has(p.ref) && p.ccr).reduce((s, p) => s + p.tokens, 0)
        : 0;
    const requestedNotes = noteIds ? [...new Set(noteIds)] : [];
    const noteSet = new Set(requestedNotes);
    const notes = noteSet.size > 0
        ? snapshotRetrievalNotes(session).filter((n) => noteSet.has(n.id))
        : [];
    const deliveredDeferredKeys: Array<{ callKey: string; hash: string }> = [];
    for (const item of deferredItems) {
        if (item.retrieveDedup) {
            deliveredDeferredKeys.push({ callKey: item.retrieveDedup.callKey, hash: item.retrieveDedup.hash });
            recordJustDeliveredDeferredRetrieveKey(session, item.retrieveDedup.callKey, item.retrieveDedup.hash);
        }
    }
    const rangeTokens = requestedRefs.length > 0 ? rangeReturnTokens(carrier, reqSet) : 0;
    if (requestedRefs.length > 0) commitRetrievals(session, requestedRefs);
    if (requestedNotes.length > 0) commitRetrievalNotes(session, requestedNotes);
    if (deferredItems.length === 0 && ccrRefs.length === 0 && notes.length === 0 && !rangeTokens) {
        return undefined;
    }
    const rb: CommittedRetrievalRollback = { deferredItems, deliveredDeferredKeys, ccrRefs, ccrTokens, notes };
    if (rangeTokens) rb.rangeReturn = { epoch: session.metadata.contextFeedback, tokens: rangeTokens };
    return rb;
}

export function rollbackRangeFeedback(session: Session, rb: CommittedRetrievalRollback): boolean {
    if (!rb.rangeReturn || rb.rangeReturn.epoch !== session.metadata.contextFeedback) return false;
    recordFoldReturn(session.metadata, -rb.rangeReturn.tokens);
    delete rb.rangeReturn;
    return true;
}

/** Restore items consumed optimistically at 2xx headers when the response body
 *  or SSE stream fails before valid completion. Deferred proxy items are
 *  prepended back to `pendingRetrievals`, unconfirmed drop notes are restored,
 *  and undelivered CCR refs emit an observable drop note. */
export function rollbackCommittedRetrievals(
    session: Session,
    rb: CommittedRetrievalRollback,
    reason: string,
): boolean {
    // Header success is provisional. A late failure must not debit a new
    // post-checkpoint epoch or roll back a second delivery of the same range.
    let mutated = rollbackRangeFeedback(session, rb);
    if (rb.deliveredDeferredKeys.length > 0) {
        rollbackJustDeliveredDeferredRetrieveKeys(session, rb.deliveredDeferredKeys);
    }
    if (rb.deferredItems.length > 0) {
        const existing = carrierOf(session);
        const existingRefs = new Set(existing.map((p) => p.ref));
        const restored = rb.deferredItems.filter((p) => !existingRefs.has(p.ref));
        if (restored.length > 0) {
            session.pendingRetrievals = [...restored, ...existing];
            loggerLog("warn", `[ccr] restoring ${restored.length} deferred proxy retrieval(s) after 2xx failure (${reason}): ${restored.map((p) => p.ref).join(", ")}`);
            mutated = true;
        }
    }
    if (rb.notes.length > 0) {
        const existingNotes = Array.isArray(session.metadata.ccrDropNotes) ? (session.metadata.ccrDropNotes as DropNote[]) : [];
        const existingIds = new Set(existingNotes.map((n) => (typeof n.id === "string" ? n.id : "")));
        const restoredNotes = rb.notes.filter((n) =>
            n.id !== ""
                ? !existingIds.has(n.id)
                : !existingNotes.some((e) => e.createdAt === n.createdAt && e.reason === n.reason),
        );
        if (restoredNotes.length > 0) {
            const merged = [...restoredNotes, ...existingNotes];
            session.metadata.ccrDropNotes = merged.length > MAX_DROP_NOTES ? merged.slice(-MAX_DROP_NOTES) : merged;
            loggerLog("info", `[ccr] restored ${restoredNotes.length} unconfirmed corrective note(s) after 2xx failure (${reason})`);
            mutated = true;
        }
    }
    if (rb.ccrRefs.length > 0) {
        session.stats.retrieveDelivered = Math.max(0, (session.stats.retrieveDelivered ?? 0) - rb.ccrRefs.length);
        session.stats.retrieveDropped = (session.stats.retrieveDropped ?? 0) + rb.ccrRefs.length;
        loggerLog("warn", `[ccr] ${rb.ccrRefs.length} retrieval(s) not delivered (${reason}): ${rb.ccrRefs.join(", ")}${rb.ccrTokens ? ` (${rb.ccrTokens} tok)` : ""}`);
        bufferDropNote(session, rb.ccrRefs, reason);
        mutated = true;
    }
    return mutated;
}

/** Proxy-mode drain: ack + injection are composed within ONE response flow (no
 *  cross-request window), so draining commits delivery immediately. Preserves
 *  the four-wire proxy happy path and ack/injection pairing. */
export function drainPendingRetrievals(session: Session, pending?: ReturnFeedback[]): CoreMessage[] {
    pruneExpiredRetrievals(session);
    const items = carrierOf(session).slice();
    if (items.length === 0) return [];
    session.pendingRetrievals = [];
    const returns = items.flatMap(i => i.returnFeedback ?? []);
    if (pending) pending.push(...returns);
    else confirmReturns(session.metadata, returns);
    recordFoldReturn(session.metadata, rangeReturnTokens(items), pending);
    commitRetrievals(session, items.map((i) => i.ref));
    return items.map((i) => i.injection);
}

export function resolveEffectiveRetrieveTarget(
    session: Session,
    rawRef: string,
): { effectiveRef: string; hash: string } | undefined {
    const store = session.contentStore ?? (ccrEnabled(session) ? contentStoreOf(session) : undefined);
    return resolveEffectiveRetrieveTargetFromStore(session, store, rawRef);
}

/** Look up a previously exported full-text retrieval path for this session and
 *  verify both content hash continuity (safe across rebase) and disk presence. */
export function getSessionExportedRetrievePath(session: Session, rawRef: string): string | undefined {
    return lookupVerifiedExportedPath(session, resolveEffectiveRetrieveTarget(session, rawRef));
}
