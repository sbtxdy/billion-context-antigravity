import { countMessageTokens, FOLD_CLAIM_WARM_HIT_PCT, hashContent, type Config, type CoreMessage } from "acp-kernel";
import { eligibleCommandResults } from "./adaptive-command.js";
import { idleColdThreshold } from "./batch-prune.js";
import { resolveBatchPruneConfig } from "./batch-prune-policy.js";
import { isRetainedPrefixWarm, normalizeModelCacheIdentity } from "./cache-ledger-shared.js";
import type { LedgerLine } from "./cache-ledger.js";
import type { ResolvedKernelConfig } from "./compress-settings.js";
import { commandPreviewReuse, commandReuse, type AdaptiveAssessment } from "./context-feedback.js";
import type { Session } from "./session.js";
import { resolveIdleColdTtlOptions } from "./ttl-calibration.js";
import { normalizeUpstreamOrigin } from "./util.js";

// Keep within the cache ledger's detailed tail. A tool loop with ten
// model calls is one incoming request, not evidence for ten future turns.
const WINDOW = 24;
const MIN_SAMPLES = 4;

function recentUsage(session: Session, model: string, origin: string, idleMs: number) {
    const { metadata } = session;
    const ledger = metadata.cacheLedger as { lines?: LedgerLine[] } | undefined;
    const lines = Array.isArray(ledger?.lines) ? ledger.lines : [];
    const since = typeof metadata.nativeCompactionAt === "number" ? metadata.nativeCompactionAt : 0;
    const turns: LedgerLine[] = [];
    let nextAt = Date.now();
    let nextSeq = Infinity;
    for (let i = lines.length - 1; i >= 0 && i >= lines.length - WINDOW; --i) {
        const l = lines[i];
        if (!l || l.proto !== "google" || normalizeModelCacheIdentity(l.model) !== model ||
            typeof l.up !== "string" || normalizeUpstreamOrigin(l.up) !== origin ||
            !Number.isSafeInteger(l.at) || l.at <= since || l.at > nextAt || nextAt - l.at >= idleMs ||
            !Number.isSafeInteger(l.seq) || l.seq < 1 || l.seq >= nextSeq ||
            l.evidence || l.abortedNear || l.sw || l.ef || l.kw || l.pw || l.uw || l.sf || l.pf || l.rs) break;
        nextAt = l.at;
        nextSeq = l.seq;
        if (l.captureRound === 1) turns.push(l);
        else if (!Number.isSafeInteger(l.captureRound) || !(l.captureRound! > 1)) break;
    }
    let usageSamples = 0;
    let warmRun = 0;
    let lastMeasured = false;
    const matureSeqs = new Set<number>();
    for (let i = turns.length - 1; i >= 0; --i) {
        const l = turns[i]!;
        lastMeasured = !l.unk && l.input > 0 && Number.isFinite(l.input) && Number.isFinite(l.cached) &&
            l.cached >= 0 && l.cached <= l.input && typeof l.hitPct === "number" && l.hitPct >= 0 && l.hitPct <= 100;
        if (lastMeasured) {
            usageSamples++;
            // Confirmed archives use the settled sequence itself. Keep the two
            // newest requests out and never borrow a preceding idle/loop row.
            if (i >= 2) matureSeqs.add(l.seq);
        }
        warmRun = lastMeasured && isRetainedPrefixWarm(l.hitPct, l.cached, l.input, turns[i + 1]?.input, FOLD_CLAIM_WARM_HIT_PCT)
            ? warmRun + 1 : 0;
    }
    return {
        usageSamples, usageWindow: turns.length, warmRun,
        reliable: lastMeasured && usageSamples >= MIN_SAMPLES && usageSamples * 4 >= turns.length * 3,
        matureSeqs,
    };
}

type Trial = {
    config: Config;
    scope: string;
    assessment?: AdaptiveAssessment;
    suppressCommandPreviews?: true;
    horizonTrial?: { turns: number; observe: boolean; pressureLimit: number };
};

/** A count-only probe may inspect the preview pause without adopting any
 *  trial state. Never put transient IDs on the effective session config,
 *  because it participates in replay latches. */
export function planAdaptiveContext(
    session: Session, config: ResolvedKernelConfig, model: string | undefined, upstream: string,
    messages: readonly CoreMessage[], known: ReadonlySet<string>,
    baseline?: { tokens: number; scale: number; images: number },
): Trial | undefined {
    const mode = config.adaptiveContext;
    const identity = normalizeModelCacheIdentity(model);
    const origin = normalizeUpstreamOrigin(upstream);
    const ccr = config.ccr;
    if ((mode !== "observe" && mode !== "active") || !identity || !origin || !ccr?.enabled ||
        session.inFlight > 1 || !Number.isSafeInteger(ccr.minToolTokens) || ccr.minToolTokens < 0) return;
    const scope = hashContent(JSON.stringify([identity, origin])).slice(0, 32);
    const trial: Trial = { config, scope };
    // Idle saves bound lastMessages to a folded suffix. The kernel snapshots
    // the exact pre-pipeline ID sequence, including the omitted older turns.
    const previous = session.state.lastPassIds;
    if (!baseline || !previous?.length || previous.length >= messages.length ||
        session.stats.lastInputTokensSource !== "usage" || normalizeModelCacheIdentity(session.stats.lastInputTokensModel) !== identity ||
        normalizeUpstreamOrigin(session.stats.lastInputTokensOrigin) !== origin ||
        previous.some((id, i) => id !== messages[i]?.id) || messages.slice(previous.length).some(m => known.has(m.id))) return trial;
    const bp = resolveBatchPruneConfig(config.batchPrune);
    // Price the incoming delta BEFORE any experimental reductions. Otherwise
    // a trial can mask the very emergency that must disable it.
    const pressureLimit = config.modelContextLimit * Math.min(1, config.truncate.threshold, config.nudge.emergencyThresholdPct,
        bp.enabled && bp.snipEnabled ? bp.snipTriggerRatio : 1);
    let delta = 0;
    for (let i = previous.length; i < messages.length; i++) delta += countMessageTokens(messages[i]!);
    const projected = Math.max(baseline.tokens, session.stats.lastInputTokens) + Math.ceil(delta * baseline.scale) + baseline.images;
    if (!Number.isFinite(projected) || !(projected < pressureLimit)) return trial;
    const ttl = bp.idleColdUseCalibratedTtl ? resolveIdleColdTtlOptions(upstream, identity, bp.idleColdTtlMultiplier) : {};
    const usage = recentUsage(session, identity, origin, idleColdThreshold(bp, ttl).idleThresholdMs);
    const { usageSamples, usageWindow, warmRun } = usage;
    const { shellSamples, shellReused } = commandReuse(session.metadata, scope, usage.matureSeqs);
    const baseFloor = ccr.minToolTokens;
    const baseHorizon = bp.horizonTurns;
    const observe = mode === "observe";
    // Pausing allows the full result through, so require several independent
    // requests *and* actual inline costs that erased the projection savings.
    // Use a short retrospective window: once paused, samples expire and the
    // proxy can learn again even in a long, unbroken session.
    const preview = ccr.compactCommands && baseFloor > 0
        ? commandPreviewReuse(session.metadata, scope, new Set([...usage.matureSeqs].slice(-2 * MIN_SAMPLES)))
        : undefined;
    // One prior read and one prior non-read smooth the rate toward 50%.
    const pause = !!preview && usage.reliable && preview.samples >= MIN_SAMPLES &&
        (preview.reused + 1) * 3 >= (preview.samples + 2) * 2 && preview.returned >= preview.saved;
    if (pause && !observe) trial.suppressCommandPreviews = true;
    // Smooth reuse towards 50%. Archives with substantial reuse should
    // remain inline. Never lower the normal floor by more than half.
    const reuse = (shellReused + 1) / (shellSamples + 2);
    const proposedFloor = !pause && usage.reliable && warmRun >= 3 && shellSamples >= MIN_SAMPLES && reuse < 0.25
        ? Math.ceil(baseFloor * (0.5 + 2 * reuse)) : baseFloor;
    const proposedHorizon = usage.reliable && bp.enabled
        ? Math.min(Math.floor(baseHorizon * 1.5), Math.max(Math.ceil(baseHorizon / 2), warmRun)) : baseHorizon;
    if (proposedFloor < baseFloor) {
        const ids = eligibleCommandResults(messages, known);
        if (ids.size) trial.config = { ...config, ccr: { ...ccr, ingressTrial: { ids, floor: proposedFloor, observe } } };
    }
    if (proposedHorizon !== baseHorizon) trial.horizonTrial = { turns: proposedHorizon, observe, pressureLimit };
    trial.assessment = {
        mode, usageSamples, usageWindow, warmRun, shellSamples, shellReused, baseFloor, proposedFloor, baseHorizon,
        ...(preview?.samples && { commandPreviews: { samples: preview.samples, reused: preview.reused, pause } }),
        proposedHorizon, extraArchives: 0, extraSaved: 0,
    };
    return trial;
}
