import { clampWindow } from "./truncate.js";

export interface SliceStoredTextResult {
  text: string;
  totalLines: number;
  matchedLines: number;
  lineStart: number;
  lineEnd: number;
  truncated: boolean;
  /** Present only when more lines or hits can actually be paged. */
  nextLineStart?: number;
  /** A single oversized line was clipped. Columns are 1-based UTF-16 offsets. */
  lineClipped?: boolean;
  matchColumn?: number;
  outOfRange?: boolean;
  budgetExceeded?: boolean;
  error?: string;
}

type Page = SliceStoredTextResult;
type Match = { offset: number; length: number };

// Bound regex work on minified JSON without losing the original column.
function findMatch(re: RegExp, interior: RegExp, line: string): Match | undefined {
  const step = 4_096;
  const overlap = 256;
  for (let offset = 0; ; offset += step) {
    // Keep a full final window even if only a few characters remain. A
    // quantified suffix can start before the overlap and end at the real EOL.
    const from = Math.min(offset, Math.max(0, line.length - step - overlap));
    // Include preceding context so ^ cannot match at a window boundary.
    const start = Math.max(0, from - 2);
    const end = line.length <= 8_192 ? line.length : Math.min(line.length, offset + step + overlap);
    const scan = end === line.length ? re : interior;
    scan.lastIndex = from - start;
    const match = scan.exec(line.slice(start, end));
    if (match) return { offset: start + match.index, length: match[0].length };
    if (end === line.length) return undefined;
  }
}

// Try the complete page first: its header may be shorter without a paging hint.
// Probe smaller prefixes without rescanning the original or rerunning the regex.
function largestFit(max: number, render: (n: number) => Page | undefined) {
  let best: { n: number; page: Page } | undefined;
  let lo = 1;
  let hi = max;
  let n = max;
  while (lo <= hi) {
    const page = render(n);
    if (page) {
      best = { n, page };
      lo = n + 1;
    } else {
      hi = n - 1;
    }
    n = Math.floor((lo + hi) / 2);
  }
  return best;
}

export function renderSlicePage(
  lines: string[],
  start: number,
  end: number,
  maxLines: number,
  maxChars: number,
  pattern?: RegExp,
  fits?: (page: Page) => boolean,
): Page {
  // Keep only one page of positions plus the first omitted hit. The receipt
  // still reports the exact number of matching lines in the requested range.
  const rows: number[] = [];
  let firstMatch: Match | undefined;
  let total = 0;
  if (pattern) {
    // Require real right context on intermediate windows. This also lets
    // greedy matches backtrack by a character instead of anchoring at a
    // fabricated end of line. Compile once for all rows in the request.
    const interior = new RegExp(`(?:${pattern.source})(?=[\\s\\S])`, pattern.flags);
    for (let row = start; row <= end; row++) {
      const hit = findMatch(pattern, interior, lines[row - 1]!);
      if (!hit) continue;
      firstMatch ??= hit;
      total++;
      if (rows.length <= maxLines) rows.push(row);
    }
  } else {
    total = end - start + 1;
    for (let row = start; row <= end && rows.length <= maxLines; row++) rows.push(row);
  }
  const empty = {
    text: "", totalLines: lines.length, matchedLines: 0,
    lineStart: start, lineEnd: end, truncated: false,
  };
  if (!total) return empty;

  function candidate(
    text: string,
    lineStart: number,
    lineEnd: number,
    used: number,
    clipped = false,
  ): Page | undefined {
    if (text.length > maxChars) return undefined;
    const more = used < total;
    const page: Page = {
      text, totalLines: lines.length, matchedLines: pattern ? total : used,
      lineStart, lineEnd, truncated: more || clipped,
      ...(more ? { nextLineStart: lineEnd + 1 } : {}),
      ...(clipped ? { lineClipped: true } : {}),
      ...(clipped && firstMatch ? { matchColumn: firstMatch.offset + 1 } : {}),
    };
    return !fits || fits(page) ? page : undefined;
  }

  function whole(selected: number[], used: number): Page | undefined {
    let text = "";
    let prev = 0;
    for (const row of selected) {
      const sep = prev === 0 ? "" : row === prev + 1 ? "\n" : "\n---\n";
      const line = lines[row - 1]!;
      const prefix = `${sep}L${row}: `;
      if (text.length + prefix.length + line.length > maxChars) return undefined;
      text += prefix + line;
      prev = row;
    }
    return candidate(text, selected[0]!, prev, used);
  }

  const hits = largestFit(Math.min(total, maxLines), n => whole(rows.slice(0, n), n));
  if (!hits) {
    // Center a short excerpt on the first hit in a single oversized line.
    // Unfiltered line-range requests get the entire available budget.
    const row = rows[0]!;
    const line = lines[row - 1]!;
    const cap = firstMatch ? firstMatch.length + 2 * 256 : line.length;
    const clipped = largestFit(Math.min(line.length, maxChars, cap), width => {
      const left = firstMatch
        ? firstMatch.offset - Math.max(0, Math.floor((width - firstMatch.length) / 2))
        : 0;
      const from = Math.max(0, Math.min(left, line.length - width));
      const to = from + width;
      const excerpt = clampWindow(line, from, to);
      if (!excerpt) return undefined;
      const text = `L${row}: ${from ? "…" : ""}${excerpt}${to < line.length ? "…" : ""}`;
      return candidate(text, row, row, 1, true);
    });
    return clipped?.page ?? {
      ...empty, budgetExceeded: true, error: "slice budget too small for a numbered line",
    };
  }
  if (!pattern || hits.n === maxLines) return hits.page;

  // Reserve the matching lines first. Add nearby context with the remaining
  // budget, never stepping over a hit that belongs on the following page.
  const chosen = rows.slice(0, hits.n);
  const selected = new Set(chosen);
  const stop = rows[hits.n] ?? end + 1;
  const neighbors = new Set<number>();
  for (const row of chosen) {
    for (const i of [row - 1, row + 1]) {
      if (i >= start && i < stop && !selected.has(i)) neighbors.add(i);
    }
  }
  const context = [...neighbors].sort((a, b) => lines[a - 1]!.length - lines[b - 1]!.length);
  const expanded = largestFit(Math.min(maxLines - hits.n, context.length), n =>
    whole([...chosen, ...context.slice(0, n)].sort((a, b) => a - b), hits.n),
  );
  return expanded?.page ?? hits.page;
}
