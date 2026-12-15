import { createHash } from "node:crypto";

export const ANTIGRAVITY_INGEST_EXCLUDE_TOOLS: readonly string[] = Object.freeze([
    "read_file", "view_file", "read", "cat", "open", "get_file",
    "edit_file", "write_file", "multi_edit", "apply_edits",
    "replace_file_content", "multi_replace_file_content", "write_to_file",
    "grep_search", "find_by_name", "batch_search",
    "read_slices", "quick_outline", "inspect", "trace",
    "view_file_outline", "view_code_item", "list_dir",
    "update_steps", "update_focus", "manage_task", "manage_subagents",
    "invoke_subagent", "send_message", "ask_question", "notify_user",
    "enter_plan_mode", "exit_plan_mode",
    "explorer_ask_card", "explorer_show_files_inline",
]);

function extractToolBasename(toolName: string): string {
    const trimmed = toolName.trim().toLowerCase();
    if (!trimmed) return "";
    const parts = trimmed.split(/(?::|\/|\.|__)+/).filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1]! : trimmed;
}

export function isToolExcludedFromIngestClean(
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
        if (/[:/._-]$/.test(pat)) {
            if (full.startsWith(pat) || base.startsWith(pat)) return true;
            continue;
        }
        if (full.startsWith(`${pat}:`) || full.startsWith(`${pat}/`) || full.startsWith(`${pat}.`) || full.startsWith(`${pat}__`)) {
            return true;
        }
        if (/^[a-z0-9][a-z0-9_-]*$/.test(pat) && (full.endsWith(`_${pat}`) || base.endsWith(`_${pat}`))) return true;
    }
    return false;
}

const GIT_DIFF_LINE_RE = /(?:^|\r?\n)(?:diff --git |@@ -)/;
const MAX_STEP3_JSON_PARSE_CHARS = 262_144;
const LARGE_JSON_HEAD_RE = /^(?:\{\s*"[^"\r\n]+"\s*:|\[\s*(?:\{|\[|"|-?\d|true|false|null))/;

export function shouldSkipStep3Cleaning(raw: string): boolean {
    if (typeof raw !== "string" || raw.length === 0) return false;
    if ((raw.includes("diff --git ") || raw.includes("@@ -")) && GIT_DIFF_LINE_RE.test(raw)) {
        return true;
    }
    const trimmed = raw.trim();
    if (trimmed.length >= 2) {
        const first = trimmed.charCodeAt(0);
        const last = trimmed.charCodeAt(trimmed.length - 1);
        if ((first === 0x7b && last === 0x7d) || (first === 0x5b && last === 0x5d)) {
            if (trimmed.length > MAX_STEP3_JSON_PARSE_CHARS) {
                return LARGE_JSON_HEAD_RE.test(trimmed.slice(0, 512));
            }
            try {
                JSON.parse(trimmed);
                return true;
            } catch {
                return false;
            }
        }
    }
    return false;
}

export function isStep3GainWorthwhile(rawLen: number, cleanedLen: number): boolean {
    if (!Number.isFinite(rawLen) || !Number.isFinite(cleanedLen) || rawLen <= 0) return false;
    const saved = rawLen - cleanedLen;
    return saved >= 64 && cleanedLen < rawLen * 0.97;
}

export function buildRawQuickKey(raw: string): string {
    return `${raw.length}:${createHash("sha256").update(raw).digest("base64")}`;
}

const DEFAULT_LRU_CAPACITY = 1024;
const DEFAULT_LRU_MAX_TOTAL_CHARS = 32 * 1024 * 1024;
const MAX_CACHED_INPUT_CHARS = 512 * 1024;

export class IngestCleanLruCache<V> {
    private readonly map = new Map<string, { value: V; chars: number }>();
    private readonly capacity: number;
    private readonly maxTotalChars: number;
    private readonly clone: (v: V) => V;
    private readonly sizeOf: (v: V, rawLen: number) => number;
    private totalChars = 0;

    constructor(
        clone: (v: V) => V,
        capacity = DEFAULT_LRU_CAPACITY,
        maxTotalChars = DEFAULT_LRU_MAX_TOTAL_CHARS,
        sizeOf?: (v: V, rawLen: number) => number,
    ) {
        this.capacity = Math.max(1, Math.floor(capacity));
        this.maxTotalChars = Math.max(1024, Math.floor(maxTotalChars));
        this.clone = clone;
        this.sizeOf = sizeOf ?? ((_v, rawLen) => Math.max(64, rawLen));
    }

    get(rawQuickKey: string, recipeKey: string): V | undefined {
        const key = `${recipeKey}\u0000${rawQuickKey}`;
        const hit = this.map.get(key);
        if (hit === undefined) return undefined;
        this.map.delete(key);
        this.map.set(key, hit);
        return this.clone(hit.value);
    }

    set(rawQuickKey: string, recipeKey: string, value: V, rawLen = 0): void {
        if (rawLen > MAX_CACHED_INPUT_CHARS) return;
        const entryChars = Math.max(64, this.sizeOf(value, rawLen));
        if (entryChars > this.maxTotalChars) return;
        const key = `${recipeKey}\u0000${rawQuickKey}`;
        const existing = this.map.get(key);
        if (existing !== undefined) {
            this.totalChars -= existing.chars;
            this.map.delete(key);
        }
        while (this.map.size >= this.capacity || (this.map.size > 0 && this.totalChars + entryChars > this.maxTotalChars)) {
            const oldest = this.map.entries().next().value;
            if (oldest === undefined) break;
            this.totalChars -= oldest[1].chars;
            this.map.delete(oldest[0]);
        }
        this.map.set(key, { value: this.clone(value), chars: entryChars });
        this.totalChars += entryChars;
    }

    get size(): number {
        return this.map.size;
    }

    clear(): void {
        this.map.clear();
        this.totalChars = 0;
    }
}
