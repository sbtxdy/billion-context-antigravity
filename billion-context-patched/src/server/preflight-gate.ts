import http from "node:http";
import { defaultPrompts, type CompressionCore, type Config, type CoreMessage } from "acp-kernel";
import { noteClientAbort } from "../cache-ledger.js";
import { resolveCompress } from "../compress-settings.js";
import { findRouteKey, type ProxyOptions } from "../config.js";
import { epochConfirmPending } from "../fold-reconcile.js";
import { limitsMaxMessages } from "../knobs.js";
import { maskUrlForLog } from "../log-mask.js";
import {
    describeCoreTextDuplication,
    estimateCoreMessages,
    estimateCoreMessagesUpper,
    estimateCoreMessagesUpperBytes,
    preflightCompress,
    type PreflightDeps,
    type PreflightResult,
} from "../preflight.js";
import { markDirty, setPostRebuildAnchor } from "../session.js";
import { rollbackBreakerRescued } from "../stream.js";
import { applyEstimateCalibration, currentCalibrationFactor, MIN_ASSUMED_WINDOW_TOKENS, normalizeUpstreamOrigin } from "../util.js";
import { imageReserveFor } from "./image-budget.js";
import {
    buildWindowShrinkNote,
    evaluatePostFoldOutcome,
    isPreflightFailFast,
    localRefusalCovers,
    noteLocalRefusal,
    type PreflightFailFast,
} from "./preflight-gate-policy.js";
import type { Prepared } from "./prepared.js";
import { beginPreflightHold, preflightHoldGraceMs, registerRequestAbort, requestAborts } from "./request-liveness.js";
import { buildForwardTarget, type resolveUpstream } from "./routing.js";
import {
    DOOMED_PROBE_ABSOLUTE_BYTES,
    DOOMED_PROBE_BYTES_PER_TOKEN,
    measuredOutbound,
    outboundPayloadBreakdown,
} from "./token-estimate.js";

export { isPreflightFailFast };

/** #5191: per session|model|value dedup for the [arm-judge] line — the
 * session overflow arm's judging wall is session-scoped evidence, unlike the
 * config-derived [headroom] value, so the dedup key carries the session id. */
const armJudgingWallLogged = new Set<string>();
/** One-shot preflight fold gate — per-session "blocked trigger" log dedupe
 *  (managed sessions re-trigger every turn once growth outruns the fold).
 *  Process-lifetime like armJudgingWallLogged; never cleared. Not exported:
 *  used only inside preflightCompressIfNeeded (unused-exports gate #1440 P6). */
const preflightGateBlockedLogged = new Set<string>();

// #247: context exceeds the (new) model's window — usually right after a
// mid-session model switch. The payload would overflow at forward time and
// the reactive nudge could never fire (the request itself is rejected before
// the model sees it), so the session would be stuck. Compress oldest
// compressible ranges first (summarization calls sized to fit the smaller
// window), then rebuild the payload.
export async function preflightCompressIfNeeded(
    prepared: Prepared,
    runPrepare: (internalRebuild?: boolean) => Promise<Prepared>,
    req: http.IncomingMessage,
    _inboundBody: Buffer,
    res: http.ServerResponse,
    opts: ProxyOptions,
    core: CompressionCore,
    config: Config,
    _configuredWindow: number,
    model: string | undefined,
    resolvedNativeWindow: number | undefined,
    windowShrinkReason: "operator" | "codex" | undefined,
    route: ReturnType<typeof resolveUpstream>,
    affinity: string | undefined,
    anonymous: boolean,
    log: (level: string, msg: string) => void,
    instanceId: string,
    v1Meta?: Record<string, unknown>,
    isOverflowRefold = false,
    measureRebuild?: () => number,
): Promise<Prepared | PreflightFailFast> {
    const session = prepared.session;
    // #3450: when an upstream-stated overflow proved this provider bills the
    // COMPLETION against the same wall ("N in the messages, N in the
    // completion"), the foldable quantity is MESSAGES — every payload-vs-wall
    // judgment below runs on window − reservation instead of the raw window.
    // The reservation applies MIN-wise to the stated wall, never subtracted
    // from config.modelContextLimit: handle.ts rewrites that value IN PLACE
    // with the output-headroom reservation (its [headroom] line: "nudge/
    // preflight judge input against ${reserved}"), so subtracting the
    // demonstrated completion share again would count it twice and collapse
    // the wall toward zero whenever a stated count lands on a reserved
    // session (#3450 × #3738 merge regression; case 3 of
    // upstream tests/fix-arm-headroom-clamp.test.ts pins the recovery). In the rare
    // stated-below-declared corner the min() over-folds slightly — the safe
    // direction (availability over context retention).
    const statedWall = typeof session.stats.overflowArmTokens === "number" && session.stats.overflowArmTokens > 0 ? session.stats.overflowArmTokens : 0;
    const completionReserve = typeof session.stats.overflowArmCompletionReserve === "number" && session.stats.overflowArmCompletionReserve > 0 ? session.stats.overflowArmCompletionReserve : 0;
    const limit = completionReserve > 0 && statedWall > 0
        ? Math.max(0, Math.min(config.modelContextLimit, statedWall - completionReserve))
        : config.modelContextLimit;
    // #5191: handle.ts already announced "nudge/preflight judge input against
    // ${reserved}" ([headroom]) — but when THIS session's overflow arm proved the
    // upstream bills the completion share against the same wall (#3450), the
    // judgments below run on min(reserved, statedWall - completionReserve),
    // which can sit BELOW the announced window. An incident log showing two
    // windows with no explanation sent the #5191 reporter chasing config that
    // was never read. State the wall that actually judges, once per
    // session|model|arm-value|headroom-value (the [headroom] number itself
    // moves — the #3450 provider-lifetime proof clamps it later, e.g.
    // 1,086,000 → 894,000 — and each new announcement deserves its own arm
    // note). Reference the #4205 reserved twin, NOT config.modelContextLimit:
    // the post-400 recovery pass reaches this code with modelContextLimit
    // already rewritten to the armed ceiling, which would mislabel the
    // comparison number as the [headroom] window.
    const headroomWindow = typeof session.metadata.reservedContextLimit === "number" && session.metadata.reservedContextLimit > 0
        ? session.metadata.reservedContextLimit
        : config.modelContextLimit;
    if (limit < headroomWindow) {
        const armKey = `${session.id}|${String(model ?? "?")}|${limit}|${headroomWindow}`;
        if (!armJudgingWallLogged.has(armKey)) {
            armJudgingWallLogged.add(armKey);
            log("info", `[arm-judge] upstream overflow proof (stated wall ${statedWall}, ${completionReserve} billed to completion): nudge/preflight judge input against ${limit} — BELOW the [headroom] window ${headroomWindow}; that line does not apply while this arm is live (#3450, #5191)`);
        }
    }
    // #321: codex's local auto-compaction runs at ~90% of its OWN context window,
    // so bili's preflight must stay ahead of that bar to win the race — a 100%
    // trigger lets codex compact first and the ACP lane becomes a backstop.
    // #3686: the lowered bar is HOST policy — it applies only when the requesting
    // host IS codex (a declared plugin host that ships a codex-shaped UA for
    // relay compatibility keeps its full-limit bar).
    const overflowTarget = limit;
    const growthArmed = false;
    const compressionTarget = overflowTarget;
    // A fresh session (id rotated, e.g. after a model switch) has
    // lastInputTokens = 0 while still carrying a full raw history; size the
    // trigger on the real post-fold payload too. outboundPayloadBreakdown is the
    // single source of truth for that size (#1493) — armFailureShrink measures
    // the same quantity so a no-usage failure can't arm lastInputTokens to raw-
    // history scale and fire preflight on a payload that actually fits.
    const { textEstimate, overheadEstimate, imageTokens } = outboundPayloadBreakdown(prepared, opts, route, req.url ?? "");
    const wireMeter: { tokens: number; fuseWindow: number; measure: (view: CoreMessage[]) => number } | undefined = undefined;
    // #553: anonymous requests resolve their session by prefix affinity. After
    // an ACP compression breaks the chain hash, the client's replay mints a NEW
    // session id (a fork) whose lastInputTokens is 0 — yet it carries the full
    // raw history. Judging that on the optimistic chars/4 estimate undercounts
    // code/JSON replays by up to ~4x, so an over-window payload triggers
    // nothing and is forwarded raw (upstream 400 / long-prefill timeout). Judge
    // exactly those sessions by the char-count upper bound (never undershoots;
    // the image/wire floors still apply — #488/#470 postdate the fork).
    // Sessions with a client-provided identity keep the optimistic path: their
    // 0-baseline means a genuinely new conversation or a post-native-compaction
    // replay, both small enough to self-heal via the learned-window path.
    const unknownBaseline = anonymous && session.stats.lastInputTokens <= 0;
    // #1492: floor the trigger on the baseline only while it is authoritative
    // for THIS payload. A usage-grade baseline measures what upstream billed
    // (it can legitimately exceed every local estimate — invisible thinking/
    // cache components). An overflow-armed baseline (#1839 "overflow-arm") is
    // upstream REJECTION evidence at that size — floor it too, or the #1195
    // in-request refold and #987 next-turn fold lose their trigger whenever
    // the payload's own calibrated estimate undershoots. ANY baseline is the
    // best signal when the current payload is unmeasured (kernel transform
    // failed → the outbound IS the raw body). An estimate-sourced failure arm
    // (#604) on a measured (folded) payload describes a different view and
    // must not pull preflight into multi-minute runs over a payload whose own
    // post-fold estimate fits the window.
    const baselineFloorRaw = prepared.processedMessages.length > 0
        ? ((session.stats.lastInputTokensSource === "usage" || session.stats.lastInputTokensSource === "overflow-arm") ? session.stats.lastInputTokens : 0)
        : session.stats.lastInputTokens;
    // #1933 F2: a usage baseline is only authoritative for the route that
    // measured it — provider billing scales differ per upstream (the incident:
    // ~257K local estimate vs 59-63% real usage on one route; after a mid-
    // session model switch the stale cross-route baseline kept arming preflight
    // on payloads the new upstream billed far below the window). Demote to
    // untrusted when the request now routes elsewhere; the payload's own
    // (calibrated) estimate then judges it. Unprovenanced baselines (sessions
    // started before this field existed) keep the legacy behavior.
    let baselineFloor = baselineFloorRaw;
    const currentOrigin = normalizeUpstreamOrigin(route?.upstream);
    const baselineOrigin = normalizeUpstreamOrigin(session.stats.lastInputTokensOrigin);
    if (baselineFloor > 0 && currentOrigin !== undefined && baselineOrigin !== undefined && baselineOrigin !== currentOrigin) {
        log("info", `[${session.id}] preflight usage-baseline ~${baselineFloor} tok was measured on ${maskUrlForLog(baselineOrigin)}, request now routes to ${maskUrlForLog(currentOrigin)} — demoting to untrusted, judging by this payload's own estimate (#1933)`);
        baselineFloor = 0;
    }
    // Identity fast path (2026-11-22 opencode 413 incident): when the server
    // already knows this conversation (identified sid) AND has REAL upstream
    // reality on record for this exact origin+model — a successful usage bill
    // or an overflow-arm rejection, both measured on the same route — the
    // local estimate may no longer VETO a forward. The field incident: the
    // image channel's local estimate ran ~4x over the upstream's actual
    // bill (948,600 estimated vs ~229K billed; the same session's prior turn
    // was ACCEPTED at 824,944 tokens over the 786,432 window), and the
    // estimate-driven doom-math answered 413 while the lane was demonstrably
    // live. Rule: every deterministic doom verdict below is converted into
    // "forward the outbound as configured" — a genuine upstream 400 is
    // absorbed by the existing overflow-arm recovery (armOverflowShrink +
    // post-400 compression), which runs on REAL evidence. The protection
    // chain keeps judging when: anonymous, no prior reality (first request),
    // the ORIGIN changed since the last evidence (#1933 F2 demotion
    // semantics), or the upstream has already stated its overflow wall
    // (#3450 — that wall IS recorded reality and must keep judging). Model
    // changes ARE a demotion: acceptance evidence is per model as well as per
    // origin (#2189 — a bill on claude-big binds nothing for claude-small), so
    // the gate below requires the settlement-stamped model to match this
    // request's model; a model switch since the last evidence closes the fast
    // path and the protection chain judges.
    const evidenceSource = session.stats.lastInputTokensSource;
    const hasUpstreamReality = session.stats.lastInputTokens > 0
        && (evidenceSource === "usage" || evidenceSource === "overflow-arm");
    const evidenceOriginMatch = hasUpstreamReality && currentOrigin !== undefined && baselineOrigin === currentOrigin;
    // Acceptance evidence is per MODEL as well as per origin (#2189: 300k
    // billed on claude-big binds nothing for claude-small on the same lane).
    // The stamp is written at settlement/arming (settleUsageReport, relay arm)
    // — NOT metadata.lastModel, which prepare re-covers with the CURRENT
    // request's model before preflight ever runs. Absent on legacy sessions →
    // demote and let the protection chain judge.
    const evidenceModel = typeof session.stats.lastInputTokensModel === "string" && session.stats.lastInputTokensModel !== "" ? session.stats.lastInputTokensModel : undefined;
    const evidenceModelMatch = evidenceModel !== undefined && typeof model === "string" && model !== "" && evidenceModel === model;
    // The fast path converts ESTIMATE-based doom verdicts — verdicts judged
    // against a window the local estimate says the payload overruns. It must
    // NOT touch sessions where the upstream already declared an overflow wall
    // (statedWall > 0): against a proven wall the protection chain is exact.
    // A payload that genuinely cannot fit costs at most ONE guaranteed 400 —
    // every overflow 400 stamps overflowArmTokens (relay.ts window branch or
    // the unparseable-window fallback), which demotes the next request back
    // to the evidence-judged chain (#4185 test 4 pins this bounded form).
    const trustedForward = !anonymous && hasUpstreamReality && evidenceOriginMatch && evidenceModelMatch && statedWall <= 0;
    if (hasUpstreamReality && !anonymous && !trustedForward) {
        log("info", `[${session.id}] identity fast path demoted: upstream reality ~${session.stats.lastInputTokens} tok (${evidenceSource}) exists on ${maskUrlForLog(baselineOrigin ?? "unprovenanced")} (model ${evidenceModel ?? "unknown"}) but this request routes to ${maskUrlForLog(currentOrigin ?? "unknown")} (model ${typeof model === "string" && model !== "" ? model : "unknown"})${statedWall > 0 ? " and the overflow wall is already stated" : ""} — the protection chain judges this payload`);
    }
    // #1933 F1: scale the local text estimate by the per-route calibration
    // factor k̂ learned from this session's own usage reports (local estimate ÷
    // what upstream actually billed; clamped 0.25–4, two-way since #2366 — see
    // settleUsageReport). Unknown/mismatched origin → raw estimate, i.e. the
    // uncalibrated legacy behavior. #2117 B: the model dimension gates too — a
    // factor learned on another model acts as absent here rather than deciding
    // with a cross-model billing scale (currentCalibrationFactor).
    const kFactor = currentCalibrationFactor(session.stats, session.metadata?.lastModel);
    const kOrigin = session.stats.calibratedEstimateOrigin;
    const calibratedText = applyEstimateCalibration(textEstimate + overheadEstimate, kFactor, kOrigin, currentOrigin);
    const calibratedPayload = calibratedText + imageTokens;
    const tokenCount = unknownBaseline
        ? estimateCoreMessagesUpper(prepared.processedMessages) + overheadEstimate + imageTokens
        : Math.max(baselineFloor, calibratedPayload);
    // #1843 dual-channel accounting: the trigger runs on the TEXT channel —
    // text vs `target − imageReserve`. Exact algebraic rewrite of the old
    // total-view trigger: subtracting the constant reserve from both sides of
    // max(B, T + R) >= C gives max(B − R, T) >= C − R, and flooring the
    // baseline projection at zero only matters when C − R < 0 — a case where
    // the old trigger fired unconditionally anyway (images alone clear the
    // whole window). Which requests fire is unchanged; what changes is what
    // can MOVE the decision: an image-estimate error (±15x on non-pixel-tile
    // upstreams, #1800) can no longer arm preflight over a text payload that
    // fits, nor keep it armed after the text has been folded down.
    const textChannel = unknownBaseline
        ? estimateCoreMessagesUpper(prepared.processedMessages) + overheadEstimate
        : calibratedText;
    const textBudget = Math.max(0, compressionTarget - imageTokens);
    const decisionTrigger = Math.max(Math.max(0, baselineFloor - imageTokens), textChannel);
    // [#3444] expected-benefit gate for growth folds: once the payload sits at
    // the (possibly floor-raised) target, every further request re-crosses it
    // with only marginal new content — folding that burns a full external-
    // summary round trip to save less than its fixed cost. Require the text
    // channel to exceed the budget by at least AUTO_FOLD_MIN_BENEFIT_TOKENS
    // before arming; below that the payload fits the window by definition and
    // forwards as-is until enough material accrues. Classic overflow preflight
    // is untouched (its bar is the window itself — there, firing is mandatory).
    // Image-dominant payloads keep the original unconditional arm: images are
    // not foldable, so their overage is not "expected benefit" at all.
    const growthWorthIt = true;
    const triggerFires = wireMeter !== undefined || growthWorthIt && (imageTokens >= compressionTarget || decisionTrigger >= textBudget);
    // #2283 sub-defect 2: pair upstream billing with the same-payload local estimate on
    // EVERY request (not only when preflight triggers) — the offline data source for the
    // chars/4 deviation distribution behind the #2273 RC2 calibration decision.
    if (opts.debug) {
        const billed = session.stats.lastInputTokens > 0 && session.stats.lastInputTokensSource === "usage" ? session.stats.lastInputTokens : "none";
        log("debug", `[${session.id}] [usage-vs-est] upstream-billed=${billed} est=${Math.round(textEstimate)} k̂=${kFactor !== undefined ? kFactor.toFixed(2) : "n/a"} route=${currentOrigin === undefined ? "?" : maskUrlForLog(currentOrigin)} model=${model ?? "?"} baseline-grade=${session.stats.lastInputTokensSource ?? "none"} (#2283)`);
    }
    // #5000 item 2: the COUNT dimension — a hard upstream wire constraint on
    // the messages[] array length that no byte/token estimate can express.
    // #5000's 55.2 MiB / 26,903-message session cleared EVERY size gate (core
    // text 1.44 MiB, 2 MiB absolute floor, egress byte floor) and died at the
    // upstream with the count error. The limit is per-upstream: operators opt
    // in with BILI_MAX_MESSAGES (or network.maxMessages); 0 = disabled (no
    // global default — a wrong value must not false-block lanes whose
    // upstream has no count limit). Doom-only: folding cannot close a
    // 21,903-message gap inside one preflight round budget (the planner is
    // token-benefit-driven, #3444), and the actionable remedy is client-side
    // (restart / rewind). Runs BEFORE the trigger guard: a token-fit
    // 6,000-message body never triggers preflight yet still 400s upstream —
    // that IS the #5000 case.
    const maxMessages = limitsMaxMessages();
    if (maxMessages > 0) {
        const msgCount = prepared.processedMessages.length > 0 ? prepared.processedMessages.length : prepared.originalMessages.length;
        if (msgCount > maxMessages) {
            const gap = msgCount - maxMessages;
            const countMessage = `message count ${msgCount.toLocaleString("en-US")} exceeds the upstream wire limit ${maxMessages.toLocaleString("en-US")} (COUNT dimension — the messages[] array length is a hard upstream constraint that no byte/token estimate expresses, #5000: a 26,903-message session cleared every size gate and died at the upstream). Folding cannot close ~${gap.toLocaleString("en-US")} messages inside one preflight; reduce the session history — restart the session or rewind to an earlier point — and retry.`;
            log("error", `[${session.id}] preflight fail-fast 413 (retryable=false, count gate): ${countMessage}`);
            noteLocalRefusal(session, currentOrigin, model, limit);
            return { failFast: true, status: 413, message: countMessage, retryable: false, respond: !res.writableEnded };
        }
    }
    if (limit <= 0 || !model || !triggerFires) return prepared;
    // One-shot fold gate: proxy-driven preflight folding gets exactly ONE
    // effective attempt per session lifecycle. Once the session has been
    // compressed by bili (a committed fold) or its fold attempt was aborted
    // by a client disconnect, the trigger forwards as-is. (Fork children of a
    // managed session inherit the committed count — upstream src/plugin.ts
    // fork-session — so they are born managed and never spend their own shot;
    // their growth is covered by #1195 + the model-side compress tool.) Why: a slow
    // self-summarizer + a client stream watchdog (~300s) turn repeated
    // triggers into a never-shrinking abort loop (2026-11-22 incident:
    // nine preflight runs of the same ~77K payload, each a 3.5-4 min
    // self-summary, each aborted at exactly +300.0s, payload identical on
    // every retry). Fast summary failures (429/400/empty) do NOT spend the
    // shot — the #726/#4079 contract keeps re-running the walk on
    // transient summary outages. After the shot is spent, overflow recovery
    // stays with #1195 in-request refold and the egress fuse, and
    // steady-state growth is the model's job via the compress tool
    // (nudge path) — not another proxy-side multi-minute summary.
    // #3641/#6069 epoch exception: while the epoch-confirm latch is pending,
    // the resent history shares nothing with the fold substrate (wholesale
    // replacement) — the committed folds belong to the REPLACED epoch and are
    // suspended exactly like folding itself (preflight pauses/resumes on the
    // same latch, src/preflight.ts). The new epoch gets its own one-shot
    // attempt: its spent state is re-armed at the latch site (fold-reconcile),
    // and once the new fold commits the latch clears on the first clean pass,
    // so this gate blocks again on the fresh committed count.
    const epochReplaced = epochConfirmPending(session);
    const compressionCommitted = !epochReplaced && (session.state.stats?.compressionCount ?? 0) > 0;
    const preflightSpent = (session.stats.preflightRuns ?? 0) > 0;
    if (!isOverflowRefold && (compressionCommitted || preflightSpent)) {
        if (!preflightGateBlockedLogged.has(session.id)) {
            preflightGateBlockedLogged.add(session.id);
            log("warn", `[${session.id}] preflight trigger fired but the session's one-shot fold is already spent (${compressionCommitted ? `session compression-managed (${session.state.stats?.compressionCount} committed fold(s))` : "an earlier fold attempt was aborted by a client disconnect"}) — forwarding as-is; overflow recovery stays with #1195 in-request refold and the egress fuse`);
        }
        return prepared;
    }
    // #3846: an earlier local 413 for THIS origin+model at an equal or wider
    // window is independent evidence the payload cannot fit here — the
    // forward-once escapes below must not re-bet the estimator guess. Fitting
    // payloads are unaffected (they never reach an escape hatch); another
    // origin/model or a larger window judges fresh, exactly like the #1933 F2
    // baseline demotion does.
    const localRefusalHere = localRefusalCovers(session.metadata, currentOrigin, model, limit);
    // #2313: an estimate may not block the forward. The trigger above can
    // fire on the calibrated chars/4 estimate alone; when the current
    // upstream's billing scale diverges from the estimator's caliber
    // (incident #2313: a local OpenAI-compatible shim billed ~200 B/token —
    // the trigger read 7.3M-10.3M against a real 305K input, ~24-34x over),
    // calibration cannot correct it (k̂ is two-way since #2366 but clamped
    // 0.25-4, and a 24-34x shim sits far outside the clamp; consistent
    // samples below CALIBRATION_SAMPLE_MIN are discarded), so
    // estimate-driven folding demands unreachable targets, cannot finish
    // inside client stream patience (~300s idle abort), and never lets a
    // forward through — 0 successful forwards in 12h while every failed
    // turn ratchets the estimate-sourced meter higher: the livelock. Rule:
    // when the session carries a nonzero baseline NONE of which is upstream
    // evidence for THIS route (estimate-sourced, or usage/overflow-arm
    // demoted by #1933 F2 — in both cases baselineFloor === 0), forward once
    // and let the upstream arbitrate size instead of folding first: success
    // settles a usage baseline, a 4xx overflow arms one (armOverflowShrink
    // stamps the evidence origin so the arm survives F2 on this route).
    // Either outcome re-arms honest metering and fail-fast semantics resume
    // from the next request. Generalizes the #496/#1800 forward-once image
    // arbitration to the estimate channel. Fresh sessions
    // (lastInputTokens <= 0 / unknownBaseline #553) keep the fold-first
    // judgment — they hold no known-wrong meter to replace.
    // [#autoFold] a growth trigger is operator intent, not a billing guess —
    // it never needs upstream evidence and must fold on the FIRST armed
    // request, so the #2313 estimate-only forward-once never skips it.
    // #7537: the shrink note now rides the FORWARD warns (the local size 413s
    // are gone) — same gate as the failFast closure: windowShrinkReason is set
    // ONLY by the operator-override and codex-align paths (#736/#737).
    const shrinkNote = buildWindowShrinkNote({
        reason: windowShrinkReason,
        limit,
        nativeWindow: resolvedNativeWindow,
        routeMissedConfigured: Object.keys(opts.routes).length > 0 && findRouteKey(opts.routes, route?.rewrittenUrl) === undefined,
        upstreamEndpoint: route?.rewrittenUrl,
        knownKeys: Object.keys(opts.routes),
    });
    const probeForEvidence = !isOverflowRefold && !growthArmed && !unknownBaseline && session.stats.lastInputTokens > 0 && baselineFloor <= 0 && prepared.processedMessages.length > 0;
    if (probeForEvidence && !wireMeter) {
        // #2490: mathematically-doomed probe guard. The forward-once below bets
        // one request on "the estimator might be wrong about size"; that bet has
        // positive expected value only while SOME tokenizer could make the
        // payload fit. Price the bet in UTF-8 BYTES of the core text against TWO
        // bars — window×7.5 (densest live-route billing observed: ~6.8 B/token,
        // #2122's calibrated shim) AND an absolute 2MB floor. The floor keeps
        // synthetic-but-legal dense payloads probing (the #1001 rewrite test
        // rides 86KB at 8.6 B/tok against a 10K window — repetitive text real
        // tokenizers DO compress past 7.5 B/token): below 2MB the probe costs
        // one small request and density assumptions deserve the benefit of the
        // doubt; past it (incident #2490: a 7.5MB single assistant turn against
        // a 1M window) forwarding "for evidence" is a guaranteed 400 with a
        // multi-MB body, not an experiment — fail fast with the byte math so
        // the operator can verify it by hand. Bytes, not chars: CJK monsters
        // are char-cheap (1 char ≈ 1 token already) but byte-doomed; every legit
        // fitting English payload sits ~4× under the ratio bar.
        // #5000/#4543: this probe gate keeps the #2490 byte-floor contract
        // (7.5 B/tok = the densest REAL billing observed, the most conservative
        // density; the 2MB absolute keeps experiment-sized payloads probing —
        // the #1001 shape, where real tokenizers compress past any byte-ratio
        // bar, must stay able to bet one request and settle a usage baseline).
        // A measured-token tier lives at the gates where a forward is
        // arbitration of a body preflight already tried to shrink: the #1839
        // forward-once arm below, the #3146/#4185 post-fold block further down,
        // and the egress fuse in relay.ts. A probe that the local egress fuse
        // would block cannot acquire upstream evidence: use the normal fold
        // path instead, without recording a persistent route refusal.
        const coreTextBytes = estimateCoreMessagesUpperBytes(prepared.processedMessages);
        if (coreTextBytes > Math.max(DOOMED_PROBE_ABSOLUTE_BYTES, limit * DOOMED_PROBE_BYTES_PER_TOKEN)) {
            // #7537 (owner ruling 2026-11-22): NO estimate-based refusal. The
            // doom math is a local guess multiplied by a window value that is
            // itself often wrong (fallback windows, #7205) — refusing on their
            // product killed requests that would have succeeded (#7167/#7382/
            // #2490/#2847 family). Forward the probe and let the UPSTREAM
            // answer with its own real numbers; bili logs the local
            // measurement as evidence next to the passthrough (see the
            // upstream size-error annotation in relay.ts, same issue).
            log("warn", `[${session.id}] preflight size profile: core text alone ~${coreTextBytes} bytes (≥ ~${Math.ceil(coreTextBytes / DOOMED_PROBE_BYTES_PER_TOKEN)} tok at the densest observed density, #2122) vs window ${limit} (model=${model}${trustedForward ? `; upstream reality ~${session.stats.lastInputTokens} tok, ${evidenceSource}` : ""}) — forwarding per #7537 (no local estimate-refusal); the upstream's own size verdict is authoritative${shrinkNote}`);
            log("info", `[${session.id}] preflight forward core-text profile: ${describeCoreTextDuplication(prepared.processedMessages)}`);
            return prepared;
        }
        const declaredWindow = typeof session.metadata.effectiveContextLimit === "number" && session.metadata.effectiveContextLimit > 0
            ? session.metadata.effectiveContextLimit : 0;
        const probeMeasurement = declaredWindow > 0 && !prepared.sidePassthrough && req.method !== "GET" && req.method !== "HEAD"
            ? measuredOutbound(prepared) : undefined;
        const probeBlockedByEgress = probeMeasurement !== undefined
            && probeMeasurement.tokens > Math.max(declaredWindow, MIN_ASSUMED_WINDOW_TOKENS);
        if (localRefusalHere) {
            // #3846: bili already refused this scope locally — the estimate-only
            // bet is spent. Fall through to fold/fail-fast instead of re-forwarding.
            log("warn", `[${session.id}] preflight trigger fired on estimate only (~${Math.round(textChannel)} text + ~${imageTokens} image vs window ${limit}) but this origin/model was locally refused (413) at an equal or wider window — NOT re-forwarding for evidence; falling through to fold/fail-fast (#3846)`);
        } else if (probeBlockedByEgress) {
            log("info", `[${session.id}] estimate-only probe would be refused by the local egress window fuse (~${Math.round(probeMeasurement!.tokens)} tokens); folding before forwarding instead of probing (#2313/#4079)`);
        } else {
            log("info", `[${session.id}] preflight trigger fired on estimate only (~${Math.round(textChannel)} text + ~${imageTokens} image vs window ${limit}); baseline ${session.stats.lastInputTokens} (${session.stats.lastInputTokensSource ?? "unprovenanced"}) carries no current-route upstream evidence — forwarding once to acquire usage/overflow evidence before compressing (#2313)`);
            return prepared;
        }
    }
    // #3146: judge fit on the calibrated CJK-aware estimate for EVERY regime —
    // the char-count bound (tokenCount) is the TRIGGER arm only. Judging fit on
    // it made a fresh session whose real size fits the window read as over-window
    // and fail-fast on the early no-compressible-ranges path below (#3146).
    const payloadFitsWindow = calibratedPayload < limit && !wireMeter;
    // #496 forward-once-then-learn: the default image cost (base64/4) matches byte
    // relays (#488) but overestimates pixel-tile upstreams (a 400KB JPEG ≈ 1.6K real
    // tokens, not ~133K), so an image-dominated payload can clear the window on ESTIMATE
    // alone. When images are the sole over-window component (text fits) and we hold no
    // upstream overflow evidence, forward once and let the upstream arbitrate billing:
    // tile upstreams accept it; byte relays reject it (400) → the rejection
    // arms the emergency shrink (at the stated window, or the declared one
    // when the body carries no number) → later requests fail-fast.
    // #488's 400 loop stays broken (exactly one rejected forward). Evidence signals:
    // A usage-grounded or overflow-armed baseline ≥ window is evidence (#1839:
    // "overflow-arm" IS upstream overflow evidence — the rejection itself
    // proved the payload overflows; without it the arm would no longer close
    // the hatch and #488's 400 loop reopens); an estimate-derived or
    // legacy-unmarked baseline is NOT (#857: preflight used to write image
    // estimates back into lastInputTokens, which permanently closed this
    // hatch on pixel-billing upstreams). With overflow evidence present we
    // trust the estimate and fall through to fold / fail-fast below.
    // #1839 refinement (identity fast path): a usage-grade baseline ≥ limit
    // is TOLERANCE evidence, not overflow evidence — the upstream BILLED a
    // payload of that size on this lane (the 2026-11-22 incident lane accepted
    // 824,944 against a 786,432 window; reading that as overflow closed the
    // hatch and turned an image-dominated payload into a 413 on the wrong
    // image estimate). Only an overflow-arm settlement (the upstream's own
    // 400) is overflow evidence. Estimate-grade and legacy-unmarked baselines
    // never carry evidence (legacy behavior, #857). Everything under limit
    // carries none.
    const baselineSource = session.stats.lastInputTokensSource;
    const baselineMeetsWindow = session.stats.lastInputTokens >= limit;
    const noOverflowEvidence = !baselineMeetsWindow || baselineSource !== "overflow-arm";
    // #1800/#1843: the TEXT channel fits the window but `text + imageReserve`
    // does not, and we hold no overflow evidence → the image reserve clears the
    // window on ESTIMATE alone while the real bill may be far smaller (pixel-tile
    // upstreams charge ~3K/screenshot, not the bytes-billing estimate), so we let
    // the upstream arbitrate billing instead of fail-fast'ing. But do NOT unconditionally
    // short-circuit here: that permanently disabled auto-compression — preflight
    // never ran while the inflated estimate sat over-window, so a growing text
    // payload was folded 0× for the whole session (#1800). Only take the immediate
    // forward when there is literally NOTHING compressible; otherwise remember the
    // arbitration and let preflightCompress fold the text portion first, re-applying
    // this same forward-instead-of-fail-fast decision after compression (below).
    const imageArbitration = imageTokens > 0 && textChannel < limit && textChannel + imageTokens >= limit && noOverflowEvidence;
    // #3846: a scoped local 413 outranks the image-arbitration bet too.
    if (imageArbitration && !localRefusalHere && (prepared.nudge?.compressibleRanges ?? []).length === 0) {
        log("warn", `[${session.id}] image-dominated payload (~${textEstimate} text + ~${imageTokens} image tokens) exceeds window ${limit} by estimate only, nothing compressible, no upstream overflow evidence — forwarding for the upstream to arbitrate billing (#496/#1800)`);
        return prepared;
    }
    // #301: forwarding as-is is safe ONLY when the payload's own estimate
    // fits the window. The trigger (and the loop's fit check) floor on
    // session.stats.lastInputTokens, which can be stale — e.g. a
    // double-counted usage report (#300) — and must not turn a fitting
    // payload into a fail-fast false positive.
    // #869 review: quote the POST-FOLD size once folding happened — reporting
    // only the original tokenCount reads as "nothing happened" even when 16
    // folds removed hundreds of thousands of tokens. foldedTokens/rangesLeft
    // stay undefined when no fold ran, so the original phrasing holds there.
    let remainingImageTokens = imageTokens;
    if ((prepared.nudge?.compressibleRanges ?? []).length === 0) {
        // Headroom or a stale baseline can trigger preflight on a fitting payload.
        // #3146: fit is judged on the CJK-aware estimate (payloadFitsWindow) for
        // every regime, so a fresh session whose real size fits forwards here.
        if (payloadFitsWindow) {
            log("info", `[${session.id}] preflight target reached (~${tokenCount}) but the payload fits with no compressible ranges (~${Math.round(calibratedPayload)}/${limit}${kFactor !== undefined ? `, k̂=${kFactor.toFixed(2)}` : ""}); forwarding as-is`);
            return prepared;
        }
        // Over-window with nothing foldable in the normal config: fall through to
        // preflightCompress for EVERY regime — its relax path (#330) folds the
        // soft-protected recent zone when that is the only foldable content, and
        // if nothing folds the caller decides forward-once vs fail-fast on the
        // payload's own estimate (#3146 replaces the old char-count fail-fast
        // that rejected a fitting fresh session).
    }
    // (#4079) the #726 dead-end cooldown was removed: a 5-minute keyed
    // freeze answered every identical retry with a cached local refusal, but
    // dsh-class hosts resend the same startup payload from every session, so
    // the cooldown was experienced as a global outage window (users
    // uninstalled, #3974). The fail-fast answers below already carry
    // retryable:false (413 for deterministic can-never-fit, 502 for relay
    // exhaustion), the #3846 local-refusal record still pins the
    // forward-once escape hatches shut for the refusing scope, and #4093
    // teaches the estimator from overflow 400s — the walk itself spends zero
    // upstream calls in the deterministic-exhausted case, so nothing else
    // needed the cooldown's protection.
    // #330: the payload overflows the window (or nothing is foldable in the
    // normal pass but it doesn't fit). Let preflightCompress try to fold it —
    // it relaxes the soft-protected recent zone when nothing is foldable
    // outside it, and fails fast with an actionable error only when truly
    // nothing is foldable (no summarization call is spent in that case). The
    // old pre-check failed fast here on the normal-config compressibleRanges,
    // which excluded the soft zone — bricking the #330 livelock.
    // #1933 F4: the trigger line now carries both measurement scales — the
    // provider-billed baseline and the (calibrated) local estimate — so a
    // false trigger is diagnosable from the log alone instead of requiring a
    // cross-reference between gate and nudge lines.
    log("warn", `[${session.id}] context ${tokenCount} tokens reached preflight target ${compressionTarget}${growthArmed ? " (auto-fold growth floor)" : ""}${completionReserve > 0 ? ` (window ${config.modelContextLimit} minus proven completion reservation ${completionReserve})` : ""} (model window ${limit}, model=${model}; usage-baseline=${baselineFloor > 0 ? baselineFloor : "none"} local-est=${Math.round(calibratedText)}${kFactor !== undefined ? ` raw=${Math.round(textEstimate + overheadEstimate)} k̂=${kFactor.toFixed(2)}` : ""}); preflight compressing before forward`);
    if (res.destroyed || res.writableEnded || res.socket?.destroyed) {
        log("info", `[${session.id}] client already disconnected before preflight compression started; skipping without burning preflightRuns`);
        return { failFast: true, status: 0, message: "client disconnected before preflight started", retryable: false, respond: false };
    }
    // #300: stamp the chain marker so a downstream bili skips these
    // summarization calls too (preflight always processes).
    const { upstreamUrl, headers, proxyUrl } = buildForwardTarget(req, opts, route, affinity, instanceId);
    const prevAbort = requestAborts.get(res);
    const clientAbort = new AbortController();
    const onPrevAbort = () => clientAbort.abort();
    if (prevAbort) {
        if (prevAbort.signal.aborted) clientAbort.abort();
        else prevAbort.signal.addEventListener("abort", onPrevAbort, { once: true });
    }
    registerRequestAbort(res, clientAbort);
    const onClose = () => {
        if (!res.writableEnded) {
            clientAbort.abort();
            noteClientAbort(session);
        }
    };
    res.on("close", onClose);
    const started = Date.now();
    let stopHold: (() => void) | undefined;
    const holdTimer = setTimeout(() => {
        stopHold = beginPreflightHold(res, prepared, log, v1Meta);
    }, preflightHoldGraceMs());
    holdTimer.unref();
    // #2133: compress.streamSummary (same three-level cascade as this request's
    // own reqConfig resolution) forces SSE summarization — the error-driven
    // learn path can't see gateway timeouts (524/503), so operators behind such
    // gateways need a deterministic escape hatch.
    const preflightRouteUrl = route?.rewrittenUrl ?? upstreamUrl ?? opts.upstream;
    const preflightCompressCfg = resolveCompress(opts.routes, preflightRouteUrl, model, opts.compress);
    const forceStreamSummary = preflightCompressCfg.streamSummary === true;
    // #2155: the same cascade resolved FALSE is an explicit operator opt-out —
    // neither learn path (400 "stream required" nor the 524/504 first-hit
    // learn) may arm streaming summaries for this request's session lane.
    const streamSummaryOff = preflightCompressCfg.streamSummary === false;
    const preflightDeps: PreflightDeps = {
        core,
        session,
        config,
        compressionTarget,
        compressReason: growthArmed ? "growth" : "overflow",
        prompts: prepared.prompts ?? defaultPrompts,
        surface: prepared.surface,
        protocol: prepared.protocol,
        billingBlock: prepared.anthropicBillingBlock,
        v1Meta,
        url: upstreamUrl,
        headers,
        model,
        proxyUrl,
        signal: clientAbort.signal,
        log,
        imageReserve: imageTokens,
        wireOverhead: overheadEstimate,
        unknownBaseline,
        upstreamOrigin: currentOrigin,
        forceStreamSummary,
        streamSummaryOff,
    };
    let result: PreflightResult;
    try {
        result = await preflightCompress(preflightDeps, prepared.originalMessages);
        // #5974: when the fold walk exits early, replay the live wire view without committing
        // another prepare. Significant overage with ranges left gets one corrective pass.
        if (measureRebuild && result.compressedRanges > 0 && !unknownBaseline && result.failure === undefined && result.rangesRemaining > 0) {
            const probeTextSize = measureRebuild() + overheadEstimate;
            const probeCalibrated = applyEstimateCalibration(probeTextSize, kFactor, kOrigin, currentOrigin) + imageTokens;
            const divergence = Math.round(probeCalibrated - result.payloadEstimate);
            if (probeCalibrated >= limit && divergence >= Math.max(10_000, Math.round(limit * 0.02))) {
                log("warn", `[${session.id}] preflight view fits (~${Math.round(result.payloadEstimate)} tok) but the rebuilt body measures ~${Math.round(probeCalibrated)} tok (Δ~${divergence} tok) — running one corrective second pass with the measured divergence as its exit bar (#5974)`);
                const corrective = await preflightCompress({
                    ...preflightDeps,
                    viewDeltaCorrection: divergence,
                }, prepared.originalMessages);
                // Phase 1 exited early-fit (failure undefined), so phase 2's verdicts are strictly newer.
                result.compressedRanges += corrective.compressedRanges;
                result.savedTokens += corrective.savedTokens;
                result.payloadEstimate = corrective.payloadEstimate;
                result.rangesRemaining = corrective.rangesRemaining;
                result.fitsWindow = corrective.fitsWindow;
                result.hadFoldableCandidates = result.hadFoldableCandidates || corrective.hadFoldableCandidates;
                if (corrective.failure !== undefined) result.failure = corrective.failure;
                if (corrective.externalDispatch !== undefined) {
                    const prev = result.externalDispatch ?? { calls: 0, attempts: 0 };
                    result.externalDispatch = { calls: prev.calls + corrective.externalDispatch.calls, attempts: prev.attempts + corrective.externalDispatch.attempts };
                }
            }
        }
    } finally {
        clearTimeout(holdTimer);
        stopHold?.();
        prevAbort?.signal.removeEventListener("abort", onPrevAbort);
        res.off("close", onClose);
        if (prevAbort) {
            if (clientAbort.signal.aborted && !prevAbort.signal.aborted) prevAbort.abort();
            requestAborts.set(res, prevAbort);
        }
    }
    // #726: a preflight that did not end in failure clears any dead-end marker
    // — the state changed (conversation shrank, upstream recovered).
    if (!result.failure) delete session.metadata.preflightDeadEnd;
    // #330: decide forward/fail on the payload actually forwarded, not
    // result.payloadEstimate — the preflight's relaxed-zone processTurn trims
    // that estimate more than the normal-config prepare does, which can turn a
    // guaranteed-400 forward into a false "fits". Images ride the payload
    // verbatim (#488): add their cost back or #496's image-dominated payload
    // would look "fitting" on its text estimate alone. Unknown-baseline
    // sessions keep the loop's own upper-bound judgment (result.fitsWindow,
    // #553) — the optimistic re-estimate is exactly what that regime distrusts.
    let outbound: Prepared = prepared;
    let reducedImageWire = false;
    let fits: boolean;
    let foldedCalibratedSize: number | undefined;
    if (result.compressedRanges > 0) {
        if (prepared.breakerRescueRollback && rollbackBreakerRescued(session)) {
            prepared.breakerRescueRollback = false;
            markDirty(session);
        }
        const rebuilt = await runPrepare(true);
        session.stats.requests -= 1; // internal rebuild of the same request
        outbound = rebuilt;
        // #1987: anchor the usage baseline to what ACTUALLY ships — the rebuilt
        // normal-config payload (text + wire overhead; images excluded per the
        // #857 never-persist-the-image-floor rule: a bytes-mode image floor
        // overestimates pixel-billing upstreams ~100× and would poison the
        // upward window self-heal). The preflight-side anchor used the kernel's
        // no-emergency-truncate view, which keeps tool outputs prepare() trims
        // near the window edge — so the post-compression reading could EXCEED
        // the trigger-time reading ("~42619 tokens saved (2309870 → 2818817)")
        // and inflate every later meter until a real usage report landed.
        // Same measurement the fit gate below uses — the view that actually
        // goes out (processedMessages empty ⇒ kernel transform failure ⇒ the
        // raw body rides; mirror outboundPayloadBreakdown's fallback).
        const rebuiltMsgs = rebuilt.processedMessages.length > 0 ? rebuilt.processedMessages : rebuilt.originalMessages;
        const rebuiltTextSize = estimateCoreMessages(rebuiltMsgs) + overheadEstimate;
        const rebuiltImageTokens = imageReserveFor(session, rebuilt.protocol, rebuilt.body, opts, upstreamUrl);
        remainingImageTokens = rebuiltImageTokens;
        reducedImageWire = result.compressedRanges > 0 && rebuiltImageTokens < imageTokens;
        // #6865: same guard as the #5974 probe above — the post-rebuild anchor
        // must not demote an active overflow-arm either. The probe guard alone
        // does not hold the arm through the turn: this anchor runs in the same
        // preflight flow, on the same local estimate, and rewrites the armed
        // tag to "estimate" before the #5880 guard reads it (same doctrine as
        // relay.ts #2484 armFailureShrink — an upstream-proven ceiling must
        // never be demoted by a local payload estimate).
        if (rebuiltTextSize > session.stats.lastInputTokens
            && session.stats.lastInputTokensSource !== "overflow-arm") {
            session.stats.lastInputTokens = rebuiltTextSize;
            session.stats.lastInputTokensSource = "estimate";
        }
        // Same calibrated caliber as the trigger above — gate, per-round exit
        // and this final fit must judge the payload on one scale (#1933 F1).
        // The baseline anchor above stays raw deliberately: it is a floor for
        // future meters, and a deflated (k̂ < 1) value would only delay the
        // next trigger, never advance it.
        const rebuiltCalibrated = Math.max(
            applyEstimateCalibration(rebuiltTextSize, kFactor, kOrigin, currentOrigin) + rebuiltImageTokens,
            wireMeter ? measuredOutbound(rebuilt)?.tokens ?? Infinity : 0,
        );
        // #3645: hoist the calibrated post-fold figure so the fail-fast message
        // quotes the same scale as this fit and the pre-fold tokenCount — quoting
        // the raw size there claimed a sub-window number exceeds the window when k̂>1.
        foldedCalibratedSize = rebuiltCalibrated;
        log("info", `[${session.id}] preflight compressed ${result.compressedRanges} range(s), ~${result.savedTokens} tokens saved (${tokenCount} → ${foldedCalibratedSize}) in ${Date.now() - started}ms`);
        fits = unknownBaseline ? result.fitsWindow : rebuiltCalibrated < limit;
        // #1820: anchor the meter to the rebuilt payload's measured size — the
        // rebuild request's own usage report (the only sample that can supersede
        // this) hasn't landed yet, and the meter's fallback branches would size
        // on the incoming raw history, firing a phantom EMERGENCY nudge into an
        // already-at-window context. Raw caliber (images included, no k̂
        // deflation) mirrors the fit-gate quantity; lifetime is bounded (see
        // session.ts) so never-reporting upstreams fall back to legacy sizing.
        setPostRebuildAnchor(session, rebuiltTextSize + rebuiltImageTokens);
        // [#3444] exhausted honest pass: the chain folded everything it could
        // (no failure) yet the rebuilt payload still sits at/above the growth
        // target — the target is physically unreachable for this session.
        // Record the measured floor so the next trigger arms on real growth
        // past it instead of re-firing every request; latest measurement wins.
        if (growthArmed && result.failure === undefined && rebuiltTextSize + rebuiltImageTokens >= compressionTarget) {
            session.metadata.autoFoldFloorTokens = rebuiltTextSize + rebuiltImageTokens;
            markDirty(session);
            log("warn", `[${session.id}] auto-fold target ${compressionTarget} unreachable — the session's irreducible baseline measures ~${rebuiltTextSize + rebuiltImageTokens} tokens (system prompt + tools + live tail); effective target raised to the floor until the gap closes (#3444). Raise compress.externalSummary.autoFoldTargetTokens above ${rebuiltTextSize + rebuiltImageTokens} for headroom`);
        }
    } else {
        // No block landed: judge the same prepared wire with the same scoped
        // calibration used at entry, including its raw-body fallback. A fresh
        // core-only estimate can reject fitting requests or admit oversized ones.
        fits = unknownBaseline ? result.fitsWindow : payloadFitsWindow;
    }
    return evaluatePostFoldOutcome({
        prepared,
        outbound,
        result,
        res,
        opts,
        session,
        model,
        limit,
        statedWall,
        resolvedNativeWindow,
        windowShrinkReason,
        route,
        upstreamUrl,
        currentOrigin,
        anonymous,
        tokenCount,
        overheadEstimate,
        remainingImageTokens,
        calibratedPayload,
        foldedCalibratedSize,
        baselineFloor,
        kFactor,
        evidenceSource,
        trustedForward,
        unknownBaseline,
        payloadFitsWindow,
        localRefusalHere,
        imageArbitration,
        reducedImageWire,
        growthArmed,
        shrinkNote,
        fits,
        clientAborted: clientAbort.signal.aborted,
        log,
    });
}
