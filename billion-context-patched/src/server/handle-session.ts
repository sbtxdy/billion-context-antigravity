// Session identity resolution, fork/resume lineage adoption, output-budget restoration, and side-lane handling (split from src/server/handle.ts).

import http from "node:http";
import { conversationSignalGoogle, type GoogleRequestBody } from "acp-kernel/wire";
import { resolveCompress, type CompressSettings } from "../compress-settings.js";
import { clientFamilyOf, recordClientUa } from "../client-ua-registry.js";
import { maskUrlsInText } from "../log-mask.js";
import { getSession, markDirty, peekSession, withSessionLock, type Session } from "../session.js";
import { estimateRawBodyTokens } from "../preflight.js";
import { imageTokensInParsedBody } from "../image-tokens.js";
import { recordConflict } from "../conflict-watch.js";
import { getStore } from "../persist.js";
import { enterSessionContext, log as loggerLog } from "../logger.js";
import { affinityToken, clientConversationHeader } from "../session-id.js";
import { prefixAffinity, describeResumeMiss, isColdStartFirstTurn, type AnonymousAffinity } from "../prefix-affinity.js";
import { detectAntigravitySubagentRequest } from "../session-title.js";
import { maybeAdoptForkBlocks, maybeAdoptResume, reconcileDerivedLineage } from "../fork-adoption.js";
import { scheduleAffinityPersist } from "../affinity-persist.js";
import { normalizeUpstreamOrigin, resolveOutputHeadroomCap, shouldReserveOutputHeadroom, type WireProtocol } from "../util.js";
import { imageRescaleEnabled } from "../knobs.js";
import { noteUnresolvedModelSession, UNRESOLVED_MODEL_SESSION_THRESHOLD } from "./context-window.js";
import { NO_IDENTITY_MESSAGE } from "./headers.js";
import { isAudioOutputCall, isServerToolUtilityCall, isSideRequest, isStructuredOutputCall, resolveSideLane, restoreOutputBudget, sideRequestGuard } from "./side-request.js";
import type { CcrSettings } from "../ccr-store.js";
import { forward } from "./relay.js";
import { headerValue } from "./request-io.js";
import { googlePathKind } from "./routing.js";
import { imageBillingFor, imageReserveFor, imageTokenCapFor, resolveKnownOutputCeiling } from "./image-budget.js";
import type { Prepared } from "./prepared.js";
import { logRequestCost } from "./request-cost.js";
import { memProbe, type InboundRequest, type RequestEnv } from "./handle-inbound.js";
import type { InitialWindowConfig } from "./handle-window.js";

// #5608 v3: weakest VERIFIED common-prefix ratio (verifiedPrefix / chainDepth)
// at which a byte-exact MISS may still weakly adopt the closest tracked chain.
// Floor set just below the lowest production telemetry reading in #5608's
// maintainer comments (dsh desktop restart LCP 632/760 ≈ 0.83; others 827/955
// ≈ 0.87, 1395/1523 ≈ 0.92) and far above every measured CI misfire shape
// (head breaks at cell 0–8 of short chains: 0.0–0.67). Only the strictly-
// deeper prefix-break kind is eligible; equal-depth replays (#1486) and
// truncated subviews never adopt weakly regardless of ratio.
const WEAK_ADOPT_MIN_PREFIX_RATIO = 0.8;

// #2986: the derivedFromSessionId link is what keeps a kind child session
// reachable along its parent chain after a restart — without it the shared
// prefix is re-sent whole and over-window requests 503 (the #2985 failure). It
// is established ONCE per child (low write frequency) but markDirty alone only
// persists it on the debounced cadence: a non-graceful exit inside that window
// drops the link and the child is permanently orphaned. Force an immediate
// durable write so the link lands on disk within a tick instead of the debounce
// window. Fire-and-forget on purpose: this runs on the model-request hot path,
// so we must not stall this response or freeze the event loop (unlike
// flushSync's Atomics.wait retry); a failed write logs here and the debounced
// save retries on the next mutation.
function persistLineageLinkNow(session: Session): void {
    void getStore().writeNow(session).catch((err) => {
        loggerLog("warn", `[${session.id}] [lineage] immediate lineage persist failed (${String(err)}); the debounced save will retry (#2986)`);
    });
}

export interface BoundSession {
    session: Session;
    sessionId: string;
    anonAffinity: AnonymousAffinity | null;
    affinity: string | undefined;
    pendingRawInputTokens: number | undefined;
    pendingCcrCfg: CcrSettings | undefined;
    pendingImageRescale: boolean | undefined;
    resolvedHeadroomCompress: CompressSettings;
    headroomCap: number;
}

type SessionBinding = Pick<BoundSession, "session" | "sessionId" | "anonAffinity" | "affinity"> & {
    clientProvided: boolean;
};

function affinityMessageList(parsed: unknown): unknown[] {
    const contents = (parsed as GoogleRequestBody).contents;
    return Array.isArray(contents) ? contents : [];
}

export function bindRequestSession(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    inbound: InboundRequest,
    protocol: WireProtocol,
    env: RequestEnv,
): SessionBinding | undefined {
    const { opts, log } = env;
    const { parsed, upstreamOrigin, v1ConvId } = inbound;

    const sessionHeader = headerValue(req, opts.sessionHeader);
    const clientConv = clientConversationHeader(req.headers);
    const convHeader = clientConv ?? sessionHeader;
    const googleSignal = conversationSignalGoogle(parsed as GoogleRequestBody, convHeader);
    const googleIdentity = {
        value: v1ConvId ?? googleSignal,
        source: v1ConvId || convHeader ? ("header" as const) : ("content-fingerprint" as const),
        clientProvided: !!v1ConvId || !!convHeader,
    };
    const conversation = googleIdentity.value;
    const clientProvided = googleIdentity.clientProvided;
    let anonAffinity: AnonymousAffinity | null = null;
    if (!clientProvided) {
        anonAffinity = prefixAffinity.resolve(affinityMessageList(parsed));
        if (!anonAffinity) {
            log("warn", `400: no stable conversation identity on ${protocol} request → ${maskUrlsInText(upstreamOrigin)}; refusing to create a content-fingerprint session (#286)`);
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { type: "invalid_request_error", message: NO_IDENTITY_MESSAGE } }));
            return;
        }
        if (anonAffinity.via === "simhash" && anonAffinity.adoption) {
            log("info", `[prefix-affinity] simhash adoption: anonymous ${protocol} request → session ${anonAffinity.sessionId} (chain rewritten client-side; ${Math.round(anonAffinity.adoption.coverage * 100)}% of ${anonAffinity.matchedDepth} positions similar, mean Hamming ${anonAffinity.adoption.meanHamming.toFixed(1)} — re-attaching, compression state preserved #2265)`);
            loggerLog("info", `[prefix-affinity] session ${anonAffinity.sessionId} re-attached via simhash alignment (coverage ${Math.round(anonAffinity.adoption.coverage * 100)}%, depth ${anonAffinity.matchedDepth}/${anonAffinity.incomingDepth})`);
        } else if (anonAffinity.matchedDepth > 0) {
            log("info", `[prefix-affinity] anonymous ${protocol} request → session ${anonAffinity.sessionId} (prefix match depth=${anonAffinity.matchedDepth}/${anonAffinity.incomingDepth}, tail=${anonAffinity.tailHash.slice(0, 8)}; fork semantics: diverged histories split on their next request)`);
            loggerLog("info", `[prefix-affinity] session ${anonAffinity.sessionId} matched at depth ${anonAffinity.matchedDepth}/${anonAffinity.incomingDepth} (tail=${anonAffinity.tailHash.slice(0, 8)})`);
        } else {
            const lineage = anonAffinity.lineage ? `; lineage=${anonAffinity.lineage.reason} of ${anonAffinity.lineage.parents.join(",")}` : "";
            log("info", `[prefix-affinity] new anonymous session ${anonAffinity.sessionId} (depth=${anonAffinity.incomingDepth}, tail=${anonAffinity.tailHash.slice(0, 8)}${lineage})`);
            loggerLog("info", `[prefix-affinity] new session ${anonAffinity.sessionId} at depth ${anonAffinity.incomingDepth} (tail=${anonAffinity.tailHash.slice(0, 8)}${lineage})`);
            if (anonAffinity.orphanSuspect !== undefined && anonAffinity.orphanSuspect.length > 0) {
                const suspects = anonAffinity.orphanSuspect.join(", ");
                log("warn", `[prefix-affinity] anonymous ${protocol} replay matches a full history prefix of identified session(s) ${suspects} — possible identity loss; original session state retained (#2791 family)`);
                for (const sid of anonAffinity.orphanSuspect) {
                    const suspect = peekSession(sid);
                    if (!suspect) continue;
                    recordConflict(suspect, "identity-orphan", `anonymous ${protocol} request replayed a verified full history prefix without client identity (incoming depth ${anonAffinity.incomingDepth}); served as ${anonAffinity.sessionId} — possible identity loss, original session state retained (#2791 family)`);
                }
            }
        }
    }
    const sessionId = anonAffinity ? anonAffinity.sessionId : conversation;
    enterSessionContext(sessionId);
    // Two separate uses of the conversation signal:
    //  - `affinity`: a client-supplied identity value forwarded upstream
    //    as x-session-id for sticky-routing / cache pools. Proxy-generated
    //    identities (content fingerprints, pfa-* prefix-affinity ids) stay
    //    internal: affinityToken() returns undefined for them, so a
    //    header-less client (pi) adds no upstream identity (#286).
    //  - `label`: human-readable display in the web UI / stats. We store
    //    ONLY the client's own value (opencode x-session-affinity, codex
    //    body.session_id), so a user can tell at a glance which client
    //    owns a session. Pi sends nothing: prefix-affinity-resolved
    //    sessions get the "prefix-affinity <tail8>" label — suffixed with
    //    the MINT request's tail fragment (#2879) so N parallel anonymous
    //    ledgers stop sharing one identical label, the shape #2847
    //    misread as twin files of a single session. First-write-wins keeps
    //    it stable for the session's life; pre-#2879 sessions keep the
    //    bare label (no migration). Others stay empty ("—" in the UI).
    const bodyIdentity = googleIdentity;
    const affinity = affinityToken(bodyIdentity);
    const clientLabel = bodyIdentity.clientProvided
        ? bodyIdentity.value
        : clientConversationHeader(req.headers);
    const session = getSession(sessionId, { protocol, upstreamOrigin, label: clientLabel ?? (anonAffinity ? `prefix-affinity ${anonAffinity.tailHash.slice(0, 8)}` : undefined) });
    return { session, sessionId, anonAffinity, affinity, clientProvided };
}

export async function prepareSessionAndHandleSideLane(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    inbound: InboundRequest,
    protocol: WireProtocol,
    initial: InitialWindowConfig,
    env: RequestEnv,
    binding: SessionBinding,
): Promise<BoundSession | undefined> {
    const { opts, core, log, instanceId } = env;
    const {
        bodyBuffer,
        parsed,
        urlPath,
        responsesCompact,
        route,
        upstreamOrigin,
        providerDestUrl,
        reqT0,
        bodyDoneT0,
        tunnelDnsMs,
        inboundBytes,
        countTokens,
        v1Meta,
        inboundMsgs,
        requestModel,
        throttleModel,
    } = inbound;
    const { reqConfig, nativeFromFallback, wsSourceForLog, resolvedCcrCfg, reqModelId } = initial;
    const { session, sessionId, anonAffinity, affinity, clientProvided } = binding;
    memProbe(opts.debug, log, sessionId, "inbound-parsed", bodyBuffer.length);
    if (reqModelId !== undefined && wsSourceForLog === "default" && nativeFromFallback
        && noteUnresolvedModelSession(reqModelId, session.id)) {
        log("warn", `[window] model=${reqModelId} still unresolved after ${UNRESOLVED_MODEL_SESSION_THRESHOLD}+ sessions (no table/registry/configured evidence; anonymous default ${reqConfig.modelContextLimit} in force) — declare providers.<upstream>.models.${reqModelId}.context (and .output) to stop sizing against the guess (#5490)`);
    }
    const pendingRawInputTokens =
        parsed !== null && typeof parsed === "object"
            ? estimateRawBodyTokens(parsed) + imageTokensInParsedBody(protocol, parsed, imageBillingFor(opts, upstreamOrigin), imageTokenCapFor(opts, upstreamOrigin))
            : undefined;
    const affinityList = affinityMessageList(parsed);
    const coldStartFirstTurn = isColdStartFirstTurn(affinityList);
    if (anonAffinity) {
        prefixAffinity.note(sessionId, anonAffinity.incomingDepth, anonAffinity.tailHash, anonAffinity.itemHashes, false, anonAffinity.sketches, anonAffinity.userFlags, undefined, anonAffinity.tailFragments);
        scheduleAffinityPersist();
        session.metadata.anonymousPrefixAffinity = {
            depth: anonAffinity.incomingDepth,
            tailHash: anonAffinity.tailHash,
            via: anonAffinity.via,
            ...(anonAffinity.lineage ? { lineage: anonAffinity.lineage } : {}),
        };
    } else if (clientProvided && !coldStartFirstTurn) {
        // #1486: track identified clients' chains once past the cold-start first
        // turn (<= 2 messages cannot reach MIN_RESUME_PREFIX=8 and skipping them
        // keeps ephemeral subagents from hashing/churning trackedChains).
        const fp = prefixAffinity.chainFingerprint(affinityList);
        if (fp) {
            const tracked = prefixAffinity.peekChain(sessionId);
            // #2791: a pre-upgrade (raw-hash) entry is always
            //  re-anchored — its depth counts raw wire messages, not
            //  neutral turns, so the append-only comparison would
            //  misjudge a version migration as a shrink.
            if (!tracked || tracked.hv !== 2 || fp.depth >= tracked.depth) {
                const chainChanged =
                    !tracked ||
                    tracked.hv !== 2 ||
                    fp.depth !== tracked.depth ||
                    fp.tailHash !== tracked.tailHash ||
                    fp.normTailHash !== tracked.normTailHash;
                prefixAffinity.note(sessionId, fp.depth, fp.tailHash, fp.itemHashes, true, undefined, undefined, fp.normTailHash);
                if (chainChanged) scheduleAffinityPersist();
            }
        }
    }
    // Fork block-adoption (#629) and resume-inheritance (#1486): serialize
    // first-turn adoption per session across concurrent initial requests.
    // Skip full-chain resume scan on cold-start <=2-message identified first
    // turns without burning firstTurnInitDone (so a 1-msg side request before a
    // resumed >=8-msg turn still adopts normally).
    const needsFirstTurnAdoption =
        session.stats.requests === 0 &&
        session.transient?.firstTurnInitDone !== true &&
        ((anonAffinity?.via === "new" && anonAffinity.lineage?.reason === "forked") ||
            (clientProvided && !coldStartFirstTurn));
    if (needsFirstTurnAdoption) {
        await withSessionLock(session, async () => {
            if (session.stats.requests !== 0 || session.transient?.firstTurnInitDone === true) return;
            (session.transient ??= {}).firstTurnInitDone = true;
            if (anonAffinity?.via === "new" && anonAffinity.lineage?.reason === "forked") {
                try {
                    await maybeAdoptForkBlocks({
                        session,
                        parentId: anonAffinity.lineage.parents[0]!,
                        protocol,
                        parsed,
                        upstreamOrigin,
                        enabled: opts.forkAdoption === true,
                        log,
                    });
                } catch (err) {
                    log("warn", `[fork-adoption] failed (${String(err)}); continuing with fresh state (#629)`);
                }
            }
            if (clientProvided && !anonAffinity && session.metadata.derivedFromSessionId === undefined && opts.resumeInheritance !== false) {
                const loadParent = (id: string): Session | undefined => peekSession(id) ?? getStore().loadSync(id, { protocol, upstreamOrigin }) ?? undefined;
                let resume: { sessionId: string; sharedDepth: number; via: string } | null = null;
                const derivedParent: string | undefined = undefined;
                if (!resume) {
                    const affinityList = affinityMessageList(parsed);
                    const matched = derivedParent !== undefined
                        ? prefixAffinity.findResumeParentWithin(derivedParent, affinityList, sessionId)
                        : prefixAffinity.findResumeParent(affinityList, sessionId);
                    if (matched) {
                        resume = { sessionId: matched.sessionId, sharedDepth: matched.sharedDepth, via: `${matched.sharedDepth} msg(s) byte-exact prefix` };
                    } else {
                        const miss = derivedParent !== undefined
                            ? prefixAffinity.diagnoseResumeMiss(affinityList, sessionId, derivedParent)
                            : prefixAffinity.diagnoseResumeMiss(affinityList, sessionId);
                        log(miss.best !== undefined ? "info" : "debug", `[${sessionId}] [resume-inheritance] miss: ${describeResumeMiss(miss)} (#4264)`);
                        const b = miss.best;
                        if (b && b.kind === "prefix-break") {
                            const verifiedPrefix = b.firstDivergence === null ? b.chainDepth : b.firstDivergence;
                            const ratio = verifiedPrefix / Math.max(b.chainDepth, 1);
                            if (ratio < WEAK_ADOPT_MIN_PREFIX_RATIO) {
                                log("info", `[${sessionId}] [resume-inheritance] miss: starting fresh — closest chain ${b.sessionId} breaks at cell ${b.firstDivergence}/${b.chainDepth} (verified prefix ${(ratio * 100).toFixed(0)}% < ${(WEAK_ADOPT_MIN_PREFIX_RATIO * 100).toFixed(0)}%); not a verified continuation (#5608)`);
                            } else {
                                const best = b.sessionId;
                                try {
                                    const bestParent = loadParent(best);
                                    if (bestParent && bestParent !== session) {
                                        maybeAdoptResume({
                                            session,
                                            parent: bestParent,
                                            sharedDepth: 0,
                                            protocol,
                                            parsed,
                                            upstreamOrigin,
                                            blocksEnabled: true,
                                            via: "weakly resumed closest chain after byte-exact miss (#5608)",
                                            armBoundaryNull: true,
                                            log,
                                        });
                                    } else {
                                        log("info", `[${sessionId}] [resume-inheritance] miss: closest chain ${best} is not loadable — starting fresh (#5608)`);
                                    }
                                } catch (err) {
                                    log("warn", `[${sessionId}] [resume-inheritance] miss: weak adoption from closest chain ${best} failed (${String(err)}); continuing fresh (#5608)`);
                                }
                            }
                        } else if (b) {
                            log("info", `[${sessionId}] [resume-inheritance] miss: starting fresh — closest chain ${b.sessionId} is a ${b.kind} shape (incoming ${b.incomingDepth} vs chain ${b.chainDepth}); only strictly-deeper verified continuations may be adopted weakly (#5608/#1486)`);
                        }
                    }
                }
                if (resume) {
                    const resumeParent = loadParent(resume.sessionId);
                    if (resumeParent && resumeParent !== session) {
                        session.metadata.derivedFrom = resumeParent.id;
                        session.metadata.derivedFromSessionId = resumeParent.id;
                        markDirty(session);
                        persistLineageLinkNow(session);
                        log("info", `[${sessionId}] [resume-inheritance] ${resume.via} of ${resumeParent.id} — inheriting refs/blocks/lineage (#1486)`);
                        try {
                            maybeAdoptResume({
                                session,
                                parent: resumeParent,
                                sharedDepth: resume.sharedDepth,
                                protocol,
                                parsed,
                                upstreamOrigin,
                                blocksEnabled: true,
                                log,
                            });
                        } catch (err) {
                            log("warn", `[resume-inheritance] failed (${String(err)}); continuing with fresh state (#1486)`);
                        }
                    } else {
                        log("info", `[${sessionId}] [resume-inheritance] matched tracked chain ${resume.sessionId} but the parent session is not loadable — starting fresh (#1486)`);
                    }
                }
            } else if (clientProvided) {
                const skipReason = session.metadata.derivedFromSessionId !== undefined ? "derivedFromSessionId"
                    : session.metadata.publicForkReceipt !== undefined ? "publicForkReceipt"
                    : "resumeInheritance=false";
                log("debug", `[${sessionId}] [resume-inheritance] skipped: ${skipReason} (#4264)`);
            }
        });
    }
    // Cold-loaded derived sessions (sessionWarmMax()=0 skips boot sweep):
    // reconcile parent blocks once on first resident touch before preflight.
    if (
        opts.resumeInheritance !== false
        && session.transient?.derivedReconcileChecked !== true
        && session.state.blocks.length === 0
        && typeof session.metadata.derivedFromSessionId === "string"
        && session.metadata.derivedBlocksAdopted !== true
        && Object.keys(session.state.messageRefs.byRaw).length > 0
    ) {
        await withSessionLock(session, async () => {
            if (
                session.transient?.derivedReconcileChecked === true
                || session.state.blocks.length > 0
                || typeof session.metadata.derivedFromSessionId !== "string"
                || session.metadata.derivedBlocksAdopted === true
                || Object.keys(session.state.messageRefs.byRaw).length === 0
            ) {
                return;
            }
            (session.transient ??= {}).derivedReconcileChecked = true;
            try {
                const adopted = await reconcileDerivedLineage([session], { log, adoptionEnabled: true });
                if (adopted > 0) markDirty(session);
            } catch (err) {
                log("warn", `[lineage-reconcile] cold-load adoption failed for ${session.id} (${err instanceof Error ? err.message : String(err)})`);
            }
        });
    }
    // Launcher-mode binding (#162): prefer identity — claude code sends
    // x-claude-code-session-id on every request, equal to the
    // CLAUDE_CODE_SESSION_ID the MCP shell registered, so binding is
    // race-free. Fall back to the headless pending queue (codex spawn)
    // for the first request that creates a new session.
    recordClientUa(req.headers);
    if (!session.metadata.clientHint) {
        const fam = clientFamilyOf(req.headers);
        if (fam === "antigravity") {
            session.metadata.clientHint = "antigravity";
        } else {
            const uaRaw = req.headers["user-agent"];
            const ua = typeof uaRaw === "string" ? uaRaw : Array.isArray(uaRaw) ? String(uaRaw[0] ?? "") : "";
            if (ua) session.metadata.clientHint = ua.slice(0, 120);
        }
    }
    if (session.metadata.engineLane === undefined) {
        session.metadata.engineLane = "server";
    }
    // [#1333] explicitly derived conversations (pi RLM child, omp fork,
    // opencode subagent: the plugin reported its parent at register)
    // record the parent link once — normally on the child's first request,
    // but the register POST can land AFTER it (the extension flips
    // tools-ready before the register completes), so late requests of the
    // same session may record it (#1362). No state is copied — acp-kernel's
    // syncBlocks deactivates blocks whose source messages are absent from
    // the child's wire, so seeding blocks into an empty-history child never
    // sticks. Instead decompress/search_context fall back to the linked
    // parent chain at read time (src/decompress-shared.ts, depth cap 8).
    // Late binding is harmless (the link copies nothing at link time), so
    // the gate is idempotence, not first-request. Runs AFTER the #1486
    // resume match above: a replay-fork child that already inherited has
    // derivedFromSessionId set and skips this link.
    const pendingCcrCfg = opts.compress.injectTool && resolvedCcrCfg?.enabled === true ? resolvedCcrCfg : undefined;
    const imageRescaleArmed = imageRescaleEnabled() && opts.compress.injectTool;
    const pendingImageRescale = imageRescaleArmed || undefined;
    const demotedSide = false;
    // #2500: Claude Code's WebSearch sub-request is a host-internal utility
    // call under the MAIN session id (single message, every tool a
    // server-executed web_search_/web_fetch_ version). It rides the #388
    // side passthrough below via isSideRequest, and must ALSO skip
    // restoreOutputBudget here — its max_tokens sizes the search response,
    // not a main turn, and seeding outputBudgetHighWater from it would
    // poison the first starved restore (same class as the #1897 skip).
    const serverToolUtility = isServerToolUtilityCall(parsed);
    // #5073: a toolless structured-output request (Hindsight fact extraction)
    // is the same category — a host-internal utility call under the main
    // session id. It rides the #388 side passthrough via isSideRequest, and
    // must ALSO skip restoreOutputBudget here: its max_tokens (64000) sizes
    // the extraction response, not a main turn, and seeding
    // outputBudgetHighWater from it would poison the first starved restore
    // (same class as the #1897/#2500 skip).
    const structuredOutputUtility = isStructuredOutputCall(parsed);
    // #6636: a tool-less audio-output request (TTS on the chat wire) is
    // the same category — a one-shot utility call under the main session
    // id. It rides the #388 side passthrough via isSideRequest, and must
    // ALSO skip restoreOutputBudget here: its max_tokens sizes the
    // spoken reply, not a main turn, and seeding
    // outputBudgetHighWater from it would poison the first starved
    // restore (same class as the #1897/#2500/#5073 skip).
    const audioOutputUtility = isAudioOutputCall(parsed);
    // #546: restore a client-shrunk output budget BEFORE the side gate so a
    // tool-carrying main request re-enters the pipeline at full budget (see
    // restoreOutputBudget for the starvation mechanism). #1665/#1840: the
    // best-known model output ceiling (runtime-info > launcher > declared >
    // registry — resolveKnownOutputCeiling) floors the restore target; a
    // warn fires when no source knows one at all.
    // #1897: demoted side requests are skipped entirely — their budget sizes a
    // utility call (omp titles at a fixed 1024), not a main turn, and seeding
    // outputBudgetHighWater from it would poison the first starved restore
    // (title requests arrive FIRST, at session start). Starved all-bili requests
    // never reach here demoted: stripLeakedBiliTools vetoes them per #546.
    if (!demotedSide && !serverToolUtility && !structuredOutputUtility && !audioOutputUtility) {
        restoreOutputBudget(parsed, session, log, resolveKnownOutputCeiling(req.headers, parsed as Record<string, unknown>, opts.routes, providerDestUrl, opts.sessionHeader, requestModel), false, requestModel);
    }
    // #896: the per-scope output-headroom cap (compress.outputHeadroomMaxPct,
    // three-level merge; default 0.25, aligned with billion-context-pi).
    // Resolved once here so the side-request guard below AND the main-path
    // reservation measure against the SAME capped window.
    const resolvedHeadroomCompress = resolveCompress(opts.routes, providerDestUrl, requestModel ?? (parsed as { model?: string }).model, opts.compress);
    const headroomCap = resolveOutputHeadroomCap(resolvedHeadroomCompress.outputHeadroomMaxPct);
    // #1729: dsh native compaction guard — a compaction summarize call
    // (replayed prefix + COMPACTION_INSTRUCTION as the final user message)
    // is refused BEFORE any pipeline work: not forwarded, kernel state
    // untouched. MARKER-DECISIVE since #2193: message count no longer gates
    // — rc.2 replays the full shadowed region (~1100+ msgs) and the old ≤4
    // bar made the guard silently pass through, letting a checkpoint land
    // and destroy the compression substrate. Protocol coverage (#2360):
    // openai + anthropic + responses lanes are all marker-decisive — the
    // pre-#2360 whitelist short-circuited responses (dsh desktop's actual
    // wire) before the marker was ever examined. Unconditional (#3651
    // removed the #2028 opt-out) — auto pressure, overflow recovery, and
    // manual /compact share one envelope, and a landed checkpoint durably
    // shadows the raw history (irreversible), while every cost of refusing
    // is dsh-side, caught, and recoverable. Runs before the #388
    // side-request lane: the compaction call is a full-budget request, so
    // only this guard can catch it.
    // #6880: declaration-first compaction recognition. The post-#6880 dsh
    // plugin stamps x-bili-plugin-purpose: compaction from the dispatch
    // options itself, so the guard no longer depends on the INSTRUCTION
    // text still matching the tracked template (the #2193 lesson — a
    // stale shape goes silent and permanently loses the substrate). The
    // marker-DECISIVE text check remains as the fallback for pre-#6880
    // installs; dsh-only, like the text path's trust domain.
    const sideIntent = isSideRequest(parsed, undefined, undefined);
    const sideLane = resolveSideLane({ countTokens, responsesCompact, protocol, stripApplied: false, sideIntent, requestAgent: undefined, sideLabel: serverToolUtility ? "server-tool utility call (#2500)" : structuredOutputUtility ? "structured-output utility call (#5073)" : audioOutputUtility ? "audio-output utility call (#6636)" : undefined });
    if (sideLane.lane === "side") {
        // #554: the passthrough below skips EVERY input-side guard by design
        // (#388) — a full-history side request over the window is a
        // guaranteed upstream 400 (and title-gen/probe clients re-issue it,
        // hammering the upstream). Gate on the raw body estimate and fail
        // fast locally instead of forwarding (#301 precedent).
        const reqModel = requestModel;
        // #1110: only a genuine overflow arm bounds the guard — never the
        // nudge baseline (lastInputTokens). A healthy compressed host turn
        // keeps that baseline low, which permanently 413'd an unrelated
        // in-process caller's fixed-size request even though it fit the
        // model's real window. overflowArmTokens is set ONLY by an upstream
        // context-overflow 400 and cleared by the next real usage report.
        const armedForGuard = typeof session.stats.overflowArmTokens === "number" && session.stats.overflowArmTokens > 0 ? session.stats.overflowArmTokens : 0;
        const sideReserveHeadroom = shouldReserveOutputHeadroom(protocol, normalizeUpstreamOrigin(route?.rewrittenUrl ?? upstreamOrigin), requestModel)
            && !(v1Meta !== undefined && resolvedHeadroomCompress.outputHeadroomMaxPct === undefined);
        const guard = sideRequestGuard(parsed, protocol, reqConfig.modelContextLimit, imageBillingFor(opts, route?.rewrittenUrl ?? upstreamOrigin), imageTokenCapFor(opts, route?.rewrittenUrl ?? upstreamOrigin), headroomCap, armedForGuard, imageReserveFor(session, protocol, parsed, opts, route?.rewrittenUrl ?? upstreamOrigin), sideReserveHeadroom);
        if (guard.blocked) {
            log("warn", `[${session.id}] side request (~${guard.estimate} tokens) ≥ effective window ${guard.limit} (model=${reqModel ?? "?"}) — NOT forwarded: guaranteed upstream 400 (side requests bypass preflight by design, #388)`);
            if (!res.headersSent && !res.writableEnded && !res.destroyed) {
                res.writeHead(413, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    error: {
                        type: "server_error",
                        code: "side_request_payload_too_large",
                        message: `side request payload ~${guard.estimate} tokens reaches the effective context window ${guard.limit} (model=${reqModel ?? "unknown"}); NOT forwarded — side requests bypass compression by design (#388). Shrink the conversation or raise the model's context window.`,
                        retryable: false,
                    },
                }));
            }
            logRequestCost(log, session.id, inboundMsgs, inboundBytes, reqT0, undefined, bodyDoneT0, { dnsMs: tunnelDnsMs });
            return;
        }
        const sideReason = sideLane.reason;
        log("info", `[${session.id}] side request (${sideReason}) → passthrough + tag strip only, kernel state untouched`);
        const sideBody = bodyBuffer;
        const sidePrepared: Prepared = {
            body: sideBody,
            session,
            processedMessages: [],
            originalMessages: [],
            protocol,
            model: throttleModel,
            stream: googlePathKind(urlPath) === "stream-generate",
            compressInjected: false,
            sidePassthrough: true,
            sideV1Wrapped: v1Meta !== undefined,
        };
        logRequestCost(log, session.id, inboundMsgs, inboundBytes, reqT0, bodyBuffer, bodyDoneT0, { dnsMs: tunnelDnsMs });
        await forward({ req, res, opts, body: sideBody, prepared: sidePrepared, core, config: reqConfig, log, route, instanceId, affinity });
        return;
    }
    // #2170 measure 4 (runtime canary): every legitimately side-shaped
    // LANE-ELIGIBLE request returned inside the lane above. count_tokens,
    // /responses/compact and session-less (protocol-less) requests are
    // deliberately NOT lane-eligible — they route to their own handling
    // below, so they are excluded here (ework review finding B). If a
    // lane-eligible side-intent or demoted request reaches the full
    // pipeline anyway, the lane contract is broken (the #2157/#2164
    // regression class: side traffic touching kernel state). Count it on
    // the session and say it loudly — with the pure resolveSideLane()
    // this is unreachable by construction; any future drift trips it.
    if (!countTokens && !responsesCompact && protocol !== null && (sideIntent || demotedSide)) {
        session.metadata.sideEffectLeaks = (typeof session.metadata.sideEffectLeaks === "number" ? session.metadata.sideEffectLeaks : 0) + 1;
        log("warn", `[${session.id}] SIDE-EFFECT LEAK (#2170 canary): ${sideLane.reason} request entered the full pipeline — expected the #388 side passthrough; kernel state pollution likely (cf. #2156/#2164)`);
    }

    if (session.stats.requests === 0 && session.metadata.antigravitySubagent === undefined) {
        const subagentInfo = detectAntigravitySubagentRequest(parsed, sessionId);
        if (subagentInfo) {
            session.metadata.antigravitySubagent = true;
            session.metadata.subagentKind = subagentInfo.kind;
            if (subagentInfo.parentSessionId && session.metadata.parentSessionId === undefined) {
                session.metadata.parentSessionId = subagentInfo.parentSessionId;
            }
        }
    }

    return {
        session,
        sessionId,
        anonAffinity,
        affinity,
        pendingRawInputTokens,
        pendingCcrCfg,
        pendingImageRescale,
        resolvedHeadroomCompress,
        headroomCap,
    };
}
