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
  /^\s*(?:export\s+(?:default\s+)?)?(?:(?:async\s+)?function\s+\w+|class\s+\w+|interface\s+\w+|type\s+\w+\s*=|enum\s+\w+|const\s+\w+\s*=\s*(?:async\s*)?\(|(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+\w+|(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|impl)\s+\w+|(?:async\s+)?def\s+\w+|func\s+(?:\([^)]+\)\s*)?\w+|module\.exports\b)/;

// Strip leading line-number gutters (`12: `, `12 | `, `12 │ `, `12\t`) including
// agyrs box-drawing `│` (U+2502) prefixes.
export const LINE_NUMBER_PREFIX_RE = /^\s*\d+\s*(?:[:|\u2502]|\t)\s?/;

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
