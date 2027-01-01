import type http from "node:http";
import { StringDecoder } from "node:string_decoder";
import { type BiliMessage } from "acp-kernel/wire";
import { activeBlockCoveredIds } from "../invariant-judge.js";
import { type ProxyOptions } from "../config.js";
import { acknowledgesGoogleInput } from "../context-feedback.js";
import { log as loggerLog } from "../logger.js";
import { createTagEchoFilter, stripAcpTags } from "../loop/tag-echo-filter.js";
import { emitStreamError } from "../stream-error.js";
import { armV1ContinuationReplayExpiry, ownedV1ContinuationReplay } from "../session.js";
import { createSseFramer, finalizeSseLineEndings, normalizeSseLineEndings } from "../sse-util.js";
import { readThoughtSignature, wrapV1ResponseJson, wrapV1SseFrame } from "../v1internal.js";
import { commitLatchedMediaTail, commitLatchedNudge, commitLatchedTail, effectiveNudgeLatchCap, hasLatchedMediaTailAt, hasLatchedNudgeAt, hasLatchedTailAt, MAX_LATCHED_MEDIA_TAIL_BYTES, MAX_LATCHED_MEDIA_TAILS, MAX_LATCHED_TAIL_CHARS, MAX_LATCHED_TAILS, pruneCoveredLatchedMediaTails, pruneCoveredLatchedNudges, pruneCoveredLatchedTails, readLatchedMediaTails, readLatchedNudges, readLatchedTails } from "../nudge-latch.js";
import { commitCrossFoldRereadAdvisory, REREAD_GUARD_PREFIX } from "../cross-fold-reread.js";
import { awaitDrain } from "./stream-io.js";
import { type Prepared } from "./prepared.js";

export function settleGoogleTurn(
    prepared: Prepared,
    opts: { sendSeq: number; foldHappened: boolean; outcome: "clean" | "truncated" | "fold-only" },
): boolean {
    if (prepared.protocol !== "google" || prepared.sidePassthrough || prepared.countTokensProbe) return false;
    const commitNudge = opts.outcome === "clean" && !opts.foldHappened;
    if (opts.outcome !== "fold-only") armV1ContinuationReplayExpiry(prepared.session, opts.outcome, opts.sendSeq);
    const replay = ownedV1ContinuationReplay(prepared.session, opts.sendSeq);
    const coveredIds = opts.foldHappened ? activeBlockCoveredIds(prepared.session.state) : undefined;
    let mutated = false;
    if (prepared.pendingTailLatches || prepared.pendingMediaTailLatches || replay) {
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
                    // On continuation the attached copy is removed below. Retain
                    // proof that this send already delivered the historical text.
                    if (entry.recallStamp && replay && !replay.sanctionedLatchedTexts?.includes(entry.text)) {
                        replay.sanctionedLatchedTexts = [...(replay.sanctionedLatchedTexts ?? []), entry.text];
                    }
                    const t = prepared.session.transient;
                    if (t?.checkpointHint?.anchorId === entry.anchorId && t.checkpointHint.text === entry.text) delete t.checkpointHint;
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
    if (replay && (opts.foldHappened || commitNudge)) {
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
    if (commitNudge && prepared.pendingNudgeLatch) {
        if (commitLatchedNudge(prepared.session.metadata, prepared.pendingNudgeLatch)) {
            mutated = true;
        } else if (
            !hasLatchedNudgeAt(
                prepared.session.metadata,
                prepared.pendingNudgeLatch.anchorId,
                prepared.pendingNudgeLatch.text,
            )
        ) {
            const cur = readLatchedNudges(prepared.session.metadata);
            const cap = effectiveNudgeLatchCap(prepared.pendingNudgeLatch);
            loggerLog(
                "warn",
                `[${prepared.session.id}] [nudge-latch] nudge latch cap reached (${cur.length}/${cap}; emergency=${Boolean(prepared.pendingNudgeLatch.emergency)}; highPressure=${Boolean(prepared.pendingNudgeLatch.highPressure)}; anchor=${prepared.pendingNudgeLatch.anchorId}) — unlatched nudge may diverge on next turn`,
            );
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
        !Array.isArray(obj.response),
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
            if (p.thought === true || readThoughtSignature(p) !== undefined || typeof p.text !== "string") continue;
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

export const NON_CLEAN_ERROR_GOOGLE_FINISH_REASONS = new Set([
    "ERROR",
    "MALFORMED_FUNCTION_CALL",
    "UNEXPECTED_TOOL_CALL",
    "FAILED",
    "INCOMPLETE",
]);

function inspectGooglePayloadCompletion(obj: Record<string, unknown>): {
    hasError: boolean;
    acceptedInput: boolean;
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
    const first = candidates[0];
    const acceptedInput = !hasError && !errorFinish && first?.error === undefined && acknowledgesGoogleInput(first?.finishReason);
    return { hasError, acceptedInput, validFinish, maxTokens, errorFinish };
}

type GoogleStripOutcome = "clean" | "max_tokens" | "failed";

/** Lightweight #460 tag-echo stripper for non-rewriter Google turns (v1internal
 *  continuation legs, sidePassthrough, or injectTool=false). Leaves untouched frames
 *  byte-verbatim and never mutates session state or billing. */
export async function pipeGoogleWithTagStrip(
    body: ReadableStream<Uint8Array>,
    res: http.ServerResponse,
    isStream: boolean,
    logFn: (msg: string) => void,
    opts?: { clientAborted?: () => boolean; streamErrorShape?: ProxyOptions["streamErrorShape"]; v1Wrapped?: boolean; observeResponse?: (frame: Record<string, unknown>, acceptedInput: boolean) => void },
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
                opts?.observeResponse?.(rec, status.acceptedInput);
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
    let sawWrapped = opts?.v1Wrapped === true;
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
        await writeOut(`data: ${JSON.stringify(sawWrapped ? { response: inner, traceId: "", metadata: {} } : inner)}\n\n`);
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
                opts?.observeResponse?.(rec, status.acceptedInput);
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

const CLAUDE_WIRE_MODEL_RE = /claude/i;
const LOOP_ROUND_PREFIX_RE = /^(acp_loop_r\d+)_/;
const COMPACTED_COMPRESS_ARGS = JSON.stringify({
    content: "[applied — folded summary already materialized in context above]",
});

/** Shrink ephemeral `acp_loop_r<N>_*` frames of a pure committed `compress` round
 *  after `refreshFolded` has already materialized the fold into `acp_summary_b*`.
 *
 *  On Gemini 4 (`v1internal`), appending >2,048 ephemeral tokens on Round 2 and
 *  dropping them on the next client turn causes upstream implicit prefix-cache
 *  eviction of the entire newly-folded `contents` prefix (a double cache miss).
 *  Dropping Round-N thinking and replacing the duplicate full summary inside the
 *  `compress` tool-call arguments with a tiny stub keeps the Round-2 ephemeral
 *  tail well below 2,048 tokens while preserving a valid `functionCall` /
 *  `functionResponse` pair (clearing stale real `thoughtSignature` so
 *  `coreToGoogle`'s `signLeadingFunctionCall` attaches `skip_thought_signature_validator`).
 *
 *  Skipped for Claude-family wire models (which require intact signed thinking)
 *  and for mixed/failed rounds carrying non-compress or uncommitted calls. */
export function compactCommittedCompressLoopRecords(
    records: readonly BiliMessage[],
    opts: { model?: string; isCompressTool?: (toolName: string) => boolean },
): { records: BiliMessage[]; compactedCalls: number; droppedReasoning: number } {
    if (records.length === 0) return { records: [], compactedCalls: 0, droppedReasoning: 0 };
    if (typeof opts.model === "string" && CLAUDE_WIRE_MODEL_RE.test(opts.model)) {
        return { records: records.slice(), compactedCalls: 0, droppedReasoning: 0 };
    }
    const isCompress = opts.isCompressTool ?? ((name: string) => name === "compress");

    const committedCallIds = new Set<string>();
    const committedSuffixKeys = new Set<string>();
    for (const m of records) {
        if (m.contentType !== "tool-result") continue;
        if (typeof m.text !== "string" || !m.text.trimStart().startsWith("[Compressed ")) continue;
        if (m.toolName && !isCompress(m.toolName)) continue;
        if (typeof m.toolCallId === "string" && m.toolCallId.length > 0) {
            committedCallIds.add(m.toolCallId);
        }
        if (typeof m.id === "string") {
            const toolIdx = m.id.indexOf("_tool_");
            if (toolIdx > 0) {
                committedSuffixKeys.add(`${m.id.slice(0, toolIdx)}:${m.id.slice(toolIdx + "_tool_".length)}`);
            }
        }
    }
    if (committedCallIds.size === 0 && committedSuffixKeys.size === 0) {
        return { records: records.slice(), compactedCalls: 0, droppedReasoning: 0 };
    }

    const roundStats = new Map<string, { totalCalls: number; committedCompressCalls: number }>();
    const committedCompressMsgIds = new Set<string>();
    for (const m of records) {
        if (m.contentType !== "tool-call" || typeof m.id !== "string") continue;
        const match = LOOP_ROUND_PREFIX_RE.exec(m.id);
        if (!match) continue;
        const roundPrefix = match[1]!;
        let st = roundStats.get(roundPrefix);
        if (!st) {
            st = { totalCalls: 0, committedCompressCalls: 0 };
            roundStats.set(roundPrefix, st);
        }
        st.totalCalls += 1;
        const nameOk = typeof m.toolName === "string" && isCompress(m.toolName);
        let suffixOk = false;
        const tcIdx = m.id.indexOf("_asst_tc_");
        if (tcIdx > 0) {
            suffixOk = committedSuffixKeys.has(`${m.id.slice(0, tcIdx)}:${m.id.slice(tcIdx + "_asst_tc_".length)}`);
        }
        const idOk = typeof m.toolCallId === "string" && m.toolCallId.length > 0 && committedCallIds.has(m.toolCallId);
        if (nameOk && (idOk || suffixOk)) {
            st.committedCompressCalls += 1;
            committedCompressMsgIds.add(m.id);
        }
    }

    const pureCommittedRounds = new Set<string>();
    for (const [roundPrefix, st] of roundStats) {
        if (st.totalCalls > 0 && st.totalCalls === st.committedCompressCalls) {
            pureCommittedRounds.add(roundPrefix);
        }
    }
    if (pureCommittedRounds.size === 0) {
        return { records: records.slice(), compactedCalls: 0, droppedReasoning: 0 };
    }

    const out: BiliMessage[] = [];
    let compactedCalls = 0;
    let droppedReasoning = 0;
    for (const m of records) {
        const match = typeof m.id === "string" ? LOOP_ROUND_PREFIX_RE.exec(m.id) : null;
        const roundPrefix = match?.[1];
        if (!roundPrefix || !pureCommittedRounds.has(roundPrefix)) {
            out.push(m);
            continue;
        }
        if (
            m.contentType === "reasoning" ||
            m.id.startsWith(`${roundPrefix}_reasoning`) ||
            m.id.startsWith(`${roundPrefix}_asst_sig`)
        ) {
            droppedReasoning += 1;
            continue;
        }
        if (committedCompressMsgIds.has(m.id)) {
            const { googleThoughtSignature: _sig, rawGoogleParts: _raw, ...rest } = m;
            out.push({ ...rest, text: COMPACTED_COMPRESS_ARGS });
            compactedCalls += 1;
            continue;
        }
        if (m.role === "assistant") {
            const { googleThoughtSignature: _sig, rawGoogleParts: _raw, ...rest } = m;
            out.push(rest);
            continue;
        }
        out.push(m);
    }
    return { records: out, compactedCalls, droppedReasoning };
}
