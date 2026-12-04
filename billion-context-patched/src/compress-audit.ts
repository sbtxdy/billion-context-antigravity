import { detectErrorToolResult, type CoreMessage } from "acp-kernel";
import { redactSecretsInText } from "./secret-redact.js";

type CompressAuditMode = "warn" | "strict";

export interface CompressAuditConfig {
    /** Enable lightweight zero-LLM audit on committed compression blocks. Default false (opt-in). */
    enabled: boolean;
    /** "warn" appends advisory diagnostics without blocking; "strict" refuses critical defects pre-commit. Default "warn". */
    mode: CompressAuditMode;
    /** Ground relative date expressions ("yesterday", "昨天", "last week"...) to explicit ISO dates on new block summaries. Default false. */
    dateGrounding: boolean;
    /** Redact high-confidence credentials in newly committed block summaries before persisting. Default false. */
    redactSecrets: boolean;
    /** Minimum source tokens covered by a block before missing-path and missing-error warnings apply. Default 400. */
    minSourceTokens: number;
    /** Maximum missing paths listed in a single block's receipt warning. Default 4. */
    maxReportedPaths: number;
}

const DEFAULT_COMPRESS_AUDIT_CONFIG: Readonly<Required<CompressAuditConfig>> = Object.freeze({
    enabled: false,
    mode: "warn",
    dateGrounding: false,
    redactSecrets: false,
    minSourceTokens: 400,
    maxReportedPaths: 4,
});

interface DateGroundEntry {
    phrase: string;
    resolved: string;
}

interface DateGroundResult {
    text: string;
    changed: boolean;
    groundedCount: number;
    entries: DateGroundEntry[];
}

type AuditFindingCode =
    | "missing_paths"
    | "missing_error_signal"
    | "hallucinated_refs"
    | "degenerate_summary";

interface AuditFinding {
    code: AuditFindingCode;
    severity: "warn" | "critical";
    message: string;
    details?: string[];
}

interface BlockAuditMetrics {
    sourceTokens: number;
    sourcePaths: number;
    retainedPaths: number;
    pathRetentionRatio: number;
    hadSourceError: boolean;
    errorMentioned: boolean;
    citedRefs: number;
    hallucinatedRefs: number;
}

export interface BlockAuditReport {
    blockId: string;
    passed: boolean;
    warningCount: number;
    criticalCount: number;
    findings: AuditFinding[];
    metrics: BlockAuditMetrics;
}

interface SanitizeSummaryResult {
    summary: string;
    changed: boolean;
    redactedCount: number;
    redactedKinds: string[];
    groundedCount: number;
}

const MAX_AUDIT_SCAN_CHARS = 262_144;
const MAX_TOP_PATHS = 6;

const PATH_EXTENSIONS =
    "ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|c|cc|cpp|h|hpp|cs|rb|php|swift|sql|json|jsonc|yaml|yml|toml|md|sh|bash|ps1|css|scss|html|vue|svelte|env|cfg|ini|xml";

const FILE_PATH_RE = new RegExp(
    `(?<![A-Za-z0-9_@.-])(?:(?:[A-Za-z]:\\\\|\\.{0,2}\\/)?(?:[A-Za-z0-9_@.-]+[\\\\/])+[A-Za-z0-9_.-]+\\.(?:${PATH_EXTENSIONS}))(?::\\d+(?:-\\d+)?)?\\b`,
    "gi",
);

const ERROR_MENTION_RE =
    /\b(?:error|err|fail(?:ed|ure|ing|s)?|exception|panic|crash(?:ed)?|timeout|timed\s+out|broken|bug|fix(?:ed|ing|es)?|reject(?:ed)?|refus(?:ed)?|exit(?:\s+code)?|stack\s*trace|stderr|abort(?:ed)?|enoent|econn\w*|ebusy|eperm|eacces|typeerror|syntaxerror|referenceerror|rangeerror|assert(?:ion)?|regression|rollback|root\s+cause)\b|报错|错误|失败|异常|超时|崩溃|修复|修好|根因|故障|拦截|拒绝|排查|回滚|回归/i;

const REF_TOKEN_RE = /\bm\d{5}\b/g;

const DEGENERATE_ONLY_RE =
    /^(?:todo|tbd|n\/a|none|null|empty|compressed|summary|summary\s+here|see\s+above|same\s+as\s+above|omitted|placeholder|省略|略|同上|见上文|已压缩|无|待补充)$/i;

const ALREADY_DATED_AHEAD_RE = /^\s*(?:[\(\[（【]?\s*\d{4}[-/]\d{2}(?:[-/]\d{2})?)/;

function finiteIntAtLeast(v: unknown, min: number, fallback: number): number {
    return typeof v === "number" && Number.isFinite(v) ? Math.max(min, Math.floor(v)) : fallback;
}

export function resolveCompressAuditConfig(raw?: Partial<CompressAuditConfig>): Required<CompressAuditConfig> {
    if (!raw || typeof raw !== "object") {
        return { ...DEFAULT_COMPRESS_AUDIT_CONFIG };
    }
    return {
        enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_COMPRESS_AUDIT_CONFIG.enabled,
        mode: raw.mode === "strict" || raw.mode === "warn" ? raw.mode : DEFAULT_COMPRESS_AUDIT_CONFIG.mode,
        dateGrounding:
            typeof raw.dateGrounding === "boolean"
                ? raw.dateGrounding
                : DEFAULT_COMPRESS_AUDIT_CONFIG.dateGrounding,
        redactSecrets:
            typeof raw.redactSecrets === "boolean"
                ? raw.redactSecrets
                : DEFAULT_COMPRESS_AUDIT_CONFIG.redactSecrets,
        minSourceTokens: finiteIntAtLeast(raw.minSourceTokens, 0, DEFAULT_COMPRESS_AUDIT_CONFIG.minSourceTokens),
        maxReportedPaths: finiteIntAtLeast(raw.maxReportedPaths, 1, DEFAULT_COMPRESS_AUDIT_CONFIG.maxReportedPaths),
    };
}

// ---------------------------------------------------------------------------
// Relative Date Grounding (deterministic UTC calendar arithmetic)
// ---------------------------------------------------------------------------

interface Ymd {
    year: number;
    month: number; // 1..12
    day: number; // 1..31
}

function parseReferenceDate(ref: Date | string | number): Ymd | null {
    if (typeof ref === "string") {
        const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ref.trim());
        if (m) {
            const year = Number(m[1]);
            const month = Number(m[2]);
            const day = Number(m[3]);
            if (year >= 1970 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
                return { year, month, day };
            }
        }
        const parsed = new Date(ref);
        if (!Number.isFinite(parsed.getTime())) return null;
        return { year: parsed.getFullYear(), month: parsed.getMonth() + 1, day: parsed.getDate() };
    }
    const d = typeof ref === "number" ? new Date(ref) : ref;
    if (!(d instanceof Date) || !Number.isFinite(d.getTime())) return null;
    return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() };
}

function pad2(n: number): string {
    return n < 10 ? `0${n}` : String(n);
}

function formatIsoDay(utcMs: number): string {
    const d = new Date(utcMs);
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function shiftDay(base: Ymd, deltaDays: number): string {
    const ms = Date.UTC(base.year, base.month - 1, base.day + deltaDays);
    return formatIsoDay(ms);
}

function shiftWeekRange(base: Ymd, weekDelta: number): string {
    const baseDate = new Date(Date.UTC(base.year, base.month - 1, base.day));
    // Monday = 0 .. Sunday = 6
    const dow = (baseDate.getUTCDay() + 6) % 7;
    const mondayStart = Date.UTC(base.year, base.month - 1, base.day - dow + weekDelta * 7);
    const sundayEnd = mondayStart + 6 * 86_400_000;
    return `${formatIsoDay(mondayStart)}..${formatIsoDay(sundayEnd)}`;
}

function shiftMonth(base: Ymd, monthDelta: number): string {
    const d = new Date(Date.UTC(base.year, base.month - 1 + monthDelta, 1));
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}`;
}

interface TextSegment {
    text: string;
    isCode: boolean;
}

/** Split text into prose and protected spans (fenced/inline code and bare URLs)
 *  so code literals and links are never altered by relative date grounding. */
function splitCodeSegments(input: string): TextSegment[] {
    const segments: TextSegment[] = [];
    const protectedRe =
        /```[\s\S]*?```|`[^`\n]+`|\b(?:https?|ftp|file):\/\/[^\s"'<>|)`\]，。；：！？（）【】《》、\u201c\u201d\u2018\u2019「」『』]+/gi;
    let cursor = 0;
    let match: RegExpExecArray | null;
    while ((match = protectedRe.exec(input)) !== null) {
        if (match.index > cursor) {
            segments.push({ text: input.slice(cursor, match.index), isCode: false });
        }
        segments.push({ text: match[0], isCode: true });
        cursor = match.index + match[0].length;
    }
    if (cursor < input.length) {
        segments.push({ text: input.slice(cursor), isCode: false });
    }
    return segments;
}

// Single-pass ordered matcher: longer phrases precede shorter ones so "大前天" wins over "前天".
// Guard digits and ordinal `第` before `N天前` so `107天前` / `第2天前` never falsely match.
const RELATIVE_DATE_RE =
    /(大前天|前天|昨天|昨日|今天|今日|明天|明日|后天|上周|本周|下周|上个月|上月|下个月|下月|(?<![\d.第])(\d{1,2})\s*天前|\b(?:yesterday|today|tomorrow)(?:'s)?\b|\b(?:last|this|next)\s+(?:week|month)\b|\b(\d{1,2})\s+days?\s+ago\b)/gi;

/** Compound-word boundary guards preventing Chinese technical/common phrases
 *  (e.g. 版本周期, 当前天数, 线上周期, 以上月份, 本周报, 上周末, 下周会) from being split mid-word. */
const ZH_DATE_COMPOUND_GUARDS: Readonly<Record<string, { before?: RegExp; after?: RegExp }>> = {
    本周: { before: /[版样脚基成文原副]/, after: /[期边围转密全详到报末会刊记]/ },
    上周: { before: /[线网以马赶跟加往向楼桌盘链云]/, after: /[期边围转密全详到报末会刊记]/ },
    下周: { before: /[线网以留剩落写记按在底旗名屏手脚眼私]/, after: /[期边围转密全详到报末会刊记]/ },
    上月: { before: /[线网以桌盘云链]/, after: /[份度薪刊台饼光亮球历租卡费结报均]/ },
    下月: { before: /[线网以桌盘云链私眼]/, after: /[份度薪刊台饼光亮球历租卡费结报均]/ },
    前天: { before: /[当之提目先以面眼早从空向]/, after: /[数线窗梯井堂平花空桥台棚然赋使才地下]/ },
    后天: { before: /[最之以然随背身幕落延滞推往事今先]/, after: /[数性地空台堂门端]/ },
    明天: { before: /[说表声证澄查注标指写列载光透文鲜精聪高开英黎清]/, after: /[数]/ },
    今天: { before: /[古至迄]/, after: /[数]/ },
};

const ZH_DAYS_AGO_AFTER_GUARD = /[后内夕]/;

function isFalsePositiveZhDateMatch(
    phrase: string,
    beforeChar: string,
    afterChar: string,
    zhDays?: string,
): boolean {
    if (zhDays !== undefined) {
        if (beforeChar === "第") return true;
        if (afterChar && ZH_DAYS_AGO_AFTER_GUARD.test(afterChar)) return true;
        return false;
    }
    const guard = ZH_DATE_COMPOUND_GUARDS[phrase];
    if (!guard) return false;
    if (guard.before && beforeChar && guard.before.test(beforeChar)) return true;
    if (guard.after && afterChar && guard.after.test(afterChar)) return true;
    return false;
}

function resolveRelativePhrase(raw: string, zhDaysAgo: string | undefined, enDaysAgo: string | undefined, base: Ymd): string | null {
    if (zhDaysAgo !== undefined) {
        const n = Number(zhDaysAgo);
        return Number.isFinite(n) && n >= 1 && n <= 90 ? shiftDay(base, -n) : null;
    }
    if (enDaysAgo !== undefined) {
        const n = Number(enDaysAgo);
        return Number.isFinite(n) && n >= 1 && n <= 90 ? shiftDay(base, -n) : null;
    }
    switch (raw) {
        case "大前天":
            return shiftDay(base, -3);
        case "前天":
            return shiftDay(base, -2);
        case "昨天":
        case "昨日":
            return shiftDay(base, -1);
        case "今天":
        case "今日":
            return shiftDay(base, 0);
        case "明天":
        case "明日":
            return shiftDay(base, 1);
        case "后天":
            return shiftDay(base, 2);
        case "上周":
            return shiftWeekRange(base, -1);
        case "本周":
            return shiftWeekRange(base, 0);
        case "下周":
            return shiftWeekRange(base, 1);
        case "上个月":
        case "上月":
            return shiftMonth(base, -1);
        case "下个月":
        case "下月":
            return shiftMonth(base, 1);
        default:
            break;
    }
    const lower = raw.toLowerCase().replace(/'s$/, "").replace(/\s+/g, " ");
    switch (lower) {
        case "yesterday":
            return shiftDay(base, -1);
        case "today":
            return shiftDay(base, 0);
        case "tomorrow":
            return shiftDay(base, 1);
        case "last week":
            return shiftWeekRange(base, -1);
        case "this week":
            return shiftWeekRange(base, 0);
        case "next week":
            return shiftWeekRange(base, 1);
        case "last month":
            return shiftMonth(base, -1);
        case "this month":
            return shiftMonth(base, 0);
        case "next month":
            return shiftMonth(base, 1);
        default:
            return null;
    }
}

/**
 * Deterministically ground relative date words in prose segments of a summary
 * into explicit ISO date annotations (e.g. `昨天` → `昨天 (2026-11-30)`).
 * Strictly idempotent and preserves fenced/inline code untouched.
 */
export function groundRelativeDates(
    summary: string,
    referenceDate: Date | string | number,
): DateGroundResult {
    if (typeof summary !== "string" || summary.length === 0) {
        return { text: summary, changed: false, groundedCount: 0, entries: [] };
    }
    const base = parseReferenceDate(referenceDate);
    if (!base) {
        return { text: summary, changed: false, groundedCount: 0, entries: [] };
    }

    const segments = splitCodeSegments(summary);
    const entries: DateGroundEntry[] = [];
    let changed = false;

    const nextSegments = segments.map((seg) => {
        if (seg.isCode) return seg.text;
        RELATIVE_DATE_RE.lastIndex = 0;
        return seg.text.replace(
            RELATIVE_DATE_RE,
            (match, _g1, zhDays: string | undefined, enDays: string | undefined, offset: number, full: string) => {
                const beforeChar = offset > 0 ? full.slice(offset - 1, offset) : "";
                const afterChar = full.slice(offset + match.length, offset + match.length + 1);
                if (isFalsePositiveZhDateMatch(match, beforeChar, afterChar, zhDays)) return match;
                const after = full.slice(offset + match.length, offset + match.length + 28);
                if (ALREADY_DATED_AHEAD_RE.test(after)) return match;
                const resolved = resolveRelativePhrase(match, zhDays, enDays, base);
                if (!resolved) return match;
                changed = true;
                entries.push({ phrase: match, resolved });
                return `${match} (${resolved})`;
            },
        );
    });

    if (!changed) {
        return { text: summary, changed: false, groundedCount: 0, entries: [] };
    }
    return {
        text: nextSegments.join(""),
        changed: true,
        groundedCount: entries.length,
        entries,
    };
}

/**
 * Apply configured pre-commit deterministic sanitizers (secret redaction + relative date grounding)
 * to a newly created or updated block summary.
 */
export function sanitizeBlockSummary(
    summary: string,
    cfg: Partial<CompressAuditConfig>,
    referenceDate: Date | string | number,
): SanitizeSummaryResult {
    const resolved = resolveCompressAuditConfig(cfg);
    let current = summary;
    let redactedCount = 0;
    let redactedKinds: string[] = [];
    let groundedCount = 0;

    if (resolved.redactSecrets) {
        const red = redactSecretsInText(current);
        if (red.changed) {
            current = red.text;
            redactedCount = red.redactedCount;
            redactedKinds = red.kinds;
        }
    }
    if (resolved.dateGrounding) {
        const grd = groundRelativeDates(current, referenceDate);
        if (grd.changed) {
            current = grd.text;
            groundedCount = grd.groundedCount;
        }
    }

    return {
        summary: current,
        changed: current !== summary,
        redactedCount,
        redactedKinds,
        groundedCount,
    };
}

// ---------------------------------------------------------------------------
// Lightweight Deterministic Compress-Side Audit
// ---------------------------------------------------------------------------

function normalizeExtractedPath(raw: string): string | null {
    // Strip trailing :line or :line-line suffix
    const withoutLine = raw.replace(/:\d+(?:-\d+)?$/, "");
    // Normalize separators and strip leading ./ or drive prefix for matching
    let norm = withoutLine.replace(/\\/g, "/").replace(/^\.\//, "");
    // Reject relative parent-traversal import specifiers (e.g. `../paths.mjs`,
    // `../../src/config.ts`) — they are code imports, not concrete repo paths,
    // and their leading `.` sorts ahead of real paths in lexicographic tie-breaks.
    if (norm.startsWith("../") || norm.includes("/../")) return null;
    const fullLower = norm.toLowerCase();
    if (
        fullLower.includes("node_modules/") ||
        fullLower.startsWith("http://") ||
        fullLower.startsWith("https://") ||
        fullLower.startsWith("/tmp/") ||
        fullLower.startsWith("tmp/") ||
        fullLower.includes(".gemini/") ||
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
        // Keep the trailing 3 segments for absolute host paths to avoid matching machine prefixes
        const parts = norm.slice(3).split("/").filter(Boolean);
        norm = parts.length > 3 ? parts.slice(-3).join("/") : parts.join("/");
    }
    // Reject ellipsis / multi-dot pseudo-segments (e.g. `.../ndocs/REPO_MAP.md`)
    if (/(?:^|\/)\.{3,}(?:\/|$)/.test(norm)) return null;
    if (!norm.includes("/") || norm.length < 4 || norm.length > 180) return null;
    return norm;
}

const FULL_URL_RE = /\b(?:https?|ftp|file):\/\/[^\s"'<>|)`\]]+/gi;
const KNOWN_FILE_EXT_RE = new RegExp(`\\.(?:${PATH_EXTENSIONS})$`, "i");

/** Preprocess raw message text before path extraction in strict O(N) linear time:
 *  - Split standalone JSON escape tokens (`\n`, `\r`, `\t`, `\"`, `\'`) and boundary-escaped
 *    `\n`/`\r`/`\t` before relative paths so escaped text like `modified:\nserver\\a.mjs`
 *    or `line1\n\tserver/a.ts` never fuses into phantom `nserver/...`, while preserving
 *    real Windows paths (`C:\node\app.ts`, `src\tests/app.ts`, `D:\\repo\\tests/app.ts`,
 *    and dotted directories like `src\api.v1\tests\auth.ts`, `pkg\foo.bar\runtime\init.ts`).
 *  - Mask full URLs (GitHub links, file:// URIs) after splitting escapes so URL segments
 *    aren't mistaken for local files and trailing `\npath` isn't swallowed.
 *  - Unescape JSON double/multi-backslashes (`d:\\repo\\a.ts` -> `d:\repo\a.ts`) for path matching. */
function sanitizeTextForPathScan(text: string): string {
    return text
        // 1. Standalone JSON escapes (\n, \r, \t not followed by a path-word character) and escaped quotes
        .replace(/(?<!\\)\\+[nrt](?![A-Za-z0-9_@.-])/g, " ")
        .replace(/(?<!\\)\\+["']/g, " ")
        // 2. Boundary escapes before paths (anchored at run start so strictly O(N), zero backtracking)
        .replace(/(?<!\\)(\\+)([nrt])/g, (match, slashes: string, _ch: string, offset: number, str: string) => {
            // Preserve genuine directory separators after plain directory names (e.g. `src\tests/app.ts`,
            // `D:\\repo\\tests/app.ts`) and dotted Windows directories (`src\api.v1\tests\auth.ts`),
            // while splitting when the preceding token already contains `/`, ends in `.` (ellipsis
            // `...\ndocs/...`, sentence `done.\ntests/...`), or has a known file extension (`a.mjs\nserver/b.mjs`).
            if (offset > 0 && /[A-Za-z0-9_.-]/.test(str[offset - 1]!)) {
                let start = offset - 1;
                const floor = Math.max(0, offset - 64);
                while (start > floor && !/[\s"'<>|()\[\]{},;]/.test(str[start - 1]!)) start--;
                const prevToken = str.slice(start, offset);
                // Keep genuine Windows dot-relative segments (`.`, `..`, `src\..`) intact while
                // still splitting ellipses (`...\ndocs/...`) and sentence periods (`done.\ntests/...`).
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
                // Dotted Windows directory segment (e.g. `src\api.v1\tests\auth.ts`,
                // `pkg\foo.bar\runtime\init.ts`, `d:\\repo\\v2.0\\node\\index.ts`):
                // preserve when followed by a Windows path segment (`\...` or leaf file after `\`).
                const afterSlashes = str.slice(offset + slashes.length, offset + slashes.length + 64);
                if (
                    /^[A-Za-z0-9_.-]+\\/.test(afterSlashes) ||
                    (prevToken.includes("\\") && /^[A-Za-z0-9_.-]+\.[A-Za-z0-9]+/.test(afterSlashes))
                ) {
                    return match;
                }
                return " ";
            }
            // Preserve standalone Windows drive roots (e.g. `C:\node\app.ts`, `C:\\node\\app.ts`),
            // while rejecting words ending in `:` like `modified:\nserver/a.mjs`.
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
        // 3. Mask complete URLs after escape splitting so `https://...\nserver/a.ts` keeps `server/a.ts`
        .replace(FULL_URL_RE, " ")
        // 4. Collapse JSON-escaped double/multi backslashes inside Windows paths
        .replace(/\\{2,}(?=[A-Za-z0-9_@.-])/g, "\\");
}

function extractTopSourcePaths(messages: readonly CoreMessage[]): string[] {
    const counts = new Map<string, number>();
    const lastSeenIdx = new Map<string, number>();
    let scanned = 0;
    // Cap per-message scan budget on long histories so every turn from start to end
    // gets scanned even on 100+ message conversations without starving later edits.
    const perMessageCap = messages.length > 16
        ? Math.max(512, Math.min(24_576, Math.floor(MAX_AUDIT_SCAN_CHARS / messages.length)))
        : MAX_AUDIT_SCAN_CHARS;

    for (let msgIdx = 0; msgIdx < messages.length; msgIdx++) {
        const m = messages[msgIdx]!;
        if (scanned >= MAX_AUDIT_SCAN_CHARS) break;
        const text = typeof m.text === "string" ? m.text : "";
        if (text.length === 0) continue;
        const budget = Math.min(perMessageCap, MAX_AUDIT_SCAN_CHARS - scanned);
        const slice = text.length > budget ? text.slice(0, budget) : text;
        scanned += slice.length;

        const cleanSlice = sanitizeTextForPathScan(slice);
        const weight = m.role === "assistant" || m.role === "tool" ? 2 : 1;
        // Count each normalized path at most once per message so a single directory listing
        // or git-status output cannot swamp files repeatedly touched across turns.
        const seenInMessage = new Set<string>();
        FILE_PATH_RE.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = FILE_PATH_RE.exec(cleanSlice)) !== null) {
            // Skip paths immediately preceded by :// (URL paths)
            const prevIdx = match.index - 3;
            if (prevIdx >= 0 && cleanSlice.slice(prevIdx, match.index) === "://") continue;
            const norm = normalizeExtractedPath(match[0]);
            if (!norm || seenInMessage.has(norm)) continue;
            seenInMessage.add(norm);
            counts.set(norm, (counts.get(norm) ?? 0) + weight);
            lastSeenIdx.set(norm, msgIdx);
        }
    }

    const sorted = [...counts.entries()]
        .sort((a, b) =>
            b[1] - a[1]
            || (lastSeenIdx.get(b[0]) ?? -1) - (lastSeenIdx.get(a[0]) ?? -1)
            || a[0].localeCompare(b[0]));
    if (sorted.length === 0) return [];
    const topScore = sorted[0]![1];
    // When core files dominate a multi-turn slice, drop low-frequency directory-listing
    // noise (<25% of the top score) so peripheral files do not pad out Top-N slots.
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
        (c >= 97 && c <= 122) || // a-z
        (c >= 48 && c <= 57) ||  // 0-9
        c === 95 ||              // _
        c === 64 ||              // @
        c === 46 ||              // .
        c === 47 ||              // /
        c === 45                 // -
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

/** Strictly O(N), bounded single-level & chained multi-group brace-path expansion
 *  for summary path matching. Turns compact notations like `specs/code/{a,b}.md`
 *  or `{src,tests}/batch-prune.{ts,test.ts}` into space-separated concrete paths
 *  appended to the search haystack. Non-recursive and capped (multi-group Cartesian
 *  product <= 32) so adversarial inputs cannot amplify time or RAM. */
function expandBracePathsForMatch(summaryLower: string): string {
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

        // If any inner `{` exists before `close`, none of the earlier `{` can form a
        // non-nested `{...}` with `close` — jump straight to the innermost `{` before
        // `close`, keeping the whole scan strictly O(N) even on `{`.repeat(100_000) + `}`.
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

        // Require at least one path anchor (`/` or `.`) on literal segments so
        // non-path brace lists in prose or code blocks are left untouched.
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

function summaryMentionsPath(normalizedSummaryLower: string, filePath: string): boolean {
    const lower = filePath.toLowerCase();
    if (normalizedSummaryLower.includes(lower)) return true;
    const parts = lower.split("/").filter(Boolean);
    if (parts.length >= 2) {
        const lastTwo = `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
        if (normalizedSummaryLower.includes(lastTwo)) return true;
    }
    const base = parts[parts.length - 1];
    if (base && base.length >= 6 && normalizedSummaryLower.includes(base)) return true;
    return false;
}

function detectDegenerateSummary(summary: string): string | null {
    const trimmed = summary.trim();
    if (trimmed.length === 0) return "summary is empty";

    const stripped = trimmed
        .replace(/[`*_~#>[\]().,:;!?\-–—…\s]+/g, "")
        .trim();
    if (stripped.length < 12) {
        return `summary contains only ${stripped.length} substantive character(s)`;
    }
    if (DEGENERATE_ONLY_RE.test(trimmed.replace(/[.…!?\s]+$/g, ""))) {
        return "summary is a bare placeholder phrase";
    }

    // Detect heavy line/sentence repetition (e.g., stuck decoding loops)
    const lines = trimmed
        .split(/\n+/)
        .map((l) => l.trim().toLowerCase())
        .filter((l) => l.length >= 12);
    if (lines.length >= 4) {
        const freq = new Map<string, number>();
        let maxRep = 0;
        for (const l of lines) {
            const c = (freq.get(l) ?? 0) + 1;
            freq.set(l, c);
            if (c > maxRep) maxRep = c;
        }
        if (maxRep >= 4 && maxRep / lines.length >= 0.6) {
            return `summary repeats the same line ${maxRep}/${lines.length} times`;
        }
    }
    return null;
}

interface AuditBlockOptions {
    config?: Partial<CompressAuditConfig>;
    knownRefs?: ReadonlySet<string>;
    sourceTokens?: number;
}

/**
 * Run fast, deterministic, zero-LLM quality checks on a compressed block summary
 * against the source messages it covers.
 */
export function auditCompressedBlock(
    blockId: string,
    summary: string,
    coveredMessages: readonly CoreMessage[],
    opts: AuditBlockOptions = {},
): BlockAuditReport {
    const cfg = resolveCompressAuditConfig(opts.config);
    const findings: AuditFinding[] = [];

    const sourceTokens =
        typeof opts.sourceTokens === "number" && Number.isFinite(opts.sourceTokens)
            ? Math.max(0, Math.floor(opts.sourceTokens))
            : coveredMessages.reduce((n, m) => n + Math.ceil((m.text?.length ?? 0) / 4), 0);

    // 1. Degenerate / placeholder summary check (critical)
    const degenerateReason = detectDegenerateSummary(summary);
    if (degenerateReason) {
        findings.push({
            code: "degenerate_summary",
            severity: "critical",
            message: degenerateReason,
        });
    }

    // 2. Hallucinated mNNNNN reference check
    const citedRefsSet = new Set<string>();
    REF_TOKEN_RE.lastIndex = 0;
    let refMatch: RegExpExecArray | null;
    while ((refMatch = REF_TOKEN_RE.exec(summary)) !== null) {
        citedRefsSet.add(refMatch[0]);
    }
    const hallucinated: string[] = [];
    if (opts.knownRefs && opts.knownRefs.size > 0 && citedRefsSet.size > 0) {
        for (const ref of citedRefsSet) {
            if (!opts.knownRefs.has(ref)) hallucinated.push(ref);
        }
        if (hallucinated.length > 0) {
            const isCritical =
                hallucinated.length >= 3 ||
                (hallucinated.length >= 2 && hallucinated.length === citedRefsSet.size);
            findings.push({
                code: "hallucinated_refs",
                severity: isCritical ? "critical" : "warn",
                message: `cited unknown ref(s): ${hallucinated.slice(0, 4).join(", ")}`,
                details: hallucinated,
            });
        }
    }

    // 3. Key file-path anchor retention check
    const topPaths = extractTopSourcePaths(coveredMessages);
    const normalizedSummaryLower = expandBracePathsForMatch(summary.replace(/\\/g, "/").toLowerCase());
    const missingPaths: string[] = [];
    let retainedPaths = 0;
    for (const p of topPaths) {
        if (summaryMentionsPath(normalizedSummaryLower, p)) {
            retainedPaths++;
        } else {
            missingPaths.push(p);
        }
    }
    const pathRetentionRatio = topPaths.length > 0 ? retainedPaths / topPaths.length : 1;
    if (
        sourceTokens >= cfg.minSourceTokens &&
        topPaths.length >= 2 &&
        (pathRetentionRatio < 0.4 || (missingPaths.length >= 2 && pathRetentionRatio < 0.5))
    ) {
        const listed = missingPaths.slice(0, cfg.maxReportedPaths);
        findings.push({
            code: "missing_paths",
            severity: "warn",
            message: `missing key path(s): ${listed.join(", ")}`,
            details: listed,
        });
    }

    // 4. Error / failure signal retention check
    let hadSourceError = false;
    for (const m of coveredMessages) {
        if (m.role !== "tool") continue;
        const text = typeof m.text === "string" ? m.text : "";
        if (text.length === 0) continue;
        if (detectErrorToolResult(text, m.toolName).isError) {
            hadSourceError = true;
            break;
        }
    }
    const errorMentioned = ERROR_MENTION_RE.test(summary);
    if (sourceTokens >= cfg.minSourceTokens && hadSourceError && !errorMentioned) {
        findings.push({
            code: "missing_error_signal",
            severity: "warn",
            message: "covered range contained tool error/failure output not reflected in summary",
        });
    }

    let warningCount = 0;
    let criticalCount = 0;
    for (const f of findings) {
        if (f.severity === "critical") criticalCount++;
        else warningCount++;
    }

    return {
        blockId,
        passed: criticalCount === 0,
        warningCount,
        criticalCount,
        findings,
        metrics: {
            sourceTokens,
            sourcePaths: topPaths.length,
            retainedPaths,
            pathRetentionRatio,
            hadSourceError,
            errorMentioned,
            citedRefs: citedRefsSet.size,
            hallucinatedRefs: hallucinated.length,
        },
    };
}

/** Pick the newest reasonable message timestamp as reference date, falling back to nowMs. */
export function resolveReferenceDateForMessages(
    messages: readonly CoreMessage[],
    nowMs: number = Date.now(),
): number {
    let latest = 0;
    for (const m of messages) {
        const ts = (m as { timestamp?: unknown }).timestamp;
        if (typeof ts === "number" && Number.isFinite(ts) && ts > 946_684_800_000 && ts < 4_102_444_800_000) {
            if (ts > latest) latest = ts;
        }
    }
    return latest > 0 ? latest : nowMs;
}

/** Model-facing receipt note for advisory audit warnings (never emitted when all clean). */
export function formatAuditReceipt(
    reports: readonly BlockAuditReport[],
    opts?: { blockOpsEnabled?: boolean },
): string {
    const flagged = reports.filter((r) => r.findings.length > 0);
    if (flagged.length === 0) return "";
    const lines = flagged.map((r) => {
        const summary = r.findings.map((f) => `${f.code}: ${f.message}`).join("; ");
        return `[compress-audit] ${r.blockId}: ${summary}`;
    });
    const tools = opts?.blockOpsEnabled === true
        ? "search_context/decompress or acp_rewrite"
        : "search_context/decompress";
    return `\n${lines.join("\n")}\n(Audit is advisory — use ${tools} if any omitted detail is still needed.)`;
}

/** Log-safe summary (codes and counts only — never echoes business text or paths, #1718). */
export function formatAuditLogSummary(reports: readonly BlockAuditReport[]): string {
    const flagged = reports.filter((r) => r.findings.length > 0);
    if (flagged.length === 0) return "";
    return flagged
        .map((r) => {
            const codes = r.findings.map((f) => `${f.severity}:${f.code}`).join(",");
            return `${r.blockId}(${codes}; paths=${r.metrics.retainedPaths}/${r.metrics.sourcePaths})`;
        })
        .join(" ");
}
