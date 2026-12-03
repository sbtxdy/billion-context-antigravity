import { ABSORBED_SUMMARY_PREFIX, isStoredPlaceholderText } from "acp-kernel";
import type { BiliMessage, GooglePart } from "acp-kernel/wire";
import { redactSecretsInText } from "./secret-redact.js";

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
    excludeTools: [
        "read_file",
        "view_file",
        "read",
        "cat",
        "open",
        "get_file",
        "edit_file",
        "write_file",
        "multi_edit",
        "apply_edits",
    ],
    maxLedgerEntries: 4000,
    redactSecrets: false,
});

interface IngestCleanLedger {
    /** Message id -> deterministic cleaned text or serialized Google response patch JSON. */
    cleanedById: Record<string, string>;
    /** Bounded FIFO list of observed raw message ids (already seen / sent upstream). */
    seenIds: string[];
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

interface GoogleResponsePatch {
    __acpIngestCleanV1: "google-fr";
    parts: Record<string, Record<string, string>>;
    text: string;
}

const PRIORITY_RESPONSE_FIELDS = ["output", "result", "stdout", "stderr", "content", "text"] as const;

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
    if (!raw || typeof raw !== "object") {
        return {
            ...DEFAULT_INGEST_CLEAN_CONFIG,
            excludeTools: [...DEFAULT_INGEST_CLEAN_CONFIG.excludeTools],
        };
    }
    const excludeTools = Array.isArray(raw.excludeTools)
        ? raw.excludeTools.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        : [...DEFAULT_INGEST_CLEAN_CONFIG.excludeTools];
    const ratioRaw = raw.minSavedRatio;
    const minSavedRatio =
        typeof ratioRaw === "number" && Number.isFinite(ratioRaw)
            ? Math.min(1, Math.max(0, ratioRaw))
            : DEFAULT_INGEST_CLEAN_CONFIG.minSavedRatio;

    return {
        enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_INGEST_CLEAN_CONFIG.enabled,
        minChars: finiteIntAtLeast(raw.minChars, 0, DEFAULT_INGEST_CLEAN_CONFIG.minChars),
        maxConsecutiveBlankLines: finiteIntAtLeast(
            raw.maxConsecutiveBlankLines,
            0,
            DEFAULT_INGEST_CLEAN_CONFIG.maxConsecutiveBlankLines,
        ),
        repeatLineThreshold: finiteIntAtLeast(
            raw.repeatLineThreshold,
            2,
            DEFAULT_INGEST_CLEAN_CONFIG.repeatLineThreshold,
        ),
        minSavedChars: finiteIntAtLeast(raw.minSavedChars, 0, DEFAULT_INGEST_CLEAN_CONFIG.minSavedChars),
        minSavedRatio,
        excludeTools,
        maxLedgerEntries: finiteIntAtLeast(
            raw.maxLedgerEntries,
            1,
            DEFAULT_INGEST_CLEAN_CONFIG.maxLedgerEntries,
        ),
        redactSecrets:
            typeof raw.redactSecrets === "boolean"
                ? raw.redactSecrets
                : DEFAULT_INGEST_CLEAN_CONFIG.redactSecrets,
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
    return { cleanedById, seenIds };
}

function extractToolBasename(toolName: string): string {
    const trimmed = toolName.trim().toLowerCase();
    if (!trimmed) return "";
    const parts = trimmed.split(/(?::|\/|\.|__)+/).filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1]! : trimmed;
}

function isToolExcludedFromIngestClean(
    toolName: string | undefined,
    excludeTools: readonly string[],
): boolean {
    if (!toolName || excludeTools.length === 0) return false;
    const full = toolName.trim().toLowerCase();
    if (!full) return false;
    const base = extractToolBasename(full);
    for (const rawPat of excludeTools) {
        const pat = rawPat.trim().toLowerCase();
        if (!pat) continue;
        if (pat.endsWith("*")) {
            const prefix = pat.slice(0, -1);
            if (prefix.length === 0 || full.startsWith(prefix) || base.startsWith(prefix)) return true;
            continue;
        }
        if (full === pat || base === pat) return true;
        if (
            pat.endsWith(":") ||
            pat.endsWith("/") ||
            pat.endsWith(".") ||
            pat.endsWith("_") ||
            pat.endsWith("-")
        ) {
            if (full.startsWith(pat) || base.startsWith(pat)) return true;
            continue;
        }
        if (
            full.startsWith(`${pat}:`) ||
            full.startsWith(`${pat}/`) ||
            full.startsWith(`${pat}.`) ||
            full.startsWith(`${pat}__`)
        ) {
            return true;
        }
    }
    return false;
}

/** Deterministic, lossless-semantics cleaner + optional credential redactor for tool outputs. */
function cleanToolOutputText(
    text: string,
    cfg: Partial<IngestCleanConfig> = DEFAULT_INGEST_CLEAN_CONFIG,
    opts?: { noiseClean?: boolean },
): CleanTextResult {
    const resolved = resolveIngestCleanConfig(cfg);
    if (typeof text !== "string") {
        return { text, changed: false, savedChars: 0, redactedCount: 0 };
    }

    const runNoiseClean = opts?.noiseClean !== false && text.length >= resolved.minChars;
    let working = text;
    let noiseChanged = false;

    if (runNoiseClean) {
        // 1. Strip ANSI CSI, OSC, charset and single-char ESC control sequences.
        let s = text.replace(ANSI_ESCAPE_RE, "");

        // 2. Normalize CRLF and fold residual CR progress-bar overwrite frames.
        s = s.replace(/\r\n/g, "\n");
        const rawLines = s.split("\n");
        const crFoldedLines: string[] = new Array(rawLines.length);
        for (let i = 0; i < rawLines.length; i++) {
            const line = rawLines[i]!;
            if (!line.includes("\r")) {
                crFoldedLines[i] = line;
                continue;
            }
            const segments = line.split("\r");
            let chosen = "";
            for (let j = segments.length - 1; j >= 0; j--) {
                if (segments[j]!.length > 0) {
                    chosen = segments[j]!;
                    break;
                }
            }
            crFoldedLines[i] = chosen;
        }

        // 3. Fold consecutive identical non-blank lines (>= repeatLineThreshold).
        const dedupedLines: string[] = [];
        for (let i = 0; i < crFoldedLines.length; ) {
            const line = crFoldedLines[i]!;
            if (line.trim().length === 0) {
                dedupedLines.push(line);
                i++;
                continue;
            }
            let j = i + 1;
            while (j < crFoldedLines.length && crFoldedLines[j] === line) {
                j++;
            }
            const count = j - i;
            if (count >= resolved.repeatLineThreshold) {
                dedupedLines.push(line);
                dedupedLines.push(`... [repeated ${count - 1} more times]`);
            } else {
                for (let k = 0; k < count; k++) dedupedLines.push(line);
            }
            i = j;
        }

        // 4. Compress excessive consecutive blank lines.
        const finalLines: string[] = [];
        let blankRun = 0;
        for (const line of dedupedLines) {
            if (line.trim().length === 0) {
                blankRun++;
                if (blankRun <= resolved.maxConsecutiveBlankLines) {
                    finalLines.push(line);
                }
            } else {
                blankRun = 0;
                finalLines.push(line);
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
        const red = redactSecretsInText(working);
        if (red.changed) {
            working = red.text;
            redactedCount = red.redactedCount;
        }
    }

    if (!noiseChanged && redactedCount === 0) {
        return { text, changed: false, savedChars: 0, redactedCount: 0 };
    }

    return {
        text: working,
        changed: true,
        savedChars: Math.max(0, text.length - working.length),
        redactedCount,
    };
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

function orderedStringKeys(obj: PlainRecord): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const k of PRIORITY_RESPONSE_FIELDS) {
        if (hasOwn(obj, k) && typeof obj[k] === "string") {
            seen.add(k);
            out.push(k);
        }
    }
    const rest = Object.keys(obj)
        .filter((k) => !seen.has(k) && typeof obj[k] === "string")
        .sort();
    out.push(...rest);
    return out;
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

function parseGooglePatch(stored: string): GoogleResponsePatch | undefined {
    if (!stored.startsWith("{")) return undefined;
    try {
        const parsed: unknown = JSON.parse(stored);
        if (
            isPlainRecord(parsed) &&
            parsed.__acpIngestCleanV1 === "google-fr" &&
            isPlainRecord(parsed.parts) &&
            typeof parsed.text === "string"
        ) {
            return parsed as unknown as GoogleResponsePatch;
        }
    } catch {
        return undefined;
    }
    return undefined;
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

function cleanGoogleToolMessage<T extends BiliMessage>(
    m: T,
    cfg: Required<IngestCleanConfig>,
    noiseClean: boolean,
): { message: T; storedValue: string; savedChars: number; redactedCount: number } | undefined {
    if (!Array.isArray(m.rawGoogleParts)) return undefined;
    const partPatches: Record<string, Record<string, string>> = {};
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
        const resp = fr.response;
        if (!isPlainRecord(resp)) return raw;
        const keys = orderedStringKeys(resp);
        if (keys.length === 0) return raw;

        let partChanged = false;
        let nextResp: PlainRecord | undefined;
        const fieldMap: Record<string, string> = {};

        for (const key of keys) {
            const val = resp[key];
            if (typeof val !== "string") continue;
            const res = cleanToolOutputText(val, cfg, { noiseClean });
            if (!res.changed) continue;
            if (!nextResp) nextResp = { ...resp };
            nextResp[key] = res.text;
            fieldMap[key] = res.text;
            totalSaved += res.savedChars;
            totalRedacted += res.redactedCount ?? 0;
            changedFieldCount++;
            singleOrig = val;
            singleCleaned = res.text;
            partChanged = true;
        }

        if (!partChanged || !nextResp) return raw;
        partPatches[String(idx)] = fieldMap;
        return {
            ...(raw as GooglePart),
            functionResponse: {
                ...(fr as NonNullable<GooglePart["functionResponse"]>),
                response: nextResp,
            },
        };
    });

    if (changedFieldCount === 0) return undefined;

    const { base: baseText, tail: absorbTail } = splitTrailingAbsorbPrompt(readMessageText(m));
    const nextText = projectGoogleResponseText(
        nextParts,
        baseText,
        changedFieldCount === 1 ? singleOrig : undefined,
        changedFieldCount === 1 ? singleCleaned : undefined,
    );
    const patch: GoogleResponsePatch = {
        __acpIngestCleanV1: "google-fr",
        parts: partPatches,
        text: nextText,
    };
    return {
        message: withUpdatedText(m, absorbTail ? `${nextText}${absorbTail}` : nextText, { rawGoogleParts: nextParts }),
        storedValue: JSON.stringify(patch),
        savedChars: totalSaved,
        redactedCount: totalRedacted,
    };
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
    };
    const seenSet = new Set<string>(nextLedger.seenIds);
    const alreadySent = opts.alreadySentIds;

    const out: T[] = new Array(messages.length);
    let cleanedCount = 0;
    let replayedCount = 0;
    let skippedAlreadySentCount = 0;
    let savedChars = 0;
    let redactedCount = 0;

    for (let i = 0; i < messages.length; i++) {
        const m = messages[i]!;
        const id = m.id;

        // 0. Never overwrite a CCR stored placeholder or in-place absorbed
        // summary with raw or stale cleaned bytes (googleToCore keeps
        // rawGoogleParts carrying the original response).
        if (
            typeof m.text === "string" &&
            (isStoredPlaceholderText(m.text) || m.text.startsWith(ABSORBED_SUMMARY_PREFIX))
        ) {
            if (typeof id === "string" && id.length > 0 && !seenSet.has(id)) {
                seenSet.add(id);
                nextLedger.seenIds.push(id);
            }
            out[i] = m;
            continue;
        }

        // 1. Deterministic replay for messages cleaned on first arrival.
        if (typeof id === "string" && id.length > 0 && hasOwn(nextLedger.cleanedById, id)) {
            const stored = nextLedger.cleanedById[id]!;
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

        // 2. Never retroactively clean messages already sent raw to upstream Prompt Cache.
        const wasSentRaw =
            typeof id === "string" &&
            id.length > 0 &&
            (seenSet.has(id) || (alreadySent !== undefined && alreadySent.has(id)));
        if (wasSentRaw) {
            if (!seenSet.has(id)) {
                seenSet.add(id);
                nextLedger.seenIds.push(id);
            }
            if (m.role === "tool") skippedAlreadySentCount++;
            out[i] = m;
            continue;
        }

        // 3. Brand-new live-zone message: record as seen so future turns never retroactively clean it.
        if (typeof id === "string" && id.length > 0) {
            seenSet.add(id);
            nextLedger.seenIds.push(id);
        }

        if (m.role !== "tool" || isSyntheticAcpMessage(m)) {
            out[i] = m;
            continue;
        }

        const toolName = effectiveToolName(m);
        const noiseClean = !isToolExcludedFromIngestClean(toolName, cfg.excludeTools);
        if (!noiseClean && !cfg.redactSecrets) {
            out[i] = m;
            continue;
        }

        if (hasGoogleFunctionResponse(m)) {
            const cleaned = cleanGoogleToolMessage(m, cfg, noiseClean);
            if (cleaned) {
                if (typeof id === "string" && id.length > 0) {
                    nextLedger.cleanedById[id] = cleaned.storedValue;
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
                if (typeof id === "string" && id.length > 0) {
                    nextLedger.cleanedById[id] = res.text;
                }
                out[i] = applyPlainStringToMessage(m, absorbTail ? `${res.text}${absorbTail}` : res.text);
                cleanedCount++;
                savedChars += res.savedChars;
                redactedCount += res.redactedCount ?? 0;
                continue;
            }
        }

        out[i] = m;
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
