import type http from "node:http";
import { type CompressionCore, type Config, type CoreMessage, type PriceProfile, defaultPrompts } from "acp-kernel";
import { type BiliMessage, type GooglePart } from "acp-kernel/wire";
import { captureHandoffJson, type createHandoffReply } from "./handoff-response.js";
import { activeSanctionedRewriteIds } from "../invariant-judge.js";
import { absorbToolName, applyAbsorbView } from "../absorb.js";
import { capturedBilling } from "../cache-ledger.js";
import { settleAndWarnCacheCollapse } from "../cache-warn.js";
import { googleSavingsScale } from "./google-ingress.js";
import { resolveCompress, type ResolvedKernelConfig } from "../compress-settings.js";
import { applyLiveZoneIngestClean, normalizeIngestCleanLedger } from "../ingest-clean.js";
import { applyBatchPrunePass, normalizeBatchPruneLedger, replayBatchPruneCommitted } from "../batch-prune.js";
import { findFoldFreeRewriteFromIndex } from "../batch-prune-policy.js";
import { buildAbsorbSystemPrompt, buildCompressSystemPrompt, coreMessageTimestamps, messageTimestampSections, withMarkerIntegrityNote, withMcpDialectNote, withProjectAttribution, withSummaryBudgetNote } from "../compress-tool.js";
import { detectGenerationBoundary, GENERATION_BOUNDARY_NOTE } from "../generation-boundary.js";
import { type ProxyOptions } from "../config.js";
import { acknowledgesGoogleInput, confirmIngress, confirmReturns, type ReturnFeedback } from "../context-feedback.js";
import { base64ImageCost, upstreamHost } from "../image-tokens.js";
import { log as loggerLog } from "../logger.js";
import { createGoogleAdapter, pickAdapter, runCompressLoop, type LoopCtx } from "../loop/index.js";
import { containsToolCallXmlFragment } from "../loop/tag-echo-filter.js";
import { wrapStreamWithRunawayGuard } from "../runaway-guard.js";
import { diagnoseSuccessWithoutUsage, markDirty, ownedV1ContinuationReplay, releaseNudgeHold, withSessionLock } from "../session.js";
import { adoptContentStore, ccrEnabled, ccrLoopConfig, contentStoreOf, retrieveToolName } from "../ccr-store.js";
import { emitStreamError } from "../stream-error.js";
import { rewriteGoogleJsonResponseAsync } from "../stream-google.js";
import { v1UnwrapStream } from "../v1internal.js";
import { type RewriteCtx } from "../stream.js";
import type { SkippedProxyInfo } from "../upstream-fail.js";
import { usageOutputTotal, usageTotals } from "../util.js";
import { billOutputUsage } from "../billing.js";
import { buildForwardHeaders } from "./headers.js";
import { compressFoldSignature, pruneLatchedMediaTails, pruneLatchedNudges, pruneLatchedTails, replayLatchedNudgesToMessages } from "../nudge-latch.js";
import { googleHistoryLatches } from "./google-history.js";
import { findCrossFoldRereadMatches } from "../cross-fold-reread.js";
import { awaitDrain, dumpStreamToFile } from "./stream-io.js";
import type { resolveUpstream } from "./routing.js";
import { imageBillingFor, imageReserveFor, imageTokenCapFor } from "./image-budget.js";
import { effectiveTokenCount, stripKernelSummaries, usageGradeInputBaseline } from "./token-estimate.js";
import { type Prepared } from "./prepared.js";
import type { NudgeBookingTracker, V1EgressHelpers } from "./relay-egress.js";
import { extractModelFromBody } from "./relay-failure.js";
import { compactCommittedCompressLoopRecords, extractVisibleStreamTextForEchoCheck, NON_CLEAN_ERROR_GOOGLE_FINISH_REASONS, settleGoogleTurn } from "./relay-google-wire.js";

function createRewriteCtx(
    prepared: Prepared,
    core: CompressionCore,
    config: Config,
    opts: ProxyOptions,
    log: (level: string, msg: string) => void,
): { absorbViewMode: "drop-pair" | "inline-summary"; ctx: RewriteCtx } {
    const absorbViewMode = prepared.pluginMode ? "drop-pair" : "inline-summary";
    const ctx: RewriteCtx = {
        core,
        config,
        messages: prepared.originalMessages,
        feedbackMessages: prepared.processedMessages,
        session: prepared.session,
        log: (msg: string) => log(msg.startsWith("[warn:") ? "warn" : "info", `[${prepared.session.id}] ${msg}`),
        debug: opts.debug,
        lastNudge: prepared.nudge,
        absorbViewMode,
    };
    return { absorbViewMode, ctx };
}

interface RunStreamingCompressLoopInput {
    req: http.IncomingMessage;
    res: http.ServerResponse;
    opts: ProxyOptions;
    core: CompressionCore;
    config: Config;
    log: (level: string, msg: string) => void;
    route?: ReturnType<typeof resolveUpstream>;
    prepared: Prepared;
    wireBody: Buffer | string;
    headers: Record<string, string>;
    upstreamUrl: string;
    proxyUrl?: string;
    skippedProxy?: SkippedProxyInfo;
    targetOrigin?: string;
    throttleModel?: string;
    v1Active: boolean;
    v1Helpers: V1EgressHelpers;
    mySendSeq: number;
    reply?: ReturnType<typeof createHandoffReply>;
    responseBody: ReadableStream<Uint8Array>;
    clientAbort: AbortController;
    nudgeTracker: NudgeBookingTracker;
    finalizeAttachedRetrievals: (accepted?: boolean) => void;
    rollbackAttachedRetrievals: (reason: string) => void;
    clearUpstreamTimer: () => void;
    dumpRaw?: Promise<void>;
}

export async function runStreamingCompressLoop(input: RunStreamingCompressLoopInput): Promise<void> {
    const {
        req,
        res,
        opts,
        core,
        config,
        log,
        route,
        prepared,
        wireBody,
        headers,
        upstreamUrl,
        proxyUrl,
        skippedProxy,
        targetOrigin,
        throttleModel,
        v1Active,
        v1Helpers,
        mySendSeq,
        reply,
        clientAbort,
        nudgeTracker,
        finalizeAttachedRetrievals,
        rollbackAttachedRetrievals,
        clearUpstreamTimer,
        dumpRaw,
    } = input;
    const { absorbViewMode, ctx } = createRewriteCtx(prepared, core, config, opts, log);
    // #2346: intrinsic runaway-enumeration terminator for the streamed response —
    // aborts the upstream and ends the stream cleanly when one message degenerates
    // into an unbounded marker flood. Forwards every byte verbatim otherwise.
    // Master moved the #2347 dump tee ahead of the branch split (it reassigns
    // responseBody), so the guard wraps the post-tee body: the dump twin still
    // observes raw upstream bytes even when the guard aborts them.
    let runawayGuardTripped = false;
    const wrapRunawayGuard = (stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> =>
        wrapStreamWithRunawayGuard(stream, (v) => {
            runawayGuardTripped = true;
            log("error", `[${prepared.session.id}] output-side runaway guard tripped (${v.reason}; ${JSON.stringify(v.detail)}) — aborting upstream stream`);
            clientAbort.abort();
        });
    const guardedResponseBody = wrapRunawayGuard(input.responseBody);
    // P1.1: wrap the rewriter loops in try/catch. If a rewriter throws
    // (decompress/search edge case, JSON.parse failure, fetch abort),
    // emitStreamError sends a protocol-appropriate error + finish so the
    // client ends cleanly instead of seeing a bare truncated stream.
    try {
        const parsedReq = JSON.parse(typeof wireBody === "string" ? wireBody : wireBody.toString("utf8"));
        const reqHeaders = buildForwardHeaders(headers);
        const absorbBlock = config.absorb;
        const absorbActive = absorbBlock?.enabled === true && opts.compress.injectTool;
        const loopConfig = ccrLoopConfig(prepared.session, { ...config, absorb: absorbActive ? absorbBlock : undefined });
        const absorbSection = absorbActive
            ? buildAbsorbSystemPrompt(absorbToolName(loopConfig))
            : "";
        const loopBillingUpstream = route?.rewrittenUrl ?? (/^https?:\/\//i.test(req.url ?? "") ? req.url ?? undefined : opts.upstream);
        const resolvedLoopCompress = resolveCompress(
            opts.routes,
            loopBillingUpstream,
            prepared.google?.model ?? (parsedReq as { model?: string }).model ?? prepared.model,
            opts.compress,
        );
        const visibilityMarkers = resolvedLoopCompress.visibilityMarkers ?? true;
        const genBoundaryNote = detectGenerationBoundary(prepared.session, prepared.originalMessages, log) ? GENERATION_BOUNDARY_NOTE : "";
        const baseSystemPrompt = withProjectAttribution(withMcpDialectNote(withMarkerIntegrityNote(withSummaryBudgetNote(buildCompressSystemPrompt(prepared.prompts ?? defaultPrompts, messageTimestampSections(prepared.surface?.promptSections, "function", coreMessageTimestamps(core)))), visibilityMarkers), prepared.mcpDialectNote === true));
        const systemPrompt = baseSystemPrompt + (genBoundaryNote ? `\n\n${genBoundaryNote}` : "") + (absorbSection ? `\n\n${absorbSection}` : "");
        const activeAbsorbName = absorbActive ? absorbToolName(loopConfig) : undefined;
        const activeRetrieveName = ccrEnabled(prepared.session) ? retrieveToolName(prepared.session) : undefined;
        const adapter = prepared.protocol === "google"
            ? createGoogleAdapter(parsedReq, prepared.google?.system, activeAbsorbName, prepared.google?.model, prepared.systemNotes, prepared.google?.systemParts, activeRetrieveName)
            : pickAdapter(prepared.protocol, parsedReq, false, undefined, undefined, undefined, activeAbsorbName, prepared.google, prepared.systemNotes, opts.streamErrorShape, undefined, undefined, absorbActive);
        let foldCommittedInTurn = false;
        const foldSigBeforeTurn = compressFoldSignature(prepared.session.state);
        const loopSanctionedRewriteIds = new Set<string>(prepared.sanctionedRewrittenIds ?? []);
        const refreshFolded = async (current: CoreMessage[], refreshOpts?: { foldCommitted?: boolean }): Promise<CoreMessage[]> => {
            return withSessionLock(prepared.session, async () => {
                const absorbViewMode = prepared.pluginMode ? "drop-pair" : "inline-summary";
                const turn = core.processTurn({
                    messages: prepared.originalMessages,
                    state: prepared.session.state,
                    config: loopConfig,
                    tokenCount: usageGradeInputBaseline(prepared.session),
                    renderTags: prepared.renderTags ?? "text-only",
                    contentStore: contentStoreOf(prepared.session),
                    absorbViewMode,
                    // After an in-loop fold, usageGradeInputBaseline still holds
                    // the pre-fold high-water mark: replay frozen-prefix latches
                    // byte-identically but never mint new lossy truncations from
                    // the stale pre-fold reading.
                    ...(refreshOpts?.foldCommitted === true ? { deferNewEmergencyTruncate: true } : {}),
                });
                prepared.session.state = turn.state;
                adoptContentStore(prepared.session, turn.contentStore);
                const viewed = applyAbsorbView(turn.messages, turn.state, loopConfig, effectiveTokenCount(prepared.session, turn.messages).tokens, absorbViewMode);
                const attachedTailIds = new Set((prepared.attachedTailMessages ?? []).map((m) => m.id));
                const records = current.filter(
                    (m) =>
                        typeof m.id === "string" &&
                        (m.id.startsWith("acp_loop_") ||
                            (m.id.startsWith("acp_retrieved_") && !attachedTailIds.has(m.id))),
                );
                let finalRecords = records as BiliMessage[];
                let out = stripKernelSummaries(viewed as BiliMessage[], turn.state) as BiliMessage[];
                if (prepared.protocol === "google") {
                    const resolvedLoopCfg = loopConfig as ResolvedKernelConfig;
                    if (resolvedLoopCfg.ingestClean?.enabled === true && prepared.session.metadata.ingestClean) {
                        const cleanLedger = normalizeIngestCleanLedger(prepared.session.metadata.ingestClean);
                        if (Object.keys(cleanLedger.cleanedById).length > 0 || (cleanLedger.redactedIds?.length ?? 0) > 0) {
                            out = applyLiveZoneIngestClean(out, {
                                config: resolvedLoopCfg.ingestClean,
                                ledger: cleanLedger,
                                alreadySentIds: new Set(out.map((m) => m.id)),
                            }).messages;
                        }
                    }
                    if (resolvedLoopCfg.batchPrune?.enabled === true) {
                        const bpLedger = normalizeBatchPruneLedger(prepared.session.metadata.batchPrune);
                        if (refreshOpts?.foldCommitted === true) {
                            // Piggyback pending lossless batch-prune candidates (dedup-read,
                            // purge-error-input, shed-old-media) onto the just-committed fold
                            // so they ride the single fold cache-break for free without double-
                            // advancing turnCounter within the same client turn.
                            const recoverableRefs = prepared.session.incomingImageIndex
                                ? new Set(prepared.session.incomingImageIndex.keys())
                                : new Set<string>();
                            const cachedPrefix =
                                usageGradeInputBaseline(prepared.session) ||
                                effectiveTokenCount(prepared.session, out).tokens;
                            const bpImageTarget = loopBillingUpstream ?? targetOrigin;
                            const bpImageBilling = imageBillingFor(opts, bpImageTarget);
                            const bpImageCap = imageTokenCapFor(opts, bpImageTarget);
                            const crossFoldRereads =
                                resolvedLoopCfg.batchPrune.dedupReads !== false &&
                                prepared.session.state.blocks.some((b) => b.active)
                                    ? findCrossFoldRereadMatches({
                                          originalMessages: prepared.originalMessages as BiliMessage[],
                                          blocks: prepared.session.state.blocks,
                                      })
                                    : undefined;
                            const foldFreeRewriteFromIndex = findFoldFreeRewriteFromIndex(out, prepared.session.stats.pendingFoldBlockIds);
                            const effectiveFoldJustCommitted = foldFreeRewriteFromIndex !== undefined;
                            const bpRes = applyBatchPrunePass(out, {
                                config: { ...resolvedLoopCfg.batchPrune, snipEnabled: false, idleColdMinutes: 0, idleColdUseCalibratedTtl: false },
                                ledger: bpLedger,
                                foldJustCommitted: effectiveFoldJustCommitted,
                                ...(foldFreeRewriteFromIndex !== undefined ? { freeRewriteFromIndex: foldFreeRewriteFromIndex } : {}),
                                advanceTurn: false,
                                cachedPrefixTokens: cachedPrefix,
                                savingsScale: googleSavingsScale(prepared.session, prepared.model ?? prepared.google?.model, targetOrigin),
                                priceProfile: prepared.session.metadata.cachePriceProfile as PriceProfile | undefined,
                                recoverableRefs,
                                refByRawId: prepared.session.state.messageRefs.byRaw,
                                nowMs: Date.now(),
                                contentStore: contentStoreOf(prepared.session),
                                retrieveToolName: retrieveToolName(prepared.session),
                                allowCcrArchive: ccrEnabled(prepared.session),
                                excludeTools: resolvedLoopCfg.ccr?.excludeTools,
                                protectedTools: resolvedLoopCfg.protectedTools,
                                protectedLatestTools: resolvedLoopCfg.protectedLatestTools,
                                ccrPreview: resolvedLoopCfg.ccr
                                    ? {
                                          maxHeadChars: resolvedLoopCfg.ccr.maxHeadChars,
                                          maxPreviewChars: resolvedLoopCfg.ccr.maxPreviewChars,
                                          maxPreviewLines: resolvedLoopCfg.ccr.maxPreviewLines,
                                      }
                                    : undefined,
                                ...(crossFoldRereads && crossFoldRereads.size > 0 ? { crossFoldRereads } : {}),
                                estimateImageTokens: (info) => base64ImageCost(info.base64, bpImageBilling, bpImageCap),
                            });
                            prepared.session.stats.pendingFoldPrune = false;
                            prepared.session.stats.pendingFoldBlockIds = undefined;
                            out = bpRes.messages;
                            for (const id of Object.keys(bpRes.ledger.committed)) {
                                if (id.length > 0) loopSanctionedRewriteIds.add(id);
                            }
                            if (bpRes.committedNow > 0 || prepared.session.metadata.batchPrune !== undefined) {
                                prepared.session.metadata.batchPrune = bpRes.ledger;
                            }
                            if (bpRes.contentStoreChanged && bpRes.contentStore) {
                                adoptContentStore(prepared.session, bpRes.contentStore);
                            }
                            if (bpRes.committedNow > 0 || bpRes.contentStoreChanged) {
                                markDirty(prepared.session);
                            }
                            if (bpRes.committedNow > 0) {
                                log("info", `[${prepared.session.id}] [batch-prune] committed ${bpRes.committedNow} item(s) (~${bpRes.committedSavingsTokens} tok, gate=${bpRes.gateReason}, in-loop), replayed ${bpRes.replayedCount}`);
                            }
                        } else if (Object.keys(bpLedger.committed).length > 0) {
                            out = replayBatchPruneCommitted(out, bpLedger, {
                                recoverableRefs: new Set(prepared.session.incomingImageIndex?.keys()),
                                refByRawId: prepared.session.state.messageRefs.byRaw,
                                contentStore: contentStoreOf(prepared.session),
                                retrieveToolName: retrieveToolName(prepared.session),
                                maxHeadChars: loopConfig.ccr?.maxHeadChars,
                            }).messages;
                        }
                    }
                    const foldActuallyCommitted =
                        refreshOpts?.foldCommitted === true &&
                        compressFoldSignature(prepared.session.state) !== foldSigBeforeTurn;
                    if (foldActuallyCommitted) {
                        foldCommittedInTurn = true;
                        nudgeTracker.settle(prepared);
                        prepared.pendingNudgeLatch = undefined;
                        const replay = ownedV1ContinuationReplay(prepared.session, mySendSeq);
                        if (replay) delete replay.pendingNudgeLatch;
                        const liveIds = new Set(out.map((m) => m.id));
                        if (prepared.pendingTailLatches) {
                            const survivingTails = prepared.pendingTailLatches.filter((e) => liveIds.has(e.anchorId));
                            prepared.pendingTailLatches = survivingTails.length > 0 ? survivingTails : undefined;
                            if (replay) {
                                if (survivingTails.length > 0) {
                                    replay.pendingTailLatches = survivingTails;
                                } else {
                                    delete replay.pendingTailLatches;
                                }
                            }
                        }
                        if (prepared.pendingMediaTailLatches) {
                            const survivingMediaTails = prepared.pendingMediaTailLatches.filter((e) => liveIds.has(e.anchorId));
                            prepared.pendingMediaTailLatches = survivingMediaTails.length > 0 ? survivingMediaTails : undefined;
                            if (replay) {
                                if (survivingMediaTails.length > 0) {
                                    replay.pendingMediaTailLatches = survivingMediaTails;
                                } else {
                                    delete replay.pendingMediaTailLatches;
                                }
                            }
                        }
                        pruneLatchedMediaTails(prepared.session.transient, liveIds);
                        if (
                            pruneLatchedNudges(prepared.session.metadata, liveIds) +
                                pruneLatchedTails(prepared.session.metadata, liveIds) >
                            0
                        ) {
                            markDirty(prepared.session);
                        }
                    }
                    if (foldActuallyCommitted) {
                        const compacted = compactCommittedCompressLoopRecords(finalRecords, {
                            model: prepared.google?.model ?? (parsedReq as { model?: string }).model ?? prepared.model,
                            isCompressTool: loopConfig.isCompressTool,
                        });
                        finalRecords = compacted.records;
                        if (compacted.compactedCalls > 0 || compacted.droppedReasoning > 0) {
                            log(
                                "info",
                                `[${prepared.session.id}] [acp-loop] compacted refreshFolded tail (${compacted.compactedCalls} compress call(s), ${compacted.droppedReasoning} reasoning part(s)) to keep ephemeral suffix under cache-page boundary`,
                            );
                        }
                    }
                    const loopLatched = googleHistoryLatches(prepared.session, prepared.originalMessages, targetOrigin, prepared.sanctionedLatchedTexts ?? []);
                    if (loopLatched.length > 0) {
                        out = replayLatchedNudgesToMessages(out, loopLatched).messages as BiliMessage[];
                    }
                }
                // Preserve ephemeral Round-1 tail injections (deferred retrievals +
                // corrective notes) and any non-folded Round-1 pending nudge in exact
                // Round-1 order right before in-loop records so Round 2 stays byte-aligned.
                const liveOutIds = new Set(out.map((m) => m.id));
                const pendingNudgeTail: BiliMessage[] =
                    prepared.protocol === "google" &&
                    !foldCommittedInTurn &&
                    prepared.pendingNudgeLatch &&
                    liveOutIds.has(prepared.pendingNudgeLatch.anchorId)
                        ? [{ id: "acp_latched_nudge_pending", role: "user", contentType: "text", text: prepared.pendingNudgeLatch.text }]
                        : [];
                out = [
                    ...out,
                    ...(prepared.attachedTailMessages ?? []),
                    ...pendingNudgeTail,
                    ...finalRecords,
                ];
                return prepared.dropReasoning ? prepared.dropReasoning(out) : out;
            });
        };
        const loopDumpDir = opts.dumpSse;
        let baseLoopMessages = prepared.processedMessages.length > 0 ? prepared.processedMessages : prepared.originalMessages;
        let pendingInitNudgeTail: BiliMessage[] = [];
        if (prepared.protocol === "google") {
            const initLatched = googleHistoryLatches(prepared.session, prepared.originalMessages, targetOrigin, prepared.sanctionedLatchedTexts ?? []);
            if (initLatched.length > 0) {
                baseLoopMessages = replayLatchedNudgesToMessages(baseLoopMessages, initLatched).messages as BiliMessage[];
            }
            if (prepared.pendingNudgeLatch) {
                const alreadyPresent = baseLoopMessages.some((m) => m.id === "acp_latched_nudge_pending");
                if (!alreadyPresent) {
                    pendingInitNudgeTail = [{ id: "acp_latched_nudge_pending", role: "user", contentType: "text", text: prepared.pendingNudgeLatch.text }];
                }
            }
        }
        const missingTailMessages = (prepared.attachedTailMessages ?? []).filter(
            (tm) => !baseLoopMessages.some((m) => m.id === tm.id),
        );
        const loopMessages =
            missingTailMessages.length > 0 || pendingInitNudgeTail.length > 0
                ? [...baseLoopMessages, ...missingTailMessages, ...pendingInitNudgeTail]
                : baseLoopMessages;
        const sanctionedRewriteIds = (): ReadonlySet<string> | undefined => {
            const fromMeta = activeSanctionedRewriteIds(prepared.session.metadata);
            if (loopSanctionedRewriteIds.size === 0) return fromMeta;
            if (!fromMeta || fromMeta.size === 0) return loopSanctionedRewriteIds;
            return new Set([...fromMeta, ...loopSanctionedRewriteIds]);
        };
        const settleStreamTurn = (outcome: "clean" | "truncated", accepted = true): void => {
            finalizeAttachedRetrievals(accepted);
            const foldHappened = foldCommittedInTurn || compressFoldSignature(prepared.session.state) !== foldSigBeforeTurn;
            if (settleGoogleTurn(prepared, { sendSeq: mySendSeq, foldHappened, outcome })) {
                markDirty(prepared.session);
            }
        };
        const loopCtx: LoopCtx & Pick<RewriteCtx, "lastNudge"> = {
            core,
            config,
            messages: loopMessages,
            compressMessages: prepared.originalMessages,
            absorbViewMode,
            session: prepared.session,
            reply,
            log: ctx.log,
            lastNudge: prepared.nudge,
            proxyUrl,
            skippedProxy,
            upstreamOrigin: targetOrigin,
            protocol: prepared.protocol,
            textProtocol: false,
            debug: opts.debug,
            refreshFolded,
            ...(resolvedLoopCompress.deferInLoopFoldRefresh === true ? { deferInLoopFoldRefresh: true } : {}),
            ...(prepared.continuationReplay === true ? { continuationReplay: true } : {}),
            sanctionedRewriteIds,
            ingressReceipt: prepared.ingressReceipt,
            onReplacedInputAccepted: () => finalizeAttachedRetrievals(true),
            onTurnCleanComplete: (accepted) => {
                nudgeTracker.settle(prepared);
                settleStreamTurn("clean", accepted);
            },
            onTurnTruncatedComplete: () => settleStreamTurn("truncated"),
            onTurnDelivered: () => {
                nudgeTracker.settle(prepared);
                settleStreamTurn("truncated");
            },
            onTurnAbortedOrFailed: () => {
                nudgeTracker.rollback(prepared);
                rollbackAttachedRetrievals(clientAbort.signal.aborted ? "client aborted stream" : "upstream stream truncated");
            },
            visibilityMarkers,
            dumpSse: loopDumpDir ? (name, stream) => dumpStreamToFile(stream, loopDumpDir, name) : undefined,
            imageLearn: { host: upstreamHost(loopBillingUpstream), fp: `${imageBillingFor(opts, loopBillingUpstream)}:${imageTokenCapFor(opts, loopBillingUpstream)}` },
            imageTokensFor: (body) => imageReserveFor(prepared.session, prepared.protocol, body, opts, loopBillingUpstream),
        };
        const loop = runCompressLoop(
            guardedResponseBody,
            loopCtx,
            parsedReq,
            {
                url: upstreamUrl,
                headers: reqHeaders,
                model: throttleModel,
                wireTransform: v1Helpers.wireTransform,
                responseStreamTransform: v1Active ? (stream) => v1UnwrapStream(stream, v1Helpers.observeResponse) : undefined,
                wrapRunawayGuard,
                ...(mySendSeq > 0 ? { sendSeq: mySendSeq } : {}),
            },
            adapter,
            systemPrompt,
            clientAbort.signal,
        );
        let acpTagWarned = false;
        let protocolFragmentWarned = false;
        for await (const chunk of loop) {
            if (res.destroyed || res.writableEnded) break;
            {
                const visible = extractVisibleStreamTextForEchoCheck(chunk.toString("utf8"), prepared.protocol);
                if (!acpTagWarned && (visible.includes("\x3cacp ") || visible.includes("\x3c/acp"))) {
                    acpTagWarned = true;
                    log("warn", `[${prepared.session.id}] [tag-echo] detected: ${prepared.protocol} response stream contains \x3cacp tag`);
                } else if (!protocolFragmentWarned && containsToolCallXmlFragment(visible)) {
                    protocolFragmentWarned = true;
                    log("warn", `[${prepared.session.id}] [tag-echo] detected: ${prepared.protocol} response stream contains tool-call XML fragment (left untouched)`);
                }
            }
            res.write(chunk);
            if (res.writableNeedDrain) {
                await awaitDrain(res);
            }
            if (res.destroyed || res.writableEnded) break;
        }
        res.end();
    } catch (e) {
        nudgeTracker.rollback(prepared);
        rollbackAttachedRetrievals(clientAbort.signal.aborted ? "client aborted stream" : "upstream stream error");
        if (clientAbort.signal.aborted && !runawayGuardTripped) {
            log("info", `[${prepared.session.id}] client disconnected during streaming compress loop — ending cleanly`);
            if (!res.writableEnded && !res.destroyed) res.end();
        } else {
            emitStreamError(res, prepared.protocol, (e as Error)?.message ?? String(e), (m) => log("error", `[${prepared.session.id}] ${m}`), opts.streamErrorShape);
        }
    } finally {
        rollbackAttachedRetrievals(clientAbort.signal.aborted ? "client aborted stream" : "upstream stream incomplete");
        clearUpstreamTimer();
        if (dumpRaw) await dumpRaw;
        // #411: persist the final snapshot on every exit (see the
        // non-streaming twin below) — state may have mutated during
        // streaming (compress created a block, decompress deactivated one).
        markDirty(prepared.session);
    }
}

interface HandleNonStreamingRewriteInput {
    res: http.ServerResponse;
    opts: ProxyOptions;
    core: CompressionCore;
    config: Config;
    log: (level: string, msg: string) => void;
    prepared: Prepared;
    wireBody: Buffer | string;
    foldEpochAtStart: number;
    mySendSeq: number;
    targetOrigin?: string;
    reply?: ReturnType<typeof createHandoffReply>;
    responseBody: ReadableStream<Uint8Array>;
    clientAbort: AbortController;
    nudgeTracker: NudgeBookingTracker;
    finalizeAttachedRetrievals: (accepted?: boolean) => void;
    rollbackAttachedRetrievals: (reason: string) => void;
    clearUpstreamTimer: () => void;
}

export async function handleNonStreamingRewrite(input: HandleNonStreamingRewriteInput): Promise<void> {
    const {
        res,
        opts,
        core,
        config,
        log,
        prepared,
        wireBody,
        foldEpochAtStart,
        mySendSeq,
        targetOrigin,
        reply,
        responseBody,
        clientAbort,
        nudgeTracker,
        finalizeAttachedRetrievals,
        rollbackAttachedRetrievals,
        clearUpstreamTimer,
    } = input;
    const { ctx } = createRewriteCtx(prepared, core, config, opts, log);
    // Wrap the whole non-streaming branch in try/finally so the upstream
    // timer is always cleared and the session is always persisted — even
    // when arrayBuffer() throws (idle-timeout abort, connection reset). Without
    // this, a thrown arrayBuffer() leaks the timeout and skips markDirty(),
    // losing the persistence of any block this turn's compress created.
    let nonStreamSettled = false;
    try {
        const epochMatchesAtNonStream = (prepared.session.transient?.foldEpoch ?? 0) === foldEpochAtStart;
        const foldNew = epochMatchesAtNonStream && prepared.session.stats.pendingFoldUsage === true;
        if (foldNew) prepared.session.stats.pendingFoldUsage = false;
        if (epochMatchesAtNonStream && prepared.session.stats.pendingFoldPrune === true) {
            prepared.session.stats.pendingFoldPrune = false;
            prepared.session.stats.pendingFoldBlockIds = undefined;
        }
        // #3280: read responseBody, not upstream — in v1 mode the Round-1
        // unwrap above replaced responseBody with a TransformStream that
        // LOCKS upstream.body, so upstream.arrayBuffer() threw "Body is
        // unusable" and every non-streaming CloudCode turn responded 200
        // with an empty body. Non-v1 traffic is unaffected: both pre-branch
        // body swaps (fake-completion, dumpSse tee) are stream-gated, so
        // responseBody === upstream.body there. When v1Active, responseBody
        // is already the unwrapped standard shape (usageMetadata visible to
        // the accounting below); res.end hands the bare JSON to the v1
        // framer, which re-wraps it for the client.
        let buf: Buffer;
        try {
            buf = responseBody ? Buffer.from(await new Response(responseBody).arrayBuffer()) : Buffer.alloc(0);
        } catch (readErr) {
            const err = readErr instanceof Error ? readErr : new Error(String(readErr));
            log("warn", `[${prepared.session.id}] non-stream upstream body read failed after headers: ${err.message}`);
            if (res.headersSent && !res.writableEnded && !res.destroyed) {
                if (typeof res.destroy === "function") res.destroy(err);
                else res.end();
                return;
            }
            throw err;
        }
        let text = Buffer.from(buf).toString("utf8");
        const pendingReturns: ReturnFeedback[] = [];
        try {
            let json = JSON.parse(text) as Record<string, unknown>;
            const rawUsage = json.usageMetadata ?? json.usage;
            const u = (rawUsage ?? {}) as Record<string, unknown>;
            const { total, cached, creation, context } = usageTotals(prepared.protocol, u);
            const out = usageOutputTotal(prepared.protocol, u);
            const reportedCached: number | null = typeof cached === "number" ? cached : null;
            const billed = typeof total === "number" ? total : 0;
            const thoughts =
                prepared.protocol === "google" &&
                typeof u.thoughtsTokenCount === "number" &&
                Number.isFinite(u.thoughtsTokenCount) &&
                u.thoughtsTokenCount > 0
                    ? u.thoughtsTokenCount
                    : 0;
            if (billed > 0 || reportedCached !== null) {
                const settleModel = typeof prepared.model === "string" && prepared.model !== "" ? prepared.model
                    : typeof prepared.google?.model === "string" && prepared.google.model !== "" ? prepared.google.model
                    : extractModelFromBody(wireBody);
                const settledCached = settleAndWarnCacheCollapse(prepared.session, { total: billed, reportedCached, output: out, protocol: prepared.protocol, upstream: targetOrigin, creation, model: settleModel, context });
                const hitPct = settledCached !== null && billed > 0 ? Math.round((100 * settledCached) / billed) : undefined;
                loggerLog("info", `[${prepared.session.id}] [acp-usage] input=${billed} ${hitPct === undefined ? "(no cache report)" : `cached=${settledCached} (cache hit ${hitPct}%)`}${foldNew ? " fold=new" : ""}${billed <= 0 ? " (zero-total: lastInputTokens kept)" : ""}`);
            } else {
                diagnoseSuccessWithoutUsage(prepared.session, "proxy-json");
                releaseNudgeHold(prepared.session);
            }
            if (typeof out === "number") {
                prepared.session.stats.outputTokens += out;
                billOutputUsage(prepared.session, out, capturedBilling(prepared.session));
            }
            if (thoughts > 0) {
                prepared.session.stats.thinkingTokens = (prepared.session.stats.thinkingTokens ?? 0) + thoughts;
            }
            let nonStreamValidCompletion = false;
            // The proxy-only rewrite replaces even malformed finishes with STOP.
            // Only the original candidate can establish a valid tool response.
            const candidates = Array.isArray(json.candidates) ? json.candidates : [];
            const first = candidates[0] as { finishReason?: unknown; error?: unknown; content?: { parts?: GooglePart[] } } | undefined;
            const readFinish = () => typeof first?.finishReason === "string" ? first.finishReason.toUpperCase() : "";
            const hasErrorPayload = json.error !== undefined || candidates.length === 0;
            const canReturn = prepared.protocol === "google" && !hasErrorPayload && first?.error === undefined &&
                acknowledgesGoogleInput(first?.finishReason);
            await withSessionLock(prepared.session, async () => {
                if (canReturn && !clientAbort.signal.aborted) confirmIngress(prepared.session.metadata, prepared.ingressReceipt);
                const foldSigBeforeNonStream = compressFoldSignature(prepared.session.state);
                await rewriteGoogleJsonResponseAsync(json, { ...ctx, upstreamOrigin: targetOrigin, model: prepared.model ?? prepared.google?.model }, clientAbort.signal, pendingReturns);
                if (prepared.protocol === "google" && !clientAbort.signal.aborted) {
                    const foldHappened = compressFoldSignature(prepared.session.state) !== foldSigBeforeNonStream;
                    const finishReason = readFinish();
                    const isErrorFinish = NON_CLEAN_ERROR_GOOGLE_FINISH_REASONS.has(finishReason);
                    const isMaxTokens = !hasErrorPayload && finishReason === "MAX_TOKENS";
                    const cleanJsonCompletion = !hasErrorPayload && !isMaxTokens && !isErrorFinish;
                    nonStreamValidCompletion = foldHappened || cleanJsonCompletion;
                    if (nonStreamValidCompletion || isMaxTokens) {
                        finalizeAttachedRetrievals(canReturn);
                        settleGoogleTurn(prepared, {
                            sendSeq: mySendSeq,
                            foldHappened,
                            outcome: cleanJsonCompletion ? "clean" : isMaxTokens ? "truncated" : "fold-only",
                        });
                    }
                } else if (!clientAbort.signal.aborted && (json as Record<string, unknown>).error === undefined) {
                    nonStreamValidCompletion = true;
                    finalizeAttachedRetrievals();
                }
            });
            captureHandoffJson(reply, prepared.protocol, json);
            reply?.save();
            if (!clientAbort.signal.aborted && nonStreamValidCompletion) {
                nonStreamSettled = true;
                nudgeTracker.settle(prepared);
            }
            // In this lane the appended note goes straight to the client. The
            // v1 framer forwards the end callback after writing the envelope.
            const note = pendingReturns.length && canReturn ? first?.content?.parts?.at(-1)?.text : undefined;
            const payload = JSON.stringify(json);
            if (typeof note === "string" && note.trim() && !clientAbort.signal.aborted && !res.destroyed && !res.writableEnded) {
                const { session } = prepared;
                res.end(payload, (err?: Error) => {
                    if (!err && res.writableFinished && !res.destroyed && !clientAbort.signal.aborted &&
                        confirmReturns(session.metadata, pendingReturns)) markDirty(session);
                });
            } else {
                res.end(payload);
            }
        } catch {
            pendingReturns.length = 0;
            res.end(text);
        }
    } finally {
        if (!nonStreamSettled) {
            nudgeTracker.rollback(prepared);
            rollbackAttachedRetrievals(
                clientAbort.signal.aborted
                    ? "client aborted non-stream request"
                    : "upstream non-stream incomplete/error response",
            );
        }
        clearUpstreamTimer();
        // #411: persist even when arrayBuffer() throws (client cancel /
        // connection reset) — the comment above promised this, but
        // markDirty sat outside the try and was skipped on the throw path.
        markDirty(prepared.session);
    }
}
