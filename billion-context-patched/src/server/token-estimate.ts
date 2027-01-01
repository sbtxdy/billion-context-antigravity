import { isRetiredCompressCallStub, isStoredPlaceholderText, type CompressionCore, type Config, type CompressionState, type CoreMessage } from "acp-kernel";
import { googleToCore, type BiliMessage, type GoogleRequestBody } from "acp-kernel/wire";
import { preflightProjection } from "../preflight-projection.js";
import { googleReplayState, stabilizeGoogleMessageIds } from "./google-media-stabilize.js";
import { ccrLoopConfig, contentStoreOf } from "../ccr-store.js";
import type { ResolvedKernelConfig } from "../compress-settings.js";
import { applyLiveZoneIngestClean, normalizeIngestCleanLedger } from "../ingest-clean.js";
import { applyAbsorbView } from "../absorb.js";
import { readAllLatchedEntries, replayLatchedNudgesToMessages } from "../nudge-latch.js";
import { renderNone as knobRenderNone } from "../knobs.js";
import { COMPRESS_TOOL_NAME } from "../compress-tool.js";
import type { ProxyOptions } from "../config.js";
import { estimateCoreMessages, estimateCoreMessagesUpper, estimateRawBodyBreakdown, type RawBodyBreakdown } from "../preflight.js";
import { coveredRealHistoryIds, postRebuildAnchorTokens, staleSmallAnchorFallback, usageAnchorCycleStale, type Session } from "../session.js";
import { estimateWireOverhead } from "./budget.js";
import { imageReserveFor } from "./image-budget.js";
import type { Prepared } from "./prepared.js";
import type { resolveUpstream } from "./routing.js";

const LEADING_ACP_TAG_RE = /^(?:\[image\])?\s*\x3cacp\s+[^>]*>m\d+<\/acp>(?:\r?\n|$)/;

// Only prior-turn outputs that were present in the usage baseline qualify.
// Newly arrived outputs must never be subtracted from that baseline.
export function priorArchiveSavings(
    before: readonly CoreMessage[], after: readonly CoreMessage[], known: ReadonlySet<string>,
    archived: ReadonlySet<string> | null, scale: number, unsettled?: Session,
): number {
    if (!archived) return 0;
    const rawById = new Map<string, string>();
    for (const m of before) {
        if (typeof m.text === "string" && !isStoredPlaceholderText(m.text)) rawById.set(m.id, m.text);
    }
    let saved = 0;
    for (const m of after) {
        if (!known.has(m.id) || archived.has(m.id)) continue;
        if (typeof m.text !== "string" || !isStoredPlaceholderText(m.text)) continue;
        const original = rawById.get(m.id);
        if (!original) continue;
        const delta = Math.floor((original.length - m.text.length) / 4);
        if (delta <= 0) continue;
        saved += delta;
        if (unsettled) ((unsettled.transient ??= {}).unsettledArchiveSavingsByRawId ??= new Map()).set(m.id, delta);
    }
    return Math.round(saved * scale);
}

// acp-kernel injects an in-place `acp_summary_*` at the compressed range as a
// generic-library fallback. This host strips it ONLY when it is redundant: the
// block's compress tool-call also carries the summary (hideConsumedCompressCalls
// keeps active-block calls), and a mid-stream insertion would shift the upstream
// prefix-cache breakpoint. Blocks created without a tool call (preflight
// compression, src/preflight.ts — #247) have NO other carrier: their anchor is
// the only place the summary reaches the model, so it must survive.
//
// Per mode (see upstream docs/technical-notes.md "Two compression modes"): in plugin/launcher mode the
// tool call is ALWAYS in the re-sent history (the agent owns compression), so
// this strips every acp_summary and the carrier is the tool call — recognized
// by the plugin_<ts> callId minted at the tool API (#1567: an id-match alone
// was unsatisfiable there); in proxy mode
// the tool call is usually absent (ephemeral server-side execution) or
// nonexistent (preflight), so acp_summary survives as the carrier and
// systemToUser later re-voices the survivors as USER messages (leaving them at
// their anchors) for strict backends (#377).

/** Carrier-evidence index for stripKernelSummaries (#2042).
 *
 *  #1567 hardening: a plugin-fold block's in-place anchor is redundant ONLY
 *  while the client's own compress pair for that exact fold actually rides
 *  the (post-prepare) history. The pair is recognized by tool name plus the
 *  folded range quoted in its call args — flat {startId,endId} or
 *  {content:[{startId,endId}]}, both accepted by the plugin tool API. This
 *  restores the self-verifying carrier handoff a raw prefix strip lost: a
 *  pruned or contract-violating client (pair absent) keeps the anchor, so an
 *  active fold never ends up with zero carriers. It also covers kernel-side
 *  pruning: hideConsumedCompressCalls (KEEP_LAST_ORPHANED) runs in the
 *  pipeline BEFORE this strip, so an older pair already hidden from the wire
 *  is absent here and its anchor correctly survives. Unparseable args count
 *  as no match (anchor kept — fail-safe direction). Blocks predating range
 *  recording (no startRef/endRef) degrade to "any compress call present",
 *  the pre-hardening prefix-strip behavior.
 *
 *  #2042: the evidence is collected in ONE pass over the (post-kernel)
 *  history instead of rescanning it per active block (O(B×N) → O(N+B+R)).
 *  It MUST be rebuilt from THIS history on every call — the kernel may have
 *  pruned earlier pairs since prepare, so no pre-prepare cache may be
 *  reused. Compress-call args are parsed lazily (only when an active plugin
 *  block with recorded refs needs exact matching) and each call's args are
 *  parsed at most ONCE, whereas the old per-block scan reparsed them for
 *  every block. */
function buildCarrierIndex(messages: BiliMessage[]): { callIds: Set<string>; compressCalls: BiliMessage[]; ensureRangePairs: () => Map<string, Set<string>> } {
    const callIds = new Set<string>();
    const compressCalls: BiliMessage[] = [];
    for (const m of messages) {
        if (m.contentType !== "tool-call") continue;
        if (m.toolName === COMPRESS_TOOL_NAME && isRetiredCompressCallStub(m.text)) continue;
        if (m.toolCallId) callIds.add(m.toolCallId);
        if (m.toolName === COMPRESS_TOOL_NAME) compressCalls.push(m);
    }
    let rangePairs: Map<string, Set<string>> | null = null;
    const ensureRangePairs = (): Map<string, Set<string>> => {
        if (!rangePairs) {
            rangePairs = new Map<string, Set<string>>();
            for (const c of compressCalls) {
                let parsed: unknown;
                try {
                    parsed = JSON.parse(c.text ?? "");
                } catch {
                    continue;
                }
                const obj = parsed as { startId?: string; endId?: string; content?: unknown };
                const ranges: Array<{ startId?: string; endId?: string }> = Array.isArray(obj?.content) ? (obj.content as Array<{ startId?: string; endId?: string }>) : [obj];
                for (const r of ranges) {
                    if (typeof r?.startId !== "string" || !r.startId || typeof r?.endId !== "string" || !r.endId) continue;
                    let ends = rangePairs.get(r.startId);
                    if (!ends) { ends = new Set<string>(); rangePairs.set(r.startId, ends); }
                    ends.add(r.endId);
                }
            }
        }
        return rangePairs;
    };
    return { callIds, compressCalls, ensureRangePairs };
}

export function stripKernelSummaries(messages: BiliMessage[], state: CompressionState): BiliMessage[] {
    const { callIds } = buildCarrierIndex(messages);
    const carried = new Set<string>();
    for (const b of state.blocks) {
        if (!b.active || !b.compressCallId) continue;
        // #1567: plugin tool API folds are minted a synthetic plugin_<ts> callId
        // the client can never echo, so the plain id match is unsatisfiable for
        // them — yet the client's own re-sent compress pair IS their carrier by
        // contract, making the in-place anchor redundant. Strip it, but only
        // while that pair actually rides the (post-prepare) history: a pruned
        // or contract-violating client must never lose the summary outright
        // (zero carriers).
        // Preflight blocks (no compressCallId) keep skipping above: no tool
        // call exists for them, so their anchor is the only carrier.
        const present = callIds.has(b.compressCallId);
        if (present) {
            carried.add(`acp_summary_${b.blockId}`);
        }
    }
    return messages.filter((m) => !(m.id ?? "").startsWith("acp_summary_") || !carried.has(m.id));
}


export function diagTagSummary(messages: CoreMessage[], sessionId: string, strategy: string): string {
    let textTagged = 0;
    let toolTagged = 0;
    for (const m of messages) {
        const hasTag = LEADING_ACP_TAG_RE.test(m.text ?? "");
        if (!hasTag) continue;
        if (m.contentType === "tool-call" || m.contentType === "tool-result") toolTagged++;
        else textTagged++;
    }
    return `[${sessionId}] processTurn: ${messages.length} msgs, renderTags=${strategy}, ${textTagged} text tagged, ${toolTagged} tool tagged (should be 0 with text-only)`;
}

export function diagNudge(turn: { nudge?: { shouldInject: boolean; reason: string; contextUsage: number; tier: number | null; breakdown?: Record<string, number> } | null }, sessionId: string, tokenCount: number, limit: number, model: string | undefined, willInject: boolean, decidePending = false, surfaceOff?: string): string {
    const n = turn.nudge;
    if (!n) return `[${sessionId}] nudge: unavailable`;
    const b = n.breakdown ?? {};
    const pct = limit > 0 ? `${Math.round((tokenCount / limit) * 100)}%` : "?";
    const growth = b["growth"] ?? 0;
    const floor = b["growthFloor"] ?? 0;
    const interval = b["nudgeGrowthTokens"] ?? 0;
    const pendingT1 = b["pendingT1"] ?? 0;
    const t1Threshold =
        typeof b["tier1Threshold"] === "number" && Number.isFinite(b["tier1Threshold"]) && b["tier1Threshold"] > 0
            ? b["tier1Threshold"]
            : interval;
    const pendingT1Cal = b["pendingT1Calibrated"];
    const pendingT1Text =
        typeof pendingT1Cal === "number" && Number.isFinite(pendingT1Cal) && pendingT1Cal !== pendingT1
            ? `${pendingT1}(cal ${pendingT1Cal})`
            : `${pendingT1}`;
    const ref = b["growthReference"] ?? 0;
    // "INJECT" only when the nudge actually reaches the upstream payload. When
    // armed but suppressed by config/mode, say so explicitly so the log never
    // lies about delivery (#451, same class as #413). #3004: when the
    // model-decided gate still has to run, delivery is NOT settled at label
    // time — say PENDING (the [acp-decide] verdict line follows) instead of
    // claiming INJECT for a round the model may veto.
    const inject = willInject
        ? (decidePending ? `INJECT-PENDING T${n.tier ?? "?"}` : (n.shouldInject ? `INJECT T${n.tier ?? "?"}` : `INJECT-ESC T${n.tier ?? "?"}`))
        : (n.shouldInject ? `ARMED-SUPPRESSED T${n.tier ?? "?"}` : "idle");
    const modelTag = model ? ` model=${model}` : "";
    // #3884: why an armed nudge stayed suppressed — reachability-off lanes name
    // the observed top-level tools so the next omnibus rename is greppable here
    // (`surface=off(top-level=[...])`) instead of arriving as a user incident.
    const offTag = surfaceOff ? `, ${surfaceOff}` : "";
    return `[${sessionId}] nudge ${inject}: usage=${pct} (${tokenCount}/${limit}), growth=${growth}/${floor} (ref=${ref}, interval=${interval}), pendingT1=${pendingT1Text}/${t1Threshold}${modelTag}${offTag}, reason="${n.reason.slice(0, 120)}"`;
}

// Zero-baseline sessions are judged conservatively ONLY when they arrived
// anonymously AND hold no usage-grade anchor yet (prefix-affinity
// mints/forks/reloads, #553): they carry the full raw history but no
// measurement yet, so feeding 0 blinds the nudge (usage 0%, growth ref 0)
// and no compression trigger fires until overflow. An anchored anonymous
// session continues a MEASURED lineage — it sizes on the anchor exactly like
// an explicit session (#2033); the raw-history bound remains ONLY for the
// genuinely anchor-less case below. Explicit-identity zero-baseline sessions
// previously stayed at 0 on the assumption
// that they "self-heal via the next measured usage report" — an assumption
// that breaks for upstreams that NEVER report usage (ChatGPT-login backends,
// #728): lastInputTokens stays 0 for the whole session, and the kernel's
// decideNudge is structurally unfireable at tokenCount == 0 (growth ref falls
// back to tokenCount itself → growth ≡ 0; firstSightMassReady/pressure bands
// all require usage >= their pct lines). #728 fix: such sessions fall back to
// the PREVIOUS turn's locally-measured outbound payload upper bound
// (session.stats.localInputEstimate, recorded in prepare* each turn). The
// #4805: the meter-side size guard (anchorImpossible below) also requires an ABSOLUTE gap,
// not just the ratio: on early/small sessions the char-count upper bound is already an order
// of magnitude above the real token count, so a pure-ratio test would demote healthy small
// anchors to estimates and lose usage-grade sizing exactly where it is cheapest to keep.
const SIDE_LANE_ANCHOR_MIN_ABS_DELTA = 25_000;
// The anchor's OWN request snapshot (lastUsagePayloadUpper, taken at settle)
// carries the honesty margin: a usage report can legitimately under-report a
// text-heavy payload by ~8x (#1820 B — char-bound 220k over a 5k report), so the
// anchor size alone cannot prove pollution; requiring the payload to ALSO tower
// 8x over the payload of the request that produced the anchor keeps #1820 B's
// honest anchors on the fast path while #4805's side-lane sample (anchor request
// ~3k upper, main payload ~680k upper) is refused with 2-20x margin.
const SIDE_LANE_ANCHOR_IMPOSSIBLE_RATIO = 8;
// #7444: upstream clipping (agy-cli's 112 KiB replay cap) only bites on
// multi-MiB sessions — the clip is a fixed byte budget, so the report-vs-payload
// gap only becomes proof of clipping once the forwarded history is far above it.
// 500K chars (~125K tokens) is the floor: below it, a dense-code payload can
// legitimately outrank an honest report by 16x+ (#1820 B e2e: 186K chars over
// a 5k report = 37x) and the anchor must stay on the fast path.
const CLIPPED_REPORT_MIN_OUTBOUND = 500_000;
// #7444: minimum outbound-char-bound / report ratio that proves clipping.
// 16x sits above the honest dense-code under-report band (#1820 B e2e observed
// up to ~37x chars-per-token, but only below the 500K floor) and below the
// agy-cli clip's ~40x gap, so it separates the two without a per-host knob.
const CLIPPED_REPORT_MIN_RATIO = 16;

// estimator only errs EARLY (char-count upper bound → compress earlier, never
// later), is active only while lastInputTokens == 0 (a real usage report takes
// precedence immediately — same invariant as #604's armFailureShrink
// exception), and self-corrects after every fold (the post-fold payload
// shrinks → the next estimate drops). Turn 1 of a fresh explicit session
// still feeds 0 (nothing measured yet; nothing pending either), so
// first-turn behavior is byte-identical to pre-#728.
export function effectiveTokenCountDetailed(session: Session, msgs: CoreMessage[], inboundImageTokens = 0): { tokens: number; source: "usage" | "estimate"; postRebuildAnchor?: boolean; reflectsReplay: boolean } {
    // #4383: branch 1's usage grade describes the cycle that PRODUCED it — it
    // says nothing about whether reports are still arriving. When the anchor
    // is cycle-stale (the last send's relay estimate outranks the last settle
    // in time — see usageAnchorCycleStale) the anchors below are frozen
    // history, not a measurement of this payload: skip them and fall through
    // to the per-send measurements (#1595's "ride local estimates" promise)
    // until a real report re-anchors. In #4383 the anchor sat at 4733 while
    // the outbound grew past 300K: growth read as 0 for 154 consecutive
    // turns and the nudge never fired.
    const anchorStale = usageAnchorCycleStale(session.stats);
    // #1492: only usage-grade baselines are authoritative sizing inputs. An
    // estimate-sourced value describes ONE turn's outbound — possibly the FULL
    // raw history on an unfolded fallback turn — and pinning the nudge to it
    // misreads a folded ~160K payload as 1.27M for every later failed turn.
    // Fall through to the per-turn local measurements, which track the actual
    // outbound view (post-fold normally, raw when the transform failed).
    // #1839: an overflow arm rides in here too — it is evidence, not billing,
    // but it is bounded by the declared/stated window so it cannot produce
    // the >100% ghost class, and the next real usage report overwrites it.
    // #4383 (both guards): stale-small — a sidecar/side-request sample under
    // the same session id, superseded by later main sends — must not freeze the
    // meter either; fall through to the fresher measurement.
    // #4805 (size guard): a FRESH tiny anchor can still be lane pollution — a
    // 2-message side request's usage (5100 tok) overwrote a 1700-message
    // conversation's anchor and froze compression until the context blew the
    // window. Time-based staleness cannot catch it (it is seconds old), but the
    // size dimension can: a usage sample cannot describe a resent history whose
    // own upper bound is ~an order of magnitude larger. Fall through to the
    // local estimate then — the nudge sizes the payload it actually sees.
    const payloadUpperNow = estimateCoreMessagesUpper(msgs) + inboundImageTokens;
    const anchorImpossible = session.stats.lastInputTokens > 0
        && (session.stats.lastUsagePayloadUpper ?? 0) > 0
        && payloadUpperNow >= session.stats.lastInputTokens * SIDE_LANE_ANCHOR_IMPOSSIBLE_RATIO
        && payloadUpperNow >= session.stats.lastUsagePayloadUpper! * SIDE_LANE_ANCHOR_IMPOSSIBLE_RATIO
        && payloadUpperNow - session.stats.lastInputTokens > SIDE_LANE_ANCHOR_MIN_ABS_DELTA;
    // #7444: upstream clipping (agy-cli clips to 112 KiB due to agy.exe's 128 KiB
    // ACP prompt limit) makes the usage report describe the CLIPPED payload, not
    // the full payload bili sent. anchorImpossible cannot catch this: condition B
    // requires the current payload to tower 8x over the producer's snapshot, but
    // both are at the same scale because bili sent the full history both times.
    // The distinguishing fact: the outbound char-bound (localInputEstimate) towers
    // 16x+ over the report AND is itself multi-megabyte (>= 500K chars). An
    // honest report of a small-to-medium payload can legitimately under-report
    // by 16x+ on dense code/JSON (chars-per-token up to ~37x observed in #1820
    // B's e2e harness), but the clipped-payload class only manifests on
    // multi-MiB sessions where the upstream's byte cap (112–128 KiB) is far
    // below the forwarded history. The 500K-char floor keeps the #1820 B
    // honesty margin (186K-char harness) on the fast path.
    const reportClipped = session.stats.lastInputTokens > 0
        && (session.stats.localInputEstimate ?? 0) >= session.stats.lastInputTokens * CLIPPED_REPORT_MIN_RATIO
        && (session.stats.localInputEstimate ?? 0) >= CLIPPED_REPORT_MIN_OUTBOUND;
    // #5135: pending compress credit proves THIS session executed its own fold
    // since the last settle — applyRanges (stream.ts) already netted the
    // savings out of lastInputTokens while lastUsageGradeTokens still carries
    // the pre-fold report. Until processTurn materializes the fold and clears
    // the credit, the resent history still contains the covered originals, so
    // the raw inbound upper bound legitimately towers over the last OUTBOUND
    // snapshot on long sessions — letting anchorImpossible stand would refuse
    // this session's own honest anchor and hand the meter the stale pre-fold
    // grade (false pressure-T2 right after a successful T1). Credit can only
    // be minted by this conversation's own folds (foreign usage samples write
    // none), so it exempts exactly this window; the #4805/#4849 anchor-
    // pollution refusal stays fully armed when credit == 0.
    // #5135+#4383 field fix: this branch deliberately overrides cycle-staleness
    // too. A compress BURST (turns whose only output is compress calls) never
    // reaches an upstream settle, so prepare stamps contextTokensSource=
    // "estimate" every turn and usageAnchorCycleStale() stays true for the
    // whole burst — pre-fix the credit exemption was dead exactly when it was
    // needed, the meter fell through to the raw INBOUND upper bound (the full
    // resent history), and a just-folded session read 238112/212992 = 112%
    // "pressure" while its actual outbound was 83K — the phantom that kept
    // re-nudging the model into the very compress loop the folds were supposed
    // to end. The credit window is still bounded: the next real settle clears
    // it (loop/core.ts), so this cannot freeze the meter; zero is a valid
    // drained reading (kernel treats 0 as unknown).
    if (session.stats.lastInputTokensSource === "usage" && (session.stats.compressCreditTokens ?? 0) > 0 && session.stats.lastInputTokens >= 0) return { tokens: session.stats.lastInputTokens, source: "usage", reflectsReplay: true };
    if (!anchorStale && !anchorImpossible && !reportClipped && session.stats.lastInputTokens > 0 && (session.stats.lastInputTokensSource === "usage" || session.stats.lastInputTokensSource === "overflow-arm") && staleSmallAnchorFallback(session.stats, session.stats.lastInputTokens) === null) return { tokens: session.stats.lastInputTokens, source: "usage", reflectsReplay: true };
    // #1820: right after a preflight rebuild the usage-grade baseline above is
    // momentarily absent (the rebuild request's own report hasn't landed yet,
    // or the upstream never reports), and every branch below sizes on the
    // INCOMING RAW history — the very mass the rebuild just folded away —
    // inflating the meter ~3.4× (char-count upper bound) and firing a phantom
    // EMERGENCY nudge into an already-at-window context. Decide against the
    // rebuilt payload's measured size instead (same quantity the preflight fit
    // gate checked); setPostRebuildAnchor bounds the lifetime so never-
    // reporting upstreams fall back to legacy sizing rather than a frozen meter.
    const anchored = postRebuildAnchorTokens(session);
    if (anchored > 0) return { tokens: anchored, source: "estimate", postRebuildAnchor: true, reflectsReplay: true };
    const raw = payloadUpperNow;
    // #1569/#1839: while the latest baseline is not usage-grade (the transient
    // window right after a failed turn), sizing on ANY re-derived view is how
    // ghosts enter: #1569 first tried min(est, raw) — the char-count upper
    // bound, ~3.5× high on code/JSON — then the calibrated estimate of the
    // INBOUND msgs; but msgs is the client's FULL resubmitted history, which
    // carries unfolded raw content that server-side folding/CCR never shrank
    // (#1839: one aborted turn armed 719521 and this branch re-amplified it to
    // 2939167 in the same decision — 20.5× above the real 143419). The only
    // number available without inflation is the last REAL usage report
    // itself. Growth between reports is backstopped by preflight (it measures
    // the actual outbound payload before every forward) and the nudge
    // reference re-anchors as soon as the next usage lands (#1595).
    // #2033: this check runs BEFORE the anonymous-prefix-affinity fallback so
    // an anchored anonymous session (a measured lineage continued through pfa-*
    // resolution) sizes on the anchor too — pre-fix the anonymous early return
    // handed it the full raw-history bound right after one failed turn, the
    // exact ghost path #1839 closed for explicit sessions. Never-reporting
    // upstreams (#553/#728) are unaffected: their anchor stays absent, so the
    // fail-closed upper bounds below still apply.
    const grade = session.stats.lastUsageGradeTokens;
    if (!anchorStale && !reportClipped && grade !== undefined && grade > 0) {
        // #4383: stale-small retained anchor — the calibrated local estimate
        // of the current outbound is strictly better than the char-count
        // branches below (#1839 inflation), so it wins immediately.
        const fallback = staleSmallAnchorFallback(session.stats, grade);
        if (fallback !== null) return { tokens: fallback, source: "estimate", reflectsReplay: true };
        return { tokens: grade, source: "usage", reflectsReplay: true };
    }
    // #553: zero-baseline ANCHOR-LESS anonymous sessions (prefix-affinity
    // mints/forks/reloads) fall back to the raw-history upper bound — see the
    // function header for why feeding 0 blinds them.
    if (session.metadata.anonymousPrefixAffinity) return { tokens: raw, source: "estimate", reflectsReplay: false };
    const est = session.stats.localInputEstimate ?? 0;
    if (est <= 0) return { tokens: 0, source: "estimate", reflectsReplay: false };
    return est <= raw
        ? { tokens: est, source: "estimate", reflectsReplay: true }
        : { tokens: raw, source: "estimate", reflectsReplay: false };
}

export function effectiveTokenCount(session: Session, msgs: CoreMessage[], inboundImageTokens = 0): { tokens: number; source: "usage" | "estimate"; postRebuildAnchor?: boolean } {
    const detailed = effectiveTokenCountDetailed(session, msgs, inboundImageTokens);
    return detailed.postRebuildAnchor
        ? { tokens: detailed.tokens, source: detailed.source, postRebuildAnchor: true }
        : { tokens: detailed.tokens, source: detailed.source };
}

/** #1492: secondary processTurn feeds (count-token previews, the codex
 *  forged-compact handoff, the absorb view) must not light the kernel's
 *  emergency bands on an estimate-grade poison — only a usage-grade baseline
 *  describes real billing. 0 reads as "unknown" to the kernel. */
export function usageGradeInputBaseline(session: Session): number {
    return session.stats.lastInputTokensSource === "usage" ? session.stats.lastInputTokens : 0;
}

/** Measure a rebuild without adopting kernel state, issuing a nudge or pruning new content. */
export function measureGoogleRebuild(parsed: GoogleRequestBody, core: CompressionCore, config: Config, session: Session): number {
    const ids = stabilizeGoogleMessageIds(session, googleToCore(parsed).msgs, { readonly: true });
    const msgs = ids.messages;
    const settings = config as ResolvedKernelConfig;
    const clean = settings.ingestClean?.enabled ? applyLiveZoneIngestClean(msgs, {
        config: settings.ingestClean,
        ledger: normalizeIngestCleanLedger(session.metadata.ingestClean),
        alreadySentIds: new Set(Object.keys(session.state.messageRefs.byRaw)),
        coveredIds: coveredRealHistoryIds(session.state.blocks),
    }).messages : msgs;
    const tokenCount = usageGradeInputBaseline(session);
    const loopConfig = ccrLoopConfig(session, config);
    const turn = core.processTurn({
        messages: preflightProjection(session, config, clean), state: googleReplayState(session, ids), config: loopConfig,
        tokenCount, renderTags: knobRenderNone() ? "none" : "text-only",
        contentStore: contentStoreOf(session), absorbViewMode: "inline-summary", deferNewEmergencyTruncate: true,
    });
    const visible = applyAbsorbView(turn.messages, turn.state, loopConfig, tokenCount, "inline-summary");
    return estimateCoreMessages(replayLatchedNudgesToMessages(visible, readAllLatchedEntries(session.metadata, session.transient)).messages);
}

// #2490/#3146: mathematically-doomed forward guard, priced in UTF-8 BYTES of the
// core text against two bars — window×7.5 (densest live-route billing observed,
// ~6.8 B/token, #2122) AND an absolute 2MB floor. Module-scoped so both the
// estimate-only probe (#2313) and the fresh-session forward-once (#3146) share
// the exact same doom math. Exported for the relay egress fuse (#4079) — the
// same "no tokenizer at the densest observed density can fit this" bars.
export const DOOMED_PROBE_BYTES_PER_TOKEN = 7.5;
export const DOOMED_PROBE_ABSOLUTE_BYTES = 2_000_000;

/** #1493: the OUTBOUND payload size (what would actually be sent upstream):
 *  post-fold message content + wire overhead + images. Single source of truth —
 *  BOTH preflightCompressIfNeeded (trigger floor + fit gates) and armFailureShrink
 *  (no-usage arming) measure this, or they diverge (arming once counted the raw
 *  JSON body → raw-history scale, firing preflight on a payload that fit).
 *  Terms: #488 images are invisible to the kernel text model; #470 system+tools
 *  ride the wire too; #767 images billed by resolved mode (buildForwardTarget fallback). */
export function outboundPayloadBreakdown(
    prepared: Prepared,
    opts: ProxyOptions,
    route: ReturnType<typeof resolveUpstream>,
    reqUrl: string,
): { textEstimate: number; overheadEstimate: number; imageTokens: number; payloadEstimate: number; armEstimate: number } {
    const billingUpstream = route?.rewrittenUrl ?? (/^https?:\/\//i.test(reqUrl) ? reqUrl : opts.upstream);
    const imageTokens = imageReserveFor(prepared.session, prepared.protocol, prepared.parsedBody ?? prepared.body, opts, billingUpstream);
    // #1498-F2: a kernel-transform failure leaves processedMessages empty while
    // the outbound IS the raw client body — measure that view instead of arming
    // at wire overhead only (the mirror of localInputEstimate's fallback).
    const msgs = prepared.processedMessages.length > 0 ? prepared.processedMessages : prepared.originalMessages;
    const textEstimate = estimateCoreMessages(msgs);
    const overheadEstimate = estimateWireOverhead(prepared.protocol, (prepared.parsedBody as Record<string, unknown> | undefined) ?? prepared.body);
    // #1498-F1: the arm value is not only a preflight floor — the kernel's
    // tool-result truncation loop consumes it as its remaining-depth input, so
    // an optimistic text estimate (chars/4 undercounts dense JSON/code by up to
    // ~4x, #553) stops the loop one candidate early and re-breaks the #604
    // relay rescue. The arming quantity is therefore floored by the text char
    // bound, which never undershoots and deliberately does NOT count image
    // base64 — image-heavy payloads keep the billing-accurate payloadEstimate
    // (#1493) while text-dominated near-window payloads arm deep enough for the
    // truncation loop to clear hidden upstream tolerances (#604).
    const armEstimate = Math.max(textEstimate, estimateCoreMessagesUpper(msgs)) + overheadEstimate + imageTokens;
    return { textEstimate, overheadEstimate, imageTokens, payloadEstimate: textEstimate + overheadEstimate + imageTokens, armEstimate };
}

/** #2078: `parsed` carries the caller's pre-parsed send body so forward() does
 *  not pay a second full JSON.parse of the largest payload in flight per
 *  request. Three states: undefined = parse here (legacy callers), object =
 *  project from it (numbers identical to re-parsing the same string), null =
 *  caller already tried and failed → keep the prepared projection and skip the
 *  doomed re-parses inside the helpers (they return 0 on unparseable input). */
/** #2117: both calibers of one outbound send, computed in ONE projection pass.
 *  upperBound is the char-count upper bound (every character counts as one
 *  token — never undershoots; the fail-closed decision/display caliber, and
 *  the legacy outboundContextEstimate value). textOverhead is the billing
 *  caliber preflight calibrates with k̂ (#1933 F1): CJK-aware
 *  estimateCoreMessages + system/tools wire overhead. imageTokens is the
 *  separate image term (learned per-route #1843/#1857), kept out of both so
 *  callers can recombine per channel. */
interface OutboundContextEstimates {
    upperBound: number;
    textOverhead: number;
    imageTokens: number;
}

/** #2078: `parsed` carries the caller's pre-parsed send body so forward() does
 *  not pay a second full JSON.parse of the largest payload in flight per
 *  request. Three states: undefined = parse here (legacy callers), object =
 *  project from it (numbers identical to re-parsing the same string), null =
 *  caller already tried and failed → keep the prepared projection and skip the
 *  doomed re-parses inside the helpers (they return 0 on unparseable input). */
export function outboundContextEstimates(
    prepared: Prepared,
    wireBody: string,
    opts: ProxyOptions,
    upstream: string,
    parsed?: Record<string, unknown> | null,
): OutboundContextEstimates {
    let msgs = prepared.processedMessages.length > 0 ? prepared.processedMessages : prepared.originalMessages;
    const project = (value: unknown): void => {
        if (prepared.protocol === "google") {
            msgs = googleToCore(value as GoogleRequestBody).msgs;
        }
    };
    let raw: string | Record<string, unknown>;
    if (parsed === undefined) {
        try { project(JSON.parse(wireBody)); } catch { /* Preserve the prepared projection if the wire codec cannot project a provider extension. */ }
        raw = wireBody;
    } else if (parsed !== null) {
        try { project(parsed); } catch { /* Preserve the prepared projection if the wire codec cannot project a provider extension. */ }
        raw = parsed;
    } else {
        raw = "";
    }
    const overhead = estimateWireOverhead(prepared.protocol, raw);
    const imageTokens = imageReserveFor(prepared.session, prepared.protocol, raw, opts, upstream);
    return {
        upperBound: estimateCoreMessagesUpper(msgs) + overhead + imageTokens,
        textOverhead: estimateCoreMessages(msgs) + overhead,
        imageTokens,
    };
}

export function outboundContextEstimate(
    prepared: Prepared,
    wireBody: string,
    opts: ProxyOptions,
    upstream: string,
    parsed?: Record<string, unknown> | null,
): number {
    return outboundContextEstimates(prepared, wireBody, opts, upstream, parsed).upperBound;
}

// #5000/#4543: the core-text byte floor (estimateCoreMessagesUpperBytes) prices
// only m.text — tools[], tool_calls[].function.arguments, the system prompt and
// the JSON envelope are invisible to it, so a body can ride multi-MB over the
// window on the wire while every projection-based doom gate stays silent
// (incident #5000: 55.2 MiB wire body whose core text cleared the floor;
// #4543: a 4.1 MiB CJK body the 7.5 B/tok floor can only see past ~7.5 MB on a
// 1M window). Price the ACTUAL outbound body instead: the same CJK-aware leaf
// walk the #554 side-request guard uses (estimateRawBodyTokens) counts every
// string field of the serialized request — the conservative overcount (ids,
// roles, structural strings) is the right bias for a fail-closed gate. Image
// tokens are charged separately by the caller (they sit in binary-carrying
// keys the walk excludes by design). Unparseable bodies return undefined —
// callers keep the byte-floor fallback for them.
interface MeasuredOutbound {
    tokens: number;
    breakdown: RawBodyBreakdown;
}

// #5000 item 3: dimension clause for the measured-doom messages — which part
// of the body carries the mass, so "trim the oversized content" tells the
// operator WHERE (a 55.2 MiB #5000 body with 1.44 MiB of messages[] means the
// mass is tools[], not a giant paste).
export function measuredBreakdownClause(b: RawBodyBreakdown): string {
    return `messages ~${b.messages.toLocaleString("en-US")} · tools[] ~${b.tools.toLocaleString("en-US")} · system ~${b.system.toLocaleString("en-US")} · other ~${b.other.toLocaleString("en-US")}`;
}

export function measuredOutbound(prepared: { body: string | Buffer; parsedBody?: unknown }): MeasuredOutbound | undefined {
    let parsed: unknown = prepared.parsedBody;
    if (parsed === undefined) {
        const raw = typeof prepared.body === "string" ? prepared.body : prepared.body.toString("utf8");
        try {
            parsed = JSON.parse(raw);
        } catch {
            return undefined;
        }
    }
    const breakdown = estimateRawBodyBreakdown(parsed);
    return { tokens: breakdown.total, breakdown };
}
