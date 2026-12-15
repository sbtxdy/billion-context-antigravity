import { defaultCountTokens, type TokenCountFn } from "./tokenize.js";

/**
 * Compute effective character length for compression size gates
 * (`minCompressRange`, `minSummaryLength`, `maxSummaryLength`).
 *
 * - When `cjkWeighted !== true` (default), returns raw UTF-16 `text.length`
 *   to preserve legacy character-based gate contracts.
 * - When `cjkWeighted === true`, scales CJK-dense text to ASCII-equivalent
 *   characters (`Math.max(text.length, countTokens(text) * 4)`) so CJK
 *   conversations (~1 tok/char) are evaluated at parity with English (~4 chars/tok).
 */
export function effectiveTextLength(
  text: string,
  cjkWeighted?: boolean,
  countTokens?: TokenCountFn,
): number {
  if (!text) return 0;
  if (cjkWeighted !== true) return text.length;
  const tokens = (countTokens ?? defaultCountTokens)(text);
  return Math.max(text.length, tokens * 4);
}
