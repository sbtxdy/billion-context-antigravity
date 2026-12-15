import { effectiveTextLength } from "./cjk-length.js";
import type { TokenCountFn } from "./tokenize.js";
import type { CompressRangeSpec, CompressValidationConfig } from "./types.js";

// #6730: direction-distinct summary-length failures so remediation always
// advises in the same direction the check failed (grow vs shrink).
type SummaryLengthKind = "empty" | "tooShort" | "tooLong";

type SummaryLengthError = Error & { kind: SummaryLengthKind };

function summaryLengthError(
  kind: SummaryLengthKind,
  message: string,
): SummaryLengthError {
  const error = new Error(message) as SummaryLengthError;
  error.name = "SummaryLengthError";
  error.kind = kind;
  return error;
}

function isSummaryLengthError(error: unknown): error is SummaryLengthError {
  if (!(error instanceof Error) || error.name !== "SummaryLengthError") {
    return false;
  }
  const kind = (error as SummaryLengthError).kind;
  return kind === "empty" || kind === "tooShort" || kind === "tooLong";
}

function lengthRemediation(kinds: Set<SummaryLengthKind>): string {
  const parts: string[] = [];
  if (kinds.has("tooShort") || kinds.has("empty")) {
    parts.push(
      "expand each too-short/empty summary until it reaches its minimum — write out the key information the range actually contains (do NOT shorten it)",
    );
  }
  if (kinds.has("tooLong")) {
    parts.push("shorten or split each too-long summary to fit its cap");
  }
  return `Fix it and resend the whole batch: ${parts.join("; and ")}; or drop the offending range(s) and resend only the rest that validate.`;
}

interface ValidateSummaryLengthOptions {
  skipMin?: boolean;
  /** Effective char length of the range's source content (for 10% / 1.25x grace). */
  sourceEffectiveChars?: number;
  countTokens?: TokenCountFn;
}

export function validateSummaryLength(
  spec: { summary: string; summaryMaxChars?: number },
  cfg: CompressValidationConfig,
  opts: ValidateSummaryLengthOptions = {},
): void {
  const summary = spec.summary?.trim() ?? "";

  if (summary.length === 0) {
    throw summaryLengthError(
      "empty",
      "Summary is empty — provide a meaningful summary of the compressed range.",
    );
  }

  const summaryLen = effectiveTextLength(
    summary,
    cfg.cjkWeightedGates,
    opts.countTokens,
  );

  // #5894: skipMin — batch floor evaluated at call level; EMPTY + MAX stay per-range.
  if (
    !opts.skipMin &&
    cfg.minSummaryLength > 0 &&
    summaryLen < cfg.minSummaryLength
  ) {
    throw summaryLengthError(
      "tooShort",
      `Summary too short (${summaryLen} chars, min ${cfg.minSummaryLength}). The summary must capture the compressed range's key information.`,
    );
  }

  const effectiveMax = spec.summaryMaxChars ?? cfg.maxSummaryLength;
  if (effectiveMax > 0 && summaryLen > effectiveMax) {
    // Grace allowance for huge ranges: allow up to floor(1.25 * max) when the
    // summary achieves >= 10:1 compression (<= 10% of effective source chars).
    const sourceChars = opts.sourceEffectiveChars ?? 0;
    const graceMax = Math.floor(1.25 * effectiveMax);
    const graceAllowed =
      sourceChars > 0 &&
      summaryLen <= graceMax &&
      summaryLen * 10 <= sourceChars;
    if (!graceAllowed) {
      throw summaryLengthError(
        "tooLong",
        `Summary too long (${summaryLen} chars, max ${effectiveMax}). Strip noise — keep critical paths, decisions, errors, and code references — or split this large range into smaller logical sub-ranges, each with its own concise summary, batched in one compress call (don't lose critical info just to fit).`,
      );
    }
  }
}

export interface BatchLengthCandidate<T extends CompressRangeSpec> {
  spec: T;
  orderKey: number;
  sourceEffectiveChars: number;
  exemptFromMinRange: boolean;
}

type BatchLengthOutcome<T extends CompressRangeSpec> =
  | { kind: "ok"; batchFloorByTotal: boolean }
  | {
      kind: "partial-prefix";
      batchFloorByTotal: boolean;
      skippedSpecs: Set<T>;
      errors: string[];
    }
  | { kind: "reject"; errors: string[] };

export function evaluateBatchLengthPolicy<T extends CompressRangeSpec>(input: {
  candidates: BatchLengthCandidate<T>[];
  totalRequestedRanges: number;
  cfg: CompressValidationConfig;
  countTokens: TokenCountFn;
  classificationErrors: string[];
  rangeError: (spec: T, message: string) => string;
}): BatchLengthOutcome<T> {
  const {
    candidates,
    totalRequestedRanges,
    cfg,
    countTokens,
    classificationErrors,
    rangeError,
  } = input;

  if (candidates.length === 0) {
    return { kind: "ok", batchFloorByTotal: false };
  }

  const lengthFailures: string[] = [];
  const failureKinds = new Set<SummaryLengthKind>();
  const perCandidateError = new Map<
    T,
    { kind?: SummaryLengthKind; message: string }
  >();
  const minLen = cfg.minSummaryLength;

  if (candidates.length === 1) {
    const solo = candidates[0]!;
    try {
      validateSummaryLength(solo.spec, cfg, {
        sourceEffectiveChars: solo.sourceEffectiveChars,
        countTokens,
      });
    } catch (error) {
      const kind = isSummaryLengthError(error) ? error.kind : undefined;
      if (kind) failureKinds.add(kind);
      const msg = error instanceof Error ? error.message : String(error);
      perCandidateError.set(solo.spec, { kind, message: msg });
      lengthFailures.push(rangeError(solo.spec, msg));
    }
  } else {
    for (const candidate of candidates) {
      try {
        validateSummaryLength(candidate.spec, cfg, {
          skipMin: true,
          sourceEffectiveChars: candidate.sourceEffectiveChars,
          countTokens,
        });
      } catch (error) {
        const kind = isSummaryLengthError(error) ? error.kind : undefined;
        if (kind) failureKinds.add(kind);
        const msg = error instanceof Error ? error.message : String(error);
        perCandidateError.set(candidate.spec, { kind, message: msg });
        lengthFailures.push(rangeError(candidate.spec, msg));
      }
    }
    if (minLen > 0) {
      const total = candidates.reduce(
        (sum, c) =>
          sum +
          effectiveTextLength(
            c.spec.summary?.trim() ?? "",
            cfg.cjkWeightedGates,
            countTokens,
          ),
        0,
      );
      if (total < minLen) {
        failureKinds.add("tooShort");
        lengthFailures.push(
          `Batch summary too short (${total} chars across ${candidates.length} ranges, min ${minLen}). The combined summaries must capture the compressed content's key information.`,
        );
      }
    }
  }

  if (lengthFailures.length === 0) {
    return { kind: "ok", batchFloorByTotal: candidates.length > 1 };
  }

  // Opt-in partial oldest-contiguous prefix commit: when a multi-range batch
  // has k >= 1 valid oldest ranges followed by a maxSummaryLength overflow,
  // commit only the oldest contiguous prefix [0..k-1] and report the skipped
  // tail in errors so prefix cache advances cleanly without double-seams.
  if (cfg.partialPrefixCommit === true && candidates.length > 1) {
    const ordered = candidates
      .map((c, idx) => ({ c, idx }))
      .sort((a, b) => a.c.orderKey - b.c.orderKey || a.idx - b.idx)
      .map((x) => x.c);

    let k = 0;
    while (k < ordered.length && !perCandidateError.has(ordered[k]!.spec)) {
      k++;
    }
    const firstFailed = k < ordered.length ? ordered[k]! : undefined;
    const firstErr = firstFailed
      ? perCandidateError.get(firstFailed.spec)
      : undefined;

    if (k >= 1 && firstFailed && firstErr?.kind === "tooLong") {
      const prefix = ordered.slice(0, k);
      const prefixSummaryChars = prefix.reduce(
        (sum, c) =>
          sum +
          effectiveTextLength(
            c.spec.summary?.trim() ?? "",
            cfg.cjkWeightedGates,
            countTokens,
          ),
        0,
      );
      const prefixMeetsSummaryFloor =
        minLen <= 0 || prefixSummaryChars >= minLen;
      const nonExemptPrefix = prefix.filter((c) => !c.exemptFromMinRange);
      const prefixExempt = nonExemptPrefix.length === 0;
      const prefixSourceChars = nonExemptPrefix.reduce(
        (sum, c) => sum + c.sourceEffectiveChars,
        0,
      );
      const prefixMeetsMinRange =
        cfg.minCompressRange <= 0 ||
        prefixExempt ||
        prefixSourceChars >= cfg.minCompressRange;

      if (prefixMeetsSummaryFloor && prefixMeetsMinRange) {
        const tail = ordered.slice(k);
        const skippedSpecs = new Set<T>(tail.map((c) => c.spec));
        const errors: string[] = [];
        for (const c of tail) {
          const err = perCandidateError.get(c.spec);
          if (err) {
            errors.push(rangeError(c.spec, err.message));
          } else {
            errors.push(
              rangeError(
                c.spec,
                `Skipped to preserve oldest-contiguous prefix after ${firstFailed.spec.startRef}..${firstFailed.spec.endRef} exceeded maxSummaryLength — resend in the next compress call.`,
              ),
            );
          }
        }
        return {
          kind: "partial-prefix",
          batchFloorByTotal: k > 1,
          skippedSpecs,
          errors,
        };
      }
    }
  }

  return {
    kind: "reject",
    errors: [
      `Batch rejected before folding any range — ${lengthFailures.length} of ${totalRequestedRanges} requested range(s) failed summary-length validation: ${lengthFailures.join(" | ")}. Nothing was folded, so no prefix was rewritten. ${lengthRemediation(failureKinds)}`,
      ...classificationErrors,
    ],
  };
}
