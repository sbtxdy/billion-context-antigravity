import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

function isHighDensityCodeSymbol(c: number): boolean {
  return (
    c === 33 || // !
    c === 34 || // "
    c === 38 || // &
    c === 39 || // '
    (c >= 40 && c <= 44) || // ( ) * + ,
    c === 47 || // /
    (c >= 58 && c <= 63) || // : ; < = > ?
    (c >= 91 && c <= 93) || // [ \ ]
    (c >= 123 && c <= 125) // { | }
  );
}

export function defaultCountTokens(text: string): number {
  if (!text) return 0;
  // CJK chars and CJK/fullwidth punctuation tokenize ~1:1 (chars/4 badly
  // underestimates them). Count them directly via a zero-allocation charCodeAt
  // pass, then estimate the non-CJK remainder with chars/4 plus a continuous
  // calibration when structural code/JSON symbol density exceeds 25%.
  let cjkCount = 0;
  let symbolCount = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (
      (c >= 0x4e00 && c <= 0x9fff) ||
      (c >= 0x3000 && c <= 0x30ff) ||
      (c >= 0xac00 && c <= 0xd7af) ||
      (c >= 0xff00 && c <= 0xffef)
    ) {
      cjkCount++;
    } else if (c < 128 && isHighDensityCodeSymbol(c)) {
      symbolCount++;
    }
  }
  const other = text.length - cjkCount;
  // Continuous, provably monotonic symbol calibration: for <=25% symbol density
  // and tiny JSON shells ("[]", "{}") other*2 dominates (exact Math.ceil(other/4));
  // above that threshold dense JSON/code punctuation smoothly adds 0.5 token per
  // excess symbol without ever decreasing when characters are appended.
  const weightedEighths = Math.max(other * 2, other + symbolCount * 4 - 6);
  return cjkCount + Math.ceil(weightedEighths / 8);
}

/** Guarded contribution of a host-projected thinking payload to the metered
 *  message size. Non-finite or non-positive values are treated as absent (0),
 *  so a bad host value can never poison the accounting. */
export function thinkingTokenValue(thinking: number | undefined): number {
  return typeof thinking === "number" &&
    Number.isFinite(thinking) &&
    thinking > 0
    ? thinking
    : 0;
}

/** Total metered size of a core message: visible text plus any host-projected
 *  thinking payload (CoreMessage.thinkingTokens). Every per-message counting
 *  site (range recommendations, block compressedTokens, status reports, context
 *  breakdown) goes through this so all surfaces share one caliber. */
export function countMessageTokens(
  message: { text?: string; thinkingTokens?: number },
  countTokens: TokenCountFn = defaultCountTokens,
): number {
  return (
    countTokens(message.text ?? "") + thinkingTokenValue(message.thinkingTokens)
  );
}

export function estimateTokensFast(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

export type TokenCountFn = (text: string) => number;

const BPE_SIZE_GUARD = 100_000;

export function createBpeTokenizer(): TokenCountFn {
  try {
    const mod = require("@anthropic-ai/tokenizer");
    const bpeCount = mod.countTokens ?? mod.default?.countTokens;
    if (typeof bpeCount !== "function") return defaultCountTokens;
    return (text: string) => {
      if (text.length > BPE_SIZE_GUARD) return defaultCountTokens(text);
      try {
        return bpeCount(text);
      } catch {
        return defaultCountTokens(text);
      }
    };
  } catch {
    return defaultCountTokens;
  }
}
