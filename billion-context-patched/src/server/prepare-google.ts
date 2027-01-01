import http from "node:http";
import type { CompressionCore, Config, CoreMessage, NudgeDecision, PackSurface, PriceProfile, Prompts } from "acp-kernel";
import { ABSORB_PROMPT_MARKER, isStoredPlaceholderText, renderNudgeText, retrieveByRef, viableRanges, type NudgePromptSections } from "acp-kernel";
import { noteEmergencyTruncateCommit } from "../cache-ledger.js";
import { coreToGoogle, googleToCore, normalizeGoogleUserPartOrder, type BiliMessage, type GoogleContent, type GooglePart, type GoogleRequestBody, type GoogleSystemInstruction, type GoogleTool } from "acp-kernel/wire";
import type { ProxyOptions } from "../config.js";
import { applyEstimateCalibration, currentCalibrationFactor, normalizeUpstreamOrigin, provenCompletionReserve, resolveOutputHeadroomCap } from "../util.js";
import { diagNudge, diagTagSummary, effectiveTokenCountDetailed, priorArchiveSavings, stripKernelSummaries, usageGradeInputBaseline } from "./token-estimate.js";
import { imageBillingFor, imageReserveFor, imageTokenCapFor, resolveKnownOutputCeiling } from "./image-budget.js";
import { type Prepared } from "./prepared.js";
import { base64ImageCost } from "../image-tokens.js";
import { deriveTitle, isAutoInjectedNotification, isSubagentPrompt } from "../session-title.js";
import { reapOrphansLogged } from "../orphan-gc.js";
import { recordNudgeObservation } from "../context-analysis.js";
import { yieldToEventLoop } from "../yield-loop.js";
import { excludeDeadRefRanges } from "../live-ranges.js";
import { noteSystemPromptFingerprint, type SysPromptRollback } from "../fold-reconcile.js";
import { googleMediaSnapshot, googleReplayState, stabilizeGoogleMessageIds } from "./google-media-stabilize.js";
import { clearNudgeIdleSuppression, nudgeSuppressed } from "../session-self-heal.js";
import { breakerRescueAvailable, breakerRescueGrant, compressBreakerArmed, rollbackBreakerRescued, withBreakerRescueSuffix } from "../stream.js";
import { absorbAbortedTurnGrowth, nudgeStampsOf, restoreNudgeStamps, applyCompactionArchive, applyPreTurnRewriteRebase, coveredRealHistoryIds, detectPreTurnHistoryRewrite, detectUnannouncedHistoryRewrite, evaluateV1CheckpointWitnessPreTurn, foldCoverage, gcRedundantRefFloor, markCompactionBoundary, markDirty, reconcileNativeCompactionBoundary, REWRITE_MIN_INCOMING_TOTAL, snapshotMessages, type PendingRetrieval, type Session } from "../session.js";
import { getStore, SessionStore } from "../persist.js";
import { recordConflict } from "../conflict-watch.js";
import { ABSORB_TOOL_NAME, READ_ORIGINAL_IMAGE_TOOL_GOOGLE, absorbToolsFor, buildAbsorbSystemPrompt, buildAcpTagsOnlyPrompt, buildCompressSystemPrompt, coreMessageTimestamps, messageTimestampSections, retrieveToolsFor, withFirstSightDrain, withMarkerIntegrityNote, withMcpDialectNote, withSummaryBudgetNote, withProjectAttribution } from "../compress-tool.js";
import { absorbToolName, applyAbsorbView, storeEffectiveAbsorb } from "../absorb.js";
import { planAdaptiveContext } from "../adaptive-context.js";
import { checkpointTail, rebaseGoogleCheckpoint } from "./google-checkpoint.js";
import { appendGoogleNudge, googleHistoryLatches, historicalTail } from "./google-history.js";
import { projectedIngress, recordAdaptiveAssessment, type RecallSample } from "../context-feedback.js";
import { adoptContentStore, ccrEnabled, ccrLoopConfig, contentStoreOf, imageRescaleToolArmed, pruneExpiredRetrievals, renderRetrievalNotes, retrieveToolName, snapshotPendingRetrievals, snapshotRetrievalNotes } from "../ccr-store.js";
import { filterDeadRanges } from "../dead-ranges.js";
import { detectGenerationBoundary, GENERATION_BOUNDARY_NOTE } from "../generation-boundary.js";
import { logRawStripCounts, markerArtifactCount, stripRawStage } from "../marker/engine.js";
import { imageRescaleMaxDim, renderNone as knobRenderNone } from "../knobs.js";
import { applyImageRescalePass } from "../image-rescale.js";
import { normalizeIngestCleanLedger } from "../ingest-clean.js";
import { countPreviews, googlePreviews } from "./google-previews.js";
import { cleanGoogleIngress, fallbackGoogleContents, googleSavingsScale, previewGoogleIngress, reconcileGoogleHistory, redactGoogleContents, replayGooglePrunes } from "./google-ingress.js";
import { redactSecretsInText } from "../secret-redact.js";
import { applyBatchPrunePass, normalizeBatchPruneLedger, scaleBatchPruneSavings } from "../batch-prune.js";
import { stampPendingHotTailAnchor } from "../batch-prune-free-window.js";
import { attachBatchPruneRollback, captureBatchPruneRollback, findFoldFreeRewriteFromIndex, formatBatchPruneCommitDetail, resolveCachedPrefixForPrune, resolveSessionPruneContext, rollbackBatchPruneSnapshot, type BatchPruneRollbackSnapshot } from "../batch-prune-policy.js";
import { normalizeModelCacheIdentity } from "../cache-ledger-shared.js";
import { resolveIdleColdTtlOptions } from "../ttl-calibration.js";
import { GOOGLE_SLIM_NUDGE_DEFAULTS, resolveCompress, type CompressSettings, type ResolvedKernelConfig } from "../compress-settings.js";
import { canArmEmergencyNudge, canArmPressureNudge, canGrantSnipYieldNudge, clampOutgoingOutput, clearPressureNudgeGate, computePressureGrowthStep, countSystemAndToolsTokens, dshLedgerFloorTokens, emergencyNudgeArmed, emergencyNudgeForConfig, estimateWireOverhead, snapshotPressureNudgeGate, stampPressureNudgeGate } from "./budget.js";
import { estimateCoreMessages } from "../preflight.js";
import { injectGoogleTool } from "./inject.js";
import { nudgeOn, resolveLaneDecisions, surfaceOffDetail } from "./lane-decisions.js";
import { canLatchNudge, canLatchTail, compressFoldSignature, effectiveNudgeLatchCap, findGoogleNudgeAnchorId, hasLatchedMediaTailAt, hasLatchedNudgeAt, hasLatchedTailAt, pruneLatchedMediaTails, pruneLatchedNudges, pruneLatchedNudgesAtOrAfter, pruneLatchedTails, pruneUnverifiedRecallTails, replayLatchedNudgesToMessages, type PendingMediaTailLatch, type PendingNudgeLatch } from "../nudge-latch.js";
import { analyzeCrossFoldRereads, findCrossFoldRereadMatches, readCrossFoldRereadStats, writeCrossFoldRereadStats } from "../cross-fold-reread.js";

function hasGoogleFunctionResponseTextParts(msg: BiliMessage): boolean {
    if (!Array.isArray(msg.rawGoogleParts)) return false;
    for (const part of msg.rawGoogleParts) {
        if (!part || typeof part !== "object" || Array.isArray(part)) continue;
        const fr = (part as Record<string, unknown>).functionResponse;
        if (!fr || typeof fr !== "object" || Array.isArray(fr)) continue;
        const frParts = (fr as Record<string, unknown>).parts;
        if (!Array.isArray(frParts)) continue;
        for (const sub of frParts) {
            if (sub && typeof sub === "object" && !Array.isArray(sub) && typeof (sub as Record<string, unknown>).text === "string") {
                return true;
            }
        }
    }
    return false;
}

function sanitizeGooglePartsForCcrSync(
    rawParts: unknown[] | undefined,
    responseOutput: string,
): { parts: unknown[]; changed: boolean } {
    if (!Array.isArray(rawParts)) return { parts: [], changed: false };
    let changed = false;
    const out = rawParts.map((part) => {
        if (!part || typeof part !== "object" || Array.isArray(part)) return part;
        const rec = part as Record<string, unknown>;
        const fr = rec.functionResponse;
        if (!fr || typeof fr !== "object" || Array.isArray(fr)) return part;
        const frRec = fr as Record<string, unknown>;
        const prevResp = frRec.response;
        let frChanged = false;
        let nextResp: unknown = prevResp;
        if (
            !prevResp ||
            typeof prevResp !== "object" ||
            Array.isArray(prevResp) ||
            Object.keys(prevResp as Record<string, unknown>).length !== 1 ||
            (prevResp as Record<string, unknown>).output !== responseOutput
        ) {
            nextResp = { output: responseOutput };
            frChanged = true;
        }
        let nextFrParts: unknown = frRec.parts;
        if (Array.isArray(frRec.parts)) {
            let partsChanged = false;
            const mappedParts = frRec.parts.map((sub) => {
                if (!sub || typeof sub !== "object" || Array.isArray(sub)) return sub;
                const subRec = sub as Record<string, unknown>;
                if (typeof subRec.text !== "string") return sub;
                const red = redactSecretsInText(subRec.text);
                if (!red.changed) return sub;
                partsChanged = true;
                return { ...subRec, text: red.text };
            });
            if (partsChanged) {
                nextFrParts = mappedParts;
                frChanged = true;
            }
        }
        if (!frChanged) return part;
        changed = true;
        const nextFr: Record<string, unknown> = { ...frRec, response: nextResp };
        if (nextFrParts !== undefined) nextFr.parts = nextFrParts;
        return { ...rec, functionResponse: nextFr };
    });
    return { parts: out, changed };
}

function googleFunctionCallKey(part: GooglePart): string | undefined {
    const fc = part.functionCall;
    if (!fc || typeof fc.name !== "string") return undefined;
    return typeof fc.id === "string" && fc.id.length > 0 ? `id:${fc.id}` : `name:${fc.name}`;
}

function recoverDroppedGoogleTrailingTurn(
    parsedContents: readonly GoogleContent[],
    rebuiltContents: GoogleContent[],
    sessionId: string,
    log: (level: string, msg: string) => void,
): GoogleContent[] {
    if (parsedContents.length === 0 || rebuiltContents.length === 0) return rebuiltContents;
    const inboundLast = parsedContents[parsedContents.length - 1]!;
    const outboundLast = rebuiltContents[rebuiltContents.length - 1]!;
    if ((inboundLast.role ?? "user") === "model" || outboundLast.role !== "model") {
        return rebuiltContents;
    }
    const inboundParts = Array.isArray(inboundLast.parts) ? inboundLast.parts : [];
    const hasFnResponse = inboundParts.some(
        (p) => p !== null && typeof p === "object" && p.functionResponse !== undefined,
    );
    if (!hasFnResponse) {
        log("warn", `[${sessionId}] [prepare-google] recovered trailing user turn dropped by fold/prune before upstream send`);
        return [...rebuiltContents, inboundLast];
    }

    let nextContents = rebuiltContents;
    const inboundPrev = parsedContents.length >= 2 ? parsedContents[parsedContents.length - 2] : undefined;
    if (inboundPrev && inboundPrev.role === "model" && Array.isArray(inboundPrev.parts)) {
        const inboundCallKeys = inboundPrev.parts
            .map((p) => (p && typeof p === "object" ? googleFunctionCallKey(p) : undefined))
            .filter((k): k is string => k !== undefined);
        if (inboundCallKeys.length > 0) {
            const outboundParts = Array.isArray(outboundLast.parts) ? outboundLast.parts : [];
            const outboundCallKeys = outboundParts
                .map((p) => (p && typeof p === "object" ? googleFunctionCallKey(p) : undefined))
                .filter((k): k is string => k !== undefined);
            const outboundCounts = new Map<string, number>();
            for (const key of outboundCallKeys) {
                outboundCounts.set(key, (outboundCounts.get(key) ?? 0) + 1);
            }
            const remaining = new Map(outboundCounts);
            let missingAnyCall = false;
            for (const key of inboundCallKeys) {
                const count = remaining.get(key) ?? 0;
                if (count <= 0) {
                    missingAnyCall = true;
                    break;
                }
                remaining.set(key, count - 1);
            }
            if (missingAnyCall) {
                const overlaps = inboundCallKeys.some((key) => (outboundCounts.get(key) ?? 0) > 0);
                if (overlaps) {
                    nextContents = [...nextContents.slice(0, -1), inboundPrev];
                } else {
                    nextContents = [
                        ...nextContents.slice(0, -1),
                        { ...outboundLast, parts: [...outboundParts, ...inboundPrev.parts] },
                    ];
                }
            }
        }
    }
    log("warn", `[${sessionId}] [prepare-google] recovered trailing tool-result turn dropped by fold/prune before upstream send`);
    return [...nextContents, inboundLast];
}


/** Gemini native wire (`POST /v1beta/models/<model>:generateContent|
 *  :streamGenerateContent`): the OpenAI branch's twin — hoist the system
 *  dimension out of the fold space, fold, re-inject — with three wire-specific
 *  differences:
 *    - the model, and whether the reply streams, live in the URL PATH, so the
 *      caller passes both in (the body carries neither);
 *    - the system rides in `systemInstruction`, never inside `contents`;
 *    - Gemini rejects non-alternating roles, which coreToGoogle enforces by
 *      merging same-side core runs, so the nudge merges into the trailing user
 *      turn instead of starting a new one.
 *  #651's reasoning drop deliberately does NOT apply here: Gemini 3 validates
 *  the `thoughtSignature` of replayed parts, and dropping a thought part takes
 *  its signature with it (400 INVALID_ARGUMENT). */
export async function prepareGoogle(
    parsed: GoogleRequestBody,
    opts: ProxyOptions,
    core: CompressionCore,
    config: Config,
    prompts: Prompts,
    surface: PackSurface,
    log: (level: string, msg: string) => void,
    session: Session,
    pluginMode: boolean,
    nativeWindow: number,
    model: string | undefined,
    stream: boolean,
    visibilityMarkers: boolean,
    upstreamOrigin: string,
    req: http.IncomingMessage,
    internalRebuild?: boolean,
    separateOutputBudget?: boolean,
    mainAgentTurn = false,
    { proactiveRecall, foldBoundaryRecall }: NonNullable<CompressSettings["search"]> = {},
): Promise<Prepared> {
    const sessionId = session.id;
    ++session.stats.requests;
    const inboundMessageCount = Array.isArray(parsed.contents) ? parsed.contents.length : 1;
    let googleClientSystem = "";
    let googleSystemParts: string[] | undefined;
    let sysNotes: string[] = [];
    let attachedRetrievals: PendingRetrieval[] | undefined;
    let attachedRetrievalNoteIds: string[] | undefined;
    const recallSample: RecallSample = {};
    const sanctionedTailTexts: string[] = [];
    const sanctionedLatchedTexts: string[] = [];
    const sanctionedLatchedMediaFingerprints: string[] = [];
    const sanctionedRewrittenIds: string[] = [];
    const attachedTailMessages: BiliMessage[] = [];
    let pendingNudgeLatch: PendingNudgeLatch | undefined;
    const pendingTailLatches: PendingNudgeLatch[] = [];
    const pendingMediaTailLatches: PendingMediaTailLatch[] = [];
    let googleOutboundSystem: string | undefined;
    let systemInstruction: GoogleSystemInstruction | undefined = parsed.systemInstruction;
    let processedMessages: CoreMessage[] = [];
    let wireMessages: CoreMessage[] = [];
    let originalMessages: CoreMessage[] = [];
    let judgeBaseline: readonly CoreMessage[] | undefined;
    let nudge: NudgeDecision | undefined;
    let nudgeOutcome: Prepared["nudgeOutcome"];
    let snipYieldGrantedThisTurn = false;
    let nudgeStampsBefore: Prepared["nudgeStampsBefore"];
    let rebuiltContents: GoogleContent[] = Array.isArray(parsed.contents) ? parsed.contents : [];
    let toolsOut: GoogleTool[] | undefined = parsed.tools;

    const genConfig = parsed.generationConfig;
    const declaredMax = genConfig ? genConfig.maxOutputTokens : undefined;
    const maxTokens = typeof declaredMax === "number" ? declaredMax : 8192;
    // Title-generation requests (tiny budget) get no compress tooling so
    // background utility calls stay untouched and do not pollute prefix cache.
    const isTitleGen = maxTokens <= 200;
    // zed cloud wire: the response is NDJSON byte-passthrough, so an in-stream
    // acp loop is structurally unreachable (same reasoning as DSH #3177) — the
    // model-side compress surface (tools + standing prompt + nudge) is off.
    const zedLane = req.headers["x-bili-zed-lane"] !== undefined;
    const shouldInject = opts.compress.injectTool && !isTitleGen && !zedLane;
    const injectTools = shouldInject && !pluginMode;
    // #3417: surface gating lives in lane-decisions (observed reachability
    // overrides the dsh default, #3401); alias kept for the remaining reads.
    const laneDecisions = resolveLaneDecisions({ protocol: "google", pluginMode, pluginAgent: typeof session.metadata["pluginAgent"] === "string" ? session.metadata["pluginAgent"] as string : undefined, parsed, shouldInject, pluginHeaderPresent: false });
    const recallOrigin = proactiveRecall === true && mainAgentTurn && injectTools && laneDecisions.compressSurfaceOn ? upstreamOrigin : undefined;
    // #2483: this lane used to ignore renderNone entirely (hardcoded "text-only"
    // in processTurn, Prepared and countTokens) — the knob was dead config on /v1beta.
    const renderStrategy = knobRenderNone() ? "none" : "text-only";

    // Strip marker artifacts before deriving content IDs (#2798).
    const markerCounts = stripRawStage(parsed, "google");
    logRawStripCounts(markerCounts, log, sessionId);

    // #5874 P2-final: in-request snapshot flush verdict (set after processTurn,
    // read at end-of-prepare to decide whether the debounce still needs a shot).
    let snapFlush: { ok: boolean; epoch: number | undefined } | undefined;
    let sysPromptRollback: SysPromptRollback | undefined;
    let pressureNudgeGateRollback: Prepared["pressureNudgeGateRollback"];
    let breakerRescueRollback = false;
    let imageRescaleMs = 0;
    let recoveredTrailingTurn = false;
    let preparedModelNorm: string | undefined;
    let bpRollback: BatchPruneRollbackSnapshot | undefined;
    let ingressOnFailure: { before: BiliMessage[]; after: BiliMessage[] } | undefined;
    try {
        const coreOut = googleToCore(parsed);
        let media = stabilizeGoogleMessageIds(session, coreOut.msgs, { readonly: isTitleGen });
        let msgs = media.messages;
        const systemText = coreOut.systemText;
        googleClientSystem = systemText;
        originalMessages = msgs;
        let rawInboundMessages = msgs;
        let renderMsgs = msgs;
        // Capture before processTurn assigns refs, or the rewrite detector always sees 100%.
        let knownRefsBefore = new Set(Object.keys(session.state.messageRefs.byRaw));
        const inboundImageTokens = imageReserveFor(session, "google", parsed, opts, upstreamOrigin, model);
        let { tokens: tokenCount, source: tokenCountSource, postRebuildAnchor, reflectsReplay } = effectiveTokenCountDetailed(session, renderMsgs, inboundImageTokens);
        const refreshPostRebaseState = (): void => {
            knownRefsBefore = new Set(Object.keys(session.state.messageRefs.byRaw));
            media = stabilizeGoogleMessageIds(session, coreOut.msgs);
            msgs = media.messages;
            rawInboundMessages = msgs;
            originalMessages = msgs;
            renderMsgs = msgs;
            judgeBaseline = undefined;
            ({ tokens: tokenCount, source: tokenCountSource, postRebuildAnchor, reflectsReplay } = effectiveTokenCountDetailed(session, renderMsgs, inboundImageTokens));
        };
        const activeBefore = new Set(session.state.blocks.filter((b) => b.active).map((b) => b.blockId));
        const absorbBlock = config.absorb;
        const absorbTools = absorbToolsFor(absorbBlock?.toolName ?? ABSORB_TOOL_NAME);
        const absorbActive = absorbBlock?.enabled === true && shouldInject;
        const loopConfig = ccrLoopConfig(session, { ...config, absorb: absorbActive ? absorbBlock : undefined });
        let preTurnRewriteHandled = false;
        if (!isTitleGen && reconcileNativeCompactionBoundary(session)) {
            log("info", `[${sessionId}] native compaction boundary rebased pre-turn (ref floor pinned)`);
            refreshPostRebaseState();
            preTurnRewriteHandled = true;
        }
        // [#1921] re-anchor fold coverage onto churned-but-same messages
        // before the #1195 snapshot, so covered ids surviving a client
        // re-serialization stay covered (src/fold-reconcile.ts).
        const reconcileOutcome = reconcileGoogleHistory(session, msgs, {
            mode: opts.compress.reconcile, log, markerStripped: markerArtifactCount(markerCounts), inboundMessageCount,
        });
        if (!isTitleGen && !preTurnRewriteHandled) {
            const cpCheck = evaluateV1CheckpointWitnessPreTurn(session, knownRefsBefore, msgs.map((m) => m.id), reconcileOutcome);
            if (cpCheck.action === "rebase") {
                rebaseGoogleCheckpoint(session, cpCheck, msgs, log, mainAgentTurn && !internalRebuild ? upstreamOrigin : undefined);
                refreshPostRebaseState();
                // An earlier folded copy of "continue" can temporarily remint this same inbound turn.
                const hint = session.transient?.checkpointHint;
                const anchor = msgs.at(-1);
                if (hint && anchor) hint.anchorId = anchor.id;
                preTurnRewriteHandled = true;
            }
        }
        // #6469/#4758: detect unannounced client history rewrites (including
        // short-tail full-window recuts) BEFORE processTurn so stale active
        // blocks cannot shred compacted parallel functionCall turns into 400s
        // or poison the turn via a stale snapshot view.
        if (!isTitleGen && !preTurnRewriteHandled && session.state.blocks.length > 0) {
            const preRewrite = detectPreTurnHistoryRewrite(session, knownRefsBefore, msgs.map((m) => m.id), reconcileOutcome);
            if (preRewrite.churnExplained) {
                recordConflict(session, "id-churn-adoption", `${preRewrite.knownIncoming}/${preRewrite.incomingTotal} incoming message(s) carry pre-turn refs of ${preRewrite.knownBefore} known; fold-reconcile re-anchored every covered id (0 unmatched) — bili-side id re-mint across builds (#3642), not a client rewrite — no compaction boundary (#4131)`);
                log("info", `[${sessionId}] cross-build id churn adopted: hash-identity collapse (${preRewrite.knownIncoming}/${preRewrite.incomingTotal} pre-turn refs of ${preRewrite.knownBefore} known) explained by fold-reconcile full re-anchor (0 unmatched) — skipping compaction boundary (#4131/#3642)`);
                preTurnRewriteHandled = true;
            } else if (preRewrite.detected) {
                const kindLabel = preRewrite.compactShortCut ? "short-tail window recut" : "unannounced client history rewrite";
                log("warn", `[${sessionId}] ${kindLabel} detected pre-turn (${preRewrite.knownIncoming}/${preRewrite.incomingTotal} incoming message(s) carry pre-turn refs of ${preRewrite.knownBefore} known) — rebasing ACP state before processTurn (#6469/#4758)`);
                recordConflict(session, "unannounced-rewrite", `${preRewrite.knownIncoming}/${preRewrite.incomingTotal} incoming message(s) carry pre-turn refs of ${preRewrite.knownBefore} known (${kindLabel})`);
                applyPreTurnRewriteRebase(session, new Set(msgs.map((m) => m.id)), log);
                refreshPostRebaseState();
                preTurnRewriteHandled = true;
            }
        }
        const prevSysPromptDeferred = session.transient?.sysPromptNudgeDeferred === true;
        const sysFpResult = !isTitleGen ? noteSystemPromptFingerprint(session, systemText, { sessionId, log }) : undefined;
        let sysPromptDeferEligible = false;
        if (!isTitleGen && internalRebuild !== true && sysFpResult !== undefined) {
            if (sysFpResult.changed) {
                // Allow at most 1 consecutive non-emergency deferral so a client
                // mutating systemInstruction every turn cannot starve compression.
                sysPromptDeferEligible = session.transient?.sysPromptNudgeDeferred !== true;
            } else if (session.transient?.sysPromptNudgeDeferred) {
                delete session.transient.sysPromptNudgeDeferred;
            }
        }
        // #1195: pre-turn snapshot of the fold's covered ids — syncBlocks inside
        // processTurn may deactivate fully-drifted blocks, erasing them.
        const foldCoveredBefore = session.stats.pendingFoldUsage === true
            ? coveredRealHistoryIds(session.state.blocks)
            : null;
        // Live-zone deterministic tool-output cleaning & secret redaction runs
        // BEFORE core.processTurn so CCR arrival archival, structured previews,
        // preflight summarization, and fold-time storeCoveredOriginals all consume
        // already-redacted bytes while rawInboundMessages remains the judgeBaseline.
        const resolvedCfg = config as ResolvedKernelConfig;
        const newlyCleanedIds = new Set<string>();
        let ingestCleanDirty = false;
        if (!isTitleGen && resolvedCfg.ingestClean?.enabled === true) {
            const prevLedger = normalizeIngestCleanLedger(session.metadata.ingestClean);
            const prevSeenCount = prevLedger.seenIds.length;
            const prevCleanedKeys = new Set(Object.keys(prevLedger.cleanedById));
            const prevRedactedCount = prevLedger.redactedIds?.length ?? 0;
            const cleanRes = cleanGoogleIngress(renderMsgs, session, resolvedCfg.ingestClean, knownRefsBefore, prevLedger);
            renderMsgs = cleanRes.messages;
            msgs = cleanRes.messages;
            originalMessages = cleanRes.messages;
            if (cleanRes.cleanedCount > 0 || cleanRes.replayedCount > 0) {
                judgeBaseline = rawInboundMessages;
                ingressOnFailure = { before: rawInboundMessages, after: cleanRes.messages };
            }
            for (const id of Object.keys(cleanRes.ledger.cleanedById)) {
                sanctionedRewrittenIds.push(id);
                if (!prevCleanedKeys.has(id)) newlyCleanedIds.add(id);
            }
            session.metadata.ingestClean = cleanRes.ledger;
            if (
                cleanRes.cleanedCount > 0 ||
                cleanRes.ledger.seenIds.length !== prevSeenCount ||
                Object.keys(cleanRes.ledger.cleanedById).length !== prevCleanedKeys.size ||
                (cleanRes.ledger.redactedIds?.length ?? 0) !== prevRedactedCount
            ) {
                // Defer markDirty until after snapshotMessages so yieldToEventLoop()
                // cannot flush the previous turn's folded lastMessages into SQLite.
                ingestCleanDirty = true;
            }
            if (cleanRes.cleanedCount > 0) {
                const redactNote = (cleanRes.redactedCount ?? 0) > 0 ? `, redacted ${cleanRes.redactedCount} secret(s)` : "";
                log("info", `[${sessionId}] [ingest-clean] cleaned ${cleanRes.cleanedCount} live tool result(s), saved ${cleanRes.savedChars} chars${redactNote} (replayed ${cleanRes.replayedCount})`);
            }
        }
        // #4528: processTurn is the largest single synchronous pass over the
        // resent history; yield before it so UI/API requests that queued during
        // this turn are served, not frozen behind the whole turn.
        await yieldToEventLoop();
        // #5293: re-anchor the nudge growth reference after a user-aborted turn (no-op otherwise).
        absorbAbortedTurnGrowth(session, tokenCount);
        // #6531: snapshot before the kernel pass so a 4xx reject of the
        // nudge-carrying request rolls the cadence back to pre-turn (lane
        // mirror of the anthropic-lane fix).
        nudgeStampsBefore = nudgeStampsOf(session);
        const absorbViewMode = pluginMode ? "drop-pair" : "inline-summary";
        // When lossless emergency-snip is armed (batchPrune + snipEnabled + CCR),
        // defer NEW lossy emergency-truncate until after applyBatchPrunePass so
        // lossless CCR archiving rescues high-water turns before destructive clipping.
        const deferTruncateToPostSnip =
            !isTitleGen &&
            resolvedCfg.batchPrune?.enabled === true &&
            resolvedCfg.batchPrune.snipEnabled === true &&
            ccrEnabled(session);
        const prevCcrRawIds = deferTruncateToPostSnip
            ? new Set<string>(Object.values(contentStoreOf(session)?.byRef ?? {}).map((e) => e.rawId))
            : null;
        // Project receipts before processTurn so recommendations use live wire
        // sizes while originalMessages retains the actual client resend.
        const recoverableRefs = new Set(session.incomingImageIndex?.keys());
        const preReplay = isTitleGen ? undefined : replayGooglePrunes(renderMsgs, session, resolvedCfg, recoverableRefs);
        if (preReplay?.replayedCount) renderMsgs = preReplay.messages;
        const calibratedScale = googleSavingsScale(session, model, upstreamOrigin);
        const preReplayedSavings = scaleBatchPruneSavings(preReplay?.replayedSavingsTokens ?? 0,
            calibratedScale, preReplay?.replayedMediaSavingsTokens);
        // Account for prior-turn lossless archives already active on the wire
        // whose usage report has not settled yet (e.g. 503/abort retries after
        // emergency-snip or CCR), or unreplayed raw estimates after cold start.
        let unsettledReplaySavings = 0;
        if (
            !isTitleGen &&
            !internalRebuild &&
            !postRebuildAnchor &&
            tokenCountSource === "usage" &&
            session.stats.lastInputTokensSource !== "overflow-arm" &&
            session.transient?.unsettledArchiveSavingsByRawId &&
            session.transient.unsettledArchiveSavingsByRawId.size > 0
        ) {
            const presentRawIds = new Set(renderMsgs.map((m) => m.id));
            const committed = normalizeBatchPruneLedger(session.metadata.batchPrune).committed;
            let rawSum = 0;
            let mediaSum = 0;
            for (const [rawId, saved] of session.transient.unsettledArchiveSavingsByRawId) {
                if (!presentRawIds.has(rawId) || !(saved > 0)) continue;
                rawSum += saved;
                if (committed[rawId]?.kind === "shed-old-media") mediaSum += saved;
            }
            unsettledReplaySavings = scaleBatchPruneSavings(rawSum, calibratedScale, mediaSum);
        } else if (
            !isTitleGen &&
            !postRebuildAnchor &&
            !reflectsReplay &&
            preReplayedSavings > 0
        ) {
            unsettledReplaySavings = preReplayedSavings;
        }
        const baseTokenCountForTurn = Math.max(0, tokenCount - unsettledReplaySavings);
        const truncateTokenCountForProcessTurn = ((): number | undefined => {
            if (deferTruncateToPostSnip || tokenCountSource === "usage" || postRebuildAnchor === true) {
                return undefined;
            }
            const textOverhead = estimateCoreMessages(renderMsgs) + estimateWireOverhead("google", parsed);
            const kFactor = currentCalibrationFactor(session.stats, model ?? session.metadata?.lastModel);
            const scaledText = applyEstimateCalibration(textOverhead, kFactor, session.stats.calibratedEstimateOrigin, normalizeUpstreamOrigin(upstreamOrigin));
            return Math.min(baseTokenCountForTurn, Math.round(scaledText + inboundImageTokens));
        })();
        const canProjectInboundDelta =
            !isTitleGen &&
            internalRebuild !== true &&
            !preTurnRewriteHandled &&
            !postRebuildAnchor &&
            tokenCountSource === "usage" &&
            session.stats.lastInputTokensSource === "usage" &&
            tokenCount > 0 &&
            (session.stats.compressCreditTokens ?? 0) === 0 &&
            session.stats.pendingFoldUsage !== true &&
            knownRefsBefore.size > 0;
        const adaptive = mainAgentTurn && injectTools && !internalRebuild && !preTurnRewriteHandled
            ? planAdaptiveContext(session, loopConfig, model, upstreamOrigin, renderMsgs, knownRefsBefore,
                canProjectInboundDelta ? { tokens: baseTokenCountForTurn, scale: calibratedScale, images: inboundImageTokens } : undefined)
            : undefined;
        const assessment = adaptive?.assessment;
        const turnConfig = adaptive?.config ?? loopConfig;
        const turn = core.processTurn({
            messages: renderMsgs,
            state: googleReplayState(session, media),
            config: mainAgentTurn && injectTools && !internalRebuild && !preTurnRewriteHandled
                ? googlePreviews(turnConfig, renderMsgs, knownRefsBefore, session, adaptive?.suppressCommandPreviews) : turnConfig,
            tokenCount: baseTokenCountForTurn,
            tokenCountSource,
            renderTags: renderStrategy,
            contentStore: contentStoreOf(session),
            absorbViewMode,
            ...(deferTruncateToPostSnip ? { deferNewEmergencyTruncate: true } : {}),
            ...(truncateTokenCountForProcessTurn !== undefined ? { truncateTokenCount: truncateTokenCountForProcessTurn } : {}),
            ...(calibratedScale !== 1 ? { pendingTokenScale: calibratedScale } : {}),
            ...(canProjectInboundDelta ? { inboundDeltaProjection: { knownIds: knownRefsBefore, scale: calibratedScale } } : {}),
        });
        session.state = turn.state;
        const effectiveTokenCount = turn.effectiveTokenCount ?? baseTokenCountForTurn;
        if ((turn.projectedInboundDelta ?? 0) > 0) {
            log("debug", `[${sessionId}] [inbound-delta] +${turn.projectedInboundDelta} tok (base=${baseTokenCountForTurn} -> effective=${effectiveTokenCount}, scale=${calibratedScale.toFixed(2)})`);
        }
        const ccrNewSavedTokens = priorArchiveSavings(renderMsgs, turn.messages, knownRefsBefore,
            turn.contentStore ? prevCcrRawIds : null, calibratedScale,
            tokenCountSource === "usage" && !isTitleGen && !internalRebuild && !postRebuildAnchor ? session : undefined);
        if (!deferTruncateToPostSnip && (turn.truncatedCount ?? 0) > 0) {
            noteEmergencyTruncateCommit(session, turn.truncatedCount!);
            markDirty(session);
        }
        if (preTurnRewriteHandled) gcRedundantRefFloor(session);
        const nudgeHeldAfterReject = session.transient?.nudgeHeldAfterReject === true;
        if (nudgeHeldAfterReject) restoreNudgeStamps(session, nudgeStampsBefore);
        adoptContentStore(session, turn.contentStore, isTitleGen || internalRebuild ? undefined : "ingress", adaptive?.scope);
        if (assessment && turn.ccrTrial) {
            assessment.extraArchives = turn.ccrTrial.count;
            assessment.extraSaved = turn.ccrTrial.saved;
        }
        // Avoid session.metadata bloat: once CCR has archived a newly cleaned
        // tool result into contentStore, drop its large body from cleanedById
        // (keeping it in seenIds) while retaining non-CCR cleaned items (e.g.
        // short read_file/.env) and items carrying cleaned fr.parts[].text for
        // deterministic Turn 2+ replay and fold archival.
        if (newlyCleanedIds.size > 0 && session.metadata.ingestClean) {
            const ledger = normalizeIngestCleanLedger(session.metadata.ingestClean);
            let prunedCcrDupes = 0;
            for (const m of turn.messages) {
                if (
                    newlyCleanedIds.has(m.id) &&
                    typeof m.text === "string" &&
                    isStoredPlaceholderText(m.text) &&
                    !hasGoogleFunctionResponseTextParts(m as BiliMessage) &&
                    Object.prototype.hasOwnProperty.call(ledger.cleanedById, m.id)
                ) {
                    delete ledger.cleanedById[m.id];
                    // CCR now holds the redacted canonical copy and L515+ syncs it every turn;
                    // drop from redactedIds so Turn 2+ does not redundantly re-redact before CCR replaces it.
                    if (ledger.redactedIds) {
                        const idx = ledger.redactedIds.indexOf(m.id);
                        if (idx >= 0) ledger.redactedIds.splice(idx, 1);
                        if (ledger.redactedIds.length === 0) delete ledger.redactedIds;
                    }
                    prunedCcrDupes++;
                }
            }
            if (prunedCcrDupes > 0) {
                session.metadata.ingestClean = ledger;
                ingestCleanDirty = true;
            }
        }
        // On subsequent turns, messages pruned from cleanedById above arrive raw
        // from the client while contentStore holds their redacted canonical copy;
        // sync BOTH originalMessages (text + rawGoogleParts) and turn.messages
        // (rawGoogleParts on CCR placeholders) so SQLite snapshots, preflight,
        // fold archival, and outbound fr.parts never carry raw secrets.
        if (!isTitleGen && resolvedCfg.ingestClean?.enabled === true && resolvedCfg.ingestClean.redactSecrets === true && turn.contentStore) {
            const byRaw = turn.state.messageRefs.byRaw;
            const ccrStore = turn.contentStore;
            let syncedOriginal: CoreMessage[] | undefined;
            for (let i = 0; i < originalMessages.length; i++) {
                const m = originalMessages[i] as BiliMessage;
                const ref = byRaw[m.id];
                if (!ref || !ccrStore.byRef[ref]) continue;
                const stored = retrieveByRef(ccrStore, ref);
                if (!stored.ok || stored.entry.rawId !== m.id) continue;
                const textChanged = stored.text !== m.text;
                const partsSync = sanitizeGooglePartsForCcrSync(m.rawGoogleParts, stored.text);
                if (textChanged || partsSync.changed) {
                    if (!syncedOriginal) syncedOriginal = originalMessages.slice();
                    syncedOriginal[i] = {
                        ...m,
                        text: stored.text,
                        ...(partsSync.changed ? { rawGoogleParts: partsSync.parts } : {}),
                    } as CoreMessage;
                }
            }
            if (syncedOriginal) {
                originalMessages = syncedOriginal;
                judgeBaseline = rawInboundMessages;
            }
            let syncedTurn: CoreMessage[] | undefined;
            for (let i = 0; i < turn.messages.length; i++) {
                const pm = turn.messages[i] as BiliMessage;
                if (typeof pm.text !== "string" || !isStoredPlaceholderText(pm.text)) continue;
                const partsSync = sanitizeGooglePartsForCcrSync(pm.rawGoogleParts, pm.text);
                if (partsSync.changed) {
                    if (!syncedTurn) syncedTurn = turn.messages.slice();
                    syncedTurn[i] = { ...pm, rawGoogleParts: partsSync.parts } as CoreMessage;
                }
            }
            if (syncedTurn) {
                turn.messages = syncedTurn;
            }
        }
        // In-request ledger flush: the transcript up to THIS user message is
        // durable before the model call (#3397 durability-before-render) and
        // the stage-0 envelope / M2 evidence read a current ledger.
        // snapshotMessages first: the persist build reads session.lastMessages
        // — and it stays the RAW client resend (never the D-lane view: its
        // synthetic acp_summary anchor is not a transcript message).
        snapshotMessages(session, googleMediaSnapshot(rawInboundMessages, originalMessages));
        if (ingestCleanDirty || media.dirty) markDirty(session);
        snapFlush = await SessionStore.flushOrSkip(session);
        // #4528: split the kernel pass from its post-processing scan passes so
        // each is a bounded synchronous stretch rather than one long block.
        await yieldToEventLoop();
        // The fold from last turn's compress has now materialized in state —
        // future usage reports are post-fold reality, drop the credit.
        session.stats.compressCreditTokens = 0;
        if (foldCoveredBefore !== null && !isTitleGen && msgs.length >= REWRITE_MIN_INCOMING_TOTAL) {
            const gap = foldCoverage(foldCoveredBefore, msgs.map((m) => m.id));
            if (gap) log("warn", `[${sessionId}] [acp-drift] fold coverage mismatch: ${gap.matched}/${gap.expected} covered message id(s) present in resent history — ${gap.expected - gap.matched} covered id(s) missing from resent history — mutation (content edit invalidates content-hash refs, fold silently lost) or client-side deletion/truncation (benign, message no longer on the wire); observability complement to the #1328 overflow rescue (#1195)`);
        }
        storeEffectiveAbsorb(session, loopConfig);
        turn.messages = applyAbsorbView(turn.messages, session.state, loopConfig, effectiveTokenCount, absorbViewMode);
        if (absorbActive || (session.state.viewLatches !== undefined && Object.keys(session.state.viewLatches).length > 0)) {
            const inboundTextById = new Map<string, string>();
            for (const m of renderMsgs) {
                if (m.contentType === "tool-result") inboundTextById.set(m.id, m.text ?? "");
            }
            for (const m of turn.messages) {
                if (
                    m.contentType === "tool-result" &&
                    (m.text ?? "").includes(ABSORB_PROMPT_MARKER) &&
                    !(inboundTextById.get(m.id) ?? "").includes(ABSORB_PROMPT_MARKER)
                ) {
                    sanctionedRewrittenIds.push(m.id);
                }
            }
        }
        // #3204: also drop DEAD-ref-bracketing spans at this single point so
        // every downstream consumer (decision prompt + directive, prose nudge,
        // emergency override, preflight length gates) sees only spans the
        // submit gate can accept — no surface advertises a doomed span.
        // #2638: also drop remembered structurally-dead spans (kernel preview
        // returned "no new compressible messages") — a nudge advertising them
        // steers the model into an atomically-refused compress call.
        if (turn.nudge) turn.nudge.compressibleRanges = filterDeadRanges(session, excludeDeadRefRanges(viableRanges(turn.nudge.compressibleRanges), session.state.deadRefs));
        nudge = turn.nudge;
        session.stats.contextTokens = tokenCount;
        session.stats.contextTokensSource = tokenCountSource;
        if (!session.meta.title || isAutoInjectedNotification(session.meta.title) || isSubagentPrompt(session.meta.title)) {
            const t = deriveTitle(msgs);
            if (t) session.meta.title = t;
        }
        log("info", diagTagSummary(turn.messages, sessionId, renderStrategy));
        const emergencyEscalation = !!turn.nudge && !turn.nudge.shouldInject && emergencyNudgeForConfig(turn.nudge, loopConfig);
        const isEmergencyPressureNudge =
            !!turn.nudge && (
                turn.nudge.breakdown?.overLimit === 1 ||
                turn.nudge.breakdown?.emergencyOverride === 1 ||
                turn.nudge.breakdown?.escalationBand === 1 ||
                turn.nudge.contextUsage >= loopConfig.nudge.maxContextLimitPct ||
                turn.nudge.contextUsage >= loopConfig.nudge.emergencyThresholdPct ||
                emergencyEscalation
            );
        const isTrueEmergencyNudge =
            !!turn.nudge && (
                turn.nudge.breakdown?.emergencyOverride === 1 ||
                turn.nudge.contextUsage >= loopConfig.nudge.emergencyThresholdPct
            );
        const isHighPressureNudge =
            !!turn.nudge &&
            !isTrueEmergencyNudge &&
            turn.nudge.contextUsage >= 0.78 &&
            turn.nudge.contextUsage <= 0.89;
        const suppressionBypassed = !nudgeSuppressed(session) || isEmergencyPressureNudge;
        const canDeferForSysPrompt = sysPromptDeferEligible && !isTrueEmergencyNudge;
        const isKernelPressureNudge =
            !!turn.nudge &&
            turn.nudge.shouldInject && (
                turn.nudge.breakdown?.overLimit === 1 ||
                turn.nudge.breakdown?.emergencyOverride === 1 ||
                turn.nudge.contextUsage >= loopConfig.nudge.maxContextLimitPct ||
                turn.nudge.contextUsage >= loopConfig.nudge.emergencyThresholdPct
            );
        const pressureLevel: "over-limit" | "emergency" = isTrueEmergencyNudge ? "emergency" : "over-limit";
        const pressureExitPct = Math.max(0, loopConfig.nudge.maxContextLimitPct - 0.05);
        if (
            !isTitleGen &&
            internalRebuild !== true &&
            effectiveTokenCount > 0 &&
            !!turn.nudge &&
            !isEmergencyPressureNudge &&
            turn.nudge.contextUsage <= pressureExitPct
        ) {
            const gateSnap = snapshotPressureNudgeGate(session);
            if (gateSnap.existed) {
                clearPressureNudgeGate(session);
                pressureNudgeGateRollback = gateSnap;
            }
        }
        const nudgeLatchOpts = isTrueEmergencyNudge
            ? { emergency: true }
            : isHighPressureNudge
              ? { highPressure: true }
              : undefined;
        const nudgeLatchFull = !isTitleGen && !canLatchNudge(session.metadata);
        const activeLatchFull = !isTitleGen && !canLatchNudge(session.metadata, undefined, undefined, nudgeLatchOpts);
        const pressureGrowthStep = computePressureGrowthStep(
            config.modelContextLimit,
            loopConfig.nudge.maxContextLimitPct,
            loopConfig.nudge.emergencyThresholdPct,
            loopConfig.nudge.growthFloor,
        );
        const emergencyPressureStep = nudgeLatchFull ? pressureGrowthStep : Math.max(1, Math.round(pressureGrowthStep * 0.5));
        const activePressureStep = pressureLevel === "emergency" ? emergencyPressureStep : pressureGrowthStep;
        const emergencyGrowthStep = Math.max(
            loopConfig.nudge.growthFloor,
            (turn.nudge?.breakdown?.ignoredBackoff ?? 1) > 1 ? (turn.nudge?.breakdown?.growthFloor ?? 0) : 0,
        );
        // Probe emergencyNudgeGate without mutating it so cooldown ("gated")
        // turns neither waste the 1-turn deferral budget nor lose their "gated"
        // classification, and deferred turns never stamp emergencyNudgeGate.
        const wouldArmEmergency =
            turn.nudge !== undefined &&
            canArmEmergencyNudge(
                session,
                turn.nudge,
                loopConfig.compress.minCompressRange,
                effectiveTokenCount,
                emergencyGrowthStep,
                loopConfig.nudge.maxContextLimitPct,
            );
        const breakerArmed = compressBreakerArmed(session);
        const wouldWantNudge = turn.nudge !== undefined && (turn.nudge.shouldInject || wouldArmEmergency);
        const nudgeEligible =
            opts.compress.injectNudge &&
            !!turn.nudge &&
            laneDecisions.compressSurfaceOn &&
            suppressionBypassed &&
            (!breakerArmed || breakerRescueGrant(session, wouldWantNudge));
        const emergencyPressureHeld = nudgeEligible && emergencyEscalation;
        const heldByLatchCap =
            nudgeEligible &&
            activeLatchFull &&
            (turn.nudge!.shouldInject || wouldArmEmergency);
        const bpCfg = resolvedCfg.batchPrune;
        const snipTriggerRatio =
            typeof bpCfg?.snipTriggerRatio === "number" &&
            Number.isFinite(bpCfg.snipTriggerRatio) &&
            bpCfg.snipTriggerRatio > 0 &&
            bpCfg.snipTriggerRatio <= 1
                ? bpCfg.snipTriggerRatio
                : 0.85;
        const snipHardCliffRatio = deferTruncateToPostSnip ? Math.min(0.92, loopConfig.truncate.threshold) : 0.92;
        const snipYieldCliffRatio =
            bpCfg?.snipYieldToCompress === true
                ? Math.min(0.92, Math.max(snipHardCliffRatio, snipTriggerRatio + 0.04))
                : snipHardCliffRatio;
        const preSnipUsageRatio =
            config.modelContextLimit > 0
                ? Math.max(0, effectiveTokenCount - ccrNewSavedTokens) / config.modelContextLimit
                : 0;
        const inPreSnipYieldBand =
            !isTitleGen &&
            internalRebuild !== true &&
            bpCfg?.enabled === true &&
            bpCfg.snipEnabled === true &&
            bpCfg.snipYieldToCompress === true &&
            preSnipUsageRatio >= snipTriggerRatio &&
            preSnipUsageRatio < snipYieldCliffRatio;
        const snipYieldAvailable = inPreSnipYieldBand && canGrantSnipYieldNudge(session);
        const rawPressureCooldownHold =
            nudgeEligible &&
            !heldByLatchCap &&
            isKernelPressureNudge &&
            !canArmPressureNudge(session, pressureLevel, effectiveTokenCount, activePressureStep);
        const snipYieldBypassedPressureGate = rawPressureCooldownHold && snipYieldAvailable;
        const heldByPressureCooldown = rawPressureCooldownHold && !snipYieldBypassedPressureGate;
        if (heldByLatchCap && !nudgeHeldAfterReject) {
            log("info", `[${sessionId}] [nudge-latch-cap] latchedNudges at cap (${effectiveNudgeLatchCap(nudgeLatchOpts)}) — holding nudge to prevent unlatchable prefix-cache break (usage=${Math.round((turn.nudge?.contextUsage ?? 0) * 100)}%)`);
        }
        if (snipYieldBypassedPressureGate && !nudgeHeldAfterReject) {
            log(
                "info",
                `[${sessionId}] [pressure-nudge-gate] bypassing cooldown once for pre-snip compress yield (usage=${Math.round(preSnipUsageRatio * 100)}% >= snipTrigger=${Math.round(snipTriggerRatio * 100)}%)`,
            );
        }
        if (heldByPressureCooldown && !nudgeHeldAfterReject) {
            log("info", `[${sessionId}] [pressure-nudge-gate] holding repeat ${pressureLevel} nudge until +${activePressureStep} tok growth, fold, escalation, or 10m cap (usage=${Math.round((turn.nudge?.contextUsage ?? 0) * 100)}%)`);
        }
        const deferredForSysPromptChange =
            canDeferForSysPrompt &&
            !nudgeHeldAfterReject &&
            !heldByLatchCap &&
            !heldByPressureCooldown &&
            nudgeEligible &&
            turn.nudge !== undefined &&
            (turn.nudge.shouldInject || wouldArmEmergency);
        if (deferredForSysPromptChange) {
            (session.transient ??= {}).sysPromptNudgeDeferred = true;
            log("info", `[${sessionId}] [sysprompt-nudge-defer] system prompt changed (${sysFpResult?.prevSize ?? "?"} → ${sysFpResult?.size ?? "?"} chars) — deferring non-emergency nudge for 1 turn so prefix cache rebuilds cleanly`);
        }
        if (!isTitleGen && internalRebuild !== true && sysFpResult?.changed) {
            sysPromptRollback = {
                prevFp: sysFpResult.prev,
                newFp: sysFpResult.fp,
                prevDeferred: prevSysPromptDeferred,
                deferredThisTurn: deferredForSysPromptChange,
            };
        }
        // #8193/#8205: hoist the emergency-bar check (only when no local hold/
        // defer blocks delivery so deferred/cooldown turns never mutate
        // emergencyNudgeGate) so breakerRescue and modelWantsIt share ONE call
        // to emergencyNudgeArmed(...).
        const localNudgeHold = nudgeHeldAfterReject || deferredForSysPromptChange || heldByLatchCap || heldByPressureCooldown;
        const nudgeEmergency = localNudgeHold || turn.nudge === undefined || turn.nudge.shouldInject
            ? false
            : emergencyNudgeArmed(session, turn.nudge, loopConfig.compress.minCompressRange, effectiveTokenCount, emergencyGrowthStep, loopConfig.nudge.maxContextLimitPct);
        const modelWantsIt = turn.nudge !== undefined && (turn.nudge.shouldInject || nudgeEmergency);
        const willInjectNudge = !localNudgeHold && nudgeOn({
            injectNudge: opts.compress.injectNudge,
            hasNudgePlan: !!turn.nudge,
            compressSurfaceOn: laneDecisions.compressSurfaceOn,
            compactionTrigger: false,
            suppressionBypassed,
            breakerArmed,
            breakerRescue: breakerRescueGrant(session, modelWantsIt),
            autoFoldEngaged: false,
            growthFoldingArmed: false,
            modelWantsIt,
        });
        const caLine = recordNudgeObservation(sessionId, turn, effectiveTokenCount, config.modelContextLimit, willInjectNudge, false, surfaceOffDetail(laneDecisions, opts.compress.injectTool));
        if (caLine) log("info", caLine);
        log("info", diagNudge(turn, sessionId, effectiveTokenCount, config.modelContextLimit, model, willInjectNudge, false, surfaceOffDetail(laneDecisions, opts.compress.injectTool)));
        processedMessages = stripKernelSummaries(turn.messages, turn.state);
        // #1001: a silent client history rewrite takes the same archive+prune path
        // as an announced /compact boundary — syncBlocks above has already
        // deactivated the blocks whose sources left the context.
        if (!preTurnRewriteHandled) {
            const rewrite = detectUnannouncedHistoryRewrite(session, knownRefsBefore, msgs.map((m) => m.id), reconcileOutcome);
            if (rewrite.churnExplained) {
                // #4131: cross-build id re-mint (#3642) — fold-reconcile found every
                // covered id on the wire; adopt instead of destroying.
                recordConflict(session, "id-churn-adoption", `${rewrite.knownIncoming}/${rewrite.incomingTotal} incoming message(s) carry pre-turn refs of ${rewrite.knownBefore} known; fold-reconcile re-anchored every covered id (0 unmatched) — bili-side id re-mint across builds (#3642), not a client rewrite — no compaction boundary (#4131)`);
                log("info", `[${sessionId}] cross-build id churn adopted: hash-identity collapse (${rewrite.knownIncoming}/${rewrite.incomingTotal} pre-turn refs of ${rewrite.knownBefore} known) explained by fold-reconcile full re-anchor (0 unmatched) — skipping compaction boundary (#4131/#3642)`);
            } else if (rewrite.detected) {
                log("warn", `[${sessionId}] unannounced client history rewrite detected (${rewrite.knownIncoming}/${rewrite.incomingTotal} incoming message(s) carry pre-turn refs of ${rewrite.knownBefore} known) — marking compaction boundary (#1001)`);
                recordConflict(session, "unannounced-rewrite", `${rewrite.knownIncoming}/${rewrite.incomingTotal} incoming message(s) carry pre-turn refs of ${rewrite.knownBefore} known`);
                markCompactionBoundary(session);
            }
        }
        applyCompactionArchive(session, activeBefore, new Set(msgs.map((m) => m.id)), log);
        reapOrphansLogged(session, msgs, log, sessionId);
        let egressMessages = processedMessages as BiliMessage[];
        // Batch-boundary zero-LLM pruning (duplicate reads, aged failed tool inputs,
        // recoverable old images, idle cold-cache archiving, and lossless emergency snip)
        // gated by fold piggyback, idle cold-cache window, or CADOC economic breakeven.
        const hasPendingFoldPrune =
            session.stats.pendingFoldPrune === true ||
            (session.stats.pendingFoldPrune === undefined && session.stats.pendingFoldUsage === true);
        let snipYieldedThisTurn = false;
        let nudgeSuppressedBySameTurnSnip = false;
        preparedModelNorm = !isTitleGen ? normalizeModelCacheIdentity(model ?? (typeof session.metadata?.lastModel === "string" ? session.metadata.lastModel : undefined)) : undefined;
        bpRollback = !isTitleGen ? captureBatchPruneRollback(session, internalRebuild === true) : undefined;
        if (!isTitleGen && resolvedCfg.batchPrune?.enabled === true) {
            const bpLedger = normalizeBatchPruneLedger(session.metadata.batchPrune);
            const imageBilling = imageBillingFor(opts, upstreamOrigin);
            const imageCap = imageTokenCapFor(opts, upstreamOrigin);
            const latchedForPrune = googleHistoryLatches(session, originalMessages, recallOrigin, undefined, undefined, foldBoundaryRecall);
            const snipSizing = ((): { currentTokens: number; currentTokensReflectsReplay: boolean } => {
                if (tokenCountSource === "usage" || postRebuildAnchor === true) {
                    return {
                        currentTokens: Math.max(0, effectiveTokenCount - ccrNewSavedTokens),
                        currentTokensReflectsReplay: true,
                    };
                }
                // Estimate-grade tokenCount may be a 2.5x-3.5x char-count upper bound
                // (or pre-fold inbound bound); size emergency-snip against the current
                // post-fold egress payload (k-hat calibrated when provenance matches)
                // so low-water sessions never trigger false emergency-snip / hardCliff.
                const latched = latchedForPrune;
                let sizingMessages = egressMessages;
                if (latched.length > 0) {
                    const liveIds = new Set(egressMessages.map((m) => m.id));
                    const liveLatched = latched.filter((e) => liveIds.has(e.anchorId));
                    if (liveLatched.length > 0) {
                        sizingMessages = replayLatchedNudgesToMessages(egressMessages, liveLatched).messages as BiliMessage[];
                    }
                }
                const baseTextOverhead = estimateCoreMessages(egressMessages) + estimateWireOverhead("google", parsed);
                const sizingTextOverhead =
                    sizingMessages === egressMessages
                        ? baseTextOverhead
                        : estimateCoreMessages(sizingMessages) + estimateWireOverhead("google", parsed);
                const kFactor = currentCalibrationFactor(session.stats, model ?? session.metadata?.lastModel);
                const originNorm = normalizeUpstreamOrigin(upstreamOrigin);
                const scaledBaseText = applyEstimateCalibration(baseTextOverhead, kFactor, session.stats.calibratedEstimateOrigin, originNorm);
                const scaledSizingText =
                    sizingMessages === egressMessages
                        ? scaledBaseText
                        : applyEstimateCalibration(sizingTextOverhead, kFactor, session.stats.calibratedEstimateOrigin, originNorm);
                const latchedScaledDelta = Math.max(0, Math.round(scaledSizingText - scaledBaseText));
                const postFoldPostReplay = Math.round(scaledSizingText + inboundImageTokens);
                const postFoldPreReplayApprox = postFoldPostReplay + preReplayedSavings;
                if (reflectsReplay === true && tokenCount <= postFoldPreReplayApprox) {
                    return {
                        currentTokens: Math.max(0, tokenCount - ccrNewSavedTokens),
                        currentTokensReflectsReplay: true,
                    };
                }
                const adjustedTokenCount =
                    reflectsReplay === true
                        ? tokenCount
                        : Math.max(0, tokenCount - preReplayedSavings);
                const adjustedAfterCcr =
                    Math.max(0, adjustedTokenCount - ccrNewSavedTokens) + (reflectsReplay === true ? 0 : latchedScaledDelta);
                // postFoldPostReplay is computed from sizingMessages AFTER ccrStoreNode
                // and pre-replay, so never subtract ccrNewSavedTokens a second time.
                return {
                    currentTokens: Math.min(adjustedAfterCcr, postFoldPostReplay),
                    currentTokensReflectsReplay: true,
                };
            })();
            const snipCurrentTokens = snipSizing.currentTokens;
            const liveRawIdsForPrune =
                !isTitleGen && originalMessages.length >= 8
                    ? new Set(originalMessages.map((m) => m.id).filter((id): id is string => typeof id === "string" && id.length > 0))
                    : undefined;
            const crossFoldRereads =
                resolvedCfg.batchPrune?.dedupReads !== false && session.state.blocks.some((b) => b.active)
                    ? findCrossFoldRereadMatches({
                          originalMessages: originalMessages as BiliMessage[],
                          blocks: session.state.blocks,
                      })
                    : undefined;
            const effectiveBpConfig =
                internalRebuild === true
                    ? { ...resolvedCfg.batchPrune, idleColdMinutes: 0, idleColdUseCalibratedTtl: false }
                    : resolvedCfg.batchPrune;
            const pruneCtx = resolveSessionPruneContext({ sessionMetadata: session.metadata, sessionStats: session.stats, sessionTransient: session.transient, bpLedger, model, internalRebuild: internalRebuild === true, tokenCountSource, postRebuildAnchor, preTurnRewriteHandled, latchedEntries: latchedForPrune });
            const idleColdOpt = internalRebuild !== true && effectiveBpConfig?.idleColdUseCalibratedTtl === true ? resolveIdleColdTtlOptions(upstreamOrigin, pruneCtx.currentModel, effectiveBpConfig.idleColdTtlMultiplier) : undefined;
            const foldFreeRewriteFromIndex = hasPendingFoldPrune ? findFoldFreeRewriteFromIndex(egressMessages, session.stats.pendingFoldBlockIds) : undefined;
            const rawCachedPrefix = session.stats.lastInputTokensSource === "usage" && session.stats.lastInputTokens > 0 ? session.stats.lastInputTokens : tokenCount;
            const bpRes = applyBatchPrunePass(egressMessages, {
                config: effectiveBpConfig,
                horizonTrial: adaptive?.horizonTrial,
                ledger: bpLedger,
                foldJustCommitted: hasPendingFoldPrune && foldFreeRewriteFromIndex !== undefined,
                ...(foldFreeRewriteFromIndex !== undefined ? { freeRewriteFromIndex: foldFreeRewriteFromIndex } : {}),
                savingsScale: calibratedScale,
                snipExcludeToolsOnlyAtHardCliff: true,
                advanceTurn: internalRebuild !== true,
                ...idleColdOpt,
                ...(pruneCtx.lastLedgerAt !== undefined ? { lastUpstreamAtMs: pruneCtx.lastLedgerAt } : {}),
                ...(pruneCtx.currentModel ? { currentModel: pruneCtx.currentModel } : {}),
                ...(pruneCtx.previousModel ? { previousModel: pruneCtx.previousModel } : {}),
                ...(pruneCtx.hotTailAnchorTokens !== undefined ? { hotTailAnchorTokens: pruneCtx.hotTailAnchorTokens, hotTailCachedTokens: pruneCtx.hotTailCachedTokens, hotTailAnchorTailId: pruneCtx.hotTailAnchorTailId, hotTailTrailingOverheadTokens: pruneCtx.hotTailTrailingOverheadTokens } : {}),
                cachedPrefixTokens: resolveCachedPrefixForPrune(rawCachedPrefix, session.metadata.systemPromptTokens),
                priceProfile: session.metadata.cachePriceProfile as PriceProfile | undefined,
                recoverableRefs,
                refByRawId: session.state.messageRefs.byRaw,
                nowMs: Date.now(),
                contentStore: contentStoreOf(session),
                retrieveToolName: retrieveToolName(session),
                allowCcrArchive: ccrEnabled(session),
                excludeTools: resolvedCfg.ccr?.excludeTools,
                protectedTools: config.protectedTools,
                protectedLatestTools: config.protectedLatestTools,
                ccrPreview: resolvedCfg.ccr ? { maxHeadChars: resolvedCfg.ccr.maxHeadChars, maxPreviewChars: resolvedCfg.ccr.maxPreviewChars, maxPreviewLines: resolvedCfg.ccr.maxPreviewLines } : undefined,
                modelContextLimit: config.modelContextLimit,
                currentTokens: snipCurrentTokens,
                currentTokensReflectsReplay: snipSizing.currentTokensReflectsReplay,
                ...(deferTruncateToPostSnip ? { hardCliffRatio: Math.min(0.92, loopConfig.truncate.threshold) } : {}),
                ...(bpCfg?.snipYieldToCompress === true ? { yieldCliffRatio: snipYieldCliffRatio } : {}),
                deferSnipForPendingCompress: willInjectNudge && modelWantsIt && (turn.nudge?.compressibleRanges?.length ?? 0) > 0 && (!inPreSnipYieldBand || snipYieldAvailable),
                ...(liveRawIdsForPrune ? { liveRawIds: liveRawIdsForPrune } : {}),
                ...(crossFoldRereads && crossFoldRereads.size > 0 ? { crossFoldRereads } : {}),
                estimateImageTokens: (info) => base64ImageCost(info.base64, imageBilling, imageCap),
            });
            if (assessment && bpRes.horizonComparison) assessment.prune = bpRes.horizonComparison;
            if (bpRes.gateReason === "awaiting-compress") snipYieldedThisTurn = true;
            const postSnipSaved = scaleBatchPruneSavings(bpRes.committedSavingsTokens, calibratedScale, bpRes.committedMediaSavingsTokens);
            const postSnipUnreplayed = snipSizing.currentTokensReflectsReplay ? 0
                : scaleBatchPruneSavings(bpRes.replayedSavingsTokens, calibratedScale, bpRes.replayedMediaSavingsTokens);
            const postSnipTokens = Math.max(0, snipCurrentTokens - postSnipUnreplayed - postSnipSaved);
            if (bpRes.snipCommittedCount > 0 && bpRes.committedSavingsTokens > 0 && config.modelContextLimit > 0) {
                const postSnipUsageRatio = postSnipTokens / config.modelContextLimit;
                const isSawtoothStreak = (bpRes.snipSawtoothStreak ?? 0) >= 2;
                const clearGateWithRollback = () => {
                    const gateSnap = snapshotPressureNudgeGate(session);
                    if (gateSnap.existed) {
                        clearPressureNudgeGate(session);
                        if (!pressureNudgeGateRollback) pressureNudgeGateRollback = gateSnap;
                    }
                };
                if (postSnipUsageRatio < loopConfig.nudge.maxContextLimitPct && !isSawtoothStreak && bpRes.snipSoftExcludedCount === 0) {
                    clearGateWithRollback();
                    if (willInjectNudge) {
                        nudgeSuppressedBySameTurnSnip = true;
                        log("info", `[${sessionId}] [batch-prune] emergency-snip relieved context to ${Math.round(postSnipUsageRatio * 100)}% (< ${Math.round(loopConfig.nudge.maxContextLimitPct * 100)}%) — skipping stale pre-snip nudge`);
                    }
                } else if (bpRes.snipSoftExcludedCount > 0 || isSawtoothStreak) {
                    clearGateWithRollback();
                    if (clearNudgeIdleSuppression(session)) {
                        markDirty(session);
                        log("info", `[${sessionId}] [self-heal] cleared nudge-idle suppression after emergency-snip (${bpRes.snipSoftExcludedCount > 0 ? `excludeTools=${bpRes.snipSoftExcludedCount}` : `sawtooth streak=${bpRes.snipSawtoothStreak}`}) so the nudge channel can re-open`);
                    }
                    if (willInjectNudge && bpRes.snipSoftExcludedCount > 0) {
                        log("info", `[${sessionId}] [batch-prune] emergency-snip archived ${bpRes.snipSoftExcludedCount} excludeTools item(s) (relieved to ${Math.round(postSnipUsageRatio * 100)}%) — keeping compress nudge so the model folds cleanly instead of re-fetching`);
                    } else if (willInjectNudge && isSawtoothStreak) {
                        log("info", `[${sessionId}] [batch-prune] emergency-snip sawtooth streak=${bpRes.snipSawtoothStreak} (relieved to ${Math.round(postSnipUsageRatio * 100)}%) — keeping compress nudge to break repeated snipping`);
                    }
                }
            }
            if (hasPendingFoldPrune) {
                session.stats.pendingFoldPrune = false;
                session.stats.pendingFoldBlockIds = undefined;
            }
            egressMessages = bpRes.messages;
            session.metadata.batchPrune = bpRes.ledger;
            const recycledLatches = bpRes.committedNow > 0 && bpRes.firstMutatedIndex !== undefined ? pruneLatchedNudgesAtOrAfter(session.metadata, egressMessages, bpRes.firstMutatedIndex) : 0;
            if (recycledLatches > 0 && bpRollback) bpRollback.recycledLatchedNudges = true;
            if (bpRes.contentStoreChanged && bpRes.contentStore) {
                adoptContentStore(session, bpRes.contentStore);
            }
            if (bpRes.committedNow > 0 || bpRes.contentStoreChanged || recycledLatches > 0 || bpRes.ledger.lastModel !== bpLedger.lastModel) {
                markDirty(session);
            }
            if (bpRes.committedNow > 0) {
                if (session.transient) delete session.transient.lastBatchPruneDeferredSig;
                if (tokenCountSource === "usage" && !internalRebuild && !postRebuildAnchor) {
                    const unsettledMap = (session.transient ??= {}).unsettledArchiveSavingsByRawId ??= new Map();
                    for (const c of bpRes.newlyCommitted) {
                        if (c.savedTokens > 0 && knownRefsBefore.has(c.messageId)) {
                            unsettledMap.set(c.messageId, (unsettledMap.get(c.messageId) ?? 0) + c.savedTokens);
                        }
                    }
                }
                log("info", `[${sessionId}] [batch-prune] committed ${bpRes.committedNow} item(s) (~${bpRes.committedSavingsTokens} tok, gate=${bpRes.gateReason}${formatBatchPruneCommitDetail(bpRes)}), replayed ${bpRes.replayedCount}`);
            } else if (bpRes.pendingCount > 0) {
                const sig = `${bpRes.pendingCount}:${bpRes.pendingSavingsTokens}:${bpRes.gateReason}:${bpRes.replayedCount}`;
                if (session.transient?.lastBatchPruneDeferredSig !== sig) {
                    (session.transient ??= {}).lastBatchPruneDeferredSig = sig;
                    log("debug", `[${sessionId}] [batch-prune] deferred ${bpRes.pendingCount} candidate(s) (~${bpRes.pendingSavingsTokens} tok, gate=${bpRes.gateReason}), replayed ${bpRes.replayedCount}`);
                }
            } else if (session.transient) {
                delete session.transient.lastBatchPruneDeferredSig;
            }
            if (deferTruncateToPostSnip && !snipYieldedThisTurn) {
                const prevTruncState = session.state;
                const defTrunc = core.applyDeferredEmergencyTruncate({
                    messages: egressMessages,
                    state: session.state,
                    config: loopConfig,
                    tokenCount: postSnipTokens,
                    nudge: turn.nudge,
                });
                egressMessages = defTrunc.messages as BiliMessage[];
                session.state = defTrunc.state;
                if (defTrunc.truncatedCount > 0) {
                    noteEmergencyTruncateCommit(session, defTrunc.truncatedCount);
                    markDirty(session);
                    log("info", `[${sessionId}] [emergency-truncate] post-snip fallback clipped ${defTrunc.truncatedCount} message(s) (~${defTrunc.savedTokens} tok saved; postSnip=${postSnipTokens}/${loopConfig.modelContextLimit})`);
                } else if (defTrunc.state !== prevTruncState) {
                    markDirty(session);
                }
            }
        } else if (!isTitleGen && hasPendingFoldPrune) {
            session.stats.pendingFoldPrune = false;
            session.stats.pendingFoldBlockIds = undefined;
        }
        if (!isTitleGen && internalRebuild !== true && preparedModelNorm) {
            (session.transient ??= {}).lastPreparedModel = preparedModelNorm;
        }
        // #3400: egress image rescale — outbound copies only; the originals
        // stay in session state/persistence untouched.
        const rescaleT0 = performance.now();
        egressMessages = await applyImageRescalePass(egressMessages, { session, sessionId, log, maxDim: imageRescaleMaxDim(), toolArmed: imageRescaleToolArmed(session) });
        imageRescaleMs = Math.max(0, Math.round(performance.now() - rescaleT0));
        processedMessages = egressMessages;
        // Replay previously-delivered Google nudges onto their original anchor
        // messages until a later compression fold covers them (or client rewind
        // drops the anchor), keeping ignored-nudge prefixes byte-identical.
        wireMessages = egressMessages;
        if (!isTitleGen) {
            const authoritative = recallOrigin && recallOrigin === session.meta.upstreamOrigin && !internalRebuild && session.inFlight <= 1;
            const latched = googleHistoryLatches(session, originalMessages, recallOrigin, undefined,
                authoritative && !preTurnRewriteHandled ? recallSample : undefined, foldBoundaryRecall);
            // Invalidated facts no longer reach replay's missing-anchor check. Free their slots here.
            if (authoritative && pruneUnverifiedRecallTails(session.metadata, latched) > 0) markDirty(session);
            if (latched.length > 0) {
                const replay = replayLatchedNudgesToMessages(egressMessages, latched);
                wireMessages = replay.messages as BiliMessage[];
                if (replay.replayedTexts.length > 0) {
                    sanctionedLatchedTexts.push(...replay.replayedTexts);
                }
                if (replay.replayedMediaFingerprints.length > 0) {
                    sanctionedLatchedMediaFingerprints.push(...replay.replayedMediaFingerprints);
                }
                if (replay.droppedCount > 0) {
                    const liveIds = new Set(egressMessages.map((m) => m.id));
                    const prunedText =
                        pruneLatchedNudges(session.metadata, liveIds) +
                        pruneLatchedTails(session.metadata, liveIds);
                    pruneLatchedMediaTails(session.transient, liveIds);
                    if (prunedText > 0) {
                        markDirty(session);
                    }
                }
            }
        }
        const coreGoogle = coreToGoogle(wireMessages, { model });
        rebuiltContents = recoverDroppedGoogleTrailingTurn(Array.isArray(parsed.contents) ? parsed.contents : [], coreGoogle, sessionId, log);
        recoveredTrailingTurn = rebuiltContents !== coreGoogle;
        if (recoveredTrailingTurn) {
            const last = rebuiltContents.length - 1;
            rebuiltContents[last] = redactGoogleContents([rebuiltContents[last]!], resolvedCfg.ingestClean)[0]!;
        }
        if (isTitleGen) rebuiltContents = redactGoogleContents(rebuiltContents, resolvedCfg.ingestClean);

        // ONLY the static compress prompt joins the client's system text — the
        // system instruction is the prefix-cache anchor and must stay
        // byte-stable across turns. The per-turn nudge is appended to the
        // trailing user content below so changing nudges never bust system cache.
        const sysParts: string[] = [];
        if (googleClientSystem) sysParts.push(googleClientSystem);
        // Same triple-wrap as every other wire (anthropic/responses/openai) and
        // as the folded re-request view (below): the notes are byte-stable
        // constants, so the system anchor stays identical across normal turns
        // and round-2 re-requests — skipping them here would fork the prefix
        // at every fold and collapse the upstream cache hit.
        const bootTs = coreMessageTimestamps(core);
        let acpStandingPushed = false;
        if (laneDecisions.compressSurfaceOn) { sysParts.push(withProjectAttribution(withMcpDialectNote(withMarkerIntegrityNote(withSummaryBudgetNote(buildCompressSystemPrompt(prompts, messageTimestampSections(surface?.promptSections, "function", bootTs))), visibilityMarkers), laneDecisions.mcpDialect))); acpStandingPushed = true; }
        else if (!isTitleGen && renderStrategy !== "none") {
            const tagsOnly = buildAcpTagsOnlyPrompt("function", prompts, messageTimestampSections(surface?.promptSections, "function", bootTs));
            if (tagsOnly) { sysParts.push(tagsOnly); acpStandingPushed = true; }
        }
        // #4305: standing generation-boundary note — rides the ACP standing block,
        // byte-stable once detected; never on a view that carries no ACP surface.
        if (acpStandingPushed && detectGenerationBoundary(session, processedMessages, log)) sysParts.push(GENERATION_BOUNDARY_NOTE);
        if (absorbActive) sysParts.push(buildAbsorbSystemPrompt(absorbToolName(loopConfig)));
        googleOutboundSystem = sysParts.join("\n\n");
        // Untouched when nothing was added beyond the client's own text: the
        // original `systemInstruction` object then rides through byte-identical
        // instead of being re-serialized into a new shape.
        const extraSystemParts = sysParts.slice(googleClientSystem ? 1 : 0);
        if (extraSystemParts.length > 0) {
            googleSystemParts = sysParts.slice();
            systemInstruction = { parts: sysParts.map((text) => ({ text })) };
        } else {
            const parsedSys = parsed.systemInstruction as { parts?: Array<{ text?: unknown }> } | undefined;
            if (Array.isArray(parsedSys?.parts) && parsedSys.parts.length > 0 && parsedSys.parts.every((p) => typeof p?.text === "string")) {
                googleSystemParts = parsedSys.parts.map((p) => p.text as string);
            } else {
                googleSystemParts = undefined;
            }
            systemInstruction = parsed.systemInstruction;
        }
        if (injectTools) {
            toolsOut = injectGoogleTool(parsed.tools, [...(absorbActive ? [absorbTools.google] : []), ...(ccrEnabled(session) ? [retrieveToolsFor(retrieveToolName(session)).google] : []), ...(imageRescaleToolArmed(session) ? [READ_ORIGINAL_IMAGE_TOOL_GOOGLE] : [])], surface?.toolPrompts, ccrEnabled(session));
        }
        const appendSanctionedTail = (text: string): void => {
            sanctionedTailTexts.push(text);
            rebuiltContents = appendGoogleNudge(rebuiltContents, text, model);
        };
        if (sysNotes.length > 0) {
            appendSanctionedTail(sysNotes.join("\n\n---\n\n"));
        }
        if (!isTitleGen) {
            pruneExpiredRetrievals(session);
            const tailAnchorId = findGoogleNudgeAnchorId(egressMessages);
            const appendHistory = (id: string, note: PendingNudgeLatch | undefined) => {
                if (!note) return;
                appendSanctionedTail(note.text);
                pendingTailLatches.push(note);
                attachedTailMessages.push({ id, role: "user", contentType: "text", text: note.text });
            };
            if (mainAgentTurn) appendHistory("acp_tail_checkpoint", checkpointTail(session, tailAnchorId, upstreamOrigin));
            const pending = snapshotPendingRetrievals(session);
            const shouldRedactTail =
                resolvedCfg.compressAudit?.redactSecrets === true ||
                resolvedCfg.ingestClean?.redactSecrets === true;
            let hasAnyInlineMedia = false;
            let tailBatchOrder = 0;
            if (pending.length > 0) {
                attachedRetrievals = pending;
                hasAnyInlineMedia = pending.some((item) => {
                    const inj = item.injection as BiliMessage;
                    const img = typeof inj.imageBase64 === "string" && inj.imageBase64.length > 0;
                    const rawImg =
                        Array.isArray(inj.rawGoogleParts) &&
                        inj.rawGoogleParts.some(
                            (p) =>
                                p !== null &&
                                typeof p === "object" &&
                                ((p as Record<string, unknown>).inlineData !== undefined ||
                                    (p as Record<string, unknown>).inline_data !== undefined),
                        );
                    return img || rawImg;
                });
                let bufferedTexts: string[] = [];
                let bufferedSingleToolName: string | undefined;
                let bufferedCount = 0;
                let mergedMsgIdx = 0;
                const flushBufferedTexts = (): void => {
                    if (bufferedTexts.length === 0) return;
                    const mergedText = bufferedTexts.join("\n\n");
                    const singleToolName = bufferedCount === 1 ? bufferedSingleToolName : undefined;
                    bufferedTexts = [];
                    bufferedSingleToolName = undefined;
                    bufferedCount = 0;
                    const alreadyLatchedText =
                        tailAnchorId !== undefined &&
                        hasLatchedTailAt(session.metadata, tailAnchorId, mergedText);
                    if (!alreadyLatchedText) {
                        appendSanctionedTail(mergedText);
                        if (tailAnchorId) {
                            pendingTailLatches.push({
                                anchorId: tailAnchorId,
                                text: mergedText,
                                ...(hasAnyInlineMedia ? { batchOrder: tailBatchOrder++ } : {}),
                            });
                        }
                        attachedTailMessages.push({
                            id: `acp_tail_ret_${mergedMsgIdx++}`,
                            role: "user",
                            contentType: "text",
                            text: mergedText,
                            ...(singleToolName ? { toolName: singleToolName } : {}),
                        });
                    }
                };
                for (let idx = 0; idx < pending.length; idx++) {
                    const item = pending[idx]!;
                    const inj = item.injection as BiliMessage;
                    const rawText = typeof inj.text === "string" ? inj.text : "";
                    const text = shouldRedactTail && rawText.length > 0 ? redactSecretsInText(rawText).text : rawText;
                    const imgData = typeof inj.imageBase64 === "string" && inj.imageBase64.length > 0 ? inj.imageBase64 : undefined;
                    const hasInlineMedia =
                        imgData !== undefined ||
                        (Array.isArray(inj.rawGoogleParts) &&
                            inj.rawGoogleParts.some(
                                (p) =>
                                    p !== null &&
                                    typeof p === "object" &&
                                    ((p as Record<string, unknown>).inlineData !== undefined ||
                                        (p as Record<string, unknown>).inline_data !== undefined),
                            ));
                    if (!hasInlineMedia && text.length > 0) {
                        if (bufferedCount === 0 && typeof inj.toolName === "string" && inj.toolName.length > 0) {
                            bufferedSingleToolName = inj.toolName;
                        }
                        bufferedTexts.push(text);
                        bufferedCount++;
                        continue;
                    }
                    flushBufferedTexts();
                    const alreadyLatchedMedia =
                        imgData !== undefined &&
                        tailAnchorId !== undefined &&
                        hasLatchedMediaTailAt(session.transient, tailAnchorId, text, imgData);
                    const alreadyLatchedText =
                        !hasInlineMedia &&
                        text.length > 0 &&
                        tailAnchorId !== undefined &&
                        hasLatchedTailAt(session.metadata, tailAnchorId, text);
                    if (text.length > 0 && !alreadyLatchedText && !alreadyLatchedMedia) {
                        appendSanctionedTail(text);
                        if (!hasInlineMedia && tailAnchorId) {
                            pendingTailLatches.push({
                                anchorId: tailAnchorId,
                                text,
                                ...(hasAnyInlineMedia ? { batchOrder: tailBatchOrder++ } : {}),
                            });
                        }
                    }
                    if (imgData !== undefined && !alreadyLatchedMedia) {
                        const imgPart = {
                            inlineData: {
                                mimeType: inj.imageMediaType ?? "image/png",
                                data: imgData,
                            },
                        };
                        const last = rebuiltContents[rebuiltContents.length - 1];
                        if (last && (last.role ?? "user") !== "model") {
                            const parts = Array.isArray(last.parts) ? last.parts : [];
                            rebuiltContents = [
                                ...rebuiltContents.slice(0, -1),
                                { ...last, parts: normalizeGoogleUserPartOrder([...parts, imgPart], { model }) },
                            ];
                        } else {
                            rebuiltContents = [...rebuiltContents, { role: "user", parts: [imgPart] }];
                        }
                        if (tailAnchorId) {
                            pendingMediaTailLatches.push({
                                anchorId: tailAnchorId,
                                text,
                                imageBase64: imgData,
                                imageMediaType: inj.imageMediaType ?? "image/png",
                                ...(hasAnyInlineMedia ? { batchOrder: tailBatchOrder++ } : {}),
                            });
                        }
                    }
                    if ((text.length > 0 && !alreadyLatchedText && !alreadyLatchedMedia) || (imgData !== undefined && !alreadyLatchedMedia)) {
                        attachedTailMessages.push({
                            id: `acp_tail_ret_${mergedMsgIdx++}`,
                            role: "user",
                            contentType: "text",
                            text,
                            ...(typeof inj.toolName === "string" && inj.toolName.length > 0
                                ? { toolName: inj.toolName }
                                : {}),
                            ...(imgData !== undefined && !alreadyLatchedMedia
                                ? {
                                      imageBase64: imgData,
                                      imageMediaType: inj.imageMediaType ?? "image/png",
                                  }
                                : {}),
                        });
                    }
                }
                flushBufferedTexts();
                const proxyCount = pending.filter((p) => p.deferredProxy === true).length;
                const retCount = pending.length - proxyCount;
                const tag = retCount > 0 ? "ccr" : "acp";
                const desc = retCount > 0 && proxyCount > 0 ? `${retCount} deferred retrieval(s) + ${proxyCount} deferred proxy tool result(s)` : proxyCount > 0 ? `${proxyCount} deferred proxy tool result(s)` : `${retCount} deferred retrieval(s)`;
                log("info", `[${sessionId}] [${tag}] attached ${desc} to trailing user turn`);
            }
            const dropNotes = snapshotRetrievalNotes(session);
            const rawRenderedNotes = renderRetrievalNotes(dropNotes);
            const renderedNotes =
                rawRenderedNotes && shouldRedactTail ? redactSecretsInText(rawRenderedNotes).text : rawRenderedNotes;
            if (renderedNotes) {
                attachedRetrievalNoteIds = dropNotes.map((n) => n.id);
                const alreadyLatchedNote =
                    tailAnchorId !== undefined &&
                    hasLatchedTailAt(session.metadata, tailAnchorId, renderedNotes);
                if (!alreadyLatchedNote) {
                    appendSanctionedTail(renderedNotes);
                    if (tailAnchorId) {
                        pendingTailLatches.push({
                            anchorId: tailAnchorId,
                            text: renderedNotes,
                            ...(hasAnyInlineMedia ? { batchOrder: tailBatchOrder++ } : {}),
                        });
                    }
                    attachedTailMessages.push({
                        id: "acp_tail_drop_notes",
                        role: "user",
                        contentType: "text",
                        text: renderedNotes,
                    });
                }
            }
            if (internalRebuild !== true && laneDecisions.compressSurfaceOn) {
                const foldSig = compressFoldSignature(session.state);
                const committedPruneIds = new Set(
                    Object.keys((session.metadata.batchPrune as { committed?: Record<string, unknown> } | undefined)?.committed ?? {}),
                );
                const reread = analyzeCrossFoldRereads({
                    originalMessages: originalMessages as BiliMessage[],
                    blocks: session.state.blocks,
                    foldSig,
                    prevStats: readCrossFoldRereadStats(session.metadata),
                    ...(committedPruneIds.size > 0 ? { prunedMessageIds: committedPruneIds } : {}),
                });
                if (reread && reread.liveHitCount > 0) {
                    if (writeCrossFoldRereadStats(session.metadata, reread.nextStats)) {
                        markDirty(session);
                    }
                    let advisoryInjected = false;
                    if (reread.shouldInjectAdvisory && reread.advisoryText && tailAnchorId) {
                        const alreadyLatchedAdvisory = hasLatchedTailAt(
                            session.metadata,
                            tailAnchorId,
                            reread.advisoryText,
                        );
                        if (!alreadyLatchedAdvisory && canLatchTail(session.metadata, tailAnchorId, reread.advisoryText)) {
                            appendSanctionedTail(reread.advisoryText);
                            pendingTailLatches.push({
                                anchorId: tailAnchorId,
                                text: reread.advisoryText,
                                ...(hasAnyInlineMedia ? { batchOrder: tailBatchOrder++ } : {}),
                            });
                            attachedTailMessages.push({
                                id: "acp_tail_reread_guard",
                                role: "user",
                                contentType: "text",
                                text: reread.advisoryText,
                            });
                            advisoryInjected = true;
                        }
                    }
                    if (reread.newHitsDelta > 0 || advisoryInjected) {
                        log(
                            "info",
                            `[${sessionId}] [reread-guard] ${reread.liveHitCount} unmodified cross-fold file re-read(s) (${reread.distinctPaths.length} file(s), ~${reread.liveEstTokens} tok, blocks=${reread.blockIds.join(",")}; sample=${reread.sampleDisplayPaths.join(", ")})${advisoryInjected ? " — injected soft advisory" : ""}`,
                        );
                    }
                }
            }
            if (recallOrigin && !internalRebuild && !preTurnRewriteHandled && !recoveredTrailingTurn && !willInjectNudge &&
                !pending.length && !dropNotes.length && !sanctionedTailTexts.length && !pendingMediaTailLatches.length) {
                appendHistory("acp_tail_recall", historicalTail(session, originalMessages, egressMessages, tailAnchorId, recallOrigin,
                    config.modelContextLimit * pressureExitPct - effectiveTokenCount, recallSample, foldBoundaryRecall));
            }
        }
        if (willInjectNudge && !nudgeSuppressedBySameTurnSnip && turn.nudge) {
            const deliverNudgeText = (finalText: string): void => {
                const anchorId = !isTitleGen ? findGoogleNudgeAnchorId(egressMessages) : undefined;
                if (anchorId && hasLatchedNudgeAt(session.metadata, anchorId, finalText)) {
                    // Already replayed verbatim onto this anchor (e.g. same-turn retry).
                    nudgeOutcome = "injected";
                    return;
                }
                appendSanctionedTail(finalText);
                nudgeOutcome = "injected";
                if (isKernelPressureNudge || snipYieldedThisTurn) {
                    pressureNudgeGateRollback = snapshotPressureNudgeGate(session);
                    stampPressureNudgeGate(
                        session,
                        pressureLevel,
                        effectiveTokenCount,
                        undefined,
                        snipYieldBypassedPressureGate || snipYieldedThisTurn ? { snipYieldGranted: true } : undefined,
                    );
                }
                if (anchorId) {
                    pendingNudgeLatch = {
                        anchorId,
                        text: finalText,
                        ...(isTrueEmergencyNudge ? { emergency: true } : isHighPressureNudge ? { highPressure: true } : {}),
                    };
                }
            };
            try {
                // Standing compress prompt is already in systemInstruction; use compact nudge defaults (surface.nudgeSections wins).
                const effectiveNudgeSections: NudgePromptSections | undefined =
                    laneDecisions.compressSurfaceOn && acpStandingPushed
                        ? { ...GOOGLE_SLIM_NUDGE_DEFAULTS, ...(surface?.nudgeSections ?? {}) }
                        : surface?.nudgeSections;
                const rendered = renderNudgeText(turn.nudge, prompts, effectiveNudgeSections, "google");
                if (rendered.text) {
                    const useCompactIntegrityAnchor = laneDecisions.compressSurfaceOn && acpStandingPushed;
                    const rescueWasAvailable = breakerRescueAvailable(session);
                    const framedNudge = withBreakerRescueSuffix(
                        session,
                        withMarkerIntegrityNote(
                            withFirstSightDrain(rendered.text, turn.nudge.reason, false),
                            visibilityMarkers,
                            useCompactIntegrityAnchor,
                        ),
                    );
                    if (rescueWasAvailable && !breakerRescueAvailable(session)) {
                        breakerRescueRollback = true;
                    }
                    deliverNudgeText(framedNudge);
                } else {
                    nudgeOutcome = "skipped";
                }
            } catch {
                nudgeOutcome = "skipped";
            }
            if (breakerRescueRollback && nudgeOutcome !== "injected" && rollbackBreakerRescued(session)) {
                breakerRescueRollback = false;
            }
            if (nudgeOutcome === "injected" && (snipYieldBypassedPressureGate || snipYieldedThisTurn)) {
                snipYieldGrantedThisTurn = true;
            }
        } else if ((emergencyPressureHeld || heldByLatchCap || heldByPressureCooldown || nudgeSuppressedBySameTurnSnip) && !deferredForSysPromptChange && !nudgeHeldAfterReject) {
            nudgeOutcome = "gated";
        }
        // If the kernel stamped lastNudgeShownTokens during processTurn but the
        // host never delivered the nudge to the main model (suppressed/skipped
        // or first-time model-decided veto), do not leave a stale pending-nudge
        // stamp that would falsely trigger ignoredGrowthBackoffMultiplier.
        if (turn.nudge?.shouldInject && nudgeOutcome !== "injected" && nudgeStampsBefore) {
            if (nudgeOutcome === "vetoed") {
                if (nudgeStampsBefore.shown === 0) {
                    session.state.nudge.lastPerMessageNudgeTokens = effectiveTokenCount;
                    restoreNudgeStamps(session, nudgeStampsBefore);
                }
            } else {
                restoreNudgeStamps(session, nudgeStampsBefore);
            }
        }
        if (assessment && session.state.lastPassIds === turn.state.lastPassIds) {
            recordAdaptiveAssessment(session.metadata, assessment);
            markDirty(session);
        }
    } catch {
        if (breakerRescueRollback && rollbackBreakerRescued(session)) breakerRescueRollback = false;
        if (bpRollback && rollbackBatchPruneSnapshot(session, bpRollback)) markDirty(session);
        log("warn", `[${sessionId}] kernel transform failed, using fallback with configured tool redaction`);
        rebuiltContents = fallbackGoogleContents(Array.isArray(parsed.contents) ? parsed.contents : [],
            (config as ResolvedKernelConfig).ingestClean, ingressOnFailure);
        toolsOut = parsed.tools;
        systemInstruction = parsed.systemInstruction;
        wireMessages = [];
        attachedRetrievals = attachedRetrievalNoteIds = undefined;
        pendingNudgeLatch = undefined;
        pendingTailLatches.length = pendingMediaTailLatches.length = attachedTailMessages.length = 0;
        processedMessages = [];
    }

    const rebuilt: GoogleRequestBody = { ...parsed, contents: rebuiltContents, tools: toolsOut, systemInstruction };
    if (!isTitleGen) stampPendingHotTailAnchor(session.transient ??= {}, { egressMessages: processedMessages, latchedTexts: sanctionedLatchedTexts, latchedMediaCount: sanctionedLatchedMediaFingerprints.length, tailTexts: sanctionedTailTexts, tailMediaCount: pendingMediaTailLatches.length, recoveredTrailingTurn, model: preparedModelNorm });
    const baseOutboundMsgs = wireMessages.length > 0 ? wireMessages : (processedMessages.length > 0 ? processedMessages : originalMessages);
    const outboundEstimateMessages: CoreMessage[] =
        sanctionedTailTexts.length > 0
            ? [
                  ...baseOutboundMsgs,
                  ...sanctionedTailTexts.map((text, i): CoreMessage => ({
                      id: `acp_est_tail_${i}`,
                      role: "user",
                      contentType: "text",
                      text,
                  })),
              ]
            : baseOutboundMsgs;
    const resolvedRouteCompress = resolveCompress(opts.routes, upstreamOrigin, model, opts.compress);
    const effectiveSeparateOutputBudget =
        separateOutputBudget ??
        (provenCompletionReserve(session.stats, normalizeUpstreamOrigin(upstreamOrigin), model) === 0 &&
            resolveOutputHeadroomCap(resolvedRouteCompress.outputHeadroomMaxPct) === 0);
    clampOutgoingOutput(rebuilt as Record<string, unknown>, "generationConfig.maxOutputTokens", { systemText: googleClientSystem, tools: toolsOut, processedMessages: outboundEstimateMessages, lastInputTokens: session.stats.lastInputTokens, lastInputTokensSource: session.stats.lastInputTokensSource, nativeWindow, headroomWindow: config.modelContextLimit, imageTokens: imageReserveFor(session, "google", rebuilt, opts, upstreamOrigin, model), kFactor: currentCalibrationFactor(session.stats, session.metadata?.lastModel), kOrigin: session.stats.calibratedEstimateOrigin, origin: upstreamOrigin, ledgerFloorTokens: dshLedgerFloorTokens(session.metadata), knownOutputCeiling: resolveKnownOutputCeiling(req.headers, parsed as Record<string, unknown>, opts.routes, upstreamOrigin, opts.sessionHeader, model), separateOutputBudget: effectiveSeparateOutputBudget }, sessionId, log, (c) => { session.stats.lastOutputClamp = { ...c, at: Date.now() }; });
    // #532: title-gen side requests carry their own tiny system — skip them.
    if (!isTitleGen && googleOutboundSystem !== undefined) {
        session.metadata.systemPromptTokens = countSystemAndToolsTokens(googleOutboundSystem, toolsOut);
    }
    // #1933 F1 + #2407: billed-caliber denominator of the k̂ learning pair.
    // The Google lane was the only one of the four never recording it, so
    // Gemini-native routes could never learn the calibration factor and
    // stayed raw-estimate caliber forever. Mirrors the anthropic/openai/
    // responses lanes (same estimateCoreMessages caliber, projected thinking
    // mass included); title-gen side requests skip like the rows above.
    if (!isTitleGen) {
        session.stats.lastLocalTextEstimate = estimateCoreMessages(outboundEstimateMessages)
            + countSystemAndToolsTokens(googleOutboundSystem ?? "", toolsOut)
            + imageReserveFor(session, "google", rebuilt, opts, upstreamOrigin, model);
        if (upstreamOrigin) session.stats.lastLocalTextEstimateOrigin = upstreamOrigin;
    }
    // #3397 durability-before-render: rows durable NOW, before the model call.
    // #5874 P2-final: only arm durabilitySkip when this tick is actually going to markDirty;
    // otherwise the arm would sit across the async upstream request and skip a later abort-restore save.
    const willMarkDirty = !snapFlush || !snapFlush.ok || (session.revisionEpoch ?? 0) !== snapFlush.epoch;
    getStore().ingestRowsNow(session, { armSkip: willMarkDirty });
    if (willMarkDirty) markDirty(session);
    const ingressReceipt = isTitleGen ? undefined : projectedIngress(session.metadata, session.contentStore, processedMessages,
        processedMessages.length && !recoveredTrailingTurn && recallOrigin
            ? { ...recallSample, origin: recallOrigin, original: originalMessages } : undefined);
    return attachBatchPruneRollback({ body: JSON.stringify(rebuilt), parsedBody: rebuilt, session, processedMessages, ingressReceipt, originalMessages, judgeBaseline, protocol: "google", stream, compressInjected: injectTools, pluginMode, mcpDialectNote: laneDecisions.mcpDialect, nudge, nudgeOutcome, ...(snipYieldGrantedThisTurn ? { snipYieldGranted: true } : {}), nudgeStampsBefore: nudgeOutcome === "injected" ? nudgeStampsBefore : undefined, ...(sysPromptRollback ? { sysPromptRollback } : {}), ...(pressureNudgeGateRollback ? { pressureNudgeGateRollback } : {}), ...(breakerRescueRollback ? { breakerRescueRollback: true } : {}), prompts, surface, google: { system: googleClientSystem, model, ...(googleSystemParts ? { systemParts: googleSystemParts } : {}) }, systemNotes: sysNotes, ...(attachedRetrievals ? { attachedRetrievals } : {}), ...(attachedRetrievalNoteIds ? { attachedRetrievalNoteIds } : {}), ...(sanctionedRewrittenIds.length > 0 ? { sanctionedRewrittenIds } : {}), ...(sanctionedTailTexts.length > 0 ? { sanctionedTailTexts } : {}), ...(sanctionedLatchedTexts.length > 0 ? { sanctionedLatchedTexts } : {}), ...(sanctionedLatchedMediaFingerprints.length > 0 ? { sanctionedLatchedMediaFingerprints } : {}), ...(pendingNudgeLatch ? { pendingNudgeLatch } : {}), ...(pendingTailLatches.length > 0 ? { pendingTailLatches } : {}), ...(pendingMediaTailLatches.length > 0 ? { pendingMediaTailLatches } : {}), ...(attachedTailMessages.length > 0 ? { attachedTailMessages } : {}), renderTags: renderStrategy, ...(imageRescaleMs > 0 ? { imageRescaleMs } : {}) } as Prepared, bpRollback);
}

/** `POST /v1beta/models/<model>:countTokens` — the fold-prune twin of
 *  prepareCountTokens: the client measures the payload the proxy would
 *  actually forward. Gemini's endpoint reads `contents`/`systemInstruction`
 *  and answers `{totalTokens}`, so only the contents array is rewritten. */
export function prepareGoogleCountTokens(
    parsed: GoogleRequestBody,
    core: CompressionCore,
    config: Config,
    log: (level: string, msg: string) => void,
    session: Session,
    model?: string,
    mainAgent = true,
    reconcileMode?: ProxyOptions["compress"]["reconcile"],
    upstreamOrigin?: string,
    opts?: ProxyOptions,
): Prepared {
    const sessionId = session.id;
    const cfg = config as ResolvedKernelConfig;
    try {
        const declaredMax = parsed.generationConfig?.maxOutputTokens;
        const title = typeof declaredMax === "number" && declaredMax <= 200;
        const { ids, known, preview, rewrite } = previewGoogleIngress(
            session, googleToCore(parsed).msgs, title, parsed.contents.length, reconcileMode);
        const msgs = cfg.ingestClean?.enabled
            ? cleanGoogleIngress(ids.messages, preview, cfg.ingestClean, known).messages
            : ids.messages;
        const replay = replayGooglePrunes(msgs, preview, cfg, new Set(preview.incomingImageIndex?.keys()));
        // Preview includes placeholder substitution but discards the returned state.
        const projected = replay?.messages ?? msgs;
        const loop = ccrLoopConfig(session, config);
        const allow = mainAgent && !title && rewrite === "none";
        const images = allow && opts && loop.ccr?.compactCommands && cfg.adaptiveContext === "active"
            ? imageReserveFor(preview, "google", parsed, opts, upstreamOrigin, model) : 0;
        const turn = core.processTurn({ messages: projected, state: googleReplayState(preview, ids),
            config: allow ? countPreviews(loop, projected, known, preview, model, upstreamOrigin, images) : loop, tokenCount: usageGradeInputBaseline(preview),
            renderTags: knobRenderNone() ? "none" : "text-only", contentStore: contentStoreOf(preview), absorbViewMode: "inline-summary" });
        const stripped = stripKernelSummaries(turn.messages, turn.state);
        const contents = redactGoogleContents(coreToGoogle(stripped as BiliMessage[], { model }), cfg.ingestClean);
        const rebuilt: GoogleRequestBody = { ...parsed, contents };
        log("info", `[${sessionId}] countTokens pruned: ${msgs.length} → ${stripped.length} msgs`);
        return {
            body: JSON.stringify(rebuilt),
            session,
            processedMessages: [],
            originalMessages: msgs,
            protocol: "google",
            stream: false,
            compressInjected: false,
            countTokensProbe: true,
        };
    } catch {
        log("warn", `[${sessionId}] countTokens prune failed, using fallback with configured tool redaction`);
        return {
            body: JSON.stringify({ ...parsed, contents: redactGoogleContents(parsed.contents, cfg.ingestClean) }),
            session,
            processedMessages: [],
            originalMessages: [],
            protocol: "google",
            stream: false,
            compressInjected: false,
            countTokensProbe: true,
        };
    }
}
