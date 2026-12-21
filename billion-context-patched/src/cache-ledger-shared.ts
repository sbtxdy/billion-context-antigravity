import { createHash } from "node:crypto";
import type { Session } from "./session.js";

export interface ContextObservation {
    sessionId: string;
    tokens: number;
    source: "usage" | "estimate";
    at: number;
    generation: string;
}

// Plausibility band for admitting a sample: outside it, the report and the
// payload it bills demonstrably don't correspond (placeholder billing, relay
// echo, mock upstreams) — a ratio there must never teach a factor.
export const CALIBRATION_SAMPLE_MIN = 0.2;
export const CALIBRATION_SAMPLE_MAX = 5;

// Final clamp on the published factor: bounds how far calibration can move
// any decision away from the raw estimate, in BOTH directions since #2366.
// It was one-way (max 1, "deflate only") by PR #1940's design: inflated
// estimates were deemed safe because they just fire early, with the overflow
// arm as backstop. That premise failed empirically on CJK routes — the
// estimator runs 2.4–4.0× BELOW real billing there (#2366 evidence: 53K
// estimated vs 152,903 billed), so under-estimating routes published k̂=1
// forever: the >1 samples were collected into the ring and discarded at
// publish, and every decision (preflight trigger, output budget, the
// agent-visible status) stayed in the wrong caliber until the window filled
// past recoverable compression. The max now bounds symmetric inflation at 4×:
// it covers the measured CJK band and stays BELOW CALIBRATION_SAMPLE_MAX (5),
// so non-corresponding reports are still rejected before the clamp sees them.
// Wild values remain bounded by the evidence gates: ≥2 recent samples agreeing
// within ×2, keyed by route AND model, MIN_ESTIMATE floor.
export const CALIBRATION_CLAMP_MIN = 0.25;
export const CALIBRATION_CLAMP_MAX = 4;

// Evidence requirements: ≥2 recent same-route samples agreeing within ×2.
// One lucky/degenerate pair must not flip every estimate on the route.
export const CALIBRATION_SAMPLE_WINDOW = 3;

export function currentContextObservation(session: Session): ContextObservation | undefined {
    const raw = session.metadata?.publicContextObservation;
    if (!raw || typeof raw !== "object") return undefined;
    const o = raw as Record<string, unknown>;
    if (o.sessionId !== session.id || typeof o.tokens !== "number" || !Number.isFinite(o.tokens) || o.tokens < 0 ||
        (o.source !== "usage" && o.source !== "estimate") || typeof o.at !== "number" || !Number.isFinite(o.at) || o.at < 0 ||
        typeof o.generation !== "string" || o.generation.length === 0) return undefined;
    return { sessionId: session.id, tokens: o.tokens, source: o.source, at: o.at, generation: o.generation };
}

// #3803: deterministic key-sorted JSON — the fingerprint must be stable under
// field reordering (a host that emits the same knobs in a different order must
// NOT flip the cache-partition identity between requests). Exported: the
// persist-side metadata fold gate (#5506) fingerprints with the same
// canonicalization so live-vs-disk comparisons are like-for-like.
export function canonicalJson(v: unknown): string {
    if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
    if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
    const obj = v as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") + "}";
}

/** Gemini 4 implicit prompt caching seals prefix blocks at 2048-token boundaries. */
export const GEMINI4_CACHE_BLOCK_TOKENS = 2048;

/** Canonical cache-partition model identity: strips optional resource path
 *  prefix (e.g. `models/` or `publishers/.../models/`), trims, and lowercases.
 *  Empty/missing values return `undefined` so unknown sides never falsely trip
 *  cross-model switch detection. */
export function normalizeModelCacheIdentity(model: string | undefined): string | undefined {
    if (typeof model !== "string") return undefined;
    const trimmed = model.trim();
    if (trimmed.length === 0) return undefined;
    const slash = trimmed.lastIndexOf("/");
    const base = (slash >= 0 ? trimmed.slice(slash + 1) : trimmed).trim();
    if (base.length === 0) return undefined;
    return base.toLowerCase();
}

/** True for Gemini 4 / Gemini Helium / orchestrator-neon models that use 2048-token implicit
 *  cache blocks (false for Vertex Claude, GPT, legacy Gemini, or unknown). */
export function isGemini4Model(model: string | undefined): boolean {
    const base = normalizeModelCacheIdentity(model);
    if (!base) return false;
    return /^gemini-4(?:[-_]|$)/i.test(base)
        || /^gemini-helium(?:[-_]|$)/i.test(base)
        || /^gemini-pro-orchestrator-neon(?:[-_]|$)/i.test(base);
}

export const HOT_TAIL_DEFAULT_SAFETY_MARGIN_TOKENS = 256;
export const HOT_TAIL_MIN_SAFETY_MARGIN_TOKENS = 128;
export const HOT_TAIL_MAX_SAFETY_MARGIN_TOKENS = 1024;
export const HOT_TAIL_PER_MESSAGE_FRAMING_TOKENS = 32;

/** Detect an upstream model transition between two model identifiers after
 *  stripping optional resource path prefixes (`models/`, `publishers/.../models/`).
 *  Unknown/empty sides never trigger a false switch. */
export function detectCrossModelSwitch(
    previousModel: string | undefined,
    currentModel: string | undefined,
): { switched: boolean; fromModel?: string; toModel?: string } {
    const prevNorm = normalizeModelCacheIdentity(previousModel);
    const curNorm = normalizeModelCacheIdentity(currentModel);
    if (!curNorm) return { switched: false };
    if (!prevNorm || prevNorm === curNorm) return { switched: false, toModel: curNorm };
    return { switched: true, fromModel: prevNorm, toModel: curNorm };
}

/** Conservative upper-bound token estimator tuned for Gemini SentencePiece:
 *  - ASCII digits (`0-9`) tokenize 1:1 on Gemini -> 1.0 tok/char
 *  - ASCII letters & spaces -> 0.55 tok/char (~2x safety over prose)
 *  - ASCII punctuation/control/newlines -> 1.0 tok/char
 *  - CJK/Kana/Hangul/Fullwidth -> 1.5 tok/char (absorbs rare Han / byte-fallback)
 *  - Other non-ASCII / surrogate pairs (emoji, box-drawing, etc.) -> 2.0 tok/unit
 *  Used strictly for Wave 4.2 boundary safety so a sealed 2048-token block is
 *  never crossed under mixed CJK/ASCII/code/numeric estimation skew. */
export function conservativeGeminiTextTokens(text: string): number {
    if (!text) return 0;
    let total = 0;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        if (
            (c >= 0x4e00 && c <= 0x9fff) ||
            (c >= 0x3000 && c <= 0x30ff) ||
            (c >= 0xac00 && c <= 0xd7af) ||
            (c >= 0xff00 && c <= 0xffef)
        ) {
            total += 1.5;
        } else if (c >= 0x80) {
            total += 2.0;
        } else if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x20) {
            total += 0.55;
        } else {
            total += 1.0;
        }
    }
    return Math.ceil(total);
}

export interface GeminiHotTailBoundary {
    readonly eligible: boolean;
    readonly reason: "ok" | "non-gemini4-model" | "no-usage-anchor" | "prev-ids-mismatch" | "no-unsealed-messages";
    readonly sealedBoundaryTokens: number;
    readonly unsealedTailTokens: number;
    readonly usableBudgetTokens: number;
    readonly safetyMarginTokens: number;
    readonly hotTailStartIndex: number;
    readonly prevTailEndIndex: number;
}

export interface HotTailAnchorSlot {
    /** Exact raw ID of the final message in `egressMessages` sent on the anchored turn. */
    tailMessageId: string;
    /** Conservative upper-bound token cost of any trailing content appended outside
     *  `egressMessages` on the anchored turn (latched/unlatched nudges, sysNotes, media). */
    trailingOverheadTokens: number;
    /** Normalized upstream model prepared on the anchored turn. */
    model?: string;
    /** Ledger sample sequence (`led.sampleSeq`) bound 1:1 when usage settles. */
    ledgerSeq?: number;
}

export interface GeminiHotTailBoundaryInput {
    readonly model: string | undefined;
    readonly anchorPromptTokens: number | undefined;
    readonly anchorCachedTokens?: number;
    readonly messageConservativeTokens: readonly number[];
    readonly messageIds?: readonly (string | undefined)[];
    /** Exact final message ID of the settled anchor turn; when provided, `scanEndIdx`
     *  must match this ID verbatim or fail closed (`prev-ids-mismatch`). */
    readonly anchorTailMessageId?: string;
    readonly prevSentIds?: ReadonlySet<string>;
    readonly trailingOverheadTokens?: number;
    readonly safetyMarginTokens?: number;
}

/**
 * Compute the earliest message index `hotTailStartIndex` provably strictly
 * after Gemini 4's last sealed 2048-token cache block boundary.
 */
export function computeGeminiHotTailBoundary(input: GeminiHotTailBoundaryInput): GeminiHotTailBoundary {
    const n = input.messageConservativeTokens.length;
    const rawMargin = input.safetyMarginTokens;
    const margin = Math.floor(
        typeof rawMargin === "number" && Number.isFinite(rawMargin)
            ? Math.min(HOT_TAIL_MAX_SAFETY_MARGIN_TOKENS, Math.max(HOT_TAIL_MIN_SAFETY_MARGIN_TOKENS, rawMargin))
            : HOT_TAIL_DEFAULT_SAFETY_MARGIN_TOKENS,
    );
    const closed = (
        reason: Exclude<GeminiHotTailBoundary["reason"], "ok">,
        sealedBoundaryTokens = 0,
        unsealedTailTokens = 0,
        usableBudgetTokens = 0,
        prevTailEndIndex = n - 1,
    ): GeminiHotTailBoundary => ({
        eligible: false,
        reason,
        sealedBoundaryTokens,
        unsealedTailTokens,
        usableBudgetTokens,
        safetyMarginTokens: margin,
        hotTailStartIndex: n,
        prevTailEndIndex,
    });

    if (!isGemini4Model(input.model)) return closed("non-gemini4-model");
    if (typeof input.anchorPromptTokens !== "number" || !Number.isFinite(input.anchorPromptTokens) || input.anchorPromptTokens <= 0) {
        return closed("no-usage-anchor");
    }
    if (n === 0) return closed("no-unsealed-messages");

    const anchor = Math.floor(input.anchorPromptTokens);
    const blockSealed = Math.floor(anchor / GEMINI4_CACHE_BLOCK_TOKENS) * GEMINI4_CACHE_BLOCK_TOKENS;
    const sealedBoundaryTokens =
        typeof input.anchorCachedTokens === "number" &&
        Number.isFinite(input.anchorCachedTokens) &&
        input.anchorCachedTokens > blockSealed
            ? Math.min(anchor, Math.floor(input.anchorCachedTokens))
            : blockSealed;
    const unsealedTailTokens = Math.max(0, anchor - sealedBoundaryTokens);
    const overhead =
        typeof input.trailingOverheadTokens === "number" && Number.isFinite(input.trailingOverheadTokens) && input.trailingOverheadTokens > 0
            ? input.trailingOverheadTokens
            : 0;
    const usableBudgetTokens = Math.max(0, unsealedTailTokens - margin - overhead);

    let scanEndIdx = n - 1;
    if (input.anchorTailMessageId !== undefined) {
        if (input.anchorTailMessageId.length === 0 || !input.messageIds) {
            return closed("prev-ids-mismatch", sealedBoundaryTokens, unsealedTailTokens, usableBudgetTokens, -1);
        }
        let exactIdx = -1;
        for (let j = n - 1; j >= 0; j--) {
            if (input.messageIds[j] === input.anchorTailMessageId) {
                exactIdx = j;
                break;
            }
        }
        if (exactIdx < 0) {
            return closed("prev-ids-mismatch", sealedBoundaryTokens, unsealedTailTokens, usableBudgetTokens, -1);
        }
        scanEndIdx = exactIdx;
    } else if (input.prevSentIds && input.prevSentIds.size > 0 && input.messageIds) {
        let lastPrevIdx = -1;
        for (let j = n - 1; j >= 0; j--) {
            const id = input.messageIds[j];
            if (typeof id === "string" && id.length > 0 && input.prevSentIds.has(id)) {
                lastPrevIdx = j;
                break;
            }
        }
        if (lastPrevIdx < 0) {
            return closed("prev-ids-mismatch", sealedBoundaryTokens, unsealedTailTokens, usableBudgetTokens, -1);
        }
        scanEndIdx = lastPrevIdx;
    }

    let accUpper = 0;
    let hotTailStartIndex = scanEndIdx + 1;
    for (let j = scanEndIdx; j >= 0; j--) {
        const rawTok = input.messageConservativeTokens[j];
        const msgUpper = Math.max(
            HOT_TAIL_PER_MESSAGE_FRAMING_TOKENS,
            typeof rawTok === "number" && Number.isFinite(rawTok) && rawTok >= 0 ? rawTok : HOT_TAIL_PER_MESSAGE_FRAMING_TOKENS,
        );
        if (accUpper + msgUpper > usableBudgetTokens) break;
        accUpper += msgUpper;
        hotTailStartIndex = j;
    }

    if (hotTailStartIndex >= n) {
        return closed("no-unsealed-messages", sealedBoundaryTokens, unsealedTailTokens, usableBudgetTokens, scanEndIdx);
    }

    return {
        eligible: true,
        reason: "ok",
        sealedBoundaryTokens,
        unsealedTailTokens,
        usableBudgetTokens,
        safetyMarginTokens: margin,
        hotTailStartIndex,
        prevTailEndIndex: scanEndIdx,
    };
}

export interface FreeWindowPruneSummary {
    modelSwitchSweeps: number;
    modelSwitchSavedTokens: number;
    lastModelSwitch?: {
        from: string;
        to: string;
        turn: number;
        at: number;
        committed: number;
        savedTokens: number;
    };
    hotTailSweeps: number;
    hotTailSavedTokens: number;
}

/** Read-only summary of Wave 4.1 (cross-model switch) & Wave 4.2 (Gemini 4
 *  unsealed hot-tail) zero-penalty sweeps from `session.metadata.batchPrune`.
 *  Returns `undefined` when neither free-window mechanism has fired (sparse). */
export function readFreeWindowPruneSummary(session: Session): FreeWindowPruneSummary | undefined {
    const raw = session.metadata?.batchPrune;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const bp = raw as Record<string, unknown>;
    const modelSwitchSweeps =
        typeof bp.modelSwitchSweeps === "number" && Number.isFinite(bp.modelSwitchSweeps) && bp.modelSwitchSweeps > 0
            ? Math.floor(bp.modelSwitchSweeps)
            : 0;
    const modelSwitchSavedTokens =
        typeof bp.modelSwitchSavedTokens === "number" && Number.isFinite(bp.modelSwitchSavedTokens) && bp.modelSwitchSavedTokens > 0
            ? Math.floor(bp.modelSwitchSavedTokens)
            : 0;
    const hotTailSweeps =
        typeof bp.hotTailSweeps === "number" && Number.isFinite(bp.hotTailSweeps) && bp.hotTailSweeps > 0
            ? Math.floor(bp.hotTailSweeps)
            : 0;
    const hotTailSavedTokens =
        typeof bp.hotTailSavedTokens === "number" && Number.isFinite(bp.hotTailSavedTokens) && bp.hotTailSavedTokens > 0
            ? Math.floor(bp.hotTailSavedTokens)
            : 0;
    if (modelSwitchSweeps === 0 && hotTailSweeps === 0) return undefined;
    let lastModelSwitch: FreeWindowPruneSummary["lastModelSwitch"];
    if (bp.lastModelSwitch && typeof bp.lastModelSwitch === "object" && !Array.isArray(bp.lastModelSwitch)) {
        const lm = bp.lastModelSwitch as Record<string, unknown>;
        if (
            typeof lm.from === "string" &&
            typeof lm.to === "string" &&
            typeof lm.turn === "number" && Number.isFinite(lm.turn) &&
            typeof lm.at === "number" && Number.isFinite(lm.at) &&
            typeof lm.committed === "number" && Number.isFinite(lm.committed) &&
            typeof lm.savedTokens === "number" && Number.isFinite(lm.savedTokens)
        ) {
            lastModelSwitch = {
                from: lm.from,
                to: lm.to,
                turn: Math.floor(lm.turn),
                at: Math.floor(lm.at),
                committed: Math.floor(lm.committed),
                savedTokens: Math.floor(lm.savedTokens),
            };
        }
    }
    return {
        modelSwitchSweeps,
        modelSwitchSavedTokens,
        ...(lastModelSwitch ? { lastModelSwitch } : {}),
        hotTailSweeps,
        hotTailSavedTokens,
    };
}

export function formatFreeWindowPruneLine(
    fw: FreeWindowPruneSummary | undefined,
    fmtTok: (n: number) => string,
): string | undefined {
    if (!fw) return undefined;
    const parts: string[] = [];
    if (fw.modelSwitchSweeps > 0) {
        const last = fw.lastModelSwitch ? ` last ${fw.lastModelSwitch.from}->${fw.lastModelSwitch.to}` : "";
        parts.push(`model-switch ${fw.modelSwitchSweeps}x (~${fmtTok(fw.modelSwitchSavedTokens)} tok saved${last})`);
    }
    if (fw.hotTailSweeps > 0) {
        parts.push(`hot-tail ${fw.hotTailSweeps}x (~${fmtTok(fw.hotTailSavedTokens)} tok saved)`);
    }
    return parts.length > 0 ? `    free-window prune: ${parts.join(" · ")} — zero cache penalty` : undefined;
}

const SYS_TOOLS_KEYS = ["system", "systemInstruction", "instructions", "tools", "toolConfig", "tool_choice"] as const;
type SysToolsKey = (typeof SYS_TOOLS_KEYS)[number];
export type SysToolsFieldFps = Partial<Record<SysToolsKey, string>>;

export function extractWireEnvelope(parsed: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (Array.isArray(parsed.messages) || Array.isArray(parsed.input) || Array.isArray(parsed.contents)) return parsed;
    const req = parsed.request;
    if (req && typeof req === "object" && !Array.isArray(req)) {
        const rec = req as Record<string, unknown>;
        if (Array.isArray(rec.contents) || Array.isArray(rec.messages) || Array.isArray(rec.input)) return rec;
    }
    return null;
}

export function diffSysToolsFields(a?: SysToolsFieldFps, b?: SysToolsFieldFps): SysToolsKey[] {
    if (!a && !b) return [];
    return SYS_TOOLS_KEYS.filter((k) => a?.[k] !== b?.[k]);
}

export function formatSysToolsLabel(fields?: readonly string[]): string {
    return fields && fields.length > 0 ? `system/tools[${fields.join(",")}]` : "system/tools";
}

/** Part class for tail-message append detection:
 *  - "t": movable plain text part (matches kernel normalizeGoogleUserPartOrder #3159)
 *  - "f": functionResponse part (triggers #3159 text-before-response reorder on Google wire)
 *  - "o": any other non-movable part (inlineData, thought, signed text, functionCall, etc.) */
export type WirePartKind = "t" | "f" | "o";

function classifyWirePart(part: unknown): WirePartKind {
    if (part === null || typeof part !== "object" || Array.isArray(part)) return "o";
    const rec = part as Record<string, unknown>;
    if (rec.functionResponse !== undefined) return "f";
    if (
        typeof rec.text === "string" &&
        rec.thought !== true &&
        typeof rec.thoughtSignature !== "string" &&
        typeof rec.thought_signature !== "string"
    ) {
        return "t";
    }
    return "o";
}

interface WireFingerprintPair {
    msgFps?: string[];
    sysToolsFp?: string;
    sysToolsFieldFps?: SysToolsFieldFps;
    lastMsgShellFp?: string;
    lastMsgPartFps?: string[];
    lastMsgPartKinds?: WirePartKind[];
}

export function captureWireFingerprints(
    parsed: Record<string, unknown> | null | undefined,
    maxMsgs: number,
): WireFingerprintPair {
    const env = extractWireEnvelope(parsed);
    if (!env) return {};
    const arr = [env.messages, env.input, env.contents].find((v): v is unknown[] => Array.isArray(v));
    if (!arr || arr.length > maxMsgs) return {};
    const msgFps = arr.map((item) =>
        createHash("sha256").update(JSON.stringify(item) ?? "null", "utf8").digest("hex").slice(0, 16),
    );
    let lastMsgShellFp: string | undefined;
    let lastMsgPartFps: string[] | undefined;
    let lastMsgPartKinds: WirePartKind[] | undefined;
    const last = arr[arr.length - 1];
    if (last !== null && typeof last === "object" && !Array.isArray(last)) {
        const rec = last as Record<string, unknown>;
        const partsKey = Array.isArray(rec.parts) ? "parts" : Array.isArray(rec.content) ? "content" : null;
        if (partsKey !== null) {
            const parts = rec[partsKey] as unknown[];
            if (parts.length > 0 && parts.length <= maxMsgs) {
                const shell: Record<string, unknown> = { __arrayKey: partsKey };
                for (const k of Object.keys(rec)) {
                    if (k !== partsKey) shell[k] = rec[k];
                }
                lastMsgShellFp = createHash("sha256").update(canonicalJson(shell), "utf8").digest("hex").slice(0, 16);
                lastMsgPartFps = parts.map((part) =>
                    createHash("sha256").update(JSON.stringify(part) ?? "null", "utf8").digest("hex").slice(0, 16),
                );
                lastMsgPartKinds = parts.map(classifyWirePart);
            }
        }
    }
    const sysTools: Record<string, unknown> = {};
    const sysToolsFieldFps: SysToolsFieldFps = {};
    for (const k of SYS_TOOLS_KEYS) {
        if (env[k] !== undefined) {
            sysTools[k] = env[k];
            sysToolsFieldFps[k] = createHash("sha256").update(canonicalJson(env[k]), "utf8").digest("hex").slice(0, 16);
        }
    }
    const sysToolsFp = createHash("sha256").update(canonicalJson(sysTools), "utf8").digest("hex").slice(0, 16);
    return {
        msgFps,
        sysToolsFp,
        sysToolsFieldFps,
        ...(lastMsgShellFp !== undefined && lastMsgPartFps !== undefined
            ? { lastMsgShellFp, lastMsgPartFps, ...(lastMsgPartKinds !== undefined ? { lastMsgPartKinds } : {}) }
            : {}),
    };
}

/** True iff two equal-length message arrays kept system/tools, messages[0..N-2],
 *  the last message's role/shell, and all previous parts of messages[N-1]
 *  byte-identical while either:
 *   1. strictly appending new part(s) to the end of messages[N-1], or
 *   2. inserting new movable plain-text part(s) right before a retained suffix
 *      containing functionResponse (Google #3159 normalizeGoogleUserPartOrder
 *      placing retry/user text ahead of existing functionResponse parts). */
export function isTailMessagePartAppend(
    prev: WireFingerprintPair | undefined,
    cur: WireFingerprintPair | undefined,
): boolean {
    const pMsgs = prev?.msgFps;
    const cMsgs = cur?.msgFps;
    if (!pMsgs || !cMsgs || pMsgs.length === 0 || pMsgs.length !== cMsgs.length) return false;
    if (prev.sysToolsFp !== undefined && cur.sysToolsFp !== undefined && prev.sysToolsFp !== cur.sysToolsFp) return false;
    const lastIdx = pMsgs.length - 1;
    for (let i = 0; i < lastIdx; i++) {
        if (pMsgs[i] !== cMsgs[i]) return false;
    }
    if (pMsgs[lastIdx] === cMsgs[lastIdx]) return false;
    const pParts = prev.lastMsgPartFps;
    const cParts = cur.lastMsgPartFps;
    if (
        prev.lastMsgShellFp === undefined ||
        cur.lastMsgShellFp === undefined ||
        prev.lastMsgShellFp !== cur.lastMsgShellFp ||
        !pParts ||
        !cParts ||
        pParts.length === 0 ||
        cParts.length <= pParts.length
    ) {
        return false;
    }
    let prefix = 0;
    while (prefix < pParts.length && pParts[prefix] === cParts[prefix]) prefix += 1;
    if (prefix === pParts.length) return true;

    // #3159 reorder check: existing non-text suffix (carrying functionResponse)
    // stays byte-identical while only movable plain-text part(s) are inserted at
    // the exact movable/non-movable partition boundary.
    const pKinds = prev.lastMsgPartKinds;
    const cKinds = cur.lastMsgPartKinds;
    if (!pKinds || !cKinds || pKinds.length !== pParts.length || cKinds.length !== cParts.length) {
        return false;
    }
    if (pKinds[prefix] === "t") return false;
    const insertedCount = cParts.length - pParts.length;
    for (let i = prefix; i < prefix + insertedCount; i++) {
        if (cKinds[i] !== "t") return false;
    }
    let suffixHasFnResp = false;
    for (let i = prefix; i < pParts.length; i++) {
        if (pParts[i] !== cParts[i + insertedCount]) return false;
        if (pKinds[i] === "f") suffixHasFnResp = true;
    }
    return suffixHasFnResp;
}

export function isRawPairTailMessagePartAppend(prevHead: Buffer, curHead: Buffer, maxMsgs: number): boolean {
    try {
        const pFp = captureWireFingerprints(JSON.parse(prevHead.toString("utf8")) as Record<string, unknown>, maxMsgs);
        const cFp = captureWireFingerprints(JSON.parse(curHead.toString("utf8")) as Record<string, unknown>, maxMsgs);
        return isTailMessagePartAppend(pFp, cFp);
    } catch {
        return false;
    }
}

/** True iff cache retention against either total input (`hitPct`) or the retained
 *  prior prefix (`min(prevInput, input)`) meets `warmHitPct`, preventing a large
 *  new-content append from diluting a warm prefix hit below threshold. */
export function isRetainedPrefixWarm(
    hitPct: number | null | undefined,
    cached: number,
    input: number,
    prevInput: number | undefined,
    warmHitPct: number,
): boolean {
    if (input <= 0) return false;
    if ((hitPct ?? 0) >= warmHitPct) return true;
    const base = prevInput !== undefined && prevInput > 0 ? Math.min(prevInput, input) : input;
    return base > 0 && (cached / base) * 100 >= warmHitPct;
}

/** #2982: byte bounds `[open, close]` of the top-level messages/input/contents
 *  array (or `request.contents` in Google v1internal envelopes). Supports early
 *  exit past `stopAfterOffset` so `<1 KiB` checks never scan multi-MiB bodies. */
export function messagesArrayBounds(
    body: Buffer,
    stopAfterOffset?: number,
): { open: number; close: number | null } | null {
    const n = body.length;
    const colonThen = (from: number, openChar: number): number => {
        let j = from;
        while (j < n && body[j]! <= 32) j++;
        if (body[j] !== 58) return -1; // ':'
        j++;
        while (j < n && body[j]! <= 32) j++;
        return body[j] === openChar ? j : -1;
    };
    let depth = 0, inStr = false, want = -1, openIdx = -1, requestObjDepth = -1, keyAt = -1, i = 0;
    while (i < n) {
        if (stopAfterOffset !== undefined && i > stopAfterOffset) {
            return openIdx >= 0 ? { open: openIdx, close: null } : null;
        }
        const c = body[i]!;
        if (inStr) {
            if (c === 92) {
                let j = i;
                while (j < n && body[j] === 92) j++;
                i = (j - i) % 2 === 1 ? j + 1 : j;
                continue;
            }
            if (c === 34) {
                inStr = false;
                if (keyAt >= 0) {
                    const key = body.subarray(keyAt + 1, i).toString("utf8");
                    keyAt = -1;
                    const atEnvelopeDepth = depth === 1 || (requestObjDepth !== -1 && depth === requestObjDepth);
                    if (depth === 1 && key === "request" && colonThen(i + 1, 123) >= 0) requestObjDepth = depth + 1;
                    else if (atEnvelopeDepth && (key === "messages" || key === "input" || key === "contents")) {
                        const bracket = colonThen(i + 1, 91);
                        if (bracket >= 0) {
                            want = depth + 1;
                            openIdx = bracket;
                        }
                    }
                }
            }
            i++;
            continue;
        }
        if (c === 34) { inStr = true; keyAt = (depth === 1 || (requestObjDepth !== -1 && depth === requestObjDepth)) ? i : -1; i++; continue; }
        if (c === 123 || c === 91) { depth++; i++; continue; }
        if (c === 125 || c === 93) {
            if (want !== -1 && c === 93 && depth === want) return { open: openIdx, close: i };
            if (requestObjDepth !== -1 && c === 125 && depth === requestObjDepth) requestObjDepth = -1;
            depth--;
        }
        i++;
    }
    return null;
}

export function messagesArrayCloseOffset(body: Buffer): number | null {
    return messagesArrayBounds(body)?.close ?? null;
}
