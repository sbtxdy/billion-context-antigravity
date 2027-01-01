import { canonicalJson } from "./cache-ledger-shared.js";

/** File read coverage shared by batch pruning and cross-fold re-read checks. */
type PlainRecord = Record<string, unknown>;

const START_LINE_KEYS = ["startLine", "StartLine", "start_line", "offset", "fromLine", "line_start"] as const;
const END_LINE_KEYS = ["endLine", "EndLine", "end_line", "toLine", "line_end"] as const;
const LIMIT_LINE_KEYS = ["limit", "Limit", "numLines", "line_count"] as const;
const BYTE_OFFSET_KEYS = ["byteOffset", "ByteOffset", "byte_offset"] as const;

export function tryParseJsonObject(text: string | undefined): PlainRecord | undefined {
    if (typeof text !== "string") return undefined;
    const trimmed = text.trim();
    if (!trimmed.startsWith("{")) return undefined;
    try {
        const parsed: unknown = JSON.parse(trimmed);
        return isRecord(parsed) ? parsed : undefined;
    } catch {
        return undefined;
    }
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

export interface LineRange {
    start: number | null;
    end: number | null;
    byteOffset: number | null;
    label: string;
    slice?: { key: string; body: string };
}

export function extractLineRange(args: PlainRecord): LineRange {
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

// Only plain line ranges have verifiable coverage. Diff, symbol, cursor and
// preview requests must never masquerade as whole-file reads.
const SLICE_KEYS = new Set(["path", "start_line", "end_line", "expected_rev"]);
const READ_OPTIONS = new Set(["dedup", "encoding", "max_chars", "session_id", "skeleton_fallback"]);
const AGYRS_HEADER = /^(.+) L(\d+)-L(\d+) \[rev:([a-f0-9]{12}), (\d+)L\]$/i;
const INCOMPLETE = /^(?:[ \t]*\[(?:resume\b|full output spilled\b|partial\b|truncated\b|slices\[|skeleton\b|error\b|acp-(?:stored|pruned)\b)|[ \t]*(?:error:|unchanged\b|failed\b|stale cursor\b|warning: truncated\b))/im;

function isRecord(value: unknown): value is PlainRecord {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function incompleteResult(obj: PlainRecord): boolean {
    return obj.complete === false || obj.success === false || obj.ok === false || obj.isError === true ||
        obj.is_error === true || !!obj.error || obj.truncated === true || obj.isTruncated === true || obj.partial === true ||
        obj.cursor != null || obj.hasMore === true || (typeof obj.remaining === "number" && obj.remaining > 0);
}

function sliceBody(raw: string) {
    let reportedRev: string | undefined;
    // The tag belongs to the current message, never to the file contents.
    let body = raw.replace(/^<acp\b[^>]*>m\d+<\/acp>\r?\n?/, "");
    if (body.trimStart().startsWith("{")) {
        const obj = tryParseJsonObject(body);
        if (!obj || incompleteResult(obj)) return;
        const result = obj.structuredContent ?? obj;
        if (!isRecord(result) || incompleteResult(result)) return;
        for (const value of [obj.rev, obj.revision, result.rev, result.revision]) {
            if (value === undefined) continue;
            if (typeof value !== "string" || !/^[a-f0-9]{12}$/i.test(value) || (reportedRev && value !== reportedRev)) return;
            reportedRev = value;
        }
        const content = result.output ?? result.result ?? result.text ?? result.content;
        if (typeof content === "string") body = content;
        else if (Array.isArray(content) && content.length === 1 && content[0]?.type === "text" &&
            typeof content[0].text === "string") body = content[0].text;
        else return;
    }
    body = body.replace(/^(?:(?:Created At|Completed At):[^\r\n]*\r?\n){1,4}/i, "");
    if (!body.trim() || INCOMPLETE.test(body)) return;
    return { body, reportedRev };
}

/** A repeated agyrs read is evidence for this exact projection only. The
 *  path is normalized with the host's cwd by the caller, separately from the
 *  options. No body or options are stored on the persistent pruning ledger. */
export function readSliceRange(args: PlainRecord, text: string) {
    const nested = "slices" in args;
    const { slices, cwd, ...options } = args;
    if (nested && (!Array.isArray(slices) || slices.length !== 1)) return;
    const item = Array.isArray(slices) ? slices[0] : args;
    if (!isRecord(item) || typeof item.path !== "string" || !item.path.trim()) return;
    if (cwd !== undefined && (typeof cwd !== "string" || !cwd.trim())) return;
    for (const [key, value] of Object.entries(options)) {
        if (!READ_OPTIONS.has(key) && (nested || !SLICE_KEYS.has(key))) return;
        if (!["number", "string", "boolean"].includes(typeof value)) return;
    }
    if (nested && Object.keys(item).some(k => !SLICE_KEYS.has(k))) return;
    const { path, start_line: start, end_line: end, expected_rev: rev } = item;
    if (start !== undefined && (typeof start !== "number" || !Number.isSafeInteger(start) || start < 1)) return;
    if (end !== undefined && (typeof end !== "number" || !Number.isSafeInteger(end) || start === undefined || end < start)) return;
    if (rev !== undefined && (typeof rev !== "string" || !/^[0-9a-f]{12}$/i.test(rev))) return;

    const response = sliceBody(text);
    if (!response) return;
    const { body, reportedRev } = response;
    if (reportedRev && rev && rev !== reportedRev) return;
    const rows = body.split(/\r?\n/);
    if (rows.at(-1) === "") rows.pop();
    const head = rows[0]!;
    const header = AGYRS_HEADER.exec(head);
    const expectedRev = rev ?? reportedRev;
    if (header) {
        const first = Number(header[2]), last = Number(header[3]), total = Number(header[5]);
        if (!header[1]!.trim() || (expectedRev && expectedRev !== header[4])) return;
        if (first !== (start ?? 1) || last !== (end ?? total) || last > total || last < first) return;
        rows.shift();
        if (rows.length !== last - first + 1) return;
    } else {
        // Existing hosts can emit bare file text. A partial agyrs header or
        // an incomplete numbered range is never a bare-text response.
        if (/\[rev:|^== .* ==$|^--- L\d+/i.test(head)) return;
        const cov = parseReadResultCoverage(body);
        if (cov.hasTruncationNotice) return;
        if (cov.shownStart !== undefined) {
            if (!READ_COVERAGE_RE.test(head) || cov.shownStart !== (start ?? 1) || cov.shownEnd !== (end ?? cov.totalLines)) return;
            rows.shift();
        }
        const last = end ?? cov.totalLines;
        if (last !== undefined && rows.length !== last - (start ?? 1) + 1) return;
        if (last === undefined && (nested || start !== undefined)) return;
    }
    if ((header || /^\d+:/.test(rows[0] ?? "")) &&
        !rows.every((row, i) => row.startsWith(String((start ?? 1) + i) + ":"))) return;

    const range = extractLineRange(item);
    const key = canonicalJson([nested, options, start, end, rev, reportedRev ?? header?.[4]]);
    range.slice = { key, body };
    return { path, range, reportedPath: header?.[1] };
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

export function rangeSubsumes(newer: LineRange, older: LineRange, newerText?: string): boolean {
    if (newer.slice || older.slice) {
        return !!newer.slice && !!older.slice && newer.slice.key === older.slice.key && newer.slice.body === older.slice.body;
    }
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
