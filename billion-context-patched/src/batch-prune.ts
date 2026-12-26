import {
    ACP_TOOL_NAMES,
    BLOCK_OP_TOOL_NAMES,
    BLOCKED_REF,
    buildStoredPlaceholder,
    buildStructuredPreview,
    classifyKind,
    collectLatestProtected,
    countLinesFast,
    defaultCountTokens,
    detectErrorToolResult,
    extractCommand,
    ABSORBED_SUMMARY_PREFIX,
    isMessageLatestProtected,
    isStoredPlaceholderText,
    matchToolPattern,
    normalizeHead,
    parseStoredPlaceholder,
    restoreStoredPlaceholderText,
    RETRIEVE_TOOL_NAME,
    storeOriginal,
    type CoreMessage,
    type MessageContentStore,
    type PriceProfile,
    type StoreSpec,
    type TokenCountFn,
} from "acp-kernel";
import { posix as posixPath } from "node:path";
import type { BiliMessage, GooglePart } from "acp-kernel/wire";
import { base64ImageCost, decodeImageDims } from "./image-tokens.js";
import { normalizeFilePath, pathCompareKey } from "./path-normalize.js";
import { ANTIGRAVITY_READ_TOOLS, extractAntigravityMutationPaths, isAntigravityMutationTool, isAntigravityShellTool, normalizeAntigravityToolName } from "./antigravity-tools.js";
import type { CrossFoldRereadTarget } from "./cross-fold-reread.js";
import { isGemini4Model, normalizeModelCacheIdentity } from "./cache-ledger-shared.js";
import {
    createBatchPruneLedger,
    estimateConservativeGeminiMessageTokens,
    normalizeBatchPruneLedger,
    type BatchPruneLedger,
    type CommittedPruneEntry,
    type PruneStrategyKind,
} from "./batch-prune-free-window.js";
import {
    computeGeminiHotTailBoundary,
    computeSnipSawtoothPlan,
    decaySnipSawtoothStreak,
    detectCrossModelSwitch,
    evaluateBatchCommitGate,
    resolveBatchPruneConfig,
    selectProfitablePruneSuffix,
    type BatchCommitGateReason,
    type BatchPruneConfig,
    type GeminiHotTailBoundary,
} from "./batch-prune-policy.js";
export { createBatchPruneLedger, evaluateBatchCommitGate, normalizeBatchPruneLedger };
export type { BatchPruneConfig };

interface BatchPruneCandidate {
    messageId: string;
    messageIndex: number;
    kind: PruneStrategyKind;
    turnAge: number;
    savedTokens: number;
    entry: Omit<CommittedPruneEntry, "committedAtTurn">;
    /** Optional lossless archive spec committed to MessageContentStore only if applied. */
    storeSpec?: StoreSpec;
}

interface ImageTokenEstimateInfo {
    mimeType: string;
    base64: string;
    bytes: number;
}

interface CcrPreviewHints {
    maxHeadChars?: number;
    maxPreviewChars?: number;
    maxPreviewLines?: number;
}

interface ScanBatchPruneOptions {
    config?: Partial<BatchPruneConfig>;
    committedIds?: ReadonlySet<string>;
    /** Refs proven recoverable from disk via `decompress({ imageRef })`. */
    recoverableRefs?: ReadonlySet<string>;
    /** Map from raw message id to assigned `mNNNNN` ref. */
    refByRawId?: Readonly<Record<string, string>>;
    /** Include idle-window aged tool-result archiving candidates. */
    includeIdleToolFold?: boolean;
    /** Include aged oversized failed tool-result archiving candidates (CCR-backed, Wave 4.1). */
    includeErrorOutputs?: boolean;
    /** Gate allowing lossless CCR placeholder archiving (should match ccrEnabled). */
    allowCcrArchive?: boolean;
    /** Tool-name patterns excluded from lossless CCR archiving (mirrors ccr.excludeTools). */
    excludeTools?: readonly string[];
    /** Tool-name patterns always protected from lossless CCR archiving (mirrors compress.protectedTools). */
    protectedTools?: readonly string[];
    /** Tool-name patterns whose newest instance is protected from lossless CCR archiving (mirrors compress.protectedLatestTools). */
    protectedLatestTools?: readonly string[];
    /** Per-session CCR preview sizing overrides. */
    ccrPreview?: CcrPreviewHints;
    /** Per-session content store (required for lossless idle/snip tool-result archiving). */
    contentStore?: MessageContentStore;
    /** Model-facing retrieve tool name (default acp_retrieve). */
    retrieveToolName?: string;
    countTokens?: TokenCountFn;
    estimateImageTokens?: (info: ImageTokenEstimateInfo) => number;
    /** Live unmodified cross-fold file re-reads keyed by result message ID. */
    crossFoldRereads?: ReadonlyMap<string, CrossFoldRereadTarget>;
}

interface ApplyBatchPruneOptions {
    config?: Partial<BatchPruneConfig>;
    ledger?: BatchPruneLedger;
    foldJustCommitted?: boolean;
    /** Optional minimum message index eligible for free fold-piggyback commits
     *  (protects the hot prefix ahead of the newly materialized fold summary). */
    freeRewriteFromIndex?: number;
    /** Optional calibrated scale factor (`[0.5, 2.5]`, default `1`) converting
     *  raw chars/4 savings estimates into billing-grade token units for snip sizing. */
    savingsScale?: number;
    /** When true, soft-excluded `excludeTools` (passC/passD) are only scanned by
     *  emergency-snip once usage reaches `hardCliffRatio` (defaults to false). */
    snipExcludeToolsOnlyAtHardCliff?: boolean;
    /** Whether to advance `ledger.turnCounter` by 1 (default true; pass false
     *  for in-loop fold-piggyback passes within the same client turn). */
    advanceTurn?: boolean;
    cachedPrefixTokens?: number;
    priceProfile?: PriceProfile;
    recoverableRefs?: ReadonlySet<string>;
    refByRawId?: Readonly<Record<string, string>>;
    /** Current wall-clock timestamp in epoch ms for idle cold-cache detection. */
    nowMs?: number;
    /** Optional empirically calibrated cold-cache threshold in ms (honored when `idleColdUseCalibratedTtl` is true). */
    calibratedIdleColdMs?: number;
    /** Optional empirically observed warm-cache survival floor in ms; when `calibratedIdleColdMs`
     *  is unavailable and `idleColdUseCalibratedTtl` is true, keeps static `idleColdMinutes` from
     *  firing below proven warm survival. */
    observedWarmFloorMs?: number;
    /** Optional epoch ms of last real upstream request/usage sample; combined via max() with `ledger.lastPassAtMs`. */
    lastUpstreamAtMs?: number;
    /** Per-session content store for lossless archiving during idle fold / emergency snip. */
    contentStore?: MessageContentStore;
    /** Model-facing retrieve tool name (default acp_retrieve). */
    retrieveToolName?: string;
    /** Gate allowing lossless CCR placeholder archiving (defaults to true when contentStore is given;
     *  hosts pass `ccrEnabled(session)` so placeholders are never emitted when retrieve is unarmed). */
    allowCcrArchive?: boolean;
    /** Tool-name patterns excluded from lossless CCR archiving (mirrors ccr.excludeTools). */
    excludeTools?: readonly string[];
    /** Tool-name patterns always protected from lossless CCR archiving (mirrors compress.protectedTools). */
    protectedTools?: readonly string[];
    /** Tool-name patterns whose newest instance is protected from lossless CCR archiving (mirrors compress.protectedLatestTools). */
    protectedLatestTools?: readonly string[];
    /** Per-session CCR preview sizing overrides. */
    ccrPreview?: CcrPreviewHints;
    /** Effective model context window limit (required for emergency snip trigger). */
    modelContextLimit?: number;
    /** Current request token estimate/baseline (required for emergency snip trigger). */
    currentTokens?: number;
    /** True when `currentTokens` already reflects previously replayed batch-prune savings
     *  (e.g. upstream usage from the last pruned turn). When false/omitted, replayed
     *  savings are deducted before checking emergency-snip thresholds. */
    currentTokensReflectsReplay?: boolean;
    /** Optional usage ratio at which emergency-snip bypasses cooldown and 5%
     *  prefix-floor gates (defaults to 0.92; hosts set min(0.92, truncate.threshold)
     *  so lossless CCR archiving rescues high-water turns before lossy truncation). */
    hardCliffRatio?: number;
    /** Optional usage ceiling below which one-shot `snipYieldToCompress` still defers
     *  emergency-snip when `deferSnipForPendingCompress` is true (defaults to `hardCliffRatio`,
     *  and is clamped to `>= hardCliffRatio`). Keeps `hardCliffRatio` free to bypass cooldown
     *  and min-savings floors at `truncate.threshold` without crushing the compress yield band. */
    yieldCliffRatio?: number;
    /** True when the host is delivering a compress nudge on this turn; honored
     *  when `config.snipYieldToCompress` is enabled and usage is below hardCliff. */
    deferSnipForPendingCompress?: boolean;
    /** Optional set of raw message IDs present on this full-history turn. Used
     *  to garbage-collect committed stubs for permanently disappeared messages
     *  so `metadata.batchPrune.committed` stays bounded. */
    liveRawIds?: ReadonlySet<string>;
    countTokens?: TokenCountFn;
    estimateImageTokens?: (info: ImageTokenEstimateInfo) => number;
    /** Live unmodified cross-fold file re-reads keyed by result message ID. */
    crossFoldRereads?: ReadonlyMap<string, CrossFoldRereadTarget>;
    /** Current upstream model id (Wave 4.1 cross-model switch + Wave 4.2 Gemini 4 hot-tail). */
    currentModel?: string;
    /** Previous upstream model id (falls back to `ledger.lastModel` when omitted). */
    previousModel?: string;
    /** Explicit cross-model switch override (takes precedence over previousModel vs currentModel). */
    modelSwitched?: boolean;
    /** Wave 4.2: authoritative provider-billed promptTokenCount from previous settled Gemini 4 turn. */
    hotTailAnchorTokens?: number;
    /** Wave 4.2: optional cachedContentTokenCount from that same anchor turn. */
    hotTailCachedTokens?: number;
    /** Wave 4.2: exact final message ID of the settled anchor turn (strict 1:1 anchor). */
    hotTailAnchorTailId?: string;
    /** Wave 4.2: raw IDs already sent on the anchor turn (separates sealed prefix from new tail). */
    hotTailPrevSentIds?: ReadonlySet<string>;
    /** Wave 4.2: extra conservative trailing tokens outside `messages` (e.g. latched nudges). */
    hotTailTrailingOverheadTokens?: number;
}

interface ApplyBatchPruneResult<T extends BiliMessage = BiliMessage> {
    messages: T[];
    ledger: BatchPruneLedger;
    committedNow: number;
    committedSavingsTokens: number;
    replayedCount: number;
    replayedSavingsTokens: number;
    pendingCount: number;
    pendingSavingsTokens: number;
    gateReason: BatchCommitGateReason;
    /** Updated content store when lossless archiving wrote new entries. */
    contentStore?: MessageContentStore;
    contentStoreChanged: boolean;
    idleColdTriggered: boolean;
    idleColdSource?: "calibrated-ttl" | "warm-floor" | "static-minutes";
    idleColdElapsedMs?: number;
    idleColdThresholdMs?: number;
    /** Wave 4.1: true when a cross-model switch free-window sweep committed on this pass. */
    modelSwitchTriggered: boolean;
    modelSwitchFrom?: string;
    modelSwitchTo?: string;
    /** Wave 4.2: items & tokens cleaned inside Gemini 4's trailing unsealed <2048-tok hot tail. */
    hotTailCommittedCount: number;
    hotTailSavingsTokens: number;
    hotTailBoundary?: GeminiHotTailBoundary;
    snipCommittedCount: number;
    snipSavingsTokens: number;
    /** Number of committed emergency-snip items that came from soft-excluded `excludeTools` (passC/passD). */
    snipSoftExcludedCount: number;
    /** Newly committed entries from this pass (excludes replayed prior commits). */
    newlyCommitted: Array<{ messageId: string; savedTokens: number }>;
    /** Earliest message index mutated on this pass (used to recycle stale latches behind the rewrite boundary). */
    firstMutatedIndex?: number;
    /** Sawtooth streak count when emergency-snip committed on this pass. */
    snipSawtoothStreak?: number;
}

type PlainRecord = Record<string, unknown>;

export const READ_FILE_TOOL_BASENAMES: ReadonlySet<string> = ANTIGRAVITY_READ_TOOLS;

const PATH_ARG_KEYS = [
    "path",
    "Path",
    "file_path",
    "filePath",
    "AbsolutePath",
    "absolutePath",
    "target_file",
    "targetFile",
    "TargetFile",
    "filename",
] as const;

const PROTECTED_PATH_KEYS_LOWER = new Set(PATH_ARG_KEYS.map((k) => k.toLowerCase()));

const START_LINE_KEYS = ["startLine", "StartLine", "start_line", "offset", "fromLine", "line_start"] as const;
const END_LINE_KEYS = ["endLine", "EndLine", "end_line", "toLine", "line_end"] as const;
const LIMIT_LINE_KEYS = ["limit", "Limit", "numLines", "line_count"] as const;
const BYTE_OFFSET_KEYS = ["byteOffset", "ByteOffset", "byte_offset"] as const;

const DEDUP_READ_MIN_CHARS = 600;
const DEDUP_COMMAND_MIN_CHARS = 600;
const ERROR_SCAN_HEAD_CHARS = 400;
const MAX_COMMITTED_ENTRIES = 500;
const HOT_TAIL_PRESERVE_RECENT_MESSAGES = 2;
const HOT_TAIL_ERROR_MIN_AGE_TURNS = 1;

const FULL_WRITE_TOOL_BASENAMES = new Set(["write_file", "write_to_file", "write"]);
const CONTENT_ARG_KEYS = ["Content", "content", "CodeContent", "codeContent"] as const;
const CMD_ARG_KEYS = ["CommandLine", "commandLine", "command", "cmd"] as const;
export const CWD_ARG_KEYS = ["Cwd", "cwd", "workdir", "working_directory", "workingDirectory"] as const;

const ASYNC_INCOMPLETE_CMD_RE =
    /\b(?:TaskId|job_id)\b|\b(?:running in the background|backgrounded|still running|handed off|status:\s*running)\b/i;

const GLOBAL_MUTATING_FLAGS = new Set([
    "--fix",
    "--write",
    "--in-place",
    "--delete",
    "-delete",
    "--prune",
    "--force",
    "--watch",
    "--watchAll",
    "--update",
    "--updateSnapshot",
    "--update-snapshots",
    "--apply",
    "--exec",
    "-exec",
    "-execdir",
    "-ok",
    "-okdir",
    "--install",
    "--uninstall",
    "--output",
]);

const GIT_READONLY_SUBCMDS = new Set(["status", "diff", "log", "show", "ls-files", "rev-parse"]);
const GIT_BRANCH_ALLOWED_FLAGS = new Set([
    "-a",
    "--all",
    "-r",
    "--remotes",
    "-v",
    "-vv",
    "--list",
    "--show-current",
]);
const DIR_SEARCH_TOOLS = new Set([
    "ls",
    "dir",
    "tree",
    "pwd",
    "rg",
    "grep",
    "fd",
    "get-childitem",
    "gci",
    "find",
]);

// Tightened fallback error patterns for edit/file-mutation tools whose failure
// messages do not start with standard "Error:" prefixes (only scanned on
// non-read tools to prevent false positives on source code or "0 failed" logs).
const EDIT_TOOL_ERROR_RE =
    /(?:^|\n)\s*(?:Target not found\b|No match found\b|Permission denied\b|[^\n]*\bnot found in file\b)/i;

function hasOwn(obj: object, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainRecord(v: unknown): v is PlainRecord {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isSyntheticAcpMessage(m: BiliMessage): boolean {
    return (
        m.id.startsWith("acp_summary_") ||
        m.id.startsWith("acp_imgnote_") ||
        m.id.startsWith("acp_loop_") ||
        m.id.startsWith("acp_latched_nudge_") ||
        m.id.startsWith("acp_tail_") ||
        m.id.startsWith("acp_retrieved_") ||
        m.id.startsWith("acp_deferred_") ||
        typeof m.summaryOfBlockId === "string"
    );
}

export function toolBasename(toolName: string): string {
    return normalizeAntigravityToolName(toolName);
}

function readMessageText(m: BiliMessage): string {
    if (typeof m.text === "string") return m.text;
    const content = (m as unknown as PlainRecord).content;
    return typeof content === "string" ? content : "";
}

function withUpdatedText<T extends BiliMessage>(m: T, nextText: string, extra?: Partial<BiliMessage>): T {
    const hasStringContent = typeof (m as unknown as PlainRecord).content === "string";
    const copy: T = {
        ...m,
        ...extra,
        text: nextText,
    };
    if (hasStringContent) {
        (copy as unknown as PlainRecord).content = nextText;
    }
    return copy;
}

function b64DecodedBytes(b64: string): number {
    const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
    return Math.max(0, Math.floor(b64.length / 4) * 3 - pad);
}

function defaultEstimateImageTokens(info: ImageTokenEstimateInfo): number {
    if (decodeImageDims(info.base64)) {
        return base64ImageCost(info.base64, "pixels");
    }
    return Math.min(16_384, Math.max(1024, Math.ceil(info.base64.length / 4)));
}

function extractGoogleInlineImage(
    part: PlainRecord,
): { key: "inlineData" | "inline_data"; inline: PlainRecord; mimeType: string; data: string } | undefined {
    for (const key of ["inlineData", "inline_data"] as const) {
        const inline = part[key];
        if (!isPlainRecord(inline) || typeof inline.data !== "string" || inline.data.length === 0) {
            continue;
        }
        const mimeType =
            typeof inline.mimeType === "string"
                ? inline.mimeType
                : typeof inline.mime_type === "string"
                  ? inline.mime_type
                  : "";
        if (!mimeType.toLowerCase().startsWith("image/")) continue;
        return { key, inline, mimeType, data: inline.data };
    }
    return undefined;
}

function messageCarriesInlineImage(m: BiliMessage): boolean {
    if (typeof m.imageBase64 === "string" && m.imageBase64.length > 0) {
        const mime = (m.imageMediaType ?? "image/png").toLowerCase();
        if (mime.startsWith("image/")) return true;
    }
    if (Array.isArray(m.rawGoogleParts)) {
        for (const raw of m.rawGoogleParts) {
            if (!isPlainRecord(raw)) continue;
            if (extractGoogleInlineImage(raw)) return true;
            const fr = raw.functionResponse;
            if (isPlainRecord(fr) && Array.isArray(fr.parts)) {
                for (const sub of fr.parts) {
                    if (isPlainRecord(sub) && extractGoogleInlineImage(sub)) return true;
                }
            }
        }
    }
    return false;
}

/**
 * Compute per-message turn age from the end of the conversation by counting
 * real user turns strictly after each message. Split user parts of the same
 * wire content (matching `wireIndex` or `imagePart: true`) stay in one turn.
 */
function computeMessageTurnAges(messages: readonly BiliMessage[]): number[] {
    const n = messages.length;
    const isUserTurnStart = new Array<boolean>(n).fill(false);

    for (let i = 0; i < n; i++) {
        const m = messages[i]!;
        if (m.role !== "user" || isSyntheticAcpMessage(m)) continue;
        if (i > 0) {
            const prev = messages[i - 1]!;
            if (prev.role === "user" && !isSyntheticAcpMessage(prev)) {
                const sameWire =
                    typeof m.wireIndex === "number" &&
                    typeof prev.wireIndex === "number" &&
                    m.wireIndex === prev.wireIndex;
                if (sameWire || m.imagePart === true) {
                    continue;
                }
            }
        }
        isUserTurnStart[i] = true;
    }

    const ages = new Array<number>(n).fill(0);
    let userTurnsAfter = 0;
    for (let i = n - 1; i >= 0; i--) {
        ages[i] = userTurnsAfter;
        if (isUserTurnStart[i]) {
            userTurnsAfter++;
        }
    }
    return ages;
}

interface ExtractedCall {
    messageIndex: number;
    messageId: string;
    source: "google-part" | "tool-calls-array" | "core-tool-call";
    subIndex: number;
    toolName: string;
    callId?: string;
    args: PlainRecord;
    rawArgsIsString?: boolean;
}

interface ToolResultInfo {
    messageIndex: number;
    message: BiliMessage;
    toolName?: string;
    toolCallId?: string;
    text: string;
    isError: boolean;
}

function tryParseJsonObject(text: string | undefined): PlainRecord | undefined {
    if (typeof text !== "string") return undefined;
    const trimmed = text.trim();
    if (!trimmed.startsWith("{")) return undefined;
    try {
        const parsed: unknown = JSON.parse(trimmed);
        return isPlainRecord(parsed) ? parsed : undefined;
    } catch {
        return undefined;
    }
}

function extractCallsFromMessage(m: BiliMessage, messageIndex: number): ExtractedCall[] {
    if (m.role !== "assistant") return [];
    const calls: ExtractedCall[] = [];

    if (Array.isArray(m.rawGoogleParts)) {
        for (let idx = 0; idx < m.rawGoogleParts.length; idx++) {
            const raw = m.rawGoogleParts[idx];
            if (!isPlainRecord(raw) || !isPlainRecord(raw.functionCall)) continue;
            const fc = raw.functionCall;
            if (typeof fc.name !== "string" || fc.name.trim().length === 0) continue;
            const args = isPlainRecord(fc.args) ? fc.args : {};
            const callId =
                typeof fc.id === "string" && fc.id.length > 0
                    ? fc.id
                    : m.rawGoogleParts.length === 1 && typeof m.toolCallId === "string"
                      ? m.toolCallId
                      : undefined;
            calls.push({
                messageIndex,
                messageId: m.id,
                source: "google-part",
                subIndex: idx,
                toolName: fc.name,
                callId,
                args,
            });
        }
        if (calls.length > 0) return calls;
    }

    const rawToolCalls = (m as unknown as PlainRecord).toolCalls;
    if (Array.isArray(rawToolCalls) && rawToolCalls.length > 0) {
        for (let idx = 0; idx < rawToolCalls.length; idx++) {
            const tc = rawToolCalls[idx];
            if (!isPlainRecord(tc)) continue;
            const fn = isPlainRecord(tc.function) ? tc.function : undefined;
            const name =
                typeof tc.name === "string"
                    ? tc.name
                    : typeof fn?.name === "string"
                      ? fn.name
                      : undefined;
            if (!name) continue;
            const rawArgs = tc.args ?? tc.arguments ?? fn?.arguments;
            const args = isPlainRecord(rawArgs)
                ? rawArgs
                : typeof rawArgs === "string"
                  ? tryParseJsonObject(rawArgs) ?? {}
                  : {};
            const callId = typeof tc.id === "string" && tc.id.length > 0 ? tc.id : undefined;
            calls.push({
                messageIndex,
                messageId: m.id,
                source: "tool-calls-array",
                subIndex: idx,
                toolName: name,
                callId,
                args,
                rawArgsIsString: typeof rawArgs === "string",
            });
        }
        if (calls.length > 0) return calls;
    }

    if (m.contentType === "tool-call" && typeof m.toolName === "string" && m.toolName.trim().length > 0) {
        const args = tryParseJsonObject(readMessageText(m)) ?? {};
        calls.push({
            messageIndex,
            messageId: m.id,
            source: "core-tool-call",
            subIndex: 0,
            toolName: m.toolName,
            callId: typeof m.toolCallId === "string" && m.toolCallId.length > 0 ? m.toolCallId : undefined,
            args,
        });
    }

    return calls;
}

function isToolResultError(m: BiliMessage, text: string, toolName?: string): boolean {
    if (m.toolIsError === true) return true;
    const rawIsError = (m as unknown as PlainRecord).isError;
    if (rawIsError === true) return true;
    if (Array.isArray(m.rawGoogleParts)) {
        for (const raw of m.rawGoogleParts) {
            if (!isPlainRecord(raw) || !isPlainRecord(raw.functionResponse)) continue;
            const resp = raw.functionResponse.response;
            if (isPlainRecord(resp)) {
                if (resp.isError === true || resp.is_error === true || resp.error === true) return true;
                if (typeof resp.error === "string" && resp.error.trim().length > 0) return true;
                if (typeof resp.exit_code === "number" && resp.exit_code !== 0) return true;
                if (typeof resp.exitCode === "number" && resp.exitCode !== 0) return true;
            }
        }
    }
    if (detectErrorToolResult(text, toolName).isError) return true;
    if (toolName && READ_FILE_TOOL_BASENAMES.has(toolBasename(toolName))) {
        return false;
    }
    const head = text.slice(0, ERROR_SCAN_HEAD_CHARS);
    return EDIT_TOOL_ERROR_RE.test(head);
}

function effectiveToolResultName(m: BiliMessage): string | undefined {
    if (typeof m.toolName === "string" && m.toolName.trim().length > 0) return m.toolName;
    if (Array.isArray(m.rawGoogleParts)) {
        for (const raw of m.rawGoogleParts) {
            if (isPlainRecord(raw) && isPlainRecord(raw.functionResponse)) {
                const name = raw.functionResponse.name;
                if (typeof name === "string" && name.trim().length > 0) return name;
            }
        }
    }
    return undefined;
}

// Google may reuse a synthesized call ID after the host trims an earlier identical read.
function lacksGoogleMediaOwner(m: BiliMessage): boolean {
    return m.rawGoogleParts?.some((part) => {
        const fr = isPlainRecord(part) ? part.functionResponse : undefined;
        return isPlainRecord(fr) && (typeof fr.id !== "string" || !fr.id.trim() || (m.toolCallId && m.toolCallId !== fr.id));
    }) ?? false;
}

function effectiveToolResultCallId(m: BiliMessage): string | undefined {
    if (typeof m.toolCallId === "string" && m.toolCallId.length > 0) return m.toolCallId;
    if (Array.isArray(m.rawGoogleParts)) {
        for (const raw of m.rawGoogleParts) {
            if (isPlainRecord(raw) && isPlainRecord(raw.functionResponse)) {
                const id = raw.functionResponse.id;
                if (typeof id === "string" && id.length > 0) return id;
            }
        }
    }
    return undefined;
}

export function pairToolCallsAndResults(messages: readonly BiliMessage[]): {
    calls: ExtractedCall[];
    resultByCall: Map<ExtractedCall, ToolResultInfo>;
} {
    const calls: ExtractedCall[] = [];
    const results: ToolResultInfo[] = [];

    for (let i = 0; i < messages.length; i++) {
        const m = messages[i]!;
        if (m.role === "assistant") {
            calls.push(...extractCallsFromMessage(m, i));
        } else if (m.role === "tool" || m.contentType === "tool-result") {
            const text = combineToolArchiveText(readMessageText(m), extractGoogleFrTextParts(m));
            const toolName = effectiveToolResultName(m);
            results.push({
                messageIndex: i,
                message: m,
                toolName,
                toolCallId: effectiveToolResultCallId(m),
                text,
                isError: isToolResultError(m, text, toolName),
            });
        }
    }

    const resultByCall = new Map<ExtractedCall, ToolResultInfo>();
    const claimedResultIdx = new Set<number>();

    // Pass 1: exact toolCallId matching.
    const resultsById = new Map<string, ToolResultInfo[]>();
    for (const r of results) {
        if (!r.toolCallId) continue;
        const arr = resultsById.get(r.toolCallId);
        if (arr) arr.push(r);
        else resultsById.set(r.toolCallId, [r]);
    }

    for (const call of calls) {
        if (!call.callId) continue;
        const bucket = resultsById.get(call.callId);
        if (!bucket) continue;
        const match = bucket.find(
            (r) => r.messageIndex > call.messageIndex && !claimedResultIdx.has(r.messageIndex),
        );
        if (match) {
            resultByCall.set(call, match);
            claimedResultIdx.add(match.messageIndex);
        }
    }

    // Pass 2: sequential fallback pairing for calls without explicit id match.
    for (const call of calls) {
        if (resultByCall.has(call)) continue;
        const callBase = toolBasename(call.toolName);
        const match = results.find((r) => {
            if (r.messageIndex <= call.messageIndex || claimedResultIdx.has(r.messageIndex)) {
                return false;
            }
            if (r.toolName) {
                return r.toolName === call.toolName || toolBasename(r.toolName) === callBase;
            }
            return true;
        });
        if (match) {
            resultByCall.set(call, match);
            claimedResultIdx.add(match.messageIndex);
        }
    }

    return { calls, resultByCall };
}

export function extractPathArg(args: PlainRecord): { rawPath: string; normPath: string } | undefined {
    for (const key of PATH_ARG_KEYS) {
        const val = args[key];
        if (typeof val === "string" && val.trim().length > 0) {
            const cwd = firstNonEmptyStringField(args, CWD_ARG_KEYS);
            return { rawPath: val.trim(), normPath: cwd ? resolveEffectiveCwd(cwd, val.trim()) : normalizeFilePath(val) };
        }
    }
    return undefined;
}

function extractFiniteInt(args: PlainRecord, keys: readonly string[]): number | undefined {
    for (const k of keys) {
        const v = args[k];
        if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
            return Math.floor(v);
        }
        if (typeof v === "string" && /^\d+$/.test(v.trim())) {
            return Number.parseInt(v.trim(), 10);
        }
    }
    return undefined;
}

interface LineRange {
    start: number | null;
    end: number | null;
    byteOffset: number | null;
    label: string;
}

function extractLineRange(args: PlainRecord): LineRange {
    const startRaw = extractFiniteInt(args, START_LINE_KEYS);
    const endRaw = extractFiniteInt(args, END_LINE_KEYS);
    const limitRaw = extractFiniteInt(args, LIMIT_LINE_KEYS);
    const byteOffsetRaw = extractFiniteInt(args, BYTE_OFFSET_KEYS);
    const byteOffset = byteOffsetRaw !== undefined && byteOffsetRaw > 0 ? byteOffsetRaw : null;

    let start: number | null = startRaw !== undefined ? startRaw : null;
    let end: number | null = endRaw !== undefined ? endRaw : null;

    if (end === null && limitRaw !== undefined && limitRaw > 0) {
        const effectiveStart = start ?? 1;
        start = effectiveStart;
        end = effectiveStart + limitRaw - 1;
    }

    if (start !== null && end !== null && end < start) {
        end = start;
    }

    let label = "";
    if (start !== null && end !== null) {
        label = ` (L${start}-L${end})`;
    } else if (start !== null) {
        label = ` (L${start}-EOF)`;
    } else if (end !== null) {
        label = ` (L1-L${end})`;
    }
    if (byteOffset !== null) {
        label += ` @byte=${byteOffset}`;
    }
    return { start, end, byteOffset, label };
}

interface ReadResultCoverage {
    shownStart?: number;
    shownEnd?: number;
    totalLines?: number;
    hasTruncationNotice: boolean;
}

const READ_COVERAGE_RE = /(?:Showing\s+|Partial\s+read\s*\(\s*)?lines?\s+(\d+)\s*(?:-|–|to)\s*(\d+)(?:\s+of\s+(\d+))?/i;
const READ_BYTE_COVERAGE_RE = /Showing\s+bytes?\s+(\d+)\s*(?:-|–|to)\s*(\d+)\s+of\s+(\d+)/i;
const READ_TRUNCATION_META_RE =
    /^\s*truncated\b|\bpartial\s+read\b|\btruncated\s+at\b|\b(?:output|file|content|read)\s+(?:was\s+)?truncated\b|[\[(….,]\s*truncated\b|\bbyteoffset\s*=|\bbyte_offset\s*=|does\s+not\s+show\s+the\s+entire\s+file|more\s+lines?\s+(?:omitted|not\s+shown|remaining)/i;

function parseReadResultCoverage(rawText: string | undefined): ReadResultCoverage {
    if (typeof rawText !== "string" || rawText.length === 0) {
        return { hasTruncationNotice: false };
    }
    let text = rawText;
    let hasTruncationNotice = false;
    const trimmedStart = rawText.trimStart();
    if (trimmedStart.startsWith("{")) {
        const obj = tryParseJsonObject(trimmedStart);
        if (obj) {
            if (obj.truncated === true || obj.isTruncated === true || obj.partial === true) {
                hasTruncationNotice = true;
            }
            for (const key of ["output", "content", "result", "text"] as const) {
                if (typeof obj[key] === "string") {
                    text = obj[key] as string;
                    break;
                }
            }
        }
    }

    const head = text.slice(0, 600);
    const tail = text.length > 600 ? text.slice(-400) : "";
    const metaLines: string[] = [];
    for (const line of head.split(/\r?\n/).slice(0, 4)) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        if (/^\d+\s*[:|\t]/.test(trimmed)) break;
        metaLines.push(trimmed);
    }
    if (tail) {
        for (const line of tail.split(/\r?\n/).slice(-3)) {
            const trimmed = line.trim();
            if (trimmed.length === 0) continue;
            if (/^\d+\s*[:|\t]/.test(trimmed)) continue;
            metaLines.push(trimmed);
        }
    }

    let shownStart: number | undefined;
    let shownEnd: number | undefined;
    let totalLines: number | undefined;

    for (const line of metaLines) {
        if (shownStart === undefined) {
            const m = READ_COVERAGE_RE.exec(line);
            if (m) {
                const s = Number.parseInt(m[1]!, 10);
                const e = Number.parseInt(m[2]!, 10);
                const t = m[3] !== undefined ? Number.parseInt(m[3]!, 10) : undefined;
                if (Number.isFinite(s) && Number.isFinite(e) && e >= s) {
                    shownStart = s;
                    shownEnd = e;
                    if (t !== undefined && Number.isFinite(t) && t >= 0) {
                        totalLines = t;
                    }
                }
            }
        }
        const byteMatch = READ_BYTE_COVERAGE_RE.exec(line);
        if (byteMatch) {
            const endByte = Number.parseInt(byteMatch[2]!, 10);
            const totalBytes = Number.parseInt(byteMatch[3]!, 10);
            if (Number.isFinite(endByte) && Number.isFinite(totalBytes) && endByte < totalBytes) {
                hasTruncationNotice = true;
            }
        }
        if (READ_TRUNCATION_META_RE.test(line)) {
            hasTruncationNotice = true;
        }
    }

    return { shownStart, shownEnd, totalLines, hasTruncationNotice };
}

function rangeSubsumes(newer: LineRange, older: LineRange, newerText?: string): boolean {
    // Different ByteOffset pages cover disjoint byte slices of a large file and
    // must never supersede one another (e.g. read_file L1-L800 + ByteOffset=46080).
    if ((newer.byteOffset ?? 0) !== (older.byteOffset ?? 0)) {
        return false;
    }

    const cov = parseReadResultCoverage(newerText);
    if (cov.hasTruncationNotice) {
        return false;
    }

    // Identical open-ended reads at the same ByteOffset (e.g. two bare read_file({ Path })
    // calls) supersede one another only when the newer read is not truncated or partial.
    if (newer.end === null && older.end === null && newer.start === older.start) {
        if (cov.shownEnd !== undefined && cov.totalLines !== undefined && cov.shownEnd < cov.totalLines) {
            return false;
        }
        if (cov.shownStart !== undefined && cov.shownStart > (older.start ?? 1)) {
            return false;
        }
        return true;
    }

    // When `newer` omitted EndLine, read tools may silently cap at 800 lines or 46KB.
    // Never supersede an older explicit range unless `newer`'s result header proves
    // complete untruncated coverage of `[oldStart, oldEnd]`.
    if (newer.end === null) {
        if (cov.shownStart === undefined || cov.shownEnd === undefined || cov.totalLines === undefined) {
            return false;
        }
        if (cov.shownEnd < cov.totalLines) {
            return false;
        }
        const oldStart = older.start ?? 1;
        if (cov.shownStart > oldStart) {
            return false;
        }
        if (older.end !== null && cov.shownEnd < older.end) {
            return false;
        }
        return true;
    }

    if (older.end === null) {
        return false;
    }

    const newStart = cov.shownStart !== undefined ? Math.max(newer.start ?? 1, cov.shownStart) : (newer.start ?? 1);
    const newEnd = cov.shownEnd !== undefined ? Math.min(newer.end, cov.shownEnd) : newer.end;
    const oldStart = older.start ?? 1;
    return newStart <= oldStart && newEnd >= older.end;
}

function buildDedupReadStub(displayPath: string, rangeLabel: string, chars: number): string {
    return `[acp-pruned: superseded read of ${displayPath}${rangeLabel} (${chars} chars) — newer read present later in session]`;
}

function buildFullOverwriteReadStub(displayPath: string, rangeLabel: string, chars: number): string {
    return `[acp-pruned: superseded read of ${displayPath}${rangeLabel} (${chars} chars) — file overwritten later in session]`;
}

function buildDedupCommandStub(
    displayCmd: string,
    chars: number,
    archived?: { ref: string; retrieveToolName: string },
): string {
    if (archived) {
        return `[acp-pruned: superseded read-only command \`${displayCmd}\` (${chars} chars) — newer run present later in session; archived at #${archived.ref}, call ${archived.retrieveToolName}("${archived.ref}") if needed]`;
    }
    return `[acp-pruned: superseded read-only command \`${displayCmd}\` (${chars} chars) — newer run present later in session]`;
}

function isShellCommandTool(toolName: string): boolean {
    return isAntigravityShellTool(toolName);
}

function isFullWriteTool(toolName: string): boolean {
    const base = toolBasename(toolName);
    return FULL_WRITE_TOOL_BASENAMES.has(base) || base.endsWith("_write_file");
}

function isApplyEditsTool(toolName: string): boolean {
    const base = toolBasename(toolName);
    return base === "apply_edits" || base.endsWith("_apply_edits");
}

function hasNonEmptyStringField(obj: PlainRecord, keys: readonly string[]): boolean {
    for (const k of keys) {
        const v = obj[k];
        if (typeof v === "string" && v.length > 0) return true;
    }
    return false;
}

export function firstNonEmptyStringField(obj: PlainRecord, keys: readonly string[]): string | undefined {
    for (const k of keys) {
        const v = obj[k];
        if (typeof v === "string" && v.trim().length > 0) return v.trim();
    }
    return undefined;
}

function isIncompleteAsyncCommandResult(text: string): boolean {
    return ASYNC_INCOMPLETE_CMD_RE.test(text);
}

function trimTrailingSlashKeepDrive(p: string): string {
    if (p.length <= 1) return p;
    if (/^[a-z]:\/$/i.test(p)) return p;
    return p.endsWith("/") ? p.slice(0, -1) : p;
}

export function resolveEffectiveCwd(baseCwd: string, cdTarget?: string): string {
    const baseNorm = baseCwd ? trimTrailingSlashKeepDrive(posixPath.normalize(normalizeFilePath(baseCwd))) : "";
    if (!cdTarget) return baseNorm;
    const targetNorm = normalizeFilePath(cdTarget);
    if (targetNorm.startsWith("/") || /^[a-z]:\//i.test(targetNorm) || targetNorm.startsWith("//")) {
        return trimTrailingSlashKeepDrive(posixPath.normalize(targetNorm));
    }
    if (baseNorm) {
        return trimTrailingSlashKeepDrive(posixPath.normalize(`${baseNorm}/${targetNorm}`));
    }
    return `cd:${trimTrailingSlashKeepDrive(posixPath.normalize(targetNorm))}`;
}

/** Tokenize a single-command shell string while rejecting unquoted chaining,
 *  pipes, redirections, or unbalanced quotes. */
function tokenizeShellWords(cmd: string): string[] | null {
    const tokens: string[] = [];
    let current = "";
    let hasToken = false;
    let quote: '"' | "'" | null = null;

    for (let i = 0; i < cmd.length; i++) {
        const ch = cmd[i]!;
        if (quote !== null) {
            if (quote === '"' && ch === "\\" && i + 1 < cmd.length && (cmd[i + 1] === '"' || cmd[i + 1] === "\\")) {
                current += cmd[i + 1]!;
                i++;
                continue;
            }
            if (ch === quote) {
                quote = null;
                continue;
            }
            current += ch;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            hasToken = true;
            continue;
        }
        if (ch === ";" || ch === "|" || ch === ">" || ch === "<" || ch === "&") {
            return null;
        }
        if (/\s/.test(ch)) {
            if (hasToken) {
                tokens.push(current);
                current = "";
                hasToken = false;
            }
            continue;
        }
        current += ch;
        hasToken = true;
    }
    if (quote !== null) return null;
    if (hasToken) tokens.push(current);
    return tokens;
}

function isAllowedIdempotentTokens(toks: readonly string[]): boolean {
    if (toks.length === 0) return false;
    for (const t of toks) {
        if (GLOBAL_MUTATING_FLAGS.has(t) || t.startsWith("--output=") || t.startsWith("--fix=")) {
            return false;
        }
    }
    const head = toks[0]!.toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, "");

    if (head === "git") {
        let idx = 1;
        while (idx < toks.length && toks[idx] === "-C") {
            if (!toks[idx + 1]) return false;
            idx += 2;
        }
        const sub = toks[idx]?.toLowerCase();
        if (!sub) return false;
        if (GIT_READONLY_SUBCMDS.has(sub)) {
            return !toks.slice(idx + 1).includes("-o");
        }
        const rest = toks.slice(idx + 1);
        if (sub === "remote") {
            return rest.length === 0 || (rest.length === 1 && (rest[0] === "-v" || rest[0] === "--verbose"));
        }
        if (sub === "branch") {
            return rest.every((arg) => GIT_BRANCH_ALLOWED_FLAGS.has(arg));
        }
        if (sub === "tag") {
            if (rest.length === 0) return true;
            if (rest[0] !== "-l" && rest[0] !== "--list") return false;
            return !rest.some((arg) => arg === "-d" || arg === "-a" || arg === "-f" || arg === "-s");
        }
        return false;
    }

    if (DIR_SEARCH_TOOLS.has(head)) {
        if (head === "find") {
            return !toks.slice(1).some((t) => /^-(?:delete|exec|execdir|ok|okdir|fprint.*|fprintf|fls)$/i.test(t));
        }
        if (head === "rg" || head === "grep" || head === "fd") {
            return !toks.slice(1).some((t) => t === "-x" || t === "-X" || t === "--exec" || t === "--exec-batch" || t.startsWith("--exec="));
        }
        return true;
    }

    if (head === "npm") {
        let idx = 1;
        if (toks[idx] === "--prefix") {
            if (!toks[idx + 1]) return false;
            idx += 2;
        } else if (toks[idx]?.startsWith("--prefix=")) {
            idx += 1;
        }
        const sub = toks[idx]?.toLowerCase();
        if (sub === "test") return true;
        if (sub === "run" && toks[idx + 1]) {
            const script = toks[idx + 1]!;
            return (
                script === "test" ||
                script === "typecheck" ||
                script === "lint" ||
                script === "build" ||
                script.startsWith("check:")
            );
        }
        return false;
    }

    if (head === "npx" && toks[1]?.toLowerCase() === "tsc") {
        return !toks.slice(2).some((t) => t === "-w" || t === "--watch");
    }

    if (head === "tsc") {
        return !toks.slice(1).some((t) => t === "-w" || t === "--watch");
    }

    if (head === "cargo") {
        const sub = toks[1]?.toLowerCase();
        return sub === "test" || sub === "check" || sub === "clippy";
    }

    if (head === "pytest") {
        return !toks.slice(1).some((t) => t === "-w" || t === "--watch" || t === "--looponfail");
    }

    if (head === "go") {
        const sub = toks[1]?.toLowerCase();
        return sub === "test" || sub === "vet";
    }

    if (head === "vitest") {
        const rest = toks.slice(1);
        return (rest.includes("run") || rest.includes("--run")) && !rest.some((t) => t === "-w" || t === "--watch" || t === "-u");
    }

    if (head === "jest") {
        return !toks.slice(1).some((t) => t === "-w" || t === "--watch" || t === "--watchAll" || t === "-u");
    }

    if (head === "node") {
        const rest = toks.slice(1);
        return (
            rest.includes("--test") &&
            !rest.some((t) => t === "-e" || t === "--eval" || t === "-p" || t === "--print" || t === "-w" || t === "--watch")
        );
    }

    return false;
}

function canonicalizeCommandOptionValue(value: unknown, seen = new Set<object>()): string | undefined {
    if (value === null) return "null";
    if (typeof value === "boolean") return value ? "true" : "false";
    if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : undefined;
    if (typeof value === "string") return JSON.stringify(value);
    if (Array.isArray(value)) {
        if (seen.has(value)) return undefined;
        seen.add(value);
        const items: string[] = [];
        for (const el of value) {
            if (el === undefined) {
                items.push("null");
                continue;
            }
            const itemStr = canonicalizeCommandOptionValue(el, seen);
            if (itemStr === undefined) {
                seen.delete(value);
                return undefined;
            }
            items.push(itemStr);
        }
        seen.delete(value);
        return `[${items.join(",")}]`;
    }
    if (isPlainRecord(value)) {
        if (seen.has(value)) return undefined;
        seen.add(value);
        const parts: string[] = [];
        for (const k of Object.keys(value).sort()) {
            const v = value[k];
            if (v === undefined) continue;
            const valStr = canonicalizeCommandOptionValue(v, seen);
            if (valStr === undefined) {
                seen.delete(value);
                return undefined;
            }
            parts.push(`${JSON.stringify(k)}:${valStr}`);
        }
        seen.delete(value);
        return `{${parts.join(",")}}`;
    }
    return undefined;
}

function extractCommandSpec(call: ExtractedCall): { key: string; displayCmd: string } | undefined {
    if (!isShellCommandTool(call.toolName)) return undefined;
    if (call.args.IsDaemon === true || call.args.isDaemon === true) return undefined;
    if (call.args.login !== undefined && typeof call.args.login !== "boolean") return undefined;
    if (call.args.stdin !== undefined && typeof call.args.stdin !== "string") return undefined;
    const rawCmd = firstNonEmptyStringField(call.args, CMD_ARG_KEYS);
    if (!rawCmd || /[\r\n]/.test(rawCmd)) return undefined;
    if (/[`]|(?:\$\(|<\(|>\()/.test(rawCmd)) return undefined;

    const baseCwd = firstNonEmptyStringField(call.args, CWD_ARG_KEYS) ?? "";
    const shellVal = typeof call.args.shell === "string" ? call.args.shell.trim().toLowerCase() : "";
    const loginVal = call.args.login === true ? "1" : "0";
    const stdinVal = typeof call.args.stdin === "string" ? call.args.stdin : "";

    let optionsKey = "";
    if (call.args.options !== undefined && call.args.options !== null) {
        if (!isPlainRecord(call.args.options)) return undefined;
        const serialized = canonicalizeCommandOptionValue(call.args.options);
        if (serialized === undefined) return undefined;
        optionsKey = serialized === "{}" ? "" : serialized;
    }

    let effectiveCwd: string;
    let restCmd: string;
    const cdMatch = /^(?:cd(?:\s+\/d)?|Set-Location(?:\s+-Path)?)\s+(?:"([^"]+)"|'([^']+)'|([^\s&;|><]+))\s*&&\s*(.+)$/i.exec(rawCmd);
    if (cdMatch) {
        const cdTarget = (cdMatch[1] ?? cdMatch[2] ?? cdMatch[3] ?? "").trim();
        if (!cdTarget) return undefined;
        effectiveCwd = resolveEffectiveCwd(baseCwd, cdTarget);
        restCmd = cdMatch[4]!.trim();
    } else {
        effectiveCwd = resolveEffectiveCwd(baseCwd);
        restCmd = rawCmd;
    }

    const toks = tokenizeShellWords(restCmd);
    if (!toks || !isAllowedIdempotentTokens(toks)) return undefined;

    const keyCmd = toks.map((t) => JSON.stringify(t)).join(" ");
    const normalizedCmd = restCmd.replace(/\s+/g, " ").trim();
    const displayCmd = normalizedCmd.length <= 80 ? normalizedCmd : normalizedCmd.slice(0, 77) + "...";
    return {
        key: `${toolBasename(call.toolName)}\0${shellVal}\0${loginVal}\0${effectiveCwd}\0${keyCmd}\0${stdinVal}\0${optionsKey}`,
        displayCmd,
    };
}

function buildCrossFoldDedupReadStub(displayPath: string, blockId: string, chars: number): string {
    return `[acp-pruned: unchanged cross-fold re-read of ${displayPath} (${chars} chars) — already covered by folded block ${blockId}; use search_context/decompress({ blockId: "${blockId}" }) or a targeted line slice if needed]`;
}

function buildErrorInputFieldStub(key: string, len: number, toolName: string): string {
    return `[acp-pruned: oversized input field "${key}" (${len} chars) of failed ${toolName} call; error result preserved]`;
}

function buildAgedMediaStub(mimeType: string, bytes: number, ref: string): string {
    const kb = Math.max(1, Math.round(bytes / 1024));
    return `[acp-pruned: aged image (${mimeType}, ~${kb} KB) shed at batch boundary — restore via decompress({ imageRef: "${ref}" })]`;
}

function collectMediaInfos(m: BiliMessage): Array<{ mimeType: string; base64: string; bytes: number }> {
    const out: Array<{ mimeType: string; base64: string; bytes: number }> = [];
    if (Array.isArray(m.rawGoogleParts)) {
        for (const raw of m.rawGoogleParts) {
            if (!isPlainRecord(raw)) continue;
            const topImg = extractGoogleInlineImage(raw);
            if (topImg) {
                out.push({
                    mimeType: topImg.mimeType,
                    base64: topImg.data,
                    bytes: b64DecodedBytes(topImg.data),
                });
            }
            const fr = raw.functionResponse;
            if (isPlainRecord(fr) && Array.isArray(fr.parts)) {
                for (const sub of fr.parts) {
                    if (!isPlainRecord(sub)) continue;
                    const subImg = extractGoogleInlineImage(sub);
                    if (subImg) {
                        out.push({
                            mimeType: subImg.mimeType,
                            base64: subImg.data,
                            bytes: b64DecodedBytes(subImg.data),
                        });
                    }
                }
            }
        }
        if (out.length > 0) return out;
    }

    if (typeof m.imageBase64 === "string" && m.imageBase64.length > 0) {
        const mimeType = m.imageMediaType ?? "image/png";
        if (mimeType.toLowerCase().startsWith("image/")) {
            out.push({
                mimeType,
                base64: m.imageBase64,
                bytes: b64DecodedBytes(m.imageBase64),
            });
        }
    }
    return out;
}

const RETRIEVE_EXPORT_FILE_RE = /(?:^|\/)retrieve\/text\/[^/]+\/(m\d{5,})\.txt$/i;

function extractRetrieveExportRef(
    toolName: string | undefined,
    callArgsText: string | undefined,
): { ref: string; path: string } | undefined {
    if (!toolName || !READ_FILE_TOOL_BASENAMES.has(toolBasename(toolName))) return undefined;
    if (!callArgsText) return undefined;
    const args = tryParseJsonObject(callArgsText);
    if (!args) return undefined;
    const pathInfo = extractPathArg(args);
    if (!pathInfo) return undefined;
    const match = RETRIEVE_EXPORT_FILE_RE.exec(pathInfo.normPath);
    if (!match?.[1]) return undefined;
    return { ref: match[1].toLowerCase(), path: pathInfo.rawPath };
}

function buildRetrieveExportPruneCandidate(params: {
    msg: BiliMessage;
    messageIndex: number;
    turnAge: number;
    text: string;
    exportRef: { ref: string; path: string };
    countTokens: TokenCountFn;
}): BatchPruneCandidate | undefined {
    const tokens = params.countTokens(params.text);
    const stubText = `[acp-pruned: file read of exported CCR payload #${params.exportRef.ref} (${params.exportRef.path}) — read that exported file directly if needed]`;
    const stubTokens = params.countTokens(stubText);
    const savedTokens = Math.max(0, tokens - stubTokens);
    const minNetSavings = Math.max(Math.min(150, Math.round(tokens * 0.5)), Math.round(tokens * 0.35));
    if (savedTokens <= 0 || savedTokens < minNetSavings) return undefined;
    return {
        messageId: params.msg.id,
        messageIndex: params.messageIndex,
        kind: "emergency-snip",
        turnAge: params.turnAge,
        savedTokens,
        entry: {
            kind: "emergency-snip",
            stubText,
            savedTokens,
        },
    };
}

function buildArchivedToolFoldCandidate(params: {
    msg: BiliMessage;
    messageIndex: number;
    turnAge: number;
    text: string;
    toolName?: string;
    callArgsText?: string;
    ref: string;
    strategyKind: "idle-tool-fold" | "emergency-snip" | "purge-error-output";
    retrieveToolName: string;
    ccrPreview?: CcrPreviewHints;
    countTokens: TokenCountFn;
}): BatchPruneCandidate | undefined {
    const tokens = params.countTokens(params.text);
    const kind = classifyKind(params.toolName);
    const maxHeadChars = params.ccrPreview?.maxHeadChars ?? 96;
    const head = normalizeHead(params.text, maxHeadChars);
    const command = extractCommand(params.callArgsText, maxHeadChars);
    const structured = buildStructuredPreview(params.text, {
        toolName: params.toolName,
        kind,
        maxChars: params.ccrPreview?.maxPreviewChars,
        maxLines: params.ccrPreview?.maxPreviewLines,
    });
    const stubText = buildStoredPlaceholder({
        ref: params.ref,
        kind,
        tokens,
        head,
        command,
        lines: structured.totalLines,
        preview: structured.preview,
        previewTier: structured.tier,
        retrieveToolName: params.retrieveToolName,
    });
    const stubTokens = params.countTokens(stubText);
    const savedTokens = Math.max(0, tokens - stubTokens);
    const minNetSavings = Math.max(Math.min(150, Math.round(tokens * 0.5)), Math.round(tokens * 0.35));
    if (savedTokens <= 0 || savedTokens < minNetSavings) return undefined;
    const storeSpec: StoreSpec = {
        ref: params.ref,
        rawId: params.msg.id,
        text: params.text,
        kind,
        toolName: params.toolName,
        tokens,
        head,
        command,
        lines: structured.totalLines || countLinesFast(params.text),
        preview: structured.preview,
        previewTier: structured.tier,
        reprojectExcluded: true,
    };
    return {
        messageId: params.msg.id,
        messageIndex: params.messageIndex,
        kind: params.strategyKind,
        turnAge: params.turnAge,
        savedTokens,
        entry: {
            kind: params.strategyKind,
            stubText,
            savedTokens,
        },
        storeSpec,
    };
}

function isGooglePureTextFrPart(sub: unknown): boolean {
    if (!isPlainRecord(sub)) return false;
    return (
        typeof sub.text === "string" &&
        sub.inlineData == null &&
        sub.inline_data == null &&
        sub.fileData == null &&
        sub.file_data == null
    );
}

function extractGoogleFrTextParts(msg: BiliMessage): string[] {
    if (!Array.isArray(msg.rawGoogleParts)) return [];
    const out: string[] = [];
    for (const raw of msg.rawGoogleParts) {
        if (!isPlainRecord(raw) || !isPlainRecord(raw.functionResponse)) continue;
        const parts = raw.functionResponse.parts;
        if (!Array.isArray(parts)) continue;
        for (const sub of parts) {
            if (isGooglePureTextFrPart(sub) && typeof sub.text === "string" && sub.text.length > 0) {
                out.push(sub.text);
            }
        }
    }
    return out;
}

function stripPureTextFrParts(parts: unknown): { parts: unknown[] | undefined; changed: boolean } {
    if (!Array.isArray(parts) || parts.length === 0) {
        return { parts: Array.isArray(parts) ? parts : undefined, changed: false };
    }
    const kept = parts.filter((sub) => !isGooglePureTextFrPart(sub));
    if (kept.length === parts.length) {
        return { parts, changed: false };
    }
    return { parts: kept.length > 0 ? kept : undefined, changed: true };
}

function combineToolArchiveText(text: string, frTexts: readonly string[]): string {
    if (frTexts.length === 0) return text;
    return text.length > 0 ? `${text}\n\n${frTexts.join("\n\n")}` : frTexts.join("\n\n");
}

function isArchivableToolResultText(text: string): boolean {
    if (text.length === 0) return false;
    if (text.startsWith("[acp-pruned:")) return false;
    if (text.startsWith(ABSORBED_SUMMARY_PREFIX)) return false;
    if (isStoredPlaceholderText(text)) return false;
    return true;
}

function isValidArchiveRef(ref: string | undefined): ref is string {
    return typeof ref === "string" && ref.length > 0 && ref !== BLOCKED_REF;
}

function isHardExcludedFromCcrArchive(
    toolName: string | undefined,
    retrieveToolName: string,
): boolean {
    if (!toolName) return false;
    return (
        ACP_TOOL_NAMES.has(toolName) ||
        BLOCK_OP_TOOL_NAMES.has(toolName) ||
        toolName === retrieveToolName
    );
}

function isSoftExcludedFromCcrArchive(
    toolName: string | undefined,
    excludeTools?: readonly string[],
): boolean {
    if (!toolName || !excludeTools || excludeTools.length === 0) return false;
    for (const pattern of excludeTools) {
        if (matchToolPattern(toolName, pattern)) return true;
    }
    return false;
}

function isExcludedFromCcrArchive(
    toolName: string | undefined,
    retrieveToolName: string,
    excludeTools?: readonly string[],
): boolean {
    return (
        isHardExcludedFromCcrArchive(toolName, retrieveToolName) ||
        isSoftExcludedFromCcrArchive(toolName, excludeTools)
    );
}

function collectProtectedCcrResultIndices(
    messages: readonly BiliMessage[],
    protectedTools?: readonly string[],
    protectedLatestTools?: readonly string[],
): Set<number> {
    const protectedIndices = new Set<number>();
    const hasProtected = Array.isArray(protectedTools) && protectedTools.length > 0;
    const hasLatest = Array.isArray(protectedLatestTools) && protectedLatestTools.length > 0;
    if (!hasProtected && !hasLatest) return protectedIndices;

    if (hasProtected) {
        for (let i = 0; i < messages.length; i++) {
            const m = messages[i]!;
            if (m.role !== "tool" && m.contentType !== "tool-result") continue;
            const toolName = effectiveToolResultName(m);
            if (toolName && protectedTools.some((pattern) => matchToolPattern(toolName, pattern))) {
                protectedIndices.add(i);
            }
        }
    }

    if (hasLatest) {
        const latest = collectLatestProtected(messages as CoreMessage[], {
            protectedLatestTools: [...protectedLatestTools],
        });
        for (let i = 0; i < messages.length; i++) {
            const m = messages[i]!;
            if (m.role !== "tool" && m.contentType !== "tool-result") continue;
            if (isMessageLatestProtected(m, latest)) {
                protectedIndices.add(i);
                continue;
            }
            const callId = effectiveToolResultCallId(m);
            if (callId && latest.callIds.has(callId)) {
                protectedIndices.add(i);
            }
        }
        // Defensive fallback for plain patterns when the paired tool-call is missing
        // (already folded into an earlier block or synthesized without a matching callId).
        for (const pattern of protectedLatestTools) {
            if (pattern.includes("/")) continue;
            for (let i = messages.length - 1; i >= 0; i--) {
                const m = messages[i]!;
                if (m.role !== "tool" && m.contentType !== "tool-result") continue;
                const toolName = effectiveToolResultName(m);
                if (toolName && matchToolPattern(toolName, pattern)) {
                    protectedIndices.add(i);
                    break;
                }
            }
        }
    }

    return protectedIndices;
}

function buildCallArgsByCallId(calls: readonly ExtractedCall[]): Map<string, string> {
    const map = new Map<string, string>();
    for (const call of calls) {
        if (!call.callId) continue;
        try {
            map.set(call.callId, JSON.stringify(call.args));
        } catch {
            // ignore non-serializable args
        }
    }
    return map;
}

/**
 * Zero-LLM candidate scanner across deterministic pruning strategies:
 * 1. `dedup-read`: superseded file reads
 * 2. `purge-error-input`: oversized input fields of stale failed tool calls
 * 3. `shed-old-media`: aged inline images with verified `recoverableRefs` handles
 * 4. `idle-tool-fold` (when `includeIdleToolFold` is true): lossless CCR archive of aged tool results
 */
function scanBatchPruneCandidates(
    messages: readonly BiliMessage[],
    opts: ScanBatchPruneOptions = {},
): BatchPruneCandidate[] {
    const cfg = resolveBatchPruneConfig(opts.config);
    const countTokens = opts.countTokens ?? defaultCountTokens;
    const estimateImageTokens = opts.estimateImageTokens ?? defaultEstimateImageTokens;
    const committedIds = opts.committedIds;
    const protectedStartIndex = Math.max(0, messages.length - cfg.preserveRecentMessages);
    const turnAges = computeMessageTurnAges(messages);

    const candidates: BatchPruneCandidate[] = [];
    const claimedMessageIds = new Set<string>();

    const isEligibleTarget = (idx: number, m: BiliMessage): boolean => {
        if (idx >= protectedStartIndex) return false;
        if (!m.id || isSyntheticAcpMessage(m)) return false;
        if (committedIds?.has(m.id)) return false;
        if (claimedMessageIds.has(m.id)) return false;
        return true;
    };

    const { calls, resultByCall } = pairToolCallsAndResults(messages);

    // Strategy 1: dedup-read (newer subsuming read OR newer non-error full-file overwrite)
    if (cfg.dedupReads) {
        interface ReadOccurrence {
            pathKey: string;
            displayPath: string;
            range: LineRange;
            result: ToolResultInfo;
            isOutlineOnly: boolean;
        }
        const readsByPath = new Map<string, ReadOccurrence[]>();
        const latestFullWriteIdxByPath = new Map<string, number>();
        const mutationIndicesByPath = new Map<string, number[]>();
        const recordMutation = (normPath: string, idx: number): void => {
            const key = pathCompareKey(normPath);
            const list = mutationIndicesByPath.get(key);
            if (list) list.push(idx);
            else mutationIndicesByPath.set(key, [idx]);
        };
        const resolveWithCwd = (raw: string, baseCwd: string): string =>
            baseCwd ? resolveEffectiveCwd(baseCwd, raw) : normalizeFilePath(raw);

        for (const call of calls) {
            const base = toolBasename(call.toolName);
            if (READ_FILE_TOOL_BASENAMES.has(base)) {
                const result = resultByCall.get(call);
                if (!result || result.isError) continue;
                // A previously pruned stub, absorbed summary, or CCR stored placeholder carries no verbatim file content and must not supersede or be pruned as a duplicate read.
                if (
                    committedIds?.has(result.message.id) ||
                    result.text.startsWith("[acp-pruned:") ||
                    result.text.startsWith(ABSORBED_SUMMARY_PREFIX) ||
                    isStoredPlaceholderText(result.text)
                ) continue;
                const pathInfo = extractPathArg(call.args);
                if (!pathInfo) continue;
                const range = extractLineRange(call.args);
                const pathKey = pathCompareKey(pathInfo.normPath);
                const list = readsByPath.get(pathKey);
                const occ: ReadOccurrence = {
                    pathKey,
                    displayPath: pathInfo.normPath,
                    range,
                    result,
                    isOutlineOnly: base === "view_file_outline" || base === "view_code_item",
                };
                if (list) list.push(occ);
                else readsByPath.set(pathKey, [occ]);
                continue;
            }

            if (isAntigravityMutationTool(call.toolName)) {
                const isDryRun = call.args.dry_run === true || call.args.dryRun === true;
                const writeRes = resultByCall.get(call);
                const applyNoEffect =
                    isApplyEditsTool(call.toolName) &&
                    writeRes !== undefined &&
                    /\[effects:\s*(?:rolled_back|none|failed)\]/i.test(writeRes.text);
                if (!isDryRun && !applyNoEffect) {
                    const mutIdx = writeRes?.messageIndex ?? call.messageIndex;
                    for (const mp of extractAntigravityMutationPaths(call.args, resolveWithCwd)) {
                        recordMutation(mp, mutIdx);
                    }
                }
            }

            if (isFullWriteTool(call.toolName)) {
                if (call.args.Append === true || call.args.append === true) continue;
                if (call.args.Overwrite === false || call.args.overwrite === false) continue;
                if (!hasNonEmptyStringField(call.args, CONTENT_ARG_KEYS)) continue;
                const pathInfo = extractPathArg(call.args);
                if (!pathInfo) continue;
                const writeRes = resultByCall.get(call);
                if (!writeRes || writeRes.isError) continue;
                const key = pathCompareKey(pathInfo.normPath);
                const prev = latestFullWriteIdxByPath.get(key) ?? -1;
                if (writeRes.messageIndex > prev) {
                    latestFullWriteIdxByPath.set(key, writeRes.messageIndex);
                }
                continue;
            }

            if (isApplyEditsTool(call.toolName) && Array.isArray(call.args.edits)) {
                if (call.args.dry_run === true || call.args.dryRun === true) continue;
                if (call.args.best_effort === true || call.args.bestEffort === true) continue;
                const writeRes = resultByCall.get(call);
                if (!writeRes || writeRes.isError) continue;
                if (/\[effects:\s*(?:rolled_back|none|failed)\]/i.test(writeRes.text)) continue;
                const baseCwd = firstNonEmptyStringField(call.args, CWD_ARG_KEYS) ?? "";
                for (const item of call.args.edits) {
                    if (!isPlainRecord(item)) continue;
                    if (typeof item.create !== "string" || item.create.length === 0 || item.overwrite !== true) {
                        continue;
                    }
                    if (typeof item.rename_to === "string" && item.rename_to.trim().length > 0) {
                        continue;
                    }
                    const pathInfo = extractPathArg(item);
                    if (!pathInfo) continue;
                    const normPath = baseCwd ? resolveEffectiveCwd(baseCwd, pathInfo.rawPath) : pathInfo.normPath;
                    const key = pathCompareKey(normPath);
                    const prev = latestFullWriteIdxByPath.get(key) ?? -1;
                    if (writeRes.messageIndex > prev) {
                        latestFullWriteIdxByPath.set(key, writeRes.messageIndex);
                    }
                }
            }
        }

        for (const indices of mutationIndicesByPath.values()) {
            if (indices.length > 1) indices.sort((a, b) => a - b);
        }
        const hasMutationBetween = (indices: readonly number[] | undefined, afterIdx: number, beforeIdx: number): boolean => {
            if (!indices || indices.length === 0) return false;
            for (const idx of indices) {
                if (idx > afterIdx && idx < beforeIdx) return true;
                if (idx >= beforeIdx) break;
            }
            return false;
        };

        for (const [pathKey, list] of readsByPath.entries()) {
            list.sort((a, b) => a.result.messageIndex - b.result.messageIndex);
            const mutIndices = mutationIndicesByPath.get(pathKey);
            for (let i = 0; i < list.length; i++) {
                const older = list[i]!;
                const msg = older.result.message;
                if (!isEligibleTarget(older.result.messageIndex, msg)) continue;
                // Images are governed solely by shed-old-media + recoverableRefs.
                if (messageCarriesInlineImage(msg)) continue;
                if (older.result.text.length < DEDUP_READ_MIN_CHARS) continue;

                let supersededBy: "read" | "overwrite" | null = null;
                for (let j = i + 1; j < list.length; j++) {
                    const later = list[j]!;
                    if (hasMutationBetween(mutIndices, older.result.messageIndex, later.result.messageIndex)) {
                        break;
                    }
                    if (!older.isOutlineOnly && later.isOutlineOnly) continue;
                    if (rangeSubsumes(later.range, older.range, later.result.text)) {
                        supersededBy = "read";
                        break;
                    }
                }
                if (!supersededBy) {
                    const writeIdx = latestFullWriteIdxByPath.get(older.pathKey);
                    if (writeIdx !== undefined && writeIdx > older.result.messageIndex) {
                        supersededBy = "overwrite";
                    }
                }
                if (!supersededBy) continue;

                const stub =
                    supersededBy === "overwrite"
                        ? buildFullOverwriteReadStub(older.displayPath, older.range.label, older.result.text.length)
                        : buildDedupReadStub(older.displayPath, older.range.label, older.result.text.length);
                const savedTokens = Math.max(0, countTokens(older.result.text) - countTokens(stub));
                if (savedTokens <= 0) continue;

                claimedMessageIds.add(msg.id);
                candidates.push({
                    messageId: msg.id,
                    messageIndex: older.result.messageIndex,
                    kind: "dedup-read",
                    turnAge: turnAges[older.result.messageIndex]!,
                    savedTokens,
                    entry: {
                        kind: "dedup-read",
                        stubText: stub,
                        savedTokens,
                    },
                });
            }
        }

        if (opts.crossFoldRereads && opts.crossFoldRereads.size > 0) {
            for (let idx = 0; idx < protectedStartIndex; idx++) {
                const msg = messages[idx]!;
                if (!isEligibleTarget(idx, msg)) continue;
                if (messageCarriesInlineImage(msg)) continue;
                const target = opts.crossFoldRereads.get(msg.id);
                if (!target) continue;
                const text = combineToolArchiveText(readMessageText(msg), extractGoogleFrTextParts(msg));
                if (
                    text.length < DEDUP_READ_MIN_CHARS ||
                    text.startsWith("[acp-pruned:") ||
                    text.startsWith(ABSORBED_SUMMARY_PREFIX) ||
                    isStoredPlaceholderText(text)
                ) {
                    continue;
                }
                const stub = buildCrossFoldDedupReadStub(target.displayPath, target.blockId, text.length);
                const savedTokens = Math.max(0, countTokens(text) - countTokens(stub));
                if (savedTokens <= 0) continue;

                claimedMessageIds.add(msg.id);
                candidates.push({
                    messageId: msg.id,
                    messageIndex: idx,
                    kind: "dedup-read",
                    turnAge: turnAges[idx]!,
                    savedTokens,
                    entry: {
                        kind: "dedup-read",
                        stubText: stub,
                        savedTokens,
                    },
                });
            }
        }
    }

    // Strategy 1b: dedup-command (conservative allowlisted read-only / check commands)
    if (cfg.dedupCommands) {
        interface CommandOccurrence {
            call: ExtractedCall;
            displayCmd: string;
            result: ToolResultInfo;
        }
        const commandsByKey = new Map<string, CommandOccurrence[]>();
        const toolNameForRetrieve = opts.retrieveToolName ?? RETRIEVE_TOOL_NAME;

        for (const call of calls) {
            const spec = extractCommandSpec(call);
            if (!spec) continue;
            const result = resultByCall.get(call);
            if (!result || result.isError) continue;
            if (
                committedIds?.has(result.message.id) ||
                result.text.startsWith("[acp-pruned:") ||
                result.text.startsWith(ABSORBED_SUMMARY_PREFIX) ||
                isStoredPlaceholderText(result.text)
            ) {
                continue;
            }
            if (isIncompleteAsyncCommandResult(result.text)) continue;
            const list = commandsByKey.get(spec.key);
            const occ: CommandOccurrence = { call, displayCmd: spec.displayCmd, result };
            if (list) list.push(occ);
            else commandsByKey.set(spec.key, [occ]);
        }

        for (const list of commandsByKey.values()) {
            if (list.length < 2) continue;
            list.sort((a, b) => a.result.messageIndex - b.result.messageIndex);
            for (let i = 0; i < list.length - 1; i++) {
                const older = list[i]!;
                const msg = older.result.message;
                if (!isEligibleTarget(older.result.messageIndex, msg)) continue;
                if (messageCarriesInlineImage(msg)) continue;
                if (older.result.text.length < DEDUP_COMMAND_MIN_CHARS) continue;

                const canArchive =
                    opts.allowCcrArchive !== false &&
                    opts.contentStore !== undefined &&
                    isValidArchiveRef(opts.refByRawId?.[msg.id]) &&
                    !isExcludedFromCcrArchive(older.call.toolName, toolNameForRetrieve, opts.excludeTools);
                const ref = canArchive ? opts.refByRawId![msg.id]! : undefined;
                const stub = buildDedupCommandStub(
                    older.displayCmd,
                    older.result.text.length,
                    ref ? { ref, retrieveToolName: toolNameForRetrieve } : undefined,
                );
                const tokens = countTokens(older.result.text);
                const stubTokens = countTokens(stub);
                const savedTokens = Math.max(0, tokens - stubTokens);
                if (savedTokens <= 0) continue;

                let storeSpec: StoreSpec | undefined;
                if (ref) {
                    const maxHeadChars = opts.ccrPreview?.maxHeadChars ?? 96;
                    const head = normalizeHead(older.result.text, maxHeadChars);
                    const structured = buildStructuredPreview(older.result.text, {
                        toolName: older.call.toolName,
                        kind: "shell output",
                        maxChars: opts.ccrPreview?.maxPreviewChars,
                        maxLines: opts.ccrPreview?.maxPreviewLines,
                    });
                    storeSpec = {
                        ref,
                        rawId: msg.id,
                        text: older.result.text,
                        kind: "shell output",
                        toolName: older.call.toolName,
                        tokens,
                        head,
                        command: older.displayCmd,
                        dedupCommand: true,
                        lines: structured.totalLines || countLinesFast(older.result.text),
                        preview: structured.preview,
                        previewTier: structured.tier,
                    };
                }

                claimedMessageIds.add(msg.id);
                candidates.push({
                    messageId: msg.id,
                    messageIndex: older.result.messageIndex,
                    kind: "dedup-command",
                    turnAge: turnAges[older.result.messageIndex]!,
                    savedTokens,
                    entry: {
                        kind: "dedup-command",
                        stubText: stub,
                        savedTokens,
                    },
                    ...(storeSpec ? { storeSpec } : {}),
                });
            }
        }
    }

    // Strategy 2: purge-error-input
    if (cfg.purgeErrorInputs) {
        const callsByMsgIdx = new Map<number, ExtractedCall[]>();
        for (const call of calls) {
            const arr = callsByMsgIdx.get(call.messageIndex);
            if (arr) arr.push(call);
            else callsByMsgIdx.set(call.messageIndex, [call]);
        }

        for (const [msgIdx, msgCalls] of callsByMsgIdx.entries()) {
            const msg = messages[msgIdx]!;
            if (!isEligibleTarget(msgIdx, msg)) continue;
            const age = turnAges[msgIdx]!;
            if (age < cfg.errorMinAgeTurns) continue;

            let totalSavedTokens = 0;
            const googleCallPatches: Record<string, Record<string, string>> = {};
            const toolCallPatches: Record<string, Record<string, string>> = {};
            let coreFieldPatches: Record<string, string> | undefined;
            let replacementText: string | undefined;

            for (const call of msgCalls) {
                const result = resultByCall.get(call);
                if (!result || !result.isError) continue;

                const fieldPatches: Record<string, string> = {};
                const nextArgs: PlainRecord = { ...call.args };
                let callSavedTokens = 0;

                for (const key of Object.keys(call.args).sort()) {
                    if (PROTECTED_PATH_KEYS_LOWER.has(key.toLowerCase())) continue;
                    const val = call.args[key];
                    if (typeof val !== "string" || val.length < cfg.errorInputMinChars) continue;
                    const stub = buildErrorInputFieldStub(key, val.length, call.toolName);
                    if (stub.length >= val.length) continue;
                    const delta = Math.max(0, countTokens(val) - countTokens(stub));
                    if (delta <= 0) continue;
                    fieldPatches[key] = stub;
                    nextArgs[key] = stub;
                    callSavedTokens += delta;
                }

                if (callSavedTokens <= 0) continue;
                totalSavedTokens += callSavedTokens;

                if (call.source === "google-part") {
                    googleCallPatches[String(call.subIndex)] = fieldPatches;
                    if (msgCalls.length === 1 && msg.contentType === "tool-call") {
                        replacementText = JSON.stringify(nextArgs);
                    }
                } else if (call.source === "tool-calls-array") {
                    toolCallPatches[String(call.subIndex)] = fieldPatches;
                } else {
                    coreFieldPatches = fieldPatches;
                    replacementText = JSON.stringify(nextArgs);
                }
            }

            if (totalSavedTokens <= 0) continue;

            claimedMessageIds.add(msg.id);
            candidates.push({
                messageId: msg.id,
                messageIndex: msgIdx,
                kind: "purge-error-input",
                turnAge: age,
                savedTokens: totalSavedTokens,
                entry: {
                    kind: "purge-error-input",
                    ...(coreFieldPatches ? { argFieldPatches: coreFieldPatches } : {}),
                    ...(Object.keys(googleCallPatches).length > 0 ? { googleCallPatches } : {}),
                    ...(Object.keys(toolCallPatches).length > 0 ? { toolCallPatches } : {}),
                    ...(replacementText !== undefined ? { replacementText } : {}),
                    savedTokens: totalSavedTokens,
                },
            });
        }
    }

    // Strategy 2b: purge-error-output (Wave 4.1 free-window lossless CCR archiving of aged oversized failed tool outputs)
    if (
        opts.includeErrorOutputs === true &&
        cfg.purgeErrorInputs &&
        opts.allowCcrArchive !== false &&
        opts.contentStore &&
        opts.refByRawId
    ) {
        const protectedCcrResultIdx = collectProtectedCcrResultIndices(
            messages,
            opts.protectedTools,
            opts.protectedLatestTools,
        );
        const callArgsById = buildCallArgsByCallId(calls);
        const toolNameForRetrieve = opts.retrieveToolName ?? RETRIEVE_TOOL_NAME;
        for (let i = 0; i < protectedStartIndex; i++) {
            if (protectedCcrResultIdx.has(i)) continue;
            const msg = messages[i]!;
            if (msg.role !== "tool" && msg.contentType !== "tool-result") continue;
            if (!isEligibleTarget(i, msg)) continue;
            if (turnAges[i]! < cfg.errorMinAgeTurns) continue;
            if (messageCarriesInlineImage(msg)) continue;
            const toolName = effectiveToolResultName(msg);
            if (isExcludedFromCcrArchive(toolName, toolNameForRetrieve, opts.excludeTools)) continue;
            const text = readMessageText(msg);
            const frTexts = extractGoogleFrTextParts(msg);
            if (text.length > 0 ? !isArchivableToolResultText(text) : frTexts.length === 0) continue;
            const archiveText = combineToolArchiveText(text, frTexts);
            if (!isToolResultError(msg, archiveText, toolName)) continue;
            if (archiveText.length < cfg.errorInputMinChars) continue;
            const ref = opts.refByRawId[msg.id];
            if (!isValidArchiveRef(ref)) continue;
            const callId = effectiveToolResultCallId(msg);
            const callArgsText = callId ? callArgsById.get(callId) : undefined;
            if (extractRetrieveExportRef(toolName, callArgsText)) continue;
            const candidate = buildArchivedToolFoldCandidate({
                msg,
                messageIndex: i,
                turnAge: turnAges[i]!,
                text: archiveText,
                toolName,
                callArgsText,
                ref,
                strategyKind: "purge-error-output",
                retrieveToolName: toolNameForRetrieve,
                ccrPreview: opts.ccrPreview,
                countTokens,
            });
            if (!candidate) continue;
            claimedMessageIds.add(msg.id);
            candidates.push(candidate);
        }
    }

    // Strategy 3: shed-old-media (strictly gated on recoverableRefs)
    if (cfg.shedOldMedia && opts.recoverableRefs && opts.refByRawId) {
        for (let i = 0; i < messages.length; i++) {
            const msg = messages[i]!;
            if (!isEligibleTarget(i, msg)) continue;
            const age = turnAges[i]!;
            if (age < cfg.keepRecentMediaTurns) continue;

            const mediaInfos = collectMediaInfos(msg);
            if (mediaInfos.length === 0 || lacksGoogleMediaOwner(msg)) continue;

            const ref = opts.refByRawId[msg.id];
            if (typeof ref !== "string" || ref.length === 0 || !opts.recoverableRefs.has(ref)) {
                // Hard safety redline: never shed unrecoverable media.
                continue;
            }

            const stubs = mediaInfos.map((info, idx) =>
                buildAgedMediaStub(info.mimeType, info.bytes, idx > 0 ? `${ref}[-${idx}]` : ref),
            );
            const stubText = stubs.join("\n");
            const mediaTokens = mediaInfos.reduce((sum, info) => sum + estimateImageTokens(info), 0);
            const stubTokens = countTokens(stubText);
            const savedTokens = Math.max(1, mediaTokens - stubTokens);

            claimedMessageIds.add(msg.id);
            candidates.push({
                messageId: msg.id,
                messageIndex: i,
                kind: "shed-old-media",
                turnAge: age,
                savedTokens,
                entry: {
                    kind: "shed-old-media",
                    toolCallId: effectiveToolResultCallId(msg),
                    stubText,
                    savedTokens,
                },
            });
        }
    }

    // Strategy 4: idle-tool-fold (lossless CCR archiving during cold-cache idle window)
    if (
        opts.includeIdleToolFold === true &&
        opts.allowCcrArchive !== false &&
        opts.contentStore &&
        opts.refByRawId
    ) {
        const toolResultIndices: number[] = [];
        for (let i = 0; i < messages.length; i++) {
            const m = messages[i]!;
            if (m.role === "tool" || m.contentType === "tool-result") {
                toolResultIndices.push(i);
            }
        }
        const protectedToolResultIdx = new Set<number>(
            cfg.idleKeepRecentTools > 0 ? toolResultIndices.slice(-cfg.idleKeepRecentTools) : [],
        );
        const protectedCcrResultIdx = collectProtectedCcrResultIndices(
            messages,
            opts.protectedTools,
            opts.protectedLatestTools,
        );
        const callArgsById = buildCallArgsByCallId(calls);
        const toolNameForRetrieve = opts.retrieveToolName ?? RETRIEVE_TOOL_NAME;

        for (const i of toolResultIndices) {
            if (protectedToolResultIdx.has(i) || protectedCcrResultIdx.has(i)) continue;
            const msg = messages[i]!;
            if (!isEligibleTarget(i, msg)) continue;
            if (messageCarriesInlineImage(msg)) continue;
            const toolName = effectiveToolResultName(msg);
            if (isExcludedFromCcrArchive(toolName, toolNameForRetrieve, opts.excludeTools)) continue;
            const text = readMessageText(msg);
            const frTexts = extractGoogleFrTextParts(msg);
            if (text.length > 0 ? !isArchivableToolResultText(text) : frTexts.length === 0) continue;
            const archiveText = combineToolArchiveText(text, frTexts);
            if (isToolResultError(msg, archiveText, toolName)) continue;
            const tokens = countTokens(archiveText);
            if (tokens < cfg.idleMinToolTokens) continue;
            const ref = opts.refByRawId[msg.id];
            if (!isValidArchiveRef(ref)) continue;

            const callId = effectiveToolResultCallId(msg);
            const callArgsText = callId ? callArgsById.get(callId) : undefined;
            if (extractRetrieveExportRef(toolName, callArgsText)) continue;
            const candidate = buildArchivedToolFoldCandidate({
                msg,
                messageIndex: i,
                turnAge: turnAges[i]!,
                text: archiveText,
                toolName,
                callArgsText,
                ref,
                strategyKind: "idle-tool-fold",
                retrieveToolName: toolNameForRetrieve,
                ccrPreview: opts.ccrPreview,
                countTokens,
            });
            if (!candidate) continue;
            claimedMessageIds.add(msg.id);
            candidates.push(candidate);
        }
    }

    candidates.sort((a, b) => a.messageIndex - b.messageIndex);
    return candidates;
}

function attachMediaStubToFunctionResponse(resp: unknown, stubText: string): PlainRecord {
    if (isPlainRecord(resp)) {
        if (typeof resp.output === "string") {
            return {
                ...resp,
                output: resp.output.length > 0 ? `${resp.output}\n${stubText}` : stubText,
            };
        }
        if (Object.keys(resp).length === 0) {
            return { output: stubText };
        }
        return { ...resp, acp_pruned_media: stubText };
    }
    return { output: stubText };
}

function projectSingleResponseText(resp: PlainRecord): string {
    if (Object.keys(resp).length === 1 && typeof resp.output === "string") {
        return resp.output;
    }
    return JSON.stringify(resp);
}

function applyDedupReadEntry<T extends BiliMessage>(m: T, stubText: string): T {
    const extra: Partial<BiliMessage> = {};
    if (Array.isArray(m.rawGoogleParts)) {
        extra.rawGoogleParts = m.rawGoogleParts.map((raw) => {
            if (!isPlainRecord(raw) || !isPlainRecord(raw.functionResponse)) return raw;
            const fr = raw.functionResponse;
            const stripped = stripPureTextFrParts(fr.parts);
            const nextFr: PlainRecord = {
                ...(fr as PlainRecord),
                response: { output: stubText },
            };
            if (stripped.changed) {
                if (stripped.parts !== undefined) nextFr.parts = stripped.parts;
                else delete nextFr.parts;
            }
            return {
                ...(raw as GooglePart),
                functionResponse: nextFr as NonNullable<GooglePart["functionResponse"]>,
            };
        });
    }
    if (isPlainRecord(m.rawAnthropicBlock) && m.rawAnthropicBlock.type === "tool_result") {
        extra.rawAnthropicBlock = { ...m.rawAnthropicBlock, content: stubText };
    }
    if (
        isPlainRecord(m.rawResponsesItem) &&
        (m.rawResponsesItem.type === "function_call_output" ||
            m.rawResponsesItem.type === "custom_tool_call_output")
    ) {
        extra.rawResponsesItem = { ...m.rawResponsesItem, output: stubText };
    }
    return withUpdatedText(m, stubText, extra);
}

function applyPurgeErrorInputEntry<T extends BiliMessage>(m: T, entry: CommittedPruneEntry): T {
    const extra: Record<string, unknown> = {};

    if (entry.googleCallPatches && Array.isArray(m.rawGoogleParts)) {
        extra.rawGoogleParts = m.rawGoogleParts.map((raw, idx) => {
            const patch = entry.googleCallPatches![String(idx)];
            if (!patch || !isPlainRecord(raw)) return raw;
            // Never alter thought parts or strip thoughtSignature.
            if (raw.thought === true || !isPlainRecord(raw.functionCall)) return raw;
            const fc = raw.functionCall;
            if (!isPlainRecord(fc.args)) return raw;
            const nextArgs: PlainRecord = { ...fc.args };
            for (const [k, stub] of Object.entries(patch)) {
                if (hasOwn(nextArgs, k)) nextArgs[k] = stub;
            }
            return {
                ...(raw as GooglePart),
                functionCall: {
                    ...(fc as NonNullable<GooglePart["functionCall"]>),
                    args: nextArgs,
                },
            };
        });
    }

    const rawToolCalls = (m as unknown as PlainRecord).toolCalls;
    if (entry.toolCallPatches && Array.isArray(rawToolCalls)) {
        extra.toolCalls = rawToolCalls.map((tc, idx) => {
            const patch = entry.toolCallPatches![String(idx)];
            if (!patch || !isPlainRecord(tc)) return tc;
            const fn = isPlainRecord(tc.function) ? tc.function : undefined;
            const rawArgs = tc.args ?? tc.arguments ?? fn?.arguments;
            const parsed = isPlainRecord(rawArgs)
                ? { ...rawArgs }
                : typeof rawArgs === "string"
                  ? tryParseJsonObject(rawArgs)
                  : undefined;
            if (!parsed) return tc;
            for (const [k, stub] of Object.entries(patch)) {
                if (hasOwn(parsed, k)) parsed[k] = stub;
            }
            if (isPlainRecord(tc.args)) {
                return { ...tc, args: parsed };
            }
            if (typeof tc.arguments === "string") {
                return { ...tc, arguments: JSON.stringify(parsed) };
            }
            if (isPlainRecord(tc.arguments)) {
                return { ...tc, arguments: parsed };
            }
            if (fn) {
                return {
                    ...tc,
                    function: {
                        ...fn,
                        arguments: typeof fn.arguments === "string" ? JSON.stringify(parsed) : parsed,
                    },
                };
            }
            return tc;
        });
    }

    let nextText = entry.replacementText;
    if (nextText === undefined && entry.argFieldPatches) {
        const parsed = tryParseJsonObject(readMessageText(m));
        if (parsed) {
            const nextArgs: PlainRecord = { ...parsed };
            for (const [k, stub] of Object.entries(entry.argFieldPatches)) {
                if (hasOwn(nextArgs, k)) nextArgs[k] = stub;
            }
            nextText = JSON.stringify(nextArgs);
        }
    }

    if (nextText !== undefined) {
        return withUpdatedText(m, nextText, extra as Partial<BiliMessage>);
    }
    if (Object.keys(extra).length > 0) {
        return { ...m, ...extra } as T;
    }
    return m;
}

const LEADING_ACP_TAG_RE = /^<acp\b[^>]*>m\d+<\/acp>\r?\n?/;

function applyShedOldMediaEntry<T extends BiliMessage>(m: T, stubText: string, stripped = false): T {
    const existingText = readMessageText(m);
    if (stripped && existingText.includes(stubText)) return m;
    // Preserve any leading <acp> tag stamped by core.processTurn on the commit
    // turn so the commit turn matches subsequent replay turns (where preReplay
    // runs before processTurn and processTurn stamps the tag onto stubText).
    const leadingTagMatch = LEADING_ACP_TAG_RE.exec(existingText);
    const leadingTag = leadingTagMatch
        ? (leadingTagMatch[0].endsWith("\n") ? leadingTagMatch[0] : `${leadingTagMatch[0]}\n`)
        : "";
    const bodyExistingText = leadingTagMatch ? existingText.slice(leadingTagMatch[0].length) : existingText;
    const isCcrPlaceholder = isStoredPlaceholderText(bodyExistingText);
    const stubLines = stubText.split("\n");
    let stubCursor = 0;
    const nextStub = (): string => {
        const line = stubLines[Math.min(stubCursor, stubLines.length - 1)] ?? stubText;
        stubCursor++;
        return line;
    };

    if (Array.isArray(m.rawGoogleParts)) {
        let modifiedFunctionResponse = false;
        let modifiedTopImage = false;
        let lastProjectedFrText: string | undefined;

        const nextParts = m.rawGoogleParts.map((raw) => {
            if (!isPlainRecord(raw)) return raw;

            // Top-level inlineData / inline_data image part
            const topImg = extractGoogleInlineImage(raw);
            if (topImg) {
                modifiedTopImage = true;
                const replacement: GooglePart = { text: nextStub() };
                if (typeof raw.thoughtSignature === "string") {
                    replacement.thoughtSignature = raw.thoughtSignature;
                }
                return replacement;
            }

            // Nested functionResponse.parts[] image part(s)
            const fr = raw.functionResponse;
            if (isPlainRecord(fr)) {
                const keptParts: unknown[] = [];
                const removedStubs: string[] = [];
                for (const sub of Array.isArray(fr.parts) ? fr.parts : []) {
                    if (isPlainRecord(sub) && extractGoogleInlineImage(sub)) {
                        removedStubs.push(nextStub());
                        continue;
                    }
                    keptParts.push(sub);
                }
                // A host-stripped response and a CCR sidecar have no nested pixels.
                const ccrSidecar = isCcrPlaceholder && m.imageBase64 && !removedStubs.length && m.rawGoogleParts?.length === 1;
                if (stripped || ccrSidecar) {
                    if (!isCcrPlaceholder) {
                        const resp = fr.response;
                        if (!isPlainRecord(resp) || projectSingleResponseText(resp) !== bodyExistingText) return raw;
                        // Structured text escapes quotes in imageRef, so check the original field too.
                        if (resp.acp_pruned_media === stubText || (typeof resp.output === "string" && resp.output.includes(stubText))) return raw;
                    }
                    removedStubs.push(stubText);
                }
                if (removedStubs.length > 0) {
                    modifiedFunctionResponse = true;
                    const mergedStub = removedStubs.join("\n");
                    // When CCR has already replaced this tool response with a stored
                    // placeholder, NEVER read raw `fr.response` (which still holds the
                    // unarchived multi-KB payload) — keep the placeholder and append the
                    // aged-media stub so raw text is never resurrected on egress or replay.
                    const nextResp = isCcrPlaceholder
                        ? { output: `${bodyExistingText}\n${mergedStub}` }
                        : attachMediaStubToFunctionResponse(fr.response, mergedStub);
                    lastProjectedFrText = projectSingleResponseText(nextResp);
                    const nextFr: PlainRecord = { ...fr, response: nextResp };
                    if (keptParts.length > 0) {
                        nextFr.parts = keptParts;
                    } else {
                        delete nextFr.parts;
                    }
                    return {
                        ...(raw as GooglePart),
                        functionResponse: nextFr as GooglePart["functionResponse"],
                    };
                }
            }

            return raw;
        });

        if (!modifiedFunctionResponse && !modifiedTopImage) {
            if (stripped || (!m.imageBase64 && !m.imagePart)) return m;
            const copy = { ...m };
            delete copy.imagePart;
            delete copy.imageBase64;
            delete copy.imageMediaType;
            return copy;
        }

        let bodyNextText: string;
        if (modifiedFunctionResponse && lastProjectedFrText !== undefined) {
            bodyNextText = lastProjectedFrText;
        } else if (isCcrPlaceholder) {
            bodyNextText = `${bodyExistingText}\n${stubText}`;
        } else {
            const visibleTexts = nextParts
                .filter((p): p is GooglePart => isPlainRecord(p) && typeof p.text === "string" && p.thought !== true)
                .map((p) => p.text!);
            bodyNextText = visibleTexts.length > 0 ? visibleTexts.join("\n") : stubText;
        }
        const nextText = leadingTag ? `${leadingTag}${bodyNextText}` : bodyNextText;

        const copy = withUpdatedText(m, nextText, { rawGoogleParts: nextParts });
        delete copy.imagePart;
        delete copy.imageBase64;
        delete copy.imageMediaType;
        return copy;
    }

    const bodyNextText = !bodyExistingText || bodyExistingText === "[image]" ? stubText : `${bodyExistingText}\n${stubText}`;
    const nextText = leadingTag ? `${leadingTag}${bodyNextText}` : bodyNextText;
    const copy = withUpdatedText(m, nextText);
    delete copy.imagePart;
    delete copy.imageBase64;
    delete copy.imageMediaType;
    return copy;
}

function applyCommittedEntry<T extends BiliMessage>(m: T, entry: CommittedPruneEntry): T {
    if (
        (entry.kind === "dedup-read" ||
            entry.kind === "dedup-command" ||
            entry.kind === "purge-error-output" ||
            entry.kind === "idle-tool-fold" ||
            entry.kind === "emergency-snip") &&
        typeof entry.stubText === "string"
    ) {
        return applyDedupReadEntry(m, entry.stubText);
    }
    if (entry.kind === "purge-error-input") {
        return applyPurgeErrorInputEntry(m, entry);
    }
    if (entry.kind === "shed-old-media" && typeof entry.stubText === "string") {
        return applyShedOldMediaEntry(m, entry.stubText);
    }
    return m;
}

function estimatePrefixTokens(
    messages: readonly BiliMessage[],
    countTokens: TokenCountFn,
    estimateImageTokens: (info: ImageTokenEstimateInfo) => number,
): number {
    let total = 0;
    for (const m of messages) {
        total += countTokens(readMessageText(m));
        for (const info of collectMediaInfos(m)) {
            total += estimateImageTokens(info);
        }
    }
    return total;
}

function boundCommittedEntries(
    committed: Record<string, CommittedPruneEntry>,
    liveRawIds?: ReadonlySet<string>,
    storedRawIds?: ReadonlySet<string>,
): void {
    const keys = Object.keys(committed);
    if (keys.length <= MAX_COMMITTED_ENTRIES) return;
    const dropCount = keys.length - MAX_COMMITTED_ENTRIES;
    const isCcrBacked = (kind: CommittedPruneEntry["kind"]): boolean =>
        kind === "idle-tool-fold" || kind === "emergency-snip" || kind === "purge-error-output";
    const ranked = keys.map((key, idx) => {
        const entry = committed[key]!;
        const live = liveRawIds ? liveRawIds.has(key) : false;
        // Eviction priority:
        // 0 = offline (!live) entries first
        // 1 = live CCR-backed entries actually present in contentStore (can re-project)
        // 2 = live non-CCR entries or CCR entries lacking a live contentStore backup
        const backed = isCcrBacked(entry.kind) && (storedRawIds?.has(key) ?? false);
        const tier = !live ? 0 : backed ? 1 : 2;
        return {
            key,
            idx,
            tier,
            committedAtTurn: entry.committedAtTurn,
            savedTokens: entry.savedTokens,
        };
    });
    ranked.sort((a, b) => {
        if (a.tier !== b.tier) return a.tier - b.tier;
        if (a.tier === 0) {
            if (a.committedAtTurn !== b.committedAtTurn) return a.committedAtTurn - b.committedAtTurn;
            return a.idx - b.idx;
        }
        if (a.savedTokens !== b.savedTokens) return a.savedTokens - b.savedTokens;
        if (a.committedAtTurn !== b.committedAtTurn) return a.committedAtTurn - b.committedAtTurn;
        return a.idx - b.idx;
    });
    for (let i = 0; i < dropCount; i++) {
        delete committed[ranked[i]!.key];
    }
}

/** Replay committed reductions before selecting new candidates. Preserve archived
 *  command projections after FIFO eviction, and follow restamped retrieval refs. */
export function replayBatchPruneCommitted<T extends BiliMessage>(
    messages: readonly T[],
    ledger: BatchPruneLedger,
    opts?: {
        refByRawId?: Readonly<Record<string, string>>;
        recoverableRefs?: ReadonlySet<string>;
        contentStore?: MessageContentStore;
        retrieveToolName?: string;
        maxHeadChars?: number;
    },
): { messages: T[]; replayedCount: number; replayedSavingsTokens: number } {
    const out: T[] = new Array(messages.length);
    let replayedCount = 0;
    let replayedSavingsTokens = 0;
    const toolNameForRetrieve = opts?.retrieveToolName ?? RETRIEVE_TOOL_NAME;
    const maxHeadChars = opts?.maxHeadChars ?? 96;

    for (let i = 0; i < messages.length; i++) {
        const m = messages[i]!;
        if (
            m.id &&
            hasOwn(ledger.committed, m.id) &&
            !(typeof m.text === "string" && m.text.startsWith(ABSORBED_SUMMARY_PREFIX))
        ) {
            let entry = ledger.committed[m.id]!;
            if (
                (entry.kind === "idle-tool-fold" ||
                    entry.kind === "emergency-snip" ||
                    entry.kind === "purge-error-output") &&
                typeof entry.stubText === "string" &&
                opts?.refByRawId &&
                opts?.contentStore
            ) {
                const liveRef = opts.refByRawId[m.id];
                const parsed = parseStoredPlaceholder(entry.stubText);
                if (
                    isValidArchiveRef(liveRef) &&
                    parsed &&
                    parsed.ref !== liveRef &&
                    opts.contentStore.byRef[liveRef]
                ) {
                    const updatedStub = restoreStoredPlaceholderText(
                        liveRef,
                        opts.contentStore.byRef[liveRef]!,
                        toolNameForRetrieve,
                        undefined,
                        maxHeadChars,
                    );
                    entry = { ...entry, stubText: updatedStub };
                }
            } else if (
                entry.kind === "dedup-command" &&
                typeof entry.stubText === "string" &&
                opts?.refByRawId &&
                opts?.contentStore
            ) {
                const liveRef = opts.refByRawId[m.id];
                const refMatch = /archived at #(m\d{5,})\b/.exec(entry.stubText);
                const oldRef = refMatch?.[1];
                if (
                    isValidArchiveRef(liveRef) &&
                    oldRef &&
                    oldRef !== liveRef &&
                    opts.contentStore.byRef[liveRef]
                ) {
                    const updatedStub = entry.stubText
                        .replace(`archived at #${oldRef}`, `archived at #${liveRef}`)
                        .replace(`("${oldRef}")`, `("${liveRef}")`);
                    entry = { ...entry, stubText: updatedStub };
                }
            } else if (entry.kind === "shed-old-media") {
                out[i] = m;
                let stubText = entry.stubText;
                if (!stubText || lacksGoogleMediaOwner(m) || (entry.toolCallId !== undefined && entry.toolCallId !== effectiveToolResultCallId(m))) continue;
                const liveRef = opts?.refByRawId?.[m.id];
                const restorable = isValidArchiveRef(liveRef) && opts?.recoverableRefs?.has(liveRef);
                if (opts?.recoverableRefs && !restorable) continue;
                const refMatch = /imageRef:\s*"(m\d{5,})(?:\[-\d+\])?"/.exec(stubText);
                const oldRef = refMatch?.[1];
                if (isValidArchiveRef(liveRef) && oldRef && oldRef !== liveRef) {
                    stubText = stubText.replace(
                        new RegExp(`(imageRef:\\s*")${oldRef}((?:\\[-\\d+\\])?")`, "g"),
                        `$1${liveRef}$2`,
                    );
                    entry = { ...entry, stubText };
                }
                // Re-projecting a hint onto a shell never removes image tokens.
                if (!messageCarriesInlineImage(m)) {
                    // Legacy non-wire projections restamp plain text without an index.
                    if (m.rawGoogleParts && (!restorable || m.rawGoogleParts.length !== 1)) continue;
                    out[i] = applyShedOldMediaEntry(m, stubText, true);
                    if (out[i] !== m) replayedCount++;
                    continue;
                }
            }
            out[i] = applyCommittedEntry(m, entry);
            replayedCount++;
            replayedSavingsTokens += entry.savedTokens;
        } else {
            const ref = opts?.refByRawId?.[m.id];
            const archived = ref && opts?.contentStore?.byRef[ref];
            if (ref && archived && archived.rawId === m.id && archived.dedupCommand && archived.command) {
                const stub = buildDedupCommandStub(archived.command, archived.chars, { ref, retrieveToolName: toolNameForRetrieve });
                out[i] = applyDedupReadEntry(m, stub);
                replayedCount++;
                replayedSavingsTokens += Math.max(0, archived.tokens - defaultCountTokens(stub));
            } else {
                out[i] = m;
            }
        }
    }

    return { messages: out, replayedCount, replayedSavingsTokens };
}

/** Replay committed stubs, evaluate savings and archive tool originals before committing a new batch. */
export function applyBatchPrunePass<T extends BiliMessage>(
    messages: readonly T[],
    opts: ApplyBatchPruneOptions = {},
): ApplyBatchPruneResult<T> {
    const cfg = resolveBatchPruneConfig(opts.config);
    const baseLedger = normalizeBatchPruneLedger(opts.ledger);

    if (!cfg.enabled) {
        return {
            messages: messages.slice(),
            ledger: baseLedger,
            committedNow: 0,
            committedSavingsTokens: 0,
            replayedCount: 0,
            replayedSavingsTokens: 0,
            pendingCount: 0,
            pendingSavingsTokens: 0,
            gateReason: "disabled",
            contentStore: opts.contentStore,
            contentStoreChanged: false,
            idleColdTriggered: false,
            modelSwitchTriggered: false,
            hotTailCommittedCount: 0,
            hotTailSavingsTokens: 0,
            snipCommittedCount: 0,
            snipSavingsTokens: 0,
            snipSoftExcludedCount: 0,
            newlyCommitted: [],
        };
    }

    const countTokens = opts.countTokens ?? defaultCountTokens;
    const estimateImageTokens = opts.estimateImageTokens ?? defaultEstimateImageTokens;
    const nextTurn = opts.advanceTurn === false ? baseLedger.turnCounter : baseLedger.turnCounter + 1;
    const nowMs =
        typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs) && opts.nowMs > 0
            ? Math.floor(opts.nowMs)
            : undefined;
    const nextPassAtMs = nowMs ?? baseLedger.lastPassAtMs;

    let idleThresholdMs = Number.POSITIVE_INFINITY;
    let idleColdSource: "calibrated-ttl" | "warm-floor" | "static-minutes" | undefined;
    if (
        cfg.idleColdUseCalibratedTtl === true &&
        typeof opts.calibratedIdleColdMs === "number" &&
        Number.isFinite(opts.calibratedIdleColdMs) &&
        opts.calibratedIdleColdMs > 0
    ) {
        idleThresholdMs = opts.calibratedIdleColdMs;
        idleColdSource = "calibrated-ttl";
    } else if (cfg.idleColdMinutes > 0) {
        idleThresholdMs = cfg.idleColdMinutes * 60_000;
        idleColdSource = "static-minutes";
        if (
            cfg.idleColdUseCalibratedTtl === true &&
            typeof opts.observedWarmFloorMs === "number" &&
            Number.isFinite(opts.observedWarmFloorMs) &&
            opts.observedWarmFloorMs > 0
        ) {
            const rawMult =
                typeof cfg.idleColdTtlMultiplier === "number" && Number.isFinite(cfg.idleColdTtlMultiplier)
                    ? cfg.idleColdTtlMultiplier
                    : 1.15;
            const mult = Math.min(4, Math.max(1, rawMult));
            const warmFloorThresholdMs = Math.round(opts.observedWarmFloorMs * mult);
            if (warmFloorThresholdMs > idleThresholdMs) {
                idleThresholdMs = warmFloorThresholdMs;
                idleColdSource = "warm-floor";
            }
        }
    }
    const prevPassAtMs =
        typeof baseLedger.lastPassAtMs === "number" && Number.isFinite(baseLedger.lastPassAtMs) && baseLedger.lastPassAtMs > 0
            ? baseLedger.lastPassAtMs
            : undefined;
    const prevUpstreamAtMs =
        typeof opts.lastUpstreamAtMs === "number" && Number.isFinite(opts.lastUpstreamAtMs) && opts.lastUpstreamAtMs > 0
            ? opts.lastUpstreamAtMs
            : undefined;
    const refActivityAtMs =
        prevPassAtMs !== undefined && prevUpstreamAtMs !== undefined
            ? Math.max(prevPassAtMs, prevUpstreamAtMs)
            : (prevPassAtMs ?? prevUpstreamAtMs);
    const elapsedIdleMs =
        nowMs !== undefined && refActivityAtMs !== undefined
            ? Math.max(0, nowMs - refActivityAtMs)
            : 0;
    const isIdleColdCache = idleColdSource !== undefined && elapsedIdleMs >= idleThresholdMs;
    const normalizedCurrentModel = normalizeModelCacheIdentity(opts.currentModel);
    const effectivePrevModel = opts.previousModel ?? baseLedger.lastModel;
    const switchCheck = detectCrossModelSwitch(effectivePrevModel, opts.currentModel);
    const modelSwitchEligible = cfg.modelSwitchFreePrune !== false && opts.advanceTurn !== false;
    const isModelSwitch =
        modelSwitchEligible &&
        (opts.modelSwitched === true || (opts.modelSwitched !== false && switchCheck.switched));
    const modelSwitchFrom = isModelSwitch
        ? (switchCheck.fromModel ?? normalizeModelCacheIdentity(effectivePrevModel) ?? "unknown")
        : undefined;
    const modelSwitchTo = isModelSwitch
        ? (switchCheck.toModel ?? normalizedCurrentModel ?? "unknown")
        : undefined;
    const nextLastModel =
        opts.advanceTurn === false
            ? baseLedger.lastModel
            : (normalizedCurrentModel ?? baseLedger.lastModel);
    const allowCcrArchive = opts.allowCcrArchive !== false;
    const toolNameForRetrieve = opts.retrieveToolName ?? RETRIEVE_TOOL_NAME;

    // 1. Deterministic replay of all previously committed entries.
    const replayed = replayBatchPruneCommitted(messages, baseLedger, {
        refByRawId: opts.refByRawId,
        recoverableRefs: opts.recoverableRefs,
        contentStore: opts.contentStore,
        retrieveToolName: toolNameForRetrieve,
        maxHeadChars: opts.ccrPreview?.maxHeadChars,
    });
    const out = replayed.messages;
    const replayedCount = replayed.replayedCount;
    const replayedSavingsTokens = replayed.replayedSavingsTokens;
    const committedIds = new Set<string>(Object.keys(baseLedger.committed));

    // 2. Scan new pending candidates on the post-replay view.
    const candidates = scanBatchPruneCandidates(out, {
        config: cfg,
        committedIds,
        recoverableRefs: opts.recoverableRefs,
        refByRawId: opts.refByRawId,
        includeIdleToolFold: isIdleColdCache,
        includeErrorOutputs: isModelSwitch,
        allowCcrArchive,
        excludeTools: opts.excludeTools,
        protectedTools: opts.protectedTools,
        protectedLatestTools: opts.protectedLatestTools,
        ccrPreview: opts.ccrPreview,
        contentStore: opts.contentStore,
        retrieveToolName: toolNameForRetrieve,
        countTokens,
        estimateImageTokens,
        crossFoldRereads: opts.crossFoldRereads,
    });

    const turnsSinceLastCommit =
        baseLedger.commits === 0 && baseLedger.lastCommitTurn < 0
            ? Number.POSITIVE_INFINITY
            : Math.max(0, nextTurn - baseLedger.lastCommitTurn);

    const messageTokens = out.map((m) => {
        let tok = countTokens(readMessageText(m));
        for (const info of collectMediaInfos(m)) tok += estimateImageTokens(info);
        return tok;
    });
    const cachedPrefixTokens =
        typeof opts.cachedPrefixTokens === "number" && Number.isFinite(opts.cachedPrefixTokens)
            ? Math.max(0, opts.cachedPrefixTokens)
            : messageTokens.reduce((sum, n) => sum + n, 0);

    // 3. Evaluate suffix-aware CADOC batch commit gate.
    const freeRewriteBase = opts.foldJustCommitted === true || isIdleColdCache || isModelSwitch;
    const gateSelection = selectProfitablePruneSuffix({
        candidates,
        messageTokens,
        cachedPrefixTokens,
        freeRewrite: freeRewriteBase,
        ...(!isIdleColdCache && !isModelSwitch && opts.foldJustCommitted === true && typeof opts.freeRewriteFromIndex === "number"
            ? { freeRewriteFromIndex: opts.freeRewriteFromIndex }
            : {}),
        evaluateGate: (subSavings, affectedPrefixTokens) =>
            evaluateBatchCommitGate({
                foldJustCommitted: opts.foldJustCommitted === true,
                modelSwitch: isModelSwitch,
                idleColdCache: isIdleColdCache,
                pendingSavingsTokens: subSavings,
                cachedPrefixTokens,
                affectedPrefixTokens,
                turnsSinceLastCommit,
                config: cfg,
                priceProfile: opts.priceProfile,
            }),
    });
    const gate = gateSelection.gate;

    const nextCommitted: Record<string, CommittedPruneEntry> = { ...baseLedger.committed };
    let nextStore = opts.contentStore;
    let committedNow = 0;
    let committedSavingsTokens = 0;
    let gateReason: BatchCommitGateReason = gate.reason;
    let remainingDeferred = gateSelection.deferred;
    let pendingCount = remainingDeferred.length;
    let remainingPendingSavings = remainingDeferred.reduce((sum, c) => sum + c.savedTokens, 0);
    let hadNonHotTailCommit = false;
    let hotTailCommittedCount = 0;
    let hotTailSavingsTokens = 0;
    let hotTailBoundary: GeminiHotTailBoundary | undefined;
    let snipCommittedCount = 0;
    let snipSavingsTokens = 0;
    let snipSoftExcludedCount = 0;
    let lastSnipTurn = baseLedger.lastSnipTurn;
    const turnsSinceLastSnipBase =
        typeof baseLedger.lastSnipTurn === "number" && baseLedger.lastSnipTurn >= 0
            ? Math.max(0, nextTurn - baseLedger.lastSnipTurn)
            : Number.POSITIVE_INFINITY;
    let firstMutatedIndex: number | undefined;
    const newlyCommitted: Array<{ messageId: string; savedTokens: number }> = [];

    const commitCandidate = (c: BatchPruneCandidate) => {
        if (c.storeSpec && nextStore) {
            nextStore = storeOriginal(nextStore, c.storeSpec);
        }
        const committedEntry: CommittedPruneEntry = {
            ...c.entry,
            committedAtTurn: nextTurn,
            committedAt: nowMs ?? Date.now(),
        };
        nextCommitted[c.messageId] = committedEntry;
        committedIds.add(c.messageId);
        out[c.messageIndex] = applyCommittedEntry(out[c.messageIndex]!, committedEntry);
        committedNow += 1;
        committedSavingsTokens += c.savedTokens;
        firstMutatedIndex = firstMutatedIndex === undefined ? c.messageIndex : Math.min(firstMutatedIndex, c.messageIndex);
        newlyCommitted.push({ messageId: c.messageId, savedTokens: c.savedTokens });
    };

    const savingsScale =
        typeof opts.savingsScale === "number" && Number.isFinite(opts.savingsScale)
            ? Math.min(2.5, Math.max(0.5, opts.savingsScale))
            : 1;
    const scaleSavings = (raw: number): number =>
        raw <= 0 ? 0 : savingsScale === 1 ? raw : Math.round(raw * savingsScale);

    // RT-2: snapshot pre-Step-3 conservative message tokens BEFORE Step 3 mutates `out` in place,
    // so shrinking a large message at `j <= scanEndIdx` cannot pull `hotTailStartIndex` backward
    // into an already-sealed 2048-token Gemini 4 cache block.
    const evaluateHotTail = cfg.hotTailZeroCostPrune !== false && !isModelSwitch && isGemini4Model(opts.currentModel);
    const preStep3ConservativeTokens = evaluateHotTail
        ? out.map((m) => {
              let imgTok = 0;
              for (const info of collectMediaInfos(m)) imgTok += estimateImageTokens(info);
              return estimateConservativeGeminiMessageTokens(m, readMessageText(m), imgTok, savingsScale);
          })
        : undefined;
    const preStep3MessageIds = evaluateHotTail ? out.map((m) => m.id) : undefined;

    if (gate.allow) {
        for (const c of gateSelection.selected) {
            commitCandidate(c);
        }
        if (gateSelection.selected.length > 0) hadNonHotTailCommit = true;
    }

    // 3b. Wave 4.2: Gemini 4 2048-token cache block unsealed hot-tail zero-cost cleanup.
    if (evaluateHotTail && preStep3ConservativeTokens && preStep3MessageIds) {
        hotTailBoundary = computeGeminiHotTailBoundary({
            model: opts.currentModel,
            anchorPromptTokens: opts.hotTailAnchorTokens,
            anchorCachedTokens: opts.hotTailCachedTokens,
            messageConservativeTokens: preStep3ConservativeTokens,
            messageIds: preStep3MessageIds,
            anchorTailMessageId: opts.hotTailAnchorTailId,
            prevSentIds: opts.hotTailPrevSentIds,
            trailingOverheadTokens: opts.hotTailTrailingOverheadTokens,
            safetyMarginTokens: cfg.hotTailSafetyMarginTokens,
        });
        if (hotTailBoundary.eligible) {
            const hotTailCandidates: BatchPruneCandidate[] = [];
            const hotTailCandidateIds = new Set<string>();
            const stillDeferred: BatchPruneCandidate[] = [];
            for (const c of remainingDeferred) {
                if (
                    c.messageIndex >= hotTailBoundary.hotTailStartIndex &&
                    (c.kind === "dedup-read" || c.kind === "purge-error-input") &&
                    !committedIds.has(c.messageId)
                ) {
                    hotTailCandidates.push(c);
                    hotTailCandidateIds.add(c.messageId);
                } else {
                    stillDeferred.push(c);
                }
            }
            // RT-3: allow strictly zero-penalty unsealed hot-tail candidates (`idx >= hotTailStartIndex`)
            // to use a narrower hot-tail-only recency window so default `preserveRecentMessages=8` /
            // `errorMinAgeTurns=4` do not starve unsealed tail cleanup while keeping sealed/paid
            // prunes and the active latest turn / subsuming read strictly protected.
            const hotTailPreserveRecent = Math.min(cfg.preserveRecentMessages, HOT_TAIL_PRESERVE_RECENT_MESSAGES);
            const hotTailErrorMinAge = Math.min(cfg.errorMinAgeTurns, HOT_TAIL_ERROR_MIN_AGE_TURNS);
            if (
                (cfg.dedupReads || cfg.purgeErrorInputs) &&
                (hotTailPreserveRecent < cfg.preserveRecentMessages || hotTailErrorMinAge < cfg.errorMinAgeTurns) &&
                hotTailBoundary.hotTailStartIndex < Math.max(0, out.length - hotTailPreserveRecent)
            ) {
                const extraHotTail = scanBatchPruneCandidates(out, {
                    config: {
                        ...cfg,
                        dedupCommands: false,
                        shedOldMedia: false,
                        preserveRecentMessages: hotTailPreserveRecent,
                        errorMinAgeTurns: hotTailErrorMinAge,
                    },
                    committedIds,
                    refByRawId: opts.refByRawId,
                    includeIdleToolFold: false,
                    includeErrorOutputs: false,
                    allowCcrArchive: false,
                    countTokens,
                    estimateImageTokens,
                    crossFoldRereads: opts.crossFoldRereads,
                });
                for (const c of extraHotTail) {
                    if (
                        c.messageIndex >= hotTailBoundary.hotTailStartIndex &&
                        (c.kind === "dedup-read" || c.kind === "purge-error-input") &&
                        !committedIds.has(c.messageId) &&
                        !hotTailCandidateIds.has(c.messageId)
                    ) {
                        hotTailCandidates.push(c);
                        hotTailCandidateIds.add(c.messageId);
                    }
                }
            }
            if (hotTailCandidates.length > 0) {
                hotTailCandidates.sort((a, b) => a.messageIndex - b.messageIndex);
                const hotTailSavings = hotTailCandidates.reduce((sum, c) => sum + c.savedTokens, 0);
                const hotTailGate = evaluateBatchCommitGate({
                    foldJustCommitted: false,
                    hotTailUnsealed: true,
                    pendingSavingsTokens: hotTailSavings,
                    cachedPrefixTokens,
                    affectedPrefixTokens: 0,
                    turnsSinceLastCommit,
                    config: cfg,
                    priceProfile: opts.priceProfile,
                });
                if (hotTailGate.allow) {
                    for (const c of hotTailCandidates) {
                        commitCandidate(c);
                        hotTailCommittedCount += 1;
                        hotTailSavingsTokens += c.savedTokens;
                    }
                    remainingDeferred = stillDeferred;
                    pendingCount = remainingDeferred.length;
                    remainingPendingSavings = remainingDeferred.reduce((sum, c) => sum + c.savedTokens, 0);
                    if (!hadNonHotTailCommit) gateReason = "hot-tail-unsealed";
                }
            }
        }
    }

    let recentSnipStreak = decaySnipSawtoothStreak(
        baseLedger.recentSnipStreak ?? 0,
        turnsSinceLastSnipBase,
        cfg.minCooldownTurns,
        freeRewriteBase && (opts.foldJustCommitted === true || hadNonHotTailCommit),
    );

    const modelContextLimit =
        typeof opts.modelContextLimit === "number" && Number.isFinite(opts.modelContextLimit) && opts.modelContextLimit > 0
            ? opts.modelContextLimit
            : 0;
    if (cfg.snipEnabled && modelContextLimit > 0) {
        let baselineTokens: number;
        if (typeof opts.currentTokens === "number" && Number.isFinite(opts.currentTokens) && opts.currentTokens >= 0) {
            baselineTokens =
                opts.currentTokensReflectsReplay === true
                    ? opts.currentTokens
                    : Math.max(0, opts.currentTokens - scaleSavings(replayedSavingsTokens));
        } else {
            baselineTokens = estimatePrefixTokens(out, countTokens, estimateImageTokens);
        }
        const effectiveTokens = Math.max(0, baselineTokens - scaleSavings(committedSavingsTokens));
        const triggerTokens = modelContextLimit * cfg.snipTriggerRatio;
        const baseTargetRatio = Math.min(cfg.snipTargetRatio, cfg.snipTriggerRatio);
        const sawtoothPlan = computeSnipSawtoothPlan({
            baseTargetRatio,
            triggerRatio: cfg.snipTriggerRatio,
            prevStreak: baseLedger.recentSnipStreak ?? 0,
            turnsSinceLastSnip: turnsSinceLastSnipBase,
            minCooldownTurns: cfg.minCooldownTurns,
            freeRewrite: freeRewriteBase,
        });
        const targetTokens = modelContextLimit * sawtoothPlan.effectiveTargetRatio;

        if (effectiveTokens >= triggerTokens) {
            const hardCliffRatio =
                typeof opts.hardCliffRatio === "number" &&
                Number.isFinite(opts.hardCliffRatio) &&
                opts.hardCliffRatio > 0 &&
                opts.hardCliffRatio <= 1
                    ? opts.hardCliffRatio
                    : 0.92;
            const hardCliff = effectiveTokens >= modelContextLimit * hardCliffRatio;
            const yieldCliffRatio =
                typeof opts.yieldCliffRatio === "number" &&
                Number.isFinite(opts.yieldCliffRatio) &&
                opts.yieldCliffRatio > 0 &&
                opts.yieldCliffRatio <= 1
                    ? Math.max(hardCliffRatio, opts.yieldCliffRatio)
                    : hardCliffRatio;
            const yieldCliff = effectiveTokens >= modelContextLimit * yieldCliffRatio;
            const plannedSnip: BatchPruneCandidate[] = [];
            const plannedIds = new Set<string>(committedIds);
            const plannedSoftExcludedIds = new Set<string>();
            let plannedSnipRawSavings = 0;
            let plannedTokens = effectiveTokens;

            // 4a. Deferred normal candidates (dedup/error-input/media)
            if (remainingDeferred.length > 0) {
                for (const c of remainingDeferred) {
                    if (plannedIds.has(c.messageId)) continue;
                    plannedSnip.push(c);
                    plannedIds.add(c.messageId);
                    plannedSnipRawSavings += c.savedTokens;
                    plannedTokens = Math.max(0, effectiveTokens - scaleSavings(plannedSnipRawSavings));
                }
            }

            // 4b. Plan oldest archivable tool results until reaching targetTokens.
            if (plannedTokens > targetTokens && allowCcrArchive && nextStore && opts.refByRawId) {
                const snipProtectedStart = Math.max(0, out.length - cfg.snipKeepRecentMessages);
                const snipProtectedCcrIdx = collectProtectedCcrResultIndices(
                    out,
                    opts.protectedTools,
                    opts.protectedLatestTools,
                );
                const turnAges = computeMessageTurnAges(out);
                const { calls } = pairToolCallsAndResults(out);
                const callArgsById = buildCallArgsByCallId(calls);

                const passA: number[] = [];
                const passB: number[] = [];
                const passC: number[] = [];
                const passD: number[] = [];
                for (let i = 0; i < snipProtectedStart; i++) {
                    if (snipProtectedCcrIdx.has(i)) continue;
                    const m = out[i]!;
                    if (!m.id || isSyntheticAcpMessage(m) || plannedIds.has(m.id)) continue;
                    if (m.role !== "tool" && m.contentType !== "tool-result") continue;
                    if (messageCarriesInlineImage(m)) continue;
                    const toolName = effectiveToolResultName(m);
                    if (isHardExcludedFromCcrArchive(toolName, toolNameForRetrieve)) continue;
                    const text = readMessageText(m);
                    const frTexts = extractGoogleFrTextParts(m);
                    if (text.length > 0 ? !isArchivableToolResultText(text) : frTexts.length === 0) continue;
                    const archiveText = combineToolArchiveText(text, frTexts);
                    if (countTokens(archiveText) < cfg.snipMinToolTokens) continue;
                    if (!isValidArchiveRef(opts.refByRawId[m.id])) continue;
                    const softExcluded = isSoftExcludedFromCcrArchive(toolName, opts.excludeTools);
                    const isErr = isToolResultError(m, archiveText, toolName);
                    if (!softExcluded && !isErr) passA.push(i);
                    else if (!softExcluded) passB.push(i);
                    else if (!isErr) passC.push(i);
                    else passD.push(i);
                }

                const softExcludedIndexSet = new Set<number>([...passC, ...passD]);
                const includeSoftExcluded = opts.snipExcludeToolsOnlyAtHardCliff !== true || hardCliff;
                const passOrder = includeSoftExcluded
                    ? [...passA, ...passB, ...passC, ...passD]
                    : [...passA, ...passB];
                for (const idx of passOrder) {
                    if (plannedTokens <= targetTokens) break;
                    const msg = out[idx]!;
                    const archiveText = combineToolArchiveText(
                        readMessageText(msg),
                        extractGoogleFrTextParts(msg),
                    );
                    const ref = opts.refByRawId[msg.id]!;
                    const callId = effectiveToolResultCallId(msg);
                    const toolName = effectiveToolResultName(msg);
                    const callArgsText = callId ? callArgsById.get(callId) : undefined;
                    const exportRef = extractRetrieveExportRef(toolName, callArgsText);
                    const candidate = exportRef
                        ? buildRetrieveExportPruneCandidate({
                              msg,
                              messageIndex: idx,
                              turnAge: turnAges[idx]!,
                              text: archiveText,
                              exportRef,
                              countTokens,
                          })
                        : buildArchivedToolFoldCandidate({
                              msg,
                              messageIndex: idx,
                              turnAge: turnAges[idx]!,
                              text: archiveText,
                              toolName,
                              callArgsText,
                              ref,
                              strategyKind: "emergency-snip",
                              retrieveToolName: toolNameForRetrieve,
                              ccrPreview: opts.ccrPreview,
                              countTokens,
                          });
                    if (!candidate) continue;
                    plannedSnip.push(candidate);
                    plannedIds.add(candidate.messageId);
                    if (softExcludedIndexSet.has(idx)) {
                        plannedSoftExcludedIds.add(candidate.messageId);
                    }
                    plannedSnipRawSavings += candidate.savedTokens;
                    plannedTokens = Math.max(0, effectiveTokens - scaleSavings(plannedSnipRawSavings));
                }
            }

            const plannedSnipSavings = scaleSavings(plannedSnipRawSavings);
            if (plannedSnipSavings > 0) {
                const needToShed = Math.max(1, effectiveTokens - targetTokens);
                const reachesTarget = effectiveTokens - plannedSnipSavings <= targetTokens;
                const freeRewrite = opts.foldJustCommitted === true || isIdleColdCache || isModelSwitch;
                const turnsSinceLastSnip =
                    typeof baseLedger.lastSnipTurn === "number" && baseLedger.lastSnipTurn >= 0
                        ? Math.max(0, nextTurn - baseLedger.lastSnipTurn)
                        : Number.POSITIVE_INFINITY;
                const prefixMinFloor = Math.round(cachedPrefixTokens * 0.05);
                const snipMinFloor = Math.max(
                    Math.min(cfg.minSavingsTokens, Math.round(needToShed * 0.5)),
                    prefixMinFloor,
                );
                const cooldownBreakSavings = Math.max(
                    cfg.minSavingsTokens * 2,
                    Math.round(cachedPrefixTokens * 0.15),
                );

                let allowSnip = true;
                let snipBlockReason: BatchCommitGateReason | null = null;
                if (!freeRewrite) {
                    if (
                        !yieldCliff &&
                        cfg.snipYieldToCompress === true &&
                        opts.deferSnipForPendingCompress === true
                    ) {
                        allowSnip = false;
                        snipBlockReason = "awaiting-compress";
                    } else if (!hardCliff) {
                        if (turnsSinceLastSnip < cfg.minCooldownTurns && plannedSnipSavings < cooldownBreakSavings) {
                            allowSnip = false;
                            snipBlockReason = "cooldown";
                        } else if (prefixMinFloor > 0 && plannedSnipSavings < prefixMinFloor) {
                            allowSnip = false;
                            snipBlockReason = "below-min-savings";
                        } else if (!reachesTarget && plannedSnipSavings < snipMinFloor) {
                            allowSnip = false;
                            snipBlockReason = "below-min-savings";
                        }
                    }
                }

                if (allowSnip) {
                    for (const c of plannedSnip) {
                        commitCandidate(c);
                        snipCommittedCount += 1;
                        snipSavingsTokens += c.savedTokens;
                        if (plannedSoftExcludedIds.has(c.messageId)) {
                            snipSoftExcludedCount += 1;
                        }
                    }
                    if (remainingDeferred.length > 0) {
                        pendingCount = 0;
                        remainingPendingSavings = 0;
                    }
                    hadNonHotTailCommit = true;
                    lastSnipTurn = nextTurn;
                    recentSnipStreak = sawtoothPlan.nextStreak;
                    gateReason = "emergency-snip";
                } else if (committedNow === 0 && snipBlockReason !== null) {
                    gateReason = snipBlockReason;
                }
            }
        }
    }

    if (opts.liveRawIds && opts.liveRawIds.size >= 8) {
        for (const [id, entry] of Object.entries(nextCommitted)) {
            if (!opts.liveRawIds.has(id) && nextTurn - entry.committedAtTurn >= 4) {
                delete nextCommitted[id];
            }
        }
    }
    if (committedNow > 0 || Object.keys(nextCommitted).length > MAX_COMMITTED_ENTRIES) {
        const effectiveLiveIds = opts.liveRawIds ?? new Set(
            messages.map((m) => m.id).filter((id): id is string => typeof id === "string" && id.length > 0),
        );
        const storedRawIds = nextStore
            ? new Set(Object.values(nextStore.byRef).map((e) => e.rawId))
            : undefined;
        boundCommittedEntries(nextCommitted, effectiveLiveIds, storedRawIds);
    }

    const idleColdTriggered = isIdleColdCache && gate.allow && gate.reason === "idle-cold-cache";
    const modelSwitchTriggered = isModelSwitch && gate.allow && gate.reason === "model-switch";
    const modelSwitchBatchSavings = modelSwitchTriggered
        ? gateSelection.selected.reduce((sum, c) => sum + c.savedTokens, 0)
        : 0;
    const nextModelSwitchSweeps =
        (baseLedger.modelSwitchSweeps ?? 0) + (modelSwitchTriggered ? 1 : 0);
    const nextModelSwitchSavedTokens =
        (baseLedger.modelSwitchSavedTokens ?? 0) + modelSwitchBatchSavings;
    const nextLastModelSwitch = modelSwitchTriggered && modelSwitchFrom && modelSwitchTo
        ? {
              from: modelSwitchFrom,
              to: modelSwitchTo,
              turn: nextTurn,
              at: nowMs ?? Date.now(),
              committed: gateSelection.selected.length,
              savedTokens: modelSwitchBatchSavings,
          }
        : baseLedger.lastModelSwitch;
    const nextHotTailSweeps =
        (baseLedger.hotTailSweeps ?? 0) + (hotTailCommittedCount > 0 ? 1 : 0);
    const nextHotTailSavedTokens =
        (baseLedger.hotTailSavedTokens ?? 0) + hotTailSavingsTokens;
    return {
        messages: out,
        ledger: {
            turnCounter: nextTurn,
            lastCommitTurn: hadNonHotTailCommit ? nextTurn : baseLedger.lastCommitTurn,
            commits: committedNow > 0 ? baseLedger.commits + 1 : baseLedger.commits,
            totalSavedTokens: baseLedger.totalSavedTokens + committedSavingsTokens,
            committed: nextCommitted,
            ...(nextPassAtMs !== undefined ? { lastPassAtMs: nextPassAtMs } : {}),
            ...(lastSnipTurn !== undefined ? { lastSnipTurn } : {}),
            ...(recentSnipStreak > 0 ? { recentSnipStreak } : {}),
            ...(nextLastModel !== undefined ? { lastModel: nextLastModel } : {}),
            ...(nextModelSwitchSweeps > 0 ? { modelSwitchSweeps: nextModelSwitchSweeps } : {}),
            ...(nextModelSwitchSavedTokens > 0 ? { modelSwitchSavedTokens: nextModelSwitchSavedTokens } : {}),
            ...(nextLastModelSwitch !== undefined ? { lastModelSwitch: nextLastModelSwitch } : {}),
            ...(nextHotTailSweeps > 0 ? { hotTailSweeps: nextHotTailSweeps } : {}),
            ...(nextHotTailSavedTokens > 0 ? { hotTailSavedTokens: nextHotTailSavedTokens } : {}),
        },
        committedNow,
        committedSavingsTokens,
        replayedCount,
        replayedSavingsTokens,
        pendingCount,
        pendingSavingsTokens: remainingPendingSavings,
        gateReason,
        contentStore: nextStore,
        contentStoreChanged: nextStore !== opts.contentStore,
        idleColdTriggered,
        ...(idleColdTriggered && idleColdSource !== undefined
            ? {
                  idleColdSource,
                  idleColdElapsedMs: elapsedIdleMs,
                  idleColdThresholdMs: idleThresholdMs,
              }
            : {}),
        modelSwitchTriggered,
        ...(modelSwitchTriggered && modelSwitchFrom && modelSwitchTo ? { modelSwitchFrom, modelSwitchTo } : {}),
        hotTailCommittedCount,
        hotTailSavingsTokens,
        ...(hotTailBoundary ? { hotTailBoundary } : {}),
        snipCommittedCount,
        snipSavingsTokens,
        snipSoftExcludedCount,
        newlyCommitted,
        ...(firstMutatedIndex !== undefined ? { firstMutatedIndex } : {}),
        ...(snipCommittedCount > 0 && recentSnipStreak > 0 ? { snipSawtoothStreak: recentSnipStreak } : {}),
    };
}
