import {
    detectErrorToolResult, indexToRef, refToIndex, visibleBlockAnchor,
    type CompressionBlock, type CoreMessage,
} from "acp-kernel";
import { redactSecretsInText } from "./secret-redact.js";
import {
    expandBracePathsForMatch,
    extractTopSourcePaths,
    isNonVerifyingTool,
    summaryMentionsPath,
} from "./compress-audit-paths.js";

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
    | "missing_open_objectives"
    | "missing_error_signal"
    | "false_resolution_risk"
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

const ERROR_MENTION_RE =
    /\b(?:errors?|err|fail(?:ed|ure|ing|s)?|flak(?:e[ds]?|y|ing)|exception|panic|crash(?:ed)?|timeout|timed\s+out|broken|bug|fix(?:ed|ing|es)?|reject(?:ed)?|refus(?:ed)?|exit(?:\s+code)?|stack\s*trace|stderr|abort(?:ed)?|enoent|econn\w*|ebusy|eperm|eacces|typeerror|syntaxerror|referenceerror|rangeerror|assert(?:ion)?|regression|rollback|root\s+cause)\b|报错|错误|失败|异常|超时|崩溃|修复|修好|根因|故障|拦截|拒绝|排查|回滚|回归|抖动|偶发|未通过/i;

const AUDIT_VERIFICATION_HEADER_RE = /^\s*(?:#{1,4}\s*)?Verification\s*&\s*Errors\s*:?\s*$/gim;
const SUMMARY_BENIGN_ZERO_ERROR_RE =
    /\b(?:0|zero|no)\s+(?:errors?|failures?|warnings?)\b|无报错|零错误|0\s*个?(?:错误|报错|失败)/gi;

function hasSummaryErrorMention(summary: string): boolean {
    const cleaned = summary
        .replace(AUDIT_VERIFICATION_HEADER_RE, " ")
        .replace(SUMMARY_BENIGN_ZERO_ERROR_RE, " ");
    return ERROR_MENTION_RE.test(cleaned);
}

const VERIFIED_PASS_CLAIM_RE =
    /\b(?:all\s+(?:tests?|checks?)\s+pass(?:ed|ing)?|tests?\s+(?:now\s+)?pass(?:ed|ing)?|build\s+(?:now\s+)?(?:passed|succeeded)|verified\s+(?:fixed|passing|green)|passing\s+now)\b|全部通过|测试(?:已)?通过|验证(?:已)?通过|构建(?:已)?通过|校验(?:已)?通过/i;

const RESOLUTION_CLAIM_RE =
    /\b(?:fixed|resolved|solved|repaired|bug\s+fixed|issue\s+(?:is\s+)?(?:fixed|resolved))\b|已修复|已修好|已解决|修复完成|问题已闭环/i;

const UNRESOLVED_QUALIFIER_RE =
    /\b(?:unresolved|still\s+fail(?:s|ed|ing)?|still\s+broken|not\s+(?:yet\s+)?(?:fixed|resolved|verified|tested|passing)|remaining\s+(?:error|failure|issue|bug)s?|unverified|pending\s+(?:fix|verification|retest|test)|blocked|open\s+(?:bug|issue|error|failure))\b|未修复|未解决|仍(?:然)?(?:报错|失败|挂|存在)|待(?:修复|验证|重跑|排查)|尚未(?:验证|通过|修复)|未验证|阻塞/i;

const FAILURE_OCCURRENCE_RE =
    /\b(?:fail(?:ed|ure|ing|s)?|exception|panic|crash(?:ed)?|timeout|timed\s+out|broken|exit(?:\s+code)?\s*[1-9]|stack\s*trace|stderr|abort(?:ed)?|enoent|econn\w*|ebusy|eperm|eacces|typeerror|syntaxerror|referenceerror|rangeerror|assert(?:ion)?|regression|rollback)\b|报错|失败|异常|超时|崩溃|故障|回滚|回归/i;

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
        const trimmed = ref.trim();
        const hasExplicitTz = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(trimmed);
        if (!hasExplicitTz) {
            const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
            if (m) {
                const year = Number(m[1]);
                const month = Number(m[2]);
                const day = Number(m[3]);
                if (year >= 1970 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
                    return { year, month, day };
                }
            }
        }
        const parsed = new Date(trimmed);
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

const MS_PER_DAY = 86_400_000;
const LEADING_DATE_HEADER_LABEL_RE =
    /^(?:Date|Time|Timestamp|Occurred|Updated|Created|Log(?:\s+Date)?|日期|日志日期)\s*[:：]\s*(.+)$/i;
const LEADING_ISO_DATE_PREFIX_RE =
    /^\[?(\d{4}-\d{2}-\d{2})(?:[T\s]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?\]?(?:\s|$|[—–\-|])/;
const ISO_DATE_SCAN_RE = /\b(\d{4})-(\d{2})-(\d{2})\b/g;

function parseValidIsoDayUtcMs(year: number, month: number, day: number): number | null {
    if (year < 1970 || month < 1 || month > 12 || day < 1 || day > 31) return null;
    const ms = Date.UTC(year, month - 1, day);
    const d = new Date(ms);
    if (d.getUTCFullYear() !== year || d.getUTCMonth() + 1 !== month || d.getUTCDate() !== day) {
        return null;
    }
    return ms;
}

function extractLeadingHeaderDateUtcMs(summary: string): number | null {
    const head = summary.slice(0, 320);
    const rawLines = head.split(/\r?\n/);
    const nonEmpty: string[] = [];
    for (const raw of rawLines) {
        const trimmed = raw.trim();
        if (trimmed.length > 0) {
            nonEmpty.push(trimmed);
            if (nonEmpty.length >= 3) break;
        }
    }
    for (let idx = 0; idx < nonEmpty.length; idx++) {
        const line = nonEmpty[idx]!;
        const isMatchedHeader =
            LEADING_DATE_HEADER_LABEL_RE.test(line) ||
            (idx === 0 && LEADING_ISO_DATE_PREFIX_RE.test(line));
        if (!isMatchedHeader) continue;

        let latestMs: number | null = null;
        ISO_DATE_SCAN_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = ISO_DATE_SCAN_RE.exec(line)) !== null) {
            const ms = parseValidIsoDayUtcMs(Number(m[1]), Number(m[2]), Number(m[3]));
            if (ms !== null && (latestMs === null || ms > latestMs)) {
                latestMs = ms;
            }
        }
        if (latestMs !== null) return latestMs;
    }
    return null;
}

function shiftWeekday(base: Ymd, weekDelta: number, targetDow: number): string {
    const baseDate = new Date(Date.UTC(base.year, base.month - 1, base.day));
    const dow = (baseDate.getUTCDay() + 6) % 7;
    const ms = Date.UTC(base.year, base.month - 1, base.day - dow + weekDelta * 7 + targetDow);
    return formatIsoDay(ms);
}

interface TextSegment {
    text: string;
    isCode: boolean;
}

const PROTECTED_PROSE_SPAN_RE =
    /\b(?:https?|ftp|file):\/\/[^\s"'<>|)`\]，。；：！？（）【】《》、\u201c\u201d\u2018\u2019「」『』]+|\u201c[^\u201d\r\n]*\u201d|\u2018[^\u2019\r\n]*\u2019|「[^」\r\n]*」|『[^』\r\n]*』|"(?:\\.|[^"\\\r\n])*"/gi;

function pushProseWithUrls(prose: string, out: TextSegment[]): void {
    if (prose.length === 0) return;
    PROTECTED_PROSE_SPAN_RE.lastIndex = 0;
    let cursor = 0;
    let match: RegExpExecArray | null;
    while ((match = PROTECTED_PROSE_SPAN_RE.exec(prose)) !== null) {
        if (match.index > cursor) {
            out.push({ text: prose.slice(cursor, match.index), isCode: false });
        }
        out.push({ text: match[0], isCode: true });
        cursor = match.index + match[0].length;
    }
    if (cursor < prose.length) {
        out.push({ text: prose.slice(cursor), isCode: false });
    }
}

function findMidLineFenceClose(input: string, searchFrom: number, minLen: number): number {
    let pos = searchFrom;
    while (pos < input.length) {
        const nlIdx = input.indexOf("\n", pos);
        const afterLine = nlIdx === -1 ? input.length : nlIdx + 1;
        let lineEnd = nlIdx === -1 ? input.length : nlIdx;
        if (lineEnd > pos && input[lineEnd - 1] === "\r") lineEnd--;
        const line = input.slice(pos, lineEnd);

        // Prefer a proper closing fence line (` ``` `)
        const closeLineM = /^[ ]{0,3}(`{3,})[ \t]*$/.exec(line);
        if (closeLineM && closeLineM[1]!.length >= minLen) {
            return afterLine;
        }
        // Fallback: inline/trailing exact-length closing fence on a later line (e.g. `code...``` `)
        let i = 0;
        while (i < line.length) {
            if (line[i] !== "`") {
                i++;
                continue;
            }
            let end = i + 1;
            while (end < line.length && line[end] === "`") end++;
            if (end - i === minLen) {
                return pos + end;
            }
            i = end;
        }
        pos = afterLine;
    }
    return -1;
}

/** Linear-time state-machine splitter into prose vs protected spans
 *  (fenced ``` / ~~~ blocks including mid-line fences and unclosed EOF
 *  line-start fences, multi-backtick inline code spans, and bare URLs). */
function splitCodeSegments(input: string): TextSegment[] {
    const segments: TextSegment[] = [];
    let pos = 0;
    let proseStart = 0;
    let failedMidFenceMinLen = Number.POSITIVE_INFINITY;

    while (pos < input.length) {
        const nlIdx = input.indexOf("\n", pos);
        const afterLine = nlIdx === -1 ? input.length : nlIdx + 1;
        let lineEnd = nlIdx === -1 ? input.length : nlIdx;
        if (lineEnd > pos && input[lineEnd - 1] === "\r") lineEnd--;
        const lineContent = input.slice(pos, lineEnd);

        // 1. Line-start fenced block (``` or ~~~); unclosed line-start fences stay code to EOF.
        const openM = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(lineContent);
        if (openM) {
            const marker = openM[1]!;
            const markerChar = marker[0] as "`" | "~";
            const info = openM[2] ?? "";
            if (markerChar === "~" || !info.includes("`")) {
                if (pos > proseStart) {
                    pushProseWithUrls(input.slice(proseStart, pos), segments);
                }
                const fenceStart = pos;
                const fenceLen = marker.length;
                let scan = afterLine;
                let closedAt = -1;
                while (scan < input.length) {
                    const sNl = input.indexOf("\n", scan);
                    const sAfter = sNl === -1 ? input.length : sNl + 1;
                    let sEnd = sNl === -1 ? input.length : sNl;
                    if (sEnd > scan && input[sEnd - 1] === "\r") sEnd--;
                    const closeM = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(input.slice(scan, sEnd));
                    if (closeM && closeM[1]![0] === markerChar && closeM[1]!.length >= fenceLen) {
                        closedAt = sAfter;
                        break;
                    }
                    scan = sAfter;
                }
                const blockEnd = closedAt !== -1 ? closedAt : input.length;
                segments.push({ text: input.slice(fenceStart, blockEnd), isCode: true });
                pos = blockEnd;
                proseStart = blockEnd;
                continue;
            }
        }

        // 2. Scan this line for inline backtick spans and mid-line fenced blocks.
        const failedInlineLengths = new Set<number>();
        let i = pos;
        let jumpedPastLine = false;
        while (i < lineEnd) {
            if (input[i] !== "`") {
                i++;
                continue;
            }
            let runEnd = i + 1;
            while (runEnd < lineEnd && input[runEnd] === "`") runEnd++;
            const n = runEnd - i;

            let inlineCloseEnd = -1;
            if (!failedInlineLengths.has(n)) {
                let j = runEnd;
                while (j < lineEnd) {
                    if (input[j] !== "`") {
                        j++;
                        continue;
                    }
                    let k = j + 1;
                    while (k < lineEnd && input[k] === "`") k++;
                    if (k - j === n) {
                        inlineCloseEnd = k;
                        break;
                    }
                    j = k;
                }
                if (inlineCloseEnd === -1) failedInlineLengths.add(n);
            }

            if (inlineCloseEnd !== -1) {
                if (i > proseStart) {
                    pushProseWithUrls(input.slice(proseStart, i), segments);
                }
                segments.push({ text: input.slice(i, inlineCloseEnd), isCode: true });
                i = inlineCloseEnd;
                proseStart = inlineCloseEnd;
                continue;
            }

            // Mid-line ``` fence (e.g. "`昨天` 和 ```ts\n...\n```")
            if (n >= 3 && n < failedMidFenceMinLen && afterLine < input.length) {
                const restOfLine = input.slice(runEnd, lineEnd);
                if (!restOfLine.includes("`")) {
                    const midCloseEnd = findMidLineFenceClose(input, afterLine, n);
                    if (midCloseEnd !== -1) {
                        if (i > proseStart) {
                            pushProseWithUrls(input.slice(proseStart, i), segments);
                        }
                        segments.push({ text: input.slice(i, midCloseEnd), isCode: true });
                        pos = midCloseEnd;
                        proseStart = midCloseEnd;
                        jumpedPastLine = true;
                        break;
                    }
                    failedMidFenceMinLen = Math.min(failedMidFenceMinLen, n);
                }
            }

            i = runEnd;
        }

        if (!jumpedPastLine) {
            pos = afterLine;
        }
    }

    if (proseStart < input.length) {
        pushProseWithUrls(input.slice(proseStart), segments);
    }
    return segments;
}

// Single-pass ordered matcher: longer phrases precede shorter ones so "大前天"/"大后天"
// win over "前天"/"后天", and weekday expressions precede bare "上周"/"本周"/"下周".
const RELATIVE_DATE_RE =
    /(大前天|大后天|前天|昨天|昨日|昨晚|昨夜|今天|今日|明天|明日|后天|(上|本|这|下)(?:周|星期)([一二三四五六日天])|上周|本周|下周|上个月|上月|下个月|下月|(?<![\d.第])(\d{1,2})\s*天前|(?<![\d.第])(\d{1,2})\s*天后|\b(?:yesterday|today|tomorrow)(?:'s)?\b|\b(last|this|next)\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|\b(?:last|this|next)\s+(?:week|month)\b|\b(\d{1,2})\s+days?\s+ago\b|\bin\s+(\d{1,2})\s+days?\b)/gi;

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
    明日: { before: /[光透文鲜精聪高开英黎清复]/ },
    今日: { before: /[古至迄]/ },
    昨日: { before: /[往忆]/ },
};

const ZH_PROPER_NOUN_DATE_RE =
    /^(?:明日(?:方舟|之后|边缘|世界|之星|黄花|帝国|香|歌|报|复明日)|今日(?:头条|说法|看点|话题|要闻|热点|快讯|精选|份|之星|报|事)|昨日(?:重现|青空|黄花|世界|星辰|之日|报))/;
const TTL_POLICY_BEFORE_RE =
    /(?:闲置|空闲|静默|超过|满|保留|留存|缓存|过期|超时|有效期|自动|定期|每隔?|未活跃|无活动|ttl|maxage|retention|idle|inactive|older\s+than|expir\w*|evict\w*|clean\w*|purge\w*|delete\w*|every|within)\s*[:：=]?\s*$/i;
const TTL_POLICY_AFTER_RE =
    /^\s*(?:自动|会被?|将)?(?:清理|删除|淘汰|清除|过期|失效|回收|归档|释放|销毁|移除|截断|驱逐|later\b|ttl\b|retention\b|expir\w*|evict\w*|clean\w*|purge\w*|delet\w*|remov\w*|archiv\w*|gc\b)/i;

const ZH_DAYS_AGO_AFTER_GUARD = /[后内夕]/;
const ZH_DAYS_LATER_AFTER_GUARD = /[续期半]/;
const ZH_WEEK_DAY_AMBIGUOUS_AFTER_GUARD = /[志常程期报记气]/;

const ZH_WEEKDAY_MAP: Readonly<Record<string, number>> = {
    一: 0,
    二: 1,
    三: 2,
    四: 3,
    五: 4,
    六: 5,
    日: 6,
    天: 6,
};

const EN_WEEKDAY_MAP: Readonly<Record<string, number>> = {
    monday: 0,
    tuesday: 1,
    wednesday: 2,
    thursday: 3,
    friday: 4,
    saturday: 5,
    sunday: 6,
};

function isFalsePositiveZhDateMatch(
    phrase: string,
    beforeChar: string,
    afterChar: string,
    zhWeekPrefix?: string,
    zhWeekdayChar?: string,
    zhDaysAgo?: string,
    zhDaysLater?: string,
): boolean {
    if (zhWeekPrefix !== undefined && zhWeekdayChar !== undefined) {
        if (zhWeekPrefix !== "这") {
            const weekGuard = ZH_DATE_COMPOUND_GUARDS[`${zhWeekPrefix}周`];
            if (weekGuard?.before && beforeChar && weekGuard.before.test(beforeChar)) {
                return true;
            }
        }
        if (
            (zhWeekdayChar === "日" || zhWeekdayChar === "天") &&
            afterChar &&
            ZH_WEEK_DAY_AMBIGUOUS_AFTER_GUARD.test(afterChar)
        ) {
            return true;
        }
        return false;
    }
    if (zhDaysAgo !== undefined) {
        if (beforeChar === "第") return true;
        if (afterChar && ZH_DAYS_AGO_AFTER_GUARD.test(afterChar)) return true;
        return false;
    }
    if (zhDaysLater !== undefined) {
        if (beforeChar === "第") return true;
        if (afterChar && ZH_DAYS_LATER_AFTER_GUARD.test(afterChar)) return true;
        return false;
    }
    const guard = ZH_DATE_COMPOUND_GUARDS[phrase];
    if (!guard) return false;
    if (guard.before && beforeChar && guard.before.test(beforeChar)) return true;
    if (guard.after && afterChar && guard.after.test(afterChar)) return true;
    return false;
}

function resolveRelativePhrase(
    raw: string,
    parts: {
        zhWeekPrefix?: string;
        zhWeekdayChar?: string;
        zhDaysAgo?: string;
        zhDaysLater?: string;
        enWeekRel?: string;
        enWeekday?: string;
        enDaysAgo?: string;
        enDaysLater?: string;
    },
    base: Ymd,
): string | null {
    if (parts.zhWeekPrefix !== undefined && parts.zhWeekdayChar !== undefined) {
        const dow = ZH_WEEKDAY_MAP[parts.zhWeekdayChar];
        if (dow === undefined) return null;
        const weekDelta = parts.zhWeekPrefix === "上" ? -1 : parts.zhWeekPrefix === "下" ? 1 : 0;
        return shiftWeekday(base, weekDelta, dow);
    }
    if (parts.enWeekRel !== undefined && parts.enWeekday !== undefined) {
        const dow = EN_WEEKDAY_MAP[parts.enWeekday.toLowerCase()];
        if (dow === undefined) return null;
        const rel = parts.enWeekRel.toLowerCase();
        const weekDelta = rel === "last" ? -1 : rel === "next" ? 1 : 0;
        return shiftWeekday(base, weekDelta, dow);
    }
    if (parts.zhDaysAgo !== undefined) {
        const n = Number(parts.zhDaysAgo);
        return Number.isFinite(n) && n >= 1 && n <= 90 ? shiftDay(base, -n) : null;
    }
    if (parts.zhDaysLater !== undefined) {
        const n = Number(parts.zhDaysLater);
        return Number.isFinite(n) && n >= 1 && n <= 90 ? shiftDay(base, n) : null;
    }
    if (parts.enDaysAgo !== undefined) {
        const n = Number(parts.enDaysAgo);
        return Number.isFinite(n) && n >= 1 && n <= 90 ? shiftDay(base, -n) : null;
    }
    if (parts.enDaysLater !== undefined) {
        const n = Number(parts.enDaysLater);
        return Number.isFinite(n) && n >= 1 && n <= 90 ? shiftDay(base, n) : null;
    }
    switch (raw) {
        case "大前天":
            return shiftDay(base, -3);
        case "大后天":
            return shiftDay(base, 3);
        case "前天":
            return shiftDay(base, -2);
        case "昨天":
        case "昨日":
        case "昨晚":
        case "昨夜":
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
    const baseUtcMs = Date.UTC(base.year, base.month - 1, base.day);
    const headerUtcMs = extractLeadingHeaderDateUtcMs(summary);
    if (headerUtcMs !== null && Math.abs(headerUtcMs - baseUtcMs) >= 2 * MS_PER_DAY) {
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
            (
                match,
                _g1,
                zhWeekPrefix: string | undefined,
                zhWeekdayChar: string | undefined,
                zhDaysAgo: string | undefined,
                zhDaysLater: string | undefined,
                enWeekRel: string | undefined,
                enWeekday: string | undefined,
                enDaysAgo: string | undefined,
                enDaysLater: string | undefined,
                offset: number,
                full: string,
            ) => {
                const beforeChar = offset > 0 ? full.slice(offset - 1, offset) : "";
                const afterChar = full.slice(offset + match.length, offset + match.length + 1);
                if (
                    /^[a-z]/i.test(match) &&
                    (beforeChar === "-" || afterChar === "-" || beforeChar === "_" || afterChar === "_")
                ) {
                    return match;
                }
                if (
                    (match === "明日" || match === "今日" || match === "昨日") &&
                    (ZH_PROPER_NOUN_DATE_RE.test(full.slice(offset, offset + match.length + 4)) ||
                        (beforeChar === "《" && full.slice(offset, offset + 10).includes("》")))
                ) {
                    return match;
                }
                if (
                    zhDaysAgo !== undefined ||
                    zhDaysLater !== undefined ||
                    enDaysAgo !== undefined ||
                    enDaysLater !== undefined
                ) {
                    const prevCtx = full.slice(Math.max(0, offset - 20), offset);
                    const nextCtx = full.slice(offset + match.length, offset + match.length + 20);
                    if (TTL_POLICY_BEFORE_RE.test(prevCtx) || TTL_POLICY_AFTER_RE.test(nextCtx)) {
                        return match;
                    }
                }
                if (
                    isFalsePositiveZhDateMatch(
                        match,
                        beforeChar,
                        afterChar,
                        zhWeekPrefix,
                        zhWeekdayChar,
                        zhDaysAgo,
                        zhDaysLater,
                    )
                ) {
                    return match;
                }
                const after = full.slice(offset + match.length, offset + match.length + 28);
                if (ALREADY_DATED_AHEAD_RE.test(after)) return match;
                const resolved = resolveRelativePhrase(
                    match,
                    {
                        zhWeekPrefix,
                        zhWeekdayChar,
                        zhDaysAgo,
                        zhDaysLater,
                        enWeekRel,
                        enWeekday,
                        enDaysAgo,
                        enDaysLater,
                    },
                    base,
                );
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

// Only an explicitly labeled objective creates an obligation. A later status
// must name its own ref. In particular a bare tool/subagent DONE closes nothing.
const OPEN_HEADER = /^(?:open objectives?(?:\s*\/\s*next steps)?|(?:未完成|待完成|未决|待办|开放|进行中|尚未完成)(?:的)?(?:用户)?(?:目标|任务|事项)(?:\s*\/\s*下一步)?)(?:\s*[:：—–-]\s*|$)/i;
const CLOSED_HEADER = /^(?:(?:completed|cancelled|canceled|superseded|done)(?: objectives?)?|(?:已完成|已取消|已替代|已取代)(?:的)?(?:目标|任务|事项)?)(?:\s*[:：—–-]\s*|$)/i;
const CLOSED_STATUS = /\b(?:done|completed|cancelled|canceled)\b|已(?:经)?(?:完成|取消|撤销|废弃|替代|取代)|(?:完成|取消)了/i;
const REPLACEMENT_STATUS = /\b(?:superseded|replaced)\b|(?:被|已由).{0,48}(?:替代|取代)/i;
const UNCERTAIN_STATUS = /\b(?:not|never|pending|incomplete|partially|if|unless|when|isn't|wasn't|still open)\b|未|没有|尚待|部分完成|如果|是否|[?？]/i;
const OBJECTIVE_REF = /\bm\d{3,7}\b/gi;
// The kernel's T3 format can inline an objective without an anchor heading.
const OPEN_T3 = /^["“]?Objective\s*\((m\d{3,7})\)\s*[—–:-]\s*(\S.*?),\s*still open[.!]?["”]?$/i;
// A colon alone is common in task names. Only another summary slot at
// the heading's own level can end a list of objectives.
const SIBLING_LABEL = /^(?:session intent|files(?: & symbols touched)?|decisions?(?: & rationale)?|verification(?: & errors)?|notes?|constraints?|会话意图|文件(?:与符号)?|决策(?:与理由)?|验证(?:与错误)?|备注|约束)\s*[:：]/i;

function visitObjectives(text: string, visit: (ref: string, closed: boolean, label: string) => void): void {
    let section: "open" | "closed" | undefined;
    let headingIndent = 0;
    let afterHeading = false;
    let fence: string | undefined;
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        const marker = /^(?:```|~~~)/.exec(line)?.[0];
        if (marker) {
            if (!fence) fence = marker;
            else if (marker === fence) fence = undefined;
            section = undefined;
            afterHeading = false;
            continue;
        }
        if (fence) continue;
        if (!line && afterHeading) continue; // Markdown often separates the heading from its list.
        if (!line || line.startsWith(">")) {
            section = undefined;
            afterHeading = false;
            continue;
        }
        const bullet = /^(?:[-*+•]\s+|\d+[.)、]\s*)/.exec(line)?.[0];
        const indent = raw.length - raw.trimStart().length;
        let body = line.slice(bullet?.length ?? 0).replace(/^#{1,6}\s*/, "").replace(/[*_`]/g, "");
        body = body.replace(/^【([^】]+)】\s*[:：]?/, "$1:");
        const compact = OPEN_T3.exec(body);
        if (compact) {
            const index = refToIndex(compact[1]!);
            if (index !== null) visit(indexToRef(index), false, compact[2] + " (" + compact[1] + ")");
            if (!bullet || section !== "open") section = undefined;
            afterHeading = false;
            continue;
        }
        const openHeader = OPEN_HEADER.exec(body);
        const closedHeader = CLOSED_HEADER.exec(body);
        const header = openHeader ?? closedHeader;
        if (header) {
            section = openHeader ? "open" : "closed";
            headingIndent = indent;
            body = body.slice(header[0].length);
        } else if ((!bullet && !afterHeading) || (indent <= headingIndent && SIBLING_LABEL.test(body)) || /^#/.test(line)) {
            section = undefined;
        }
        afterHeading = !!header && !body.trim();
        // Keep items on one line independent, e.g. "m001 completed, m002 pending".
        for (const part of body.split(/[,，;；。]|\.\s+|\b(?:and|but)\b/i)) {
            const citations = part.match(OBJECTIVE_REF);
            if (!citations) continue;
            const replacement = REPLACEMENT_STATUS.test(part);
            const closed = (section === "closed" || replacement || CLOSED_STATUS.test(part) || /^\[x\]/i.test(part))
                && !UNCERTAIN_STATUS.test(part);
            if (!closed && section !== "open") continue;
            // "m001 superseded by m002" only closes the original objective.
            for (const citation of closed && replacement ? citations.slice(0, 1) : citations) {
                const index = refToIndex(citation);
                if (index === null) continue;
                const ref = indexToRef(index);
                visit(ref, closed, body);
            }
        }
        // An inline label does not turn following sibling bullets into objectives.
        if ((header && !afterHeading) || /^done$/i.test(line)) section = undefined;
    }
}

/** Source order matters. Only the referenced objective is closed, and
 *  the label is untrusted until verified against its original user turn. */
export function collectOpenObjectives(sources: readonly string[]): Map<string, { source: number; label: string }> {
    const open = new Map<string, { source: number; label: string }>();
    sources.forEach((text, source) => visitObjectives(text, (ref, closed, label) => {
        if (closed) open.delete(ref);
        else open.set(ref, { source, label });
    }));
    return open;
}

function missingObjectives(summary: string, sources: readonly string[]): string[] {
    const open = collectOpenObjectives(sources);
    if (open.size) visitObjectives(summary, ref => open.delete(ref));
    return [...open.keys()];
}

interface AuditBlockOptions {
    config?: Partial<CompressAuditConfig>;
    knownRefs?: ReadonlySet<string>;
    sourceTokens?: number;
    /** Summaries of sibling blocks created in the SAME multi-block compress call
     *  so paths anchored across a split-range boundary are not falsely flagged as lost. */
    siblingSummaries?: readonly string[];
    /** Directly consumed summaries in transcript order, excluding unrelated siblings. */
    consumedSummaries?: readonly string[];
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
    const normalizedSiblingsLower =
        opts.siblingSummaries && opts.siblingSummaries.length > 0
            ? opts.siblingSummaries
                  .filter((s) => typeof s === "string" && s.length > 0)
                  .map((s) => expandBracePathsForMatch(s.replace(/\\/g, "/").toLowerCase()))
            : [];
    const missingPaths: string[] = [];
    let retainedPaths = 0;
    for (const p of topPaths) {
        if (
            summaryMentionsPath(normalizedSummaryLower, p) ||
            normalizedSiblingsLower.some((sib) => summaryMentionsPath(sib, p))
        ) {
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

    // 4. Error / failure signal retention & false-resolution risk check
    let hadSourceError = false;
    let lastErrorToolIdx = -1;
    let hadSubsequentVerifyingSuccess = false;
    for (let i = 0; i < coveredMessages.length; i++) {
        const m = coveredMessages[i]!;
        if (m.role !== "tool") continue;
        const text = typeof m.text === "string" ? m.text : "";
        if (text.length === 0) continue;
        if (detectErrorToolResult(text, m.toolName).isError) {
            hadSourceError = true;
            lastErrorToolIdx = i;
            hadSubsequentVerifyingSuccess = false;
        } else if (lastErrorToolIdx !== -1 && !isNonVerifyingTool(m.toolName)) {
            hadSubsequentVerifyingSuccess = true;
        }
    }
    const errorMentioned = hasSummaryErrorMention(summary);
    if (sourceTokens >= cfg.minSourceTokens && hadSourceError && !errorMentioned) {
        findings.push({
            code: "missing_error_signal",
            severity: "warn",
            message: "covered range contained tool error/failure output not reflected in summary",
        });
    }
    const hasUnresolvedTrailingError = lastErrorToolIdx !== -1 && !hadSubsequentVerifyingSuccess;
    if (
        sourceTokens >= cfg.minSourceTokens &&
        hasUnresolvedTrailingError &&
        !UNRESOLVED_QUALIFIER_RE.test(summary) &&
        (VERIFIED_PASS_CLAIM_RE.test(summary) ||
            (RESOLUTION_CLAIM_RE.test(summary) && !FAILURE_OCCURRENCE_RE.test(summary)))
    ) {
        findings.push({
            code: "false_resolution_risk",
            severity: "warn",
            message: "trailing tool output still failed with no later passing check, but summary claims resolved/passing",
        });
    }

    if (opts.consumedSummaries?.length) {
        const missing = missingObjectives(summary, opts.consumedSummaries);
        if (missing.length) {
            const listed = missing.slice(0, 5);
            findings.push({
                code: "missing_open_objectives",
                severity: "warn",
                message: `check ${missing.length} omitted Open objectives ref(s): ${listed.join(", ")}`,
                details: listed,
            });
        }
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

/** Audit a batch of newly created/updated blocks together so sibling blocks in
 *  the same multi-block compress call share path retention across split boundaries. */
export function auditCompressedBatch(
    blocks: ReadonlyArray<{ blockId: string; summary: string; compressedTokens: number; coveredMsgs: readonly CoreMessage[] }>,
    opts: {
        config: Partial<CompressAuditConfig>;
        knownRefs?: ReadonlySet<string>;
        blocks?: readonly CompressionBlock[];
        sourceMessages?: readonly CoreMessage[];
    },
): BlockAuditReport[] {
    // A consumed child is inactive after the merge. Use the exact direct
    // edges, never all inactive blocks or already superseded grandchildren.
    const byId = new Map(opts.blocks?.map(b => [b.blockId, b]));
    const positions = new Map<string, number>();
    if (blocks.some(b => byId.get(b.blockId)?.directBlockIds?.length)) {
        opts.sourceMessages?.forEach((m, i) => {
            if (!positions.has(m.id)) positions.set(m.id, i);
        });
    }
    return blocks.map((entry) => {
        const children = (byId.get(entry.blockId)?.directBlockIds ?? [])
            .map(id => byId.get(id))
            .filter((b): b is CompressionBlock => !!b)
            .map(b => ({ block: b, anchor: visibleBlockAnchor(b, positions) }));
        if (children.every(c => c.anchor !== null)) children.sort((a, b) => a.anchor! - b.anchor!);
        else if (children.every(c => c.block.startSeq !== undefined)) {
            children.sort((a, b) => a.block.startSeq! - b.block.startSeq!);
        }
        const siblingSummaries = blocks.length > 1
            ? blocks.filter((other) => other.blockId !== entry.blockId).map((other) => other.summary)
            : undefined;
        return auditCompressedBlock(entry.blockId, entry.summary, entry.coveredMsgs, {
            config: opts.config,
            knownRefs: opts.knownRefs,
            sourceTokens: entry.compressedTokens,
            consumedSummaries: children.map(c => c.block.summary),
            ...(siblingSummaries && siblingSummaries.length > 0 ? { siblingSummaries } : {}),
        });
    });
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
