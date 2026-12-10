/**
 * Deterministic structured previews, error-result exemption detection, and
 * bounded line/pattern slicing for CCR (Content-Addressed Compression &
 * Retrieval).
 *
 * Strictly byte-deterministic: never reads wall-clock time or randomness so
 * Prompt Cache prefixes remain stable across turns and replays.
 */

export type CcrPreviewTier = "json" | "diff" | "code" | "log" | "prose";

export interface ErrorDetectionResult {
  isError: boolean;
  reason?: string;
}

export interface StructuredPreviewOptions {
  toolName?: string;
  kind?: string;
  maxChars?: number;
  maxLines?: number;
}

export interface StructuredPreviewResult {
  preview: string;
  tier: CcrPreviewTier;
  totalLines: number;
  truncated: boolean;
}

export interface SliceStoredTextOptions {
  lineStart?: number;
  lineEnd?: number;
  pattern?: string;
  maxLines?: number;
  /** Optional character budget enforced while assembling lines so lineEnd
   *  always reflects the last emitted line (exact pagination without skips). */
  maxChars?: number;
}

export interface SliceStoredTextResult {
  text: string;
  totalLines: number;
  matchedLines: number;
  lineStart: number;
  lineEnd: number;
  truncated: boolean;
  /** True when requested lineStart exceeds totalLines. */
  outOfRange?: boolean;
  error?: string;
}

/** Fixed scan caps to guarantee O(1) bounded work with byte determinism. */
export const MAX_PREVIEW_SCAN_CHARS = 131_072;
export const MAX_PREVIEW_SCAN_LINES = 4_000;
export const DEFAULT_MAX_PREVIEW_CHARS = 600;
export const DEFAULT_MAX_PREVIEW_LINES = 12;
export const DEFAULT_SLICE_MAX_LINES = 200;
export const HARD_SLICE_MAX_LINES = 500;
const MAX_PATTERN_LENGTH = 256;

const FILE_READ_TOOL_RE =
  /^(?:read|read_file|read_slices|quick_outline|view_file|view_file_outline|view_code_item|cat|head|tail|open_file)$/i;

const READ_ONLY_SEARCH_TOOL_RE =
  /^(?:batch_search|grep|grep_search|find_by_name|find_files|list_dir|glob|ripgrep|rg|search_files|ast_grep|ls|bm_read|bm_search|bm_find|bm_list|bm_context|mcp_qmd_(?:query|get|multi_get)|qmd_(?:query|get|multi_get))$/i;

const NON_ERROR_BODY_TOOL_RE =
  /^(?:enter_plan_mode|exit_plan_mode|update_steps|update_focus|ask_question|notify_user)$/i;

const LEADING_ERROR_RE =
  /^(?:Error|TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|AssertionError|FAIL|FAILED|FATAL|PANIC|Exception|Traceback \(most recent call last\)|error\[E\d+\]|npm ERR!|ERR!|ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|ECONNREFUSED|ETIMEDOUT|Command failed|exit status [1-9]\d*|Exit code:?\s*[1-9]\d*)(?:\b|:|\s)/i;

const NONZERO_EXIT_RE =
  /(?:^|\n)\s*(?:(?:command|process)\s+exited\s+with\s+(?:non-zero\s+status|code)|exit(?:ed with)?\s+(?:code|status)|return\s*code)\s*[:=]?\s*[1-9]\d*\b/i;

const BODY_ERROR_LINE_RE =
  /(?:^|\n)(?:\s*(?:FAIL\s+|✖\s+|not ok \d+\b|error\[E\d+\]:|test result: FAILED\.|thread '[^']+' panicked at |Traceback \(most recent call last\):|--- FAIL:\s+|FAIL\t|FAILED\s+\S|FATAL[:\s]|PANIC[:\s]|UnhandledPromiseRejection|AssertionError\b|npm ERR!)|[^\n]*(?:\berror TS\d+:|:\s*error\[E\d+\]:|\b[1-9]\d*\s+failed\b|ℹ\s+fail\s+[1-9]\d*\b))/;

const HIGH_SIGNAL_LOG_LINE_RE =
  /(?:\b(?:ERROR|WARN(?:ING)?|FAIL(?:ED)?|FATAL|PANIC|PASS(?:ED)?|SUMMARY|TOTAL|TESTS?|PASSED|SKIPPED|EXIT(?:ED)?\s+(?:CODE|STATUS))\b|error(?:\[E\d+\]|\s+TS\d+):|^\s*(?:not ok \d+|ok \d+|✓|✔|✗|✖|--- (?:FAIL|PASS):))/i;

const BENIGN_ZERO_LOG_RE =
  /\b(?:0|zero|no)\s+(?:failed|failures?|errors?)\b|\b(?:fail(?:ed)?|errors?)\s*[:=]\s*0\b|ℹ\s+fail\s+0\b|\berror[-_ ]?free\b/i;

const DIAGNOSTIC_ERROR_LOG_LINE_RE =
  /(?:^\s*(?:FAIL\s+|✖\s+|✗\s+|not ok \d+\b|--- FAIL:\s+|FAIL\t|FAILED\s+\S|FATAL[:\s]|PANIC[:\s]|Traceback \(most recent call last\):|AssertionError\b|TypeError:|ReferenceError:|SyntaxError:|RangeError:|npm ERR!|error\[E\d+\]:)|(?:\b(?:ERROR|FATAL|PANIC)\b|error\s+TS\d+:|(?:exited\s+with\s+(?:non-zero\s+status|code)|exit\s+(?:code|status)\s*[:=]?\s*)[1-9]\d*\b|\b[1-9]\d*\s+(?:failed|errors?)\b|ℹ\s+fail\s+[1-9]\d*\b))/i;

const BENIGN_ZERO_GLOBAL_RE = new RegExp(BENIGN_ZERO_LOG_RE.source, "gi");

function isTier1DiagnosticLine(line: string): boolean {
  if (!DIAGNOSTIC_ERROR_LOG_LINE_RE.test(line)) return false;
  if (BENIGN_ZERO_LOG_RE.test(line)) {
    const stripped = line.replace(BENIGN_ZERO_GLOBAL_RE, " ");
    if (!DIAGNOSTIC_ERROR_LOG_LINE_RE.test(stripped)) return false;
  }
  return true;
}

const CODE_SYMBOL_LINE_RE =
  /^\s*(?:export\s+(?:default\s+)?)?(?:(?:async\s+)?function\s+\w+|class\s+\w+|interface\s+\w+|type\s+\w+\s*=|enum\s+\w+|const\s+\w+\s*=\s*(?:async\s*)?\(|(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+\w+|(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|impl)\s+\w+|(?:async\s+)?def\s+\w+|func\s+(?:\([^)]+\)\s*)?\w+|module\.exports\b)/;

const LINE_NUMBER_PREFIX_RE = /^\s*\d+[:|\t]/;
const LARGE_JSON_EDGE_ERROR_RE =
  /(?<!\\)"(?:isError|is_error)"\s*:\s*true\b|(?<!\\)"ok"\s*:\s*false\b|(?<!\\)"(?:exitCode|exit_code)"\s*:\s*-?[1-9]\d*\b/;
const LARGE_JSON_OK_TRUE_RE = /(?<!\\)"ok"\s*:\s*true\b/;
const LARGE_JSON_EDGE_ERROR_FIELD_RE =
  /(?<!\\)"error"\s*:\s*(?:\{|"(?:[ \t]|\\[tnr])*(?:[^"\\\s]|\\[^tnr]))/;

/** UTF-16 surrogate-safe string slice: never splits a high/low surrogate pair. */
function safeSlice(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return "";
  if (text.length <= maxUnits) return text;
  let end = maxUnits;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

/**
 * Static linear-time check rejecting regex constructs prone to catastrophic
 * backtracking (nested quantifiers on groups, backreferences).
 */
function isUnsafeRegexPattern(pattern: string): boolean {
  let inClass = false;
  let escaped = false;
  // Stack tracks whether each open group '(' contains an inner quantifier or alternation.
  const groupHasQuantifier: boolean[] = [];

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (escaped) {
      // Backreferences (\1..\9) can force exponential backtracking.
      if (!inClass && ch >= "1" && ch <= "9") return true;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(") {
      groupHasQuantifier.push(false);
      continue;
    }
    if (ch === ")") {
      const innerHadQuant = groupHasQuantifier.pop() ?? false;
      const next = pattern[i + 1];
      const followedByQuant =
        next === "+" || next === "*" || next === "?" || next === "{";
      if (followedByQuant && innerHadQuant) return true;
      if (followedByQuant && groupHasQuantifier.length > 0) {
        groupHasQuantifier[groupHasQuantifier.length - 1] = true;
      }
      continue;
    }
    if (ch === "+" || ch === "*" || ch === "{") {
      if (groupHasQuantifier.length > 0) {
        groupHasQuantifier[groupHasQuantifier.length - 1] = true;
      }
      // Reject adjacent stacked quantifiers like a++ / a** (except lazy *?, +?, {n}?)
      const next = pattern[i + 1];
      if ((ch === "+" || ch === "*") && (next === "+" || next === "*" || next === "{")) {
        return true;
      }
    }
  }
  return false;
}

function testLineSafe(re: RegExp, line: string): boolean {
  if (line.length <= 8_192) return re.test(line);
  // Windowed scan for huge single lines (e.g. minified JSON) to bound CPU.
  const step = 4_096;
  const overlap = 256;
  for (let offset = 0; offset < line.length; offset += step) {
    if (re.test(line.slice(offset, offset + step + overlap))) return true;
  }
  return false;
}

export function countLinesFast(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  let idx = text.indexOf("\n");
  while (idx !== -1) {
    lines++;
    idx = text.indexOf("\n", idx + 1);
  }
  return lines;
}

function normalizeBareToolName(toolName: string): string {
  const tail = toolName.split(/[./:]/).pop() ?? toolName;
  const dunder = tail.lastIndexOf("__");
  const afterDunder = dunder >= 0 ? tail.slice(dunder + 2) : tail;
  return afterDunder
    .replace(/^mcp_(?:agyrs_agyrs_|agyrs_|basic[-_]memory_)/i, "")
    .replace(/^agyrs_/i, "");
}

function isFileReadTool(toolName?: string, kind?: string): boolean {
  if (kind === "file read") return true;
  if (!toolName) return false;
  return FILE_READ_TOOL_RE.test(normalizeBareToolName(toolName));
}

function isReadOnlySearchTool(toolName?: string): boolean {
  if (!toolName) return false;
  return READ_ONLY_SEARCH_TOOL_RE.test(normalizeBareToolName(toolName));
}

function isControlOrUiTool(toolName?: string): boolean {
  if (!toolName) return false;
  return NON_ERROR_BODY_TOOL_RE.test(normalizeBareToolName(toolName));
}

function detectJsonErrorObject(trimmed: string): string | undefined {
  if (!trimmed.startsWith("{")) return undefined;
  if (trimmed.length > MAX_PREVIEW_SCAN_CHARS) {
    // Fallback head+tail scan for very large JSON error payloads (>128KB):
    // structured responses often place a large `output` field first and error
    // flags (`isError`/`ok`/`exitCode`/`error`) near the head or tail.
    const head = trimmed.slice(0, 4096);
    const tail = trimmed.slice(-4096);
    if (LARGE_JSON_EDGE_ERROR_RE.test(head)) return "json-head-error";
    if (LARGE_JSON_EDGE_ERROR_RE.test(tail)) return "json-tail-error";
    if (!LARGE_JSON_OK_TRUE_RE.test(head) && !LARGE_JSON_OK_TRUE_RE.test(tail)) {
      if (LARGE_JSON_EDGE_ERROR_FIELD_RE.test(head)) return "json-head-error";
      if (LARGE_JSON_EDGE_ERROR_FIELD_RE.test(tail)) return "json-tail-error";
    }
    return undefined;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const rec = parsed as Record<string, unknown>;
    if (rec.isError === true || rec.is_error === true) return "json-isError";
    if (rec.ok === false) return "json-ok-false";
    if (
      rec.ok !== true &&
      typeof rec.error === "string" &&
      rec.error.trim().length > 0
    ) {
      return "json-error-string";
    }
    if (
      rec.ok !== true &&
      rec.error !== null &&
      typeof rec.error === "object"
    ) {
      return "json-error-object";
    }
    if (
      typeof rec.exitCode === "number" &&
      Number.isFinite(rec.exitCode) &&
      rec.exitCode !== 0
    ) {
      return "json-nonzero-exit";
    }
    if (
      typeof rec.exit_code === "number" &&
      Number.isFinite(rec.exit_code) &&
      rec.exit_code !== 0
    ) {
      return "json-nonzero-exit";
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Determine whether a tool result carries failure/error diagnostics that
 * should remain verbatim in context rather than being folded into a CCR
 * placeholder. Guards against false positives on source-file reads whose
 * contents merely reference error classes or error strings.
 */
export function detectErrorToolResult(
  text: string,
  toolName?: string,
  kind?: string,
): ErrorDetectionResult {
  const trimmedHead = text.slice(0, 4096).trimStart();
  if (trimmedHead.length === 0) return { isError: false };

  const jsonReason = detectJsonErrorObject(text.trim());
  if (jsonReason) return { isError: true, reason: jsonReason };

  const head400 = trimmedHead.slice(0, 400);
  if (LEADING_ERROR_RE.test(head400)) {
    return { isError: true, reason: "leading-error" };
  }

  // Pure file-read tools often read source code containing "TypeError",
  // "Traceback", or test assertions; orchestration/UI tools carry system-message
  // summaries quoting test failures. Only exempt them after structured JSON
  // errors and leading errors have already been checked above.
  if (isFileReadTool(toolName, kind) || isReadOnlySearchTool(toolName) || isControlOrUiTool(toolName)) {
    return { isError: false };
  }

  const headSlice = text.slice(0, 16_384);
  const tailSlice =
    text.length > 16_384 ? text.slice(Math.max(16_384, text.length - 16_384)) : "";

  if (NONZERO_EXIT_RE.test(headSlice) || (tailSlice && NONZERO_EXIT_RE.test(tailSlice))) {
    return { isError: true, reason: "nonzero-exit" };
  }
  if (
    BODY_ERROR_LINE_RE.test(headSlice) ||
    (tailSlice && BODY_ERROR_LINE_RE.test(tailSlice))
  ) {
    return { isError: true, reason: "body-error-signal" };
  }

  return { isError: false };
}

function sanitizePreviewLine(line: string, maxLineChars = 140): string {
  // Strip control characters except tab, collapse placeholder marker if present.
  let cleaned = line
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
    .replace(/\t/g, "  ")
    .trimEnd();
  if (cleaned.includes("[acp-stored #")) {
    cleaned = cleaned.replace(/\[acp-stored #/g, "[stored #");
  }
  if (cleaned.length > maxLineChars) {
    return safeSlice(cleaned, Math.max(1, maxLineChars - 1)).trimEnd() + "…";
  }
  return cleaned;
}

function finalizePreview(
  rawLines: string[],
  maxLines: number,
  maxChars: number,
): { preview: string; truncated: boolean } {
  const out: string[] = [];
  let chars = 0;
  let truncated = false;
  const effectiveMaxLines = Math.max(1, maxLines);
  const effectiveMaxChars = Math.max(40, maxChars);

  for (const raw of rawLines) {
    if (out.length >= effectiveMaxLines) {
      truncated = true;
      break;
    }
    const line = sanitizePreviewLine(raw);
    if (line.length === 0 && out.length === 0) continue;
    const sep = out.length > 0 ? 1 : 0;
    const remaining = effectiveMaxChars - chars - sep;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    if (line.length <= remaining) {
      out.push(line);
      chars += sep + line.length;
    } else {
      if (remaining >= 8) {
        out.push(safeSlice(line, remaining - 1).trimEnd() + "…");
        chars += sep + remaining;
      }
      truncated = true;
      break;
    }
  }

  return { preview: out.join("\n"), truncated };
}

const JSONL_MIN_LINES = 5;
const JSON_ANOMALY_ERROR_KEY_RE =
  /^(?:err|error|errors|exception|fatal|fail|failed|failure|failures|err_?msg|error_?msg|error_?message|error_?code|stack|traceback)$/i;
const JSON_ANOMALY_STATUS_KEY_RE = /^(?:status|status_?code|http_?status|http_?code)$/i;
const JSON_ANOMALY_OK_KEY_RE = /^(?:ok|success|passed|healthy|valid)$/i;
const JSON_ANOMALY_LEVEL_KEY_RE = /^(?:level|severity|status|state|result|outcome|kind|type|log_?level)$/i;
const JSON_ANOMALY_BAD_LEVEL_RE =
  /^(?:err|error|fail|failed|failure|exception|fatal|critical|crit|panic|crash|crashed|unhealthy|timeout|timed_out|aborted|rejected)$/i;
const JSON_ANOMALY_ERROR_VAL_RE = /\b(?:error|err|fail|failed|exception|fatal)\b/i;
const JSON_ANOMALY_BENIGN_RE =
  /\b(?:no|zero|0|without)\s+(?:err|error|errors|fail|failed|failures|exceptions?)\b|\berror[-_ ]?free\b/i;
const JSON_EMBEDDED_ARRAY_KEYS = ["items", "results", "data", "records", "entries", "logs", "errors"] as const;

function jsonValType(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

function isPlainJsonObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isMeaningfulErrorValue(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === 0 || v === "") return false;
  if (typeof v === "string") {
    const t = v.trim();
    if (!t || /^(?:none|null|ok|false|0|n\/a)$/i.test(t)) return false;
    if (JSON_ANOMALY_BENIGN_RE.test(t)) return false;
    return true;
  }
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return Object.keys(v as Record<string, unknown>).length > 0;
  return true;
}

function summarizeJsonValue(val: unknown): string {
  if (val === null) return "null";
  if (Array.isArray(val)) return `array[${val.length}]`;
  switch (typeof val) {
    case "string": {
      const compact = val.replace(/\s+/g, " ").trim();
      return compact.length > 48
        ? JSON.stringify(safeSlice(compact, 47) + "…")
        : JSON.stringify(compact);
    }
    case "number":
    case "boolean":
      return String(val);
    case "object": {
      const keys = Object.keys(val as Record<string, unknown>);
      const sample = keys.slice(0, 4).join(", ");
      return `{${sample}${keys.length > 4 ? `, +${keys.length - 4}` : ""}}`;
    }
    default:
      return typeof val;
  }
}

function summarizeJsonItemCompact(val: unknown): string {
  if (!isPlainJsonObject(val)) return summarizeJsonValue(val);
  const keys = Object.keys(val);
  if (keys.length === 0) return "{}";
  const priority = [
    "status",
    "statusCode",
    "status_code",
    "ok",
    "level",
    "error",
    "message",
    "msg",
    "code",
    "name",
    "id",
  ];
  const ordered = [
    ...priority.filter((k) => k in val),
    ...keys.filter((k) => !priority.includes(k)),
  ];
  const parts: string[] = [];
  for (const k of ordered.slice(0, 4)) {
    parts.push(`${k}: ${summarizeJsonValue(val[k])}`);
  }
  if (ordered.length > 4) parts.push(`+${ordered.length - 4}`);
  return `{${parts.join(", ")}}`;
}

function analyzeJsonArraySchema(items: unknown[]): {
  schemaLine: string | null;
  nonNullableKeys: Set<string>;
} {
  const total = items.length;
  const fieldMap = new Map<string, { types: Set<string>; present: number; nulls: number }>();
  let objectCount = 0;
  const stride = total > 1000 ? Math.ceil(total / 1000) : 1;

  for (let i = 0; i < total; i += stride) {
    const item = items[i];
    if (!isPlainJsonObject(item)) continue;
    objectCount += 1;
    const keys = Object.keys(item);
    for (let j = 0; j < keys.length && j < 40; j++) {
      const k = keys[j]!;
      let info = fieldMap.get(k);
      if (!info) {
        if (fieldMap.size >= 40) continue;
        info = { types: new Set<string>(), present: 0, nulls: 0 };
        fieldMap.set(k, info);
      }
      info.present += 1;
      const vt = jsonValType(item[k]);
      info.types.add(vt);
      if (vt === "null") info.nulls += 1;
    }
  }

  const nonNullableKeys = new Set<string>();
  if (objectCount >= 5) {
    const maxRareNulls = Math.max(2, Math.floor(objectCount * 0.15));
    for (const [k, info] of fieldMap.entries()) {
      if (JSON_ANOMALY_ERROR_KEY_RE.test(k)) continue;
      const nonNull = info.present - info.nulls;
      if (
        info.present / objectCount >= 0.8 &&
        nonNull / objectCount >= 0.8 &&
        info.nulls >= 1 &&
        info.nulls <= maxRareNulls
      ) {
        nonNullableKeys.add(k);
      }
    }
  }

  if (objectCount === 0 || fieldMap.size === 0) {
    return { schemaLine: null, nonNullableKeys };
  }
  const sorted = [...fieldMap.entries()].sort((a, b) => {
    if (b[1].present !== a[1].present) return b[1].present - a[1].present;
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  });
  const shown = sorted.slice(0, 6).map(([k, info]) => {
    const tStr = [...info.types].sort().join("|");
    return `${k}:${tStr}`;
  });
  const more = sorted.length > 6 ? `, +${sorted.length - 6}` : "";
  return { schemaLine: `schema: ${shown.join(", ")}${more}`, nonNullableKeys };
}

function scoreJsonItemAnomaly(
  item: unknown,
  nonNullableKeys: Set<string>,
): { score: number; reason: string } | null {
  const reasons: string[] = [];
  let score = 0;

  const visit = (val: unknown, depth: number): void => {
    if (val === null || val === undefined) return;
    if (typeof val === "string") {
      if (
        depth === 0 &&
        val.length <= 4000 &&
        JSON_ANOMALY_ERROR_VAL_RE.test(val) &&
        !JSON_ANOMALY_BENIGN_RE.test(val)
      ) {
        reasons.push("error_text");
        score += 6;
      }
      return;
    }
    if (Array.isArray(val)) {
      if (depth >= 3) return;
      const lim = Math.min(val.length, 15);
      for (let i = 0; i < lim; i++) visit(val[i], depth + 1);
      return;
    }
    if (!isPlainJsonObject(val)) return;

    const keys = Object.keys(val);
    const lim = Math.min(keys.length, 40);
    for (let i = 0; i < lim; i++) {
      const k = keys[i]!;
      const v = val[k];
      if (depth === 0 && v === null && nonNullableKeys.has(k)) {
        reasons.push(`null(${k})`);
        score += 5;
        continue;
      }
      if (JSON_ANOMALY_STATUS_KEY_RE.test(k)) {
        const n =
          typeof v === "number"
            ? v
            : typeof v === "string" && /^\d{3}$/.test(v.trim())
              ? Number(v.trim())
              : Number.NaN;
        if (Number.isFinite(n) && n >= 400) {
          reasons.push(`${k}=${n}`);
          score += 10;
        }
      } else if (k === "code" || k === "errCode" || k === "error_code") {
        if (typeof v === "number" && Number.isFinite(v) && v >= 400 && v < 600) {
          reasons.push(`${k}=${v}`);
          score += 8;
        } else if (
          typeof v === "string" &&
          /^(?:ERR_|E[A-Z]{3,}|FAIL|FATAL)/i.test(v.trim())
        ) {
          reasons.push(`${k}=${v.trim()}`);
          score += 8;
        }
      }
      if (JSON_ANOMALY_OK_KEY_RE.test(k) && v === false) {
        reasons.push(`${k}=false`);
        score += 10;
      }
      if (JSON_ANOMALY_ERROR_KEY_RE.test(k) && isMeaningfulErrorValue(v)) {
        reasons.push(k);
        score += 10;
      }
      if (
        JSON_ANOMALY_LEVEL_KEY_RE.test(k) &&
        typeof v === "string" &&
        JSON_ANOMALY_BAD_LEVEL_RE.test(v.trim())
      ) {
        reasons.push(`${k}=${v.trim()}`);
        score += 10;
      }
      if (
        typeof v === "string" &&
        v.length <= 4000 &&
        !JSON_ANOMALY_ERROR_KEY_RE.test(k) &&
        !JSON_ANOMALY_LEVEL_KEY_RE.test(k) &&
        JSON_ANOMALY_ERROR_VAL_RE.test(v) &&
        !JSON_ANOMALY_BENIGN_RE.test(v)
      ) {
        reasons.push(`match(${k})`);
        score += 6;
      }
      if (depth < 3 && v !== null && typeof v === "object") {
        visit(v, depth + 1);
      }
    }
  };

  visit(item, 0);
  if (score === 0) return null;
  const uniq: string[] = [];
  for (const r of reasons) {
    if (!uniq.includes(r)) uniq.push(r);
    if (uniq.length >= 3) break;
  }
  return { score, reason: uniq.join(", ") };
}

interface ParsedJsonInput {
  format: "json" | "jsonl";
  data: unknown;
  lineNumbers?: number[];
}

function parseJsonOrJsonlInput(text: string): ParsedJsonInput | null {
  const trimmed = text.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_PREVIEW_SCAN_CHARS ||
    (trimmed[0] !== "{" && trimmed[0] !== "[")
  ) {
    return null;
  }
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if ((first === "{" && last === "}") || (first === "[" && last === "]")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed !== null && typeof parsed === "object") {
        return { format: "json", data: parsed };
      }
    } catch {
      // May be JSONL/NDJSON where first line starts with '{' and last ends with '}'.
    }
  }
  if (first === "{") {
    const rawLines = trimmed.split(/\r?\n/);
    const nonEmpty: Array<{ lineNo: number; text: string }> = [];
    for (let i = 0; i < rawLines.length && i < MAX_PREVIEW_SCAN_LINES; i++) {
      const l = rawLines[i]!.trim();
      if (l.length > 0) nonEmpty.push({ lineNo: i + 1, text: l });
    }
    if (nonEmpty.length < JSONL_MIN_LINES) return null;
    if (!nonEmpty[0]!.text.startsWith("{") || !nonEmpty[0]!.text.endsWith("}")) {
      return null;
    }
    const objects: unknown[] = [];
    const lineNumbers: number[] = [];
    let invalid = 0;
    const maxInvalid = Math.floor(nonEmpty.length * 0.1);
    for (const entry of nonEmpty) {
      if (!entry.text.startsWith("{") || !entry.text.endsWith("}")) {
        invalid += 1;
        if (invalid > maxInvalid) return null;
        continue;
      }
      try {
        const obj = JSON.parse(entry.text) as unknown;
        if (isPlainJsonObject(obj)) {
          objects.push(obj);
          lineNumbers.push(entry.lineNo);
        } else {
          invalid += 1;
          if (invalid > maxInvalid) return null;
        }
      } catch {
        invalid += 1;
        if (invalid > maxInvalid) return null;
      }
    }
    if (objects.length >= JSONL_MIN_LINES && objects.length / nonEmpty.length >= 0.9) {
      return { format: "jsonl", data: objects, lineNumbers };
    }
  }
  return null;
}

function tryBuildJsonPreview(
  text: string,
  maxLines: number,
  maxChars: number,
): { preview: string; truncated: boolean } | undefined {
  const input = parseJsonOrJsonlInput(text);
  if (!input) return undefined;

  const lines: string[] = [];
  if (Array.isArray(input.data)) {
    const arr = input.data as unknown[];
    const { schemaLine, nonNullableKeys } = analyzeJsonArraySchema(arr);
    const anomalies: Array<{ idx: number; score: number; reason: string }> = [];
    const scanLim = Math.min(arr.length, MAX_PREVIEW_SCAN_LINES);
    for (let i = 0; i < scanLim; i++) {
      const scored = scoreJsonItemAnomaly(arr[i], nonNullableKeys);
      if (scored) anomalies.push({ idx: i, score: scored.score, reason: scored.reason });
    }
    const kindLabel =
      input.format === "jsonl"
        ? `JSONL (${arr.length} objects)`
        : `JSON array (${arr.length} items)`;
    lines.push(
      anomalies.length > 0
        ? `${kindLabel}, ${anomalies.length} anomalies`
        : kindLabel,
    );
    if (schemaLine && maxLines >= 4) {
      lines.push(schemaLine);
    }

    const labelFor = (idx: number): string =>
      input.format === "jsonl"
        ? `L${input.lineNumbers?.[idx] ?? idx + 1}`
        : `[${idx}]`;

    const emitted = new Set<number>();
    const maxAnomalyBudget = Math.max(1, Math.floor((maxLines - lines.length) * 0.7));
    if (anomalies.length > 0) {
      const topAnomalies = anomalies
        .slice()
        .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx))
        .slice(0, maxAnomalyBudget)
        .sort((a, b) => a.idx - b.idx);
      for (const a of topAnomalies) {
        if (lines.length >= maxLines) break;
        emitted.add(a.idx);
        lines.push(`${labelFor(a.idx)} (!${a.reason}): ${summarizeJsonItemCompact(arr[a.idx])}`);
      }
    }

    const headLimit = anomalies.length > 0 ? Math.min(2, arr.length) : arr.length;
    for (let i = 0; i < headLimit && lines.length < maxLines; i++) {
      if (emitted.has(i)) continue;
      emitted.add(i);
      lines.push(`${labelFor(i)}: ${summarizeJsonItemCompact(arr[i])}`);
    }
    if (arr.length > 1 && lines.length < maxLines - 1 && !emitted.has(arr.length - 1)) {
      const remaining = arr.length - emitted.size - 1;
      if (remaining > 0) {
        lines.push(`... (+${remaining} more items)`);
      }
      if (lines.length < maxLines) {
        const lastIdx = arr.length - 1;
        emitted.add(lastIdx);
        lines.push(`${labelFor(lastIdx)}: ${summarizeJsonItemCompact(arr[lastIdx])}`);
      }
    } else if (arr.length > emitted.size && lines.length < maxLines) {
      lines.push(`... (+${arr.length - emitted.size} more items)`);
    }
  } else if (isPlainJsonObject(input.data)) {
    const rec = input.data;
    const keys = Object.keys(rec);
    const listed = keys.slice(0, 12).join(", ");
    lines.push(
      `JSON object (${keys.length} keys): ${listed}${keys.length > 12 ? `, +${keys.length - 12} more` : ""}`,
    );
    let embeddedAnomalyHint: string | null = null;
    for (const arrKey of JSON_EMBEDDED_ARRAY_KEYS) {
      const candidate = rec[arrKey];
      if (!Array.isArray(candidate) || candidate.length < 3) continue;
      const { nonNullableKeys } = analyzeJsonArraySchema(candidate);
      let firstBad: { idx: number; score: number; reason: string } | null = null;
      let badCount = 0;
      const lim = Math.min(candidate.length, MAX_PREVIEW_SCAN_LINES);
      for (let i = 0; i < lim; i++) {
        const s = scoreJsonItemAnomaly(candidate[i], nonNullableKeys);
        if (!s) continue;
        badCount += 1;
        if (!firstBad || s.score > firstBad.score) {
          firstBad = { idx: i, score: s.score, reason: s.reason };
        }
      }
      if (firstBad) {
        embeddedAnomalyHint = `${arrKey} anomalies: ${badCount} (e.g. [${firstBad.idx}] !${firstBad.reason})`;
        break;
      }
    }
    const priorityKeys = [
      "status",
      "ok",
      "error",
      "message",
      "count",
      "total",
      "name",
      "id",
      "type",
      "items",
      "results",
      "data",
      "files",
    ];
    const orderedKeys = [
      ...priorityKeys.filter((k) => k in rec),
      ...keys.filter((k) => !priorityKeys.includes(k)),
    ];
    const scalarBudget = Math.max(1, maxLines - 1 - (embeddedAnomalyHint ? 1 : 0));
    for (const k of orderedKeys.slice(0, scalarBudget)) {
      lines.push(`${k}: ${summarizeJsonValue(rec[k])}`);
    }
    if (embeddedAnomalyHint) {
      lines.push(embeddedAnomalyHint);
    }
  } else {
    lines.push(`JSON ${typeof input.data}: ${summarizeJsonValue(input.data)}`);
  }

  return finalizePreview(lines, maxLines, maxChars);
}

function splitBoundedLines(text: string): {
  lines: string[];
  scanTruncated: boolean;
} {
  const slice =
    text.length > MAX_PREVIEW_SCAN_CHARS
      ? text.slice(0, MAX_PREVIEW_SCAN_CHARS)
      : text;
  const split = slice.split(/\r?\n/);
  if (split.length > MAX_PREVIEW_SCAN_LINES) {
    return {
      lines: split.slice(0, MAX_PREVIEW_SCAN_LINES),
      scanTruncated: true,
    };
  }
  return {
    lines: split,
    scanTruncated: text.length > MAX_PREVIEW_SCAN_CHARS,
  };
}

const DIFF_NOISE_FILE_RE =
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|Pipfile\.lock|composer\.lock|Gemfile\.lock|go\.sum)$|\.(?:min\.(?:js|css)|map|snap)$/i;

function tryBuildDiffPreview(
  lines: string[],
  maxLines: number,
  maxChars: number,
): { preview: string; truncated: boolean } | undefined {
  let hasDiffGit = false;
  let hasMinusHeader = false;
  let hasPlusHeader = false;
  let hasHunk = false;
  const files: string[] = [];
  const noiseFiles: string[] = [];
  const seenFiles = new Set<string>();
  const seenNoise = new Set<string>();
  const hunks: string[] = [];
  const noiseHunks: string[] = [];
  let currentIsNoise = false;
  let lastMinusPath = "";
  let added = 0;
  let removed = 0;

  const recordFile = (rawPath: string) => {
    const clean = rawPath.replace(/^[ab]\//, "").trim();
    if (!clean || clean === "/dev/null") return;
    currentIsNoise = DIFF_NOISE_FILE_RE.test(clean);
    if (currentIsNoise) {
      if (!seenNoise.has(clean)) {
        seenNoise.add(clean);
        if (noiseFiles.length < 10) noiseFiles.push(clean);
      }
    } else if (!seenFiles.has(clean)) {
      seenFiles.add(clean);
      if (files.length < 10) files.push(clean);
    }
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      hasDiffGit = true;
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      if (m && m[2]) recordFile(m[2]);
    } else if (line.startsWith("--- ")) {
      hasMinusHeader = true;
      lastMinusPath = line.slice(4).replace(/^a\//, "").trim();
    } else if (line.startsWith("+++ ")) {
      hasPlusHeader = true;
      const rawPlus = line.slice(4).trim();
      const plusClean = rawPlus.replace(/^b\//, "");
      if (!hasDiffGit) {
        recordFile(plusClean === "/dev/null" ? lastMinusPath : rawPlus);
      } else if (plusClean && plusClean !== "/dev/null") {
        currentIsNoise = DIFF_NOISE_FILE_RE.test(plusClean);
      }
    } else if (line.startsWith("@@ ")) {
      hasHunk = true;
      if (currentIsNoise) {
        if (noiseHunks.length < 4) noiseHunks.push(line);
      } else if (hunks.length < 4) {
        hunks.push(line);
      }
    } else if (line.startsWith("+") && !line.startsWith("+++")) {
      added++;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      removed++;
    }
  }

  if (!hasDiffGit && !(hasMinusHeader && hasPlusHeader && hasHunk)) {
    return undefined;
  }

  const totalFiles = seenFiles.size + seenNoise.size;
  const out: string[] = [
    `Diff: ${totalFiles > 0 ? `${totalFiles} file(s)` : "patch"}, +${added}/-${removed} lines`,
  ];
  if (files.length > 0) {
    const fileSlots = Math.max(1, maxLines - (seenNoise.size > 0 ? 4 : 3));
    for (const f of files.slice(0, fileSlots)) {
      out.push(`file: ${f}`);
    }
    if (seenNoise.size > 0 && out.length < maxLines) {
      out.push(`skipped noise: ${seenNoise.size} file(s) (lockfile/min/map/snap)`);
    }
    for (const h of hunks) {
      if (out.length >= maxLines) break;
      out.push(h);
    }
  } else {
    for (const f of noiseFiles.slice(0, Math.max(1, maxLines - 3))) {
      out.push(`file: ${f}`);
    }
    for (const h of noiseHunks) {
      if (out.length >= maxLines) break;
      out.push(h);
    }
  }
  return finalizePreview(out, maxLines, maxChars);
}

function looksLikeCode(lines: string[], toolName?: string, kind?: string): boolean {
  if (isFileReadTool(toolName, kind)) return true;
  const sample = lines.slice(0, 40);
  if (sample.length === 0) return false;
  let codeSignals = 0;
  for (const l of sample) {
    if (
      LINE_NUMBER_PREFIX_RE.test(l) ||
      CODE_SYMBOL_LINE_RE.test(l) ||
      /^\s*(?:import |from .+ import |package |#include |use |using )/.test(l)
    ) {
      codeSignals++;
    }
  }
  return codeSignals >= 3;
}

function buildCodePreview(
  lines: string[],
  totalLines: number,
  maxLines: number,
  maxChars: number,
): { preview: string; truncated: boolean } {
  const symbols: string[] = [];
  for (let i = 0; i < lines.length && symbols.length < 8; i++) {
    const raw = lines[i] ?? "";
    const stripped = raw.replace(LINE_NUMBER_PREFIX_RE, "");
    if (CODE_SYMBOL_LINE_RE.test(stripped)) {
      symbols.push(`L${i + 1}: ${stripped.trim()}`);
    }
  }

  const out: string[] = [];
  const firstSym = symbols[0];
  if (firstSym !== undefined) {
    const firstNonEmpty = lines.find((l) => l.trim().length > 0);
    if (firstNonEmpty && !firstSym.includes(firstNonEmpty.trim().slice(0, 24))) {
      out.push(`head: ${firstNonEmpty.trim()}`);
    }
    out.push(`symbols (${symbols.length}+ in ${totalLines} lines):`);
    out.push(...symbols);
  } else {
    const headCount = Math.max(2, Math.floor((maxLines - 1) * 0.6));
    const tailCount = Math.max(1, maxLines - headCount - 1);
    const nonEmptyHead = lines.slice(0, headCount);
    out.push(...nonEmptyHead);
    if (lines.length > headCount + tailCount) {
      out.push(`... (${totalLines - headCount - tailCount} lines omitted) ...`);
      out.push(...lines.slice(lines.length - tailCount));
    } else if (lines.length > headCount) {
      out.push(...lines.slice(headCount));
    }
  }

  return finalizePreview(out, maxLines, maxChars);
}

function looksLikeLog(lines: string[], kind?: string): boolean {
  if (kind === "shell output" || kind === "search results") return true;
  let hits = 0;
  const sample = lines.slice(0, 60);
  for (const l of sample) {
    if (
      HIGH_SIGNAL_LOG_LINE_RE.test(l) ||
      /^\s*(?:\[\d|\d{4}-\d{2}-\d{2}|\d{2}:\d{2}:\d{2}|[\w./\\-]+:\d+:)/.test(l)
    ) {
      hits++;
    }
  }
  return hits >= 2;
}

interface NumberedLogLine {
  lineNo: number;
  text: string;
}

const LOG_MID_WINDOW_CHARS = 32_768;
const LOG_MID_MAX_LINES = 1_000;
const LOG_TAIL_WINDOW_CHARS = 16_384;
const LOG_DETAIL_LINE_RE =
  /^(?:\s{2,}|\t|\s*at\s+|\s*(?:expected|actual|caused by)\b)/i;

function extractMiddleLogWindow(text: string): NumberedLogLine[] {
  if (text.length <= MAX_PREVIEW_SCAN_CHARS + LOG_MID_WINDOW_CHARS) return [];
  const rawMidStart = Math.floor((text.length - LOG_MID_WINDOW_CHARS) / 2);
  const nl = text.indexOf("\n", rawMidStart);
  const midStart =
    nl !== -1 && nl + 1 < text.length ? nl + 1 : rawMidStart;
  const midBaseLine =
    midStart === 0 ? 1 : countLinesFast(text.slice(0, midStart));
  const rawEnd = Math.min(text.length, midStart + LOG_MID_WINDOW_CHARS);
  let midEnd = rawEnd;
  if (rawEnd < text.length) {
    const lastNl = text.lastIndexOf("\n", rawEnd);
    if (lastNl > midStart) midEnd = lastNl;
  }
  const split = text.slice(midStart, midEnd).split(/\r?\n/);
  const limit = Math.min(split.length, LOG_MID_MAX_LINES);
  const out: NumberedLogLine[] = new Array(limit);
  for (let i = 0; i < limit; i++) {
    out[i] = { lineNo: midBaseLine + i, text: split[i]! };
  }
  return out;
}

function extractTailLogWindow(
  text: string,
  headEntries: NumberedLogLine[],
  totalLines: number,
): NumberedLogLine[] {
  if (text.length <= MAX_PREVIEW_SCAN_CHARS && totalLines <= headEntries.length) {
    return headEntries;
  }
  const rawTailStart = Math.max(0, text.length - LOG_TAIL_WINDOW_CHARS);
  const tailNl = text.indexOf("\n", rawTailStart);
  let tailStart: number;
  if (tailNl !== -1 && tailNl + 1 < text.length) {
    tailStart = tailNl + 1;
  } else {
    const prevNl =
      rawTailStart > 0 ? text.lastIndexOf("\n", rawTailStart - 1) : -1;
    tailStart =
      prevNl !== -1 && text.length - (prevNl + 1) <= LOG_TAIL_WINDOW_CHARS * 2
        ? prevNl + 1
        : rawTailStart;
  }
  const tailBaseLine =
    tailStart === 0 ? 1 : countLinesFast(text.slice(0, tailStart));
  const split = text.slice(tailStart).split(/\r?\n/);
  const out: NumberedLogLine[] = [];
  for (let i = 0; i < split.length; i++) {
    out.push({ lineNo: tailBaseLine + i, text: split[i]! });
  }
  return out;
}

function buildLogPreview(
  text: string,
  headLines: string[],
  totalLines: number,
  maxLines: number,
  maxChars: number,
): { preview: string; truncated: boolean } {
  const headEntries: NumberedLogLine[] = headLines.map((line, i) => ({
    lineNo: i + 1,
    text: line,
  }));
  const midEntries = extractMiddleLogWindow(text);
  const tailEntries = extractTailLogWindow(text, headEntries, totalLines);
  const windows: NumberedLogLine[][] =
    tailEntries === headEntries
      ? [headEntries]
      : midEntries.length > 0
        ? [headEntries, midEntries, tailEntries]
        : [headEntries, tailEntries];

  const pickedByLine = new Map<number, string>();
  const seenTrimmed = new Set<string>();
  const pickedList: NumberedLogLine[] = [];
  const tryPick = (entry: NumberedLogLine): boolean => {
    const norm = entry.text.trim();
    if (!norm || pickedByLine.has(entry.lineNo) || seenTrimmed.has(norm)) {
      return false;
    }
    pickedByLine.set(entry.lineNo, entry.text);
    seenTrimmed.add(norm);
    pickedList.push(entry);
    return true;
  };

  // Keep up to 2 leading non-empty lines
  let leadCount = 0;
  for (const e of headEntries) {
    if (leadCount >= 2) break;
    if (tryPick(e)) leadCount++;
  }

  // Tier 1: real failures / errors / non-zero exit codes across head -> mid -> tail
  const signalCap = Math.max(2, Math.floor(maxLines / 2));
  let signals = 0;
  for (const win of windows) {
    for (let i = 0; i < win.length && signals < signalCap; i++) {
      const e = win[i]!;
      if (!isTier1DiagnosticLine(e.text)) continue;
      if (tryPick(e)) {
        signals++;
        if (signals < signalCap && i + 1 < win.length) {
          const next = win[i + 1]!;
          if (LOG_DETAIL_LINE_RE.test(next.text) && tryPick(next)) {
            signals++;
          }
        }
      }
    }
  }

  // Tier 2: remaining high-signal summary/warning lines
  if (signals < signalCap) {
    for (const win of windows) {
      for (const e of win) {
        if (signals >= signalCap) break;
        if (HIGH_SIGNAL_LOG_LINE_RE.test(e.text) && tryPick(e)) {
          signals++;
        }
      }
    }
  }

  // Keep non-empty tail lines within remaining budget (reserving 1 slot for gap marker)
  const tailBudget = Math.max(2, maxLines - pickedList.length - 1);
  const nonEmptyTail = tailEntries.filter((e) => e.text.trim().length > 0);
  for (const e of nonEmptyTail.slice(-tailBudget)) {
    tryPick(e);
  }

  pickedList.sort((a, b) => a.lineNo - b.lineNo);

  let gapIdx = -1;
  let bestGap = 1;
  for (let i = 0; i < pickedList.length - 1; i++) {
    const gap = pickedList[i + 1]!.lineNo - pickedList[i]!.lineNo;
    if (gap > bestGap) {
      bestGap = gap;
      gapIdx = i;
    }
  }

  const out: string[] = [];
  const needGapMarker =
    totalLines > pickedList.length && pickedList.length < maxLines && gapIdx !== -1;
  for (let i = 0; i < pickedList.length; i++) {
    const e = pickedList[i]!;
    out.push(`L${e.lineNo}: ${e.text}`);
    if (needGapMarker && i === gapIdx) {
      out.push(`... (${totalLines} lines total) ...`);
    }
  }
  if (
    totalLines > pickedList.length &&
    !needGapMarker &&
    pickedList.length < maxLines &&
    pickedList.length > 0 &&
    pickedList[pickedList.length - 1]!.lineNo < totalLines
  ) {
    out.push(`... (${totalLines} lines total) ...`);
  }

  return finalizePreview(out, maxLines, maxChars);
}

function buildProsePreview(
  lines: string[],
  totalLines: number,
  maxLines: number,
  maxChars: number,
): { preview: string; truncated: boolean } {
  const headings: string[] = [];
  for (const l of lines) {
    if (/^#{1,3}\s+\S/.test(l)) {
      headings.push(l.trim());
      if (headings.length >= 5) break;
    }
  }

  const out: string[] = [];
  if (headings.length >= 2) {
    out.push(...headings);
    const firstBody = lines.find(
      (l) => l.trim().length > 0 && !/^#{1,6}\s/.test(l),
    );
    if (firstBody) out.push(firstBody.trim());
  } else {
    const nonEmpty = lines.filter((l) => l.trim().length > 0);
    const headCount = Math.max(2, Math.ceil((maxLines - 1) / 2));
    const tailCount = Math.max(1, maxLines - headCount - 1);
    if (nonEmpty.length <= maxLines) {
      out.push(...nonEmpty);
    } else {
      out.push(...nonEmpty.slice(0, headCount));
      out.push(`... (${totalLines} lines total) ...`);
      out.push(...nonEmpty.slice(-tailCount));
    }
  }

  return finalizePreview(out, maxLines, maxChars);
}

/**
 * Build a deterministic, tiered structured preview for a stored tool result.
 * Priority: json → diff → code → log → prose.
 */
export function buildStructuredPreview(
  text: string,
  options: StructuredPreviewOptions = {},
): StructuredPreviewResult {
  const maxChars = options.maxChars ?? DEFAULT_MAX_PREVIEW_CHARS;
  const maxLines = options.maxLines ?? DEFAULT_MAX_PREVIEW_LINES;
  const totalLines = countLinesFast(text);

  const jsonRes = tryBuildJsonPreview(text, maxLines, maxChars);
  if (jsonRes) {
    return {
      preview: jsonRes.preview,
      tier: "json",
      totalLines,
      truncated: jsonRes.truncated,
    };
  }

  const { lines, scanTruncated } = splitBoundedLines(text);

  const diffRes = tryBuildDiffPreview(lines, maxLines, maxChars);
  if (diffRes) {
    return {
      preview: diffRes.preview,
      tier: "diff",
      totalLines,
      truncated: diffRes.truncated || scanTruncated,
    };
  }

  if (looksLikeCode(lines, options.toolName, options.kind)) {
    const codeRes = buildCodePreview(lines, totalLines, maxLines, maxChars);
    return {
      preview: codeRes.preview,
      tier: "code",
      totalLines,
      truncated: codeRes.truncated || scanTruncated || totalLines > maxLines,
    };
  }

  if (looksLikeLog(lines, options.kind)) {
    const logRes = buildLogPreview(text, lines, totalLines, maxLines, maxChars);
    return {
      preview: logRes.preview,
      tier: "log",
      totalLines,
      truncated: logRes.truncated || scanTruncated || totalLines > maxLines,
    };
  }

  const proseRes = buildProsePreview(lines, totalLines, maxLines, maxChars);
  return {
    preview: proseRes.preview,
    tier: "prose",
    totalLines,
    truncated: proseRes.truncated || scanTruncated || totalLines > maxLines,
  };
}

/**
 * Slice a stored text by 1-based line range and/or regex pattern without
 * returning the entire payload into model context.
 */
export function sliceStoredText(
  text: string,
  options: SliceStoredTextOptions,
): SliceStoredTextResult {
  const allLines = text.length === 0 ? [] : text.split(/\r?\n/);
  const totalLines = allLines.length;
  const rawMax =
    typeof options.maxLines === "number" && Number.isFinite(options.maxLines)
      ? Math.floor(options.maxLines)
      : DEFAULT_SLICE_MAX_LINES;
  const maxLines = Math.min(HARD_SLICE_MAX_LINES, Math.max(1, rawMax));

  if (totalLines === 0) {
    return {
      text: "",
      totalLines: 0,
      matchedLines: 0,
      lineStart: 1,
      lineEnd: 0,
      truncated: false,
    };
  }

  const rawStart =
    typeof options.lineStart === "number" && Number.isFinite(options.lineStart)
      ? Math.max(1, Math.floor(options.lineStart))
      : 1;
  if (rawStart > totalLines) {
    return {
      text: "",
      totalLines,
      matchedLines: 0,
      lineStart: rawStart,
      lineEnd: totalLines,
      truncated: false,
      outOfRange: true,
    };
  }
  const start = rawStart;
  const requestedEnd =
    typeof options.lineEnd === "number" && Number.isFinite(options.lineEnd)
      ? Math.min(totalLines, Math.max(start, Math.floor(options.lineEnd)))
      : totalLines;
  const maxChars =
    typeof options.maxChars === "number" &&
    Number.isFinite(options.maxChars) &&
    options.maxChars > 0
      ? Math.floor(options.maxChars)
      : Number.POSITIVE_INFINITY;

  if (options.pattern !== undefined && options.pattern.length > 0) {
    if (options.pattern.length > MAX_PATTERN_LENGTH) {
      return {
        text: "",
        totalLines,
        matchedLines: 0,
        lineStart: start,
        lineEnd: requestedEnd,
        truncated: false,
        error: `pattern exceeds ${MAX_PATTERN_LENGTH} characters`,
      };
    }
    if (isUnsafeRegexPattern(options.pattern)) {
      return {
        text: "",
        totalLines,
        matchedLines: 0,
        lineStart: start,
        lineEnd: requestedEnd,
        truncated: false,
        error:
          "unsafe regex pattern (nested quantifiers or backreferences are not allowed)",
      };
    }
    const flags = /[A-Z]/.test(options.pattern) ? "" : "i";
    let re: RegExp;
    try {
      re = new RegExp(options.pattern, flags);
    } catch (err) {
      return {
        text: "",
        totalLines,
        matchedLines: 0,
        lineStart: start,
        lineEnd: requestedEnd,
        truncated: false,
        error: `invalid regex pattern: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const matchIndices: number[] = [];
    for (let i = start - 1; i < requestedEnd; i++) {
      if (testLineSafe(re, allLines[i] ?? "")) matchIndices.push(i);
    }

    if (matchIndices.length === 0) {
      return {
        text: "",
        totalLines,
        matchedLines: 0,
        lineStart: start,
        lineEnd: requestedEnd,
        truncated: false,
      };
    }

    // Expand each match by ±1 line of context and merge overlapping spans.
    const included: number[] = [];
    let lastAdded = -1;
    let truncated = false;
    for (const idx of matchIndices) {
      const lo = Math.max(start - 1, idx - 1);
      const hi = Math.min(requestedEnd - 1, idx + 1);
      for (let j = lo; j <= hi; j++) {
        if (j <= lastAdded) continue;
        if (included.length >= maxLines) {
          truncated = true;
          break;
        }
        included.push(j);
        lastAdded = j;
      }
      if (truncated) break;
    }

    const rendered: string[] = [];
    const emittedIndices: number[] = [];
    let chars = 0;
    for (let k = 0; k < included.length; k++) {
      const idx = included[k];
      if (idx === undefined) continue;
      const prev = emittedIndices.length > 0 ? emittedIndices[emittedIndices.length - 1] : undefined;
      const needSep = prev !== undefined && idx > prev + 1;
      const entry = `L${idx + 1}: ${allLines[idx] ?? ""}`;
      const extraChars =
        (rendered.length > 0 ? 1 : 0) +
        (needSep ? 4 : 0) +
        entry.length;
      if (chars + extraChars > maxChars) {
        if (rendered.length === 0) {
          rendered.push(safeSlice(entry, Math.max(40, maxChars - 1)) + "…");
          emittedIndices.push(idx);
        }
        truncated = true;
        break;
      }
      if (needSep) rendered.push("---");
      rendered.push(entry);
      emittedIndices.push(idx);
      chars += extraChars;
    }

    const firstIncluded = emittedIndices[0] ?? start - 1;
    const lastIncluded = emittedIndices[emittedIndices.length - 1] ?? firstIncluded;
    return {
      text: rendered.join("\n"),
      totalLines,
      matchedLines: matchIndices.length,
      lineStart: firstIncluded + 1,
      lineEnd: lastIncluded + 1,
      truncated,
    };
  }

  // Pure line-range slice with exact char-budget tracking so lineEnd never skips lines
  const cappedEnd = Math.min(requestedEnd, start + maxLines - 1);
  let truncated = cappedEnd < requestedEnd;
  const rendered: string[] = [];
  let lastEmittedLine = start - 1;
  let chars = 0;
  for (let i = start - 1; i < cappedEnd; i++) {
    const entry = `L${i + 1}: ${allLines[i] ?? ""}`;
    const extraChars = (rendered.length > 0 ? 1 : 0) + entry.length;
    if (chars + extraChars > maxChars) {
      if (rendered.length === 0) {
        rendered.push(safeSlice(entry, Math.max(40, maxChars - 1)) + "…");
        lastEmittedLine = i + 1;
      }
      truncated = true;
      break;
    }
    rendered.push(entry);
    lastEmittedLine = i + 1;
    chars += extraChars;
  }
  return {
    text: rendered.join("\n"),
    totalLines,
    matchedLines: rendered.length,
    lineStart: start,
    lineEnd: Math.max(start, lastEmittedLine),
    truncated,
  };
}
