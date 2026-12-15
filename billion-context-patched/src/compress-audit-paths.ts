import type { CoreMessage } from "acp-kernel";
import { normalizeAntigravityToolName } from "./antigravity-tools.js";

const MAX_AUDIT_SCAN_CHARS = 262_144;
const MAX_TOP_PATHS = 6;
const TOOL_CALL_MIN_SCAN_BUDGET = 4096;

const PATH_EXTENSIONS =
    "ts|tsx|mts|cts|js|jsx|mjs|cjs|py|rs|go|java|kt|c|cc|cpp|h|hpp|cs|rb|php|swift|sql|json|jsonc|yaml|yml|toml|md|sh|bash|ps1|psm1|psd1|cmd|bat|vbs|css|scss|html|vue|svelte|env|cfg|ini|xml";

const FILE_PATH_RE = new RegExp(
    `(?<![A-Za-z0-9_@.-])(?:(?:[A-Za-z]:[\\\\/]|\\.{0,2}\\/)?(?:[A-Za-z0-9_@.-]+[\\\\/])+[A-Za-z0-9_.-]+\\.(?:${PATH_EXTENSIONS}))(?::\\d+(?:-\\d+)?)?\\b`,
    "gi",
);

const CJK_FILE_PATH_RE = new RegExp(
    `(?:(?:[A-Za-z]:[\\\\/]|(?<![A-Za-z0-9_@.\\u4e00-\\u9fff-])(?:\\.{0,2}[\\\\/])?)(?:[A-Za-z0-9_@.\\u4e00-\\u9fff-]+[\\\\/])+[A-Za-z0-9_.\\u4e00-\\u9fff-]+\\.(?:${PATH_EXTENSIONS}))(?::\\d+(?:-\\d+)?)?\\b`,
    "gi",
);

const QUOTED_FILE_PATH_RE = new RegExp(
    `[\`"']((?:[A-Za-z]:[\\\\/]|\\.{0,2}[\\\\/])?(?:[^\`"'\\r\\n<>|*?:\\\\/]+[\\\\/])+[^\`"'\\r\\n<>|*?:\\\\/]+\\.(?:${PATH_EXTENSIONS}))(?::\\d+(?:-\\d+)?)?[\`"']`,
    "gi",
);

const QUOTED_PATH_PROSE_NOISE_RE = /[，。；：！？,;]|\s{2,}|\b(?:and|or|the|with|from|into|that|this|were|have)\b/i;

const NON_VERIFYING_TOOL_RE =
    /^(?:read|read_file|view_file|view_file_outline|view_code_item|cat|head|tail|open_file|open|get_file|file_read|read_slices|grep|grep_search|find_by_name|list_dir|glob|batch_search|quick_outline|inspect|trace|analyze|changes|code_actions|checkpoint|edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|multi_edit|patch_file|apply_edits|rename_symbol|delete_file|move_file|rename_file|create_file|search_context|acp_status|acp_retrieve|acp_cache|acp_read_original_image|enter_plan_mode|exit_plan_mode|update_steps|update_focus|ask_question|notify_user|explorer_ask_card|explorer_show_files_inline|open_explorer_browser|reveal_in_explorer|manage_subagents|invoke_subagent|send_message|manage_task|bm_read|bm_search|bm_find|bm_list|bm_context|bm_recent|bm_write|bm_edit|query|get|multi_get|status|metadata)$/i;

const BROAD_LISTING_TOOL_RE =
    /^(?:batch_search|grep|grep_search|find_by_name|list_dir|glob|quick_outline|find_files|list_files|search|ripgrep|rg|analyze|changes|bm_search|bm_find|bm_list|query)$/i;

const TARGETED_WRITE_TOOL_RE =
    /^(?:edit_file|write_file|write_to_file|apply_edits|replace_file_content|multi_replace_file_content|multi_edit|create_file|patch_file|rename_symbol|delete_file|move_file|rename_file|edit|write)$/i;

const TARGETED_READ_TOOL_RE =
    /^(?:read|read_file|view_file|view_file_outline|view_code_item|read_slices|open_file|open|get_file|file_read|cat|head|tail|inspect|trace)$/i;

const GENERIC_BASENAME_BLACKLIST = new Set([
    "index.ts", "index.tsx", "index.js", "index.jsx", "index.mjs", "index.cjs", "index.mts", "index.cts",
    "mod.rs", "lib.rs", "main.rs", "main.ts", "main.js", "main.py", "main.go", "__init__.py",
    "package.json", "tsconfig.json", "readme.md",
    "config.ts", "config.js", "types.ts", "types.js", "utils.ts", "utils.js", "util.ts", "util.js",
    "constants.ts", "constants.js", "helpers.ts", "helpers.js", "schema.ts", "errors.ts", "styles.css",
    "app.ts", "app.tsx",
]);

const FULL_URL_RE = /\b(?:https?|ftp|file):\/\/[^\s"'<>|)`\]]+/gi;
const KNOWN_FILE_EXT_RE = new RegExp(`\\.(?:${PATH_EXTENSIONS})$`, "i");
const SEGMENT_EMBEDDED_EXT_SPACE_RE = new RegExp(`\\.(?:${PATH_EXTENSIONS})\\s`, "i");

export function normalizeBareToolName(toolName?: string): string {
    return normalizeAntigravityToolName(toolName);
}

export function isNonVerifyingTool(toolName?: string): boolean {
    const bare = normalizeBareToolName(toolName);
    return bare.length > 0 && NON_VERIFYING_TOOL_RE.test(bare);
}

function normalizeExtractedPath(raw: string): string | null {
    const withoutLine = raw.replace(/:\d+(?:-\d+)?$/, "");
    let norm = withoutLine.replace(/\\/g, "/").replace(/^\.\//, "");
    if (norm.startsWith("../") || norm.includes("/../")) return null;
    const fullLower = norm.toLowerCase();
    if (
        fullLower.includes("node_modules/") ||
        fullLower.startsWith("http://") ||
        fullLower.startsWith("https://") ||
        fullLower.startsWith("/tmp/") ||
        fullLower.startsWith("tmp/") ||
        fullLower.includes(".gemini/") ||
        fullLower.includes(".agents/") ||
        fullLower.includes(".codex/") ||
        fullLower.includes(".claude/") ||
        fullLower.includes(".system_generated/") ||
        fullLower.includes("agent-transcripts/") ||
        fullLower.includes("browser_sandbox/") ||
        fullLower.endsWith("/skill.md") ||
        fullLower === "skill.md" ||
        ((fullLower.includes("/brain/") || fullLower.startsWith("brain/")) && (fullLower.includes("/scratch/") || fullLower.includes("/steps/")))
    ) {
        return null;
    }
    if (/^[A-Za-z]:\//.test(norm)) {
        const parts = norm.slice(3).split("/").filter(Boolean);
        norm = parts.length > 3 ? parts.slice(-3).join("/") : parts.join("/");
    }
    if (/(?:^|\/)\.{3,}(?:\/|$)/.test(norm)) return null;
    if (!norm.includes("/") || norm.length < 4 || norm.length > 180) return null;
    return norm;
}

function sanitizeTextForPathScan(text: string): string {
    return text
        .replace(/(?<!\\)\\+[nrt](?![A-Za-z0-9_@.-])/g, " ")
        .replace(/(?<!\\)\\+["']/g, " ")
        .replace(/(?<!\\)(\\+)([nrt])/g, (match, slashes: string, _ch: string, offset: number, str: string) => {
            if (offset > 0 && /[A-Za-z0-9_.-]/.test(str[offset - 1]!)) {
                let start = offset - 1;
                const floor = Math.max(0, offset - 64);
                while (start > floor && !/[\s"'<>|()\[\]{},;]/.test(str[start - 1]!)) start--;
                const prevToken = str.slice(start, offset);
                const isDotRelative =
                    prevToken === "." ||
                    prevToken === ".." ||
                    prevToken.endsWith("\\.") ||
                    prevToken.endsWith("\\..");
                if (prevToken.includes("/") || (prevToken.endsWith(".") && !isDotRelative)) {
                    return " ";
                }
                if (!/\.[A-Za-z0-9]{1,8}$/.test(prevToken)) {
                    return match;
                }
                if (KNOWN_FILE_EXT_RE.test(prevToken)) {
                    return " ";
                }
                const afterSlashes = str.slice(offset + slashes.length, offset + slashes.length + 64);
                if (
                    /^[A-Za-z0-9_.-]+\\/.test(afterSlashes) ||
                    (prevToken.includes("\\") && /^[A-Za-z0-9_.-]+\.[A-Za-z0-9]+/.test(afterSlashes))
                ) {
                    return match;
                }
                return " ";
            }
            if (
                offset >= 2
                && str[offset - 1] === ":"
                && /[A-Za-z]/.test(str[offset - 2]!)
                && (offset === 2 || !/[A-Za-z0-9_]/.test(str[offset - 3]!))
            ) {
                return match;
            }
            return " ";
        })
        .replace(FULL_URL_RE, " ")
        .replace(/\\{2,}(?=[A-Za-z0-9_@.\u4e00-\u9fff-])/g, "\\");
}

function mergeSuffixDuplicatePaths(
    counts: Map<string, number>,
    lastSeenIdx: Map<string, number>,
    nonBroadPaths: Set<string>,
): void {
    const byShortest = [...counts.keys()].sort((a, b) => a.length - b.length || a.localeCompare(b));
    for (const shortPath of byShortest) {
        if (!counts.has(shortPath)) continue;
        const suffix = `/${shortPath.toLowerCase()}`;
        let uniqueLong: string | null = null;
        let ambiguous = false;
        for (const candidate of counts.keys()) {
            if (candidate === shortPath || candidate.length <= shortPath.length) continue;
            if (candidate.toLowerCase().endsWith(suffix)) {
                if (uniqueLong !== null) {
                    ambiguous = true;
                    break;
                }
                uniqueLong = candidate;
            }
        }
        if (uniqueLong === null || ambiguous) continue;
        counts.set(uniqueLong, (counts.get(uniqueLong) ?? 0) + (counts.get(shortPath) ?? 0));
        lastSeenIdx.set(
            uniqueLong,
            Math.max(lastSeenIdx.get(uniqueLong) ?? -1, lastSeenIdx.get(shortPath) ?? -1),
        );
        if (nonBroadPaths.has(shortPath)) {
            nonBroadPaths.add(uniqueLong);
            nonBroadPaths.delete(shortPath);
        }
        counts.delete(shortPath);
        lastSeenIdx.delete(shortPath);
    }
}

export function extractTopSourcePaths(messages: readonly CoreMessage[]): string[] {
    const counts = new Map<string, number>();
    const lastSeenIdx = new Map<string, number>();
    const nonBroadPaths = new Set<string>();
    let scanned = 0;
    const perMessageCap = messages.length > 16
        ? Math.max(512, Math.min(24_576, Math.floor(MAX_AUDIT_SCAN_CHARS / messages.length)))
        : MAX_AUDIT_SCAN_CHARS;

    for (let msgIdx = 0; msgIdx < messages.length; msgIdx++) {
        const m = messages[msgIdx]!;
        const isToolCall = m.role === "assistant" && m.contentType === "tool-call";
        if (scanned >= MAX_AUDIT_SCAN_CHARS && !isToolCall) break;
        const text = typeof m.text === "string" ? m.text : "";
        if (text.length === 0) continue;
        const remaining = MAX_AUDIT_SCAN_CHARS - scanned;
        const budget = isToolCall
            ? Math.min(text.length, Math.max(perMessageCap, TOOL_CALL_MIN_SCAN_BUDGET))
            : Math.min(perMessageCap, remaining);
        if (budget <= 0) continue;
        const slice = text.length > budget ? text.slice(0, budget) : text;
        if (remaining > 0) scanned += Math.min(slice.length, remaining);

        const cleanSlice = sanitizeTextForPathScan(slice);
        const seenInMessage = new Set<string>();
        const unquotedSlice = cleanSlice.replace(QUOTED_FILE_PATH_RE, (fullMatch, inner: string) => {
            if (inner.length > 180 || QUOTED_PATH_PROSE_NOISE_RE.test(inner) || SEGMENT_EMBEDDED_EXT_SPACE_RE.test(inner)) {
                return fullMatch;
            }
            const segs = inner.replace(/\\/g, "/").split("/").filter(Boolean);
            if (segs.some((seg) => (seg.match(/ /g)?.length ?? 0) > 2)) {
                return fullMatch;
            }
            const norm = normalizeExtractedPath(inner);
            if (norm) seenInMessage.add(norm);
            return " ".repeat(fullMatch.length);
        });
        for (const pathRe of [FILE_PATH_RE, CJK_FILE_PATH_RE]) {
            pathRe.lastIndex = 0;
            let match: RegExpExecArray | null;
            while ((match = pathRe.exec(unquotedSlice)) !== null) {
                const prevIdx = match.index - 3;
                if (prevIdx >= 0 && unquotedSlice.slice(prevIdx, match.index) === "://") continue;
                const norm = normalizeExtractedPath(match[0]);
                if (!norm || seenInMessage.has(norm)) continue;
                seenInMessage.add(norm);
            }
        }
        if (seenInMessage.size === 0) continue;

        const bareTool = normalizeBareToolName(m.toolName);
        const isBroadToolResult = m.role === "tool" && BROAD_LISTING_TOOL_RE.test(bareTool);
        let weight: number;
        if (isToolCall) {
            if (TARGETED_WRITE_TOOL_RE.test(bareTool) && seenInMessage.size <= 6) weight = 5;
            else if (TARGETED_READ_TOOL_RE.test(bareTool) && seenInMessage.size <= 6) weight = 4;
            else if (seenInMessage.size <= 6) weight = 3;
            else weight = 2;
        } else if (m.role === "tool") {
            weight = isBroadToolResult ? 1 : 2;
        } else if (m.role === "assistant") {
            weight = 2;
        } else {
            weight = 1;
        }

        for (const norm of seenInMessage) {
            counts.set(norm, (counts.get(norm) ?? 0) + weight);
            lastSeenIdx.set(norm, msgIdx);
            if (!isBroadToolResult) nonBroadPaths.add(norm);
        }
    }

    mergeSuffixDuplicatePaths(counts, lastSeenIdx, nonBroadPaths);

    const entries = nonBroadPaths.size >= 2
        ? [...counts.entries()].filter(([p]) => nonBroadPaths.has(p))
        : [...counts.entries()];

    const sorted = entries.sort((a, b) =>
        b[1] - a[1]
        || (lastSeenIdx.get(b[0]) ?? -1) - (lastSeenIdx.get(a[0]) ?? -1)
        || a[0].localeCompare(b[0]));
    if (sorted.length === 0) return [];
    const topScore = sorted[0]![1];
    const minScore = topScore >= 6 ? Math.max(2, Math.ceil(topScore * 0.25)) : 1;
    return sorted
        .filter(([, score]) => score >= minScore)
        .slice(0, MAX_TOP_PATHS)
        .map(([p]) => p);
}

const MAX_BRACE_GROUP_LEN = 512;
const MAX_BRACE_ITEMS = 64;
const MAX_BRACE_ITEM_LEN = 96;
const MAX_BRACE_PREFIX_LEN = 128;
const MAX_BRACE_SUFFIX_LEN = 64;
const MAX_BRACE_GROUPS_PER_EXPR = 4;
const MAX_BRACE_CARTESIAN_CAP = 32;
const MAX_BRACE_EXPANDED_CHARS = 16_384;

function isPathChar(ch: string): boolean {
    const c = ch.charCodeAt(0);
    return (
        (c >= 97 && c <= 122) ||
        (c >= 48 && c <= 57) ||
        c === 95 ||
        c === 64 ||
        c === 46 ||
        c === 47 ||
        c === 45
    );
}

function parseBraceItems(inner: string): string[] | null {
    if (inner.length < 3 || inner.length > MAX_BRACE_GROUP_LEN) return null;
    if (!inner.includes(",") || inner.includes("\n") || inner.includes("\r")) return null;
    const rawItems = inner.split(",");
    if (rawItems.length < 2 || rawItems.length > MAX_BRACE_ITEMS) return null;
    const items: string[] = [];
    for (const raw of rawItems) {
        const item = raw.trim();
        if (item.length === 0 || item.length > MAX_BRACE_ITEM_LEN) return null;
        for (let k = 0; k < item.length; k++) {
            if (!isPathChar(item[k]!)) return null;
        }
        items.push(item);
    }
    return items;
}

export function expandBracePathsForMatch(summaryLower: string): string {
    let pos = 0;
    let cachedClose = -1;
    const expanded: string[] = [];
    let expandedChars = 0;

    while (pos < summaryLower.length && expandedChars < MAX_BRACE_EXPANDED_CHARS) {
        const open = summaryLower.indexOf("{", pos);
        if (open === -1) break;
        if (cachedClose <= open) {
            cachedClose = summaryLower.indexOf("}", open + 1);
            if (cachedClose === -1) break;
        }
        const close = cachedClose;

        const lastInnerOpen = summaryLower.lastIndexOf("{", close - 1);
        if (lastInnerOpen > open) {
            pos = lastInnerOpen;
            continue;
        }

        const firstItems = parseBraceItems(summaryLower.slice(open + 1, close));
        if (!firstItems) {
            pos = close + 1;
            continue;
        }

        let pStart = open;
        const pFloor = Math.max(0, open - MAX_BRACE_PREFIX_LEN);
        while (pStart > pFloor && isPathChar(summaryLower[pStart - 1]!)) pStart--;
        const prefix = summaryLower.slice(pStart, open);

        const segments: Array<string | string[]> = [];
        if (prefix.length > 0) segments.push(prefix);
        segments.push(firstItems);
        let groupCount = 1;
        let hasPathAnchor = prefix.includes("/") || prefix.includes(".");

        let cursor = close + 1;
        while (cursor < summaryLower.length) {
            let sEnd = cursor;
            const sCeil = Math.min(summaryLower.length, cursor + MAX_BRACE_SUFFIX_LEN);
            while (sEnd < sCeil && isPathChar(summaryLower[sEnd]!)) sEnd++;
            if (sEnd > cursor) {
                const lit = summaryLower.slice(cursor, sEnd);
                segments.push(lit);
                if (lit.includes("/") || lit.includes(".")) hasPathAnchor = true;
                cursor = sEnd;
            }
            if (
                groupCount >= MAX_BRACE_GROUPS_PER_EXPR ||
                cursor >= summaryLower.length ||
                summaryLower[cursor] !== "{"
            ) {
                break;
            }
            const nextClose = summaryLower.indexOf("}", cursor + 1);
            if (nextClose === -1) break;
            const nestedOpen = summaryLower.indexOf("{", cursor + 1);
            if (nestedOpen !== -1 && nestedOpen < nextClose) break;
            const nextItems = parseBraceItems(summaryLower.slice(cursor + 1, nextClose));
            if (!nextItems) break;
            segments.push(nextItems);
            groupCount++;
            cursor = nextClose + 1;
        }

        if (hasPathAnchor) {
            const cap = groupCount > 1 ? MAX_BRACE_CARTESIAN_CAP : MAX_BRACE_ITEMS;
            let acc: string[] = [""];
            for (const seg of segments) {
                if (typeof seg === "string") {
                    for (let i = 0; i < acc.length; i++) acc[i] += seg;
                } else {
                    const next: string[] = [];
                    outer: for (const base of acc) {
                        for (const item of seg) {
                            next.push(base + item);
                            if (next.length >= cap) break outer;
                        }
                    }
                    acc = next;
                }
            }
            for (const candidate of acc) {
                if (expandedChars + candidate.length + 1 > MAX_BRACE_EXPANDED_CHARS) break;
                expanded.push(candidate);
                expandedChars += candidate.length + 1;
            }
        }
        pos = cursor;
    }

    return expanded.length > 0 ? `${summaryLower}\n${expanded.join(" ")}` : summaryLower;
}

export function summaryMentionsPath(normalizedSummaryLower: string, filePath: string): boolean {
    const lower = filePath.toLowerCase();
    if (normalizedSummaryLower.includes(lower)) return true;
    const parts = lower.split("/").filter(Boolean);
    if (parts.length >= 2) {
        const lastTwo = `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
        if (normalizedSummaryLower.includes(lastTwo)) return true;
    }
    const base = parts[parts.length - 1];
    if (base && base.length >= 6 && !GENERIC_BASENAME_BLACKLIST.has(base) && normalizedSummaryLower.includes(base)) return true;
    return false;
}
