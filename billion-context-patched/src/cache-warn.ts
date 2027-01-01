import type { Session } from "./session.js";
import { isGemini4Model, settleUsageSample, type LedgerLine, type UsageReport } from "./cache-ledger.js";
import { isForeignMembership } from "./request-membership.js";
import { log } from "./logger.js";

/**
 * #499 P1b: upstream prompt-cache collapse warning. A warm session normally
 * rides the provider's prefix cache (90%+ hit). When a restart or a session
 * fork makes every request cold, the raw resend is expensive but INVISIBLE:
 * requests succeed, so no error path fires — the only trace is a hit ratio
 * that fell off a cliff. This watches each usage sample; once a session has
 * demonstrated a healthy cache (≥HIGH_HIT on a large input) and then logs
 * LOW_RUN consecutive large inputs with ~zero hits, it warns once per
 * healthy cache namespace with the numbers and likely causes.
 * Diagnostics only — no session state is changed.
 */

const MIN_INPUT = 8000;
const HIGH_HIT = 0.5;
const LOW_HIT = 0.1;
const LOW_RUN = 5;
const MAX_TRACKED_SESSIONS = 1024;

interface CacheWatch {
    sawHigh: boolean;
    lowRun: number;
    warned: boolean;
}

const watches = new Map<string, CacheWatch>();

/** Settle once, then use the ledger's exact measurement for the warning and usage log. */
export function settleAndWarnCacheCollapse(session: Session, usage: UsageReport): number | null {
    const line = settleUsageSample(session, usage);
    const cached = line.hitPct === null ? null : line.cached;
    if (!isForeignMembership(session.transient?.requestMembership) && line.evidence !== "out-of-order") {
        observeCacheHit(session, line.input, cached, line);
    }
    return cached;
}

/** Compatibility path for callers with numeric samples but no settlement handle. */
export function warnCacheCollapse(session: Session, input: number, cached: number, prevInputOverride?: number): void {
    const lines = (session.metadata?.cacheLedger as { lines?: LedgerLine[] } | undefined)?.lines;
    const last = Array.isArray(lines) ? lines.at(-1) : undefined;
    const paired = last?.input === input && last.cached === cached ? last : undefined;
    observeCacheHit(session, input, paired?.hitPct === null ? null : cached, paired, prevInputOverride);
}

function observeCacheHit(session: Session, input: number, cached: number | null, line?: LedgerLine, prevInputOverride?: number): void {
    if (watches.size >= MAX_TRACKED_SESSIONS && !watches.has(session.id)) {
        const oldest = watches.keys().next().value;
        if (oldest !== undefined) watches.delete(oldest);
    }
    const watch = watches.get(session.id) ?? { sawHigh: false, lowRun: 0, warned: false };
    watches.set(session.id, watch);
    // A fresh conversation or cache namespace needs its own healthy baseline.
    if (line && (line.nb || line.sw || line.pw || line.uw || line.ef || line.kw || line.rs)) {
        watch.sawHigh = false;
        watch.lowRun = 0;
        watch.warned = false;
    }
    if (input < MIN_INPUT || cached === null) {
        watch.lowRun = 0;
        return;
    }
    const hit = cached / input;
    if (hit >= HIGH_HIT) {
        watch.sawHigh = true;
        watch.lowRun = 0;
        return;
    }
    if (!watch.sawHigh || watch.warned) return;
    // A +500 input delta can still lose a 90k prefix. Only the ledger knows
    // whether the actual re-bill fits one Gemini tail block (sdtr).
    const explained = line
        ? line.sdtr === 1 || line.foldSeq !== null || line.cause !== undefined || (line.prov !== undefined && line.prov !== "side")
        : unpairedSmallDelta(session, input, prevInputOverride);
    if (hit > LOW_HIT || explained) {
        watch.lowRun = 0;
        return;
    }
    watch.lowRun++;
    if (watch.lowRun < LOW_RUN) return;
    watch.warned = true;
    log(
        "warn",
        `[${session.id}] upstream prompt-cache collapse: ${LOW_RUN} consecutive large requests at ~0% hit (last: input=${input}, cached=${cached}) after earlier ≥${Math.round(HIGH_HIT * 100)}% hits — the context is being resent cold every turn. Likely causes: proxy/session restart re-forked the session (#499), or the upstream KV cache was dropped (window/deployment change). Check the session id upstream sees and compress.modelContextLimit.`,
    );
}

// Without a paired ledger line a numeric caller cannot disambiguate tail churn.
function unpairedSmallDelta(session: Session, input: number, prevInputOverride?: number): boolean {
    const model = session.metadata?.lastModel;
    const prev = prevInputOverride ?? session.stats?.lastInputTokens ?? 0;
    return typeof model === "string" && isGemini4Model(model) && prev > 0 && input > prev && input - prev < 2050;
}
