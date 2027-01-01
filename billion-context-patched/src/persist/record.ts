import { defaultCountTokens, prune, type CompressionState, type CoreMessage } from "acp-kernel";
import { VERSION } from "../version.js";
import { validCostUsd } from "../billing.js";
import { mergeState } from "../state-hydration.js";
import type { BlockContent, BlockView } from "../session-lazy.js";
import type { Session } from "../session.js";
import { toLegacyLike, type LegacySessionLike } from "../storage/ingest.js";
import { CALIBRATION_PROVENANCE_TEXT_ONLY } from "../util.js";
import {
    currentContextObservation,
    CALIBRATION_CLAMP_MAX,
    CALIBRATION_CLAMP_MIN,
    CALIBRATION_SAMPLE_MAX,
    CALIBRATION_SAMPLE_MIN,
    CALIBRATION_SAMPLE_WINDOW,
} from "../cache-ledger-shared.js";
import { PERSIST_VERSION, persistTailTokens, type PersistedSession } from "./types.js";

/** Bounded folded-view snapshot for the on-disk record (#401). See
 *  PersistedSession.messages. Truncation keeps whole messages from the NEWEST
 *  end; at least one message always survives (even if it alone exceeds the
 *  budget — a handoff doc with an empty tail is useless). */
export function boundedFoldedSnapshot(session: Session): CoreMessage[] | undefined {
    const msgs = session.lastMessages;
    if (!msgs || msgs.length === 0) return undefined;
    const budget = persistTailTokens();
    if (budget === 0) return undefined;
    let view = prune(msgs, session.state);
    let total = 0;
    for (const m of view) total += defaultCountTokens(m.text ?? "");
    if (total > budget) {
        let acc = 0;
        let start = 0;
        for (let i = view.length - 1; i >= 0; i--) {
            acc += defaultCountTokens(view[i]!.text ?? "");
            if (acc > budget) {
                start = Math.min(i + 1, view.length - 1);
                break;
            }
        }
        if (start > 0) view = view.slice(start);
    }
    return view;
}

let skipBoundedSnapshotDepth = 0;

/** Scoped pure-sqlite optimization: skip envelope-only `boundedFoldedSnapshot`
 *  while preserving `buildRecordForSave` lazy hydration, `currentContextObservation`,
 *  `publicSnapshotStoredRefs`, and `biliVersion`/`storageMode` metadata. */
export function withSkippedBoundedSnapshot<T>(fn: () => T): T {
    skipBoundedSnapshotDepth++;
    try {
        return fn();
    } finally {
        skipBoundedSnapshotDepth--;
    }
}

export function buildRecord(session: Session, storageMode: "legacy" | "shadow" | "full"): PersistedSession {
    const snapshot = skipBoundedSnapshotDepth > 0
        ? (session.lastMessagesFolded === true && Array.isArray(session.lastMessages) && session.lastMessages.length > 0 && persistTailTokens() > 0
            ? session.lastMessages
            : undefined)
        : boundedFoldedSnapshot(session);
    const observation = currentContextObservation(session);
    // A compression credit makes the *net size* an estimate, but that send
    // still settled. Preserve the usage freshness marker for this baseline.
    const settled = observation && session.stats.contextTokensSource === "usage" && session.stats.lastInputTokensSource === "usage" &&
        observation.tokens === session.stats.lastInputTokens && observation.tokens === session.stats.contextTokens;
    if (session.pluginSnapshot && session.contentStore) {
        const previous = session.metadata.publicSnapshotStoredRefs;
        session.metadata.publicSnapshotStoredRefs = [...new Set([
            ...(Array.isArray(previous) ? previous : []),
            ...session.pluginSnapshot.flatMap((m) => {
                const ref = session.state.messageRefs.byRaw[m.id];
                return ref && session.contentStore!.byRef[ref] ? [ref] : [];
            }),
        ])];
    }
    return {
        version: PERSIST_VERSION,
        savedAt: Date.now(),
        id: session.id,
        meta: { ...session.meta },
        // Credits are one-shot and are not restored; persist the effective view instead.
        stats: { ...session.stats, ...(observation ? { contextTokens: observation.tokens, contextTokensSource: settled ? "usage" : observation.source } : {}) },
        messages: snapshot,
        messagesFolded: snapshot ? true : undefined,
        // #2077: the raw snapshot is persisted lazily — only once it becomes an
        // external contract (a fork receipt exists on this session, or a fork
        // was cut from this one and set the sticky retained flag). Non-forking
        // sessions pay no disk cost; the in-memory copy self-heals on the next
        // model request because plugin agents resend their full history.
        pluginSnapshot: session.metadata.publicForkReceipt !== undefined || session.metadata.publicSnapshotRetained === true ? session.pluginSnapshot : undefined,
        forkContentStore: session.metadata.publicForkReceipt ? session.contentStore : undefined,
        // Per-session provenance: record the bili build that wrote this file so the
        // web UI can show which version last touched the session; pre-stamp files
        // load without the key and render an honest dash.
        // #2671: effective storage mode at write time — with mixed lanes sharing
        // one sessions dir this is the only per-file record of whether a unified
        // (index.db) copy of this session exists. Digest-neutral: upstream storage/canonical.ts
        // drops the key entirely (unlike biliVersion's "__VER__" value-mask) —
        // its PRESENCE is new, so value-masking can't keep old corpus pins green.
        metadata: { ...session.metadata, biliVersion: VERSION, storageMode },
        state: session.state,
        blockContents: Object.fromEntries(session.blockContents),
        createdAt: session.createdAt,
    };
}

function isBlockView(v: unknown): v is BlockView {
    return !!v && typeof v === "object" && typeof (v as BlockView).text === "string" && typeof (v as BlockView).count === "number";
}

// #2129: restore-time validation for the #1933 F1 calibrated factor. The learner
// publishes factors clamped to [CLAMP_MIN, CLAMP_MAX] (two-way since #2366), but
// applyEstimateCalibration applies whatever it is given UNCLAMPED — a corrupt or
// hand-edited file outside the published band would move every calibrated reading
// off-scale (k̂>4 over-inflates, k̂<0.25 over-deflates). Reject out-of-band values
// instead of trusting them: absent falls back to the raw estimate (legacy behavior).
function restoreCalibratedEstimate(v: unknown): number | undefined {
    return typeof v === "number" && Number.isFinite(v) && v >= CALIBRATION_CLAMP_MIN && v <= CALIBRATION_CLAMP_MAX ? v : undefined;
}

// #2129: same discipline for the evidence ring — keep only samples the learner
// itself would admit (finite, within the plausibility band) and only the newest
// window-size entries; anything else drops the ring wholesale so a malformed
// file can neither teach a factor nor mask a fresh learning run on restart.
// #5952: (value, provenance) pairs stay aligned through the filter + window
// slice, so a restored ring's provenance verdict matches its values; a stored
// provenance entry counts only on an exact "text-only-v1" match, and the key
// is omitted entirely when no entry survives (legacy files keep their exact
// restored shape).
function restoreCalibrationRing(v: unknown): { origin: string; model?: string; values: number[]; provenances?: (string | undefined)[] } | undefined {
    if (!v || typeof v !== "object") return undefined;
    const ring = v as { origin?: unknown; model?: unknown; values?: unknown; provenances?: unknown };
    if (typeof ring.origin !== "string" || ring.origin.length === 0) return undefined;
    if (!Array.isArray(ring.values)) return undefined;
    const storedProvenances = Array.isArray(ring.provenances) ? ring.provenances : undefined;
    const kept = ring.values
        .map((x, i) => ({ value: x, provenance: storedProvenances?.[i] }))
        .filter((e): e is { value: number; provenance: unknown } => typeof e.value === "number" && Number.isFinite(e.value) && e.value >= CALIBRATION_SAMPLE_MIN && e.value <= CALIBRATION_SAMPLE_MAX);
    const recent = kept.slice(-CALIBRATION_SAMPLE_WINDOW);
    if (recent.length === 0) return undefined;
    const provenances = recent.map((e) => (e.provenance === CALIBRATION_PROVENANCE_TEXT_ONLY ? CALIBRATION_PROVENANCE_TEXT_ONLY : undefined));
    const model = typeof ring.model === "string" && ring.model.trim().length > 0 ? ring.model : undefined;
    return { origin: ring.origin, ...(model === undefined ? {} : { model }), values: recent.map((e) => e.value), ...(provenances.some((p) => p !== undefined) ? { provenances } : {}) };
}

export function restoreBlockContents(entries: Iterable<readonly [string, unknown]>): Map<string, BlockContent> {
    const blockContents = new Map<string, BlockContent>();
    for (const [bid, content] of entries) {
        if (!content || typeof content !== "object") continue;
        const full = (content as Record<string, unknown>).full;
        if (!isBlockView(full)) continue;
        // Legacy files stored byte-identical one/full pairs (#401); normalize
        // to the single-copy form on load so the next write persists it once.
        const one = (content as Record<string, unknown>).one;
        const oneView = isBlockView(one) ? one : null;
        blockContents.set(bid, {
            one: oneView && !(oneView.text === full.text && oneView.count === full.count) ? oneView : null,
            full,
        });
    }
    return blockContents;
}

/** #4942: the record→legacy-view adapter the sidecar ingest path runs on
 *  every committed record. */
export function recordToLegacyView(record: unknown): LegacySessionLike | null {
    const s = buildSession(record as PersistedSession);
    return toLegacyLike(s);
}

export function buildSession(parsed: PersistedSession): Session {
    const blockContents = restoreBlockContents(Object.entries(parsed.blockContents ?? {}));
    // Read grouped shape (v2+); fall back to flat fields for v1 files.
    const meta = parsed.meta ?? {};
    const stats = parsed.stats ?? {};
    return {
        id: parsed.id,
        meta: {
            protocol: meta.protocol ?? parsed.protocol,
            upstreamOrigin: meta.upstreamOrigin ?? parsed.upstreamOrigin,
            label: meta.label ?? parsed.label,
            title: meta.title,
            // #1724: buildRecord persists activePack via spread but this reader dropped it
            activePack: typeof meta.activePack === "string" ? meta.activePack : undefined,
            // #2322: same as activePack above — buildRecord persists hostTitle via the spread; restore so the name survives restart
            hostTitle: typeof meta.hostTitle === "string" ? meta.hostTitle : undefined,
        },
        stats: {
            requests: stats.requests ?? parsed.requests ?? 0,
            tokensSaved: stats.tokensSaved ?? parsed.tokensSaved ?? 0,
            inputTokens: stats.inputTokens ?? parsed.inputTokens ?? 0,
            cachedTokens: stats.cachedTokens ?? parsed.cachedTokens ?? 0,
            outputTokens: stats.outputTokens ?? parsed.outputTokens ?? 0,
            ...(typeof stats.thinkingTokens === "number" && Number.isFinite(stats.thinkingTokens) && stats.thinkingTokens > 0
                ? { thinkingTokens: Math.floor(stats.thinkingTokens) }
                : {}),
            cacheSamples: stats.cacheSamples ?? parsed.cacheSamples ?? 0,
            // #408: clamp at restore — pre-clamp versions persisted negative
            // values (lastInputTokens = total − credit before the Math.max
            // guard existed) which would otherwise revive after upgrade and
            // feed the /acp panel + web stats as negative percentages.
            lastInputTokens: Math.max(0, stats.lastInputTokens ?? parsed.lastInputTokens ?? 0),
            // #857: provenance — legacy files lack it; absent stays absent and
            // evidence-grade consumers treat absent as untrusted.
            lastInputTokensSource: stats.lastInputTokensSource === "usage" || stats.lastInputTokensSource === "estimate" || stats.lastInputTokensSource === "overflow-arm" ? stats.lastInputTokensSource : undefined,
            // Preserve the explanation saved by armFailureShrink alongside its
            // raised baseline. A real usage settlement clears both markers.
            emergencyShrinkAt: typeof stats.emergencyShrinkAt === "number" && Number.isFinite(stats.emergencyShrinkAt) && stats.emergencyShrinkAt >= 0 ? stats.emergencyShrinkAt : undefined,
            emergencyShrinkEstimate: typeof stats.emergencyShrinkEstimate === "number" && Number.isFinite(stats.emergencyShrinkEstimate) && stats.emergencyShrinkEstimate > 0 ? stats.emergencyShrinkEstimate : undefined,
            // #1110: one-shot overflow arm — legacy files lack it; absent = no arm.
            overflowArmTokens: typeof stats.overflowArmTokens === "number" && Number.isFinite(stats.overflowArmTokens) && stats.overflowArmTokens > 0 ? stats.overflowArmTokens : undefined,
            // One-shot preflight fold gate — legacy files lack it; absent = fresh.
            preflightRuns: typeof stats.preflightRuns === "number" && Number.isFinite(stats.preflightRuns) && stats.preflightRuns >= 0 ? stats.preflightRuns : undefined,
            // #3450: proven completion reservation + one-time warn flag — legacy files lack both.
            overflowArmCompletionReserve: typeof stats.overflowArmCompletionReserve === "number" && Number.isFinite(stats.overflowArmCompletionReserve) && stats.overflowArmCompletionReserve > 0 ? stats.overflowArmCompletionReserve : undefined,
            overflowArmMismatchWarned: stats.overflowArmMismatchWarned === true ? true : undefined,
            // #3450 follow-up: the proof outlives the arm, so a restart must not forget it; absent = no proof.
            provenCompletionWall: typeof stats.provenCompletionWall === "number" && Number.isFinite(stats.provenCompletionWall) && stats.provenCompletionWall > 0 ? stats.provenCompletionWall : undefined,
            provenCompletionWallOrigin: typeof stats.provenCompletionWallOrigin === "string" && stats.provenCompletionWallOrigin.length > 0 ? stats.provenCompletionWallOrigin : undefined,
            provenCompletionWallModel: typeof stats.provenCompletionWallModel === "string" && stats.provenCompletionWallModel.length > 0 ? stats.provenCompletionWallModel : undefined,
            // In-memory only — a fresh process has no pending compress fold.
            compressCreditTokens: 0,
            contextTokens: Math.max(0, stats.contextTokens ?? parsed.contextTokens ?? 0),
            // #1839: display provenance — legacy files lack it; absent = no marker.
            contextTokensSource: stats.contextTokensSource === "usage" || stats.contextTokensSource === "estimate" ? stats.contextTokensSource : undefined,
            // #2129: measurement-state fields buildRecord persists via spread but this
            // reader used to drop — after a restart the preflight gate judged on the
            // UNCALIBRATED local estimate (k̂ lost → folded fitting payloads) and nudge
            // sizing fell through to the raw char-count bound (usage anchor lost →
            // EMERGENCY ghosts, #2122 incident). Restored with the same validation
            // discipline as the entries above: corrupt values are rejected outright.
            localInputEstimate: typeof stats.localInputEstimate === "number" && Number.isFinite(stats.localInputEstimate) && stats.localInputEstimate > 0 ? stats.localInputEstimate : undefined,
            contextEstimateTokens: typeof stats.contextEstimateTokens === "number" && Number.isFinite(stats.contextEstimateTokens) && stats.contextEstimateTokens >= 0 ? stats.contextEstimateTokens : undefined,
            contextEstimateCalibrated: typeof stats.contextEstimateCalibrated === "boolean" ? stats.contextEstimateCalibrated : undefined,
            lastUsagePayloadUpper: typeof stats.lastUsagePayloadUpper === "number" && Number.isFinite(stats.lastUsagePayloadUpper) && stats.lastUsagePayloadUpper > 0 ? stats.lastUsagePayloadUpper : undefined,
            lastUsageGradeTokens: typeof stats.lastUsageGradeTokens === "number" && Number.isFinite(stats.lastUsageGradeTokens) && stats.lastUsageGradeTokens >= 0 ? stats.lastUsageGradeTokens : undefined,
            lastInputTokensOrigin: typeof stats.lastInputTokensOrigin === "string" && stats.lastInputTokensOrigin.trim().length > 0 ? stats.lastInputTokensOrigin : undefined,
            lastInputTokensModel: typeof stats.lastInputTokensModel === "string" && stats.lastInputTokensModel.trim().length > 0 ? stats.lastInputTokensModel : undefined,
            calibratedEstimate: restoreCalibratedEstimate(stats.calibratedEstimate),
            calibratedEstimateOrigin: typeof stats.calibratedEstimateOrigin === "string" && stats.calibratedEstimateOrigin.trim().length > 0 ? stats.calibratedEstimateOrigin : undefined,
            calibratedEstimateModel: typeof stats.calibratedEstimateModel === "string" && stats.calibratedEstimateModel.trim().length > 0 ? stats.calibratedEstimateModel : undefined,
            // #5952: restored on an exact "text-only-v1" match only, like the
            // ring's provenance entries — a stale mixed-modal multiplier must
            // not survive a restart wearing a provenance it never earned.
            calibratedEstimateProvenance: stats.calibratedEstimateProvenance === CALIBRATION_PROVENANCE_TEXT_ONLY ? CALIBRATION_PROVENANCE_TEXT_ONLY : undefined,
            calibrationRing: restoreCalibrationRing(stats.calibrationRing),
            // Intentionally NOT restored (#2129 triage): pendingFoldUsage is set at
            // compress execution and consumed only as a log-suffix attribution by the
            // NEXT usage report (#695) — restoring a stale true would mislabel an
            // unrelated post-reload report, and losing it costs one log suffix.
            // lastLocalTextEstimate(+Origin) is the pending k̂ pairing input whose
            // session.ts doc already says "a restart simply loses one pending pair".
            retrieveCalls: stats.retrieveCalls ?? 0,
            retrieveHits: stats.retrieveHits ?? 0,
            retrieveMisses: stats.retrieveMisses ?? 0,
            retrieveDropped: stats.retrieveDropped ?? 0,
            retrieveDelivered: stats.retrieveDelivered ?? 0,
            storedBytes: stats.storedBytes ?? 0,
            storeBytesSaved: stats.storeBytesSaved ?? 0,
            rangeRestores: stats.rangeRestores ?? 0,
            // #1336: retrieval-quality counters (whole-block restores vs cheaper
            // precise path available) — round-trip so the long-run ratio in
            // acp_status survives restarts instead of silently resetting.
            wholeBlockRestores: stats.wholeBlockRestores ?? 0,
            wholeBlockRestoresPreciseAvailable: stats.wholeBlockRestoresPreciseAvailable ?? 0,
            // #5303: the USD spend ledger (billing, #4899) — buildRecord persists
            // it via spread but this whitelist dropped it, so every cold load
            // (restart / LRU eviction) zeroed historical spend and the next save
            // wrote that loss into BOTH stores (envelope + index.db). Restored
            // through the shared validator; corrupt blobs read as "no ledger".
            costUsd: validCostUsd(stats.costUsd),
        },
        metadata: parsed.metadata ?? {},
        state: mergeState(parsed.state),
        createdAt: parsed.createdAt ?? Date.now(),
        // #404: lastSeen reflects the on-disk savedAt (the last real
        // activity), NOT the restore moment — a restart must not fabricate
        // activity for every session (broke fallback=latest ties, panel
        // freshness, and eviction ordering). Consumers that need "has this
        // session been used since boot" read the restored flag.
        lastSeen: parsed.savedAt ?? Date.now(),
        restored: true,
        // #1343: arm the reload reconcile for the first request of THIS
        // process — getSession() clears `restored` before prepare runs, so
        // the reconcile needs its own one-shot marker to fire exactly once.
        ccrReconcilePending: true,
        blockContents,
        lastMessages: Array.isArray(parsed.messages) ? parsed.messages : undefined,
        lastMessagesFolded: parsed.messagesFolded === true,
        pluginSnapshot: Array.isArray(parsed.pluginSnapshot) ? parsed.pluginSnapshot : undefined,
        decompositionLog: Array.isArray(parsed.decompositionLog) ? parsed.decompositionLog : undefined,
        contentStore: parsed.forkContentStore,
        inFlight: 0,
        persisted: true,
        pendingRetrievals: [],
    };
}

export function isValidRecord(parsed: unknown): parsed is PersistedSession {
    if (!parsed || typeof parsed !== "object") return false;
    const r = parsed as Partial<PersistedSession>;
    return typeof r.id === "string" && typeof r.state === "object" && r.state !== null && Array.isArray(r.state.blocks);
}

/** #408: true when a persisted record (grouped v2+ or flat v1) carries a
 *  negative lastInputTokens/contextTokens — only possible in files written by
 *  pre-clamp versions. buildSession clamps on read; this lets the loaders
 *  rewrite the stale file once so the negative value is gone from disk. */
export function hasNegativePersistedTokens(parsed: PersistedSession): boolean {
    const stats = parsed.stats ?? {};
    const last = stats.lastInputTokens ?? parsed.lastInputTokens;
    const ctx = stats.contextTokens ?? parsed.contextTokens;
    return (typeof last === "number" && last < 0) || (typeof ctx === "number" && ctx < 0);
}

/** #2671 Phase 1.5: adapter that lets buildSession (with its full forward-
 *  compat pass, incl. mergeState) rebuild a Session from a unified-store
 *  view. `messagesFolded` is only ever set when `messages` is present — an
 *  absent messages field means "raw history that still needs export-time
 *  pruning" in the persisted-record contract, and that semantic must be
 *  preserved here (false is explicit: folded=false). */
export function viewToRecord(view: LegacySessionLike): PersistedSession {
    const record: PersistedSession = {
        version: PERSIST_VERSION,
        savedAt: view.lastSeen,
        id: view.id,
        createdAt: view.createdAt,
        meta: view.meta as PersistedSession["meta"],
        stats: view.stats as PersistedSession["stats"],
        metadata: view.metadata,
        state: view.state as unknown as CompressionState,
        blockContents: Object.fromEntries(view.blockContents),
    };
    if (view.lastMessages !== undefined) {
        record.messages = view.lastMessages;
        record.messagesFolded = view.lastMessagesFolded === true;
    }
    if (view.pluginSnapshot !== undefined) record.pluginSnapshot = view.pluginSnapshot;
    if (view.contentStore !== undefined) record.forkContentStore = view.contentStore as unknown as NonNullable<PersistedSession["forkContentStore"]>;
    return record;
}
