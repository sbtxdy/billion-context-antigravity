import { createContentStore, highestUsedIndex } from "acp-kernel";
import type { BiliMessage, GoogleContent, GooglePart } from "acp-kernel/wire";
import { normalizeBatchPruneLedger, replayBatchPruneCommitted } from "../batch-prune.js";
import { contentStoreOf, retrieveToolName } from "../ccr-store.js";
import type { ResolvedKernelConfig } from "../compress-settings.js";
import { storedMessagesFor, storedRowLookupFor } from "../fold-decomposition-lookup.js";
import { reconcileFoldCoverage, resolveFoldReconcileMode, type ReconcileOptions } from "../fold-reconcile.js";
import { applyLiveZoneIngestClean, normalizeIngestCleanLedger, redactGoogleToolParts, type IngestCleanConfig } from "../ingest-clean.js";
import { coveredRealHistoryIds, createSession, previewGoogleHistoryRewrite, reserveRefsThrough, REWRITE_MIN_INCOMING_TOTAL, type Session } from "../session.js";
import { currentCalibrationFactor, normalizeUpstreamOrigin } from "../util.js";
import { stabilizeGoogleMessageIds } from "./google-media-stabilize.js";

export function reconcileGoogleHistory(
    session: Session, messages: BiliMessage[],
    options: Pick<ReconcileOptions, "mode" | "inboundMessageCount" | "log" | "markerStripped" | "probe">,
) {
    const mode = resolveFoldReconcileMode(process.env, options.mode);
    // Decomposition lookup records which anchors it has tried, before fold
    // reconciliation starts. The probe must own that memo as well.
    const lookup = options.probe ? { ...session, metadata: { ...session.metadata } } : session;
    return reconcileFoldCoverage(session, messages, {
        ...options, mode, sessionId: session.id,
        storedMessages: mode === "off" ? undefined : storedMessagesFor(lookup, session.id, messages),
        storedRowLookup: mode === "off" ? undefined : storedRowLookupFor(session.id),
    });
}

/** Predict the pre-turn reset without touching the live ledgers, references or
 * persistence scheduler. An explicitly empty store prevents lazy reloading of
 * archives from the previous generation under a reused session ID. */
export function previewGoogleIngress(
    session: Session, raw: BiliMessage[], title: boolean, inboundMessageCount: number, mode?: ReconcileOptions["mode"],
) {
    const preview = { ...session, metadata: { ...session.metadata } };
    const ids = stabilizeGoogleMessageIds(preview, raw, { readonly: true });
    const known = new Set(Object.keys(preview.state.messageRefs.byRaw));
    const rewrite = title ? "none" : previewGoogleHistoryRewrite(preview, known, ids.messages, () =>
        reconcileGoogleHistory(preview, ids.messages, { mode, inboundMessageCount, probe: true }));
    if (rewrite !== "rebase") return { preview, ids, known, rewrite };
    const reset = createSession(session.id, session.meta);
    reserveRefsThrough(reset, highestUsedIndex(session.state.messageRefs));
    reset.contentStore = createContentStore();
    return {
        preview: reset, ids: stabilizeGoogleMessageIds(reset, raw, { readonly: true }),
        known: new Set(Object.keys(reset.state.messageRefs.byRaw)), rewrite,
    };
}

/** The prompt denominator comes from this route's upstream usage. Reuse the
 * same model and origin checks on a folded follow-up as on first projection. */
export function googleSavingsScale(session: Session, model?: string, origin?: string): number {
    const k = currentCalibrationFactor(session.stats, model ?? session.metadata.lastModel);
    const source = normalizeUpstreamOrigin(session.stats.calibratedEstimateOrigin);
    if (k === undefined || !Number.isFinite(k) || !source || source !== normalizeUpstreamOrigin(origin)) return 1;
    return Math.min(2.5, Math.max(0.5, k));
}

/** Evaluate the same first-arrival and replay rules for previews and real turns.
 * Only prepareGoogle commits the returned ledger. Keep IDs based on inbound bytes. */
export function cleanGoogleIngress(
    messages: BiliMessage[],
    session: Session,
    config: Partial<IngestCleanConfig>,
    known: ReadonlySet<string>,
    ledger = normalizeIngestCleanLedger(session.metadata.ingestClean),
) {
    return applyLiveZoneIngestClean(messages, {
        config,
        ledger,
        alreadySentIds: known,
        coveredIds: coveredRealHistoryIds(session.state.blocks),
        pruneAbsent: messages.length >= REWRITE_MIN_INCOMING_TOTAL,
    });
}

/** No new candidates, archive writes, or TTL transitions on a counting probe.
 * A media receipt is usable only while its recovery reference is available. */
export function replayGooglePrunes(
    messages: BiliMessage[],
    session: Session,
    config: ResolvedKernelConfig,
    recoverableRefs: ReadonlySet<string>,
) {
    if (!config.batchPrune?.enabled || !session.metadata.batchPrune) return;
    const ledger = normalizeBatchPruneLedger(session.metadata.batchPrune);
    if (!Object.keys(ledger.committed).length && !session.contentStore) return;
    return replayBatchPruneCommitted(messages, ledger, {
        refByRawId: session.state.messageRefs.byRaw,
        recoverableRefs,
        contentStore: contentStoreOf(session),
        retrieveToolName: retrieveToolName(session),
        maxHeadChars: config.ccr?.maxHeadChars,
    });
}

/** On a failed transform, replay only the tool cleaning that the ingress ledger
 * recorded. Preserve the caller's part order and signatures. A partially
 * rebuilt batch can contain edits whose receipts were just rolled back. */
export function fallbackGoogleContents(
    contents: GoogleContent[], config: Partial<IngestCleanConfig> | undefined,
    ingress?: { before: BiliMessage[]; after: BiliMessage[] },
): GoogleContent[] {
    if (!ingress) return redactGoogleContents(contents, config);
    const changed = new Map<GooglePart, GooglePart>();
    for (const [i, prev] of ingress.before.entries()) {
        const origin = prev.rawGoogleParts?.[0] as GooglePart | undefined;
        const clean = ingress.after[i]?.rawGoogleParts?.[0] as GooglePart | undefined;
        if (origin?.functionResponse && clean?.functionResponse && origin !== clean) changed.set(origin, clean);
    }
    if (changed.size) {
        contents = contents.map(c => Array.isArray(c?.parts) && c.parts.some(p => changed.has(p))
            ? { ...c, parts: c.parts.map(p => changed.get(p) ?? p) } : c);
    }
    return redactGoogleContents(contents, config);
}

/** Some paths have to use the original Google wire objects (including their
 * signed parts). Redact only tool outputs without requiring a working kernel,
 * assigning IDs, registering a receipt or changing unaffected wire objects. */
export function redactGoogleContents(contents: GoogleContent[], config?: Partial<IngestCleanConfig>): GoogleContent[] {
    if (!config?.enabled || !config.redactSecrets || !Array.isArray(contents)) return contents;
    let out: GoogleContent[] | undefined;
    for (let i = 0; i < contents.length; i++) {
        const entry = contents[i];
        if (!Array.isArray(entry?.parts) || !entry.parts.some(part => part?.functionResponse)) continue;
        const parts = redactGoogleToolParts(entry.parts);
        if (parts === entry.parts) continue;
        (out ??= contents.slice())[i] = { ...entry, parts };
    }
    return out ?? contents;
}
