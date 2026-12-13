import { applyEstimateCalibration } from "./util.js";
import type { Session } from "./session.js";

const FOLD_CREDIT_MIN_SCALE = 0.5;
const FOLD_CREDIT_MAX_SCALE = 2.5;
const FOLD_CREDIT_UPWARD_SAFETY_RATIO = 0.9;

/** Scale local folded token savings into the session's calibrated billing space
 *  for compressCreditTokens / lastInputTokens deduction. Falls back to raw
 *  liveTokensCompressed whenever no provenance-verified same-origin/model
 *  factor exists, and caps upward scaling conservatively so post-fold usage
 *  never underestimates below fixed system/tool overhead + remaining live view. */
export function computeFoldCreditTokens(input: {
    liveTokensCompressed: number;
    viewTokens: number;
    postCtx: number;
    preFoldUsageTokens: number;
    lastInputTokensSource: Session["stats"]["lastInputTokensSource"];
    kFactor: number | undefined;
    kOrigin: string | undefined;
    upstreamOrigin: string | undefined;
}): number {
    const live = Math.max(0, Math.round(input.liveTokensCompressed));
    if (live <= 0) return 0;
    if (input.lastInputTokensSource !== "usage" || input.preFoldUsageTokens <= 0) return live;
    if (input.kFactor === undefined || !Number.isFinite(input.kFactor) || input.kFactor <= 0) return live;
    const clampedK = Math.min(FOLD_CREDIT_MAX_SCALE, Math.max(FOLD_CREDIT_MIN_SCALE, input.kFactor));
    const scaled = Math.round(applyEstimateCalibration(live, clampedK, input.kOrigin, input.upstreamOrigin));
    if (scaled === live) return live;
    if (scaled < live) {
        return Math.max(1, scaled);
    }
    const shrinkRatio = input.viewTokens > 0 ? Math.min(1, live / input.viewTokens) : 0;
    const ratioCap = Math.round(input.preFoldUsageTokens * shrinkRatio * FOLD_CREDIT_UPWARD_SAFETY_RATIO);
    const floorCap = Math.max(0, Math.round(input.preFoldUsageTokens - Math.max(0, input.postCtx)));
    const safeCap = Math.max(live, Math.min(ratioCap, floorCap));
    return Math.min(scaled, safeCap);
}
