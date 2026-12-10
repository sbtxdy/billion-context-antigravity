import { createHandoffReply, captureHandoffJson } from "./handoff-response.js";
import { checkOutboundBody, OutboundBodyTooLargeError } from "../request-body-budget.js";
import { activeAbsorbedResultIds, activeBlockCoveredIds, activeCcrStoredRefs, activeSanctionedRewriteIds, maybeRunInvariantJudge } from "../invariant-judge.js";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { type CompressionCore, type Config, type CoreMessage, type PriceProfile, defaultCountTokens, defaultPrompts } from "acp-kernel";
import { type BiliMessage } from "acp-kernel/wire";
import { absorbToolName, applyAbsorbView } from "../absorb.js";
import { credentialFingerprint, generationParamFp, lastForwardedBody, noteCalibrationPair, noteClientAbort, noteForwardedBody, noteForwardedImageFacts, noteInboundMessages, noteOutboundContextEstimates, noteUpstreamErrorForTtl, recordNudgeInject, restoreOutboundContextEstimatesOnAbort, rollbackNudgeInject, settleNudgeInject, settleOverflowCalibration, settleUsageReport, snapshotOutboundContextEstimates, withCacheCapture, type OutboundEstimateSnapshot } from "../cache-ledger.js";
import { rollbackSystemPromptFingerprint } from "../fold-reconcile.js";
import { warnCacheCollapse } from "../cache-warn.js";
import { resolveCompress, type ResolvedKernelConfig } from "../compress-settings.js";
import { applyLiveZoneIngestClean, normalizeIngestCleanLedger } from "../ingest-clean.js";
import { applyBatchPrunePass, normalizeBatchPruneLedger, replayBatchPruneCommitted } from "../batch-prune.js";
import { buildAbsorbSystemPrompt, buildCompressSystemPrompt, messageTimestampSections, withMarkerIntegrityNote, withMcpDialectNote, withProjectAttribution, withSummaryBudgetNote } from "../compress-tool.js";
import { detectGenerationBoundary, GENERATION_BOUNDARY_NOTE } from "../generation-boundary.js";
import { type ProxyOptions } from "../config.js";
import { dumpRejectedBody } from "../error-dump.js";
import { fetchWithTimeout, fetchWithTransportRetry } from "../fetch-util.js";
import { base64ImageCost, countImagesInParsedBody, countImagesInRawBody, upstreamHost } from "../image-tokens.js";
import { log as loggerLog } from "../logger.js";
import { dumpReqAllowed as knobDumpReqAllowed, limitsMaxMessages, rawDumpDir as knobRawDumpDir } from "../knobs.js";
import { gcDumpDirIfConfigured } from "../state-gc.js";
import { getStore } from "../persist.js";
import { CREDENTIAL_HEADER_RE, maskHeaderForLog, maskHeadersForLog, maskHostPortForDisplay, maskUrlForLog } from "../log-mask.js";
import { createGoogleAdapter, pickAdapter, runCompressLoop, type LoopCtx } from "../loop/index.js";
import { containsToolCallXmlFragment, createTagEchoFilter, stripAcpTags } from "../loop/tag-echo-filter.js";
import { dumpsDir } from "../paths.js";
import { describeCoreTextDuplication, formatForwardFieldSizes, estimateCoreMessages, estimateCoreMessagesUpperBytes } from "../preflight.js";
import { wrapStreamWithRunawayGuard } from "../runaway-guard.js";
import { diagnoseSuccessWithoutUsage, markDirty, nextSendSeq, releaseNudgeHold, rejectNudge, restoreNudgeStamps, withSessionLock, type Session } from "../session.js";
import { adoptContentStore, ccrEnabled, ccrLoopConfig, commitRetrievalsWithRollback, contentStoreOf, dropRetrievals, retrieveToolName, rollbackCommittedRetrievals, type CommittedRetrievalRollback } from "../store.js";
import { emitStreamError } from "../stream-error.js";
import { rewriteGoogleJsonResponseAsync } from "../stream-google.js";
import { createSseFramer, finalizeSseLineEndings, normalizeSseLineEndings } from "../sse-util.js";
import { stripV1ContinuationTokens, v1UnwrapStream, wrapV1Internal, wrapV1ResponseJson, wrapV1SseFrame } from "../v1internal.js";
import { rollbackBreakerRescued, type RewriteCtx } from "../stream.js";
import { safePrefix, safeSuffix, scrubLoneSurrogatesOnWire } from "../text-safe.js";
import { acquireUpstreamCircuitPermit, clearUpstreamAlertsForHost, noteCircuitFailFastLog, recordUpstreamAlert, recordUpstreamCircuitFailure, recordUpstreamCircuitSuccess, releaseUpstreamCircuitProbe, upstreamCircuitLastFailureKind, upstreamCircuitRetryAfterSeconds, upstreamCircuitSkippedProxy } from "../upstream-alerts.js";
import { describeUpstreamFailure, proxyDispatcher, recordUpstreamConnection } from "../upstream-proxy.js";
import { buildProxyFailureResponse, markExpectedFailFast, skippedProxySuffix, withUpstreamFailure, type UpstreamFailureKind } from "../upstream-fail.js";
import { applyEstimateCalibration, currentCalibrationFactor, inspectContextOverflow, isMarkerlessOverflowReject, MIN_ASSUMED_WINDOW_TOKENS, normalizeUpstreamOrigin, usageOutputTotal, usageTotals, type ContextOverflowInfo } from "../util.js";
import { billOutputUsage } from "../billing.js";
import { DUMP_PLAINTEXT_BANNER } from "../dump-banner.js";
import { estimateWireOverhead, outputBudgetField, readOutputBudget, restorePressureNudgeGate, writeOutputBudget } from "./budget.js";
import { buildForwardHeaders, connectionNamedHeaders, RESPONSE_ONLY_STRIP_HEADERS, safeSessionId, UPSTREAM_HOP_HEADERS } from "./headers.js";
import { bodyDumpEnabled, logDumpFailure } from "./observability.js";
import { rejectionDiagnosticSuffix } from "./rejection-diagnostics.js";
import { commitLatchedNudge, commitLatchedTail, commitLatchedMediaTail, compressFoldSignature, hasLatchedMediaTailAt, hasLatchedTailAt, MAX_LATCHED_MEDIA_TAIL_BYTES, MAX_LATCHED_MEDIA_TAILS, MAX_LATCHED_TAIL_CHARS, MAX_LATCHED_TAILS, pruneCoveredLatchedMediaTails, pruneCoveredLatchedNudges, pruneCoveredLatchedTails, pruneLatchedMediaTails, pruneLatchedNudges, pruneLatchedTails, readAllLatchedEntries, readLatchedMediaTails, readLatchedTails, replayLatchedNudgesToMessages } from "../nudge-latch.js";
import { commitCrossFoldRereadAdvisory, findCrossFoldRereadMatches, REREAD_GUARD_PREFIX } from "../cross-fold-reread.js";
import { awaitDrain, dumpStreamToFile, pipeThrough, readStreamToBuffer } from "./stream-io.js";
import { buildForwardTarget, googlePathKind, resolveUpstream } from "./routing.js";
import { imageBillingFor, imageReserveFor, imageTokenCapFor } from "./image-budget.js";
import { DOOMED_PROBE_ABSOLUTE_BYTES, DOOMED_PROBE_BYTES_PER_TOKEN, effectiveTokenCount, measuredBreakdownClause, measuredOutbound, outboundContextEstimates, outboundPayloadBreakdown, stripKernelSummaries, usageGradeInputBaseline } from "./token-estimate.js";
import { beginStreamKeepalive, registerRequestAbort } from "./request-liveness.js";
import { type Prepared } from "./prepared.js";

function throwOrDeliverPostHoldFailure(
    res: http.ServerResponse,
    prepared: Prepared | null,
    streamErrorShape: ProxyOptions["streamErrorShape"],
    err: unknown,
): void {
    if (!res.headersSent) throw err;
    if (res.writableEnded || res.destroyed) return;
    const msg = err instanceof Error ? err.message : String(err);
    if (prepared?.stream) {
        emitStreamError(res, prepared.protocol, msg, (m) => loggerLog("warn", m), streamErrorShape);
        return;
    }
    if (prepared && !prepared.stream) {
        const { body } = buildProxyFailureResponse(msg, err);
        try {
            res.end(body);
        } catch { /* client gone */ }
        return;
    }
    if (typeof res.destroy === "function") {
        res.destroy(err instanceof Error ? err : new Error(msg));
    } else {
        res.end();
    }
}

function extractModelFromBody(body: string | Buffer): string | undefined {
    try {
        const parsed = JSON.parse(typeof body === "string" ? body : body.toString("utf8")) as Record<string, unknown>;
        return typeof parsed.model === "string" && parsed.model !== "" ? parsed.model : undefined;
    } catch {
        return undefined;
    }
}

function settleGoogleTurnLatches(
    prepared: Prepared,
    opts: { foldHappened: boolean; commitTails: boolean; commitNudge: boolean },
): boolean {
    if (prepared.sidePassthrough || prepared.countTokensProbe) return false;
    if (!opts.foldHappened && !opts.commitTails && !opts.commitNudge) return false;
    const replay = prepared.session.transient?.v1ContinuationReplay;
    const coveredIds = opts.foldHappened ? activeBlockCoveredIds(prepared.session.state) : undefined;
    let mutated = false;
    if (opts.commitTails) {
        const latchNow = Date.now();
        const latchedTexts = new Set<string>();
        const latchedMediaKeys = new Set<string>();
        if (prepared.pendingTailLatches) {
            for (const entry of prepared.pendingTailLatches) {
                if (coveredIds?.has(entry.anchorId)) continue;
                if (commitLatchedTail(prepared.session.metadata, entry, latchNow)) {
                    mutated = true;
                    if (entry.text.startsWith(REREAD_GUARD_PREFIX)) {
                        commitCrossFoldRereadAdvisory(prepared.session.metadata);
                    }
                } else if (!hasLatchedTailAt(prepared.session.metadata, entry.anchorId, entry.text)) {
                    const curTails = readLatchedTails(prepared.session.metadata);
                    const curChars = curTails.reduce((sum, e) => sum + e.text.length, 0);
                    loggerLog(
                        "warn",
                        `[${prepared.session.id}] [nudge-latch] tail latch cap reached (${curTails.length}/${MAX_LATCHED_TAILS} entries, ${curChars}/${MAX_LATCHED_TAIL_CHARS} chars; skipped=${entry.text.length} chars on anchor=${entry.anchorId}) — unlatched tail may diverge on next turn`,
                    );
                }
                if (hasLatchedTailAt(prepared.session.metadata, entry.anchorId, entry.text)) {
                    latchedTexts.add(entry.text);
                }
            }
        }
        if (prepared.pendingMediaTailLatches) {
            const transient = prepared.session.transient ??= {};
            for (const entry of prepared.pendingMediaTailLatches) {
                if (coveredIds?.has(entry.anchorId)) continue;
                if (commitLatchedMediaTail(transient, entry, latchNow)) {
                    if (entry.text.startsWith(REREAD_GUARD_PREFIX)) {
                        commitCrossFoldRereadAdvisory(prepared.session.metadata);
                    }
                } else if (!hasLatchedMediaTailAt(transient, entry.anchorId, entry.text, entry.imageBase64)) {
                    const curMedia = readLatchedMediaTails(transient);
                    const curBytes = curMedia.reduce((sum, e) => sum + e.imageBase64.length, 0);
                    loggerLog(
                        "warn",
                        `[${prepared.session.id}] [nudge-latch] media tail latch cap reached (${curMedia.length}/${MAX_LATCHED_MEDIA_TAILS} entries, ${curBytes}/${MAX_LATCHED_MEDIA_TAIL_BYTES} bytes; skipped=${entry.imageBase64.length} bytes on anchor=${entry.anchorId}) — unlatched image tail may diverge on next turn`,
                    );
                }
                if (hasLatchedMediaTailAt(transient, entry.anchorId, entry.text, entry.imageBase64)) {
                    latchedMediaKeys.add(`${entry.text}\0${entry.imageBase64}`);
                }
            }
        }
        if (replay) {
            delete replay.pendingTailLatches;
            delete replay.pendingMediaTailLatches;
            if (replay.attachedTailMessages && (latchedTexts.size > 0 || latchedMediaKeys.size > 0)) {
                const remainingTails = replay.attachedTailMessages.filter((tm) => {
                    const msg = tm as BiliMessage;
                    const hasImgB64 = typeof msg.imageBase64 === "string" && msg.imageBase64.length > 0;
                    if (hasImgB64) {
                        return !latchedMediaKeys.has(`${msg.text ?? ""}\0${msg.imageBase64}`);
                    }
                    const hasInlineMedia = Array.isArray(msg.rawGoogleParts) && msg.rawGoogleParts.length > 0;
                    if (hasInlineMedia) return true;
                    return !(typeof msg.text === "string" && latchedTexts.has(msg.text));
                });
                if (remainingTails.length > 0) replay.attachedTailMessages = remainingTails;
                else delete replay.attachedTailMessages;
            }
        }
    }
    if (replay && (opts.foldHappened || opts.commitNudge)) {
        delete replay.pendingNudgeLatch;
    }
    if (opts.foldHappened) {
        pruneCoveredLatchedMediaTails(prepared.session.transient, coveredIds);
        if (
            pruneCoveredLatchedNudges(prepared.session.metadata, coveredIds) +
                pruneCoveredLatchedTails(prepared.session.metadata, coveredIds) >
            0
        ) {
            mutated = true;
        }
        return mutated;
    }
    if (opts.commitNudge && prepared.pendingNudgeLatch) {
        if (commitLatchedNudge(prepared.session.metadata, prepared.pendingNudgeLatch)) {
            mutated = true;
        }
    }
    return mutated;
}

/** Extract model-visible text from a streamed SSE chunk so tag-echo warning
 *  diagnostics ignore signed `thought: true` reasoning parts intentionally
 *  forwarded verbatim on the Google / v1internal wire (#1960). */
export function extractVisibleStreamTextForEchoCheck(rawChunk: string, protocol: string): string {
    if (protocol !== "google") return rawChunk;
    const partsOut: string[] = [];
    for (const rawLine of rawChunk.split("\n")) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        if (!trimmed.startsWith("data:")) {
            if (
                !trimmed.startsWith("event:") &&
                !trimmed.startsWith("id:") &&
                !trimmed.startsWith("retry:") &&
                !trimmed.startsWith(":")
            ) {
                partsOut.push(rawLine);
            }
            continue;
        }
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
            const parsed = JSON.parse(payload) as Record<string, unknown>;
            const inner =
                parsed &&
                typeof parsed === "object" &&
                !Array.isArray(parsed) &&
                parsed.response &&
                typeof parsed.response === "object" &&
                !Array.isArray(parsed.response)
                    ? (parsed.response as Record<string, unknown>)
                    : parsed;
            const candidates = inner && Array.isArray(inner.candidates) ? inner.candidates : null;
            if (!candidates) {
                partsOut.push(payload);
                continue;
            }
            for (const cand of candidates) {
                if (!cand || typeof cand !== "object") continue;
                const content = (cand as Record<string, unknown>).content;
                if (!content || typeof content !== "object") continue;
                const parts = (content as Record<string, unknown>).parts;
                if (!Array.isArray(parts)) continue;
                for (const p of parts) {
                    if (!p || typeof p !== "object") continue;
                    const part = p as Record<string, unknown>;
                    if (part.thought === true) continue;
                    if (typeof part.text === "string" && part.text.length > 0) {
                        partsOut.push(part.text);
                    }
                }
            }
        } catch {
            partsOut.push(payload);
        }
    }
    return partsOut.join("");
}

/** #460: strip echoed <acp> render tags from ordinary unsigned Google response text
 *  parts without touching thought parts or thoughtSignature-bearing parts (#6842).
 *  Handles both plain GenerateContentResponse and v1internal { response: ... } frames. */
function stripGoogleResponseObj(
    obj: Record<string, unknown>,
    filterText: (s: string) => string,
    flushTailText?: () => string,
): { changed: boolean; wrapped: boolean; tailBeforeFrame?: string } {
    const wrapped = Boolean(
        obj.response &&
        typeof obj.response === "object" &&
        !Array.isArray(obj.response) &&
        Array.isArray((obj.response as Record<string, unknown>).candidates),
    );
    const inner = wrapped ? (obj.response as Record<string, unknown>) : obj;
    const candidates = inner.candidates;
    if (!Array.isArray(candidates)) return { changed: false, wrapped };
    let changed = false;
    let hasFinishReason = false;
    let lastMutableTextPart: Record<string, unknown> | undefined;
    for (const cand of candidates) {
        if (cand && typeof cand === "object") {
            const fr = (cand as { finishReason?: unknown }).finishReason;
            if (typeof fr === "string" && fr.length > 0) hasFinishReason = true;
        }
        const parts = (cand as { content?: { parts?: unknown[] } })?.content?.parts;
        if (!Array.isArray(parts)) continue;
        for (const part of parts) {
            if (!part || typeof part !== "object") continue;
            const p = part as Record<string, unknown>;
            if (p.thought === true || p.thoughtSignature !== undefined || typeof p.text !== "string") continue;
            const next = filterText(p.text);
            lastMutableTextPart = p;
            if (next !== p.text) {
                p.text = next;
                changed = true;
            }
        }
    }
    let tailBeforeFrame: string | undefined;
    if (hasFinishReason && flushTailText) {
        // Flush any buffered fragment (e.g. a trailing "<") before the terminal
        // finishReason frame so no text frame is ever emitted after STOP.
        const rem = flushTailText();
        if (rem) {
            if (lastMutableTextPart) {
                lastMutableTextPart.text = String(lastMutableTextPart.text ?? "") + rem;
                changed = true;
            } else {
                tailBeforeFrame = rem;
            }
        }
    }
    return { changed, wrapped, tailBeforeFrame };
}

const NON_CLEAN_ERROR_GOOGLE_FINISH_REASONS = new Set([
    "ERROR",
    "MALFORMED_FUNCTION_CALL",
    "UNEXPECTED_TOOL_CALL",
    "FAILED",
    "INCOMPLETE",
]);

function inspectGooglePayloadCompletion(obj: Record<string, unknown>): {
    hasError: boolean;
    validFinish: boolean;
    maxTokens: boolean;
    errorFinish: boolean;
} {
    const wrapped = Boolean(obj.response && typeof obj.response === "object" && !Array.isArray(obj.response));
    const inner = wrapped ? (obj.response as Record<string, unknown>) : obj;
    const hasError = obj.error !== undefined || inner.error !== undefined;
    const candidates = Array.isArray(inner.candidates) ? inner.candidates : [];
    let validFinish = false;
    let maxTokens = false;
    let errorFinish = false;
    for (const cand of candidates) {
        if (!cand || typeof cand !== "object") continue;
        const fr = (cand as { finishReason?: unknown }).finishReason;
        if (typeof fr !== "string" || fr.length === 0) continue;
        const upper = fr.toUpperCase();
        if (upper === "MAX_TOKENS") maxTokens = true;
        else if (NON_CLEAN_ERROR_GOOGLE_FINISH_REASONS.has(upper)) errorFinish = true;
        else validFinish = true;
    }
    return { hasError, validFinish, maxTokens, errorFinish };
}

type GoogleStripOutcome = "clean" | "max_tokens" | "failed";

/** Lightweight #460 tag-echo stripper for non-rewriter Google turns (v1internal
 *  continuation legs, sidePassthrough, or injectTool=false). Leaves untouched frames
 *  byte-verbatim and never mutates session state or billing. */
async function pipeGoogleWithTagStrip(
    body: ReadableStream<Uint8Array>,
    res: http.ServerResponse,
    isStream: boolean,
    logFn: (msg: string) => void,
    opts?: { clientAborted?: () => boolean; streamErrorShape?: ProxyOptions["streamErrorShape"] },
): Promise<GoogleStripOutcome> {
    if (!isStream) {
        let raw: Buffer;
        try {
            raw = Buffer.from(await new Response(body).arrayBuffer());
        } catch (err) {
            if (!res.writableEnded && !res.destroyed) {
                if (opts?.clientAborted?.()) {
                    logFn("[stream] client disconnected during non-rewriter Google response");
                    res.end();
                } else {
                    logFn(`[stream-error] non-rewriter Google non-stream body read failed: ${(err as Error)?.message ?? String(err)}`);
                    res.destroy();
                }
            }
            return "failed";
        }
        const text = raw.toString("utf8");
        let outcome: GoogleStripOutcome = "failed";
        try {
            const parsed = JSON.parse(text) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                const rec = parsed as Record<string, unknown>;
                const status = inspectGooglePayloadCompletion(rec);
                const inner = rec.response && typeof rec.response === "object" && !Array.isArray(rec.response)
                    ? (rec.response as Record<string, unknown>)
                    : rec;
                const hasCandidates = Array.isArray(inner.candidates) && inner.candidates.length > 0;
                if (!status.hasError && hasCandidates && !status.errorFinish) {
                    outcome = status.maxTokens ? "max_tokens" : "clean";
                }
                const { changed } = stripGoogleResponseObj(rec, (s) => stripAcpTags(s));
                if (changed) {
                    logFn("[tag-echo] stripped echoed <acp> tag(s) from non-rewriter Google JSON response");
                    if (!res.writableEnded && !res.destroyed) res.end(JSON.stringify(parsed));
                    return outcome;
                }
            }
        } catch { /* non-JSON body — forward verbatim */ }
        if (!res.writableEnded && !res.destroyed) res.end(raw);
        return outcome;
    }
    let droppedCount = 0;
    const filter = createTagEchoFilter(() => { droppedCount++; });
    const reader = body.getReader();
    const decoder = new StringDecoder("utf8");
    let sawWrapped = false;
    let sawDone = false;
    let sawValidFinish = false;
    let sawMaxTokens = false;
    let sawErrorFinish = false;
    let sawError = false;
    const writeOut = async (chunk: string) => {
        if (!chunk || res.writableEnded || res.destroyed) return;
        if (!res.write(chunk)) await awaitDrain(res);
    };
    const writeTextFrame = async (rem: string) => {
        if (!rem) return;
        const inner = { candidates: [{ content: { role: "model", parts: [{ text: rem }] }, index: 0 }] };
        await writeOut(`data: ${JSON.stringify(sawWrapped ? { response: inner } : inner)}\n\n`);
    };
    const flushTail = async () => {
        const rem = filter.flush();
        if (!rem) return;
        await writeTextFrame(rem);
    };
    const processFrame = async (frame: string) => {
        const lines = frame.split("\n");
        const dataLines: string[] = [];
        for (const l of lines) {
            if (l.startsWith("data:")) dataLines.push(l.slice(5).trimStart());
        }
        if (dataLines.length === 0) {
            await writeOut(frame + "\n\n");
            return;
        }
        const payload = dataLines.join("\n").trim();
        if (payload === "[DONE]") {
            sawDone = true;
            await flushTail();
            await writeOut(frame + "\n\n");
            return;
        }
        try {
            const parsed = JSON.parse(payload) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                const rec = parsed as Record<string, unknown>;
                const status = inspectGooglePayloadCompletion(rec);
                if (status.hasError) sawError = true;
                if (status.errorFinish) sawErrorFinish = true;
                if (status.maxTokens) sawMaxTokens = true;
                if (status.validFinish) sawValidFinish = true;
                const { changed, wrapped, tailBeforeFrame } = stripGoogleResponseObj(
                    rec,
                    (s) => filter.push(s),
                    () => filter.flush(),
                );
                if (wrapped) sawWrapped = true;
                if (tailBeforeFrame) await writeTextFrame(tailBeforeFrame);
                if (changed) {
                    const otherLines = lines.filter((l) => !l.startsWith("data:"));
                    const prefix = otherLines.length > 0 ? otherLines.join("\n") + "\n" : "";
                    await writeOut(`${prefix}data: ${JSON.stringify(parsed)}\n\n`);
                    return;
                }
            }
        } catch { /* non-JSON SSE frame — pass verbatim */ }
        await writeOut(frame + "\n\n");
    };
    const framer = createSseFramer(false);
    let completed = false;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            for (const frame of framer.push(decoder.write(Buffer.from(value)))) {
                await processFrame(frame);
            }
        }
        for (const frame of framer.push(decoder.end())) {
            await processFrame(frame);
        }
        for (const frame of framer.finish()) {
            const clean = finalizeSseLineEndings(frame).replace(/\n+$/, "");
            if (clean.trim().length > 0) await processFrame(clean);
        }
        await flushTail();
        completed = true;
        if (sawError || sawErrorFinish) return "failed";
        if (sawMaxTokens) return "max_tokens";
        return sawValidFinish || sawDone ? "clean" : "failed";
    } catch (err) {
        if (!res.writableEnded && !res.destroyed) {
            if (opts?.clientAborted?.()) {
                logFn("[stream] client disconnected during non-rewriter Google stream");
                res.end();
            } else {
                emitStreamError(
                    res,
                    "google",
                    (err as Error)?.message ?? String(err),
                    (m) => logFn(`[stream-error] ${m}`),
                    opts?.streamErrorShape,
                );
                if (!res.writableEnded && !res.destroyed) res.destroy();
            }
        }
        return "failed";
    } finally {
        reader.releaseLock();
        if (droppedCount > 0) logFn(`[tag-echo] stripped ${droppedCount} echoed <acp> tag(s) from non-rewriter Google stream`);
        if (completed) {
            if (!res.writableEnded && !res.destroyed) res.end();
        } else if (!res.writableEnded && !res.destroyed) {
            res.destroy();
        }
    }
}

/** Retry the same input when the provider proved only its output reservation overflows. */
function capOverflowOutput(body: string | Buffer, info: ContextOverflowInfo): { body: string; cap: number } | null {
    const { window, requestedTotal: total, requestedMessages: input, requestedCompletion: output } = info;
    if (!info.isOverflow || typeof body !== "string" || window === undefined || input === undefined || output === undefined) return null;
    const cap = window - input;
    if (!Number.isSafeInteger(window) || !Number.isSafeInteger(input) || input <= 0 || cap <= 0 || cap >= output) return null;
    if (total !== input + output) return null;

    let parsed: Record<string, unknown>;
    try {
        parsed = JSON.parse(body) as Record<string, unknown>;
    } catch {
        return null;
    }
    const field = outputBudgetField(parsed);
    if (field === null || readOutputBudget(parsed, field) !== output) return null;
    const thinking = parsed.thinking as { budget_tokens?: unknown } | undefined;
    if (typeof thinking?.budget_tokens === "number" && cap <= thinking.budget_tokens) return null;
    writeOutputBudget(parsed, field, cap);
    return { body: JSON.stringify(parsed), cap };
}


// #3129: wrap every SSE data frame written to a v1internal client into the
// {"response":...} envelope. Buffers blank-line-delimited frames across write()
// calls, rewrites only `data:` payloads carrying a JSON object ([DONE]/empty/
// non-JSON and event:/comment keep-alive lines pass through), preserves the
// write() backpressure boolean on flush, and flushes a trailing partial frame
// on end(). Installs over res.write/res.end only for v1 responses.
export function installV1ResponseFramer(res: http.ServerResponse): void {
    let buf = "";
    const decoder = new StringDecoder("utf8");
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    const flushFrames = (): string => {
        let out = "";
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
            out += wrapV1SseFrame(buf.slice(0, idx)) + "\n\n";
            buf = buf.slice(idx + 2);
        }
        return out;
    };
    const decodeChunk = (c: unknown): string => {
        if (c == null) return "";
        if (typeof c === "string") return c;
        return decoder.write(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
    };
    const pickCb = (a?: unknown, b?: unknown): (() => void) | undefined => {
        if (typeof a === "function") return a as () => void;
        if (typeof b === "function") return b as () => void;
        return undefined;
    };
    // A trailing chunk with no blank-line terminator is either an unterminated
    // SSE frame (has a data: line) or a whole non-streaming JSON body — wrap
    // accordingly so neither leaks to the client un-enveloped.
    const wrapChunk = (s: string): string =>
        /(^|\n)\s*data:/.test(s) ? wrapV1SseFrame(s) : wrapV1ResponseJson(s);
    res.write = ((chunk?: unknown, a?: unknown, b?: unknown): boolean => {
        const cb = pickCb(a, b);
        if (chunk == null) {
            if (cb) setImmediate(cb);
            return true;
        }
        buf = normalizeSseLineEndings(buf + decodeChunk(chunk));
        const s = flushFrames();
        const anyRes = res as unknown as { __biliKeepaliveBoundary?: boolean };
        if (s.length > 0) {
            const ok = origWrite(s, cb);
            if (anyRes.__biliKeepaliveBoundary !== undefined) anyRes.__biliKeepaliveBoundary = buf.length === 0;
            return ok;
        }
        if (anyRes.__biliKeepaliveBoundary !== undefined) anyRes.__biliKeepaliveBoundary = buf.length === 0;
        if (cb) setImmediate(cb);
        return true;
    }) as typeof res.write;
    res.end = ((chunk?: unknown, a?: unknown, b?: unknown): http.ServerResponse => {
        const hasChunk = chunk != null && typeof chunk !== "function";
        const cb = typeof chunk === "function" ? (chunk as () => void) : pickCb(a, b);
        if (hasChunk) buf += decodeChunk(chunk);
        buf += decoder.end();
        buf = finalizeSseLineEndings(buf);
        const s = flushFrames();
        if (s.length > 0) origWrite(s);
        if (buf.trim().length > 0) {
            origWrite(wrapChunk(buf));
            buf = "";
        }
        return origEnd(cb);
    }) as typeof res.end;
}

/** #604/#1839: record an upstream failure that will never report usage
 *  (relay/gateway 5xx, network-level failure). #604 raises
 *  session.stats.lastInputTokens to a local estimate of the wire body so the
 *  next prepare() lands in the kernel's emergency band (truncate.threshold =
 *  0.95) and truncates large tool results server-side — the rescue that breaks
 *  the relay-5xx deadlock (#1493 refines the arm to the OUTBOUND payload size
 *  so fitting payloads don't over-trigger). The arm STAYS load-bearing:
 *  removing it re-deadlocks exactly those sessions.
 *  #1839: the arm stays ESTIMATE-grade and the ghost it once caused is killed
 *  at the reader, not by deleting the arm — while any usage-grade anchor
 *  exists, effectiveTokenCount's anchor branch prefers lastUsageGradeTokens
 *  over every estimate-grade value, so the arm can no longer reach the nudge
 *  denominator, the display or the preflight floors (pre-fix, one aborted turn
 *  armed 719521 against a real input of 143419 and the inflated denominator
 *  persisted ~23 min). Anchor-less sessions (fresh / silent backends) size on
 *  the per-turn min(localInputEstimate, raw) views, where the arm guarantees a
 *  near-window payload still crosses the emergency band on retry. The next
 *  real usage report overwrites it. */
const TRANSIENT_CAPACITY_5XX_RE =
    /\b(?:no\s+capacity\s+available|model_capacity_exhausted|overloaded(?:_error)?|service\s+(?:is\s+)?(?:currently\s+)?unavailable|temporarily\s+unavailable)\b|"status"\s*:\s*"UNAVAILABLE"|服务暂时不可用|容量不足|算力不足/i;

/** Detect 503/529 upstream capacity/availability errors that are explicitly NOT
 *  context-overflow rejections so they never falsely arm emergency shrink. */
export function isNonOverflowTransient5xx(status: number, bodyText: string): boolean {
    if (status !== 503 && status !== 529) return false;
    if (!bodyText || inspectContextOverflow(status, bodyText).isOverflow) return false;
    return TRANSIENT_CAPACITY_5XX_RE.test(bodyText);
}

const PRE_PAYLOAD_NETWORK_FAILURE_KINDS: ReadonlySet<UpstreamFailureKind> = new Set([
    "dns",
    "connect-refused",
    "connect-timeout",
    "upstream-unreachable",
    "tls",
]);
const PRE_TLS_RESET_RE = /before secure tls connection was established/i;

/** Detect transport failures that failed before the HTTP request payload could
 *  reach the upstream (DNS, TCP connect, TLS handshake, pre-TLS socket reset),
 *  so local outage/network drops never falsely arm emergency shrink. */
export function isPrePayloadNetworkFailure(failureKind?: UpstreamFailureKind, error?: unknown): boolean {
    if (failureKind !== undefined && PRE_PAYLOAD_NETWORK_FAILURE_KINDS.has(failureKind)) {
        return true;
    }
    if (
        failureKind === undefined ||
        failureKind === "upstream-reset" ||
        failureKind === "proxy-reset" ||
        failureKind === "unknown"
    ) {
        const seen = new Set<unknown>();
        const stack: Array<{ err: unknown; depth: number }> = [{ err: error, depth: 0 }];
        while (stack.length > 0) {
            const { err, depth } = stack.pop()!;
            if (!(err instanceof Error) || depth >= 8 || seen.has(err)) continue;
            seen.add(err);
            if (PRE_TLS_RESET_RE.test(err.message)) return true;
            const next = err as Error & { cause?: unknown; errors?: unknown };
            if (next.cause !== undefined) stack.push({ err: next.cause, depth: depth + 1 });
            if (Array.isArray(next.errors)) {
                for (const sub of next.errors) stack.push({ err: sub, depth: depth + 1 });
            }
        }
    }
    return false;
}

/** Decide whether a usage-less transport/5xx failure should arm emergency shrink.
 *  Skips explicit transient capacity 503/529 errors, pre-payload connect/TLS
 *  network failures, and low-water payloads (<50% of the declared context window),
 *  while preserving #604 self-heal for high-water generic 5xx/post-connect
 *  network failures and all overflow-marked 5xx bodies. */
export function shouldArmFailureShrink(opts: {
    est: number;
    payloadEst?: number;
    window?: number;
    status?: number;
    bodyText?: string;
    failureKind?: UpstreamFailureKind;
    error?: unknown;
}): { arm: boolean; skipReason?: string } {
    if (!Number.isFinite(opts.est) || opts.est <= 0) {
        return { arm: false, skipReason: "invalid-estimate" };
    }
    if (opts.status !== undefined && opts.bodyText !== undefined) {
        if (inspectContextOverflow(opts.status, opts.bodyText).isOverflow) {
            return { arm: true };
        }
        if (isNonOverflowTransient5xx(opts.status, opts.bodyText)) {
            return { arm: false, skipReason: "transient-capacity-5xx" };
        }
    }
    if (isPrePayloadNetworkFailure(opts.failureKind, opts.error)) {
        return { arm: false, skipReason: "pre-payload-network-failure" };
    }
    const gateEst =
        typeof opts.payloadEst === "number" && Number.isFinite(opts.payloadEst) && opts.payloadEst > 0
            ? opts.payloadEst
            : opts.est;
    if (
        typeof opts.window === "number" &&
        Number.isFinite(opts.window) &&
        opts.window > 0 &&
        gateEst < Math.floor(opts.window * 0.5)
    ) {
        return { arm: false, skipReason: "below-half-window" };
    }
    return { arm: true };
}

function armFailureShrink(
    prepared: Prepared,
    log: (level: string, msg: string) => void,
    reason: string,
    est: number,
    detail?: { status?: number; bodyText?: string; payloadEst?: number; failureKind?: UpstreamFailureKind; error?: unknown },
): boolean {
    const s = prepared.session;
    const windowLimit =
        typeof s.metadata.effectiveContextLimit === "number" && s.metadata.effectiveContextLimit > 0
            ? s.metadata.effectiveContextLimit
            : undefined;
    const decision = shouldArmFailureShrink({
        est,
        payloadEst: detail?.payloadEst,
        window: windowLimit,
        status: detail?.status,
        bodyText: detail?.bodyText,
        failureKind: detail?.failureKind,
        error: detail?.error,
    });
    if (!decision.arm) {
        if (decision.skipReason !== "invalid-estimate") {
            const payloadNote = detail?.payloadEst !== undefined ? `, payloadEst=${detail.payloadEst}` : "";
            log("debug", `[${s.id}] ${reason} with no usage report — skipped emergency shrink arm (${decision.skipReason}, est=${est}${payloadNote}${windowLimit ? `, window=${windowLimit}` : ""})`);
        }
        return false;
    }
    // An upstream-proven ceiling (overflow-arm) plus its route-origin evidence
    // must never be demoted by a local payload estimate: demoting it back to
    // "estimate" drops baselineFloorRaw below the probe threshold and re-fires
    // the forward-probe loop every turn (#2484). usage→estimate overwrite stays
    // the intended #604 behavior for generic failures with no overflow marker.
    if (s.stats.lastInputTokensSource === "overflow-arm") return false;
    if (est > s.stats.lastInputTokens) {
        s.stats.lastInputTokens = est;
        s.stats.lastInputTokensSource = "estimate";
        // #3148: the armed state used to be visible only in this warn line —
        // record it on the session so acp_status can show it to the host/model.
        // Cleared by the next real usage report (settleUsageReport).
        s.stats.emergencyShrinkAt = Date.now();
        s.stats.emergencyShrinkEstimate = est;
        // The error path returns before forward()'s trailing markDirty — the
        // arm must schedule its OWN save or it is lost on restart.
        markDirty(s);
        log("warn", `[${s.id}] ${reason} with no usage report — armed emergency shrink with local estimate ${est} tokens`);
        return true;
    }
    return false;
}

// #3434: upstream accepted the request then sent no bytes — the log shows
// nothing between `forward …` and the outcome (client disconnect / idle-watchdog
// abort), so an upstream stall reads as proxy-side. Arm a one-shot first-byte
// watchdog around the initial fetch: headers not arrived by the threshold → ONE
// warn naming target+method+lane. Additive logging only — deliberately NO
// fast-fail (would truncate long prefills, cf. #1706/#1714) and NO new config
// surface (code constant + test seam).
const UPSTREAM_FIRST_BYTE_WARN_MS = 30_000;
let firstByteWarnMs = UPSTREAM_FIRST_BYTE_WARN_MS;
export function _setFirstByteWarnMsForTest(ms?: number): void {
    firstByteWarnMs = ms ?? UPSTREAM_FIRST_BYTE_WARN_MS;
}
// Dedupe once per origin per process (windowSourceLogged pattern) so a
// long-prefill local model logs at most one line, not one per slow request.
// Claimed at FIRE time (not arm time) so a fast request never suppresses a
// later genuine stall on the same origin.
const firstByteWarnedOrigins = new Set<string>();
export function _resetFirstByteWarnedOriginsForTest(): void {
    firstByteWarnedOrigins.clear();
}
/**
 * #3434: arm a one-shot watchdog logging ONE warn if the fetch behind `signal`
 * is still pending after `firstByteWarnMs`. Returns the timer handle (the caller
 * clears it when the fetch settles) or undefined when disarmed (threshold
 * disabled, origin already warned, or signal already aborted).
 */
export function armFirstByteWatchdog(o: {
    url: string;
    method: string;
    lane: string;
    sessionId: string;
    log: (level: string, msg: string) => void;
    signal: AbortSignal;
}): ReturnType<typeof setTimeout> | undefined {
    const threshold = firstByteWarnMs;
    if (!Number.isFinite(threshold) || threshold <= 0) return undefined;
    let origin: string;
    try {
        origin = new URL(o.url).origin;
    } catch {
        origin = o.url;
    }
    if (firstByteWarnedOrigins.has(origin)) return undefined;
    if (o.signal.aborted) return undefined;
    const seconds = Math.round(threshold / 1000);
    const fire = (): void => {
        // First-to-fire claims the origin; concurrent same-origin timers stay silent.
        if (firstByteWarnedOrigins.has(origin)) return;
        firstByteWarnedOrigins.add(origin);
        o.log("warn", `[${o.sessionId}] upstream awaiting first byte ≥${seconds}s: ${o.method} ${maskUrlForLog(o.url)} (lane=${o.lane})`);
    };
    const timer = setTimeout(fire, threshold);
    timer.unref();
    o.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    return timer;
}

export interface ForwardRequest {
    req: http.IncomingMessage;
    res: http.ServerResponse;
    opts: ProxyOptions;
    body: Buffer | string;
    prepared: Prepared | null;
    core: CompressionCore;
    config: Config;
    log: (level: string, msg: string) => void;
    route?: ReturnType<typeof resolveUpstream>;
    instanceId: string;
    affinity?: string;
    overflowRefold?: (realWindow: number | undefined) => Promise<{ body: string | Buffer; prepared: Prepared | null } | null>;
    v1Meta?: Record<string, unknown>;
    throttleModelHint?: string;
    onWireBody?: (body?: Buffer | string) => void;
    releaseRequestInput?: () => void;
    onUpstreamStatus?: (status: number) => void;
}

export function forward(ctx: ForwardRequest): Promise<void> {
    return withCacheCapture(ctx.prepared?.session, () => forwardCaptured(ctx));
}

async function forwardCaptured(ctx: ForwardRequest): Promise<void> {
    const { req, res, opts, body, core, config, log, route, instanceId, affinity, v1Meta, throttleModelHint, onWireBody, onUpstreamStatus } = ctx;
    let { prepared, overflowRefold, releaseRequestInput } = ctx;
    const forwardStartedAt = Date.now();
    const reply = prepared && !prepared.sidePassthrough ? createHandoffReply(prepared.session, () => true, prepared.protocol) : undefined;
    let wireBody: Buffer | string = body;
    const { upstreamUrl, headers, proxyUrl, skippedProxy } = buildForwardTarget(req, opts, route, affinity, prepared !== null ? instanceId : undefined);
    // #3129: v1internal egress re-wrap — every outbound model body (initial send,
    // role-ladder retry, overflow refold, compress-loop round 2+) must go back to
    // Antigravity inside the CloudCode envelope it arrived in. String-level for
    // the direct fetch sites; object-level via wireTransform below for loop re-sends.
    const v1Active = v1Meta !== undefined && prepared !== null;
    // #6963: a continuationToken is bound to the EXACT inner bytes upstream
    // last saw, so every v1 egress records its inner on the session (latest-
    // wins, in-memory only) for the continuation leg to replay. countTokens
    // egress never mints continuation tokens and must not clobber the cache.
    const v1CountTokensEgress = typeof req.url === "string" && req.url.split("?")[0]?.endsWith("/v1internal:countTokens");
    const isCountTokensReq =
        prepared?.countTokensProbe === true ||
        v1CountTokensEgress ||
        (typeof req.url === "string" && googlePathKind(req.url.split("?", 2)[0] ?? "") === "count-tokens");
    const isMainTrackSend =
        prepared !== null &&
        prepared.session !== undefined &&
        !prepared.sidePassthrough &&
        !isCountTokensReq &&
        req.method !== "GET" &&
        req.method !== "HEAD";
    const mySendSeq = isMainTrackSend ? nextSendSeq(prepared!.session) : 0;
    let foldEpochAtStart = isMainTrackSend ? (prepared!.session.transient?.foldEpoch ?? 0) : 0;
    const noteV1EgressInner = (innerJson: string, updatedCoreMessages?: CoreMessage[]): void => {
        if (v1CountTokensEgress || isCountTokensReq) return;
        const s = prepared;
        if (s === null) return;
        const t = s.session.transient ??= {};
        const prev = t.v1ContinuationReplay;
        if (mySendSeq > 0 && ((t.sendSeq ?? 0) > mySendSeq || (prev?.sendSeq ?? 0) > mySendSeq)) {
            return;
        }
        const nextProcessed =
            updatedCoreMessages && updatedCoreMessages.length > 0
                ? [...updatedCoreMessages]
                : s.processedMessages.length > 0
                    ? s.processedMessages
                    : prev?.processedMessages;
        const hasMsgs = (nextProcessed !== undefined && nextProcessed.length > 0) || s.originalMessages.length > 0;
        t.v1ContinuationReplay = {
            body: innerJson,
            at: Date.now(),
            ...(mySendSeq > 0 ? { sendSeq: mySendSeq } : {}),
            compressInjected: hasMsgs ? s.compressInjected : (s.compressInjected || prev?.compressInjected || false),
            processedMessages: nextProcessed,
            originalMessages: s.originalMessages.length > 0 ? s.originalMessages : prev?.originalMessages,
            judgeBaseline: s.judgeBaseline ?? prev?.judgeBaseline,
            google: s.google ?? prev?.google,
            prompts: s.prompts ?? prev?.prompts,
            surface: s.surface ?? prev?.surface,
            mcpDialectNote: s.mcpDialectNote ?? prev?.mcpDialectNote,
            renderTags: s.renderTags ?? prev?.renderTags,
            systemNotes: s.systemNotes ?? prev?.systemNotes,
            dropReasoning:
                s.dropReasoning !== undefined
                    ? s.dropReasoning
                    : hasMsgs && !s.continuationReplay
                        ? undefined
                        : prev?.dropReasoning,
            attachedTailMessages:
                s.attachedTailMessages !== undefined
                    ? s.attachedTailMessages
                    : hasMsgs && !s.continuationReplay
                        ? undefined
                        : prev?.attachedTailMessages,
            sanctionedLatchedTexts:
                s.sanctionedLatchedTexts !== undefined
                    ? s.sanctionedLatchedTexts
                    : hasMsgs && !s.continuationReplay
                        ? undefined
                        : prev?.sanctionedLatchedTexts,
            sanctionedLatchedMediaFingerprints:
                s.sanctionedLatchedMediaFingerprints !== undefined
                    ? s.sanctionedLatchedMediaFingerprints
                    : hasMsgs && !s.continuationReplay
                        ? undefined
                        : prev?.sanctionedLatchedMediaFingerprints,
            pendingNudgeLatch:
                s.pendingNudgeLatch !== undefined
                    ? s.pendingNudgeLatch
                    : hasMsgs && !s.continuationReplay
                        ? undefined
                        : prev?.pendingNudgeLatch,
            pendingTailLatches:
                s.pendingTailLatches !== undefined
                    ? s.pendingTailLatches
                    : hasMsgs && !s.continuationReplay
                        ? undefined
                        : prev?.pendingTailLatches,
            pendingMediaTailLatches:
                s.pendingMediaTailLatches !== undefined
                    ? s.pendingMediaTailLatches
                    : hasMsgs && !s.continuationReplay
                        ? undefined
                        : prev?.pendingMediaTailLatches,
        };
    };
    const v1Wrap = (b: string | Buffer): string | Buffer => {
        if (!v1Active || typeof b !== "string") return b;
        try {
            const inner = JSON.parse(b) as Record<string, unknown>;
            noteV1EgressInner(b);
            return JSON.stringify(wrapV1Internal(inner, v1Meta));
        } catch {
            return b;
        }
    };
    const finalizeEgress = (variant: string | Buffer): string | Buffer => v1Wrap(variant);
    const settledPrepared = new WeakSet<Prepared>();
    const rolledBackPrepared = new WeakSet<Prepared>();
    const bookNudgeForDispatch = (target: Prepared | null | undefined): void => {
        if (!target?.session || target.sidePassthrough || target.nudgeOutcome !== "injected") return;
        if (target.nudgeRecoveryHandle) return;
        target.nudgeRecoveryHandle = recordNudgeInject(target.session, target.nudge);
    };
    const settleTurnBooking = (target: Prepared | null | undefined): void => {
        if (!target) return;
        settledPrepared.add(target);
        settleNudgeInject(target.nudgeRecoveryHandle);
    };
    const rollbackUnsettledNudge = (
        target: Prepared | null | undefined,
        rbOpts: { restoreStamps?: boolean; rollbackSysPrompt?: boolean; rollbackPressureGate?: boolean } = {},
    ): boolean => {
        if (!target?.session || settledPrepared.has(target) || rolledBackPrepared.has(target)) return false;
        let changed = false;
        if (target.nudgeRecoveryHandle) {
            const rolledBack = rollbackNudgeInject(target.session, target.nudgeRecoveryHandle);
            if (rolledBack) {
                changed = true;
                if (rbOpts.restoreStamps !== false && target.nudgeStampsBefore) {
                    restoreNudgeStamps(target.session, target.nudgeStampsBefore);
                }
            } else {
                // Handle already settled or a real fold landed under it — never
                // rewind stamps or system prompt on a turn that actually folded.
                settledPrepared.add(target);
                return false;
            }
        } else if (target.nudgeOutcome === "injected" && rbOpts.restoreStamps !== false && target.nudgeStampsBefore) {
            restoreNudgeStamps(target.session, target.nudgeStampsBefore);
            changed = true;
        }
        if (rbOpts.rollbackPressureGate !== false && restorePressureNudgeGate(target.session, target.pressureNudgeGateRollback)) {
            changed = true;
        }
        if (rbOpts.rollbackSysPrompt !== false && rollbackSystemPromptFingerprint(target.session, target.sysPromptRollback)) {
            changed = true;
        }
        if (target.breakerRescueRollback && rollbackBreakerRescued(target.session)) {
            target.breakerRescueRollback = false;
            changed = true;
        }
        rolledBackPrepared.add(target);
        if (changed) markDirty(target.session);
        return changed;
    };
    if (res.destroyed || res.writableEnded) {
        rollbackUnsettledNudge(prepared);
        return;
    }
    const wireTransform = v1Active
        ? (b: Record<string, unknown>, loopCoreMessages?: CoreMessage[]): Record<string, unknown> => {
            let out = b;
            if (v1Active) {
                if (prepared?.continuationReplay) {
                    const stripped = stripV1ContinuationTokens(out, v1Meta);
                    noteV1EgressInner(JSON.stringify(stripped.inner), loopCoreMessages);
                    out = wrapV1Internal(stripped.inner, stripped.meta);
                } else {
                    noteV1EgressInner(JSON.stringify(out), loopCoreMessages);
                    out = wrapV1Internal(out, v1Meta);
                }
            }
            return out;
        }
        : undefined;
    // Show the final proxied URL (where the request actually lands) as the
    // primary signal. The provider label is appended only for named routes —
    // zero-config requests have a single routing mode now, so the final
    // proxied URL is the only useful signal in the log.
    log("info", `forward ${req.method} → ${maskUrlForLog(upstreamUrl)}`);
    if (opts.debug && prepared) {
        const sid = prepared.session.id;
        const hdrKeys = Object.keys(req.headers);
        log("info", `[${sid}] client headers: ${hdrKeys.join(",")}`);
        for (const k of ["authorization", "x-api-key", "x-session-id", "x-session-affinity", "x-acp-session", "x-opencode-session", "prompt-cache-key", "anthropic-beta"]) {
            const v = req.headers[k] ?? req.headers[k.toLowerCase()];
            if (v) {
                const s = Array.isArray(v) ? v.join(",") : String(v);
                // Mask all but a short prefix so the header NAME is visible
                // (so we know the key is sent and roughly how) without leaking
                // the credential into the log.
                const masked = CREDENTIAL_HEADER_RE.test(k) ? safePrefix(s, 8) + "..." + safeSuffix(s, 4) + ` (${s.length} chars)` : safePrefix(s, 60);
                log("info", `[${sid}] client hdr ${k}=${masked}`);
            }
        }
    }
    // #2421: passthrough/side lanes forward Buffer bodies — normalize once so
    // they get the same dumps/ structured view as the string lane; non-JSON
    // payloads still fall out of the parse below (unchanged behavior).
    if (opts.debug || bodyDumpEnabled()) {
        const wireText = typeof wireBody === "string" ? wireBody : wireBody.toString("utf8");
        try {
            const parsed = JSON.parse(wireText);
            if (opts.debug) {
                const toolNames = (parsed.tools ?? []).map((t: Record<string, unknown>) => {
                    const fn = t.function as { name?: string } | undefined;
                    // chat completions nests under `function`; Responses API is flat.
                    return fn?.name ?? (t.name as string | undefined) ?? "?";
                });
                log("info", `[debug] tools=[${toolNames.join(",")}] msgs=${parsed.messages?.length ?? 0} stream=${parsed.stream ?? false} system_len=${JSON.stringify(parsed.messages?.find((m: Record<string, string>) => m.role === "system")?.content ?? "").length}`);
            }
            if (bodyDumpEnabled() && knobDumpReqAllowed()) {
                const dumpDir = dumpsDir();
                try { fs.mkdirSync(dumpDir, { recursive: true }); } catch { /* best-effort */ }
                const sid = prepared?.session.id ?? "unknown";
                const out = path.join(dumpDir, `req-${Date.now()}-${safeSessionId(sid)}.json`);
                try {
                    const pretty = JSON.stringify(JSON.parse(wireText), null, 2);
                    fs.writeFileSync(out, `${DUMP_PLAINTEXT_BANNER}\n${pretty}`);
                } catch {
                    fs.writeFileSync(out, `${DUMP_PLAINTEXT_BANNER}\n${wireText}`);
                }
                log("info", `[debug] forwarded body written to ${out}`);
                gcDumpDirIfConfigured(dumpDir);
            }
        } catch { /* best-effort */ }
    }
    if (opts.debug) {
        const hdrLog: Record<string, string> = {};
        for (const [hk, hv] of Object.entries(headers)) {
            if (typeof hv === "string") {
                const masked = maskHeaderForLog(hk, hv);
                hdrLog[hk] = masked.length > 200 ? masked.slice(0, 200) + "..." : masked;
            }
        }
        log("info", `[${prepared?.session.id ?? "unknown"}] → upstream headers: ${JSON.stringify(hdrLog)}`);
    }
    // Raw HTTP capture: dump the COMPLETE exchange (request method/URL/all
    // headers/exact body bytes; response status+headers) so two consecutive
    // requests can be byte-diffed to locate a cache-breaker that the JSON body
    // dump (which re-formats and omits headers) may hide. Enabled with
    // ACP_DUMP_BODY=1 (credential header values + non-public hosts masked;
    // #4482: body is plaintext by design — the leading banner warns).
    const rawBase =
        bodyDumpEnabled()
            ? (() => {
                  try {
                      const rawDir = knobRawDumpDir();
                      fs.mkdirSync(rawDir, { recursive: true });
                      return path.join(rawDir, `${Date.now()}-${safeSessionId(prepared?.session.id)}`);
                  } catch {
                      return "";
                  }
              })()
            : "";
    if (rawBase) {
        try {
            const hdrText = Object.entries(maskHeadersForLog(headers))
                .map(([k, v]) => `${k}: ${v}`)
                .join("\n");
            const bodyText =
                req.method === "GET" || req.method === "HEAD"
                    ? ""
                    : typeof wireBody === "string"
                      ? wireBody
                      : Buffer.from(wireBody).toString("utf8");
            const reqPath = `${rawBase}-REQ.txt`;
            fs.writeFileSync(reqPath, `${DUMP_PLAINTEXT_BANNER}\n${req.method ?? "POST"} ${maskUrlForLog(upstreamUrl)}\n${hdrText}\n\n${bodyText}`);
            log("info", `[debug] RAW request dump: ${reqPath}`);
            gcDumpDirIfConfigured(path.dirname(rawBase));
        } catch (err) { logDumpFailure("REQ dump", err); }
    }
    // eg_debug (wire evidence table, 2026-11-29 owner ruling): ONE row per
    // forwarded request — inc_headers = client→bili as received, out_headers
    // = bili→upstream actually forwarded (the `headers` about to be sent),
    // resp_headers + status filled in when the upstream reply arrives. `ids`
    // is a SEPARATE plane: body x-bili-msg-ids is a BODY field (count only —
    // it is stripped before forwarding), x-bili-pf-tail-ids / x-bili-branch-
    // ids are HEADERS. Never folded into the header JSON. Evidence table:
    // never pruned, and this must NEVER break the request path.
    const dispatcher = proxyDispatcher(proxyUrl);
    // #7693: the auto image-shed byte-budget backstop was removed — the proxy no
    // longer trims images from the outbound copy. An oversized frame reaches the
    // upstream as-is and a size rejection answers with the size diagnosis (the
    // close-1009 path below); trimming images is the user's job, not the proxy's.
    const outboundCopyRewritten = false;
    if (req.method !== "GET" && req.method !== "HEAD") {
        if (typeof wireBody === "string") {
            wireBody = scrubLoneSurrogatesOnWire(wireBody);
        }
    }
    // #7587: make telemetry-bloat visible at the point where the final bytes
    // are known. Parsing every request would be wasteful, so this runs only
    // for debug sessions or oversized bodies — exactly the cases where the
    // breakdown pays for itself.
    const wireBytes = typeof wireBody === "string" ? Buffer.byteLength(wireBody) : wireBody.byteLength;
    if (opts.debug || wireBytes >= 1024 * 1024) {
        try {
            const wireText = typeof wireBody === "string" ? wireBody : wireBody.toString("utf8");
            const sizes = formatForwardFieldSizes(JSON.parse(wireText));
            if (sizes) log("info", `[${prepared?.session.id ?? "passthrough"}] [forward] field sizes: ${sizes}`);
        } catch { /* non-JSON bodies keep the existing behavior */ }
    }
    try {
        checkOutboundBody(wireBody);
    } catch (err) {
        if (!(err instanceof OutboundBodyTooLargeError)) {
            rollbackUnsettledNudge(prepared);
            throw err;
        }
        rollbackUnsettledNudge(prepared);
        log("warn", `413: ${err.message}`);
        if (res.headersSent) emitStreamError(res, prepared?.protocol ?? "openai", err.message, undefined, opts.streamErrorShape);
        else {
            res.writeHead(413, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { type: "request_too_large", stage: "forward", message: err.message } }));
        }
        return;
    }
    // #4079 egress window fuse — the byte budget above is pure bytes (5GiB) and
    // preflight's doom math only runs inside its two escape hatches (#2313
    // estimate-only probe / #3146 fresh-session forward-once); every other
    // path (trigger never fired, the judged estimate said "fits", a wire-dialect
    // reconcile re-anchored nothing and re-sent verbatim, the plugin lane has
    // no preflight) reached this socket with ZERO window comparison. #4068: a
    // 6,165,048-token body hit a 1,048,580 window upstream; #3872: a 5.35×
    // re-send after a mid-session wire switch. Same bars as preflight's doom
    // probe (#2490), same caliber (core text bytes, media excluded — image
    // tokens are a separate learned channel): only bodies NO tokenizer at the
    // densest observed density (~7.5 B/token, #2122) can fit are blocked, so a
    // dense-but-fitting payload is never false-positived (#3617 both-ways).
    // No LocalRefusalRecord here: the doomed body itself re-trips this fuse on
    // every retry, so a record would only outlive the turn and lock the route
    // the way #3974 suffered.
    // #4205: the window below is the UNRESERVED wall (effectiveContextLimit
    // records N) — the bar sizes against the actual upstream limit; bodies
    // between the reserved band and the wall ride forward→400→refold rescue
    // instead of an instant 413 (slightly looser than the pre-#4205 R-sized bar).
    if (prepared && !prepared.sidePassthrough && req.method !== "GET" && req.method !== "HEAD") {
        const declaredWindow = typeof prepared.session.metadata.effectiveContextLimit === "number" && prepared.session.metadata.effectiveContextLimit > 0
            ? prepared.session.metadata.effectiveContextLimit
            : 0;
        // #4079: the declared window can be wrong SMALL (stale config, registry
        // miss, #3993-style catalog fallback) — never size the catastrophic bar
        // below the largest common window, or the fuse false-blocks bodies the
        // real upstream accepts.
        const fuseWindow = Math.max(declaredWindow, MIN_ASSUMED_WINDOW_TOKENS);
        if (declaredWindow > 0) {
            const fuseMsgs = prepared.processedMessages.length > 0 ? prepared.processedMessages : prepared.originalMessages;
            // #5000/#4543: the byte floor below prices only m.text — a body whose
            // mass sits in tools[] / tool arguments / the system prompt clears it
            // (incident #5000: a 55.2 MiB wire body whose core text cleared the
            // floor; #4543: a 4.1 MiB CJK body measuring ~1.12M tokens that the
            // 7.5 B/tok floor cannot see below ~8.4 MB). Price the ACTUAL
            // outbound body first with the #554 side-request meter (every string
            // field, CJK-aware) and judge it against the SAME floored bar the
            // byte floor uses (fuseWindow): the fuse's #4079 contract is
            // "never block what a largest-common-window upstream might accept",
            // and that contract binds a measurement just as much as a density
            // guess — a wrong-small declaration must not false-block a body a
            // 1M window would take. #4543 still lands: its declared 1,048,580
            // window sits ABOVE the 1M floor, so floored or not the 1.12M-token
            // body exceeds it. The byte floor stays as the fallback for
            // unparseable bodies. No refusal record either way (#3974).
            // #5000 item 2: the COUNT dimension — no window, tokenizer, or byte
            // floor sees the messages[] array length (the 26,903-message #5000
            // session cleared every size gate and died at the upstream). Same
            // per-upstream opt-in as preflight (BILI_MAX_MESSAGES); the fuse is
            // the last line for the no-model lane where preflight never ran.
            const fuseMaxMessages = limitsMaxMessages();
            if (fuseMaxMessages > 0 && fuseMsgs.length > fuseMaxMessages) {
                const countMessage = `message count ${fuseMsgs.length.toLocaleString("en-US")} exceeds the upstream wire limit ${fuseMaxMessages.toLocaleString("en-US")} (COUNT dimension — a hard upstream constraint on the messages[] array that no byte/token estimate expresses, #5000); the send was stopped at the egress fuse instead of being forwarded. Reduce the session history — restart the session or rewind to an earlier point — and retry.`;
                log("warn", `413: [${prepared.session.id}] egress window fuse count gate: ${countMessage}`);
                rollbackUnsettledNudge(prepared);
                if (res.headersSent) emitStreamError(res, prepared.protocol, countMessage, undefined, opts.streamErrorShape);
                else {
                    res.writeHead(413, { "content-type": "application/json" });
                    res.end(JSON.stringify({ error: { type: "request_too_large", code: "egress_window_fuse", stage: "forward", message: countMessage, retryable: false } }));
                }
                return;
            }
            const fuseMeasured = measuredOutbound(prepared);
            const fuseRawTokens = fuseMeasured?.tokens;
            if (fuseMeasured !== undefined && fuseRawTokens !== undefined && fuseRawTokens > fuseWindow) {
                // #7537 (owner ruling 2026-11-22): no estimate-based refusal —
                // the bar here is a local window value that is often wrong-
                // small. Log the measurement as evidence and forward; the
                // upstream answers with its own real numbers (annotated in
                // the upstream size-error branch below, same issue).
                log("warn", `[${prepared.session.id}] egress window fuse profile: outbound body measures ~${fuseRawTokens.toLocaleString("en-US")} tokens (${measuredBreakdownClause(fuseMeasured.breakdown)}; the #554 meter) vs the effective model window ${declaredWindow.toLocaleString("en-US")} (model=${prepared.model ?? "unknown"}) — forwarding per #7537 (no local estimate-refusal); the upstream's own size verdict is authoritative`);
                log("info", `[${prepared.session.id}] egress window fuse profile (duplication): ${describeCoreTextDuplication(fuseMsgs)}`);
            }
            const fuseBytes = estimateCoreMessagesUpperBytes(fuseMsgs);
            if (fuseBytes > Math.max(DOOMED_PROBE_ABSOLUTE_BYTES, fuseWindow * DOOMED_PROBE_BYTES_PER_TOKEN)) {
                // #7537: byte-math profile over the local window bar — log and
                // forward, same ruling as above.
                log("warn", `[${prepared.session.id}] egress window fuse profile: outbound core text alone is ~${fuseBytes} bytes (≥ ~${Math.ceil(fuseBytes / DOOMED_PROBE_BYTES_PER_TOKEN)} tok at the densest observed density, #2122) vs the effective model window ${declaredWindow} (model=${prepared.model ?? "unknown"}) — forwarding per #7537 (no local estimate-refusal); the upstream's own size verdict is authoritative`);
            }
        }
    }
    const requestBody = req.method === "GET" || req.method === "HEAD" ? undefined : v1Wrap(wireBody);
    const init: Omit<RequestInit, "dispatcher"> & { dispatcher?: object } = {
        method: req.method ?? "GET",
        headers,
        body: requestBody,
    };
    onWireBody?.(requestBody);
    if (dispatcher) init.dispatcher = dispatcher;
    // #1843 L1: capture this round's image facts at the SEND chokepoint so the
    // turn's usage settle pairs with the bytes actually sent — streamed turns
    // settle in plugin.ts's SSE handler and never revisit the request body, so
    // a settle-site-only capture would miss every streamed turn. textSide
    // mirrors outboundPayloadBreakdown (messages + wire overhead) so observed
    // image mass = billed total - textSide. Retries within this forward
    // (#5708/#5835 refolds) re-send near-identical image sets — first-send
    // facts stay the pairing source, same as noteForwardedBody's semantics.
    if (prepared && prepared.protocol && req.method !== "GET" && req.method !== "HEAD" && typeof wireBody === "string") {
        // parsedBody (the pre-serialization object) avoids re-parsing the
        // whole wire body here; a body that fails to parse carries no image
        // facts to learn — skip exactly like the old raw-probe miss. When the
        // egress transforms rewrote the bytes, though, the pre-rewrite object
        // no longer describes the sent body — count the final string then.
        let nImages = 0;
        try {
            nImages = outboundCopyRewritten
                ? countImagesInRawBody(prepared.protocol, wireBody)
                : countImagesInParsedBody(prepared.protocol, prepared.parsedBody ?? JSON.parse(wireBody));
        } catch { /* unparseable — no image facts */ }
        if (nImages > 0) {
            const learnUpstream = route?.rewrittenUrl ?? (/^https?:\/\//i.test(req.url ?? "") ? req.url ?? undefined : opts.upstream);
            const baseMsgs = prepared.processedMessages.length > 0 ? prepared.processedMessages : prepared.originalMessages;
            const extraGoogleTexts =
                prepared.protocol === "google"
                    ? [...(prepared.sanctionedLatchedTexts ?? []), ...(prepared.sanctionedTailTexts ?? [])]
                    : [];
            const msgs: CoreMessage[] =
                extraGoogleTexts.length > 0
                    ? [
                          ...baseMsgs,
                          ...extraGoogleTexts.map((text, i): CoreMessage => ({
                              id: `acp_img_fact_tail_${i}`,
                              role: "user",
                              contentType: "text",
                              text,
                          })),
                      ]
                    : baseMsgs;
            noteForwardedImageFacts(prepared.session, {
                nImages,
                // Overhead against the SENT bytes: parsedBody drifts from wireBody
                // once an egress transform rewrites the body; when nothing was
                // rewritten, measuring the serialized bytes is exactly what
                // pre-#5131 measured — one fewer branch, identical value.
                textSide: estimateCoreMessages(msgs) + estimateWireOverhead(prepared.protocol, wireBody),
                host: upstreamHost(learnUpstream),
                fp: `${imageBillingFor(opts, learnUpstream)}:${imageTokenCapFor(opts, learnUpstream)}`,
            });
        }
    }
    // Must be created before fetchWithTimeout: the signal aborts the upstream
    // request when the client disconnects (IDE cancel), otherwise the proxy
    // keeps reading upstream and holds the per-session lock. Also passed to
    // the rewriter loop below so fetch and loop stop together.
    const clientAbort = new AbortController();
    let clientDisconnected = false;
    let preSendEstimateSnapshot: OutboundEstimateSnapshot | undefined;
    registerRequestAbort(res, clientAbort);
    if (clientAbort.signal.aborted) {
        rollbackUnsettledNudge(prepared);
        return;
    }
    res.on("close", () => {
        if (!res.writableEnded) {
            // #1647: without this, a client killed by its own undici bodyTimeout
            // (starved by upstream-caused silence) is indistinguishable in the log
            // from a user cancel. Elapsed + bytes-to-client separates the two.
            const ageMs = Date.now() - forwardStartedAt;
            const clientBytes = res.socket?.bytesWritten ?? 0;
            log("info", `[${prepared?.session.id ?? "passthrough"}] client disconnected mid-stream after ${ageMs}ms (${clientBytes} bytes written to client)`);
            clientDisconnected = true;
            clientAbort.abort();
            if (prepared?.session && !isCountTokensReq) {
                noteClientAbort(prepared.session);
                rollbackUnsettledNudge(prepared);
                if (restoreOutboundContextEstimatesOnAbort(prepared.session, preSendEstimateSnapshot)) {
                    markDirty(prepared.session);
                }
            }
        }
    });
    // #1891: seam forensics for the MAIN send path — every lane (streaming,
    // plugin pipe, non-streaming) funnels through this one chokepoint, so the
    // next settleUsageReport pairs this exact outbound byte string with the
    // previous request's body. Loop re-fetches re-note their own rebuilt bodies
    // (loop/core.ts fetchUpstream); side requests never settle usage and must
    // not clobber the slot.
    const mainSend = isMainTrackSend;
    if (mainSend && prepared?.session) {
        const sentBody = typeof wireBody === "string" ? wireBody : wireBody.toString("utf8");
        // #2078: ONE parse of the outbound body for the whole seam block — the
        // estimate's projection, its wire-overhead term, and the image reserve
        // each used to re-parse this same string independently.
        let sentParsed: Record<string, unknown> | null;
        try {
            const p = JSON.parse(sentBody);
            sentParsed = p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : null;
        } catch {
            sentParsed = null;
        }
        // Publish this send, not a historical usage baseline with a fresh timestamp.
        const est = outboundContextEstimates(prepared, sentBody, opts, upstreamUrl, sentParsed);
        // The char-count upper bound stays the published context value: it is
        // the fail-closed caliber decision paths and legacy displays trust for
        // never-reporting upstreams (#553/#728/#1493). #2117 additionally
        // publishes the billing-caliber estimate of THIS send — preflight's own
        // formula (CJK-aware text + wire overhead), k̂-scaled only where the
        // factor's route+model provenance matches (#1933 F1 / #2117 B), plus
        // the image reserve — so display surfaces can show a calibrated reading
        // instead of the ~2–3.5× over-counting bound. Display-only field.
        // #4383: the write itself lives in noteOutboundContextEstimates so the
        // stamp contract (and its "estimate" freshness mark, which
        // usageAnchorCycleStale reads) is testable.
        const kFactor = currentCalibrationFactor(prepared.session.stats, prepared.session.metadata?.lastModel);
        const scaledText = applyEstimateCalibration(est.textOverhead, kFactor, prepared.session.stats.calibratedEstimateOrigin, normalizeUpstreamOrigin(upstreamUrl));
        preSendEstimateSnapshot = snapshotOutboundContextEstimates(prepared.session, mySendSeq > 0 ? mySendSeq : undefined);
        noteOutboundContextEstimates(prepared.session, {
            upperBound: est.upperBound,
            scaledText,
            imageTokens: est.imageTokens,
            calibrated: scaledText !== est.textOverhead,
        });
        // #5952: the calibration pair for THIS send — the final wire text
        // estimate (no image reserve) + the image reserve of the same body,
        // so the settle that bills this body trains the text multiplier only
        // from text-only evidence, even when a concurrent request overwrote
        // the shared prepare slot in between.
        noteCalibrationPair(prepared.session, {
            estimate: est.textOverhead,
            imageTokens: est.imageTokens,
            origin: normalizeUpstreamOrigin(upstreamUrl),
            model: typeof sentParsed?.model === "string" && sentParsed.model !== "" ? sentParsed.model : (prepared.model ?? prepared.google?.model),
        });
        // #2131: exact message count for seam forensics (sentParsed is the one
        // shared parse above — Responses carries "input", Google native "contents").
        const sentArr = sentParsed !== null ? (sentParsed.messages ?? sentParsed.input ?? sentParsed.contents) : null;
        // #3803: the generation-parameter fingerprint rides the SAME full parse as the message count —
        // it is extracted from sentParsed (the complete object), never from the capped body head, so a
        // trailing-field flip is seen even when the body exceeds SEAM_BODY_CAP.
        noteForwardedBody(prepared.session, sentBody, Array.isArray(sentArr) ? (sentArr as unknown[]).length : null, credentialFingerprint(headers), generationParamFp(sentParsed), sentParsed);
        // Continuation replays carry the byte-identical leg-1 input; skip
        // overwriting inbound capture or re-running the invariant judge so we
        // never clobber leg-1 forensics or trigger false cache-seam alerts.
        if (!prepared.continuationReplay) {
            noteInboundMessages(prepared.session, prepared.originalMessages);
            const renderTailStart = typeof prepared.session.metadata["snapshotRenderTailStart"] === "number"
                ? (prepared.session.metadata["snapshotRenderTailStart"] as number)
                : undefined;
            let sanctionedRewrittenIds = activeSanctionedRewriteIds(prepared.session.metadata);
            const sanctionedAbsorbedResultIds = !prepared.pluginMode ? activeAbsorbedResultIds(prepared.session.state) : undefined;
            if (prepared.sanctionedRewrittenIds && prepared.sanctionedRewrittenIds.length > 0) {
                sanctionedRewrittenIds = new Set([...(sanctionedRewrittenIds ?? []), ...prepared.sanctionedRewrittenIds]);
            }
            const sanctionedTailTexts =
                prepared.sanctionedTailTexts && prepared.sanctionedTailTexts.length > 0
                    ? new Set(prepared.sanctionedTailTexts.map((t) => t.trim()).filter(Boolean))
                    : undefined;
            const sanctionedLatchedTexts =
                prepared.sanctionedLatchedTexts && prepared.sanctionedLatchedTexts.length > 0
                    ? prepared.sanctionedLatchedTexts.map((t) => t.trim()).filter(Boolean)
                    : undefined;
            const sanctionedLatchedMediaFingerprints =
                prepared.sanctionedLatchedMediaFingerprints && prepared.sanctionedLatchedMediaFingerprints.length > 0
                    ? prepared.sanctionedLatchedMediaFingerprints
                    : undefined;
            const storedCcrRefs = activeCcrStoredRefs(prepared.session.contentStore);
            const ownedSeparatorCores = maybeRunInvariantJudge({
                parsed: sentParsed,
                originalMessages: prepared.judgeBaseline ?? prepared.originalMessages,
                body: sentBody,
                protocol: prepared.protocol,
                sessionId: prepared.session.id,
                ...(renderTailStart !== undefined ? { renderTailStart } : {}),
                coveredIds: activeBlockCoveredIds(prepared.session.state),
                ...(storedCcrRefs ? { storedCcrRefs } : {}),
                ...(sanctionedRewrittenIds ? { sanctionedRewrittenIds } : {}),
                ...(sanctionedAbsorbedResultIds && sanctionedAbsorbedResultIds.size > 0 ? { sanctionedAbsorbedResultIds } : {}),
                ...(sanctionedTailTexts ? { sanctionedTailTexts } : {}),
                ...(sanctionedLatchedTexts && sanctionedLatchedTexts.length > 0 ? { sanctionedLatchedTexts } : {}),
                ...(sanctionedLatchedMediaFingerprints ? { sanctionedLatchedMediaFingerprints } : {}),
            });
            const sentSlot = lastForwardedBody(prepared.session);
            if (sentSlot !== undefined && ownedSeparatorCores !== undefined) sentSlot.ownedSeparatorCores = ownedSeparatorCores;
        }
    }
    // #3148: round-level breaker — while the endpoint is provably dead, fail
    // fast WITHOUT contacting it instead of burning another full cold send +
    // the whole in-request retry ladder per host-driven retry round. The
    // thrown detail carries the actionable state (last failure + next probe)
    // that the dispatch catch renders into the 502 body.
    const circuitPermit = acquireUpstreamCircuitPermit(upstreamUrl);
    if (circuitPermit.blocked) {
        const circuitBlock = circuitPermit.reason;
        // #4254: throttle the per-request warn to one line/window/host while the
        // circuit stays OPEN (the OPEN/CLOSED/probe state flips log at their own
        // sites) so a single dead upstream stops re-amplifying every blocked round.
        if (noteCircuitFailFastLog(upstreamUrl)) {
            log("warn", `[${prepared?.session.id ?? "passthrough"}] [acp-proxy] upstream circuit open — failing fast without contacting ${upstreamUrl}: ${circuitBlock}`);
        }
        // Fail-fast sends zero bytes to the upstream, so it can never be a
        // context-overflow rejection; do not arm emergency shrink.
        if (prepared?.session && !isCountTokensReq) noteUpstreamErrorForTtl(prepared.session);
        rollbackUnsettledNudge(prepared);
        if (prepared?.session && restoreOutboundContextEstimatesOnAbort(prepared.session, preSendEstimateSnapshot)) {
            markDirty(prepared.session);
        }
        if (prepared && prepared.attachedRetrievals && prepared.attachedRetrievals.length > 0) dropRetrievals(prepared.session, prepared.attachedRetrievals.map((i) => i.ref), "upstream circuit open");
        const lastKind = upstreamCircuitLastFailureKind(upstreamUrl);
        const retryAfter = upstreamCircuitRetryAfterSeconds(upstreamUrl);
        let displayHost: string | undefined;
        try { displayHost = maskHostPortForDisplay(new URL(upstreamUrl).host); } catch { /* not a URL */ }
        // #4254: carry host/circuitOpen/retryAfterSeconds so the egress can name the
        // dead endpoint in the client-facing `error`, answer 503 + Retry-After, and
        // skip its per-request [error] (markExpectedFailFast) since the throttled
        // warn above is the canonical record.
        throwOrDeliverPostHoldFailure(
            res,
            prepared,
            opts.streamErrorShape,
            markExpectedFailFast(withUpstreamFailure(new Error(`upstream circuit open: ${circuitBlock}`), {
                ...(lastKind !== undefined ? { kind: lastKind as UpstreamFailureKind } : {}),
                ...(displayHost !== undefined ? { host: displayHost } : {}),
                circuitOpen: true,
                ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}),
                // #8173: the fail-fast hint is the ONLY client-facing text while the
                // circuit is open — carry the skipped-proxy suffix when the circuit
                // recorded one, so the actionable "which proxy was skipped" survives.
                hint: `upstream circuit open — the endpoint is unreachable and bili is failing fast instead of resending full context until a probe succeeds${skippedProxySuffix(upstreamCircuitSkippedProxy(upstreamUrl))}`,
            })),
        );
        return;
    }
    const throttleModel = throttleModelHint ?? (typeof prepared?.model === "string" ? prepared.model : extractModelFromBody(wireBody));
    let upstreamResult: Awaited<ReturnType<typeof fetchWithTimeout>>;
    bookNudgeForDispatch(prepared);
    try {
        const lane = prepared?.sidePassthrough ? "side" : prepared ? "main" : "passthrough";
        const fetchPromise = fetchWithTransportRetry(upstreamUrl, init, undefined, clientAbort.signal, (info) => {
            if (prepared?.session && !isCountTokensReq) noteUpstreamErrorForTtl(prepared.session);
            log("warn", `[${prepared?.session.id ?? "unknown"}] [acp-proxy] upstream ${info.detail}; retrying in ${info.delayMs}ms (attempt ${info.attempt}/${info.maxAttempts})`);
        });
        const firstByteTimer = armFirstByteWatchdog({ url: upstreamUrl, method: req.method ?? "UNKNOWN", lane, sessionId: prepared?.session.id ?? "passthrough", log, signal: clientAbort.signal });
        try {
            upstreamResult = await fetchPromise;
        } finally {
            clearTimeout(firstByteTimer);
        }
        recordUpstreamConnection(upstreamUrl, proxyUrl);
        clearUpstreamAlertsForHost(upstreamUrl);
        recordUpstreamCircuitSuccess(upstreamUrl);
    } catch (error) {
        if (clientDisconnected) {
            if (circuitPermit.isProbe) releaseUpstreamCircuitProbe(upstreamUrl);
            rollbackUnsettledNudge(prepared);
            log("info", `[${prepared?.session.id ?? "passthrough"}] upstream request aborted by client disconnect — skipping failure shrink, circuit penalty, and retrieval drop`);
            return;
        }
        if (clientAbort.signal.aborted) {
            // Server-side idle watchdog already answered 504 and aborted fetch;
            // record circuit failure and roll back pre-send estimate without
            // double-writing or mislabeling as user cancel.
            const failure = describeUpstreamFailure(error, upstreamUrl, proxyUrl, skippedProxy);
            recordUpstreamCircuitFailure(upstreamUrl, error, proxyUrl !== undefined, failure.message, { isProbe: circuitPermit.isProbe, skipped: skippedProxy });
            if (prepared?.session && !isCountTokensReq) noteUpstreamErrorForTtl(prepared.session);
            rollbackUnsettledNudge(prepared);
            if (prepared?.session && restoreOutboundContextEstimatesOnAbort(prepared.session, preSendEstimateSnapshot)) {
                markDirty(prepared.session);
            }
            return;
        }
        recordUpstreamConnection(upstreamUrl, proxyUrl, error, skippedProxy);
        recordUpstreamAlert(upstreamUrl, error, proxyUrl !== undefined, skippedProxy);
        const failure = describeUpstreamFailure(error, upstreamUrl, proxyUrl, skippedProxy);
        recordUpstreamCircuitFailure(upstreamUrl, error, proxyUrl !== undefined, failure.message, { isProbe: circuitPermit.isProbe, skipped: skippedProxy });
        if (prepared?.session && !isCountTokensReq) noteUpstreamErrorForTtl(prepared.session);
        const netBreakdown =
            prepared && !isCountTokensReq && req.method !== "GET" && req.method !== "HEAD"
                ? outboundPayloadBreakdown(prepared, opts, route, req.url ?? "")
                : undefined;
        const netShrinkArmed = netBreakdown && prepared
            ? armFailureShrink(prepared, log, "network failure", netBreakdown.armEstimate, {
                payloadEst: netBreakdown.payloadEstimate,
                failureKind: failure.detail.kind,
                error,
            })
            : false;
        rollbackUnsettledNudge(prepared);
        if (prepared?.session && !netShrinkArmed && restoreOutboundContextEstimatesOnAbort(prepared.session, preSendEstimateSnapshot)) {
            markDirty(prepared.session);
        }
        if (prepared && prepared.attachedRetrievals && prepared.attachedRetrievals.length > 0) dropRetrievals(prepared.session, prepared.attachedRetrievals.map((i) => i.ref), "upstream network failure");
        throwOrDeliverPostHoldFailure(
            res,
            prepared,
            opts.streamErrorShape,
            withUpstreamFailure(Object.assign(new Error(`upstream request failed: ${failure.message}`, { cause: error }), { biliTransportFailure: true }), failure.detail),
        );
        return;
    }
    // #987/#1195: arm the one-shot emergency shrink (declared window unchanged,
    // nothing persisted/learned) — extracted so the same-request overflow retry
    // below and the !ok passthrough share it exactly once per request.
    let overflowArmed = false;
    const armOverflowShrink = (info: ContextOverflowInfo): void => {
        if (overflowArmed || !info.isOverflow) return;
        overflowArmed = true;
        const s = prepared!.session;
        let reqModel: string | undefined;
        let rawBody: string | undefined;
        try {
            rawBody = typeof prepared!.body === "string" ? prepared!.body : prepared!.body.toString("utf8");
            const parsedBody = JSON.parse(rawBody) as Record<string, unknown>;
            reqModel = typeof parsedBody.model === "string" && parsedBody.model !== "" ? parsedBody.model : undefined;
        } catch {
            reqModel = undefined;
        }
        if (!reqModel) {
            reqModel =
                typeof prepared!.model === "string" && prepared!.model !== ""
                    ? prepared!.model
                    : typeof prepared!.google?.model === "string" && prepared!.google.model !== ""
                      ? prepared!.google.model
                      : undefined;
        }
        if (info.window) {
            // Arm the emergency shrink at EXACTLY the stated window: the
            // upstream just proved a turn cannot succeed above it, so the
            // next turn's kernel emergency nudge + tool-result truncate
            // must fire. #857: a number the upstream itself stated bounds
            // the payload (never a content estimate). #1839: it is still an
            // ARM, not a billing report — tag it "overflow-arm", never
            // "usage" (the only tier trusted unconditionally);
            // effectiveTokenCount's fast path and the #496 forward-once gate
            // accept it as rescue-grade, everything else usage-gated keeps
            // excluding it. A real usage report on the next successful turn
            // overwrites it.
            //
            // #3738: the armed value must be ≤ the limit the kernel actually
            // JUDGES against, or the arm can never trigger the fold it
            // exists to cause. The kernel judges against reqConfig's
            // output-headroom-RESERVED window, recorded per-request as
            // `session.metadata.reservedContextLimit` (#4205 split the display
            // off into the unreserved `effectiveContextLimit`), e.g. 1,048,576
            // - 256,000 = 792,576 — while `info.window` is the RAW stated
            // window (1,048,576). A
            // live limb hit exactly this: upstream 400 "maximum context
            // length is 1048576 ... you requested 1097304 (841304 in the
            // messages, 256000 in the completion)", the arm sat at 1,048,576
            // which is ABOVE the 792,576 judging limit, so the emergency /
            // over-limit bands read the arm as "still fits" and the client
            // re-sent the same oversized history every turn — 400 forever.
            // Clamping to min(stated, reserved) keeps the arm upstream-truth
            // when the two agree, and only bites when a reservation exists.
            //
            // #3450: when the body states the REJECTED PAYLOAD'S OWN size
            // ("N in the messages"), book THAT as the armed baseline — the
            // window is a ceiling, not a measurement; arming at the ceiling
            // made preflight see "payload ~window, deficit 0" while the real
            // payload sat above its local estimate and the re-forward died.
            // The #3738 clamp then caps that measurement at the judging limit
            // (a stated count exceeds the reserved limit exactly when the
            // completion share pushed the total over the window).
            const measured = typeof info.requestedMessages === "number" && info.requestedMessages > 0 ? info.requestedMessages : undefined;
            const judgingLimit = typeof s.metadata.reservedContextLimit === "number" && s.metadata.reservedContextLimit > 0
                ? s.metadata.reservedContextLimit
                : typeof s.metadata.effectiveContextLimit === "number" && s.metadata.effectiveContextLimit > 0 ? s.metadata.effectiveContextLimit : 0;
            const unclampedBaseline = measured ?? info.window;
            const armedBaseline = judgingLimit > 0 && judgingLimit < unclampedBaseline ? judgingLimit : unclampedBaseline;
            s.stats.lastInputTokens = armedBaseline;
            s.stats.lastInputTokensSource = "overflow-arm";
            // #2313: the rejection came from THIS upstream — stamp the
            // evidence origin so the #1933 F2 route gate (and the #2313
            // probe-forward gate) treat the arm as current-route evidence
            // instead of demoting it against a stale settle origin.
            s.stats.lastInputTokensOrigin = normalizeUpstreamOrigin(upstreamUrl);
            if (typeof reqModel === "string" && reqModel !== "") s.stats.lastInputTokensModel = reqModel;
            // #1110: record the arm SEPARATELY so the side-request guard
            // can read it without ever touching the nudge baseline. The guard
            // keeps the CEILING even when the baseline books a measured or
            // clamped value (#3450) — it must never clamp below what the
            // upstream proved, and it reserves each side request's own output
            // from this value itself, so feeding it a pre-reserved number
            // would double-subtract the headroom.
            s.stats.overflowArmTokens = info.window;
            // #3450: the completion share proves this provider bills OUTPUT
            // against the same wall — remember it so preflight folds against
            // window − completion (the foldable quantity is MESSAGES).
            const reserve = typeof info.requestedCompletion === "number" && info.requestedCompletion > 0 ? info.requestedCompletion : undefined;
            if (reserve !== undefined) {
                s.stats.overflowArmCompletionReserve = reserve;
                // #3450 follow-up: same evidence on the provider's lifetime —
                // the arm retires on the next usage report (#1110), this must
                // not (see provenCompletionReserve). Scoped to the origin+model.
                const provenOrigin = normalizeUpstreamOrigin(upstreamUrl);
                if (provenOrigin !== undefined && reqModel !== undefined) {
                    s.stats.provenCompletionWall = reserve;
                    s.stats.provenCompletionWallOrigin = provenOrigin;
                    s.stats.provenCompletionWallModel = reqModel;
                }
            }
            // #3450: one-time mismatch warning — the upstream-stated window
            // differs from the window bili actually judges on. #4205: compare
            // against the UNRESERVED declaration, so routes that reserve output
            // headroom no longer warn on every arm just because R < N.
            const declaredWindow = typeof s.metadata.effectiveContextLimit === "number" ? s.metadata.effectiveContextLimit : 0;
            if (declaredWindow > 0 && declaredWindow !== info.window && !s.stats.overflowArmMismatchWarned) {
                s.stats.overflowArmMismatchWarned = true;
                log("warn", `[${s.id}] upstream-stated window ${info.window} differs from the declared window in use (${declaredWindow}, model=${reqModel ?? "unknown"}) — folding targets the smallest of the stated window, the declared window and the per-route output reservation; set compress.modelContextLimit if the declaration is wrong (#3450)`);
            }
            log("warn", `[${s.id}] upstream context overflow (model=${reqModel ?? "unknown"}) — window ${info.window} stated upstream${measured !== undefined ? `, rejected payload ~${measured} tokens stated` : ""}${reserve !== undefined ? `, completion reservation ${reserve} tokens` : ""}; armed emergency shrink at ${armedBaseline}${armedBaseline < unclampedBaseline ? ` (clamped to the judging limit ${judgingLimit}, #3738)` : ""}, declared window unchanged (#987)`);
            // #3900/#4079: the stated count is a usage-grade measurement of
            // the exact rejected body (#3450) whose local estimate prepare
            // recorded as the pending k̂ pair — feed it into the SAME ring a
            // usage settle uses, so the estimator learns even on a route that
            // only ever overflows and the next preflight judges "doesn't fit"
            // on the corrected calibre instead of re-forwarding the same body
            // forever. The refold below re-runs prepare and re-notes a fresh
            // pair for the folded body (#1195), so retiring the consumed pair
            // here cannot mispair a later report.
            if (measured !== undefined) settleOverflowCalibration(s, measured, upstreamUrl);
        } else {
            // No window number stated — nothing to learn (and #987
            // removed the learner anyway), but the rejection itself is
            // evidence at the size actually sent: arm at
            // min(declared, payload estimate). A payload BELOW the
            // declared window being rejected means the declaration is
            // wrong (or the upstream is flaky) — arming at the payload's
            // own size never over-triggers, while a payload OVER the
            // declared window arms at the declaration — which is what
            // the #496 image-relay forward-once gate needs to break the
            // #488 400 loop after exactly one rejected forward.
            // #4205: arm against the JUDGING (reserved) window so the #3738
            // invariant holds here too; pre-#4205 persisted sessions carry that
            // value in effectiveContextLimit (the field then held R), hence the
            // fallback.
            const judging = typeof s.metadata.reservedContextLimit === "number" && s.metadata.reservedContextLimit > 0
                ? s.metadata.reservedContextLimit
                : typeof s.metadata.effectiveContextLimit === "number" ? s.metadata.effectiveContextLimit : 0;
            let est = 0;
            try {
                // #1492: same CJK-aware lower bound as armFailureShrink.
                est = defaultCountTokens(rawBody ?? "");
            } catch { est = 0; }
            const arm = Math.max(0, Math.min(judging, Number.isFinite(est) ? est : judging));
            if (arm > 0) {
                s.stats.lastInputTokens = arm;
                // #1839: an estimate promoted to "usage" would enter the nudge
                // denominator unconditionally — tag it "overflow-arm" instead
                // (still accepted by effectiveTokenCount + the #496 gate).
                s.stats.lastInputTokensSource = "overflow-arm";
                s.stats.overflowArmTokens = arm; // #1110: guard reads this, not the baseline
                s.stats.lastInputTokensOrigin = normalizeUpstreamOrigin(upstreamUrl); // #2313: same-route evidence, see the window branch above
                if (typeof reqModel === "string" && reqModel !== "") s.stats.lastInputTokensModel = reqModel;
            }
            log("warn", `[${s.id}] upstream context overflow (window not parseable, model=${reqModel ?? "unknown"}) — armed emergency shrink at ~${arm} tokens (min of judging window ${judging} and payload estimate), nothing learned (#987): ${info.message}`);
        }
        // The armed emergency (lastInputTokens) lives in memory only
        // until scheduled — the error path returns before forward()'s
        // trailing markDirty, so schedule the save HERE or the arm is
        // lost on restart.
        markDirty(s);
    };
    // #1195: a context overflow used to arm the shrink and pass the 400 through
    // verbatim, expecting the NEXT turn to fold — but wire clients treat the
    // error as fatal and end the session. Try a budget-only retry when the
    // provider proves the current input fits. Otherwise refold within this
    // request, with the same budget-only option on the newly measured body.
    if (
        overflowRefold &&
        prepared?.session &&
        (upstreamResult.response.status === 400 || upstreamResult.response.status === 413) &&
        upstreamResult.response.body &&
        res.writable &&
        !res.writableEnded &&
        !res.destroyed
    ) {
        let overflowText: string | null = null;
        try {
            overflowText = (await readStreamToBuffer(upstreamResult.response.body)).toString("utf8");
        } catch {
            overflowText = null;
        }
        if (overflowText !== null) {
            // Rebuild the consumed body (same shape as the role ladder above)
            // so the error path below reads the same bytes verbatim.
            upstreamResult = {
                response: new Response(overflowText, {
                    status: upstreamResult.response.status,
                    statusText: upstreamResult.response.statusText,
                    headers: new Headers(upstreamResult.response.headers),
                }),
                clearTimer: upstreamResult.clearTimer,
                stopIdleTimer: upstreamResult.stopIdleTimer,
            };
            const overflowInfo = inspectContextOverflow(upstreamResult.response.status, overflowText);
            if (overflowInfo.isOverflow) {
                armOverflowShrink(overflowInfo);
                // #3787 follow-up: a NUMBERLESS overflow states no window; the
                // armed baseline (min of declared and the rejected payload's
                // own estimate) is the only ceiling evidence there is. Judging
                // the refold against the DECLARED window made preflight see
                // "already fits" and return an unchanged body — the rescue
                // then only worked when re-render churn happened to change
                // bytes, which byte-stable rebuilds (#3939 ③) eliminate.
                // The arm is BY CONSTRUCTION the rejected payload's own size,
                // so a refold targeting the arm itself leaves nothing to fold
                // (payload == ceiling on every estimate): fold with a 10%
                // margin under it, the same headroom discipline as the arm's
                // own min(declared, est) clamp — the rejection proved the
                // ceiling is below the payload, give the fold real room.
                const s = prepared.session;
                const armedWindow = overflowInfo.window ?? (s.stats.lastInputTokensSource === "overflow-arm" ? Math.floor(s.stats.lastInputTokens * 0.9) : undefined);
                // Keep the latest complete upstream verdict if recovery cannot continue.
                const resendOverflow = async (retryBody: string | Buffer): Promise<ContextOverflowInfo | null> => {
                    const retried = await fetchWithTimeout(upstreamUrl, { ...init, body: finalizeEgress(retryBody) }, undefined, clientAbort.signal);
                    upstreamResult.clearTimer();
                    if (retried.response.ok) {
                        wireBody = retryBody; // #1900: the accepted body is the next wire base
                        upstreamResult = retried;
                        return null;
                    }
                    const retryText = retried.response.body
                        ? await readStreamToBuffer(retried.response.body).then(body => body.toString("utf8"), () => "")
                        : "";
                    upstreamResult = {
                        ...retried,
                        response: new Response(retryText, {
                            status: retried.response.status,
                            statusText: retried.response.statusText,
                            headers: new Headers(retried.response.headers),
                        }),
                    };
                    if (retried.response.status !== 400 && retried.response.status !== 413) {
                        return { isOverflow: false, message: "" };
                    }
                    return inspectContextOverflow(retried.response.status, retryText);
                };
                const mayRetryWithCap = true;
                const resendWithCap = async (recovery: { body: string; cap: number }): Promise<ContextOverflowInfo | null> => {
                    log("info", `[${s.id}] context overflow — retrying with output capped at ${recovery.cap} using upstream's measured input (#1195)`);
                    return resendOverflow(recovery.body);
                };
                try {
                    let rejection: ContextOverflowInfo | null = overflowInfo;
                    const cap = mayRetryWithCap ? capOverflowOutput(wireBody, overflowInfo) : null;
                    if (cap !== null && !clientAbort.signal.aborted) {
                        rejection = await resendWithCap(cap);
                        if (rejection === null) log("info", `[${s.id}] context overflow — budget-only retry accepted (#1195)`);
                    }
                    if (rejection?.isOverflow && !clientAbort.signal.aborted) {
                        // The initial outbound attempt was already rejected with 400
                        // overflow, so strip its un-delivered recovery handle BEFORE
                        // overflowRefold runs preflight folds (preventing preflight
                        // folds from being misattributed to the rejected nudge).
                        if (prepared?.nudgeRecoveryHandle) {
                            rollbackNudgeInject(prepared.session, prepared.nudgeRecoveryHandle);
                            prepared.nudgeRecoveryHandle = undefined;
                        }
                        if (prepared?.session && restorePressureNudgeGate(prepared.session, prepared.pressureNudgeGateRollback)) {
                            prepared.pressureNudgeGateRollback = undefined;
                            markDirty(prepared.session);
                        }
                        if (prepared?.breakerRescueRollback && prepared.session && rollbackBreakerRescued(prepared.session)) {
                            prepared.breakerRescueRollback = false;
                            markDirty(prepared.session);
                        }
                        const epochBeforeRefold = prepared?.session.transient?.foldEpoch ?? 0;
                        const refolded = await overflowRefold(rejection.window ?? armedWindow).catch(() => null);
                        if (refolded) {
                            const retryBody = typeof refolded.body === "string" ? scrubLoneSurrogatesOnWire(refolded.body) : refolded.body;
                            const prevPrepared = prepared;
                            const prevReplay = prevPrepared?.session.transient?.v1ContinuationReplay;
                            prepared = refolded.prepared;
                            bookNudgeForDispatch(prepared);
                            try {
                                rejection = await resendOverflow(retryBody);
                                if (mayRetryWithCap && rejection?.isOverflow && !clientAbort.signal.aborted) {
                                    const foldedCap = capOverflowOutput(retryBody, rejection);
                                    if (foldedCap !== null) rejection = await resendWithCap(foldedCap);
                                }
                            } finally {
                                if (rejection !== null) {
                                    rollbackUnsettledNudge(refolded.prepared, {
                                        restoreStamps: prevPrepared?.nudgeStampsBefore === undefined,
                                        rollbackSysPrompt: false,
                                    });
                                    prepared = prevPrepared;
                                    if (prevPrepared?.session.transient) {
                                        const curReplay = prevPrepared.session.transient.v1ContinuationReplay;
                                        const ownsReplay =
                                            mySendSeq === 0 ||
                                            ((prevPrepared.session.transient.sendSeq ?? 0) === mySendSeq &&
                                                (curReplay === undefined || curReplay.sendSeq === undefined || curReplay.sendSeq === mySendSeq));
                                        if (ownsReplay) {
                                            if (prevReplay !== undefined) prevPrepared.session.transient.v1ContinuationReplay = prevReplay;
                                            else delete prevPrepared.session.transient.v1ContinuationReplay;
                                        }
                                    }
                                } else {
                                    rollbackUnsettledNudge(prevPrepared, { restoreStamps: false, rollbackSysPrompt: false, rollbackPressureGate: false });
                                }
                            }
                            if (rejection === null) {
                                if (epochBeforeRefold === foldEpochAtStart) {
                                    foldEpochAtStart = prepared?.session.transient?.foldEpoch ?? foldEpochAtStart;
                                }
                                log("info", `[${s.id}] context overflow — refolded and re-sent within the same request, upstream accepted (#1195)`);
                            }
                        }
                    }
                } catch {
                    // The most recent buffered rejection answers below.
                }
            }
        }
    }
    // No further overflow refold can run. Release its inbound-only state before
    // consuming a potentially long response; wireBody still owns retry/echo data.
    releaseRequestInput?.();
    releaseRequestInput = undefined;
    overflowRefold = undefined;
    const { response: upstream, clearTimer: clearUpstreamTimer } = upstreamResult;
    try { onUpstreamStatus?.(upstream.status); } catch { /* observational */ }
    // [#1343] / [#1457] On HTTP 2xx, snapshot-commit attached retrievals and
    // corrective notes so an in-turn Round 2 never re-drains them, while
    // retaining a rollback snapshot in case the 2xx body/SSE stream truncates,
    // aborts, or carries an error payload before confirmed completion.
    let pendingRetrievalRollback: CommittedRetrievalRollback | undefined;
    const finalizeAttachedRetrievals = (): void => {
        pendingRetrievalRollback = undefined;
    };
    const rollbackAttachedRetrievals = (reason: string): void => {
        if (!prepared || pendingRetrievalRollback === undefined) return;
        const rb = pendingRetrievalRollback;
        pendingRetrievalRollback = undefined;
        if (rollbackCommittedRetrievals(prepared.session, rb, reason)) {
            markDirty(prepared.session);
        }
    };
    if (prepared && upstream.ok) {
        const aRefs = prepared.attachedRetrievals && prepared.attachedRetrievals.length > 0
            ? prepared.attachedRetrievals.map((i) => i.ref)
            : undefined;
        const noteIds = prepared.attachedRetrievalNoteIds && prepared.attachedRetrievalNoteIds.length > 0
            ? prepared.attachedRetrievalNoteIds
            : undefined;
        if (aRefs || noteIds) {
            pendingRetrievalRollback = commitRetrievalsWithRollback(prepared.session, aRefs, noteIds);
        }
    } else if (prepared && prepared.attachedRetrievals && prepared.attachedRetrievals.length > 0) {
        dropRetrievals(prepared.session, prepared.attachedRetrievals.map((i) => i.ref), `upstream HTTP ${upstream.status}`);
    }
    const respHeaders: Record<string, string> = {};
    const respConnNamed = connectionNamedHeaders(upstream.headers.get("connection") ?? undefined);
    upstream.headers.forEach((v, k) => {
        const lower = k.toLowerCase();
        if (UPSTREAM_HOP_HEADERS.has(lower) || RESPONSE_ONLY_STRIP_HEADERS.has(lower) || respConnNamed.has(lower)) return;
        respHeaders[k] = v;
    });
    if (opts.debug) {
        const respLog: Record<string, string> = {};
        for (const [k, v] of Object.entries(respHeaders)) {
            const masked = maskHeaderForLog(k, v);
            respLog[k] = masked.length > 300 ? masked.slice(0, 300) + "..." : masked;
        }
        log("info", `[${prepared?.session.id ?? "unknown"}] ← upstream response headers: ${JSON.stringify(respLog)}`);
    }
    if (rawBase) {
        try {
            const hdrText = Object.entries(maskHeadersForLog(respHeaders))
                .map(([k, v]) => `${k}: ${v}`)
                .join("\n");
            const resPath = `${rawBase}-RES.txt`;
            fs.writeFileSync(resPath, `${upstream.status}\n${hdrText}\n`);
            log("info", `[debug] RAW response dump: ${resPath}`);
            gcDumpDirIfConfigured(path.dirname(rawBase));
        } catch (err) { logDumpFailure("RES dump", err); }
    }
    // P1.2: if the upstream returned a non-2xx (auth, rate-limit, context too
    // long, ...), do NOT route the error body through the SSE rewriter — it has
    // no SSE events and would be silently swallowed, leaving the client with
    // an empty stream and no idea why. Pass status + body through verbatim.
    // (writeHead is done HERE, only in the error branch, so we never double-
    // write headers when a later branch would also call writeHead.)
    if (!upstream.ok) {
        // Buffer the (small) error body so a context overflow can be detected:
        // when the configured window is wrong (e.g. the 200k fallback for an
        // unknown model on a relay) an upstream 400 is the only reliable signal
        // that the real window is smaller. Learn the window, arm an emergency
        // shrink for the next turn, then pass the error through verbatim. When
        // the #1195 same-request refold above already ran, this is the
        // passthrough of last resort (retry rejected / nothing foldable).
        let errBody: Buffer | null = null;
        if (upstream.body) {
            try {
                errBody = await readStreamToBuffer(upstream.body);
            } catch {
                errBody = null; // body consumed/broken — respond with status only
            }
        }
        const bodyText = errBody ? errBody.toString("utf8") : "";
        let markerlessOverflow = false;
        if (prepared?.session && errBody && !isCountTokensReq) {
            const s = prepared.session;
            const errText = bodyText;
            const info = inspectContextOverflow(upstream.status, errText);
            if (info.isOverflow) {
                armOverflowShrink(info);
            } else if (isMarkerlessOverflowReject(upstream.status, errText)) {
                markerlessOverflow = true;
                // #4452: a 413 IS the payload-size verdict, yet this body carries no
                // parseable marker, so bili's self-heal cannot engage from it — name that
                // here (+ the last meter reading) so a body-rewriting gateway's silent
                // starvation is diagnosable from the log rather than the opaque line
                // further down. Only 413 reaches this branch: an unmarked 400 is the
                // generic malformed/schema-rejected bucket across relays and says nothing
                // about size, so it is never diagnosed as overflow here (see
                // isMarkerlessOverflowReject).
                const est = s.stats.lastInputTokens > 0 ? s.stats.lastInputTokens : 0;
                const win = typeof s.metadata.effectiveContextLimit === "number" && s.metadata.effectiveContextLimit > 0 ? s.metadata.effectiveContextLimit : 0;
                const meterNote = est > 0 && win > 0 ? `; last settled input ~${Math.round(est)} vs effective window ${win}` : "";
                log("warn", `[${s.id}] ← upstream ${upstream.status} carries no parseable overflow marker (an intermediate gateway rewrote the payload-size rejection body?) — bili's overflow self-heal (refold / emergency-shrink / window-learn) CANNOT engage from this rejection${meterNote}; repeated at similar size = calibration-starved route (#4452)`);
            }
        }
        // #604: relay/gateway 5xx — no usage report will arrive, so arm the
        // emergency shrink with a local estimate of the wire body we just sent
        // (see armFailureShrink for the deadlock this breaks). A generic relay
        // error carries no overflow marker or window number, so this is its only
        // self-heal path; a 5xx whose body DOES match an overflow marker was
        // already armed by the overflow path above, and armFailureShrink's
        // overflow-arm guard keeps this estimate from demoting that ceiling (#2484).
        let failureShrinkArmed = false;
        if (prepared?.session && upstream.status >= 500 && !isCountTokensReq) {
            const errBreakdown = outboundPayloadBreakdown(prepared, opts, route, req.url ?? "");
            failureShrinkArmed = armFailureShrink(
                prepared,
                log,
                `upstream ${upstream.status}`,
                errBreakdown.armEstimate,
                { status: upstream.status, bodyText, payloadEst: errBreakdown.payloadEstimate },
            );
        }
        // Non-overflow / transient upstream errors (429, capacity 503/529, low-water
        // 5xx, ordinary non-overflow 4xx) produce no usage report: restore the prior
        // usage-grade anchor so the immediate retry does not trip usageAnchorCycleStale
        // and misjudge the session against an uncalibrated ~3x char upper bound.
        if (
            prepared?.session &&
            !isCountTokensReq &&
            !overflowArmed &&
            !markerlessOverflow &&
            !failureShrinkArmed &&
            restoreOutboundContextEstimatesOnAbort(prepared.session, preSendEstimateSnapshot)
        ) {
            markDirty(prepared.session);
        }
        // #174: always log a non-2xx upstream response (status + request-id +
        // body snippet) — a 4xx/5xx with zero log trace is a diagnostic
        // black hole (issue #2).
        const errSid = prepared?.session.id ?? "unknown";
        const reqId = upstream.headers.get("x-request-id") ?? upstream.headers.get("request-id");
        const reqIdText = reqId ? ` request-id=${reqId}` : "";
        let snippet = bodyText.slice(0, 600).replace(/\s+/g, " ").trim();
        if (bodyText.length > 600) snippet += " …";
        if (!snippet) snippet = "(no body)";
        // #4452: a relay that fans out to several targets answers a total failure
        // with ONE aggregate body whose real cause sits in the LAST attempt's
        // `details.error.message` — past the 600-byte snippet above, so the log
        // showed only "all targets failed". Append that single terminal cause
        // (bounded + credential-scrubbed by the helper; empty when absent, leaving
        // this line byte-identical to before). Read-only: no recovery decision
        // here depends on it.
        const terminalCause = rejectionDiagnosticSuffix(bodyText);
        loggerLog("warn", `[${errSid}] ← upstream ${upstream.status}${reqIdText}: ${snippet}${terminalCause}`);
        if (prepared?.session && !isCountTokensReq && (upstream.status >= 500 || upstream.status === 429)) {
            noteUpstreamErrorForTtl(prepared.session);
        }
        // #7537 (owner ruling 2026-11-22): local estimate-refusals are gone —
        // when the UPSTREAM itself rejects the body as too large, its verdict
        // is authoritative. bili logs its own measurement as evidence and marks
        // the response non-retryable via HEADERS so status-code-driven hosts
        // don't retry-loop an unchanged body the upstream already rejected
        // (burning rate limits). Log always; headers only for non-stream, not-
        // yet-sent responses. The upstream BODY passes through byte-identical:
        // verbatim pass-through is a pinned contract (#1195 B,
        // request-input-lifetime), so no body merge. The anti-loop protection
        // for the truly-doomed payload lives in preflight's evidence branch
        // (deterministic exhaustion against a proven wall → local 413 after
        // the arm stamps, #496/#767/#857).
        const SIZE_ERROR_RE = /request entity too large|payload.*too (large|big)|body too (large|big)|too many (tokens|messages|bytes)|exceeds? (the |a |your )?(maximum|limit|allowed|context)|context (length|window|size)|input is too long|maximum context length|token (limit|count|budget)|content is too long|message\[?s?\]?.*(too long|exceed)/i;
        const upstreamSizeVerdict = upstream.status === 413 || (upstream.status === 400 && SIZE_ERROR_RE.test(bodyText));
        if (prepared && upstreamSizeVerdict) {
            const sizeMeasured = measuredOutbound(prepared);
            const declaredWindow = typeof prepared.session.metadata.effectiveContextLimit === "number" && prepared.session.metadata.effectiveContextLimit > 0
                ? prepared.session.metadata.effectiveContextLimit
                : 0;
            const inboundBytes = typeof wireBody === "string" ? wireBody.length : wireBody ? wireBody.length : 0;
            log("warn", `[${errSid}] upstream size verdict ${upstream.status} (authoritative per #7537): bili measured outbound ~${sizeMeasured?.tokens?.toLocaleString("en-US") ?? "n/a"} TEXT tokens${sizeMeasured?.breakdown ? ` (${measuredBreakdownClause(sizeMeasured.breakdown)})` : ""}, inbound ${inboundBytes.toLocaleString("en-US")} bytes, effective window ${declaredWindow.toLocaleString("en-US")} (model=${prepared.model ?? "unknown"}); marking non-retryable via headers to stop host retry loops — the upstream body passes through verbatim`);
            if (!res.headersSent && req.method !== "GET" && req.method !== "HEAD") {
                respHeaders["x-bili-cause"] = "upstream-size";
                respHeaders["x-bili-retryable"] = "false";
            }
        }
        if (prepared?.session && upstream.status >= 400 && upstream.status < 500) {
            if (prepared.nudgeStampsBefore) rejectNudge(prepared.session, prepared.nudgeStampsBefore, upstream.status);
            rollbackUnsettledNudge(prepared, { restoreStamps: false });
        } else {
            rollbackUnsettledNudge(prepared);
        }
        // #762: persist the exact forwarded body on 4xx (env-gated: BILI_DUMP_4XX=1).
        if (upstream.status >= 400 && upstream.status < 500) {
            dumpRejectedBody(upstream.status, errSid, wireBody);
        }
        if (res.headersSent) {
            // #568: the preflight hold already committed 200 early — the status can no
            // longer change, so deliver the upstream failure in-band (protocol error
            // event for streams; verbatim error body under 200 otherwise).
            if (prepared?.stream) {
                emitStreamError(res, prepared.protocol, `upstream HTTP ${upstream.status}: ${snippet}`, (m) => loggerLog("info", m), opts.streamErrorShape);
            } else {
                try { res.end(errBody ?? undefined); } catch { /* client gone */ }
            }
            clearUpstreamTimer();
            return;
        }
        const errHeaders: Record<string, string> = { ...respHeaders };
        // Drop the upstream framing headers unconditionally: when errBody is
        // present a fixed-length write replaces them, and when errBody is
        // null (broken body stream) the response ends with no body — a
        // content-length/transfer-encoding claiming bytes that never arrive
        // would leave the client on a broken response.
        delete errHeaders["content-length"];
        delete errHeaders["transfer-encoding"];
        res.writeHead(upstream.status, errHeaders);
        res.end(errBody ?? undefined);
        clearUpstreamTimer();
        return;
    }
    // 2xx path: now safe to commit the status + headers, then stream the body.
    // When the #568 hold already committed an early 200, the upstream's own
    // headers (x-request-id etc.) are dropped — informational only.
    if (!res.headersSent) {
        // #4082 negotiated-session protocol: surface the server's own session
        // id so a cooperating client can carry stable identity on retries and
        // model switches (fetch → response carries the id → later fetches send
        // it back). The dsh recall bridge does not need it (it learns at
        // beforeSend), but any client may adopt the header directly.
        if (prepared !== null) respHeaders["x-bili-session"] = prepared.session.id;
        // #5418: the prepare lane's own success-response headers (watermark seq stamp).
        if (prepared !== null && prepared.responseExtraHeaders !== undefined) Object.assign(respHeaders, prepared.responseExtraHeaders);
        res.writeHead(upstream.status, respHeaders);
    }
    if (!upstream.body) {
        rollbackUnsettledNudge(prepared);
        rollbackAttachedRetrievals("upstream empty body");
        res.end();
        clearUpstreamTimer();
        if (prepared?.resetAfterSuccess) {
            log("warn", `[${prepared.session.id}] native compact response had no body; rebase NOT scheduled`);
        } else if (req.method !== "HEAD") {
            // #821: a 2xx with a null body (e.g. upstream answered 204/304) is a
            // SILENT empty response — the client receives zero SSE chunks and
            // reports an "empty stream" with no trace in the log. Name it.
            // HEAD is excluded: a HEAD response carries no body by definition
            // (RFC 9110 §9.3.2), so a 200 HEAD with a null body is normal, not
            // the #821 anomaly — health probes (e.g. HEAD /api/hello) would
            // otherwise log a warn on every request (#7072).
            loggerLog("warn", `[${prepared?.session.id ?? "unknown"}] ← upstream ${upstream.status} returned a null body; responding empty to client`);
        }
        return;
    }
    // #1647: hold the client across streaming-phase silence — upstream pings
    // swallowed by the rewrite/strip pipes, buffered rounds (see
    // beginStreamKeepalive). SSE only: comment injection is framing-safe only
    // where the body is an event stream. Self-clears on res close.
    if (
        prepared?.stream === true &&
        (upstream.headers.get("content-type") ?? "").includes("text/event-stream")
    ) {
        beginStreamKeepalive(res, prepared.session.id, log, prepared.protocol);
    }
    // #1536: origin of the URL fetched for THIS request — cache-invalidation
    // attribution identity shared by the plugin pipes below and the compress
    // loop further down (proxyUrl is the routing CONNECT-proxy, not the
    // endpoint; the outer upstreamOrigin is the configured route target).
    let targetOrigin: string | undefined;
    try { targetOrigin = new URL(upstreamUrl).origin; } catch { targetOrigin = undefined; }
    let dumpRaw: Promise<void> | undefined;
    let responseBody: ReadableStream<Uint8Array> = upstream.body;
    try {
    // #2347: dump the FINAL upstream body for every prepared streaming turn,
    // regardless of rewriter branch — the previous tee sat INSIDE the useRewriter
    // branch, so non-injected turns never dumped (the plugin lane above has its
    // own twin tee before its early return). Must stay AFTER resolveFakeCompletion
    // (it replaces responseBody wholesale; teeing earlier dumps the discarded
    // stream) and BEFORE the branch split.
    if (opts.dumpSse && prepared !== null && prepared.stream && responseBody) {
        const [a, b] = responseBody.tee();
        responseBody = a;
        dumpRaw = dumpStreamToFile(b, opts.dumpSse, `${Date.now()}-${safeSessionId(prepared.session.id)}-raw.sse`);
    }
    // #3129: v1internal response envelope — unwrap upstream frames so every
    // branch below (compress loop, strip pipes, JSON rewriter) reads a standard
    // GenerateContentResponse, and wrap every frame written back to the client
    // (including bili's synthesized acp_status / Compressed markers) into the
    // {"response":...} envelope Antigravity's language_server requires.
    if (v1Active && prepared !== null) {
        installV1ResponseFramer(res);
        if (responseBody) responseBody = v1UnwrapStream(responseBody);
    }
    // We only rewrite when THIS request actually had the compress tool
    // injected (per-request). Non-injected requests (OpenAI title-gen
    // exclusion, ACP_NO_INJECT_TOOL, auto-mode classifier bypass) must NOT
    // enter the compress loop — but their chat SSE still gets render-tag
    // echo stripping (#460) below, so history-borne tags echoed in model
    // prose cannot leak to the client and amplify via its replay.
    const useRewriter =
        prepared !== null &&
        prepared.compressInjected &&
        prepared.processedMessages.length > 0;
    if (!useRewriter || prepared === null) {
        if (prepared !== null && !prepared.sidePassthrough && !isCountTokensReq) {
            if ((prepared.session.transient?.foldEpoch ?? 0) === foldEpochAtStart) {
                if (prepared.session.stats.pendingFoldUsage === true) {
                    prepared.session.stats.pendingFoldUsage = false;
                }
                if (prepared.session.stats.pendingFoldPrune === true) {
                    prepared.session.stats.pendingFoldPrune = false;
                }
            }
        }
        if (prepared !== null && responseBody) {
            const completion = await pipeGoogleWithTagStrip(
                responseBody,
                res,
                prepared.stream,
                (msg) => log("info", `[${prepared.session.id}] ${msg}`),
                { clientAborted: () => clientAbort.signal.aborted, streamErrorShape: opts.streamErrorShape },
            );
            if (!prepared.sidePassthrough && !isCountTokensReq && !clientAbort.signal.aborted && !res.destroyed) {
                if (completion === "clean") {
                    settleTurnBooking(prepared);
                    finalizeAttachedRetrievals();
                    if (
                        prepared.protocol === "google" &&
                        settleGoogleTurnLatches(prepared, { foldHappened: false, commitTails: true, commitNudge: true })
                    ) {
                        markDirty(prepared.session);
                    }
                } else if (completion === "max_tokens") {
                    finalizeAttachedRetrievals();
                    if (
                        prepared.protocol === "google" &&
                        settleGoogleTurnLatches(prepared, { foldHappened: false, commitTails: true, commitNudge: false })
                    ) {
                        markDirty(prepared.session);
                    }
                }
            }
        } else {
            await pipeThrough(responseBody, res);
        }
        return;
    }
    const absorbViewMode = prepared.pluginMode ? "drop-pair" : "inline-summary";
    const ctx: RewriteCtx = {
        core,
        config,
        messages: prepared.originalMessages,
        session: prepared.session,
        log: (msg: string) => log(msg.startsWith("[warn:") ? "warn" : "info", `[${prepared.session.id}] ${msg}`),
        debug: opts.debug,
        lastNudge: prepared.nudge,
        absorbViewMode,
    };
    if (prepared.stream) {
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
        responseBody = wrapRunawayGuard(responseBody);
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
            const baseSystemPrompt = withProjectAttribution(withMcpDialectNote(withMarkerIntegrityNote(withSummaryBudgetNote(buildCompressSystemPrompt(prepared.prompts ?? defaultPrompts, messageTimestampSections(prepared.surface?.promptSections))), visibilityMarkers), prepared.mcpDialectNote === true));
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
                                const bpRes = applyBatchPrunePass(out, {
                                    config: { ...resolvedLoopCfg.batchPrune, snipEnabled: false, idleColdMinutes: 0, idleColdUseCalibratedTtl: false },
                                    ledger: bpLedger,
                                    foldJustCommitted: true,
                                    advanceTurn: false,
                                    cachedPrefixTokens: cachedPrefix,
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
                            settleTurnBooking(prepared);
                            prepared.pendingNudgeLatch = undefined;
                            if (prepared.session.transient?.v1ContinuationReplay) {
                                delete prepared.session.transient.v1ContinuationReplay.pendingNudgeLatch;
                            }
                            const liveIds = new Set(out.map((m) => m.id));
                            if (prepared.pendingTailLatches) {
                                const survivingTails = prepared.pendingTailLatches.filter((e) => liveIds.has(e.anchorId));
                                prepared.pendingTailLatches = survivingTails.length > 0 ? survivingTails : undefined;
                                if (prepared.session.transient?.v1ContinuationReplay) {
                                    if (survivingTails.length > 0) {
                                        prepared.session.transient.v1ContinuationReplay.pendingTailLatches = survivingTails;
                                    } else {
                                        delete prepared.session.transient.v1ContinuationReplay.pendingTailLatches;
                                    }
                                }
                            }
                            if (prepared.pendingMediaTailLatches) {
                                const survivingMediaTails = prepared.pendingMediaTailLatches.filter((e) => liveIds.has(e.anchorId));
                                prepared.pendingMediaTailLatches = survivingMediaTails.length > 0 ? survivingMediaTails : undefined;
                                if (prepared.session.transient?.v1ContinuationReplay) {
                                    if (survivingMediaTails.length > 0) {
                                        prepared.session.transient.v1ContinuationReplay.pendingMediaTailLatches = survivingMediaTails;
                                    } else {
                                        delete prepared.session.transient.v1ContinuationReplay.pendingMediaTailLatches;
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
                        const loopLatched = readAllLatchedEntries(prepared.session.metadata, prepared.session.transient);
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
                        ...(records as BiliMessage[]),
                    ];
                    return prepared.dropReasoning ? prepared.dropReasoning(out) : out;
                });
            };
            const loopDumpDir = opts.dumpSse;
            let baseLoopMessages = prepared.processedMessages.length > 0 ? prepared.processedMessages : prepared.originalMessages;
            let pendingInitNudgeTail: BiliMessage[] = [];
            if (prepared.protocol === "google") {
                const initLatched = readAllLatchedEntries(prepared.session.metadata, prepared.session.transient);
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
            const settleLatchesForOutcome = (commitNudgeOnClean: boolean): void => {
                finalizeAttachedRetrievals();
                if (prepared.protocol !== "google") return;
                const foldHappened = foldCommittedInTurn || compressFoldSignature(prepared.session.state) !== foldSigBeforeTurn;
                if (
                    settleGoogleTurnLatches(prepared, {
                        foldHappened,
                        commitTails: true,
                        commitNudge: commitNudgeOnClean && !foldHappened,
                    })
                ) {
                    markDirty(prepared.session);
                }
            };
            const onTurnCleanComplete = (): void => {
                settleTurnBooking(prepared);
                settleLatchesForOutcome(true);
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
                onTurnCleanComplete,
                onTurnTruncatedComplete: () => {
                    settleLatchesForOutcome(false);
                },
                onTurnDelivered: () => {
                    settleTurnBooking(prepared);
                    settleLatchesForOutcome(false);
                },
                onTurnAbortedOrFailed: () => {
                    rollbackUnsettledNudge(prepared);
                    rollbackAttachedRetrievals(clientAbort.signal.aborted ? "client aborted stream" : "upstream stream truncated");
                },
                visibilityMarkers,
                dumpSse: loopDumpDir ? (name, stream) => dumpStreamToFile(stream, loopDumpDir, name) : undefined,
                imageLearn: { host: upstreamHost(loopBillingUpstream), fp: `${imageBillingFor(opts, loopBillingUpstream)}:${imageTokenCapFor(opts, loopBillingUpstream)}` },
                imageTokensFor: (body) => imageReserveFor(prepared.session, prepared.protocol, body, opts, loopBillingUpstream),
            };
            const loop = runCompressLoop(
                responseBody,
                loopCtx,
                parsedReq,
                {
                    url: upstreamUrl,
                    headers: reqHeaders,
                    model: throttleModel,
                    wireTransform,
                    responseStreamTransform: v1Active ? v1UnwrapStream : undefined,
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
            rollbackUnsettledNudge(prepared);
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
    } else {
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
            if (epochMatchesAtNonStream && prepared.session.stats.pendingFoldPrune === true) prepared.session.stats.pendingFoldPrune = false;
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
                const prevInputForWarn = prepared.session.stats.lastInputTokens;
                if (billed > 0 || reportedCached !== null) {
                    const settleModel = typeof prepared.model === "string" && prepared.model !== "" ? prepared.model
                        : typeof prepared.google?.model === "string" && prepared.google.model !== "" ? prepared.google.model
                        : extractModelFromBody(wireBody);
                    settleUsageReport(prepared.session, { total: billed, reportedCached, output: out, protocol: prepared.protocol, upstream: targetOrigin, creation, model: settleModel, context });
                    if (reportedCached !== null) warnCacheCollapse(prepared.session, billed, reportedCached, prevInputForWarn);
                    const hitPct = reportedCached !== null && billed > 0 ? Math.round((100 * reportedCached) / billed) : undefined;
                    loggerLog("info", `[${prepared.session.id}] [acp-usage] input=${billed} ${hitPct === undefined ? "(no cache report)" : `cached=${reportedCached} (cache hit ${hitPct}%)`}${foldNew ? " fold=new" : ""}${billed <= 0 ? " (zero-total: lastInputTokens kept)" : ""}`);
                } else {
                    diagnoseSuccessWithoutUsage(prepared.session, "proxy-json");
                    releaseNudgeHold(prepared.session);
                }
                if (typeof out === "number") {
                    prepared.session.stats.outputTokens += out;
                    billOutputUsage(prepared.session, out);
                }
                if (thoughts > 0) {
                    prepared.session.stats.thinkingTokens = (prepared.session.stats.thinkingTokens ?? 0) + thoughts;
                }
                let nonStreamValidCompletion = false;
                await withSessionLock(prepared.session, async () => {
                    const foldSigBeforeNonStream = compressFoldSignature(prepared.session.state);
                    await rewriteGoogleJsonResponseAsync(json, ctx, clientAbort.signal);
                    if (prepared.protocol === "google" && !clientAbort.signal.aborted) {
                        const foldHappened = compressFoldSignature(prepared.session.state) !== foldSigBeforeNonStream;
                        const rec = json as Record<string, unknown>;
                        const candidates = Array.isArray(rec.candidates) ? rec.candidates : [];
                        const firstCand = candidates[0] as Record<string, unknown> | undefined;
                        const finishReason = typeof firstCand?.finishReason === "string" ? firstCand.finishReason.toUpperCase() : "";
                        const hasErrorPayload = rec.error !== undefined || candidates.length === 0;
                        const isErrorFinish = NON_CLEAN_ERROR_GOOGLE_FINISH_REASONS.has(finishReason);
                        const isMaxTokens = !hasErrorPayload && finishReason === "MAX_TOKENS";
                        const cleanJsonCompletion = !hasErrorPayload && !isMaxTokens && !isErrorFinish;
                        nonStreamValidCompletion = foldHappened || cleanJsonCompletion;
                        if (nonStreamValidCompletion || isMaxTokens) {
                            finalizeAttachedRetrievals();
                            settleGoogleTurnLatches(prepared, {
                                foldHappened,
                                commitTails: true,
                                commitNudge: !foldHappened && cleanJsonCompletion,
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
                    settleTurnBooking(prepared);
                }
                res.end(JSON.stringify(json));
            } catch {
                res.end(text);
            }
        } finally {
            if (!nonStreamSettled) {
                rollbackUnsettledNudge(prepared);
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
    } finally {
        // #411 safety net: clears on every exit — the early returns above, the
        // rewriter throws, and the fall-through completion. The rewriter paths
        // clear earlier in their own finallys (double-clear is idempotent);
        // this one must sit at the very end so clearing never happens while a
        // live stream still needs the external-abort listener.
        clearUpstreamTimer();
        // #2347: finish the raw-SSE dump before the turn closes — its value is
        // the full upstream tail, which the client may have stopped reading
        // early. Idempotent where the rewriter lane already awaited it in its
        // own finally; this covers the non-rewriter branch's throw paths too.
        if (prepared && !settledPrepared.has(prepared)) {
            rollbackUnsettledNudge(prepared);
        }
        rollbackAttachedRetrievals(clientAbort.signal.aborted ? "client aborted response" : "upstream incomplete response");
        if (dumpRaw) await dumpRaw;
    }
}
