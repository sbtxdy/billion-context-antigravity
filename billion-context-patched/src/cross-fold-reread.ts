import { createHash } from "node:crypto";
import {
    ABSORBED_SUMMARY_PREFIX,
    defaultCountTokens,
    isStoredPlaceholderText,
    type CompressionBlock,
} from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import {
    CWD_ARG_KEYS,
    READ_FILE_TOOL_BASENAMES,
    extractPathArg,
    firstNonEmptyStringField,
    pairToolCallsAndResults,
    resolveEffectiveCwd,
    toolBasename,
} from "./batch-prune.js";
import { maskPathsForPublish } from "./log-mask.js";

/** Marker prefix identifying cross-fold reread soft advisories inside latched tails. */
export const REREAD_GUARD_PREFIX = "[ACP:reread-guard]";

/** Minimum normalized file-read body length (chars) eligible for reread detection. */
const MIN_REREAD_BODY_CHARS = 400;

/** Trigger soft advisory once a post-fold live epoch reaches this many distinct unmodified re-read files. */
const ADVISORY_MIN_DISTINCT_FILES = 3;

/** Escalate with a second (final) soft advisory per fold epoch if the model ignores the first and re-reads this many MORE distinct files. */
const ADVISORY_ESCALATION_STEP = 5;

/** Hard cap on soft advisories injected per fold epoch so the guard never spams. */
const MAX_ADVISORIES_PER_EPOCH = 2;

/** Bounded set of counted reread keys persisted so cross-fold epochs never double-count. */
const MAX_COUNTED_HIT_KEYS = 64;

export interface CrossFoldRereadTarget {
    blockId: string;
    displayPath: string;
}

const FILE_MUTATION_TOOL_BASENAMES = new Set([
    "edit_file",
    "write_file",
    "apply_edits",
    "replace_file_content",
    "multi_replace_file_content",
    "write_to_file",
    "multi_edit",
    "edit",
    "write",
    "patch_file",
    "delete_file",
    "move_file",
    "rename_file",
]);

/** Compact numeric telemetry persisted under `session.metadata.crossFoldRereads`.
 *  Stores no raw file paths (privacy + <180B footprint). */
interface CrossFoldRereadStats {
    totalHits: number;
    totalEstTokens: number;
    advisoriesSent: number;
    lastFoldSig: string;
    epochRecordedHits: number;
    epochRecordedEstTokens: number;
    epochRecordedDistinct: number;
    epochAdvisoriesSent: number;
    epochLastAdvisoryDistinct: number;
    countedHitKeys?: string[];
}

interface CrossFoldRereadAnalysis {
    /** Total confirmed unmodified cross-fold re-reads currently visible in the live zone. */
    liveHitCount: number;
    /** Distinct normalized file paths re-read unmodified in the live zone. */
    distinctPaths: string[];
    /** Privacy-safe short display paths (up to 4) for logs and soft advisory. */
    sampleDisplayPaths: string[];
    /** Distinct active block IDs covering the original folded reads. */
    blockIds: string[];
    /** Estimated tokens consumed by those live unmodified cross-fold re-reads. */
    liveEstTokens: number;
    /** True when at least one confirmed redundant re-read landed in the trailing tool-result batch. */
    hasNewHitInTrailingBatch: boolean;
    /** Delta of newly observed hits relative to persisted stats for this fold epoch (idempotent on retries). */
    newHitsDelta: number;
    /** True when the soft advisory threshold and per-epoch budget are met. */
    shouldInjectAdvisory: boolean;
    /** Rendered soft advisory text (present iff `shouldInjectAdvisory === true`). */
    advisoryText?: string;
    /** Next persisted stats snapshot (excludes advisory increment, which commits on upstream settlement). */
    nextStats: CrossFoldRereadStats;
}

const METADATA_KEY = "crossFoldRereads";

function isPlainRecord(v: unknown): v is Record<string, unknown> {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}

function nonNegInt(v: unknown): number {
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}

export function readCrossFoldRereadStats(
    metadata: Record<string, unknown> | undefined,
): CrossFoldRereadStats | undefined {
    const raw = metadata?.[METADATA_KEY];
    if (!isPlainRecord(raw)) return undefined;
    if (typeof raw.lastFoldSig !== "string") return undefined;
    const countedHitKeys = Array.isArray(raw.countedHitKeys)
        ? raw.countedHitKeys.filter((k): k is string => typeof k === "string" && k.length > 0).slice(-MAX_COUNTED_HIT_KEYS)
        : undefined;
    return {
        totalHits: nonNegInt(raw.totalHits),
        totalEstTokens: nonNegInt(raw.totalEstTokens),
        advisoriesSent: nonNegInt(raw.advisoriesSent),
        lastFoldSig: raw.lastFoldSig,
        epochRecordedHits: nonNegInt(raw.epochRecordedHits),
        epochRecordedEstTokens: nonNegInt(raw.epochRecordedEstTokens),
        epochRecordedDistinct: nonNegInt(raw.epochRecordedDistinct),
        epochAdvisoriesSent: nonNegInt(raw.epochAdvisoriesSent),
        epochLastAdvisoryDistinct: nonNegInt(raw.epochLastAdvisoryDistinct),
        ...(countedHitKeys !== undefined ? { countedHitKeys } : {}),
    };
}

/** Unwrap Google/tool JSON result envelopes (`{"output":...}`, `{"result":...}`,
 *  etc.) and strip volatile leading timestamp lines emitted by host `read_file`
 *  wrappers (`Created At: ...`, `Completed At: ...`) so identical file reads
 *  hash identically across turns. */
function normalizeReadResultBody(rawText: string): string {
    let text = rawText;
    const trimmedStart = rawText.trimStart();
    if (trimmedStart.startsWith("{")) {
        try {
            const parsed: unknown = JSON.parse(trimmedStart);
            if (isPlainRecord(parsed)) {
                for (const key of ["output", "result", "content", "text"] as const) {
                    if (typeof parsed[key] === "string") {
                        text = parsed[key] as string;
                        break;
                    }
                }
            }
        } catch {
            // Keep raw text when not valid JSON.
        }
    }
    // Strip up to 4 leading metadata timestamp lines without touching code lines.
    for (let i = 0; i < 4; i++) {
        const m = /^(?:Created At|Completed At):\s*[^\r\n]*(?:\r?\n|$)/i.exec(text);
        if (!m) break;
        text = text.slice(m[0].length);
    }
    return text.trimEnd();
}

function fingerprintBody(normBody: string): string {
    return createHash("sha256").update(normBody, "utf8").digest("hex").slice(0, 16);
}

function isFileMutationTool(toolName: string): boolean {
    const base = toolBasename(toolName);
    if (FILE_MUTATION_TOOL_BASENAMES.has(base)) return true;
    return (
        base.endsWith("_apply_edits") ||
        base.endsWith("_edit_file") ||
        base.endsWith("_write_file")
    );
}

function extractRenameTarget(obj: Record<string, unknown>): string | undefined {
    if (typeof obj.rename_to === "string" && obj.rename_to.trim().length > 0) return obj.rename_to;
    if (typeof obj.renameTo === "string" && obj.renameTo.trim().length > 0) return obj.renameTo;
    return undefined;
}

/** Extract all normalized target paths touched by an edit/write tool call
 *  (supports both single-path tools, rename_file/move_file, and multi-file `apply_edits` arrays). */
function extractMutationPaths(args: Record<string, unknown>): string[] {
    const out: string[] = [];
    const baseCwd = firstNonEmptyStringField(args, CWD_ARG_KEYS) ?? "";
    const resolveTarget = (pathInfo: { rawPath: string; normPath: string }): string =>
        baseCwd ? resolveEffectiveCwd(baseCwd, pathInfo.rawPath) : pathInfo.normPath;
    const pushRename = (obj: Record<string, unknown>): void => {
        const renameRaw = extractRenameTarget(obj);
        if (!renameRaw) return;
        const dest = extractPathArg({ path: renameRaw });
        if (dest) out.push(resolveTarget(dest));
    };
    const direct = extractPathArg(args);
    if (direct) out.push(resolveTarget(direct));
    pushRename(args);
    if (Array.isArray(args.edits)) {
        for (const item of args.edits) {
            if (!isPlainRecord(item)) continue;
            const p = extractPathArg(item);
            if (p) out.push(resolveTarget(p));
            pushRename(item);
        }
    }
    return out;
}

/** Short privacy-safe display label (last 2 path segments, home paths masked). */
function shortDisplayPath(normPath: string): string {
    const masked = maskPathsForPublish(normPath).replace(/\\/g, "/");
    const segs = masked.split("/").filter(Boolean);
    if (segs.length <= 2) return masked;
    return segs.slice(-2).join("/");
}

function buildActiveBlockMap(blocks: readonly CompressionBlock[]): Map<string, string> {
    const byMsgId = new Map<string, string>();
    for (const b of blocks) {
        if (!b.active) continue;
        if (Array.isArray(b.effectiveMessageIds)) {
            for (const id of b.effectiveMessageIds) {
                if (!byMsgId.has(id)) byMsgId.set(id, b.blockId);
            }
        }
        if (Array.isArray(b.directMessageIds)) {
            for (const id of b.directMessageIds) {
                if (!byMsgId.has(id)) byMsgId.set(id, b.blockId);
            }
        }
    }
    return byMsgId;
}

function formatAdvisoryText(params: {
    distinctCount: number;
    blockIds: readonly string[];
    sampleDisplayPaths: readonly string[];
}): string {
    const blockLabel =
        params.blockIds.length <= 4
            ? params.blockIds.join(", ")
            : `${params.blockIds.slice(0, 4).join(", ")} +${params.blockIds.length - 4}`;
    const shown = params.sampleDisplayPaths.slice(0, 4).join(", ");
    const overflow =
        params.distinctCount > params.sampleDisplayPaths.slice(0, 4).length
            ? ` (+${params.distinctCount - Math.min(4, params.sampleDisplayPaths.length)} more)`
            : "";
    return (
        `${REREAD_GUARD_PREFIX} Notice: you have re-read ${params.distinctCount} unchanged file(s) already covered by folded block(s) (${blockLabel}), e.g. ${shown}${overflow}. ` +
        `Your recorded read/audit findings in those summaries remain valid — avoid batch re-reading already-reviewed files just to re-verify them (this refills the context window and triggers repeated folds). ` +
        `Use search_context, decompress({ blockId }), or a targeted line-range slice only for a specific suspect, or proceed directly to unread files / synthesis.`
    );
}

/**
 * Inspect `originalMessages` against active compressed blocks to detect
 * unmodified cross-fold file re-reads.
 *
 * False-positive guards:
 * - Requires identical normalized file content fingerprint (strips volatile
 *   `Created At:` / `Completed At:` headers), so modified files, pagination
 *   continuations (`L801-L1600`), and targeted verification slices (`L120-L160`)
 *   are NEVER flagged.
 * - Any intervening file-mutation tool call (`edit_file`, `write_file`,
 *   `apply_edits`, etc.) clears prior folded reads for that path.
 * - Advisory only triggers when at least one confirmed redundant re-read landed
 *   in the trailing tool-result batch and distinct files reach the threshold.
 */
interface CrossFoldHit {
    hitKey: string;
    resultMessageId: string;
    callMessageIndex: number;
    normPath: string;
    displayPath: string;
    blockId: string;
    estTokens: number;
}

function scanCrossFoldHits(params: {
    originalMessages: readonly BiliMessage[];
    blocks: readonly CompressionBlock[];
    prunedMessageIds?: ReadonlySet<string>;
}): {
    hits: CrossFoldHit[];
    trailingAssistantRunStart: number;
    lastAssistantIdx: number;
} | undefined {
    const blockByMsgId = buildActiveBlockMap(params.blocks);
    if (blockByMsgId.size === 0 || params.originalMessages.length === 0) {
        return undefined;
    }

    const { calls, resultByCall } = pairToolCallsAndResults(params.originalMessages);
    if (calls.length === 0) return undefined;

    let lastAssistantIdx = -1;
    for (let i = params.originalMessages.length - 1; i >= 0; i--) {
        if (params.originalMessages[i]?.role === "assistant") {
            lastAssistantIdx = i;
            break;
        }
    }
    let trailingAssistantRunStart = lastAssistantIdx;
    while (
        trailingAssistantRunStart > 0 &&
        params.originalMessages[trailingAssistantRunStart - 1]?.role === "assistant"
    ) {
        trailingAssistantRunStart -= 1;
    }

    // Map normPath -> Map<contentFp, blockId> for folded reads not invalidated by later edits.
    const foldedByPath = new Map<string, Map<string, string>>();
    const hits: CrossFoldHit[] = [];

    for (const call of calls) {
        if (isFileMutationTool(call.toolName)) {
            for (const mutatedPath of extractMutationPaths(call.args)) {
                foldedByPath.delete(mutatedPath);
            }
            continue;
        }

        if (!READ_FILE_TOOL_BASENAMES.has(toolBasename(call.toolName))) continue;
        const result = resultByCall.get(call);
        if (!result || result.isError) continue;
        if (
            result.text.startsWith("[acp-pruned:") ||
            result.text.startsWith(ABSORBED_SUMMARY_PREFIX) ||
            isStoredPlaceholderText(result.text)
        ) {
            continue;
        }

        const pathInfo = extractPathArg(call.args);
        if (!pathInfo) continue;
        const callCwd = firstNonEmptyStringField(call.args, CWD_ARG_KEYS) ?? "";
        const normPath = callCwd ? resolveEffectiveCwd(callCwd, pathInfo.rawPath) : pathInfo.normPath;

        const normBody = normalizeReadResultBody(result.text);
        if (normBody.length < MIN_REREAD_BODY_CHARS) continue;
        const fp = fingerprintBody(normBody);

        const coveringBlockId =
            blockByMsgId.get(call.messageId) ?? blockByMsgId.get(result.message.id);

        if (coveringBlockId !== undefined) {
            let fps = foldedByPath.get(normPath);
            if (!fps) {
                fps = new Map<string, string>();
                foldedByPath.set(normPath, fps);
            }
            // Prefer the most recent active block covering this exact content.
            fps.set(fp, coveringBlockId);
            continue;
        }

        if (params.prunedMessageIds?.has(result.message.id)) continue;

        const matchedBlockId = foldedByPath.get(normPath)?.get(fp);
        if (matchedBlockId === undefined) continue;

        const hitKey = createHash("sha256")
            .update(`${call.messageId}\0${call.subIndex}\0${normPath}\0${fp}`, "utf8")
            .digest("hex")
            .slice(0, 12);

        hits.push({
            hitKey,
            resultMessageId: result.message.id,
            callMessageIndex: call.messageIndex,
            normPath,
            displayPath: shortDisplayPath(normPath),
            blockId: matchedBlockId,
            estTokens: defaultCountTokens(normBody),
        });
    }

    return { hits, trailingAssistantRunStart, lastAssistantIdx };
}

function mergeCountedHitKeys(
    prevKeys: readonly string[],
    liveKeysInOrder: readonly string[],
): string[] {
    const liveSet = new Set(liveKeysInOrder);
    const out: string[] = [];
    const seen = new Set<string>();
    const priorNonLive = prevKeys.filter((k) => !liveSet.has(k));
    const priorBudget = Math.max(0, MAX_COUNTED_HIT_KEYS - liveKeysInOrder.length);
    for (const k of priorNonLive.slice(-priorBudget)) {
        if (!seen.has(k)) {
            seen.add(k);
            out.push(k);
        }
    }
    for (const k of liveKeysInOrder) {
        if (!seen.has(k)) {
            seen.add(k);
            out.push(k);
            if (out.length >= MAX_COUNTED_HIT_KEYS) break;
        }
    }
    return out;
}

function stringArraysEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

/** Map live unmodified cross-fold file re-read message IDs to their folded block target
 *  so `batch-prune` can reclaim superseded re-reads at cache-safe batch boundaries. */
export function findCrossFoldRereadMatches(params: {
    originalMessages: readonly BiliMessage[];
    blocks: readonly CompressionBlock[];
}): Map<string, CrossFoldRereadTarget> {
    const targets = new Map<string, CrossFoldRereadTarget>();
    const scanned = scanCrossFoldHits(params);
    if (!scanned) return targets;
    for (const hit of scanned.hits) {
        if (!targets.has(hit.resultMessageId)) {
            targets.set(hit.resultMessageId, {
                blockId: hit.blockId,
                displayPath: hit.displayPath,
            });
        }
    }
    return targets;
}

/**
 * Inspect `originalMessages` against active compressed blocks to detect
 * unmodified cross-fold file re-reads.
 *
 * False-positive guards:
 * - Requires identical normalized file content fingerprint (strips volatile
 *   `Created At:` / `Completed At:` headers), so modified files, pagination
 *   continuations (`L801-L1600`), and targeted verification slices (`L120-L160`)
 *   are NEVER flagged.
 * - Any intervening file-mutation tool call (`edit_file`, `write_file`,
 *   `apply_edits`, etc.) clears prior folded reads for that path.
 * - Advisory only triggers when at least one confirmed redundant re-read landed
 *   in the trailing tool-result batch and distinct files reach the threshold.
 */
export function analyzeCrossFoldRereads(params: {
    originalMessages: readonly BiliMessage[];
    blocks: readonly CompressionBlock[];
    foldSig: string;
    prevStats?: CrossFoldRereadStats;
    prunedMessageIds?: ReadonlySet<string>;
}): CrossFoldRereadAnalysis | undefined {
    const scanned = scanCrossFoldHits(params);
    if (!scanned) return undefined;

    const { hits, trailingAssistantRunStart, lastAssistantIdx } = scanned;
    const prev = params.prevStats;
    const sameEpoch = prev !== undefined && prev.lastFoldSig === params.foldSig;
    const hasCountedKeys = prev?.countedHitKeys !== undefined;
    const prevCountedKeys = prev?.countedHitKeys ?? [];
    const prevCountedSet = new Set(prevCountedKeys);

    const distinctPathSet = new Set<string>();
    const sampleDisplayPaths: string[] = [];
    const blockIdSet = new Set<string>();
    const liveHitKeys: string[] = [];
    let liveHitCount = 0;
    let liveEstTokens = 0;
    let uncountedHits = 0;
    let uncountedEstTokens = 0;
    let hasAnyHitInTrailingBatch = false;
    let hasUncountedHitInTrailingBatch = false;

    for (const hit of hits) {
        liveHitCount += 1;
        liveEstTokens += hit.estTokens;
        liveHitKeys.push(hit.hitKey);
        blockIdSet.add(hit.blockId);
        if (!distinctPathSet.has(hit.normPath)) {
            distinctPathSet.add(hit.normPath);
            if (sampleDisplayPaths.length < 4) {
                sampleDisplayPaths.push(hit.displayPath);
            }
        }
        const isUncounted = !prevCountedSet.has(hit.hitKey);
        if (isUncounted) {
            uncountedHits += 1;
            uncountedEstTokens += hit.estTokens;
        }
        if (
            lastAssistantIdx >= 0 &&
            hit.callMessageIndex >= trailingAssistantRunStart &&
            hit.callMessageIndex <= lastAssistantIdx
        ) {
            hasAnyHitInTrailingBatch = true;
            if (isUncounted) hasUncountedHitInTrailingBatch = true;
        }
    }

    const prevEpochHits = sameEpoch ? prev.epochRecordedHits : 0;
    const prevEpochTokens = sameEpoch ? prev.epochRecordedEstTokens : 0;
    const epochAdvisoriesSent = sameEpoch ? prev.epochAdvisoriesSent : 0;
    const epochLastAdvisoryDistinct = sameEpoch ? prev.epochLastAdvisoryDistinct : 0;

    // Cross-epoch deduplication: never re-count live reads already recorded under an earlier foldSig.
    const newHitsDelta =
        prev === undefined || hasCountedKeys
            ? uncountedHits
            : Math.max(0, liveHitCount - prev.epochRecordedHits);
    const newTokensDelta =
        prev === undefined || hasCountedKeys
            ? uncountedEstTokens
            : Math.max(0, liveEstTokens - prev.epochRecordedEstTokens);

    const nextCountedHitKeys = mergeCountedHitKeys(prevCountedKeys, liveHitKeys);
    const hasNewHitInTrailingBatch =
        prev === undefined || sameEpoch || !hasCountedKeys
            ? hasAnyHitInTrailingBatch
            : hasUncountedHitInTrailingBatch;

    const nextStats: CrossFoldRereadStats = {
        totalHits: (prev?.totalHits ?? 0) + newHitsDelta,
        totalEstTokens: (prev?.totalEstTokens ?? 0) + newTokensDelta,
        advisoriesSent: prev?.advisoriesSent ?? 0,
        lastFoldSig: params.foldSig,
        epochRecordedHits: Math.max(prevEpochHits, liveHitCount),
        epochRecordedEstTokens: Math.max(prevEpochTokens, liveEstTokens),
        epochRecordedDistinct: Math.max(sameEpoch ? prev.epochRecordedDistinct : 0, distinctPathSet.size),
        epochAdvisoriesSent,
        epochLastAdvisoryDistinct,
        countedHitKeys: nextCountedHitKeys,
    };

    const distinctCount = distinctPathSet.size;
    const thresholdReached =
        epochAdvisoriesSent === 0
            ? distinctCount >= ADVISORY_MIN_DISTINCT_FILES
            : epochAdvisoriesSent < MAX_ADVISORIES_PER_EPOCH &&
              distinctCount >= epochLastAdvisoryDistinct + ADVISORY_ESCALATION_STEP;

    const shouldInjectAdvisory = hasNewHitInTrailingBatch && thresholdReached;
    const blockIds = Array.from(blockIdSet);
    const advisoryText = shouldInjectAdvisory
        ? formatAdvisoryText({
              distinctCount,
              blockIds,
              sampleDisplayPaths,
          })
        : undefined;

    return {
        liveHitCount,
        distinctPaths: Array.from(distinctPathSet),
        sampleDisplayPaths,
        blockIds,
        liveEstTokens,
        hasNewHitInTrailingBatch,
        newHitsDelta,
        shouldInjectAdvisory,
        ...(advisoryText ? { advisoryText } : {}),
        nextStats,
    };
}

/** Persist updated cross-fold reread counters onto `session.metadata` when changed.
 *  Returns true iff `metadata` was mutated. */
export function writeCrossFoldRereadStats(
    metadata: Record<string, unknown>,
    next: CrossFoldRereadStats,
): boolean {
    const prev = readCrossFoldRereadStats(metadata);
    if (
        prev &&
        prev.totalHits === next.totalHits &&
        prev.totalEstTokens === next.totalEstTokens &&
        prev.advisoriesSent === next.advisoriesSent &&
        prev.lastFoldSig === next.lastFoldSig &&
        prev.epochRecordedHits === next.epochRecordedHits &&
        prev.epochRecordedEstTokens === next.epochRecordedEstTokens &&
        prev.epochRecordedDistinct === next.epochRecordedDistinct &&
        prev.epochAdvisoriesSent === next.epochAdvisoriesSent &&
        prev.epochLastAdvisoryDistinct === next.epochLastAdvisoryDistinct &&
        stringArraysEqual(prev.countedHitKeys, next.countedHitKeys)
    ) {
        return false;
    }
    metadata[METADATA_KEY] = next;
    return true;
}

/** Commit advisory delivery counters after upstream turn settlement (paired with
 *  `commitLatchedTail` so HTTP 5xx retries before settlement do not consume the budget). */
export function commitCrossFoldRereadAdvisory(metadata: Record<string, unknown>): boolean {
    const prev = readCrossFoldRereadStats(metadata);
    if (!prev) return false;
    metadata[METADATA_KEY] = {
        ...prev,
        advisoriesSent: prev.advisoriesSent + 1,
        epochAdvisoriesSent: prev.epochAdvisoriesSent + 1,
        epochLastAdvisoryDistinct: Math.max(prev.epochLastAdvisoryDistinct, prev.epochRecordedDistinct),
    };
    return true;
}
