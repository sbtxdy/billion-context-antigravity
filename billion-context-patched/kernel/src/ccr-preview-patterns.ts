/**
 * Shared tool-name normalization, error-signal regexes, diff-path helpers, and
 * slice regex utilities for CCR classification and structured previews.
 */

export const FILE_READ_TOOL_RE =
  /^(?:read|read_file|read_slices|quick_outline|view_file|view_file_outline|view_code_item|cat|head|tail|open_file|get_file|open)$/i;

export const READ_ONLY_SEARCH_TOOL_RE =
  /^(?:batch_search|grep|grep_search|find_by_name|find_files|list_dir|glob|ripgrep|rg|search_files|ast_grep|ls|inspect|trace|analyze|changes|bm_read|bm_search|bm_find|bm_list|bm_context|qmd_(?:query|get|multi_get|status|metadata))$/i;

export const NON_ERROR_BODY_TOOL_RE =
  /^(?:enter_plan_mode|exit_plan_mode|update_steps|update_focus|ask_question|notify_user|invoke_subagent|send_message|manage_subagents|manage_task|explorer_ask_card|explorer_show_files_inline)$/i;

export const LEADING_ERROR_RE =
  /^(?:Error|TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|AssertionError|FAIL|FAILED|FATAL|PANIC|Exception|Traceback \(most recent call last\)|error\[E\d+\]|error: could not compile|error MSB\d+:|error C\d+:|Build FAILED\.|ParserError|FullyQualifiedErrorId|npm ERR!|ERR!|ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|ECONNREFUSED|ETIMEDOUT|Command failed|exit status [1-9]\d*|Exit code:?\s*(?:-[1-9]\d*|[1-9]\d*|0x[0-9a-f]*[1-9a-f][0-9a-f]*))(?:\b|:|\s|$)/i;

export const NONZERO_EXIT_RE =
  /(?:^|\n)\s*(?:(?:command|process)\s+exited\s+with\s+(?:non-zero\s+status|code)|exit(?:ed with)?\s+(?:code|status)|return\s*code)\s*[:=]?\s*(?:-[1-9]\d*|[1-9]\d*|0x[0-9a-f]*[1-9a-f][0-9a-f]*)\b/i;

export const BODY_ERROR_LINE_RE =
  /(?:^|\n)(?:\s*(?:FAIL\s+|✖\s+|not ok \d+\b|error\[E\d+\]:|error:\s+could not compile\b|Build FAILED\.|test result: FAILED\.|thread '[^']+' panicked at |Traceback \(most recent call last\):|--- FAIL:\s+|FAIL\t|FAILED\s+\S|FATAL[:\s]|PANIC[:\s]|UnhandledPromiseRejection|AssertionError\b|ParserError\b|FullyQualifiedErrorId\s*:|At line:\d+\s+char:\d+|npm ERR!)|[^\n]*(?:\berror TS\d+:|:\s*error\[E\d+\]:|\berror\s+MSB\d+:|\berror\s+C\d+:|\b0x[cC][0-9a-fA-F]{7}\b|\bParserError\b|\bFullyQualifiedErrorId\s*:|\bAt line:\d+\s+char:\d+|\b[1-9]\d*\s+failed\b|ℹ\s+fail\s+[1-9]\d*\b))/;

export const HIGH_SIGNAL_LOG_LINE_RE =
  /(?:\b(?:ERROR|WARN(?:ING)?|FAIL(?:ED)?|FATAL|PANIC|PASS(?:ED)?|SUMMARY|TOTAL|TESTS?|PASSED|SKIPPED|EXIT(?:ED)?\s+(?:CODE|STATUS)|ParserError|FullyQualifiedErrorId)\b|error(?:\[E\d+\]|\s+(?:TS|MSB|C)\d+):|error:\s+could not compile\b|Build FAILED\.|At line:\d+\s+char:\d+|\b0x[cC][0-9a-fA-F]{7}\b|^\s*(?:not ok \d+|ok \d+|✓|✔|✗|✖|--- (?:FAIL|PASS):))/i;

export const BENIGN_ZERO_LOG_RE =
  /\b(?:0|zero|no)\s+(?:failed|failures?|errors?)\b|\b(?:fail(?:ed)?|errors?)\s*[:=]\s*0\b|ℹ\s+fail\s+0\b|\berror[-_ ]?free\b/i;

export const DIAGNOSTIC_ERROR_LOG_LINE_RE =
  /(?:^\s*(?:FAIL\s+|✖\s+|✗\s+|not ok \d+\b|--- FAIL:\s+|FAIL\t|FAILED\s+\S|FATAL[:\s]|PANIC[:\s]|Traceback \(most recent call last\):|AssertionError\b|TypeError:|ReferenceError:|SyntaxError:|RangeError:|Build FAILED\.|ParserError\b|FullyQualifiedErrorId\s*:|At line:\d+\s+char:\d+|npm ERR!|error\[E\d+\]:|error:\s+could not compile\b)|(?:\b(?:ERROR|FATAL|PANIC|ParserError)\b|FullyQualifiedErrorId\s*:|At line:\d+\s+char:\d+|error\s+(?:TS|MSB|C)\d+:|error\[E\d+\]:|\b0x[cC][0-9a-fA-F]{7}\b|(?:exited\s+with\s+(?:non-zero\s+status|code)|exit\s+(?:code|status)\s*[:=]?\s*)(?:-[1-9]\d*|[1-9]\d*|0x[0-9a-f]*[1-9a-f][0-9a-f]*)\b|\b[1-9]\d*\s+(?:failed|errors?)\b|ℹ\s+fail\s+[1-9]\d*\b))/i;

export const CODE_SYMBOL_LINE_RE =
  /^\s*(?:export\s+(?:default\s+)?)?(?:(?:async\s+)?function\s+[\w-]+|(?:filter|workflow)\s+[\w-]+|class\s+\w+|interface\s+\w+|type\s+\w+\s*=|enum\s+\w+|namespace\s+[\w.:]+|const\s+\w+\s*=\s*(?:async\s*)?\(|(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+\w+|(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|impl)\s+\w+|(?:async\s+)?def\s+\w+|func\s+(?:\([^)]+\)\s*)?\w+|(?:public|private|protected|internal)\s+(?:static\s+|final\s+|abstract\s+|sealed\s+|partial\s+|async\s+)*(?:class|interface|struct|enum|record)\s+\w+|module\.exports\b)/;

// Strip leading line-number gutters (`12: `, `12 | `, `12 │ `, `12→`, `12\t`)
// including agyrs box-drawing `│` (U+2502) and arrow `→` (U+2192) prefixes.
export const LINE_NUMBER_PREFIX_RE = /^\s*\d+\s*(?:[:|\u2502\u2192]|\t)\s?/;

export const LARGE_JSON_EDGE_ERROR_RE =
  /(?<!\\)"(?:isError|is_error)"\s*:\s*true\b|(?<!\\)"ok"\s*:\s*false\b|(?<!\\)"(?:exitCode|exit_code)"\s*:\s*-?[1-9]\d*\b/;

export const LARGE_JSON_OK_TRUE_RE = /(?<!\\)"ok"\s*:\s*true\b/;

export const LARGE_JSON_EDGE_ERROR_FIELD_RE =
  /(?<!\\)"error"\s*:\s*(?:\{|"(?:[ \t]|\\[tnr])*(?:[^"\\\s]|\\[^tnr]))/;

export const DIFF_NOISE_FILE_RE =
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|Pipfile\.lock|composer\.lock|Gemfile\.lock|go\.sum)$|\.(?:min\.(?:js|css)|map|snap)$/i;

export const DIFF_GIT_HEADER_RE =
  /^diff --git (?:"a\/((?:[^"\\]|\\.)+)"|a\/(.+?)) (?:"b\/((?:[^"\\]|\\.)+)"|b\/(.+))$/;

export function normalizeBareToolName(toolName: string): string {
  const tail = toolName.split(/[./:]/).pop() ?? toolName;
  const dunder = tail.lastIndexOf("__");
  const afterDunder = dunder >= 0 ? tail.slice(dunder + 2) : tail;
  return afterDunder
    .replace(/^mcp_(?:agyrs_agyrs_|agyrs_|basic[-_]memory_|win[-_]explorer_)/i, "")
    .replace(/^mcp_qmd_/i, "qmd_")
    .replace(/^agyrs_/i, "");
}

/** Unquote a git diff header path (`"a/src/my file.ts"` → `src/my file.ts`). */
export function unquoteDiffPath(raw: string): string {
  let s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    s = s.slice(1, -1).replace(/\\(["\\])/g, "$1");
  }
  return s.replace(/^[ab]\//, "").trim();
}

/** True only when a regex pattern contains an unescaped literal ASCII uppercase
 *  letter. Regex escape tokens (`\S`, `\D`, `\W`, `\B`, `\p{...}`, `\P{...}`,
 *  etc.) are skipped so smart-case slicing does not drop `"i"` falsely. */
export function patternHasLiteralUppercase(pattern: string): boolean {
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) break;
      if ((next === "p" || next === "P") && pattern[i + 2] === "{") {
        const close = pattern.indexOf("}", i + 3);
        if (close !== -1) {
          i = close;
          continue;
        }
      }
      i++;
      continue;
    }
    if (ch >= "A" && ch <= "Z") return true;
  }
  return false;
}

export type OutlineLanguage =
  | "ts"
  | "python"
  | "rust"
  | "go"
  | "powershell"
  | "clike"
  | "unknown";

export interface SourceLine {
  lineNo: number;
  text: string;
  gapBefore: boolean;
}

export interface ExtractedSourceLines {
  lines: SourceLine[];
  usedExplicitLineNumbers: boolean;
  skippedHeaderLines: number;
}

const GUTTER_LINE_RE = /^([ \t]*)([1-9]\d{0,6})([ \t]*[:|\u2502\u2192]|\t)(.*)$/;
const TOOL_META_HEADER_RE =
  /^(?:Showing (?:lines|bytes?)\b|Lines?\s+\d|Partial read\b|File(?:\s+Path)?:|Path:|Total\s+(?:lines?|bytes?):|===|---|\.\.\.|\[(?:truncated|excerpt|file|slice|showing)|##\s+Query\b|Excerpt\b|Slice\b)/i;

export const OUTLINE_CONTROL_KEYWORDS = new Set(
  "if else for while do switch case default catch finally try return throw new delete typeof void await yield with sizeof alignof decltype static_assert elif except match loop unsafe where select defer go using lock fixed checked unchecked synchronized assert super this goto break continue import export from as in of not and or is param begin process end trap foreach".split(" "),
);

const OUTLINE_REGEX_PREV_KEYWORDS = new Set(
  "return throw case in of typeof void delete new else do yield await".split(" "),
);

type GutterDelim = ":" | "|" | "\u2502" | "\u2192" | "\t";

function gutterDelimOf(sep: string): GutterDelim {
  if (sep === "\t") return "\t";
  const last = sep[sep.length - 1];
  return last === "|" || last === "\u2502" || last === "\u2192" ? last : ":";
}

/**
 * Extract 1-based source lines while detecting and stripping explicit tool
 * line-number gutters (`123: `, `123| `, `123│ `, `123→`, `123\t`) without
 * losing code indentation or falsely triggering on JS numeric-key objects.
 */
export function extractSourceLines(rawLines: readonly string[]): ExtractedSourceLines {
  const parsed: Array<{ lineNo: number; delim: GutterDelim; rest: string } | null> =
    new Array(rawLines.length).fill(null);
  const delimCounts = new Map<GutterDelim, number>();
  let nonEmptyCount = 0;
  let firstNonEmptyIdx = -1;
  let lastNonEmptyIdx = -1;

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i] ?? "";
    if (raw.trim().length > 0) {
      nonEmptyCount++;
      if (firstNonEmptyIdx === -1) firstNonEmptyIdx = i;
      lastNonEmptyIdx = i;
    }
    const m = GUTTER_LINE_RE.exec(raw);
    if (!m) continue;
    const lineNo = Number(m[2]);
    if (!Number.isSafeInteger(lineNo) || lineNo <= 0) continue;
    const delim = gutterDelimOf(m[3]!);
    parsed[i] = { lineNo, delim, rest: m[4] ?? "" };
    delimCounts.set(delim, (delimCounts.get(delim) ?? 0) + 1);
  }

  let dominantDelim: GutterDelim | null = null;
  let dominantCount = 0;
  for (const [d, c] of delimCounts.entries()) {
    if (c > dominantCount) {
      dominantCount = c;
      dominantDelim = d;
    }
  }

  let useExplicit = false;
  if (dominantDelim !== null && dominantCount >= 3 && nonEmptyCount > 0) {
    let consecutiveSteps = 0;
    let prevLineNo = -1;
    let blanksBetween = 0;
    let firstMatchedIdx = -1;
    let lastMatchedIdx = -1;
    for (let i = 0; i < parsed.length; i++) {
      const p = parsed[i];
      if (p && p.delim === dominantDelim) {
        if (firstMatchedIdx === -1) firstMatchedIdx = i;
        lastMatchedIdx = i;
        if (prevLineNo !== -1) {
          const diff = p.lineNo - prevLineNo;
          if (diff === 1 || (blanksBetween > 0 && diff >= 1 && diff <= blanksBetween + 1)) {
            consecutiveSteps++;
          }
        }
        prevLineNo = p.lineNo;
        blanksBetween = 0;
      } else if ((rawLines[i] ?? "").trim().length === 0) {
        blanksBetween++;
      }
    }

    let blocked = false;
    let leadingHeaderCount = 0;
    if (firstNonEmptyIdx !== -1 && firstNonEmptyIdx < firstMatchedIdx) {
      for (let i = firstNonEmptyIdx; i < firstMatchedIdx; i++) {
        const t = (rawLines[i] ?? "").trim();
        if (t.length === 0) continue;
        if (!TOOL_META_HEADER_RE.test(t)) {
          blocked = true;
          break;
        }
        leadingHeaderCount++;
      }
      if (leadingHeaderCount > 8) blocked = true;
    }
    if (lastNonEmptyIdx !== -1 && lastNonEmptyIdx > lastMatchedIdx) {
      const tail = (rawLines[lastNonEmptyIdx] ?? "").trim();
      if (/^[}\]);,]+$/.test(tail) || (!TOOL_META_HEADER_RE.test(tail) && /[={};]$/.test(tail))) {
        blocked = true;
      }
    }
    const effectiveNonEmpty = Math.max(1, nonEmptyCount - leadingHeaderCount);
    if (
      !blocked &&
      dominantCount / effectiveNonEmpty >= 0.7 &&
      consecutiveSteps >= Math.max(2, Math.floor(dominantCount * 0.55))
    ) {
      useExplicit = true;
    }
  }

  if (!useExplicit || dominantDelim === null) {
    return {
      lines: rawLines.map((text, idx) => ({ lineNo: idx + 1, text, gapBefore: false })),
      usedExplicitLineNumbers: false,
      skippedHeaderLines: 0,
    };
  }

  let nonEmptyRest = 0;
  let leadingSpaceRest = 0;
  if (dominantDelim !== "\t") {
    for (const p of parsed) {
      if (!p || p.delim !== dominantDelim || p.rest.length === 0) continue;
      nonEmptyRest++;
      if (p.rest.charCodeAt(0) === 32) leadingSpaceRest++;
    }
  }
  const stripSingleSpace =
    dominantDelim !== "\t" && nonEmptyRest > 0 && leadingSpaceRest / nonEmptyRest >= 0.9;

  const out: SourceLine[] = [];
  let prevLineNo = -1;
  let skippedHeaderLines = 0;
  for (let i = 0; i < parsed.length; i++) {
    const p = parsed[i];
    if (!p || p.delim !== dominantDelim) {
      if ((rawLines[i] ?? "").trim().length > 0) skippedHeaderLines++;
      continue;
    }
    const text = stripSingleSpace && p.rest.charCodeAt(0) === 32 ? p.rest.slice(1) : p.rest;
    out.push({ lineNo: p.lineNo, text, gapBefore: prevLineNo !== -1 && p.lineNo !== prevLineNo + 1 });
    prevLineNo = p.lineNo;
  }
  return { lines: out, usedExplicitLineNumbers: true, skippedHeaderLines };
}

export function isLikelyNonSourceBlob(lines: readonly SourceLine[]): boolean {
  const sample: string[] = [];
  for (let i = 0; i < lines.length && sample.length < 120; i++) {
    const t = lines[i]!.text.trim();
    if (t.length > 0) sample.push(t);
  }
  if (sample.length === 0) return true;

  const first = sample[0]!;
  const last = sample[sample.length - 1]!;
  if ((first.startsWith("{") && last.endsWith("}")) || (first.startsWith("[") && last.endsWith("]"))) {
    let jsonLines = 0;
    for (const l of sample) {
      if (/^"[^"\n]+"\s*:/.test(l) || /^[\[\]{},]+$/.test(l) || (l.startsWith("{") && l.endsWith("}"))) {
        jsonLines++;
      }
    }
    if (jsonLines / sample.length >= 0.65) return true;
  }

  let hasDiffGit = false;
  let hasMinus = false;
  let hasPlus = false;
  let hasHunk = false;
  for (const l of sample.slice(0, 40)) {
    if (l.startsWith("diff --git ")) hasDiffGit = true;
    else if (l.startsWith("--- ")) hasMinus = true;
    else if (l.startsWith("+++ ")) hasPlus = true;
    else if (l.startsWith("@@ ")) hasHunk = true;
  }
  if (hasDiffGit || (hasMinus && hasPlus && hasHunk)) return true;

  let totalSampleChars = 0;
  let veryLongLines = 0;
  let minifiedLines = 0;
  for (const l of sample) {
    totalSampleChars += l.length;
    if (l.length >= 500) veryLongLines++;
    if (l.length >= 300) {
      let spaces = 0;
      let semis = 0;
      let punct = 0;
      const cap = Math.min(l.length, 2000);
      for (let i = 0; i < cap; i++) {
        const c = l.charCodeAt(i);
        if (c === 32 || c === 9) spaces++;
        else if (c === 59) { semis++; punct++; }
        else if (c === 123 || c === 125 || c === 44 || c === 40) punct++;
      }
      if (punct >= 8 && (spaces / cap < 0.14 || semis >= 6)) minifiedLines++;
    }
  }
  const meanLineLen = totalSampleChars / sample.length;
  if (
    (meanLineLen > 400 && minifiedLines >= 1) ||
    (veryLongLines / sample.length >= 0.3 && minifiedLines / sample.length >= 0.25) ||
    (meanLineLen > 600 && sample.length <= 20)
  ) {
    return true;
  }

  let logLines = 0;
  let mdHeadings = 0;
  let mdFences = 0;
  let mdLinks = 0;
  let proseLines = 0;
  let codeOutsideFences = 0;
  let inFence = false;
  for (const l of sample) {
    if (/^```/.test(l)) {
      mdFences++;
      inFence = !inFence;
      continue;
    }
    if (/^(?:\[\d{2,4}[-/:]|\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}|\d{2}:\d{2}:\d{2}(?:\.\d+)?\s|\[?(?:INFO|DEBUG|WARN(?:ING)?|ERROR|TRACE|FATAL)\]?[\s:|])/.test(l)) {
      logLines++;
    }
    if (!inFence) {
      if (/^#{1,4}\s+\S/.test(l) && !/^#\s*(?:include|define|pragma|if|ifdef|ifndef|endif|region|requires)\b/i.test(l)) {
        mdHeadings++;
      }
      if (/\[[^\]]{1,80}\]\([^)\s]+\)/.test(l)) mdLinks++;
      if (/^(?:import\s|from\s+\S+\s+import\s|export\s|package\s|use\s+\S+::|using\s+[A-Z]|#include\s|def\s+\w+\(|class\s+\w+[:{(]|pub\s+(?:fn|struct|enum|trait)|fn\s+\w+|func\s+|function\s+[\w-]+|interface\s+\w+)/.test(l)) {
        codeOutsideFences++;
      }
      if (!/[{};=()[\]]/.test(l) && l.length >= 28 && ((l.split(/\s+/).length >= 6 && /[.!?。！？:：]$/.test(l)) || /[\u4e00-\u9fff]{10,}/.test(l))) {
        proseLines++;
      }
    }
  }
  if (logLines >= 4 && logLines / sample.length >= 0.3) return true;
  if (mdHeadings >= 2 && codeOutsideFences === 0 && (mdFences >= 1 || mdLinks >= 1 || proseLines >= 2)) {
    return true;
  }
  if (codeOutsideFences === 0 && proseLines >= 6 && proseLines / sample.length >= 0.55) {
    return true;
  }
  return false;
}

const OUTLINE_LANG_RULES: ReadonlyArray<{ lang: Exclude<OutlineLanguage, "unknown">; re: RegExp; weight: number }> = [
  { lang: "powershell", re: /^#requires\s+-|^<#/i, weight: 5 },
  { lang: "powershell", re: /^(?:function|filter|workflow)\s+(?:(?:global|script|local|private):)?[A-Za-z_]\w*-[A-Za-z_][\w-]*/i, weight: 6 },
  { lang: "powershell", re: /^param\s*\(|^\[(?:CmdletBinding|Parameter|OutputType)\b/i, weight: 5 },
  { lang: "powershell", re: /\$(?:PSScriptRoot|PSBoundParameters|PSVersionTable|env:|true|false|null)\b/i, weight: 3 },
  { lang: "powershell", re: /\s-(?:eq|ne|gt|lt|ge|le|match|notmatch|like|and|or)\b/i, weight: 2 },
  { lang: "ts", re: /^export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|var|namespace|abstract\s+class)\b/, weight: 4 },
  { lang: "ts", re: /^import\s+(?:type\s+)?(?:\{|[\w$*]+)\s+.*\bfrom\s+['"]|^module\.exports\b/, weight: 5 },
  { lang: "ts", re: /^(?:async\s+)?function\s+\w+\s*(?:<[^>]+>)?\s*\(/, weight: 3 },
  { lang: "ts", re: /^(?:interface|type)\s+[A-Z]\w*(?:<[^>]+>)?\s*(?:extends\b|=|\{)/, weight: 4 },
  { lang: "ts", re: /^(?:const|let|var)\s+[A-Za-z_$][\w$]*(?:\s*:\s*[^=]+)?\s*=/, weight: 2 },
  { lang: "ts", re: /=>\s*\{|\b(?:readonly|unknown|Promise<|Record<|undefined)\b|===|!==/, weight: 1 },
  { lang: "python", re: /^(?:async\s+)?def\s+[A-Za-z_]\w*\s*\([^)]*\)\s*(?:->\s*[^:]+)?\s*:/, weight: 5 },
  { lang: "python", re: /^class\s+[A-Za-z_]\w*(?:\s*\([^)]*\))?\s*:/, weight: 5 },
  { lang: "python", re: /^from\s+[\w.]+\s+import\s+|^if\s+__name__\s*==\s*['"]__main__['"]\s*:/, weight: 5 },
  { lang: "python", re: /\b(?:self\.|elif\s+|None\b|True\b|False\b)/, weight: 1 },
  { lang: "rust", re: /^(?:pub(?:\([^)]*\))?\s+)?(?:const\s+|async\s+|unsafe\s+)*fn\s+[A-Za-z_]\w*/, weight: 5 },
  { lang: "rust", re: /^(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|mod)\s+[A-Za-z_]\w*|^(?:unsafe\s+)?impl(?:<[^>]*>)?\s+/, weight: 4 },
  { lang: "rust", re: /^use\s+(?:crate|self|super|std|[a-z_]\w*)::|^#\[(?:derive|cfg|test|allow|inline|tokio)/, weight: 5 },
  { lang: "go", re: /^package\s+[a-z_]\w*\s*$/, weight: 5 },
  { lang: "go", re: /^func\s+(?:\([^)]+\)\s*)?[A-Za-z_]\w*\s*(?:\[[^\]]+\])?\s*\(/, weight: 6 },
  { lang: "go", re: /^type\s+[A-Za-z_]\w*(?:\[[^\]]+\])?\s+(?:struct|interface)\s*\{/, weight: 5 },
  { lang: "go", re: /:=|\b(?:defer|chan|go)\s+/, weight: 1 },
  { lang: "clike", re: /^#\s*(?:include|pragma|ifndef|ifdef|define)\b/, weight: 5 },
  { lang: "clike", re: /^using\s+[A-Z][\w.]*\s*;?|^package\s+[\w.]+\s*;|^import\s+(?:static\s+)?[\w.*]+\s*;/, weight: 5 },
  { lang: "clike", re: /^(?:public|private|protected|internal)\s+(?:static\s+|final\s+|abstract\s+|sealed\s+|partial\s+|virtual\s+|override\s+|async\s+)*(?:class|interface|struct|enum|record)\s+[A-Za-z_]\w*/, weight: 5 },
  { lang: "clike", re: /^(?:template\s*<|namespace\s+[A-Za-z_][\w.:]*|typedef\s+(?:struct|enum))|\bstd::|\bnullptr\b|\bSystem\.out\./, weight: 4 },
  { lang: "clike", re: /^(?:(?:static|inline|extern|virtual|constexpr|public|private|protected)\s+)*(?:void|int|bool|char|float|double|long|size_t|uint\d+_t|int\d+_t|auto|String|Task<)\s+[*&]*[A-Za-z_][\w:]*\s*\(/, weight: 3 },
];

export function detectOutlineLanguage(
  lines: readonly SourceLine[],
  hint?: OutlineLanguage,
): OutlineLanguage {
  if (hint && hint !== "unknown") return hint;
  const scores: Record<Exclude<OutlineLanguage, "unknown">, number> = {
    ts: 0, rust: 0, go: 0, python: 0, powershell: 0, clike: 0,
  };
  let inspected = 0;
  for (let i = 0; i < lines.length && inspected < 250; i++) {
    const t = lines[i]!.text.trim();
    if (t.length === 0) continue;
    inspected++;
    const line = t.length > 512 ? t.slice(0, 512) : t;
    for (const rule of OUTLINE_LANG_RULES) {
      if (rule.re.test(line)) scores[rule.lang] += rule.weight;
    }
  }
  const order: Array<Exclude<OutlineLanguage, "unknown">> = [
    "ts", "rust", "go", "python", "powershell", "clike",
  ];
  let best: OutlineLanguage = "unknown";
  let bestScore = 1;
  for (const lang of order) {
    if (scores[lang] > bestScore) {
      bestScore = scores[lang];
      best = lang;
    }
  }
  return best;
}

export interface ScannedCodeLine {
  lineNo: number;
  clean: string;
  indent: number;
  depthBefore: number;
  depthAfter: number;
  parenAfter: number;
  hasOpenBrace: boolean;
  hasBodyOpenBrace: boolean;
  hasCloseBrace: boolean;
  hasTopLevelSemi: boolean;
  gapBefore: boolean;
}

function measureCodeIndent(text: string): number {
  let indent = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 32) indent += 1;
    else if (c === 9) indent += 4;
    else break;
  }
  return indent;
}

function isCodeIdentChar(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36;
}

function isCodeHexDigit(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

/**
 * Single-pass O(N) lexical masker that blanks comments, strings, docstrings,
 * raw/here strings, and JS regex literals to spaces while tracking brace depth.
 */
export function scanCleanCodeLines(
  lines: readonly SourceLine[],
  lang: Exclude<OutlineLanguage, "unknown">,
): ScannedCodeLine[] {
  const result: ScannedCodeLine[] = new Array(lines.length);
  let braceDepth = 0;
  let parenDepth = 0;
  let blockCommentDepth = 0;
  let tripleQuote: '"""' | "'''" | null = null;
  let inBacktick = false;
  let psHereQuote: '"' | "'" | null = null;
  let rustRawHashes = -1;
  let clikeRawDelim: string | null = null;
  let clikeVerbatim = false;
  const tplBraceStack: number[] = [];

  for (let li = 0; li < lines.length; li++) {
    const src = lines[li]!;
    if (src.gapBefore) {
      braceDepth = 0;
      parenDepth = 0;
      blockCommentDepth = 0;
      tripleQuote = null;
      inBacktick = false;
      psHereQuote = null;
      rustRawHashes = -1;
      clikeRawDelim = null;
      clikeVerbatim = false;
      tplBraceStack.length = 0;
    }

    const raw = src.text;
    const depthBefore = braceDepth;
    let hasOpenBrace = false;
    let hasBodyOpenBrace = false;
    let hasCloseBrace = false;
    let hasTopLevelSemi = false;

    if (lang === "powershell" && psHereQuote !== null) {
      if (raw.startsWith(psHereQuote === '"' ? '"@' : "'@")) psHereQuote = null;
      result[li] = {
        lineNo: src.lineNo,
        clean: "",
        indent: measureCodeIndent(raw),
        depthBefore,
        depthAfter: braceDepth,
        parenAfter: parenDepth,
        hasOpenBrace: false,
        hasBodyOpenBrace: false,
        hasCloseBrace: false,
        hasTopLevelSemi: false,
        gapBefore: src.gapBefore,
      };
      continue;
    }

    const chars: string[] = [];
    let quote: '"' | "'" | null = null;
    let prevNonWs = "";
    let prevIdent = "";
    let curIdent = "";
    const flushIdent = () => {
      if (curIdent.length > 0) {
        prevIdent = curIdent;
        curIdent = "";
      }
    };

    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i]!;
      const next = raw[i + 1];

      if (blockCommentDepth > 0) {
        if (lang === "powershell") {
          if (ch === "#" && next === ">") { blockCommentDepth = 0; i++; }
        } else if (lang === "rust" && ch === "/" && next === "*") {
          blockCommentDepth++; i++;
        } else if (ch === "*" && next === "/") {
          blockCommentDepth--; i++;
        }
        chars.push(" ");
        continue;
      }
      if (tripleQuote !== null) {
        if (ch === "\\" && i + 1 < raw.length) { chars.push(" ", " "); i++; continue; }
        if (raw.startsWith(tripleQuote, i)) { tripleQuote = null; chars.push(" ", " ", " "); i += 2; continue; }
        chars.push(" ");
        continue;
      }
      if (rustRawHashes >= 0) {
        if (ch === '"') {
          let ok = true;
          for (let h = 1; h <= rustRawHashes; h++) if (raw[i + h] !== "#") { ok = false; break; }
          if (ok) { i += rustRawHashes; rustRawHashes = -1; }
        }
        chars.push(" ");
        continue;
      }
      if (clikeRawDelim !== null) {
        if (ch === ")" && raw.startsWith(clikeRawDelim + '"', i + 1)) {
          i += clikeRawDelim.length + 1;
          clikeRawDelim = null;
        }
        chars.push(" ");
        continue;
      }
      if (clikeVerbatim) {
        if (ch === '"') { if (next === '"') i++; else clikeVerbatim = false; }
        chars.push(" ");
        continue;
      }
      if (inBacktick) {
        if (lang === "ts" && ch === "\\" && i + 1 < raw.length) { chars.push(" ", " "); i++; continue; }
        if (lang === "ts" && ch === "$" && next === "{") {
          inBacktick = false;
          tplBraceStack.push(braceDepth);
          braceDepth++;
          chars.push(" ", " ");
          i++;
          prevNonWs = "{";
          prevIdent = "";
          continue;
        }
        if (ch === "`") inBacktick = false;
        chars.push(" ");
        continue;
      }
      if (quote !== null) {
        if (lang === "powershell") {
          if (quote === '"' && ch === "`" && i + 1 < raw.length) { chars.push(" ", " "); i++; continue; }
          if (quote === "'" && ch === "'" && next === "'") { chars.push(" ", " "); i++; continue; }
        } else if (ch === "\\" && i + 1 < raw.length) {
          chars.push(" ", " "); i++; continue;
        }
        if (ch === quote) quote = null;
        chars.push(" ");
        continue;
      }

      if (lang === "python") {
        if (ch === "#") break;
      } else if (lang === "powershell") {
        if (ch === "<" && next === "#") { blockCommentDepth = 1; chars.push(" ", " "); i++; continue; }
        if (ch === "#") break;
      } else {
        if (ch === "/" && next === "/") break;
        if (ch === "/" && next === "*") { blockCommentDepth = 1; chars.push(" ", " "); i++; continue; }
      }

      if (lang === "powershell" && ch === "@" && (next === '"' || next === "'") && raw.slice(i + 2).trim().length === 0) {
        psHereQuote = next; break;
      }
      if ((lang === "python" || lang === "clike") && ch === '"' && next === '"' && raw[i + 2] === '"') {
        tripleQuote = '"""'; chars.push(" ", " ", " "); i += 2; flushIdent(); prevNonWs = '"'; continue;
      }
      if (lang === "python" && ch === "'" && next === "'" && raw[i + 2] === "'") {
        tripleQuote = "'''"; chars.push(" ", " ", " "); i += 2; flushIdent(); prevNonWs = "'"; continue;
      }
      if (lang === "rust" && ch === "r" && (next === '"' || next === "#") && (i === 0 || !isCodeIdentChar(raw.charCodeAt(i - 1)))) {
        let j = i + 1;
        while (j < raw.length && raw[j] === "#") j++;
        if (raw[j] === '"') { rustRawHashes = j - (i + 1); chars.push(" "); i = j; flushIdent(); prevNonWs = '"'; continue; }
      }
      if (lang === "clike" && ch === "R" && next === '"' && (i === 0 || !isCodeIdentChar(raw.charCodeAt(i - 1)))) {
        const openParen = raw.indexOf("(", i + 2);
        if (openParen !== -1 && openParen - (i + 2) <= 16) {
          clikeRawDelim = raw.slice(i + 2, openParen); chars.push(" "); i = openParen; flushIdent(); prevNonWs = '"'; continue;
        }
      }
      if (lang === "clike" && ch === "@" && next === '"') {
        clikeVerbatim = true; chars.push(" ", " "); i++; flushIdent(); prevNonWs = '"'; continue;
      }
      if (lang === "ts" && ch === "/" && next !== "/" && next !== "*") {
        flushIdent();
        if (prevNonWs === "" || "([{,;:!=&|?~^+-*%<>".includes(prevNonWs) || OUTLINE_REGEX_PREV_KEYWORDS.has(prevIdent)) {
          let j = i + 1;
          let inClass = false;
          let closed = false;
          while (j < raw.length) {
            const rc = raw[j]!;
            if (rc === "\\") { j += 2; continue; }
            if (inClass) { if (rc === "]") inClass = false; j++; continue; }
            if (rc === "[") { inClass = true; j++; continue; }
            if (rc === "/") { closed = true; break; }
            j++;
          }
          if (closed) { chars.push(" "); i = j; prevNonWs = "/"; prevIdent = ""; continue; }
        }
      }
      if ((lang === "ts" || lang === "go") && ch === "`") {
        inBacktick = true; chars.push(" "); flushIdent(); prevNonWs = "`"; continue;
      }
      if (ch === '"') { quote = '"'; chars.push(" "); flushIdent(); prevNonWs = '"'; continue; }
      if (ch === "'") {
        if (lang === "rust") {
          if (next === "\\") {
            const closeIdx = raw.indexOf("'", i + 2);
            if (closeIdx !== -1 && closeIdx - i <= 12) { chars.push(" "); i = closeIdx; flushIdent(); prevNonWs = "'"; continue; }
          } else if (next !== undefined && raw[i + 2] === "'") {
            chars.push(" ", " ", " "); i += 2; flushIdent(); prevNonWs = "'"; continue; }
          chars.push(ch); flushIdent(); prevNonWs = "'"; continue;
        }
        if (lang === "clike" && i > 0 && next && isCodeHexDigit(raw.charCodeAt(i - 1)) && isCodeHexDigit(next.charCodeAt(0))) {
          chars.push(ch); continue;
        }
        quote = "'"; chars.push(" "); flushIdent(); prevNonWs = "'"; continue;
      }
      if (ch === "(") {
        parenDepth++; chars.push(ch); flushIdent(); prevNonWs = "("; prevIdent = ""; continue;
      }
      if (ch === ")") {
        if (parenDepth > 0) parenDepth--;
        chars.push(ch); flushIdent(); prevNonWs = ")"; prevIdent = ""; continue;
      }
      if (ch === "{") {
        braceDepth++; hasOpenBrace = true;
        if (parenDepth === 0) hasBodyOpenBrace = true;
        chars.push(ch); flushIdent(); prevNonWs = "{"; prevIdent = ""; continue;
      }
      if (ch === "}") {
        if (braceDepth > 0) braceDepth--;
        hasCloseBrace = true; chars.push(ch); flushIdent();
        if (lang === "ts" && tplBraceStack.length > 0 && tplBraceStack[tplBraceStack.length - 1] === braceDepth) {
          tplBraceStack.pop(); inBacktick = true;
        }
        prevNonWs = "}"; prevIdent = ""; continue;
      }
      if (ch === ";" && parenDepth === 0 && !hasBodyOpenBrace) {
        hasTopLevelSemi = true;
      }

      chars.push(ch);
      const cc = ch.charCodeAt(0);
      if (isCodeIdentChar(cc)) curIdent += ch;
      else { flushIdent(); if (cc > 32) { prevNonWs = ch; prevIdent = ""; } }
    }

    result[li] = {
      lineNo: src.lineNo,
      clean: chars.join(""),
      indent: measureCodeIndent(raw),
      depthBefore,
      depthAfter: braceDepth,
      parenAfter: parenDepth,
      hasOpenBrace,
      hasBodyOpenBrace,
      hasCloseBrace,
      hasTopLevelSemi,
      gapBefore: src.gapBefore,
    };
  }
  return result;
}
