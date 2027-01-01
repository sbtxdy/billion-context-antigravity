import type { Prompts } from "acp-kernel";
import { resolveOutputHeadroomCap } from "../util.js";
import type { IngestCleanConfig } from "../ingest-clean.js";
import type { BatchPruneConfig } from "../batch-prune.js";
import type { CompressAuditConfig } from "../compress-audit.js";
import type { CompressSettings } from "./compress-types.js";

// Compile-time exhaustive key map: adding a field to CompressSettings without
// updating this map (and parseCompressSettings below) fails `tsc --noEmit`.
const COMPRESS_SETTING_KEYS_MAP = {
    modelContextLimit: true,
    outputHeadroomMaxPct: true,
    maxContextLimit: true,
    emergencyThresholdPercent: true,
    nudgeGrowthTokens: true,
    nudgeMinUsage: true,
    nudgeIgnoredBackoff: true,
    minPressureBenefitTokens: true,
    requireUsageSampleForPressure: true,
    maxEstimateHoldRounds: true,
    tierNudgeTokens: true,
    nudgeModelDecided: true,
    nudgeDecisionMaxTokens: true,
    requireNudge: true,
    requireRecommendation: true,
    postComPressTail: true,
    preserveRecentMessages: true,
    preserveRecentTokens: true,
    minCompressRangeChars: true,
    minCompressRange: true,
    cacheLedgerLinesMax: true,
    foldMaxOrder: true,
    foldFastResendDelta: true,
    maxSummaryLength: true,
    minSummaryLength: true,
    tiers: true,
    protectedLatestTools: true,
    protectedTools: true,
    protectedUserPatterns: true,
    neverPreserveRecentTools: true,
    preserveRecentTools: true,
    visibilityMarkers: true,
    messageTimestamps: true,
    streamSummary: true,
    prompts: true,
    acknowledgePromptsRisk: true,
    promptPack: true,
    absorb: true,
    blockOps: true,
    ccr: true,
    search: true,
    rules: true,
    outputSteering: true,
    priceProfile: true,
    reconcile: true,
    anchoredSummary: true,
    selfCompactRubric: true,
    compactPrompt: true,
    deferInLoopFoldRefresh: true,
    cjkWeightedGates: true,
    partialPrefixCommit: true,
    ingestClean: true,
    adaptiveContext: true,
    batchPrune: true,
    compressAudit: true,
    summaryModel: true,
    injectTool: true,
    injectNudge: true,
} as const satisfies Record<keyof CompressSettings | "injectTool" | "injectNudge", true>;

// Retired compress keys tolerated silently for backward compatibility with older configs.
const RETIRED_COMPRESS_COMPAT_KEYS = new Set<string>([
    "externalSummary",
    "compressAtFoldPoint",
    "compressAtFoldPointClearThinking",
]);

/** Single source of truth for all valid + retired `compress.*` field names. */
export const COMPRESS_SETTING_FIELDS: ReadonlySet<string> = new Set([
    ...Object.keys(COMPRESS_SETTING_KEYS_MAP),
    ...RETIRED_COMPRESS_COMPAT_KEYS,
]);

export function parseCompressSettings(v: unknown): (CompressSettings & { injectTool?: boolean; injectNudge?: boolean }) | undefined {
    if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
    const obj = v as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
        if (obj[key] !== undefined && !COMPRESS_SETTING_FIELDS.has(key)) return undefined;
    }
    const out: CompressSettings = {};
    const numberOrPercent = (value: unknown): value is number | string =>
        typeof value === "number" && Number.isFinite(value)
        || (typeof value === "string" && /^\d+(\.\d+)?%$/.test(value.trim()));
    let ok = true;
    const takeNumber = (key: keyof CompressSettings): void => {
        if (!(key in obj)) return;
        if (typeof obj[key] !== "number" || !Number.isFinite(obj[key] as number)) ok = false;
        else (out as Record<string, unknown>)[key] = obj[key];
    };
    for (const key of ["modelContextLimit", "maxContextLimit", "emergencyThresholdPercent"] as const) {
        if (!(key in obj)) continue;
        if (!numberOrPercent(obj[key])) { ok = false; continue; }
        (out as Record<string, unknown>)[key] = typeof obj[key] === "string" ? (obj[key] as string).trim() : obj[key];
    }
    for (const key of ["nudgeGrowthTokens", "preserveRecentMessages", "preserveRecentTokens", "minCompressRange", "minCompressRangeChars"] as const) {
        takeNumber(key);
    }
    // Host-side retention caps for engine state kept inside session.metadata.
    // The ledger window may be 0 (cap off); the fold caps must be positive —
    // a 0 tail length would silently disable the clean-resend path.
    if ("cacheLedgerLinesMax" in obj) {
        const v = obj.cacheLedgerLinesMax;
        if (typeof v !== "number" || !Number.isInteger(v) || v < 0) ok = false;
        else out.cacheLedgerLinesMax = v;
    }
    for (const key of ["foldMaxOrder", "foldFastResendDelta"] as const) {
        if (!(key in obj)) continue;
        const v = obj[key];
        if (typeof v !== "number" || !Number.isInteger(v) || v < 1) ok = false;
        else (out as Record<string, unknown>)[key] = v;
    }
    if ("nudgeMinUsage" in obj) {
        const v = obj.nudgeMinUsage;
        if (!numberOrPercent(v)) {
            ok = false;
        } else {
            const pct = typeof v === "number" ? v : Number(v.trim().slice(0, -1)) / 100;
            if (!Number.isFinite(pct) || pct < 0 || pct > 1) ok = false;
            else out.nudgeMinUsage = typeof v === "string" ? v.trim() : v;
        }
    }
    if ("nudgeIgnoredBackoff" in obj) {
        const v = obj.nudgeIgnoredBackoff;
        if (typeof v !== "number" || !Number.isFinite(v) || v < 1) ok = false;
        else out.nudgeIgnoredBackoff = v;
    }
    // #3635: summary-length caps map onto kernel compress.{max,min}SummaryLength.
    // 0 is meaningful (unbounded cap / disabled floor), negative is not — so
    // validate stricter than takeNumber instead of reusing it.
    for (const key of ["maxSummaryLength", "minSummaryLength"] as const) {
        if (!(key in obj)) continue;
        const v = obj[key];
        if (typeof v !== "number" || !Number.isFinite(v) || v < 0) ok = false;
        else (out as Record<string, unknown>)[key] = v;
    }
    // #2228: the decision side-call budget must be positive — 0/negative would
    // starve the call, so validate stricter than takeNumber.
    if ("nudgeDecisionMaxTokens" in obj) {
        const v = obj.nudgeDecisionMaxTokens;
        if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
            ok = false;
        } else {
            out.nudgeDecisionMaxTokens = Math.floor(v);
        }
    }
    if ("outputHeadroomMaxPct" in obj) {
        const v = obj.outputHeadroomMaxPct;
        if (typeof v !== "number" && typeof v !== "string") ok = false;
        else {
            const pct = resolveOutputHeadroomCap(v);
            if (!Number.isFinite(pct) || pct < 0) ok = false;
            else out.outputHeadroomMaxPct = v;
        }
    }
    if ("tiers" in obj) {
        if (typeof obj.tiers !== "boolean") ok = false;
        else out.tiers = obj.tiers;
    }
    if ("tierNudgeTokens" in obj && obj.tierNudgeTokens !== undefined) {
        const v = obj.tierNudgeTokens;
        if (!v || typeof v !== "object" || Array.isArray(v)) {
            ok = false;
        } else {
            const vo = v as Record<string, unknown>;
            const cleaned: NonNullable<CompressSettings["tierNudgeTokens"]> = {};
            for (const key of ["t1", "t2", "t3"] as const) {
                if (!(key in vo)) continue;
                const x = vo[key];
                if (typeof x !== "number" || !Number.isFinite(x) || x < 1) { ok = false; continue; }
                cleaned[key] = x;
            }
            if (ok && Object.keys(cleaned).length > 0) out.tierNudgeTokens = cleaned;
        }
    }
    if ("nudgeModelDecided" in obj) {
        if (typeof obj.nudgeModelDecided !== "boolean") ok = false;
        else out.nudgeModelDecided = obj.nudgeModelDecided;
    }
    // #5683: unprompted/out-of-bounds compression policy gates — plain booleans,
    // off unless explicitly set (an explicit false at a deeper level disables).
    // #7318: postComPressTail is the same species — plain boolean, off unless
    // explicitly enabled (default-off recommendation surface).
    for (const key of ["requireNudge", "requireRecommendation", "postComPressTail"] as const) {
        if (!(key in obj)) continue;
        if (typeof obj[key] !== "boolean") ok = false;
        else out[key] = obj[key];
    }
    // #3211: an explicit 0 is meaningful (legacy any-pending), so validate
    // >= 0 instead of takeNumber's plain finite check.
    if ("minPressureBenefitTokens" in obj) {
        const v = obj.minPressureBenefitTokens;
        if (typeof v !== "number" || !Number.isFinite(v) || v < 0) ok = false;
        else out.minPressureBenefitTokens = Math.floor(v);
    }
    if ("requireUsageSampleForPressure" in obj) {
        if (typeof obj.requireUsageSampleForPressure !== "boolean") ok = false;
        else out.requireUsageSampleForPressure = obj.requireUsageSampleForPressure;
    }
    if ("maxEstimateHoldRounds" in obj) {
        const v = obj.maxEstimateHoldRounds;
        if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || !Number.isInteger(v)) ok = false;
        else out.maxEstimateHoldRounds = Math.floor(v);
    }
    for (const key of ["protectedLatestTools", "protectedTools"] as const) {
        if (!(key in obj) || obj[key] === undefined) continue;
        const v = obj[key];
        if (!Array.isArray(v) || v.length === 0 || v.some((x) => typeof x !== "string" || x.trim().length === 0)) ok = false;
        else (out as Record<string, unknown>)[key] = (v as string[]).map((x) => x.trim());
    }
    if ("protectedUserPatterns" in obj && obj.protectedUserPatterns !== undefined) {
        const v = obj.protectedUserPatterns;
        if (!Array.isArray(v) || v.length === 0 || v.some((x) => typeof x !== "string" || x.trim().length === 0)) ok = false;
        else out.protectedUserPatterns = (v as string[]).map((x) => x.trim());
    }
    // neverPreserveRecentTools keeps the kernel semantics that an explicit
    // empty array is meaningful (excludes nothing — the #1198/#1277 escape
    // hatch), so unlike the two protectedTools knobs an empty array passes.
    if ("neverPreserveRecentTools" in obj && obj.neverPreserveRecentTools !== undefined) {
        const v = obj.neverPreserveRecentTools;
        if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x.trim().length === 0)) ok = false;
        else out.neverPreserveRecentTools = (v as string[]).map((x) => x.trim());
    }
    // preserveRecentTools is a pure no-op when empty, so — like the
    // protectedTools knobs — an empty array is rejected (a bare [] here is
    // almost certainly a typo for neverPreserveRecentTools: []).
    if ("preserveRecentTools" in obj && obj.preserveRecentTools !== undefined) {
        const v = obj.preserveRecentTools;
        if (!Array.isArray(v) || v.length === 0 || v.some((x) => typeof x !== "string" || x.trim().length === 0)) ok = false;
        else out.preserveRecentTools = (v as string[]).map((x) => x.trim());
    }
    if ("visibilityMarkers" in obj) {
        if (typeof obj.visibilityMarkers !== "boolean") ok = false;
        else out.visibilityMarkers = obj.visibilityMarkers;
    }
    if ("messageTimestamps" in obj) {
        if (typeof obj.messageTimestamps !== "boolean") ok = false;
        else out.messageTimestamps = obj.messageTimestamps;
    }
    if ("streamSummary" in obj) {
        if (typeof obj.streamSummary !== "boolean") ok = false;
        else out.streamSummary = obj.streamSummary;
    }
    if ("rules" in obj) {
        if (typeof obj.rules !== "boolean") ok = false;
        else out.rules = obj.rules;
    }
    // Injection toggles are file-level fields (FileConfig.compress) honored by
    // loadOptions via `=== false`; the web UI shows them from the raw file
    // block, so they must round-trip here. Dropping them would silently
    // re-enable injectTool/injectNudge on an unchanged save.
    for (const key of ["injectTool", "injectNudge"] as const) {
        if (key in obj) {
            if (typeof obj[key] !== "boolean") ok = false;
            else (out as Record<string, unknown>)[key] = obj[key];
        }
    }
    if ("acknowledgePromptsRisk" in obj) {
        if (typeof obj.acknowledgePromptsRisk !== "boolean") ok = false;
        else out.acknowledgePromptsRisk = obj.acknowledgePromptsRisk;
    }
    if ("absorb" in obj && obj.absorb !== undefined) {
        const a = obj.absorb;
        if (!a || typeof a !== "object" || Array.isArray(a)) {
            ok = false;
        } else {
            const ao = a as Record<string, unknown>;
            const cleaned: NonNullable<CompressSettings["absorb"]> = {};
            for (const key of ["enabled", "minToolTokens", "contextThresholdPct", "excludeTools", "toolName", "mediaOnly"] as const) {
                if (!(key in ao)) continue;
                const v = ao[key];
                if (key === "enabled" || key === "mediaOnly") {
                    if (typeof v !== "boolean") { ok = false; continue; }
                    if (key === "enabled") cleaned.enabled = v;
                    else cleaned.mediaOnly = v;
                } else if (key === "minToolTokens") {
                    if (typeof v !== "number" || !Number.isFinite(v)) { ok = false; continue; }
                    cleaned.minToolTokens = v;
                } else if (key === "contextThresholdPct") {
                    if (!numberOrPercent(v)) { ok = false; continue; }
                    cleaned.contextThresholdPct = typeof v === "string" ? v.trim() : v;
                } else if (key === "excludeTools") {
                    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) { ok = false; continue; }
                    cleaned.excludeTools = [...v] as string[];
                } else {
                    if (typeof v !== "string" || v.trim().length === 0) { ok = false; continue; }
                    cleaned.toolName = v.trim();
                }
            }
            if (ok) out.absorb = cleaned;
        }
    }
    if ("blockOps" in obj && obj.blockOps !== undefined) {
        const b = obj.blockOps;
        if (!b || typeof b !== "object" || Array.isArray(b)) {
            ok = false;
        } else {
            const bo = b as Record<string, unknown>;
            const cleaned: NonNullable<CompressSettings["blockOps"]> = {};
            for (const key of ["enabled"] as const) {
                if (!(key in bo)) continue;
                const v = bo[key];
                if (typeof v !== "boolean") { ok = false; continue; }
                cleaned.enabled = v;
            }
            if (ok) out.blockOps = cleaned;
        }
    }
    if ("ccr" in obj && obj.ccr !== undefined) {
        const c = obj.ccr;
        if (!c || typeof c !== "object" || Array.isArray(c)) {
            ok = false;
        } else {
            const co = c as Record<string, unknown>;
            const cleaned: NonNullable<CompressSettings["ccr"]> = {};
            const allowedCcrKeys = new Set([
                "enabled",
                "minToolTokens",
                "excludeTools",
                "toolName",
                "maxHeadChars",
                "exemptErrors",
                "compactCommands",
                "incrementalReads",
                "taskFocus",
                "previewMode",
                "maxPreviewChars",
                "maxPreviewLines",
                "retrieveInlineTokens",
            ]);
            for (const key of Object.keys(co)) {
                if (!allowedCcrKeys.has(key)) { ok = false; continue; }
                const v = co[key];
                if (v === undefined) continue;
                if (key === "enabled" || key === "exemptErrors" || key === "compactCommands" || key === "incrementalReads" || key === "taskFocus") {
                    if (typeof v !== "boolean") { ok = false; continue; }
                    cleaned[key] = v;
                } else if (key === "minToolTokens" || key === "maxHeadChars") {
                    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) { ok = false; continue; }
                    cleaned[key] = v;
                } else if (key === "retrieveInlineTokens") {
                    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) { ok = false; continue; }
                    cleaned.retrieveInlineTokens = Math.floor(v);
                } else if (key === "maxPreviewChars") {
                    if (typeof v !== "number" || !Number.isFinite(v) || v < 40) { ok = false; continue; }
                    cleaned.maxPreviewChars = Math.floor(v);
                } else if (key === "maxPreviewLines") {
                    if (typeof v !== "number" || !Number.isFinite(v) || v < 1) { ok = false; continue; }
                    cleaned.maxPreviewLines = Math.floor(v);
                } else if (key === "previewMode") {
                    if (v !== "head" && v !== "structured") { ok = false; continue; }
                    cleaned.previewMode = v;
                } else if (key === "excludeTools") {
                    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) { ok = false; continue; }
                    cleaned.excludeTools = [...v] as string[];
                } else {
                    if (typeof v !== "string" || v.trim().length === 0) { ok = false; continue; }
                    cleaned.toolName = v.trim();
                }
            }
            if (ok) out.ccr = cleaned;
        }
    }
    if ("search" in obj && obj.search !== undefined) {
        const c = obj.search;
        if (!c || typeof c !== "object" || Array.isArray(c)) {
            ok = false;
        } else {
            const co = c as Record<string, unknown>;
            const cleaned: NonNullable<CompressSettings["search"]> = {};
            for (const key of ["planAware", "prefetch", "proactiveRecall", "foldBoundaryRecall"] as const) {
                if (!(key in co)) continue;
                const v = co[key];
                if (typeof v !== "boolean") { ok = false; continue; }
                cleaned[key] = v;
            }
            if (ok) out.search = cleaned;
        }
    }
    if ("prompts" in obj && obj.prompts !== undefined) {
        const prompts = obj.prompts;
        if (!prompts || typeof prompts !== "object" || Array.isArray(prompts)) {
            ok = false;
        } else {
            const cleaned: Partial<Prompts> = {};
            for (const [key, value] of Object.entries(prompts as Record<string, unknown>)) {
                if (typeof value !== "string" || value.trim().length === 0) { ok = false; continue; }
                if (key !== "compressPhilosophy" && key !== "howToCompressRules"
                    && key !== "tier2DistillRules" && key !== "tier3CondenseRules") {
                    ok = false;
                    continue;
                }
                (cleaned as Record<string, string>)[key] = value;
            }
            if (ok) out.prompts = cleaned;
        }
    }
    if ("promptPack" in obj && obj.promptPack !== undefined) {
        if (typeof obj.promptPack !== "string" || obj.promptPack.trim().length === 0) ok = false;
        else out.promptPack = obj.promptPack.trim();
    }
    if ("outputSteering" in obj && obj.outputSteering !== undefined) {
        const os = obj.outputSteering;
        if (!os || typeof os !== "object" || Array.isArray(os)) {
            ok = false;
        } else {
            // The retired object is inert. Only its outer shape is validated.
            out.outputSteering = os as Record<string, unknown>;
        }
    }
    if ("priceProfile" in obj && obj.priceProfile !== undefined) {
        const pp = obj.priceProfile;
        if (!pp || typeof pp !== "object" || Array.isArray(pp)) {
            ok = false;
        } else {
            const ppo = pp as Record<string, unknown>;
            const cleaned: NonNullable<CompressSettings["priceProfile"]> = {};
            for (const key of ["w", "r", "q"] as const) {
                if (!(key in ppo)) continue;
                const v = ppo[key];
                if (typeof v !== "number" || !Number.isFinite(v) || v < 0) { ok = false; continue; }
                cleaned[key] = v;
            }
            if (ok) out.priceProfile = cleaned;
        }
    }
    if ("reconcile" in obj && obj.reconcile !== undefined) {
        if (obj.reconcile !== "off" && obj.reconcile !== "warn" && obj.reconcile !== "repair") ok = false;
        else out.reconcile = obj.reconcile;
    }
    if ("anchoredSummary" in obj && obj.anchoredSummary !== undefined) {
        if (typeof obj.anchoredSummary !== "boolean") ok = false;
        else out.anchoredSummary = obj.anchoredSummary;
    }
    if ("selfCompactRubric" in obj && obj.selfCompactRubric !== undefined) {
        if (typeof obj.selfCompactRubric !== "boolean") ok = false;
        else out.selfCompactRubric = obj.selfCompactRubric;
    }
    if ("compactPrompt" in obj && obj.compactPrompt !== undefined) {
        if (typeof obj.compactPrompt !== "boolean") ok = false;
        else out.compactPrompt = obj.compactPrompt;
    }
    if ("deferInLoopFoldRefresh" in obj && obj.deferInLoopFoldRefresh !== undefined) {
        if (typeof obj.deferInLoopFoldRefresh !== "boolean") ok = false;
        else out.deferInLoopFoldRefresh = obj.deferInLoopFoldRefresh;
    }
    if ("cjkWeightedGates" in obj && obj.cjkWeightedGates !== undefined) {
        if (typeof obj.cjkWeightedGates !== "boolean") ok = false;
        else out.cjkWeightedGates = obj.cjkWeightedGates;
    }
    if ("partialPrefixCommit" in obj && obj.partialPrefixCommit !== undefined) {
        if (typeof obj.partialPrefixCommit !== "boolean") ok = false;
        else out.partialPrefixCommit = obj.partialPrefixCommit;
    }
    if ("summaryModel" in obj && obj.summaryModel !== undefined) {
        if (typeof obj.summaryModel !== "string" || obj.summaryModel.trim().length === 0) ok = false;
        else out.summaryModel = obj.summaryModel.trim();
    }
    if ("ingestClean" in obj && obj.ingestClean !== undefined) {
        const ic = obj.ingestClean;
        if (!ic || typeof ic !== "object" || Array.isArray(ic)) {
            ok = false;
        } else {
            const ico = ic as Record<string, unknown>;
            const cleaned: Partial<IngestCleanConfig> = {};
            const allowedKeys = new Set(["enabled", "minChars", "maxConsecutiveBlankLines", "repeatLineThreshold", "minSavedChars", "minSavedRatio", "excludeTools", "maxLedgerEntries", "redactSecrets"]);
            for (const key of Object.keys(ico)) {
                if (!allowedKeys.has(key)) { ok = false; continue; }
                const v = ico[key];
                if (v === undefined) continue;
                if (key === "enabled" || key === "redactSecrets") {
                    if (typeof v !== "boolean") { ok = false; continue; }
                    (cleaned as Record<string, unknown>)[key] = v;
                } else if (key === "excludeTools") {
                    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) { ok = false; continue; }
                    cleaned.excludeTools = [...v] as string[];
                } else if (key === "minSavedRatio") {
                    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) { ok = false; continue; }
                    cleaned.minSavedRatio = v;
                } else {
                    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) { ok = false; continue; }
                    (cleaned as Record<string, unknown>)[key] = Math.floor(v);
                }
            }
            if (ok) out.ingestClean = cleaned;
        }
    }
    if (obj.adaptiveContext !== undefined) {
        const mode = obj.adaptiveContext;
        if (mode === "off" || mode === "observe" || mode === "active") out.adaptiveContext = mode;
        else ok = false;
    }
    if ("batchPrune" in obj && obj.batchPrune !== undefined) {
        const bp = obj.batchPrune;
        if (!bp || typeof bp !== "object" || Array.isArray(bp)) {
            ok = false;
        } else {
            const bpo = bp as Record<string, unknown>;
            const cleaned: Partial<BatchPruneConfig> = {};
            const boolKeys = new Set(["enabled", "dedupReads", "dedupCommands", "purgeErrorInputs", "shedOldMedia", "idleColdUseCalibratedTtl", "snipEnabled", "snipYieldToCompress", "modelSwitchFreePrune", "hotTailZeroCostPrune"]);
            const intKeys = new Set([
                "preserveRecentMessages",
                "errorMinAgeTurns",
                "errorInputMinChars",
                "keepRecentMediaTurns",
                "minSavingsTokens",
                "horizonTurns",
                "minCooldownTurns",
                "idleMinToolTokens",
                "idleKeepRecentTools",
                "snipKeepRecentMessages",
                "snipMinToolTokens",
                "hotTailSafetyMarginTokens",
            ]);
            const floatNonNegKeys = new Set(["idleColdMinutes"]);
            const ratioKeys = new Set(["snipTriggerRatio", "snipTargetRatio"]);
            for (const key of Object.keys(bpo)) {
                const v = bpo[key];
                if (v === undefined) continue;
                if (boolKeys.has(key)) {
                    if (typeof v !== "boolean") { ok = false; continue; }
                    (cleaned as Record<string, unknown>)[key] = v;
                } else if (intKeys.has(key)) {
                    if (key === "hotTailSafetyMarginTokens") {
                        if (typeof v !== "number" || !Number.isFinite(v) || v < 128 || v > 1024) { ok = false; continue; }
                        cleaned.hotTailSafetyMarginTokens = Math.floor(v);
                        continue;
                    }
                    const minVal = key === "horizonTurns" || key === "errorInputMinChars" ? 1 : 0;
                    if (typeof v !== "number" || !Number.isFinite(v) || v < minVal) { ok = false; continue; }
                    (cleaned as Record<string, unknown>)[key] = Math.floor(v);
                } else if (floatNonNegKeys.has(key)) {
                    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) { ok = false; continue; }
                    (cleaned as Record<string, unknown>)[key] = v;
                } else if (key === "idleColdTtlMultiplier") {
                    if (typeof v !== "number" || !Number.isFinite(v) || v < 1 || v > 4) { ok = false; continue; }
                    cleaned.idleColdTtlMultiplier = v;
                } else if (ratioKeys.has(key)) {
                    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v > 1) { ok = false; continue; }
                    (cleaned as Record<string, unknown>)[key] = v;
                } else {
                    ok = false;
                }
            }
            if (
                cleaned.snipTriggerRatio !== undefined &&
                cleaned.snipTargetRatio !== undefined &&
                cleaned.snipTargetRatio > cleaned.snipTriggerRatio
            ) {
                ok = false;
            }
            if (ok) out.batchPrune = cleaned;
        }
    }
    if ("compressAudit" in obj && obj.compressAudit !== undefined) {
        const ca = obj.compressAudit;
        if (!ca || typeof ca !== "object" || Array.isArray(ca)) {
            ok = false;
        } else {
            const cao = ca as Record<string, unknown>;
            const cleaned: Partial<CompressAuditConfig> = {};
            const boolKeys = new Set(["enabled", "dateGrounding", "redactSecrets"]);
            const intKeys = new Set(["minSourceTokens", "maxReportedPaths"]);
            for (const key of Object.keys(cao)) {
                const v = cao[key];
                if (v === undefined) continue;
                if (boolKeys.has(key)) {
                    if (typeof v !== "boolean") { ok = false; continue; }
                    (cleaned as Record<string, unknown>)[key] = v;
                } else if (key === "mode") {
                    if (v !== "warn" && v !== "strict") { ok = false; continue; }
                    cleaned.mode = v;
                } else if (intKeys.has(key)) {
                    const minVal = key === "maxReportedPaths" ? 1 : 0;
                    if (typeof v !== "number" || !Number.isFinite(v) || v < minVal) { ok = false; continue; }
                    (cleaned as Record<string, unknown>)[key] = Math.floor(v);
                } else {
                    ok = false;
                }
            }
            if (ok) out.compressAudit = cleaned;
        }
    }
    if (!ok) return undefined;
    return out;
}
