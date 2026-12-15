import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  buildSymbolOutline,
  DEFAULT_OUTLINE_MAX_CHARS,
  DEFAULT_OUTLINE_MAX_TOKENS,
  extractSourceLines,
  extractSymbolEntries,
} from "../src/ccr-symbol-outline.js";
import { buildStructuredPreview } from "../src/ccr-preview.js";
import { defaultCountTokens } from "../src/tokenize.js";

describe("ccr-symbol-outline — adversarial verifier regressions", () => {
  it("strips Antigravity Partial read / File Path / Showing bytes / Total lines headers and preserves exact 1-based line numbers", () => {
    const partialRead = [
      "Partial read (lines 1-30 of 844). Showing bytes 0-4000.",
      "1: import { readFileSync } from 'node:fs';",
      "2: ",
      "3: export interface ReadSpec {",
      "4:   path: string;",
      "5:   limit: number;",
      "6: }",
      "7: ",
      "8: export function loadConfig(spec: ReadSpec): string {",
      "9:   const raw = readFileSync(spec.path, 'utf8');",
      "10:   return raw.slice(0, spec.limit);",
      "11: }",
      "12: ",
      "13: export class ConfigStore {",
      "14:   private readonly cache = new Map<string, string>();",
      "15: ",
      "16:   get(key: string): string | undefined {",
      "17:     return this.cache.get(key);",
      "18:   }",
      "19: ",
      "20:   set(key: string, value: string): void {",
      "21:     this.cache.set(key, value);",
      "22:   }",
      "23: }",
      "24: ",
      "25: export function formatHeader(name: string): string {",
      "26:   const trimmed = name.trim();",
      "27:   return `[${trimmed}]`;",
      "28: }",
      "29: // trailing padding line one to ensure realistic file size",
      "30: // trailing padding line two to ensure realistic file size",
    ].join("\n");

    const extracted = extractSourceLines(partialRead.split("\n"));
    assert.equal(extracted.usedExplicitLineNumbers, true);
    assert.equal(extracted.skippedHeaderLines, 1);
    assert.equal(extracted.lines[0]?.lineNo, 1);
    assert.ok(extracted.lines[0]?.text.startsWith("import { readFileSync }"));

    const res = buildSymbolOutline(partialRead, { toolName: "read_file" });
    assert.ok(res, "Partial read with gutter must produce outline");
    assert.equal(res.usedExplicitLineNumbers, true);
    assert.ok(res.outline.includes("L3-6 interface ReadSpec"), res.outline);
    assert.ok(res.outline.includes("L8-11 fn loadConfig"), res.outline);
    assert.ok(res.outline.includes("L13-23 class ConfigStore"), res.outline);
    assert.ok(res.outline.includes("L16-18 .get"), res.outline);
    assert.ok(res.outline.includes("L20-22 .set"), res.outline);
    assert.ok(res.outline.includes("L25-28 fn formatHeader"), res.outline);

    const preview = buildStructuredPreview(partialRead, { toolName: "read_file" });
    assert.equal(preview.tier, "code");
    assert.ok(preview.preview.includes("L3: export interface ReadSpec {"), preview.preview);
    assert.ok(!preview.preview.includes("L4: export interface ReadSpec {"), preview.preview);
    assert.ok(preview.preview.includes("symbol outline (ts,"), preview.preview);

    // Multi-line metadata header stack (File Path + Total lines + Partial read + Showing bytes)
    const stackedHeader = [
      "File Path: src/router.ts",
      "Total lines: 844",
      "Partial read (lines 201-226 of 844).",
      "Showing bytes 4000-8000.",
      "",
      "201: export class Router {",
      "202:   private readonly routes = new Map<string, string>();",
      "203:   register(path: string, target: string): void {",
      "204:     this.routes.set(path, target);",
      "205:   }",
      "206:   resolve(path: string): string | undefined {",
      "207:     return this.routes.get(path);",
      "208:   }",
      "209: }",
      "210: ",
      "211: export function normalizeRoute(path: string): string {",
      "212:   const cleaned = path.replace(/\\/+/g, '/');",
      "213:   return cleaned.startsWith('/') ? cleaned : `/${cleaned}`;",
      "214: }",
      ...Array.from({ length: 12 }, (_, i) => `${215 + i}: // padding line ${i} to exceed minimum length for outline`),
    ].join("\n");

    const stacked = buildSymbolOutline(stackedHeader, { toolName: "read_file" });
    assert.ok(stacked, "Stacked metadata headers must not break gutter detection");
    assert.equal(stacked.usedExplicitLineNumbers, true);
    assert.ok(stacked.outline.includes("L201-209 class Router"), stacked.outline);
    assert.ok(stacked.outline.includes("L203-205 .register"), stacked.outline);
    assert.ok(stacked.outline.includes("L206-208 .resolve"), stacked.outline);
    assert.ok(stacked.outline.includes("L211-214 fn normalizeRoute"), stacked.outline);
  });

  it("does not leak awaitingOpenBrace from TS object-type params, expression arrows, or call-arg objects", () => {
    const src = [
      "import { something } from './dep.js';",
      "",
      "export const bar = (x: { a: number }) => x.a",
      "export function alpha(v: number): number {",
      "  const doubled = v * 2;",
      "  return doubled + 1;",
      "}",
      "export function beta(v: number): number {",
      "  return alpha(v) + 2;",
      "}",
      "",
      "export const multiExpr = (",
      "  x: { a: number; b?: string },",
      ") => x.a",
      "export function gamma(): number {",
      "  return something();",
      "}",
      "",
      "export const retObjType = (x: number): { ok: boolean } => makeResult(x)",
      "export const CFG = makeConfig({ retries: 3, timeoutMs: 1000 })",
      "export type Mapper = (x: { id: string }) => string",
      "export function delta(id: string): string {",
      "  return id.trim();",
      "}",
      "",
      "export const withBlock = (x: { a: number }) => {",
      "  const res = x.a + 1;",
      "  return res;",
      "};",
      "",
      "export class Handler {",
      "  pick = (x: { a: number }) => x.a",
      "  run(v: number): number {",
      "    return this.pick({ a: v }) + delta('ok').length;",
      "  }",
      "}",
    ].join("\n");

    const { symbols } = extractSymbolEntries(src, { language: "ts" });
    const byName = new Map(symbols.map((s) => [s.name, s]));

    assert.equal(byName.get("bar")?.startLine, 3);
    assert.equal(byName.get("bar")?.endLine, undefined, "expression arrow must not span into alpha/beta");
    assert.equal(byName.get("alpha")?.startLine, 4);
    assert.equal(byName.get("alpha")?.endLine, 7);
    assert.equal(byName.get("beta")?.startLine, 8);
    assert.equal(byName.get("beta")?.endLine, 10);

    assert.equal(byName.get("multiExpr")?.startLine, 12);
    assert.equal(byName.get("multiExpr")?.endLine, undefined, "multi-line expression arrow must not span into gamma");
    assert.equal(byName.get("gamma")?.startLine, 15);
    assert.equal(byName.get("gamma")?.endLine, 17);

    assert.equal(byName.get("retObjType")?.startLine, 19);
    assert.equal(byName.get("retObjType")?.endLine, undefined);
    assert.equal(byName.get("CFG")?.startLine, 20);
    assert.equal(byName.get("CFG")?.endLine, undefined);
    assert.equal(byName.get("Mapper")?.startLine, 21);
    assert.equal(byName.get("Mapper")?.endLine, undefined);
    assert.equal(byName.get("delta")?.startLine, 22);
    assert.equal(byName.get("delta")?.endLine, 24);

    assert.equal(byName.get("withBlock")?.startLine, 26);
    assert.equal(byName.get("withBlock")?.endLine, 29);

    assert.equal(byName.get("Handler")?.startLine, 31);
    assert.equal(byName.get("Handler")?.endLine, 36);
    assert.equal(byName.get("pick")?.startLine, 32);
    assert.equal(byName.get("pick")?.endLine, undefined);
    assert.equal(byName.get("run")?.startLine, 33);
    assert.equal(byName.get("run")?.endLine, 35);
  });

  it("handles a 6,000-line / 2,000-symbol TS file in O(K) time (<80ms) with strict char/token caps", () => {
    const lines: string[] = [];
    for (let i = 0; i < 2000; i++) {
      const prefix = i % 5 === 0 ? "export " : "";
      lines.push(`${prefix}function sym_${i}(x: number): number {`);
      lines.push(`  return x + ${i};`);
      lines.push("}");
    }
    const huge = lines.join("\n");

    // Warm up JIT once, then take the best of 2 runs to avoid unrelated parallel-test GC jitter.
    buildSymbolOutline("export function warm() {\n  return 1;\n}\n".repeat(12));
    let elapsedMs = Infinity;
    let res = buildSymbolOutline(huge, { toolName: "read_file" });
    for (let r = 0; r < 2; r++) {
      const t0 = performance.now();
      res = buildSymbolOutline(huge, { toolName: "read_file" });
      elapsedMs = Math.min(elapsedMs, performance.now() - t0);
    }

    assert.ok(res, "2,000-symbol file must produce an outline");
    assert.ok(elapsedMs < 80, `2,000-symbol outline must finish in <80ms (took ${elapsedMs.toFixed(1)}ms)`);
    assert.ok(res.outline.length <= DEFAULT_OUTLINE_MAX_CHARS, `len=${res.outline.length}`);
    assert.ok(defaultCountTokens(res.outline) <= DEFAULT_OUTLINE_MAX_TOKENS, `tok=${defaultCountTokens(res.outline)}`);
    assert.equal(res.truncated, true);
    assert.ok(res.totalSymbols >= 1500, `totalSymbols=${res.totalSymbols}`);
    const remaining = res.totalSymbols - res.shownSymbols;
    assert.ok(res.outline.includes(`... (+${remaining} more symbols)`), res.outline);
    // Exported symbols (multiples of 5) must be prioritized over non-exported helpers.
    assert.ok(res.outline.includes("fn sym_0"), res.outline);
    assert.ok(res.outline.includes("fn sym_5"), res.outline);
    assert.ok(!res.outline.includes("fn sym_1\n"), res.outline);
  });

  it("rejects minified JS bundles while preserving normal source files that contain a few long data lines", () => {
    // 25 lines x ~2,500 chars minified bundle (exact verifier adversarial shape)
    const minChunk = "var x=1;var y=2;if(x<y){x+=y};function inner(t){return t*2};";
    const minified25 = Array.from(
      { length: 25 },
      (_, i) => `function a${i}(e){return e+${i}};` + minChunk.repeat(42),
    ).join("\n");
    assert.equal(buildSymbolOutline(minified25, { toolName: "read_file" }), null);

    // License banner + 15 minified lines
    const bannerMinified = [
      "/* Copyright (c) Example Corp */",
      "// @license MIT",
      ...Array.from({ length: 15 }, (_, i) => `function b${i}(n){return n+1};` + minChunk.repeat(20)),
    ].join("\n");
    assert.equal(buildSymbolOutline(bannerMinified, { toolName: "read_file" }), null);

    // Normal 35-line TS file with 2 long base64 fixture strings must NOT be rejected
    const longBase64 = "A".repeat(1600);
    const normalWithData = [
      "export const FIXTURE_A = '" + longBase64 + "';",
      "export const FIXTURE_B = '" + longBase64 + "';",
      "export interface Payload {",
      "  id: string;",
      "  data: string;",
      "}",
      "export function decodePayload(p: Payload): number {",
      "  const len = p.data.length;",
      "  return len > 0 ? len : 0;",
      "}",
      "export class PayloadValidator {",
      "  validate(p: Payload): boolean {",
      "    return p.id.length > 0 && p.data.length > 0;",
      "  }",
      "  normalize(p: Payload): Payload {",
      "    return { id: p.id.trim(), data: p.data.trim() };",
      "  }",
      "}",
      ...Array.from({ length: 18 }, (_, i) => `// helper comment line ${i}`),
    ].join("\n");
    const normalRes = buildSymbolOutline(normalWithData, { toolName: "read_file" });
    assert.ok(normalRes, "normal TS file with 2 long base64 strings must still produce outline");
    assert.ok(normalRes.outline.includes("interface Payload"), normalRes.outline);
    assert.ok(normalRes.outline.includes("fn decodePayload"), normalRes.outline);
    assert.ok(normalRes.outline.includes("class PayloadValidator"), normalRes.outline);
  });
});
