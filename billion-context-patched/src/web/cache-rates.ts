/** A rate and its three miss buckets must describe the same input window.
 *  Session stats include unreported cache usage and can predate the ledger. */
type MeasuredUsage = { input: number; cached: number; nc: number; cr: number; tr: number };

function cacheRates(input: number, cached: number, measured?: MeasuredUsage) {
    if (!measured) {
        // Stats-only records predate attribution. Preserve their whole-percent display.
        return { cacheRateInput: input, cacheRateCached: cached, hitPct: input > 0 ? Math.round(cached / input * 100) : null };
    }
    const { input: base, cached: hits, nc, cr, tr } = measured;
    const pct = (tokens: number) => Math.round((tokens / base * 100) * 10) / 10;
    return {
        cacheRateInput: base,
        cacheRateCached: hits,
        hitPct: base > 0 ? pct(hits) : null,
        ...(base > 0 ? { missDropNew: pct(nc), missDropComp: pct(cr), missDropTtl: pct(tr) } : {}),
    };
}

/** Access the compact aggregate without creating or migrating a ledger on reads. */
export function sessionCacheRates(stats: { inputTokens: number; cachedTokens: number; cacheSamples: number }, ledger: unknown) {
    const usage = (ledger as { agg?: Partial<MeasuredUsage> & { requests?: number } } | undefined)?.agg;
    const hasLedger = (usage?.requests ?? 0) > 0;
    // A positive hit count is itself evidence on older records without cacheSamples.
    const legacyInput = stats.cacheSamples > 0 || stats.cachedTokens > 0 ? stats.inputTokens : 0;
    const { hitPct, ...fields } = cacheRates(legacyInput, stats.cachedTokens, hasLedger ? {
        input: usage?.input ?? 0, cached: usage?.cached ?? 0, nc: usage?.nc ?? 0, cr: usage?.cr ?? 0, tr: usage?.tr ?? 0,
    } : undefined);
    return { cacheHitPct: hitPct, ...(hasLedger ? { hasLedger: true } : {}), ...fields };
}

/** Merge raw counts, never rounded percentages. Use the legacy fallback only
 *  in groups without measurable ledger input; unknown-only rows never dilute it. */
export class CacheRateTotals {
    private legacyInput = 0;
    private legacyCached = 0;
    private measured = { input: 0, cached: 0, nc: 0, cr: 0, tr: 0 };

    add(s: { hasLedger?: boolean; cacheRateInput: number; cacheRateCached: number; newContent?: number; compRepay?: number; ttlRepay?: number }) {
        if (!s.hasLedger) {
            this.legacyInput += s.cacheRateInput;
            this.legacyCached += s.cacheRateCached;
            return;
        }
        this.measured.input += s.cacheRateInput;
        this.measured.cached += s.cacheRateCached;
        this.measured.nc += s.newContent ?? 0;
        this.measured.cr += s.compRepay ?? 0;
        this.measured.tr += s.ttlRepay ?? 0;
    }

    summary() {
        return cacheRates(this.legacyInput, this.legacyCached, this.measured.input > 0 ? this.measured : undefined);
    }

    overview() {
        const { input, nc, cr, tr } = this.measured;
        const { cacheRateInput, cacheRateCached, hitPct } = this.summary();
        return { cacheRateInput, cacheRateCached, hitPct, missInputTotal: input, missNewTotal: nc, missCompTotal: cr, missTtlTotal: tr };
    }
}
