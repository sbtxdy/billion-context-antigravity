import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { type CompressionCore, type Config, type CoreMessage } from "acp-kernel";
import { checkOutboundBody, OutboundBodyTooLargeError } from "../request-body-budget.js";
import { activeAbsorbedResultIds, activeBlockCoveredIds, activeCcrStoredRefs, activeSanctionedRewriteIds, maybeRunInvariantJudge } from "../invariant-judge.js";
import { credentialFingerprint, generationParamFp, lastForwardedBody, noteCalibrationPair, noteForwardedBody, noteForwardedImageFacts, noteInboundMessages, noteOutboundContextEstimates, recordNudgeInject, rollbackNudgeInject, settleNudgeInject, snapshotOutboundContextEstimates, type OutboundEstimateSnapshot } from "../cache-ledger.js";
import { rollbackSystemPromptFingerprint } from "../fold-reconcile.js";
import { type ProxyOptions } from "../config.js";
import type { fetchWithTimeout } from "../fetch-util.js";
import { countImagesInParsedBody, upstreamHost } from "../image-tokens.js";
import { dumpReqAllowed as knobDumpReqAllowed, limitsMaxMessages, rawDumpDir as knobRawDumpDir } from "../knobs.js";
import { gcDumpDirIfConfigured } from "../state-gc.js";
import { CREDENTIAL_HEADER_RE, maskHeaderForLog, maskHeadersForLog, maskUrlForLog } from "../log-mask.js";
import { dumpsDir } from "../paths.js";
import { describeCoreTextDuplication, estimateCoreMessages, estimateCoreMessagesUpperBytes, formatForwardFieldSizes } from "../preflight.js";
import { markDirty, ownedV1ContinuationReplay, restoreNudgeStamps, storeV1ContinuationReplay, V1_CONTINUATION_REPLAY_MAX_TOKENS_TTL_MS } from "../session.js";
import { emitStreamError } from "../stream-error.js";
import { stripV1ContinuationTokens, v1ResponseTokenDigest, wrapV1Internal } from "../v1internal.js";
import { rollbackBreakerRescued } from "../stream.js";
import { safePrefix, safeSuffix, scrubLoneSurrogateEscapesOnJson, scrubLoneSurrogatesOnWire } from "../text-safe.js";
import { proxyDispatcher } from "../upstream-proxy.js";
import { applyEstimateCalibration, currentCalibrationFactor, MIN_ASSUMED_WINDOW_TOKENS, normalizeUpstreamOrigin } from "../util.js";
import { DUMP_PLAINTEXT_BANNER } from "../dump-banner.js";
import { estimateWireOverhead, restorePressureNudgeGate } from "./budget.js";
import { safeSessionId } from "./headers.js";
import { bodyDumpEnabled, logDumpFailure } from "./observability.js";
import type { resolveUpstream } from "./routing.js";
import { imageBillingFor, imageTokenCapFor } from "./image-budget.js";
import { DOOMED_PROBE_ABSOLUTE_BYTES, DOOMED_PROBE_BYTES_PER_TOKEN, measuredBreakdownClause, measuredOutbound, outboundContextEstimates } from "./token-estimate.js";
import { type Prepared } from "./prepared.js";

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

export interface RelayState {
    prepared: Prepared | null;
    wireBody: Buffer | string;
    foldEpochAtStart: number;
    cancelPrefetch?: () => void;
    clientDisconnected: boolean;
    preSendEstimateSnapshot: OutboundEstimateSnapshot | undefined;
    overflowArmed: boolean;
    upstreamResult?: Awaited<ReturnType<typeof fetchWithTimeout>>;
}

export type RelayFetchInit = Omit<RequestInit, "dispatcher"> & { dispatcher?: object };

export interface NudgeBookingTracker {
    book(target: Prepared | null | undefined): void;
    settle(target: Prepared | null | undefined): void;
    rollback(
        target: Prepared | null | undefined,
        rbOpts?: { restoreStamps?: boolean; rollbackSysPrompt?: boolean; rollbackPressureGate?: boolean },
    ): boolean;
    isSettled(target: Prepared): boolean;
}

export function createNudgeBookingTracker(): NudgeBookingTracker {
    const settledPrepared = new WeakSet<Prepared>();
    const rolledBackPrepared = new WeakSet<Prepared>();
    const book = (target: Prepared | null | undefined): void => {
        if (!target?.session || target.sidePassthrough || target.nudgeOutcome !== "injected") return;
        if (target.nudgeRecoveryHandle) return;
        target.nudgeRecoveryHandle = recordNudgeInject(target.session, target.nudge);
    };
    const settle = (target: Prepared | null | undefined): void => {
        if (!target) return;
        settledPrepared.add(target);
        settleNudgeInject(target.nudgeRecoveryHandle);
    };
    const rollback = (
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
    const isSettled = (target: Prepared): boolean => settledPrepared.has(target);
    return { book, settle, rollback, isSettled };
}

export interface V1EgressHelpers {
    observeResponse?: (frame: Record<string, unknown>) => void;
    v1Wrap: (body: string | Buffer, parsed?: Record<string, unknown> | null) => string | Buffer;
    finalizeEgress: (variant: string | Buffer) => string | Buffer;
    wireTransform?: (
        b: Record<string, unknown>,
        loopCoreMessages?: CoreMessage[],
        replayOriginal?: boolean,
        serializedOut?: { wireBodyStr?: string; innerBodyStr?: string },
    ) => Record<string, unknown>;
}

function spliceV1EnvelopeJson(innerJson: string, meta: Record<string, unknown>): string {
    const cleanMeta = "request" in meta ? (({ request: _r, ...rest }) => rest)(meta) : meta;
    const metaJson = scrubLoneSurrogateEscapesOnJson(JSON.stringify(cleanMeta));
    return metaJson === "{}" ? `{"request":${innerJson}}` : `${metaJson.slice(0, -1)},"request":${innerJson}}`;
}

interface CreateV1EgressHelpersInput {
    v1Active: boolean;
    v1Meta?: Record<string, unknown>;
    v1CountTokensEgress: boolean;
    isCountTokensReq: boolean;
    mySendSeq: number;
    getPrepared: () => Prepared | null;
}

export function createV1EgressHelpers(input: CreateV1EgressHelpersInput): V1EgressHelpers {
    const { v1Active, v1Meta, v1CountTokensEgress, isCountTokensReq, mySendSeq, getPrepared } = input;
    const noteV1EgressInner = (innerJson: string, updatedCoreMessages?: CoreMessage[]): void => {
        if (v1CountTokensEgress || isCountTokensReq) return;
        const s = getPrepared();
        if (s === null || s.sidePassthrough) return;
        const prev = ownedV1ContinuationReplay(s.session, mySendSeq);
        const nextProcessed =
            updatedCoreMessages && updatedCoreMessages.length > 0
                ? [...updatedCoreMessages]
                : s.processedMessages.length > 0
                    ? s.processedMessages
                    : prev?.processedMessages;
        const hasMsgs = (nextProcessed !== undefined && nextProcessed.length > 0) || s.originalMessages.length > 0;
        const now = Date.now();
        storeV1ContinuationReplay(s.session, {
            body: innerJson,
            identity: s.v1ReplayIdentity,
            sourceSeq: s.v1ReplaySourceSeq,
            at: now,
            expiresAt: now + V1_CONTINUATION_REPLAY_MAX_TOKENS_TTL_MS,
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
        });
    };
    const observeResponse = v1Active && mySendSeq > 0 ? (frame: Record<string, unknown>) => {
        const digest = v1ResponseTokenDigest(frame);
        if (!digest) return;
        const prepared = getPrepared();
        const replay = prepared && ownedV1ContinuationReplay(prepared.session, mySendSeq);
        if (replay) replay.tokenDigest = digest;
    } : undefined;
    const v1Wrap = (body: string | Buffer, parsed?: Record<string, unknown> | null): string | Buffer => {
        if (!v1Active || v1Meta === undefined || typeof body !== "string" || parsed === null) return body;
        try {
            const inner = parsed ?? (JSON.parse(body) as Record<string, unknown>);
            if (!inner || typeof inner !== "object" || Array.isArray(inner)) return body;
            noteV1EgressInner(body);
            const trimmed = body.trim();
            const scrubbed = scrubLoneSurrogateEscapesOnJson(trimmed);
            const innerJson = scrubbed !== trimmed || scrubbed.includes("\\ufffd")
                ? scrubLoneSurrogateEscapesOnJson(JSON.stringify(inner))
                : scrubbed;
            return spliceV1EnvelopeJson(innerJson, v1Meta);
        } catch {
            return body;
        }
    };
    const finalizeEgress = (variant: string | Buffer): string | Buffer => v1Wrap(variant);
    const wireTransform = v1Active && v1Meta !== undefined
        ? (
            b: Record<string, unknown>,
            loopCoreMessages?: CoreMessage[],
            replayOriginal = false,
            serializedOut?: { wireBodyStr?: string; innerBodyStr?: string },
        ): Record<string, unknown> => {
            if (getPrepared()?.continuationReplay) {
                if (replayOriginal) {
                    if (serializedOut) {
                        const innerJson = scrubLoneSurrogateEscapesOnJson(JSON.stringify(b));
                        serializedOut.innerBodyStr = innerJson;
                        serializedOut.wireBodyStr = spliceV1EnvelopeJson(innerJson, v1Meta);
                    }
                    return wrapV1Internal(b, v1Meta);
                }
                const stripped = stripV1ContinuationTokens(b, v1Meta);
                const innerJson = scrubLoneSurrogateEscapesOnJson(JSON.stringify(stripped.inner));
                noteV1EgressInner(innerJson, loopCoreMessages);
                if (serializedOut) {
                    serializedOut.innerBodyStr = innerJson;
                    serializedOut.wireBodyStr = spliceV1EnvelopeJson(innerJson, stripped.meta);
                }
                return wrapV1Internal(stripped.inner, stripped.meta);
            }
            const innerJson = scrubLoneSurrogateEscapesOnJson(JSON.stringify(b));
            noteV1EgressInner(innerJson, loopCoreMessages);
            if (serializedOut) {
                serializedOut.innerBodyStr = innerJson;
                serializedOut.wireBodyStr = spliceV1EnvelopeJson(innerJson, v1Meta);
            }
            return wrapV1Internal(b, v1Meta);
        }
        : undefined;
    return { v1Wrap, finalizeEgress, wireTransform, observeResponse };
}

interface PrepareOutboundEgressInput {
    req: http.IncomingMessage;
    res: http.ServerResponse;
    opts: ProxyOptions;
    state: RelayState;
    upstreamUrl: string;
    headers: Record<string, string>;
    proxyUrl?: string;
    route?: ReturnType<typeof resolveUpstream>;
    onWireBody?: (body?: Buffer | string) => void;
    v1Helpers: V1EgressHelpers;
    nudgeTracker: NudgeBookingTracker;
    log: (level: string, msg: string) => void;
}

export function prepareOutboundEgress(input: PrepareOutboundEgressInput): { init: RelayFetchInit; rawBase: string; sentParsed: Record<string, unknown> | null } | null {
    const { req, res, opts, state, upstreamUrl, headers, proxyUrl, route, onWireBody, v1Helpers, nudgeTracker, log } = input;
    const prepared = state.prepared;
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
    let parsedWire = typeof state.wireBody === "string" && prepared?.body === state.wireBody ? prepared.parsedBody : undefined;
    if (opts.debug || bodyDumpEnabled()) {
        const wireText = typeof state.wireBody === "string" ? state.wireBody : state.wireBody.toString("utf8");
        try {
            const parsed = parsedWire ??= JSON.parse(wireText);
            if (opts.debug && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                const top = parsed as Record<string, unknown>;
                const wire = top.request && typeof top.request === "object" && !Array.isArray(top.request) && Array.isArray((top.request as Record<string, unknown>).contents)
                    ? (top.request as Record<string, unknown>)
                    : top;
                const rawTools = Array.isArray(wire.tools) ? wire.tools : [];
                const toolNames: string[] = [];
                for (const rawT of rawTools) {
                    if (!rawT || typeof rawT !== "object") continue;
                    const t = rawT as Record<string, unknown>;
                    if (Array.isArray(t.functionDeclarations)) {
                        for (const rawD of t.functionDeclarations) {
                            const d = rawD && typeof rawD === "object" ? (rawD as Record<string, unknown>) : null;
                            toolNames.push(typeof d?.name === "string" ? d.name : "?");
                        }
                    } else {
                        const fn = t.function && typeof t.function === "object" ? (t.function as { name?: string }) : undefined;
                        toolNames.push(fn?.name ?? (typeof t.name === "string" ? t.name : "?"));
                    }
                }
                const msgsCount = Array.isArray(wire.contents)
                    ? wire.contents.length
                    : Array.isArray(wire.messages)
                        ? wire.messages.length
                        : Array.isArray(wire.input)
                            ? wire.input.length
                            : 0;
                const streamFlag = prepared?.stream ?? Boolean(wire.stream);
                const sysMsg = Array.isArray(wire.messages)
                    ? wire.messages.find((m): m is Record<string, unknown> => Boolean(m) && typeof m === "object" && (m as Record<string, unknown>).role === "system")
                    : undefined;
                const sysLen = wire.systemInstruction != null
                    ? JSON.stringify(wire.systemInstruction).length
                    : sysMsg !== undefined
                        ? JSON.stringify(sysMsg.content ?? "").length
                        : 0;
                log("info", `[debug] tools=[${toolNames.join(",")}] msgs=${msgsCount} stream=${streamFlag} system_len=${sysLen}`);
            }
            if (bodyDumpEnabled() && knobDumpReqAllowed()) {
                const dumpDir = dumpsDir();
                try { fs.mkdirSync(dumpDir, { recursive: true }); } catch { /* best-effort */ }
                const sid = prepared?.session.id ?? "unknown";
                const out = path.join(dumpDir, `req-${Date.now()}-${safeSessionId(sid)}.json`);
                try {
                    const pretty = JSON.stringify(parsed, null, 2);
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
                    : typeof state.wireBody === "string"
                      ? state.wireBody
                      : Buffer.from(state.wireBody).toString("utf8");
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
    const sendsBody = req.method !== "GET" && req.method !== "HEAD";
    if (sendsBody && typeof state.wireBody === "string") {
        const scrubbed = scrubLoneSurrogatesOnWire(state.wireBody);
        if (scrubbed !== state.wireBody) parsedWire = undefined;
        state.wireBody = scrubbed;
    }
    // #7587: make telemetry-bloat visible at the point where the final bytes
    // are known. Parsing every request would be wasteful, so this runs only
    // for debug sessions or oversized bodies — exactly the cases where the
    // breakdown pays for itself.
    const wireBytes = typeof state.wireBody === "string" ? Buffer.byteLength(state.wireBody) : state.wireBody.byteLength;
    const reportFieldSizes = opts.debug || wireBytes >= 1024 * 1024;
    if (parsedWire === undefined && (reportFieldSizes || (prepared && sendsBody && !prepared.sidePassthrough))) {
        try {
            parsedWire = JSON.parse(typeof state.wireBody === "string" ? state.wireBody : state.wireBody.toString("utf8"));
        } catch {
            parsedWire = null;
        }
    }
    const sentParsed = parsedWire && typeof parsedWire === "object" && !Array.isArray(parsedWire)
        ? parsedWire as Record<string, unknown> : null;
    if (reportFieldSizes) {
        try {
            const sizes = formatForwardFieldSizes(sentParsed);
            if (sizes) log("info", `[${prepared?.session.id ?? "passthrough"}] [forward] field sizes: ${sizes}`);
        } catch { /* non-JSON bodies keep the existing behavior */ }
    }
    try {
        checkOutboundBody(state.wireBody);
    } catch (err) {
        if (!(err instanceof OutboundBodyTooLargeError)) {
            nudgeTracker.rollback(prepared);
            throw err;
        }
        nudgeTracker.rollback(prepared);
        log("warn", `413: ${err.message}`);
        if (res.headersSent) emitStreamError(res, prepared?.protocol ?? "openai", err.message, undefined, opts.streamErrorShape);
        else {
            res.writeHead(413, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { type: "request_too_large", stage: "forward", message: err.message } }));
        }
        return null;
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
                nudgeTracker.rollback(prepared);
                if (res.headersSent) emitStreamError(res, prepared.protocol, countMessage, undefined, opts.streamErrorShape);
                else {
                    res.writeHead(413, { "content-type": "application/json" });
                    res.end(JSON.stringify({ error: { type: "request_too_large", code: "egress_window_fuse", stage: "forward", message: countMessage, retryable: false } }));
                }
                return null;
            }
            const fuseMeasured = sentParsed ? measuredOutbound({ body: state.wireBody, parsedBody: sentParsed }) : undefined;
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
    const requestBody = sendsBody ? v1Helpers.v1Wrap(state.wireBody, sentParsed) : undefined;
    const init: RelayFetchInit = {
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
    if (prepared && sendsBody && typeof state.wireBody === "string" && sentParsed) {
        let nImages = 0;
        try {
            nImages = countImagesInParsedBody(prepared.protocol, sentParsed);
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
                textSide: estimateCoreMessages(msgs) + estimateWireOverhead(prepared.protocol, sentParsed),
                host: upstreamHost(learnUpstream),
                fp: `${imageBillingFor(opts, learnUpstream)}:${imageTokenCapFor(opts, learnUpstream)}`,
            });
        }
    }
    return { init, rawBase, sentParsed };
}

interface RecordMainSendForensicsInput {
    prepared: Prepared;
    wireBody: string | Buffer;
    sentParsed: Record<string, unknown> | null;
    opts: ProxyOptions;
    upstreamUrl: string;
    headers: Record<string, string>;
    mySendSeq: number;
}

export function recordMainSendForensics(input: RecordMainSendForensicsInput): OutboundEstimateSnapshot | undefined {
    const { prepared, wireBody, sentParsed, opts, upstreamUrl, headers, mySendSeq } = input;
    const sentBody = typeof wireBody === "string" ? wireBody : wireBody.toString("utf8");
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
    const kFactor = currentCalibrationFactor(prepared.session.stats, prepared.billing?.model ?? prepared.model ?? prepared.google?.model);
    const scaledText = applyEstimateCalibration(est.textOverhead, kFactor, prepared.session.stats.calibratedEstimateOrigin, normalizeUpstreamOrigin(upstreamUrl));
    const preSendEstimateSnapshot = snapshotOutboundContextEstimates(prepared.session, mySendSeq > 0 ? mySendSeq : undefined);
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
    return preSendEstimateSnapshot;
}
