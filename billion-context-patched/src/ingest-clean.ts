import { createHash } from "node:crypto";
import { ABSORBED_SUMMARY_PREFIX, isStoredPlaceholderText } from "acp-kernel";
import type { BiliMessage, GooglePart } from "acp-kernel/wire";
import { redactSecretsInText } from "./secret-redact.js";
import { foldProgressFrames } from "./ingest-progress.js";
import {
    ANTIGRAVITY_INGEST_EXCLUDE_TOOLS,
    IngestCleanLruCache,
    buildRawQuickKey,
    isStep3GainWorthwhile,
    isToolExcludedFromIngestClean,
    shouldSkipStep3Cleaning,
} from "./ingest-clean-cache.js";

export interface IngestCleanConfig {
    enabled: boolean;
    minChars: number;
    maxConsecutiveBlankLines: number;
    repeatLineThreshold: number;
    minSavedChars: number;
    minSavedRatio: number;
    excludeTools: string[];
    maxLedgerEntries?: number;
    /** Deterministically redact high-confidence credentials on brand-new live tool outputs (independent of minChars/excludeTools). Default false (opt-in). */
    redactSecrets?: boolean;
}

const DEFAULT_INGEST_CLEAN_CONFIG: Readonly<Required<IngestCleanConfig>> = Object.freeze({
    enabled: false,
    minChars: 1200,
    maxConsecutiveBlankLines: 2,
    repeatLineThreshold: 4,
    minSavedChars: 128,
    minSavedRatio: 0.05,
    excludeTools: [...ANTIGRAVITY_INGEST_EXCLUDE_TOOLS],
    maxLedgerEntries: 4000,
    redactSecrets: false,
});

interface IngestCleanLedger {
    /** Message id -> deterministic cleaned text or serialized Google response patch JSON. */
    cleanedById: Record<string, string>;
    /** Bounded FIFO list of observed raw message ids (already seen / sent upstream). */
    seenIds: string[];
    /** Compact FIFO list of message ids that had secrets redacted, so if their
     *  heavy `cleanedById` entry is pruned after folding and the block is later
     *  decompressed back into the live zone, secret redaction re-runs deterministically. */
    redactedIds?: string[];
}

interface CleanTextResult {
    text: string;
    changed: boolean;
    savedChars: number;
    redactedCount?: number;
}

interface ApplyIngestCleanOptions {
    config?: Partial<IngestCleanConfig>;
    ledger?: IngestCleanLedger;
    /** Message ids already sent to upstream Prompt Cache (never retroactively cleaned). */
    alreadySentIds?: ReadonlySet<string>;
    /** Active compression-block covered ids — already hidden behind summaries, so
     *  their heavy `cleanedById` entries can be pruned safely (preserving compact
     *  `redactedIds` handles for zero-leak decompress re-entry). */
    coveredIds?: ReadonlySet<string>;
    /** When true (full inbound client history), prune `cleanedById` entries whose
     *  message id is no longer present in `messages`. */
    pruneAbsent?: boolean;
}

interface ApplyIngestCleanResult<T extends BiliMessage = BiliMessage> {
    messages: T[];
    ledger: IngestCleanLedger;
    cleanedCount: number;
    replayedCount: number;
    skippedAlreadySentCount: number;
    savedChars: number;
    redactedCount?: number;
}

type PlainRecord = Record<string, unknown>;

type GooglePathSegment = string | number;

interface GoogleNestedStringPatch {
    path: GooglePathSegment[];
    value: string;
}

interface GooglePartPatchV2 {
    responseFields?: Record<string, string>;
    nestedResponse?: GoogleNestedStringPatch[];
    frPartTexts?: Record<string, string>;
}

interface GoogleResponsePatchV1 {
    __acpIngestCleanV1: "google-fr";
    parts: Record<string, Record<string, string>>;
    text: string;
}

interface GoogleResponsePatchV2 {
    __acpIngestCleanV2: "google-fr";
    parts: Record<string, GooglePartPatchV2>;
    text: string;
}

type GoogleResponsePatch = GoogleResponsePatchV1 | GoogleResponsePatchV2;

/** Compact deterministic replay recipe stored in `cleanedById` instead of large
 *  (>4 KB) inline cleaned payloads. Captures Turn-1 cleaning knobs so Turn 2+
 *  replays byte-identically even across config edits, without bloating
 *  `sessions.metadata_json` with 2x copies of huge tool outputs. */
interface IngestCleanRecleanRecipeV1 {
    __acpIngestCleanRecleanV1: "google-fr" | "plain";
    /** Absent on old recipes which kept only the last non-empty CR frame. */
    progressVersion?: 2;
    noiseClean: boolean;
    redactSecrets: boolean;
    redacted?: boolean;
    /** 128-bit SHA-256 fingerprint of the Turn-1 cleaned target so same-turn
     *  second-pass callers (`refreshFolded`, CCR archive) passing already-cleaned
     *  messages short-circuit with zero double-pass drift. */
    cleanedHash?: string;
    minChars: number;
    maxConsecutiveBlankLines: number;
    repeatLineThreshold: number;
    minSavedChars: number;
    minSavedRatio: number;
}

const MAX_INLINE_CLEANED_ENTRY_CHARS = 4096;

const PRIORITY_RESPONSE_FIELDS = ["output", "result", "stdout", "stderr", "content", "text"] as const;
const SKIPPED_MEDIA_AND_SIG_KEYS = new Set([
    "inlineData",
    "inline_data",
    "fileData",
    "file_data",
    "thoughtSignature",
    "thought_signature",
]);
const MAX_JSON_WALK_DEPTH = 32;

// Match multi-byte OSC / CSI / charset sequences before single-character ESC sequences.
const ANSI_ESCAPE_RE =
    /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[()][0-9A-Za-z]|\x1b[@-Z\\\-_78=>]/g;

function hasOwn(obj: object, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainRecord(v: unknown): v is PlainRecord {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}

function finiteIntAtLeast(v: unknown, min: number, fallback: number): number {
    return typeof v === "number" && Number.isFinite(v) ? Math.max(min, Math.floor(v)) : fallback;
}

function resolveIngestCleanConfig(raw?: Partial<IngestCleanConfig>): Required<IngestCleanConfig> {
    const d = DEFAULT_INGEST_CLEAN_CONFIG;
    if (!raw || typeof raw !== "object") return { ...d, excludeTools: [...d.excludeTools] };
    const excludeTools = Array.isArray(raw.excludeTools)
        ? raw.excludeTools.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        : [...d.excludeTools];
    const ratioRaw = raw.minSavedRatio;
    const minSavedRatio = typeof ratioRaw === "number" && Number.isFinite(ratioRaw) ? Math.min(1, Math.max(0, ratioRaw)) : d.minSavedRatio;
    return {
        enabled: typeof raw.enabled === "boolean" ? raw.enabled : d.enabled,
        minChars: finiteIntAtLeast(raw.minChars, 0, d.minChars),
        maxConsecutiveBlankLines: finiteIntAtLeast(raw.maxConsecutiveBlankLines, 0, d.maxConsecutiveBlankLines),
        repeatLineThreshold: finiteIntAtLeast(raw.repeatLineThreshold, 2, d.repeatLineThreshold),
        minSavedChars: finiteIntAtLeast(raw.minSavedChars, 0, d.minSavedChars),
        minSavedRatio,
        excludeTools,
        maxLedgerEntries: finiteIntAtLeast(raw.maxLedgerEntries, 1, d.maxLedgerEntries),
        redactSecrets: typeof raw.redactSecrets === "boolean" ? raw.redactSecrets : d.redactSecrets,
    };
}

export function createIngestCleanLedger(): IngestCleanLedger {
    return { cleanedById: {}, seenIds: [] };
}

export function normalizeIngestCleanLedger(raw?: unknown): IngestCleanLedger {
    if (!isPlainRecord(raw)) return createIngestCleanLedger();
    const cleanedById: Record<string, string> = {};
    if (isPlainRecord(raw.cleanedById)) {
        for (const [k, v] of Object.entries(raw.cleanedById)) {
            if (typeof k === "string" && k.length > 0 && typeof v === "string") {
                cleanedById[k] = v;
            }
        }
    }
    const seenIds: string[] = [];
    const seen = new Set<string>();
    if (Array.isArray(raw.seenIds)) {
        for (const item of raw.seenIds) {
            if (typeof item === "string" && item.length > 0 && !seen.has(item)) {
                seen.add(item);
                seenIds.push(item);
            }
        }
    }
    const redactedIds: string[] = [];
    const redacted = new Set<string>();
    if (Array.isArray(raw.redactedIds)) {
        for (const item of raw.redactedIds) {
            if (typeof item === "string" && item.length > 0 && !redacted.has(item)) {
                redacted.add(item);
                redactedIds.push(item);
            }
        }
    }
    return redactedIds.length > 0 ? { cleanedById, seenIds, redactedIds } : { cleanedById, seenIds };
}

type RecipeReplayCacheEntry =
    | { kind: "already-cleaned" }
    | { kind: "plain"; text: string }
    | { kind: "google-fr"; patch: GoogleResponsePatch };

const textCleanLru = new IngestCleanLruCache<CleanTextResult>((v) => ({ ...v }), 1024, 32 * 1024 * 1024, (v) => v.text.length + 64);
const recipeReplayLru = new IngestCleanLruCache<RecipeReplayCacheEntry>(
    (e) => (e.kind === "google-fr" ? structuredClone(e) : { ...e }),
    1024,
    32 * 1024 * 1024,
    (e, rawLen) => (e.kind === "plain" ? e.text.length + 64 : e.kind === "already-cleaned" ? 64 : Math.max(256, rawLen)),
);

function warmRecipeReplayCache(
    rawMsg: BiliMessage,
    cleanedMsg: BiliMessage,
    mode: "google-fr" | "plain",
    recipeJson: string,
    entry: RecipeReplayCacheEntry,
    rawQuick?: { key: string; len: number },
): void {
    const rq = rawQuick ?? quickTargetKey(rawMsg, mode);
    const cq = quickTargetKey(cleanedMsg, mode);
    recipeReplayLru.set(rq.key, recipeJson, entry, rq.len);
    recipeReplayLru.set(cq.key, recipeJson, { kind: "already-cleaned" }, cq.len);
}

/** Deterministic, lossless-semantics cleaner + optional credential redactor for tool outputs. */
function cleanToolOutputText(
    text: string,
    cfg: Partial<IngestCleanConfig> = DEFAULT_INGEST_CLEAN_CONFIG,
    opts?: { noiseClean?: boolean; legacyCr?: boolean; header?: string },
): CleanTextResult {
    const resolved = resolveIngestCleanConfig(cfg);
    if (typeof text !== "string") {
        return { text, changed: false, savedChars: 0, redactedCount: 0 };
    }

    const runNoiseClean = opts?.noiseClean !== false && text.length >= resolved.minChars;
    if (!runNoiseClean && !resolved.redactSecrets) {
        return { text, changed: false, savedChars: 0, redactedCount: 0 };
    }
    const recipeKey = `${opts?.legacyCr ? 1 : 2}:${runNoiseClean ? 1 : 0}:${resolved.redactSecrets ? 1 : 0}:${resolved.minChars}:${resolved.maxConsecutiveBlankLines}:${resolved.repeatLineThreshold}:${resolved.minSavedChars}:${resolved.minSavedRatio}`;
    // A structured HTTP field can have the same value as an ordinary string.
    // Keep those cache entries distinct, including during deterministic replay.
    const prefix = opts?.header ? opts.header + ": " : "";
    const rawKey = prefix + buildRawQuickKey(text);
    const cached = textCleanLru.get(rawKey, recipeKey);
    if (cached !== undefined) return cached;

    let working = text;
    let noiseChanged = false;

    if (runNoiseClean) {
        // 1. Strip ANSI CSI, OSC, charset and single-char ESC control sequences.
        let s = text.replace(ANSI_ESCAPE_RE, "");

        // 2. Normalize CRLF (incl. pwsh multi-CR \r\r\n). Preserve structured payloads.
        s = s.replace(/\r+\n/g, "\n");
        const skipStep3 = shouldSkipStep3Cleaning(text) || (s.trim() !== text.trim() && shouldSkipStep3Cleaning(s));
        const crFoldedLines = skipStep3 && !opts?.legacyCr ? s.split("\n") : foldProgressFrames(s, opts?.legacyCr);

        // 3. Fold consecutive identical non-blank lines (>= repeatLineThreshold), skipping git diff & valid JSON.
        let dedupedLines: string[] = crFoldedLines;
        if (!skipStep3) {
            const candidate: string[] = [];
            let step3Folded = false;
            let preLen = 0;
            let postLen = 0;
            for (let i = 0; i < crFoldedLines.length; ) {
                const line = crFoldedLines[i]!;
                if (line.trim().length === 0) {
                    candidate.push(line);
                    preLen += line.length + 1;
                    postLen += line.length + 1;
                    i++;
                    continue;
                }
                let j = i + 1;
                while (j < crFoldedLines.length && crFoldedLines[j] === line) j++;
                const count = j - i;
                preLen += (line.length + 1) * count;
                if (count >= resolved.repeatLineThreshold) {
                    const marker = `... [repeated ${count - 1} more times]`;
                    candidate.push(line, marker);
                    postLen += line.length + 1 + marker.length + 1;
                    step3Folded = true;
                } else {
                    for (let k = 0; k < count; k++) candidate.push(line);
                    postLen += (line.length + 1) * count;
                }
                i = j;
            }
            if (step3Folded && isStep3GainWorthwhile(Math.max(0, preLen - 1), Math.max(0, postLen - 1))) {
                dedupedLines = candidate;
            }
        }

        // 4. Compress excessive consecutive blank lines (skipped for diff/JSON to preserve structure).
        let finalLines: string[] = dedupedLines;
        if (!skipStep3) {
            finalLines = [];
            let blankRun = 0;
            for (const line of dedupedLines) {
                if (line.trim().length === 0) {
                    blankRun++;
                    if (blankRun <= resolved.maxConsecutiveBlankLines) finalLines.push(line);
                } else {
                    blankRun = 0;
                    finalLines.push(line);
                }
            }
        }

        const cleaned = finalLines.join("\n");
        const noiseSaved = text.length - cleaned.length;

        // 5. Enforce minimum absolute and relative savings gates on noise cleaning.
        if (
            noiseSaved > 0 &&
            noiseSaved >= resolved.minSavedChars &&
            (text.length === 0 || noiseSaved / text.length >= resolved.minSavedRatio)
        ) {
            working = cleaned;
            noiseChanged = true;
        }
    }

    // 6. Optional deterministic credential redaction (independent of minChars/savings gates).
    let redactedCount = 0;
    if (resolved.redactSecrets) {
        const red = redactSecretsInText(prefix + working);
        if (red.changed) {
            working = red.text.slice(prefix.length);
            redactedCount = red.redactedCount;
        }
    }

    const result: CleanTextResult = !noiseChanged && redactedCount === 0
        ? { text, changed: false, savedChars: 0, redactedCount: 0 }
        : { text: working, changed: true, savedChars: Math.max(0, text.length - working.length), redactedCount };
    textCleanLru.set(rawKey, recipeKey, result, text.length);
    return { ...result };
}

function isSyntheticAcpMessage(m: BiliMessage): boolean {
    return (
        m.id.startsWith("acp_summary_") ||
        m.id.startsWith("acp_imgnote_") ||
        typeof m.summaryOfBlockId === "string"
    );
}

function readMessageText(m: BiliMessage): string | undefined {
    if (typeof m.text === "string") return m.text;
    const content = (m as unknown as PlainRecord).content;
    return typeof content === "string" ? content : undefined;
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

function effectiveToolName(m: BiliMessage): string | undefined {
    if (m.toolPolicy) return m.toolPolicy.name;
    if (typeof m.toolName === "string" && m.toolName.trim().length > 0) return m.toolName;
    if (Array.isArray(m.rawGoogleParts)) {
        for (const raw of m.rawGoogleParts) {
            if (!isPlainRecord(raw)) continue;
            const fr = raw.functionResponse;
            if (isPlainRecord(fr) && typeof fr.name === "string" && fr.name.trim().length > 0) {
                return fr.name;
            }
        }
    }
    return undefined;
}

function orderedRecordKeys(obj: PlainRecord, prioritizeResponseFields: boolean): string[] {
    if (!prioritizeResponseFields) {
        return Object.keys(obj).sort();
    }
    const seen = new Set<string>();
    const out: string[] = [];
    for (const k of PRIORITY_RESPONSE_FIELDS) {
        if (hasOwn(obj, k)) {
            seen.add(k);
            out.push(k);
        }
    }
    const rest = Object.keys(obj)
        .filter((k) => !seen.has(k))
        .sort();
    out.push(...rest);
    return out;
}

function isGoogleMediaFrPart(part: PlainRecord): boolean {
    return (
        part.inlineData !== undefined ||
        part.inline_data !== undefined ||
        part.fileData !== undefined ||
        part.file_data !== undefined
    );
}

function projectGoogleResponseText(
    parts: readonly unknown[],
    originalText: string | undefined,
    singleChangedOriginal?: string,
    singleChangedCleaned?: string,
): string {
    if (
        singleChangedOriginal !== undefined &&
        singleChangedCleaned !== undefined &&
        originalText === singleChangedOriginal
    ) {
        return singleChangedCleaned;
    }
    const responses: unknown[] = [];
    for (const p of parts) {
        if (isPlainRecord(p) && isPlainRecord(p.functionResponse)) {
            responses.push(p.functionResponse.response ?? {});
        }
    }
    if (responses.length === 1) {
        const resp = responses[0];
        if (
            isPlainRecord(resp) &&
            Object.keys(resp).length === 1 &&
            typeof resp.output === "string"
        ) {
            return resp.output;
        }
        try {
            return JSON.stringify(resp) ?? "";
        } catch {
            return originalText ?? "";
        }
    }
    return originalText ?? "";
}

function hasGoogleFunctionResponse(m: BiliMessage): boolean {
    if (!Array.isArray(m.rawGoogleParts)) return false;
    return m.rawGoogleParts.some((p) => isPlainRecord(p) && isPlainRecord(p.functionResponse));
}

function isValidPathSegmentArray(v: unknown): v is GooglePathSegment[] {
    if (!Array.isArray(v) || v.length === 0 || v.length > MAX_JSON_WALK_DEPTH) return false;
    return v.every(
        (seg) =>
            (typeof seg === "string" && seg.length > 0) ||
            (typeof seg === "number" && Number.isInteger(seg) && seg >= 0),
    );
}

function parseRecleanRecipe(stored: string): IngestCleanRecleanRecipeV1 | undefined {
    if (!stored.startsWith("{") || !stored.includes("__acpIngestCleanRecleanV1")) return undefined;
    try {
        const parsed: unknown = JSON.parse(stored);
        if (!isPlainRecord(parsed)) return undefined;
        const mode = parsed.__acpIngestCleanRecleanV1;
        if (mode !== "google-fr" && mode !== "plain") return undefined;
        if (
            typeof parsed.noiseClean !== "boolean" ||
            typeof parsed.redactSecrets !== "boolean" ||
            typeof parsed.minChars !== "number" ||
            !Number.isFinite(parsed.minChars) ||
            typeof parsed.maxConsecutiveBlankLines !== "number" ||
            !Number.isFinite(parsed.maxConsecutiveBlankLines) ||
            typeof parsed.repeatLineThreshold !== "number" ||
            !Number.isFinite(parsed.repeatLineThreshold) ||
            typeof parsed.minSavedChars !== "number" ||
            !Number.isFinite(parsed.minSavedChars) ||
            typeof parsed.minSavedRatio !== "number" ||
            !Number.isFinite(parsed.minSavedRatio)
        ) {
            return undefined;
        }
        return {
            __acpIngestCleanRecleanV1: mode,
            ...(parsed.progressVersion === 2 ? { progressVersion: 2 } : {}),
            noiseClean: parsed.noiseClean,
            redactSecrets: parsed.redactSecrets,
            ...(parsed.redacted === true ? { redacted: true } : {}),
            ...(typeof parsed.cleanedHash === "string" && parsed.cleanedHash.length > 0
                ? { cleanedHash: parsed.cleanedHash }
                : {}),
            minChars: parsed.minChars,
            maxConsecutiveBlankLines: parsed.maxConsecutiveBlankLines,
            repeatLineThreshold: parsed.repeatLineThreshold,
            minSavedChars: parsed.minSavedChars,
            minSavedRatio: parsed.minSavedRatio,
        };
    } catch {
        return undefined;
    }
}

function visitCleanTarget(m: BiliMessage, mode: "google-fr" | "plain", write: (s: string) => void): void {
    write(mode);
    write("\0");
    if (mode === "google-fr" && Array.isArray(m.rawGoogleParts)) {
        for (let idx = 0; idx < m.rawGoogleParts.length; idx++) {
            const raw = m.rawGoogleParts[idx];
            if (!isPlainRecord(raw) || !isPlainRecord(raw.functionResponse)) continue;
            const fr = raw.functionResponse;
            if (isPlainRecord(fr.response)) {
                const visited = new Set<object>();
                const walkHash = (node: unknown, depth: number): void => {
                    if (typeof node === "string") {
                        write(`s:${node.length}:`);
                        write(node);
                        write("\0");
                        return;
                    }
                    if (depth >= MAX_JSON_WALK_DEPTH || node === null || typeof node !== "object" || visited.has(node)) return;
                    visited.add(node);
                    try {
                        if (Array.isArray(node)) {
                            write(`[${node.length}:`);
                            for (let i = 0; i < node.length; i++) walkHash(node[i], depth + 1);
                            write("]");
                        } else if (isPlainRecord(node)) {
                            const keys = orderedRecordKeys(node, depth === 0);
                            write("{");
                            for (const key of keys) {
                                if (SKIPPED_MEDIA_AND_SIG_KEYS.has(key)) continue;
                                write(`${key}=`);
                                walkHash(node[key], depth + 1);
                            }
                            write("}");
                        }
                    } finally {
                        visited.delete(node);
                    }
                };
                write(`p${idx}.r:`);
                walkHash(fr.response, 0);
            }
            if (Array.isArray(fr.parts)) {
                for (let subIdx = 0; subIdx < fr.parts.length; subIdx++) {
                    const sub = fr.parts[subIdx];
                    if (!isPlainRecord(sub) || isGoogleMediaFrPart(sub) || typeof sub.text !== "string") continue;
                    write(`p${idx}.f${subIdx}:${sub.text.length}:`);
                    write(sub.text);
                    write("\0");
                }
            }
        }
    }
    const baseText = splitTrailingAbsorbPrompt(readMessageText(m)).base;
    write(`t:${baseText.length}:`);
    write(baseText);
}

function fingerprintCleanTarget(m: BiliMessage, mode: "google-fr" | "plain"): string {
    const h = createHash("sha256");
    visitCleanTarget(m, mode, (s) => { h.update(s); });
    return h.digest("hex").slice(0, 32);
}

function quickTargetKey(m: BiliMessage, mode: "google-fr" | "plain"): { key: string; shortHash: string; len: number } {
    const h = createHash("sha256");
    let len = 0;
    visitCleanTarget(m, mode, (s) => {
        h.update(s);
        len += s.length;
    });
    const hex = h.digest("hex");
    return { key: `${len}:${hex}`, shortHash: hex.slice(0, 32), len };
}

function encodeRecleanRecipe(
    mode: "google-fr" | "plain",
    cfg: Required<IngestCleanConfig>,
    noiseClean: boolean,
    redacted: boolean,
    cleanedHash: string,
): string {
    const recipe: IngestCleanRecleanRecipeV1 = {
        __acpIngestCleanRecleanV1: mode,
        progressVersion: 2,
        noiseClean,
        redactSecrets: cfg.redactSecrets,
        ...(redacted ? { redacted: true } : {}),
        cleanedHash,
        minChars: cfg.minChars,
        maxConsecutiveBlankLines: cfg.maxConsecutiveBlankLines,
        repeatLineThreshold: cfg.repeatLineThreshold,
        minSavedChars: cfg.minSavedChars,
        minSavedRatio: cfg.minSavedRatio,
    };
    return JSON.stringify(recipe);
}

function recipeToConfig(
    recipe: IngestCleanRecleanRecipeV1,
    maxLedgerEntries: number,
): Required<IngestCleanConfig> {
    return {
        enabled: true,
        minChars: recipe.minChars,
        maxConsecutiveBlankLines: recipe.maxConsecutiveBlankLines,
        repeatLineThreshold: recipe.repeatLineThreshold,
        minSavedChars: recipe.minSavedChars,
        minSavedRatio: recipe.minSavedRatio,
        excludeTools: [],
        maxLedgerEntries,
        redactSecrets: recipe.redactSecrets,
    };
}

function parseGooglePatch(stored: string): GoogleResponsePatch | undefined {
    if (!stored.startsWith("{")) return undefined;
    try {
        const parsed: unknown = JSON.parse(stored);
        if (!isPlainRecord(parsed) || !isPlainRecord(parsed.parts) || typeof parsed.text !== "string") {
            return undefined;
        }
        if (parsed.__acpIngestCleanV1 === "google-fr") {
            return parsed as unknown as GoogleResponsePatchV1;
        }
        if (parsed.__acpIngestCleanV2 === "google-fr") {
            for (const entry of Object.values(parsed.parts)) {
                if (!isPlainRecord(entry)) return undefined;
                if (entry.responseFields !== undefined && !isPlainRecord(entry.responseFields)) {
                    return undefined;
                }
                if (entry.frPartTexts !== undefined && !isPlainRecord(entry.frPartTexts)) {
                    return undefined;
                }
                if (entry.nestedResponse !== undefined) {
                    if (!Array.isArray(entry.nestedResponse)) return undefined;
                    for (const item of entry.nestedResponse) {
                        if (
                            !isPlainRecord(item) ||
                            !isValidPathSegmentArray(item.path) ||
                            typeof item.value !== "string"
                        ) {
                            return undefined;
                        }
                    }
                }
            }
            return parsed as unknown as GoogleResponsePatchV2;
        }
    } catch {
        return undefined;
    }
    return undefined;
}

function applyNestedStringPatch(
    root: PlainRecord,
    path: readonly GooglePathSegment[],
    nextVal: string,
): PlainRecord {
    if (path.length === 0) return root;
    let cur: unknown = root;
    for (const seg of path) {
        if (typeof seg === "number") {
            if (!Array.isArray(cur) || seg < 0 || seg >= cur.length) return root;
            cur = cur[seg];
        } else {
            if (!isPlainRecord(cur) || !hasOwn(cur, seg) || SKIPPED_MEDIA_AND_SIG_KEYS.has(seg)) {
                return root;
            }
            cur = cur[seg];
        }
    }
    if (typeof cur !== "string") return root;

    const setAt = (node: unknown, idx: number): unknown => {
        if (idx === path.length) return nextVal;
        const seg = path[idx]!;
        if (typeof seg === "number") {
            const arr = (node as unknown[]).slice();
            arr[seg] = setAt(arr[seg], idx + 1);
            return arr;
        }
        const obj: PlainRecord = { ...(node as PlainRecord) };
        obj[seg] = setAt(obj[seg], idx + 1);
        return obj;
    };
    return setAt(root, 0) as PlainRecord;
}

const ABSORB_PROMPT_TAIL_ANCHOR = "\n\n[ACP absorb] This tool result (";

function splitTrailingAbsorbPrompt(text: string | undefined): { base: string; tail: string } {
    if (typeof text !== "string" || text.length === 0) return { base: "", tail: "" };
    const idx = text.lastIndexOf(ABSORB_PROMPT_TAIL_ANCHOR);
    if (idx === -1) return { base: text, tail: "" };
    return { base: text.slice(0, idx), tail: text.slice(idx) };
}

function applyGooglePatchToMessage<T extends BiliMessage>(m: T, patch: GoogleResponsePatch): T {
    const { tail: absorbTail } = splitTrailingAbsorbPrompt(readMessageText(m));
    const replayedText = absorbTail ? `${patch.text}${absorbTail}` : patch.text;
    if (!Array.isArray(m.rawGoogleParts)) {
        return withUpdatedText(m, replayedText);
    }
    if ("__acpIngestCleanV1" in patch) {
        const nextParts = m.rawGoogleParts.map((raw, idx) => {
            const fieldMap = patch.parts[String(idx)];
            if (!fieldMap || !isPlainRecord(raw) || !isPlainRecord(raw.functionResponse)) {
                return raw;
            }
            const fr = raw.functionResponse;
            const resp = fr.response;
            if (!isPlainRecord(resp)) return raw;
            const nextResp: PlainRecord = { ...resp };
            for (const [key, cleanedVal] of Object.entries(fieldMap)) {
                if (hasOwn(nextResp, key) && typeof nextResp[key] === "string") {
                    nextResp[key] = cleanedVal;
                }
            }
            // Preserve thoughtSignature, id, name, parts (inlineData/fileData), and all other fields.
            const nextPart: GooglePart = {
                ...(raw as GooglePart),
                functionResponse: {
                    ...(fr as NonNullable<GooglePart["functionResponse"]>),
                    response: nextResp,
                },
            };
            return nextPart;
        });
        return withUpdatedText(m, replayedText, { rawGoogleParts: nextParts });
    }

    const nextParts = m.rawGoogleParts.map((raw, idx) => {
        const partPatch = patch.parts[String(idx)];
        if (!partPatch || !isPlainRecord(raw) || !isPlainRecord(raw.functionResponse)) {
            return raw;
        }
        const fr = raw.functionResponse;
        let nextResp = fr.response;
        let changed = false;

        if (isPlainRecord(nextResp)) {
            let workingResp: PlainRecord = nextResp;
            if (partPatch.responseFields) {
                let topCloned = false;
                for (const [key, cleanedVal] of Object.entries(partPatch.responseFields)) {
                    if (
                        typeof cleanedVal === "string" &&
                        hasOwn(workingResp, key) &&
                        typeof workingResp[key] === "string"
                    ) {
                        if (!topCloned) {
                            workingResp = { ...workingResp };
                            topCloned = true;
                        }
                        workingResp[key] = cleanedVal;
                        changed = true;
                    }
                }
            }
            if (partPatch.nestedResponse) {
                for (const nested of partPatch.nestedResponse) {
                    const updated = applyNestedStringPatch(workingResp, nested.path, nested.value);
                    if (updated !== workingResp) {
                        workingResp = updated;
                        changed = true;
                    }
                }
            }
            nextResp = workingResp;
        }

        let nextFrParts = fr.parts;
        if (partPatch.frPartTexts && Array.isArray(fr.parts)) {
            let frPartsCloned: unknown[] | undefined;
            for (const [subIdxKey, cleanedVal] of Object.entries(partPatch.frPartTexts)) {
                if (typeof cleanedVal !== "string") continue;
                const subIdx = Number(subIdxKey);
                if (!Number.isInteger(subIdx) || subIdx < 0 || subIdx >= fr.parts.length) continue;
                const sub = fr.parts[subIdx];
                if (!isPlainRecord(sub) || isGoogleMediaFrPart(sub) || typeof sub.text !== "string") {
                    continue;
                }
                if (!frPartsCloned) frPartsCloned = fr.parts.slice();
                frPartsCloned[subIdx] = { ...sub, text: cleanedVal };
                changed = true;
            }
            if (frPartsCloned) nextFrParts = frPartsCloned;
        }

        if (!changed) return raw;
        const nextFr: PlainRecord = {
            ...fr,
            response: nextResp,
        };
        if (nextFrParts !== fr.parts) {
            nextFr.parts = nextFrParts;
        }
        return {
            ...(raw as GooglePart),
            functionResponse: nextFr as NonNullable<GooglePart["functionResponse"]>,
        };
    });
    return withUpdatedText(m, replayedText, { rawGoogleParts: nextParts });
}

function cleanGoogleToolMessage<T extends BiliMessage>(
    m: T,
    cfg: Required<IngestCleanConfig>,
    noiseClean: boolean,
    legacyCr = false,
): { message: T; patch: GoogleResponsePatch; storedValue: string; savedChars: number; redactedCount: number } | undefined {
    if (!Array.isArray(m.rawGoogleParts)) return undefined;
    const partPatchesV1: Record<string, Record<string, string>> = {};
    const partPatchesV2: Record<string, GooglePartPatchV2> = {};
    let needsV2 = false;
    let totalSaved = 0;
    let totalRedacted = 0;
    let changedFieldCount = 0;
    let singleOrig: string | undefined;
    let singleCleaned: string | undefined;

    const nextParts = m.rawGoogleParts.map((raw, idx) => {
        if (!isPlainRecord(raw) || !isPlainRecord(raw.functionResponse)) {
            return raw;
        }
        const fr = raw.functionResponse;
        let partChanged = false;
        const topFieldMap: Record<string, string> = {};
        const nestedPatches: GoogleNestedStringPatch[] = [];
        const frPartTexts: Record<string, string> = {};

        let nextResp: unknown = fr.response;
        if (isPlainRecord(fr.response)) {
            const visited = new Set<object>();
            const walk = (
                node: unknown,
                path: GooglePathSegment[],
                depth: number,
            ): { value: unknown; changed: boolean } => {
                if (typeof node === "string") {
                    const key = path.at(typeof path.at(-1) === "number" ? -2 : -1);
                    const header = typeof key === "string" && /^(?:(?:proxy-)?authorization|(?:set-)?cookie)$/i.test(key) ? key : undefined;
                    const res = cleanToolOutputText(node, cfg, { noiseClean, legacyCr, header });
                    if (!res.changed) return { value: node, changed: false };
                    if (path.length === 1 && typeof path[0] === "string") {
                        topFieldMap[path[0]] = res.text;
                    } else {
                        nestedPatches.push({ path: [...path], value: res.text });
                        needsV2 = true;
                    }
                    totalSaved += res.savedChars;
                    totalRedacted += res.redactedCount ?? 0;
                    changedFieldCount++;
                    singleOrig = node;
                    singleCleaned = res.text;
                    return { value: res.text, changed: true };
                }
                if (depth >= MAX_JSON_WALK_DEPTH || node === null || typeof node !== "object") {
                    return { value: node, changed: false };
                }
                if (visited.has(node)) return { value: node, changed: false };
                visited.add(node);
                try {
                    if (Array.isArray(node)) {
                        let cloned: unknown[] | undefined;
                        for (let i = 0; i < node.length; i++) {
                            path.push(i);
                            const child = walk(node[i], path, depth + 1);
                            path.pop();
                            if (child.changed) {
                                if (!cloned) cloned = node.slice();
                                cloned[i] = child.value;
                            }
                        }
                        return cloned ? { value: cloned, changed: true } : { value: node, changed: false };
                    }
                    if (isPlainRecord(node)) {
                        const keys = orderedRecordKeys(node, depth === 0);
                        let cloned: PlainRecord | undefined;
                        for (const key of keys) {
                            if (SKIPPED_MEDIA_AND_SIG_KEYS.has(key)) continue;
                            path.push(key);
                            const child = walk(node[key], path, depth + 1);
                            path.pop();
                            if (child.changed) {
                                if (!cloned) cloned = { ...node };
                                cloned[key] = child.value;
                            }
                        }
                        return cloned ? { value: cloned, changed: true } : { value: node, changed: false };
                    }
                    return { value: node, changed: false };
                } finally {
                    visited.delete(node);
                }
            };

            const walked = walk(fr.response, [], 0);
            if (walked.changed) {
                nextResp = walked.value;
                partChanged = true;
            }
        }

        let nextFrParts: unknown = fr.parts;
        if (Array.isArray(fr.parts)) {
            let clonedFrParts: unknown[] | undefined;
            for (let subIdx = 0; subIdx < fr.parts.length; subIdx++) {
                const sub = fr.parts[subIdx];
                if (!isPlainRecord(sub) || isGoogleMediaFrPart(sub) || typeof sub.text !== "string") {
                    continue;
                }
                const res = cleanToolOutputText(sub.text, cfg, { noiseClean, legacyCr });
                if (!res.changed) continue;
                if (!clonedFrParts) clonedFrParts = fr.parts.slice();
                clonedFrParts[subIdx] = { ...sub, text: res.text };
                frPartTexts[String(subIdx)] = res.text;
                needsV2 = true;
                totalSaved += res.savedChars;
                totalRedacted += res.redactedCount ?? 0;
                changedFieldCount++;
                singleOrig = sub.text;
                singleCleaned = res.text;
                partChanged = true;
            }
            if (clonedFrParts) nextFrParts = clonedFrParts;
        }

        if (!partChanged) return raw;
        const idxKey = String(idx);
        const hasTop = Object.keys(topFieldMap).length > 0;
        const hasNested = nestedPatches.length > 0;
        const hasFrParts = Object.keys(frPartTexts).length > 0;
        if (hasTop) partPatchesV1[idxKey] = topFieldMap;
        partPatchesV2[idxKey] = {
            ...(hasTop ? { responseFields: topFieldMap } : {}),
            ...(hasNested ? { nestedResponse: nestedPatches } : {}),
            ...(hasFrParts ? { frPartTexts } : {}),
        };

        const nextFr: PlainRecord = {
            ...fr,
            response: nextResp,
        };
        if (nextFrParts !== fr.parts) {
            nextFr.parts = nextFrParts;
        }
        return {
            ...(raw as GooglePart),
            functionResponse: nextFr as NonNullable<GooglePart["functionResponse"]>,
        };
    });

    if (changedFieldCount === 0) return undefined;

    const { base: baseText, tail: absorbTail } = splitTrailingAbsorbPrompt(readMessageText(m));
    let nextText = projectGoogleResponseText(
        nextParts,
        baseText,
        changedFieldCount === 1 ? singleOrig : undefined,
        changedFieldCount === 1 ? singleCleaned : undefined,
    );
    // Multi-functionResponse fallback: if projection fell back to raw baseText,
    // still clean/redact baseText so no secret leaks via m.text.
    if (nextText === baseText && cfg.redactSecrets) {
        const cleanedBase = cleanToolOutputText(baseText, cfg, { noiseClean: false });
        if (cleanedBase.changed) nextText = cleanedBase.text;
    }

    const patch: GoogleResponsePatch = needsV2
        ? {
              __acpIngestCleanV2: "google-fr",
              parts: partPatchesV2,
              text: nextText,
          }
        : {
              __acpIngestCleanV1: "google-fr",
              parts: partPatchesV1,
              text: nextText,
          };
    return {
        message: withUpdatedText(m, absorbTail ? `${nextText}${absorbTail}` : nextText, { rawGoogleParts: nextParts }),
        patch,
        storedValue: JSON.stringify(patch),
        savedChars: totalSaved,
        redactedCount: totalRedacted,
    };
}

/** Redact fallback or covered Google results without changing whitespace or progress frames. */
export function redactGoogleToolParts(parts: GooglePart[]): GooglePart[] {
    const m = { id: "", role: "tool", contentType: "tool-result", rawGoogleParts: parts } satisfies BiliMessage;
    const cfg = { ...DEFAULT_INGEST_CLEAN_CONFIG, enabled: true, redactSecrets: true };
    return cleanGoogleToolMessage(m, cfg, false)?.message.rawGoogleParts ?? parts;
}

function applyPlainStringToMessage<T extends BiliMessage>(m: T, cleanedText: string): T {
    const extra: Partial<BiliMessage> = {};
    if (isPlainRecord(m.rawAnthropicBlock) && m.rawAnthropicBlock.type === "tool_result") {
        if (typeof m.rawAnthropicBlock.content === "string") {
            extra.rawAnthropicBlock = { ...m.rawAnthropicBlock, content: cleanedText };
        }
    }
    if (
        isPlainRecord(m.rawResponsesItem) &&
        (m.rawResponsesItem.type === "function_call_output" ||
            m.rawResponsesItem.type === "custom_tool_call_output") &&
        typeof m.rawResponsesItem.output === "string"
    ) {
        extra.rawResponsesItem = { ...m.rawResponsesItem, output: cleanedText };
    }
    return withUpdatedText(m, cleanedText, extra);
}

function enforceLedgerBounds(ledger: IngestCleanLedger, maxEntries: number): void {
    if (ledger.seenIds.length > maxEntries) {
        ledger.seenIds = ledger.seenIds.slice(ledger.seenIds.length - maxEntries);
    }
    if (ledger.redactedIds) {
        const redactedCap = Math.max(maxEntries, 16_384);
        if (ledger.redactedIds.length === 0) {
            delete ledger.redactedIds;
        } else if (ledger.redactedIds.length > redactedCap) {
            ledger.redactedIds = ledger.redactedIds.slice(ledger.redactedIds.length - redactedCap);
        }
    }
    const keys = Object.keys(ledger.cleanedById);
    if (keys.length > maxEntries) {
        const dropCount = keys.length - maxEntries;
        for (let i = 0; i < dropCount; i++) {
            delete ledger.cleanedById[keys[i]!];
        }
    }
}

/**
 * Live-zone deterministic tool-output cleaner with Prompt Cache freeze safety:
 * - Previously cleaned ids always deterministically replay their exact cleaned bytes.
 * - Previously sent raw ids (in `alreadySentIds` or `ledger.seenIds`) are never retroactively cleaned.
 * - Only brand-new live-zone `role === "tool"` messages are evaluated for cleaning.
 */
export function applyLiveZoneIngestClean<T extends BiliMessage>(
    messages: readonly T[],
    opts: ApplyIngestCleanOptions = {},
): ApplyIngestCleanResult<T> {
    const cfg = resolveIngestCleanConfig(opts.config);
    const baseLedger = normalizeIngestCleanLedger(opts.ledger);

    if (!cfg.enabled) {
        return {
            messages: messages.slice(),
            ledger: baseLedger,
            cleanedCount: 0,
            replayedCount: 0,
            skippedAlreadySentCount: 0,
            savedChars: 0,
            redactedCount: 0,
        };
    }

    const nextLedger: IngestCleanLedger = {
        cleanedById: { ...baseLedger.cleanedById },
        seenIds: [...baseLedger.seenIds],
        ...(baseLedger.redactedIds && baseLedger.redactedIds.length > 0 ? { redactedIds: [...baseLedger.redactedIds] } : {}),
    };
    const seenSet = new Set<string>(nextLedger.seenIds);
    const redactedSet = new Set<string>(nextLedger.redactedIds ?? []);
    const redactedIds = nextLedger.redactedIds ? [...nextLedger.redactedIds] : [];
    const markRedacted = (id: string): void => {
        if (!redactedSet.has(id)) {
            redactedSet.add(id);
            redactedIds.push(id);
        }
    };
    const alreadySent = opts.alreadySentIds;
    const coveredIds = opts.coveredIds;
    const pruneAbsent = opts.pruneAbsent === true && messages.length > 0;
    if ((coveredIds !== undefined && coveredIds.size > 0) || pruneAbsent) {
        let presentIds: Set<string> | undefined;
        if (pruneAbsent) {
            presentIds = new Set<string>();
            for (let i = 0; i < messages.length; i++) {
                const mid = messages[i]?.id;
                if (typeof mid === "string" && mid.length > 0) presentIds.add(mid);
            }
        }
        for (const key of Object.keys(nextLedger.cleanedById)) {
            const isCovered = coveredIds !== undefined && coveredIds.has(key);
            const isAbsent = presentIds !== undefined && !presentIds.has(key);
            if (!isCovered && !isAbsent) continue;
            // Preserve zero-leak secret redaction across future decompress / re-entry
            // even for legacy ledgers written before `redactedIds` existed.
            const storedVal = nextLedger.cleanedById[key]!;
            if (
                redactedSet.has(key) ||
                storedVal.includes("[REDACTED:") ||
                parseRecleanRecipe(storedVal)?.redacted === true
            ) {
                markRedacted(key);
            }
            delete nextLedger.cleanedById[key];
        }
    }

    const out: T[] = new Array(messages.length);
    let cleanedCount = 0;
    let replayedCount = 0;
    let skippedAlreadySentCount = 0;
    let savedChars = 0;
    let redactedCount = 0;

    for (let i = 0; i < messages.length; i++) {
        const m = messages[i]!;
        const id = m.id;
        const isEligibleTool = m.role === "tool" && !isSyntheticAcpMessage(m);
        const markSeen = (): void => {
            if (isEligibleTool && typeof id === "string" && id.length > 0 && !seenSet.has(id)) {
                seenSet.add(id);
                nextLedger.seenIds.push(id);
            }
        };

        // 0a. Messages already covered by an active compression block are replaced
        // by summaries downstream and never emitted on the wire — skip replaying or
        // caching heavy cleaned payloads for them.
        if (coveredIds !== undefined && typeof id === "string" && id.length > 0 && coveredIds.has(id)) {
            markSeen();
            out[i] = m;
            continue;
        }

        // 0b. Never overwrite a CCR stored placeholder or in-place absorbed
        // summary with raw or stale cleaned bytes (googleToCore keeps
        // rawGoogleParts carrying the original response).
        if (
            typeof m.text === "string" &&
            (isStoredPlaceholderText(m.text) || m.text.startsWith(ABSORBED_SUMMARY_PREFIX))
        ) {
            markSeen();
            out[i] = m;
            continue;
        }

        // 1. Deterministic replay for messages cleaned on first arrival.
        if (typeof id === "string" && id.length > 0 && hasOwn(nextLedger.cleanedById, id)) {
            const stored = nextLedger.cleanedById[id]!;
            const recipe = parseRecleanRecipe(stored);
            if (recipe) {
                const targetMode: "google-fr" | "plain" =
                    recipe.__acpIngestCleanRecleanV1 === "google-fr" && hasGoogleFunctionResponse(m)
                        ? "google-fr"
                        : "plain";
                const rawQuick = quickTargetKey(m, targetMode);
                const cachedReplay = recipeReplayLru.get(rawQuick.key, stored);
                if (cachedReplay !== undefined) {
                    if (cachedReplay.kind === "already-cleaned") {
                        out[i] = m;
                    } else if (cachedReplay.kind === "google-fr") {
                        out[i] = applyGooglePatchToMessage(m, cachedReplay.patch);
                    } else {
                        const { tail: absorbTail } = splitTrailingAbsorbPrompt(readMessageText(m));
                        out[i] = applyPlainStringToMessage(m, absorbTail ? `${cachedReplay.text}${absorbTail}` : cachedReplay.text);
                    }
                    replayedCount++;
                    continue;
                }
                if (
                    recipe.cleanedHash !== undefined &&
                    targetMode === recipe.__acpIngestCleanRecleanV1 &&
                    rawQuick.shortHash === recipe.cleanedHash
                ) {
                    recipeReplayLru.set(rawQuick.key, stored, { kind: "already-cleaned" }, rawQuick.len);
                    out[i] = m;
                    replayedCount++;
                    continue;
                }
                const recipeCfg = recipeToConfig(recipe, cfg.maxLedgerEntries);
                const legacyCr = recipe.progressVersion === undefined;
                if (targetMode === "google-fr") {
                    const replayed = cleanGoogleToolMessage(m, recipeCfg, recipe.noiseClean, legacyCr);
                    if (replayed) {
                        warmRecipeReplayCache(m, replayed.message, "google-fr", stored, { kind: "google-fr", patch: replayed.patch }, rawQuick);
                        out[i] = replayed.message;
                    } else {
                        recipeReplayLru.set(rawQuick.key, stored, { kind: "already-cleaned" }, rawQuick.len);
                        out[i] = m;
                    }
                } else {
                    const rawText = readMessageText(m);
                    if (typeof rawText === "string") {
                        const { base: baseText, tail: absorbTail } = splitTrailingAbsorbPrompt(rawText);
                        const res = cleanToolOutputText(baseText, recipeCfg, { noiseClean: recipe.noiseClean, legacyCr });
                        if (res.changed) {
                            const updatedMsg = applyPlainStringToMessage(m, absorbTail ? `${res.text}${absorbTail}` : res.text);
                            warmRecipeReplayCache(m, updatedMsg, "plain", stored, { kind: "plain", text: res.text }, rawQuick);
                            out[i] = updatedMsg;
                        } else {
                            recipeReplayLru.set(rawQuick.key, stored, { kind: "already-cleaned" }, rawQuick.len);
                            out[i] = m;
                        }
                    } else {
                        out[i] = m;
                    }
                }
                replayedCount++;
                continue;
            }
            const googlePatch = hasGoogleFunctionResponse(m) ? parseGooglePatch(stored) : undefined;
            if (googlePatch) {
                out[i] = applyGooglePatchToMessage(m, googlePatch);
            } else {
                const { tail: absorbTail } = splitTrailingAbsorbPrompt(readMessageText(m));
                out[i] = applyPlainStringToMessage(m, absorbTail ? `${stored}${absorbTail}` : stored);
            }
            replayedCount++;
            continue;
        }

        // 2. Never retroactively clean messages already sent raw to upstream Prompt Cache,
        // EXCEPT previously secret-redacted messages returning to the live zone after a
        // compression block was decompressed (re-redact secrets only, zero plaintext leak).
        const wasSentRaw =
            typeof id === "string" &&
            id.length > 0 &&
            (seenSet.has(id) || (alreadySent !== undefined && alreadySent.has(id)));
        const needsDecompressReRedact =
            wasSentRaw &&
            cfg.redactSecrets &&
            typeof id === "string" &&
            redactedSet.has(id) &&
            isEligibleTool;
        if (wasSentRaw && !needsDecompressReRedact) {
            markSeen();
            if (m.role === "tool") skippedAlreadySentCount++;
            out[i] = m;
            continue;
        }

        // 3. Only register & evaluate actual eligible tool messages (never non-tool or synthetic ACP messages).
        if (!isEligibleTool) {
            out[i] = m;
            continue;
        }
        markSeen();

        const toolName = effectiveToolName(m);
        const noiseClean = !needsDecompressReRedact && !isToolExcludedFromIngestClean(toolName, cfg.excludeTools) &&
            (!m.toolPolicy || !isToolExcludedFromIngestClean(m.toolName, cfg.excludeTools));
        if (!noiseClean && !cfg.redactSecrets) {
            out[i] = m;
            continue;
        }

        if (hasGoogleFunctionResponse(m)) {
            const cleaned = cleanGoogleToolMessage(m, cfg, noiseClean);
            if (cleaned) {
                if (typeof id === "string" && id.length > 0) {
                    const hadRedaction = cleaned.redactedCount > 0;
                    if (cleaned.storedValue.length > MAX_INLINE_CLEANED_ENTRY_CHARS) {
                        const recipeJson = encodeRecleanRecipe("google-fr", cfg, noiseClean, hadRedaction, fingerprintCleanTarget(cleaned.message, "google-fr"));
                        nextLedger.cleanedById[id] = recipeJson;
                        warmRecipeReplayCache(m, cleaned.message, "google-fr", recipeJson, { kind: "google-fr", patch: cleaned.patch });
                    } else {
                        nextLedger.cleanedById[id] = cleaned.storedValue;
                    }
                    if (hadRedaction) markRedacted(id);
                }
                out[i] = cleaned.message;
                cleanedCount++;
                savedChars += cleaned.savedChars;
                redactedCount += cleaned.redactedCount;
                continue;
            }
            out[i] = m;
            continue;
        }

        const rawText = readMessageText(m);
        if (typeof rawText === "string") {
            const { base: baseText, tail: absorbTail } = splitTrailingAbsorbPrompt(rawText);
            const res = cleanToolOutputText(baseText, cfg, { noiseClean });
            if (res.changed) {
                const updatedMsg = applyPlainStringToMessage(m, absorbTail ? `${res.text}${absorbTail}` : res.text);
                if (typeof id === "string" && id.length > 0) {
                    const hadRedaction = (res.redactedCount ?? 0) > 0;
                    if (res.text.length > MAX_INLINE_CLEANED_ENTRY_CHARS) {
                        const recipeJson = encodeRecleanRecipe("plain", cfg, noiseClean, hadRedaction, fingerprintCleanTarget(updatedMsg, "plain"));
                        nextLedger.cleanedById[id] = recipeJson;
                        warmRecipeReplayCache(m, updatedMsg, "plain", recipeJson, { kind: "plain", text: res.text });
                    } else {
                        nextLedger.cleanedById[id] = res.text;
                    }
                    if (hadRedaction) markRedacted(id);
                }
                out[i] = updatedMsg;
                cleanedCount++;
                savedChars += res.savedChars;
                redactedCount += res.redactedCount ?? 0;
                continue;
            }
        }

        out[i] = m;
    }

    if (redactedIds.length > 0) {
        nextLedger.redactedIds = redactedIds;
    } else {
        delete nextLedger.redactedIds;
    }
    enforceLedgerBounds(nextLedger, cfg.maxLedgerEntries);

    return {
        messages: out,
        ledger: nextLedger,
        cleanedCount,
        replayedCount,
        skippedAlreadySentCount,
        savedChars,
        redactedCount,
    };
}
