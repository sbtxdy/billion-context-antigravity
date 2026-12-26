import { defaultCountTokens } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import {
    conservativeGeminiTextTokens,
    GEMINI4_CACHE_BLOCK_TOKENS,
    HOT_TAIL_PER_MESSAGE_FRAMING_TOKENS,
    normalizeModelCacheIdentity,
    type HotTailAnchorSlot,
} from "./cache-ledger-shared.js";

type PlainRecord = Record<string, unknown>;

export type PruneStrategyKind =
    | "dedup-read"
    | "dedup-command"
    | "purge-error-input"
    | "purge-error-output"
    | "shed-old-media"
    | "idle-tool-fold"
    | "emergency-snip";

export interface CommittedPruneEntry {
    kind: PruneStrategyKind;
    /** Duplicate image IDs can shift when an earlier tool response loses its media. */
    toolCallId?: string;
    stubText?: string;
    argFieldPatches?: Record<string, string>;
    googleCallPatches?: Record<string, Record<string, string>>;
    toolCallPatches?: Record<string, Record<string, string>>;
    replacementText?: string;
    savedTokens: number;
    committedAtTurn: number;
    /** Epoch ms when this entry was committed (used by cache-ledger to tell
     *  fresh commits apart from pre-upgrade hydrated history). */
    committedAt?: number;
}

export interface BatchPruneLedger {
    turnCounter: number;
    lastCommitTurn: number;
    commits: number;
    totalSavedTokens: number;
    committed: Record<string, CommittedPruneEntry>;
    /** Epoch ms of the last batch-prune pass (persisted so idle detection is
     *  unaffected by session.lastSeen refresh at request arrival). */
    lastPassAtMs?: number;
    /** Turn counter of the most recent emergency-snip commit (persisted so
     *  consecutive high-water turns cannot repeatedly nuke a hot cache). */
    lastSnipTurn?: number;
    /** Consecutive hot-cache emergency-snip commits within the amortization window. */
    recentSnipStreak?: number;
    /** Normalized upstream model observed on the last non-internal pass (Wave 4.1). */
    lastModel?: string;
    /** Wave 4.1 telemetry: cumulative cross-model switch free-window sweeps. */
    modelSwitchSweeps?: number;
    /** Wave 4.1 telemetry: cumulative tokens saved by cross-model switch sweeps. */
    modelSwitchSavedTokens?: number;
    /** Wave 4.1 telemetry: most recent cross-model switch sweep details. */
    lastModelSwitch?: {
        from: string;
        to: string;
        turn: number;
        at: number;
        committed: number;
        savedTokens: number;
    };
    /** Wave 4.2 telemetry: cumulative Gemini 4 unsealed hot-tail zero-cost sweeps. */
    hotTailSweeps?: number;
    /** Wave 4.2 telemetry: cumulative tokens saved by Gemini 4 unsealed hot-tail sweeps. */
    hotTailSavedTokens?: number;
}

function isPlainRecord(v: unknown): v is PlainRecord {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}

function finiteIntAtLeast(v: unknown, min: number, fallback: number): number {
    return typeof v === "number" && Number.isFinite(v) ? Math.max(min, Math.floor(v)) : fallback;
}

function finiteNonNegative(v: unknown, fallback: number): number {
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback;
}

function cloneStringMap(obj: PlainRecord): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj)) {
        if (typeof v === "string") out[k] = v;
    }
    return out;
}

function cloneNestedStringMap(obj: PlainRecord): Record<string, Record<string, string>> {
    const out: Record<string, Record<string, string>> = {};
    for (const [k, v] of Object.entries(obj)) {
        if (isPlainRecord(v)) out[k] = cloneStringMap(v);
    }
    return out;
}

export function createBatchPruneLedger(): BatchPruneLedger {
    return {
        turnCounter: 0,
        lastCommitTurn: -1,
        commits: 0,
        totalSavedTokens: 0,
        committed: {},
    };
}

export function normalizeBatchPruneLedger(raw?: unknown): BatchPruneLedger {
    if (!isPlainRecord(raw)) return createBatchPruneLedger();
    const committed: Record<string, CommittedPruneEntry> = {};
    if (isPlainRecord(raw.committed)) {
        for (const [id, entry] of Object.entries(raw.committed)) {
            if (!id || !isPlainRecord(entry)) continue;
            const kind = entry.kind;
            if (
                kind !== "dedup-read" &&
                kind !== "dedup-command" &&
                kind !== "purge-error-input" &&
                kind !== "purge-error-output" &&
                kind !== "shed-old-media" &&
                kind !== "idle-tool-fold" &&
                kind !== "emergency-snip"
            ) {
                continue;
            }
            committed[id] = {
                kind,
                ...(kind === "shed-old-media" && typeof entry.toolCallId === "string" ? { toolCallId: entry.toolCallId } : {}),
                ...(typeof entry.stubText === "string" ? { stubText: entry.stubText } : {}),
                ...(isPlainRecord(entry.argFieldPatches)
                    ? { argFieldPatches: cloneStringMap(entry.argFieldPatches) }
                    : {}),
                ...(isPlainRecord(entry.googleCallPatches)
                    ? { googleCallPatches: cloneNestedStringMap(entry.googleCallPatches) }
                    : {}),
                ...(isPlainRecord(entry.toolCallPatches)
                    ? { toolCallPatches: cloneNestedStringMap(entry.toolCallPatches) }
                    : {}),
                ...(typeof entry.replacementText === "string"
                    ? { replacementText: entry.replacementText }
                    : {}),
                savedTokens: finiteNonNegative(entry.savedTokens, 0),
                committedAtTurn: finiteIntAtLeast(entry.committedAtTurn, 0, 0),
                ...(typeof entry.committedAt === "number" && Number.isFinite(entry.committedAt) && entry.committedAt > 0
                    ? { committedAt: Math.floor(entry.committedAt) }
                    : {}),
            };
        }
    }
    const lastCommitTurnRaw = raw.lastCommitTurn;
    const lastCommitTurn =
        typeof lastCommitTurnRaw === "number" && Number.isFinite(lastCommitTurnRaw)
            ? Math.floor(lastCommitTurnRaw)
            : -1;
    const lastPassAtMs =
        typeof raw.lastPassAtMs === "number" && Number.isFinite(raw.lastPassAtMs) && raw.lastPassAtMs > 0
            ? Math.floor(raw.lastPassAtMs)
            : undefined;
    const lastSnipTurn =
        typeof raw.lastSnipTurn === "number" && Number.isFinite(raw.lastSnipTurn) && raw.lastSnipTurn >= 0
            ? Math.floor(raw.lastSnipTurn)
            : undefined;
    const recentSnipStreak =
        typeof raw.recentSnipStreak === "number" && Number.isFinite(raw.recentSnipStreak) && raw.recentSnipStreak > 0
            ? Math.floor(raw.recentSnipStreak)
            : undefined;
    const lastModel = typeof raw.lastModel === "string" ? normalizeModelCacheIdentity(raw.lastModel) : undefined;
    const modelSwitchSweeps =
        typeof raw.modelSwitchSweeps === "number" && Number.isFinite(raw.modelSwitchSweeps) && raw.modelSwitchSweeps > 0
            ? Math.floor(raw.modelSwitchSweeps)
            : undefined;
    const modelSwitchSavedTokens =
        typeof raw.modelSwitchSavedTokens === "number" && Number.isFinite(raw.modelSwitchSavedTokens) && raw.modelSwitchSavedTokens > 0
            ? Math.floor(raw.modelSwitchSavedTokens)
            : undefined;
    let lastModelSwitch: BatchPruneLedger["lastModelSwitch"];
    if (isPlainRecord(raw.lastModelSwitch)) {
        const lm = raw.lastModelSwitch;
        if (
            typeof lm.from === "string" && typeof lm.to === "string" &&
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
    const hotTailSweeps =
        typeof raw.hotTailSweeps === "number" && Number.isFinite(raw.hotTailSweeps) && raw.hotTailSweeps > 0
            ? Math.floor(raw.hotTailSweeps)
            : undefined;
    const hotTailSavedTokens =
        typeof raw.hotTailSavedTokens === "number" && Number.isFinite(raw.hotTailSavedTokens) && raw.hotTailSavedTokens > 0
            ? Math.floor(raw.hotTailSavedTokens)
            : undefined;
    return {
        turnCounter: finiteIntAtLeast(raw.turnCounter, 0, 0),
        lastCommitTurn,
        commits: finiteIntAtLeast(raw.commits, 0, 0),
        totalSavedTokens: finiteNonNegative(raw.totalSavedTokens, 0),
        committed,
        ...(lastPassAtMs !== undefined ? { lastPassAtMs } : {}),
        ...(lastSnipTurn !== undefined ? { lastSnipTurn } : {}),
        ...(recentSnipStreak !== undefined ? { recentSnipStreak } : {}),
        ...(lastModel !== undefined ? { lastModel } : {}),
        ...(modelSwitchSweeps !== undefined ? { modelSwitchSweeps } : {}),
        ...(modelSwitchSavedTokens !== undefined ? { modelSwitchSavedTokens } : {}),
        ...(lastModelSwitch !== undefined ? { lastModelSwitch } : {}),
        ...(hotTailSweeps !== undefined ? { hotTailSweeps } : {}),
        ...(hotTailSavedTokens !== undefined ? { hotTailSavedTokens } : {}),
    };
}

const KNOWN_GOOGLE_PART_KEYS = new Set([
    "text",
    "thought",
    "thoughtSignature",
    "functionCall",
    "functionResponse",
    "executableCode",
    "codeExecutionResult",
    "inlineData",
    "inline_data",
    "fileData",
    "file_data",
]);

function inspectGooglePartConservative(raw: PlainRecord): {
    textTok: number;
    rawEst: number;
    opaqueMedia: boolean;
    sawImageInline: boolean;
} {
    let textTok = 0;
    let rawEst = 0;
    let opaqueMedia = false;
    let sawImageInline = false;

    for (const key of Object.keys(raw)) {
        if (!KNOWN_GOOGLE_PART_KEYS.has(key) && raw[key] !== undefined) {
            opaqueMedia = true;
        }
    }
    if (typeof raw.text === "string" && raw.text.length > 0) {
        textTok += conservativeGeminiTextTokens(raw.text);
        rawEst += defaultCountTokens(raw.text);
    }
    if (typeof raw.thoughtSignature === "string" && raw.thoughtSignature.length > 0) {
        textTok += 16;
    }
    if (isPlainRecord(raw.functionCall)) {
        const fcText = `${String(raw.functionCall.name ?? "")} ${JSON.stringify(raw.functionCall.args ?? {})}`;
        textTok += conservativeGeminiTextTokens(fcText);
        rawEst += defaultCountTokens(fcText);
    }
    if (isPlainRecord(raw.functionResponse)) {
        const fr = raw.functionResponse;
        const frRespText = `${String(fr.name ?? "")} ${JSON.stringify(fr.response ?? {})}`;
        textTok += conservativeGeminiTextTokens(frRespText);
        rawEst += defaultCountTokens(frRespText);
        if (Array.isArray(fr.parts)) {
            for (const sub of fr.parts) {
                if (!isPlainRecord(sub)) continue;
                const subRes = inspectGooglePartConservative(sub);
                textTok += subRes.textTok;
                rawEst += subRes.rawEst;
                if (subRes.opaqueMedia) opaqueMedia = true;
                if (subRes.sawImageInline) sawImageInline = true;
            }
        }
    }
    if (isPlainRecord(raw.executableCode)) {
        const ecText = `${String(raw.executableCode.language ?? "")} ${String(raw.executableCode.code ?? "")}`;
        textTok += conservativeGeminiTextTokens(ecText);
        rawEst += defaultCountTokens(ecText);
    }
    if (isPlainRecord(raw.codeExecutionResult)) {
        const cerText = `${String(raw.codeExecutionResult.outcome ?? "")} ${String(raw.codeExecutionResult.output ?? "")}`;
        textTok += conservativeGeminiTextTokens(cerText);
        rawEst += defaultCountTokens(cerText);
    }
    const inline = isPlainRecord(raw.inlineData) ? raw.inlineData : isPlainRecord(raw.inline_data) ? raw.inline_data : undefined;
    if (inline) {
        const mime = typeof inline.mimeType === "string" ? inline.mimeType : typeof inline.mime_type === "string" ? inline.mime_type : "";
        if (mime.toLowerCase().startsWith("image/")) {
            sawImageInline = true;
        } else {
            // Non-image inlineData (PDF, audio, video, binary, or unknown mime): fail closed.
            opaqueMedia = true;
        }
    }
    if (raw.fileData !== undefined || raw.file_data !== undefined) {
        opaqueMedia = true;
    }
    return { textTok, rawEst, opaqueMedia, sawImageInline };
}

/** Conservative upper-bound Gemini token size for a single message (including
 *  rawGoogleParts, thought payloads, executableCode, non-image inlineData /
 *  fileData fail-closed floor, thinkingTokens, inline media, calibrated scale,
 *  and framing overhead). Used exclusively for Wave 4.2 boundary safety. */
export function estimateConservativeGeminiMessageTokens(
    m: BiliMessage,
    mainText: string,
    mediaTokens: number,
    savingsScale: number,
): number {
    let maxTextTok = conservativeGeminiTextTokens(mainText);
    let maxRawEst = defaultCountTokens(mainText);
    let opaqueMedia = false;
    let sawImageInline = false;
    if (Array.isArray(m.rawGoogleParts)) {
        let partsTextTok = 0;
        let partsRawEst = 0;
        for (const raw of m.rawGoogleParts) {
            if (!isPlainRecord(raw)) continue;
            const res = inspectGooglePartConservative(raw);
            partsTextTok += res.textTok;
            partsRawEst += res.rawEst;
            if (res.opaqueMedia) opaqueMedia = true;
            if (res.sawImageInline) sawImageInline = true;
        }
        if (partsTextTok > maxTextTok) maxTextTok = partsTextTok;
        if (partsRawEst > maxRawEst) maxRawEst = partsRawEst;
    }
    if (savingsScale > 1) {
        const scaled = Math.ceil(maxRawEst * savingsScale * 1.25);
        if (scaled > maxTextTok) maxTextTok = scaled;
    }
    const thinking =
        typeof m.thinkingTokens === "number" && Number.isFinite(m.thinkingTokens) && m.thinkingTokens > 0
            ? Math.ceil(m.thinkingTokens * 1.25)
            : 0;
    const safeMedia = Math.max(0, mediaTokens);
    const hasDirectImage = typeof m.imageBase64 === "string" && m.imageBase64.length > 0;
    const unmeasuredMediaFloor =
        opaqueMedia || ((sawImageInline || hasDirectImage) && safeMedia <= 0)
            ? GEMINI4_CACHE_BLOCK_TOKENS
            : 0;
    return (
        HOT_TAIL_PER_MESSAGE_FRAMING_TOKENS +
        maxTextTok +
        thinking +
        Math.ceil(safeMedia * 1.25) +
        unmeasuredMediaFloor
    );
}

/** Stamp the exact outbound tail anchor on `session.transient.pendingHotTailAnchor`
 *  so `settleUsageReport` binds it 1:1 to the measured provider `promptTokenCount`. */
export function stampPendingHotTailAnchor(
    transient: { pendingHotTailAnchor?: HotTailAnchorSlot },
    input: {
        egressMessages: readonly BiliMessage[];
        latchedTexts?: readonly string[];
        latchedMediaCount?: number;
        tailTexts?: readonly string[];
        tailMediaCount?: number;
        recoveredTrailingTurn?: boolean;
        model?: string;
    },
): void {
    const lastMsg = input.egressMessages.length > 0 ? input.egressMessages[input.egressMessages.length - 1] : undefined;
    const tailMessageId = typeof lastMsg?.id === "string" && lastMsg.id.length > 0 ? lastMsg.id : undefined;
    if (!tailMessageId || input.recoveredTrailingTurn === true) {
        delete transient.pendingHotTailAnchor;
        return;
    }
    let overhead = 0;
    if ((input.latchedMediaCount ?? 0) > 0 || (input.tailMediaCount ?? 0) > 0) {
        overhead += GEMINI4_CACHE_BLOCK_TOKENS;
    }
    for (const t of input.latchedTexts ?? []) {
        if (typeof t === "string" && t.length > 0) {
            overhead += conservativeGeminiTextTokens(t) + HOT_TAIL_PER_MESSAGE_FRAMING_TOKENS;
        }
    }
    for (const t of input.tailTexts ?? []) {
        if (typeof t === "string" && t.length > 0) {
            overhead += conservativeGeminiTextTokens(t) + HOT_TAIL_PER_MESSAGE_FRAMING_TOKENS;
        }
    }
    const model = normalizeModelCacheIdentity(input.model);
    transient.pendingHotTailAnchor = {
        tailMessageId,
        trailingOverheadTokens: overhead,
        ...(model ? { model } : {}),
    };
}
