/**
 * Lightweight, zero-dependency structural symbol line-number outline for CCR
 * and emergency-snip source-code stubs.
 *
 * Strictly byte-deterministic and O(N) bounded: consumes comment/string-masked
 * lines, preserves exact 1-based source line numbers across raw files and
 * line-numbered tool outputs (`123: `, `123| `, `123│ `, `123→`, `123\t`),
 * skips non-source blobs, and enforces strict char/token caps (~150-300 tok).
 */

import {
  detectOutlineLanguage,
  extractSourceLines,
  isLikelyNonSourceBlob,
  OUTLINE_CONTROL_KEYWORDS,
  scanCleanCodeLines,
  type ExtractedSourceLines,
  type OutlineLanguage,
  type ScannedCodeLine,
  type SourceLine,
} from "./ccr-preview-patterns.js";
import { defaultCountTokens } from "./tokenize.js";

export {
  detectOutlineLanguage,
  extractSourceLines,
  type ExtractedSourceLines,
  type OutlineLanguage,
  type SourceLine,
};

export type SymbolKind =
  | "class" | "interface" | "type" | "struct" | "enum" | "trait"
  | "impl" | "fn" | "method" | "const" | "mod" | "namespace";

export interface SymbolEntry {
  kind: SymbolKind;
  name: string;
  parent?: string;
  startLine: number;
  endLine?: number;
  exported?: boolean;
}

export interface SymbolOutlineOptions {
  toolName?: string;
  kind?: string;
  /** Hard character budget for the rendered outline block (default: 960 chars). */
  maxChars?: number;
  /** Hard token budget (via defaultCountTokens) for the rendered outline (default: 260 tok). */
  maxTokens?: number;
  /** Minimum source line count required before emitting an outline (default: 20). */
  minLines?: number;
  /** Minimum character length required before emitting an outline (default: 600). */
  minChars?: number;
  /** Optional explicit language override (auto-detected if omitted). */
  language?: OutlineLanguage;
}

export interface SymbolOutlineResult {
  outline: string;
  language: OutlineLanguage;
  symbols: SymbolEntry[];
  totalSymbols: number;
  shownSymbols: number;
  truncated: boolean;
  usedExplicitLineNumbers: boolean;
}

export const MAX_OUTLINE_SCAN_CHARS = 262_144;
export const MAX_OUTLINE_SCAN_LINES = 6_000;
export const DEFAULT_OUTLINE_MAX_CHARS = 960;
export const DEFAULT_OUTLINE_MAX_TOKENS = 260;
export const DEFAULT_OUTLINE_MIN_LINES = 20;
export const DEFAULT_OUTLINE_MIN_CHARS = 600;

const MAX_DECL_SCAN_LINE_CHARS = 512;
const MAX_SYMBOL_NAME_CHARS = 64;
const MAX_CONSTS_WHEN_OVERFLOW = 6;
const CONTAINER_KINDS = new Set<SymbolKind>([
  "class", "interface", "struct", "trait", "impl", "namespace", "mod",
]);

function safeSlice(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return "";
  if (text.length <= maxUnits) return text;
  let end = maxUnits;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function sanitizeOutlineText(text: string, maxLen = 120): string {
  let clean = text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").replace(/\t/g, "  ").trimEnd();
  if (clean.includes("[acp-stored #")) clean = clean.replace(/\[acp-stored #/g, "[stored #");
  return clean.length > maxLen ? safeSlice(clean, Math.max(1, maxLen - 1)).trimEnd() + "…" : clean;
}

function sanitizeName(raw: string): string {
  return sanitizeOutlineText(raw.replace(/\s+/g, " ").trim(), MAX_SYMBOL_NAME_CHARS);
}

function makeEntry(
  kind: SymbolKind,
  name: string,
  startLine: number,
  parent?: string,
  exported?: boolean,
): SymbolEntry {
  return {
    kind,
    name: sanitizeName(name),
    ...(parent ? { parent: sanitizeName(parent) } : {}),
    startLine,
    ...(exported !== undefined ? { exported } : {}),
  };
}

function lookAheadForBraceOrArrow(
  scanned: readonly ScannedCodeLine[],
  startIdx: number,
  maxLookahead = 12,
): { hasBrace: boolean; hasArrow: boolean; terminatedBySemi: boolean } {
  let hasArrow = false;
  let seen = 0;
  for (let j = startIdx; j < scanned.length && seen < maxLookahead; j++) {
    const s = scanned[j]!;
    if (j > startIdx && s.gapBefore) break;
    const t = s.clean.trim();
    if (t.length === 0) continue;
    seen++;
    const arrowIdx = t.indexOf("=>");
    if (arrowIdx >= 0) {
      hasArrow = true;
      const afterArrow = t.slice(arrowIdx + 2).trim();
      if (afterArrow.length > 0) {
        return {
          hasBrace: s.hasBodyOpenBrace && s.parenAfter === 0 && afterArrow.includes("{"),
          hasArrow: true,
          terminatedBySemi: s.hasTopLevelSemi && s.parenAfter === 0,
        };
      }
    }
    if (s.hasBodyOpenBrace && s.parenAfter === 0) return { hasBrace: true, hasArrow, terminatedBySemi: false };
    if (s.hasTopLevelSemi && s.parenAfter === 0) return { hasBrace: false, hasArrow, terminatedBySemi: true };
  }
  return { hasBrace: false, hasArrow, terminatedBySemi: false };
}

function stripBalancedGenerics(text: string): string {
  const s = text.trimStart();
  if (!s.startsWith("<")) return s;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "<") depth++;
    else if (s[i] === ">") {
      depth--;
      if (depth === 0) return s.slice(i + 1).trimStart();
    }
  }
  return s;
}

function extractPythonSymbols(scanned: readonly ScannedCodeLine[]): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  const stack: Array<{ kind: SymbolKind; name: string; indent: number; entryIdx: number }> = [];
  let lastCodeLineNo = 0;

  const popToIndent = (indent: number, closeLine: number) => {
    while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) {
      const top = stack.pop()!;
      const entry = symbols[top.entryIdx];
      if (entry && closeLine > entry.startLine) entry.endLine = closeLine;
    }
  };

  for (const s of scanned) {
    if (s.gapBefore) { popToIndent(0, lastCodeLineNo); lastCodeLineNo = 0; }
    const clean = s.clean.trim();
    if (clean.length === 0) continue;
    popToIndent(s.indent, lastCodeLineNo);

    const head = clean.length > MAX_DECL_SCAN_LINE_CHARS ? clean.slice(0, MAX_DECL_SCAN_LINE_CHARS) : clean;
    const top = stack[stack.length - 1];
    if (!top || (top.kind !== "fn" && top.kind !== "method")) {
      const cls = /^class\s+([A-Za-z_]\w*)\b/.exec(head);
      if (cls) {
        const name = sanitizeName(cls[1]!);
        const idx = symbols.push(makeEntry("class", name, s.lineNo, top?.kind === "class" ? top.name : undefined, !name.startsWith("_"))) - 1;
        stack.push({ kind: "class", name, indent: s.indent, entryIdx: idx });
        lastCodeLineNo = s.lineNo;
        continue;
      }
      const def = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(([^)]*)/.exec(head);
      if (def) {
        const name = sanitizeName(def[1]!);
        const kind: SymbolKind = top?.kind === "class" || (top === undefined && s.indent > 0 && /^\s*(?:self|cls)\b/.test(def[2] ?? "")) ? "method" : "fn";
        const isPublicPy = !name.startsWith("_") || (name.startsWith("__") && name.endsWith("__"));
        const idx = symbols.push(makeEntry(kind, name, s.lineNo, top?.kind === "class" ? top.name : undefined, isPublicPy)) - 1;
        stack.push({ kind, name, indent: s.indent, entryIdx: idx });
        lastCodeLineNo = s.lineNo;
        continue;
      }
      if (top === undefined && s.indent === 0) {
        const c = /^([A-Z][A-Z0-9_]{2,})\s*(?::[^=]+)?=(?!=)/.exec(head);
        if (c) symbols.push(makeEntry("const", c[1]!, s.lineNo, undefined, true));
      }
    }
    lastCodeLineNo = s.lineNo;
  }
  popToIndent(0, lastCodeLineNo);
  return symbols;
}

interface BraceScope {
  kind: SymbolKind;
  name: string;
  openDepth: number;
  entryIdx: number;
  awaitingOpenBrace: boolean;
  isContainer: boolean;
  exported?: boolean;
}

interface MatchOutcome {
  entry?: SymbolEntry;
  expectBlock: boolean;
  goConstBlockStart?: boolean;
}

function matchTsDecl(
  head: string,
  s: ScannedCodeLine,
  lineIdx: number,
  scanned: readonly ScannedCodeLine[],
  container: BraceScope | undefined,
): MatchOutcome | null {
  const exp = /^export\b/.test(head);
  const parent = container?.name;
  if (container?.kind !== "class" && container?.kind !== "interface") {
    let m = /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/.exec(head);
    if (m) return { entry: makeEntry("interface", m[1]!, s.lineNo, parent, exp), expectBlock: true };
    m = /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(head);
    if (m) return { entry: makeEntry("class", m[1]!, s.lineNo, parent, exp), expectBlock: true };
    m = /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/.exec(head);
    if (m) return { entry: makeEntry("enum", m[1]!, s.lineNo, parent, exp), expectBlock: true };
    m = /^(?:export\s+)?(?:declare\s+)?(?:namespace|module)\s+([A-Za-z_$][\w$.]*)/.exec(head);
    if (m) return { entry: makeEntry("namespace", m[1]!, s.lineNo, undefined, exp), expectBlock: (s.hasBodyOpenBrace && s.parenAfter === 0) || (!head.includes(";") && lookAheadForBraceOrArrow(scanned, lineIdx, 4).hasBrace) };
    m = /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*=/.exec(head);
    if (m) return { entry: makeEntry("type", m[1]!, s.lineNo, parent, exp), expectBlock: s.hasBodyOpenBrace && s.parenAfter === 0 && s.depthAfter > s.depthBefore };
    m = /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/.exec(head);
    if (m) return { entry: makeEntry("fn", m[1]!, s.lineNo, parent, exp), expectBlock: lookAheadForBraceOrArrow(scanned, lineIdx, 20).hasBrace };
    if (/^export\s+default\s+(?:async\s+)?function\s*\(/.test(head)) {
      return { entry: makeEntry("fn", "default", s.lineNo, undefined, true), expectBlock: true };
    }
    m = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|(?:<[^>]*>\s*)?\([^)]*\)\s*(?::[^={]+)?=>|[A-Za-z_$][\w$]*\s*=>)/.exec(head);
    if (m) {
      const arrowIdx = head.indexOf("=>");
      const expectBlock = arrowIdx >= 0
        ? (s.hasBodyOpenBrace && s.parenAfter === 0 && head.slice(arrowIdx + 2).includes("{"))
          || (head.trimEnd().endsWith("=>") && lookAheadForBraceOrArrow(scanned, lineIdx + 1, 2).hasBrace)
        : (s.hasBodyOpenBrace && s.parenAfter === 0) || lookAheadForBraceOrArrow(scanned, lineIdx, 8).hasBrace;
      return { entry: makeEntry("fn", m[1]!, s.lineNo, parent, exp), expectBlock };
    }
    m = /^export\s+(?:declare\s+)?const\s+([A-Za-z_$][\w$]*)\b/.exec(head);
    if (m) {
      const maybeMultiArrow = /=\s*(?:async\s*)?(?:<[^>]*>\s*)?\(/.test(head);
      const look = maybeMultiArrow ? lookAheadForBraceOrArrow(scanned, lineIdx, 8) : { hasBrace: false, hasArrow: false, terminatedBySemi: false };
      return maybeMultiArrow && look.hasArrow
        ? { entry: makeEntry("fn", m[1]!, s.lineNo, parent, true), expectBlock: look.hasBrace }
        : { entry: makeEntry("const", m[1]!, s.lineNo, parent, true), expectBlock: s.hasBodyOpenBrace && s.parenAfter === 0 && s.depthAfter > s.depthBefore };
    }
    m = /^module\.exports\.([A-Za-z_$][\w$]*)\s*=/.exec(head);
    if (m) {
      const arrowIdx = head.indexOf("=>");
      const isFn = /=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>)/.test(head);
      const expectBlock = arrowIdx >= 0
        ? (s.hasBodyOpenBrace && s.parenAfter === 0 && head.slice(arrowIdx + 2).includes("{"))
          || (head.trimEnd().endsWith("=>") && lookAheadForBraceOrArrow(scanned, lineIdx + 1, 2).hasBrace)
        : s.hasBodyOpenBrace && s.parenAfter === 0 && s.depthAfter > s.depthBefore;
      return { entry: makeEntry(isFn ? "fn" : "const", m[1]!, s.lineNo, undefined, true), expectBlock };
    }
    if (container === undefined && s.depthBefore === 0 && s.indent >= 2) {
      m = /^(?:(?:public|private|protected|static|async|readonly|override)\s+)+(?:(?:get|set)\s+)?(\*?\s*#?[A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/.exec(head);
      if (m) {
        const name = m[1]!.replace(/^\*\s*/, "");
        if (!OUTLINE_CONTROL_KEYWORDS.has(name) && lookAheadForBraceOrArrow(scanned, lineIdx, 6).hasBrace) {
          return { entry: makeEntry("method", name, s.lineNo), expectBlock: true };
        }
      }
    }
    return null;
  }

  if (container.kind === "class" && s.depthBefore === container.openDepth + 1) {
    let m = /^(?:(?:public|private|protected|static|async|readonly|override|abstract|declare)\s+)*(?:(?:get|set)\s+)?(\*?\s*#?[A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/.exec(head);
    if (m) {
      const name = m[1]!.replace(/^\*\s*/, "");
      if (!OUTLINE_CONTROL_KEYWORDS.has(name) && !head.slice(0, head.indexOf("(")).includes("=")) {
        const isPublicMember = container.exported === true && !/^(?:private|protected)\b/.test(head) && !name.startsWith("#");
        return { entry: makeEntry("method", name, s.lineNo, container.name, isPublicMember), expectBlock: lookAheadForBraceOrArrow(scanned, lineIdx, 6).hasBrace };
      }
    }
    m = /^(?:(?:public|private|protected|static|readonly|override)\s+)*(#?[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:(?:<[^>]*>\s*)?\([^)]*\)\s*(?::[^={]+)?=>|[A-Za-z_$][\w$]*\s*=>)/.exec(head);
    if (m) {
      const name = m[1]!;
      const isPublicMember = container.exported === true && !/^(?:private|protected)\b/.test(head) && !name.startsWith("#");
      const arrowIdx = head.indexOf("=>");
      const expectBlock = (s.hasBodyOpenBrace && s.parenAfter === 0 && head.slice(arrowIdx + 2).includes("{"))
        || (head.trimEnd().endsWith("=>") && lookAheadForBraceOrArrow(scanned, lineIdx + 1, 2).hasBrace);
      return { entry: makeEntry("method", name, s.lineNo, container.name, isPublicMember), expectBlock };
    }
  }
  return null;
}

function matchRustDecl(head: string, s: ScannedCodeLine, container: BraceScope | undefined): MatchOutcome | null {
  const isPub = /^pub\b/.test(head);
  const parent = container?.name;
  const inImpl = container?.kind === "impl" || container?.kind === "trait";

  let m = /^(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern(?:\s+"[^"]*")?\s+)?fn\s+([A-Za-z_]\w*)/.exec(head);
  if (m) return { entry: makeEntry(inImpl ? "method" : "fn", m[1]!, s.lineNo, parent, isPub), expectBlock: !head.trimEnd().endsWith(";") };
  if (inImpl) return null;

  m = /^(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_]\w*)/.exec(head);
  if (m) return { entry: makeEntry("struct", m[1]!, s.lineNo, parent, isPub), expectBlock: !head.trimEnd().endsWith(";") };
  m = /^(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)/.exec(head);
  if (m) return { entry: makeEntry("enum", m[1]!, s.lineNo, parent, isPub), expectBlock: true };
  m = /^(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?trait\s+([A-Za-z_]\w*)/.exec(head);
  if (m) return { entry: makeEntry("trait", m[1]!, s.lineNo, parent, isPub), expectBlock: !head.trimEnd().endsWith(";") };

  const implPrefix = /^(?:unsafe\s+)?impl\b/.exec(head);
  if (implPrefix) {
    const afterImpl = stripBalancedGenerics(head.slice(implPrefix[0].length));
    const firstType = /^([A-Za-z_][\w:]*)/.exec(afterImpl);
    if (firstType) {
      const afterFirst = stripBalancedGenerics(afterImpl.slice(firstType[0].length));
      const forMatch = /^for\s+([A-Za-z_][\w:]*)/.exec(afterFirst);
      return { entry: makeEntry("impl", forMatch ? `${firstType[1]!} for ${forMatch[1]!}` : firstType[1]!, s.lineNo, parent, true), expectBlock: true };
    }
  }
  m = /^(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*\{/.exec(head);
  if (m) return { entry: makeEntry("mod", m[1]!, s.lineNo, parent, isPub), expectBlock: true };
  m = /^(?:pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_]\w*)\b/.exec(head);
  if (m) return { entry: makeEntry("type", m[1]!, s.lineNo, parent, isPub), expectBlock: false };
  m = /^pub(?:\([^)]*\))?\s+(?:const|static)\s+([A-Za-z_]\w*)\s*:/.exec(head);
  if (m) return { entry: makeEntry("const", m[1]!, s.lineNo, parent, true), expectBlock: false };
  return null;
}

function matchGoDecl(head: string, s: ScannedCodeLine, container: BraceScope | undefined): MatchOutcome | null {
  if (container !== undefined || s.depthBefore > 0) return null;
  let m = /^func\s+\(\s*(?:\w+\s+)?\*?([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)\s*([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/.exec(head);
  if (m) return { entry: makeEntry("method", m[2]!, s.lineNo, m[1]!, /^[A-Z]/.test(m[2]!)), expectBlock: true };
  m = /^func\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/.exec(head);
  if (m) return { entry: makeEntry("fn", m[1]!, s.lineNo, undefined, /^[A-Z]/.test(m[1]!)), expectBlock: true };
  m = /^type\s+([A-Za-z_]\w*)(?:\[[^\]]*\])?\s+(struct|interface)\b/.exec(head);
  if (m) return { entry: makeEntry(m[2] as "struct" | "interface", m[1]!, s.lineNo, undefined, /^[A-Z]/.test(m[1]!)), expectBlock: s.hasBodyOpenBrace && s.parenAfter === 0 };
  m = /^type\s+([A-Za-z_]\w*)(?:\[[^\]]*\])?\s+(?!struct\b|interface\b)\S/.exec(head);
  if (m) return { entry: makeEntry("type", m[1]!, s.lineNo, undefined, /^[A-Z]/.test(m[1]!)), expectBlock: false };
  if (/^const\s*\(\s*$/.test(head)) return { expectBlock: false, goConstBlockStart: true };
  m = /^const\s+([A-Z]\w*)\b/.exec(head);
  if (m) return { entry: makeEntry("const", m[1]!, s.lineNo, undefined, true), expectBlock: false };
  return null;
}

function matchPowerShellDecl(head: string, s: ScannedCodeLine, container: BraceScope | undefined): MatchOutcome | null {
  if (container === undefined) {
    let m = /^(?:function|filter|workflow)\s+(?:(?:global|script|local|private):)?([A-Za-z_][\w-]*)\b/i.exec(head);
    if (m) return { entry: makeEntry("fn", m[1]!, s.lineNo, undefined, true), expectBlock: true };
    m = /^(class|enum)\s+([A-Za-z_]\w*)\b/i.exec(head);
    if (m) return { entry: makeEntry(m[1]!.toLowerCase() as "class" | "enum", m[2]!, s.lineNo, undefined, true), expectBlock: true };
    return null;
  }
  if (container.kind === "class" && s.depthBefore === container.openDepth + 1) {
    const m = /^(?:(?:static|hidden)\s+)*(?:\[[^\]]+\]\s+)?([A-Za-z_]\w*)\s*\(/i.exec(head);
    if (m && !OUTLINE_CONTROL_KEYWORDS.has(m[1]!.toLowerCase())) {
      return { entry: makeEntry("method", m[1]!, s.lineNo, container.name, !/^hidden\b/i.test(head)), expectBlock: true };
    }
  }
  return null;
}

function matchCLikeDecl(
  head: string,
  s: ScannedCodeLine,
  lineIdx: number,
  scanned: readonly ScannedCodeLine[],
  container: BraceScope | undefined,
): MatchOutcome | null {
  if (head.startsWith("#") || head.startsWith("@") || head.startsWith("[")) return null;
  const isPub = /^public\b/.test(head);
  const parent = container?.name;
  const isForwardDecl = head.trimEnd().endsWith(";") && !s.hasOpenBrace;

  let m = /^namespace\s+([A-Za-z_][\w.:]*)/.exec(head);
  if (m) return { entry: makeEntry("namespace", m[1]!, s.lineNo), expectBlock: !isForwardDecl };
  m = /^(?:(?:public|private|protected|internal|static|final|abstract|sealed|partial|unsafe|extern|export)\s+)*(?:class|record)\s+([A-Za-z_]\w*)\b/.exec(head);
  if (m && !isForwardDecl) return { entry: makeEntry("class", m[1]!, s.lineNo, parent, isPub), expectBlock: true };
  m = /^(?:(?:public|private|protected|internal|static|readonly|ref|partial|typedef)\s+)*struct\s+([A-Za-z_]\w*)\b/.exec(head);
  if (m && !isForwardDecl) return { entry: makeEntry("struct", m[1]!, s.lineNo, parent, isPub), expectBlock: true };
  m = /^(?:(?:public|private|protected|internal|partial)\s+)*interface\s+([A-Za-z_]\w*)\b/.exec(head);
  if (m && !isForwardDecl) return { entry: makeEntry("interface", m[1]!, s.lineNo, parent, isPub), expectBlock: true };
  m = /^(?:(?:public|private|protected|internal|typedef)\s+)*enum(?:\s+(?:class|struct))?\s+([A-Za-z_]\w*)\b/.exec(head);
  if (m && !isForwardDecl) return { entry: makeEntry("enum", m[1]!, s.lineNo, parent, isPub), expectBlock: true };

  m = /^(?:(?:public|export)\s+)?(?:static\s+)?(?:final|const|readonly|constexpr)\s+[\w<>[\]?*&:\s]{1,60}\s+([A-Z][A-Z0-9_]{2,})\s*=/.exec(head);
  if (m && (isPub || /^(?:export|constexpr)\b/.test(head))) {
    return { entry: makeEntry("const", m[1]!, s.lineNo, parent, true), expectBlock: false };
  }

  const parenIdx = head.indexOf("(");
  if (parenIdx <= 0) return null;
  const beforeParen = head.slice(0, parenIdx).trim();
  if (beforeParen.includes("=") || beforeParen.includes(";") || beforeParen.includes(".")) return null;
  const firstWord = /^([A-Za-z_]\w*)/.exec(beforeParen)?.[1];
  if (firstWord && OUTLINE_CONTROL_KEYWORDS.has(firstWord)) return null;

  const nameMatch = /(?:([A-Za-z_]\w*)::)?(~?[A-Za-z_]\w*)(?:<[^<>]*>)?\s*$/.exec(beforeParen);
  if (!nameMatch) return null;
  const qualOwner = nameMatch[1];
  const rawName = nameMatch[2]!;
  if (OUTLINE_CONTROL_KEYWORDS.has(rawName)) return null;

  const prefixBeforeName = beforeParen.slice(0, nameMatch.index).trim();
  const isCtorOrDtor =
    container !== undefined &&
    (container.kind === "class" || container.kind === "struct") &&
    (rawName === container.name || rawName === `~${container.name}`);
  if (prefixBeforeName.length === 0 && !isCtorOrDtor && !qualOwner) return null;

  const look = lookAheadForBraceOrArrow(scanned, lineIdx, 6);
  if (!look.hasBrace && !(container?.kind === "interface" && look.terminatedBySemi)) return null;
  const owner = qualOwner ?? (container && container.kind !== "namespace" ? container.name : undefined);
  return { entry: makeEntry(owner ? "method" : "fn", rawName, s.lineNo, owner, isPub), expectBlock: look.hasBrace };
}

function extractBraceSymbols(
  scanned: readonly ScannedCodeLine[],
  lang: Exclude<OutlineLanguage, "python" | "unknown">,
): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  const stack: BraceScope[] = [];
  let inGoConstBlock = false;
  let goConstParenDepth = 0;
  let prevParenAfter = 0;

  const closeScopesAfterLine = (s: ScannedCodeLine) => {
    const top = stack[stack.length - 1];
    if (top?.awaitingOpenBrace) {
      if (s.hasBodyOpenBrace && s.parenAfter === 0) {
        top.awaitingOpenBrace = false;
        if (s.depthAfter <= top.openDepth) {
          symbols[top.entryIdx]!.endLine = s.lineNo;
          stack.pop();
        }
      } else if (s.hasTopLevelSemi && s.parenAfter === 0) {
        symbols[top.entryIdx]!.endLine = s.lineNo;
        stack.pop();
      }
    }
    while (stack.length > 0) {
      const cur = stack[stack.length - 1]!;
      if (cur.awaitingOpenBrace) break;
      if (s.depthAfter <= cur.openDepth && (s.hasCloseBrace || s.depthBefore <= cur.openDepth)) {
        const entry = symbols[cur.entryIdx]!;
        if (s.lineNo > entry.startLine) entry.endLine = s.lineNo;
        stack.pop();
      } else {
        break;
      }
    }
  };

  for (let i = 0; i < scanned.length; i++) {
    const s = scanned[i]!;
    if (s.gapBefore) { stack.length = 0; inGoConstBlock = false; goConstParenDepth = 0; prevParenAfter = 0; }
    const trimmed = s.clean.trim();
    if (trimmed.length === 0) { closeScopesAfterLine(s); prevParenAfter = s.parenAfter; continue; }
    const head = trimmed.length > MAX_DECL_SCAN_LINE_CHARS ? trimmed.slice(0, MAX_DECL_SCAN_LINE_CHARS) : trimmed;

    if (lang === "go" && inGoConstBlock) {
      for (let c = 0; c < head.length; c++) {
        if (head[c] === "(") goConstParenDepth++;
        else if (head[c] === ")") goConstParenDepth--;
      }
      if (goConstParenDepth <= 0) { inGoConstBlock = false; goConstParenDepth = 0; }
      else {
        const cm = /^([A-Z]\w*)\b/.exec(head);
        if (cm && !OUTLINE_CONTROL_KEYWORDS.has(cm[1]!.toLowerCase())) {
          symbols.push(makeEntry("const", cm[1]!, s.lineNo, undefined, true));
        }
      }
      closeScopesAfterLine(s);
      prevParenAfter = s.parenAfter;
      continue;
    }

    const pendingTop = stack[stack.length - 1];
    if (
      pendingTop?.awaitingOpenBrace &&
      s.depthBefore <= pendingTop.openDepth &&
      (s.lineNo - symbols[pendingTop.entryIdx]!.startLine > 24 ||
        (prevParenAfter === 0 && /^(?:export\s|function\s|class\s|interface\s|enum\s|type\s+\w+\s*=|pub(?:\([^)]*\))?\s+|fn\s|func\s|struct\s|trait\s|impl\b|namespace\s)/.test(head)))
    ) {
      stack.pop();
    }

    const top = stack[stack.length - 1];
    const inCallable = top !== undefined && !top.isContainer && !top.awaitingOpenBrace;
    if (!inCallable) {
      const container = top?.isContainer ? top : undefined;
      const matched =
        lang === "ts" ? matchTsDecl(head, s, i, scanned, container) :
        lang === "rust" ? matchRustDecl(head, s, container) :
        lang === "go" ? matchGoDecl(head, s, container) :
        lang === "powershell" ? matchPowerShellDecl(head, s, container) :
        matchCLikeDecl(head, s, i, scanned, container);

      if (matched) {
        if (matched.goConstBlockStart) {
          inGoConstBlock = true;
          goConstParenDepth = 1;
        } else if (matched.entry) {
          const idx = symbols.push(matched.entry) - 1;
          if (matched.expectBlock) {
            if (s.hasBodyOpenBrace && s.parenAfter === 0) {
              if (s.depthAfter <= s.depthBefore) matched.entry.endLine = s.lineNo;
              else stack.push({ kind: matched.entry.kind, name: matched.entry.name, openDepth: s.depthBefore, entryIdx: idx, awaitingOpenBrace: false, isContainer: CONTAINER_KINDS.has(matched.entry.kind), exported: matched.entry.exported });
            } else {
              stack.push({ kind: matched.entry.kind, name: matched.entry.name, openDepth: s.depthBefore, entryIdx: idx, awaitingOpenBrace: true, isContainer: CONTAINER_KINDS.has(matched.entry.kind), exported: matched.entry.exported });
            }
          }
          if (s.depthAfter < s.depthBefore) closeScopesAfterLine(s);
          prevParenAfter = s.parenAfter;
          continue;
        }
      }
    }
    closeScopesAfterLine(s);
    prevParenAfter = s.parenAfter;
  }
  return symbols;
}

function formatSingleEntry(entry: SymbolEntry, activeParent: string | undefined): string {
  const loc = entry.endLine !== undefined && entry.endLine > entry.startLine
    ? `L${entry.startLine}-${entry.endLine}`
    : `L${entry.startLine}`;
  if (entry.kind === "method" && entry.parent && entry.parent === activeParent) {
    return `  ${loc} .${entry.name}`;
  }
  return `${loc} ${entry.kind} ${entry.parent ? `${entry.parent}.${entry.name}` : entry.name}`;
}

function selectAndFormatOutline(
  symbols: readonly SymbolEntry[],
  lang: OutlineLanguage,
  firstLine: number,
  lastLine: number,
  maxChars: number,
  maxTokens: number,
): { outline: string; shownSymbols: number; truncated: boolean } {
  const total = symbols.length;
  const effectiveMaxChars = Math.max(80, maxChars);
  const effectiveMaxTokens = Math.max(24, maxTokens);
  const span = firstLine === lastLine ? `L${firstLine}` : `L${firstLine}-${lastLine}`;
  const header = sanitizeOutlineText(`symbol outline (${lang}, ${total} ${total === 1 ? "symbol" : "symbols"}, ${span}):`, 120);

  const renderOrdered = (indices: readonly number[]) => {
    const emitted: string[] = [header];
    let usedChars = header.length;
    let shown = 0;
    let activeParent: string | undefined;

    for (let k = 0; k < indices.length; k++) {
      const entry = symbols[indices[k]!]!;
      const line = sanitizeOutlineText(formatSingleEntry(entry, activeParent), 110);
      const remainingAfter = total - (shown + 1);
      const footer = remainingAfter > 0 ? `... (+${remainingAfter} more symbols)` : "";
      const nextChars = usedChars + 1 + line.length + (footer ? 1 + footer.length : 0);
      if (nextChars > effectiveMaxChars) break;
      const candidateText = (footer ? [...emitted, line, footer] : [...emitted, line]).join("\n");
      if (defaultCountTokens(candidateText) > effectiveMaxTokens) break;
      emitted.push(line);
      usedChars += 1 + line.length;
      shown++;
      if (CONTAINER_KINDS.has(entry.kind)) activeParent = entry.name;
      else if (entry.parent !== activeParent) activeParent = undefined;
    }

    const remaining = total - shown;
    if (remaining > 0 && shown > 0) {
      const footer = `... (+${remaining} more symbols)`;
      const withFooterLen = usedChars + 1 + footer.length;
      if (withFooterLen <= effectiveMaxChars && defaultCountTokens([...emitted, footer].join("\n")) <= effectiveMaxTokens) {
        emitted.push(footer);
      } else if (emitted.length > 1) {
        emitted.pop();
        shown--;
        if (shown > 0) emitted.push(`... (+${total - shown} more symbols)`);
      }
    }
    return { lines: emitted, shown, truncated: shown < total };
  };

  const full = renderOrdered(symbols.map((_, idx) => idx));
  if (!full.truncated) return { outline: full.lines.join("\n"), shownSymbols: full.shown, truncated: false };

  // Overflow: prioritize exported/public structural symbols, then up to
  // MAX_CONSTS_WHEN_OVERFLOW exported consts, then non-exported structural
  // symbols, then remaining consts — preserving ascending source line order
  // in O(K) time without quadratic re-tokenization.
  const buckets: [number[], number[], number[], number[]] = [[], [], [], []];
  let exportedConsts = 0;
  for (let idx = 0; idx < symbols.length; idx++) {
    const sym = symbols[idx]!;
    if (sym.kind === "const") {
      if (sym.exported && exportedConsts < MAX_CONSTS_WHEN_OVERFLOW) {
        exportedConsts++;
        buckets[1].push(idx);
      } else {
        buckets[3].push(idx);
      }
    } else if (sym.exported) {
      buckets[0].push(idx);
    } else {
      buckets[2].push(idx);
    }
  }

  const candidateOrder = [...buckets[0], ...buckets[1], ...buckets[2], ...buckets[3]];
  const maxFooter = `... (+${total} more symbols)`;
  const footerCharReserve = 1 + maxFooter.length;
  const footerTokReserve = defaultCountTokens(`\n${maxFooter}`);
  let estChars = header.length;
  let estTokens = defaultCountTokens(header);
  const chosen: number[] = [];
  const chosenParents = new Set<string>();
  let consecutiveRejects = 0;

  for (const idx of candidateOrder) {
    const sym = symbols[idx]!;
    const activeParentHint = sym.kind === "method" && sym.parent && chosenParents.has(sym.parent) ? sym.parent : undefined;
    const line = sanitizeOutlineText(formatSingleEntry(sym, activeParentHint), 110);
    const lineChars = 1 + line.length;
    if (estChars + lineChars + footerCharReserve > effectiveMaxChars) {
      consecutiveRejects++;
      if (effectiveMaxChars - footerCharReserve - estChars < 12 || consecutiveRejects >= 10) break;
      continue;
    }
    const lineTokens = defaultCountTokens(`\n${line}`);
    if (estTokens + lineTokens + footerTokReserve > effectiveMaxTokens) {
      consecutiveRejects++;
      if (effectiveMaxTokens - footerTokReserve - estTokens < 4 || consecutiveRejects >= 10) break;
      continue;
    }
    chosen.push(idx);
    estChars += lineChars;
    estTokens += lineTokens;
    consecutiveRejects = 0;
    if (CONTAINER_KINDS.has(sym.kind)) chosenParents.add(sym.name);
    if (chosen.length >= 48) break;
  }
  if (chosen.length > 0) {
    chosen.sort((a, b) => a - b);
    const prio = renderOrdered(chosen);
    if (prio.shown > 0) {
      return { outline: prio.lines.join("\n"), shownSymbols: prio.shown, truncated: prio.truncated };
    }
  }
  return { outline: full.lines.join("\n"), shownSymbols: full.shown, truncated: full.truncated };
}

export function extractSymbolEntries(
  text: string,
  options: Pick<SymbolOutlineOptions, "language"> = {},
): {
  language: OutlineLanguage;
  symbols: SymbolEntry[];
  usedExplicitLineNumbers: boolean;
  effectiveLineCount: number;
  firstLine: number;
  lastLine: number;
} {
  const bounded = text.length > MAX_OUTLINE_SCAN_CHARS ? safeSlice(text, MAX_OUTLINE_SCAN_CHARS) : text;
  const split = bounded.split(/\r?\n/);
  if (split.length > 1 && split[split.length - 1] === "") split.pop();
  const rawLines = split.length > MAX_OUTLINE_SCAN_LINES ? split.slice(0, MAX_OUTLINE_SCAN_LINES) : split;
  const extracted = extractSourceLines(rawLines);
  const sourceLines = extracted.lines;
  const effectiveLineCount = sourceLines.length;
  const firstLine = sourceLines[0]?.lineNo ?? 1;
  const lastLine = sourceLines[sourceLines.length - 1]?.lineNo ?? firstLine;

  if (effectiveLineCount === 0 || isLikelyNonSourceBlob(sourceLines)) {
    return { language: "unknown", symbols: [], usedExplicitLineNumbers: extracted.usedExplicitLineNumbers, effectiveLineCount, firstLine, lastLine };
  }
  const language = detectOutlineLanguage(sourceLines, options.language);
  if (language === "unknown") {
    return { language, symbols: [], usedExplicitLineNumbers: extracted.usedExplicitLineNumbers, effectiveLineCount, firstLine, lastLine };
  }
  const scanned = scanCleanCodeLines(sourceLines, language);
  const symbols = language === "python" ? extractPythonSymbols(scanned) : extractBraceSymbols(scanned, language);
  return { language, symbols, usedExplicitLineNumbers: extracted.usedExplicitLineNumbers, effectiveLineCount, firstLine, lastLine };
}

export function buildSymbolOutline(
  text: string,
  options: SymbolOutlineOptions = {},
): SymbolOutlineResult | null {
  const minChars = options.minChars ?? DEFAULT_OUTLINE_MIN_CHARS;
  const minLines = options.minLines ?? DEFAULT_OUTLINE_MIN_LINES;
  if (text.length < minChars) return null;

  const extracted = extractSymbolEntries(text, { language: options.language });
  if (extracted.effectiveLineCount < 8 || (extracted.effectiveLineCount < minLines && text.length < minChars * 2)) {
    return null;
  }
  if (extracted.language === "unknown" || extracted.symbols.length === 0) return null;

  const formatted = selectAndFormatOutline(
    extracted.symbols,
    extracted.language,
    extracted.firstLine,
    extracted.lastLine,
    options.maxChars ?? DEFAULT_OUTLINE_MAX_CHARS,
    options.maxTokens ?? DEFAULT_OUTLINE_MAX_TOKENS,
  );
  if (formatted.shownSymbols === 0) return null;

  return {
    outline: formatted.outline,
    language: extracted.language,
    symbols: extracted.symbols,
    totalSymbols: extracted.symbols.length,
    shownSymbols: formatted.shownSymbols,
    truncated: formatted.truncated,
    usedExplicitLineNumbers: extracted.usedExplicitLineNumbers,
  };
}
